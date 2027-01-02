import { expect, it } from 'vitest';
import type { FullResyncEvent, PimoteAgentMessage, PimoteEvent, PimoteSurfaceEvent, SubagentPresentation } from '../../../shared/dist/index.js';
import { diffPresentation } from '../presentation-annotator.js';
import { ConversationEventGate } from '../conversation-resync.js';
import type { ConversationSurface } from '../conversation-surface.js';
import { destination, fromClient, fromOrigin, projectData, projectReply, toOrigin } from './frames.js';
import { qualifyId, qualifyPath } from './identity.js';
import { projectSnapshotContent } from './conversation-content.js';

const origin = 'd6833da3-e37c-4778-b159-aa454cdbf65c';
const id = (value: string) => qualifyId(origin, value);
const path = (value: string) => qualifyPath(origin, value);
const receive = (event: PimoteEvent) => fromOrigin(origin, event, 'tab', 'proxy:tab');
const opaque = { conversationId: 'example', cwd: '/data', url: '/s/not-a-report', clientId: 'proxy:tab', text: '[example](/s/example)', images: ['/i/image'] };
const card: SubagentPresentation = {
  kind: 'await',
  state: 'active',
  path: [],
  data: { operation: 'await', parameters: {}, result: { statuses: [{ path: ['worker'], state: 'running', conversationId: 'child' }] } },
};
const message: PimoteAgentMessage = {
  role: 'assistant',
  details: opaque,
  content: [
    { type: 'text', text: '[plot](/s/report)' },
    { type: 'tool_call', args: opaque, data: opaque, presentation: card },
    { type: 'tool_result', data: opaque, result: opaque, images: [{ url: '/i/image', mimeType: 'image/png' }] },
  ],
};
const expected = {
  details: opaque,
  content: [
    { text: `[plot](/s/~${origin}/report)` },
    { args: opaque, data: opaque, presentation: { data: { result: { statuses: [{ conversationId: id('child') }] } } } },
    { data: opaque, result: opaque, images: [{ url: `/i/~${origin}/image` }] },
  ],
};

it('projects live, replayed and paged messages alike without rewriting tool or extension data', () => {
  const original = structuredClone(opaque);
  const batch = receive({
    type: 'event_batch',
    events: [
      { type: 'buffered_events', conversationId: 'root', events: [{ type: 'message_end', conversationId: 'root', cursor: 10, message }] },
      { type: 'tool_execution_end', conversationId: 'root', cursor: 11, toolCallId: 'tool', result: opaque },
      { type: 'extension_ui_request', conversationId: 'root', method: 'select', requestId: 'q', options: [opaque] },
      {
        type: 'conversation_state_changed',
        conversationId: 'root',
        workspacePath: '/repo',
        connectedClientId: 'proxy:tab',
        liveStatus: 'idle',
        workspaceActiveStatus: 'idle',
        workspaceActiveConversationCount: 1,
      },
    ],
  });
  expect(batch).toMatchObject({
    events: [
      { conversationId: id('root'), events: [{ conversationId: id('root'), message: expected }] },
      { conversationId: id('root'), result: opaque },
      { conversationId: id('root'), options: [opaque] },
      { conversationId: id('root'), workspacePath: path('/repo'), connectedClientId: 'tab' },
    ],
  });
  const reply = { success: true, data: { entries: [{ id: 'native', message }] } };
  expect(projectReply(origin, { type: 'get_entry_content', conversationId: id('root'), entryIds: ['native'] }, reply)).toMatchObject({
    data: { entries: [{ id: 'native', message: expected }] },
  });
  expect(projectReply(origin, { type: 'bash', conversationId: id('root'), command: 'echo' }, reply)).toEqual(reply);
  expect(opaque).toEqual(original);
  expect(message.content[0].text).toBe('[plot](/s/report)');
});

