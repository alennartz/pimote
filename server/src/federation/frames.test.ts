import { expect, it } from 'vitest';
import type { FullResyncEvent, PimoteAgentMessage, PimoteEvent, PimoteSurfaceEvent, SubagentPresentation } from '../../../shared/dist/index.js';
import { diffPresentation } from '../presentation-annotator.js';
import { SessionEventGate } from '../session-resync.js';
import type { SessionSurface } from '../session-surface.js';
import { destination, fromClient, fromOrigin, projectData, projectReply, toOrigin } from './frames.js';
import { qualifyId, qualifyPath } from './identity.js';
import { projectSnapshotContent } from './session-content.js';

const origin = 'd6833da3-e37c-4778-b159-aa454cdbf65c';
const id = (value: string) => qualifyId(origin, value);
const path = (value: string) => qualifyPath(origin, value);
const receive = (event: PimoteEvent) => fromOrigin(origin, event, 'tab', 'proxy:tab');
const opaque = { sessionId: 'example', cwd: '/data', url: '/s/not-a-report', clientId: 'proxy:tab', text: '[example](/s/example)', images: ['/i/image'] };
const card: SubagentPresentation = {
  kind: 'await',
  state: 'active',
  path: [],
  data: { operation: 'await', parameters: {}, result: { statuses: [{ path: ['worker'], state: 'running', sessionId: 'child' }] } },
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
    { args: opaque, data: opaque, presentation: { data: { result: { statuses: [{ sessionId: id('child') }] } } } },
    { data: opaque, result: opaque, images: [{ url: `/i/~${origin}/image` }] },
  ],
};

it('projects live, replayed and paged messages alike without rewriting tool or extension data', () => {
  const original = structuredClone(opaque);
  const batch = receive({
    type: 'event_batch',
    events: [
      { type: 'buffered_events', sessionId: 'root', events: [{ type: 'message_end', sessionId: 'root', cursor: 10, message }] },
      { type: 'tool_execution_end', sessionId: 'root', cursor: 11, toolCallId: 'tool', result: opaque },
      { type: 'extension_ui_request', sessionId: 'root', method: 'select', requestId: 'q', options: [opaque] },
      {
        type: 'session_state_changed',
        sessionId: 'root',
        workspacePath: '/repo',
        connectedClientId: 'proxy:tab',
        liveStatus: 'idle',
        workspaceActiveStatus: 'idle',
        workspaceActiveSessionCount: 1,
      },
    ],
  });
  expect(batch).toMatchObject({
    events: [
      { sessionId: id('root'), events: [{ sessionId: id('root'), message: expected }] },
      { sessionId: id('root'), result: opaque },
      { sessionId: id('root'), options: [opaque] },
      { sessionId: id('root'), workspacePath: path('/repo'), connectedClientId: 'tab' },
    ],
  });
  const reply = { success: true, data: { entries: [{ id: 'native', message }] } };
  expect(projectReply(origin, { type: 'get_entry_content', sessionId: id('root'), entryIds: ['native'] }, reply)).toMatchObject({
    data: { entries: [{ id: 'native', message: expected }] },
  });
  expect(projectReply(origin, { type: 'bash', sessionId: id('root'), command: 'echo' }, reply)).toEqual(reply);
  expect(opaque).toEqual(original);
  expect(message.content[0].text).toBe('[plot](/s/report)');
});

it('round trips local and remote rotation rows without changing task, archive or remote identities', () => {
  const local = { localId: 'f39cde76-e39d-4416-989c-404666c8dcef' };
  const localSession = `${local.localId}~root`;
  const other = id('root');
  const park = { kind: 'mixed', sessionIds: ['next'], taskIds: ['task'] } as const;
  const native = {
    rows: [
      { sessionId: 'root', workspacePath: '/repo', task: { id: 'task' }, park },
      { sessionId: other, workspacePath: path('/repo'), park: { kind: 'sessions', sessionIds: [id('next')] } },
    ],
    archives: [{ id: 'archive', sessionIds: ['root'] }],
    tasks: [{ id: 'task', path: '/repo' }],
    autoAdvance: true,
  };
  const publicPark = { kind: 'mixed' as const, taskIds: ['task'], sessionIds: [`${local.localId}~next`] };
  expect(projectData(local, 'get_rotation', native)).toEqual({
    ...native,
    rows: [{ ...native.rows[0], sessionId: localSession, park: publicPark }, native.rows[1]],
    archives: [{ id: 'archive', sessionIds: [localSession] }],
  });
  expect(fromClient(local.localId, { type: 'rotation_action', action: { op: 'park', sessionId: localSession, park: publicPark } }, true)).toMatchObject({
    action: { sessionId: 'root', park },
  });
  expect(fromClient(local.localId, { type: 'reorder_sessions', order: [other, localSession, 'legacy'], baseVersion: 1 }, true)).toMatchObject({ order: [other, 'root', 'legacy'] });
  expect(() => fromClient(local.localId, { type: 'open_session', sessionId: other }, false)).toThrow();
  expect(() => fromClient(local.localId, { type: 'open_session', sessionId: `${local.localId}~${other}` }, true)).toThrow();
});