it('round trips local and remote rotation rows without changing task, archive or remote identities', () => {
  const local = { localId: 'f39cde76-e39d-4416-989c-404666c8dcef' };
  const localConversation = `${local.localId}~root`;
  const other = id('root');
  const park = { kind: 'mixed', conversationIds: ['next'], taskIds: ['task'] } as const;
  const item = { id: 'source:42', park };
  const native = {
    workItems: [item],
    rows: [
      { conversationId: 'root', workspacePath: '/repo', task: { id: 'task' }, park },
      { conversationId: other, workspacePath: path('/repo'), park: { kind: 'conversations', conversationIds: [id('next')] } },
    ],
    archives: [{ id: 'archive', conversationIds: ['root'] }],
    tasks: [{ id: 'task', path: '/repo' }],
    autoAdvance: true,
  };
  const publicPark = { kind: 'mixed' as const, taskIds: ['task'], conversationIds: [`${local.localId}~next`] };
  expect(projectData(local, 'get_rotation', native)).toEqual({
    ...native,
    workItems: [{ ...item, park: publicPark }],
    rows: [{ ...native.rows[0], conversationId: localConversation, park: publicPark }, native.rows[1]],
    archives: [{ id: 'archive', conversationIds: [localConversation] }],
  });
  expect(projectData(local, 'get_backlog', { items: [item] })).toEqual({ items: [{ ...item, park: publicPark }] });
  expect(fromClient(local.localId, { type: 'work_item_action', action: { op: 'park', id: item.id, park: publicPark } }, true)).toMatchObject({ action: item });
  expect(() => fromClient(local.localId, { type: 'work_item_action', action: { op: 'park', id: item.id, park: { ...publicPark, conversationIds: [other] } } }, true)).toThrow();
  expect(fromClient(local.localId, { type: 'rotation_action', action: { op: 'park', conversationId: localConversation, park: publicPark } }, true)).toMatchObject({
    action: { conversationId: 'root', park },
  });
  expect(fromClient(local.localId, { type: 'reorder_conversations', order: [other, localConversation, 'legacy'], baseVersion: 1 }, true)).toMatchObject({
    order: [other, 'root', 'legacy'],
  });
  expect(() => fromClient(local.localId, { type: 'open_conversation', conversationId: other }, false)).toThrow();
  expect(() => fromClient(local.localId, { type: 'open_conversation', conversationId: `${local.localId}~${other}` }, true)).toThrow();
});

it('round trips an archived preview and its task restore address through the gateway and client boundary', () => {
  const localId = 'f39cde76-e39d-4416-989c-404666c8dcef';
  const command = fromClient(localId, { type: 'open_conversation', conversationId: id('root'), workspacePath: path('/task'), archived: true }, true);
  const peer = destination(command);
  expect(toOrigin(peer, command)).toMatchObject({ conversationId: 'root', workspacePath: '/task', archived: true });
  const data = {
    conversationId: 'root',
    archived: true,
    archivedTask: { id: 't', primary: '/repo', name: 'fix' },
    initialSnapshot: { type: 'full_resync', conversationId: 'root', state: { conversationId: 'root', cwd: '/task' }, messages: [message] },
  };
  const reply = projectReply(peer, command, { success: true, data });
  expect(projectData({ localId }, command.type, reply.data)).toMatchObject({
    archived: true,
    conversationId: id('root'),
    archivedTask: { id: id('t'), primary: path('/repo'), name: 'fix' },
    initialSnapshot: { conversationId: id('root'), state: { conversationId: id('root'), cwd: path('/task') }, messages: [expected] },
  });
  expect(projectData({ localId }, command.type, data)).toMatchObject({ conversationId: `${localId}~root`, archivedTask: data.archivedTask });
});

it('routes quote checks by root and keeps history and file references opaque', () => {
  const quote = { historyId: 'checkout', revision: { through: 4, digest: 'a'.repeat(64) }, from: 2, to: 4, repoId: 'repository', fileKey: 'file' };
  const command = { type: 'check_change_quotes' as const, conversationId: id('root'), quotes: [quote] };
  expect(toOrigin(destination(command), command)).toEqual({ ...command, conversationId: 'root' });
  const response = { success: true, data: { stale: [0] } };
  expect(projectReply(origin, command, response)).toEqual(response);
});