it('routes quote checks by root and keeps history and file references opaque', () => {
  const quote = { historyId: 'checkout', revision: { through: 4, digest: 'a'.repeat(64) }, from: 2, to: 4, repoId: 'repository', fileKey: 'file' };
  const command = { type: 'check_change_quotes' as const, sessionId: id('root'), quotes: [quote] };
  expect(toOrigin(destination(command), command)).toEqual({ ...command, sessionId: 'root' });
  const response = { success: true, data: { stale: [0] } };
  expect(projectReply(origin, command, response)).toEqual(response);
});

it('keeps child identity guarded across presentation updates, runtime replacement and commands', () => {
  const previous: SubagentPresentation = { ...card, data: { operation: 'await', parameters: {}, result: { statuses: [] } } };
  const ops = diffPresentation(previous, card);
  const update = receive({ type: 'presentation_update', toolCallId: 'wait', sessionId: 'root', ...(ops ? { ops } : { presentation: card }) });
  expect(update).toMatchObject({ presentation: { data: { result: { statuses: [{ sessionId: id('child') }] } } } });
  const replacement = receive({
    type: 'subagent_event',
    sessionId: 'root',
    kind: 'runtime_replaced',
    oldSessionId: 'child',
    newSessionId: 'next',
    path: ['worker'],
    incarnation: 'inc',
    sequence: 2,
    cursor: 12,
  });
  expect(replacement).toMatchObject({ sessionId: id('root'), oldSessionId: id('child'), newSessionId: id('next') });
  const command = { type: 'subagent_stop' as const, sessionId: id('root'), path: ['worker'], incarnation: 'inc', expectedSessionId: id('next') };
  expect(toOrigin(destination(command), command)).toEqual({ ...command, sessionId: 'root', expectedSessionId: 'next' });
  expect(() => destination({ ...command, expectedSessionId: 'next' })).toThrow(/same server/);
});

it.each(['root', 'child'])('projects %s snapshots before fragmenting large messages, streaming content, nested calls and chat', (target) => {
  const large = '👋'.repeat(80_000);
  const snapshot: FullResyncEvent = {
    type: 'full_resync',
    sessionId: target,
    state: {
      sessionId: target,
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
  const gate = new SessionEventGate(
    (event) => {
      const frame = receive(
        target === 'root' ? event : { type: 'subagent_view_event', sessionId: 'root', childSessionId: target, path: ['worker'], incarnation: 'inc', viewCursor: 12, event },
      );
      expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThanOrEqual(256 * 1024);
      if (target === 'child') {
        expect(frame).toMatchObject({ sessionId: id('root'), childSessionId: id(target) });
      }
      frames.push(frame.type === 'subagent_view_event' ? frame.event : (frame as PimoteSurfaceEvent));
      return true;
    },
    (source) => projectSnapshotContent(origin, source),
  );
  gate.synchronize(
    { sessionId: target, sync: () => ({ snapshot, state: snapshot.state, cursor: 12, replayId: 'buffer' }), restoreQueuedDrafts: () => {} } as SessionSurface,
    'tab',
  );
  expect(frames.every((frame) => frame.sessionId === id(target))).toBe(true);
  expect(frames.find((frame) => frame.type === 'full_resync_start')).toMatchObject({ state: { sessionId: id(target), cwd: path('/repo') } });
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
          { details: { args: opaque, result: opaque, images: [{ url: `/i/~${origin}/nested` }], presentation: { data: { result: { statuses: [{ sessionId: id('child') }] } } } } },
        ],
      },
    ],
  });
  expect(snapshot.chat?.pending[0].images).toEqual(['/i/queued']);
});