it('keeps child identity guarded across presentation updates, runtime replacement and commands', () => {
  const previous: SubagentPresentation = { ...card, data: { operation: 'await', parameters: {}, result: { statuses: [] } } };
  const ops = diffPresentation(previous, card);
  const update = receive({ type: 'presentation_update', toolCallId: 'wait', conversationId: 'root', ...(ops ? { ops } : { presentation: card }) });
  expect(update).toMatchObject({ presentation: { data: { result: { statuses: [{ conversationId: id('child') }] } } } });
  const replacement = receive({
    type: 'subagent_event',
    conversationId: 'root',
    kind: 'runtime_replaced',
    oldConversationId: 'child',
    newConversationId: 'next',
    path: ['worker'],
    incarnation: 'inc',
    sequence: 2,
    cursor: 12,
  });
  expect(replacement).toMatchObject({ conversationId: id('root'), oldConversationId: id('child'), newConversationId: id('next') });
  const command = { type: 'subagent_stop' as const, conversationId: id('root'), path: ['worker'], incarnation: 'inc', expectedConversationId: id('next') };
  expect(toOrigin(destination(command), command)).toEqual({ ...command, conversationId: 'root', expectedConversationId: 'next' });
  expect(() => destination({ ...command, expectedConversationId: 'next' })).toThrow(/same server/);
});

it.each(['root', 'child'])('projects %s snapshots before fragmenting large messages, streaming content, nested calls and chat', (target) => {
  const large = '👋'.repeat(80_000);
  const snapshot: FullResyncEvent = {
    type: 'full_resync',
    conversationId: target,
    state: {
      conversationId: target,
      cwd: '/repo',
      sessionFile: undefined,
      model: null,
      thinkingLevel: 'off',
      availableThinkingLevels: [],
      isStreaming: true,
      isCompacting: false,
      autoCompactionEnabled: true,
      messageCount: 1,
    },
    messages: [{ ...message, output: large }],
    streamingMessage: message,
    chat: { participants: [], pending: [{ submissionId: 'sub', username: 'alex', delivery: 'steer', message: large, images: ['/i/queued'] }] },
    codemodeExecutions: [
      {
        toolCallId: 'parent',
        calls: [
          {
            name: 'read',
            id: 'call',
            status: 'ok',
            argsPreview: '',
            details: { args: opaque, result: opaque, presentation: card, images: [{ url: '/i/nested', mimeType: 'image/png' }] },
          },
        ],
      },
    ],
  };
  const frames: Array<PimoteSurfaceEvent> = [];
  const gate = new ConversationEventGate(
    (event) => {
      const frame = receive(
        target === 'root'
          ? event
          : { type: 'subagent_view_event', conversationId: 'root', childConversationId: target, path: ['worker'], incarnation: 'inc', viewCursor: 12, event },
      );
      expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThanOrEqual(256 * 1024);
      if (target === 'child') {
        expect(frame).toMatchObject({ conversationId: id('root'), childConversationId: id(target) });
      }
      frames.push(frame.type === 'subagent_view_event' ? frame.event : (frame as PimoteSurfaceEvent));
      return true;
    },
    (source) => projectSnapshotContent(origin, source),
  );
  gate.synchronize(
    { conversationId: target, sync: () => ({ snapshot, state: snapshot.state, cursor: 12, replayId: 'buffer' }), restoreQueuedDrafts: () => {} } as ConversationSurface,
    'tab',
  );
  expect(frames.every((frame) => frame.conversationId === id(target))).toBe(true);
  expect(frames.find((frame) => frame.type === 'full_resync_start')).toMatchObject({ state: { conversationId: id(target), cwd: path('/repo') } });
  const fields = new Map<string, string>();
  for (const frame of frames) {
    if (frame.type === 'full_resync_json_chunk' || frame.type === 'full_resync_data_chunk') {
      const field = frame.type === 'full_resync_json_chunk' ? 'messages' : frame.field;
      const previous = fields.get(field) ?? '';
      expect(frame.offset).toBe(previous.length);
      fields.set(field, previous + frame.data);
    }
  }
  const assembled = Object.fromEntries([...fields].map(([key, value]) => [key, JSON.parse(value)]));
  expect(assembled).toMatchObject({
    messages: [{ ...expected, output: large }],
    streamingMessage: expected,
    chat: { pending: [{ message: large, images: [`/i/~${origin}/queued`] }] },
    codemodeExecutions: [
      {
        calls: [
          {
            details: {
              args: opaque,
              result: opaque,
              images: [{ url: `/i/~${origin}/nested` }],
              presentation: { data: { result: { statuses: [{ conversationId: id('child') }] } } },
            },
          },
        ],
      },
    ],
  });
  expect(snapshot.chat?.pending[0].images).toEqual(['/i/queued']);
});
