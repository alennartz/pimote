import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { ExternalHarness } from '@pimote/sdk/pimote';
import type { PimoteCommand, PimoteEvent } from '../../shared/dist/index.js';
import { parseSessionEntries, SessionManager } from '@earendil-works/pi-coding-agent';
import type { ChangeQuoteRef, ChangeHistoryRepositoryComparison } from '../../shared/dist/index.js';
import { createServer } from './server.js';
import type { PimoteServer } from './server.js';
import { ConversationChangeRecorder } from './conversation-change-history/recorder.js';
import { FileConversationMetadataStore } from './conversation-metadata.js';
import { UserProfiles } from './user-profiles.js';

const execFileAsync = promisify(execFile);
let directory: string;
let server: PimoteServer | undefined;
const sockets: Array<WebSocket> = [];
let nextId = 0;

async function git(cwd: string, args: Array<string>): Promise<void> {
  await execFileAsync('git', args, { cwd });
}

async function openSocket(port: number, received?: Array<{ type?: string }>): Promise<WebSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?clientId=history-${++nextId}`);
  if (received) {
    socket.on('message', (data) => received.push(JSON.parse(data.toString())));
  }
  sockets.push(socket);
  await once(socket, 'open');
  return socket;
}

interface TestCommand {
  type: string;
  conversationId?: string;
  childConversationId?: string;
  historyId?: string;
  pointId?: number;
  from?: number;
  to?: number;
  repoIds?: Array<string>;
  repoId?: string;
  fileKey?: string;
  sessionFile?: string;
  quotes?: ReadonlyArray<unknown>;
  known?: { through: number; digest: string };
  initialComparison?: { repoIds?: ReadonlyArray<string> };
}

function request(socket: WebSocket, command: TestCommand | PimoteCommand): Promise<any> {
  const id = `request-${++nextId}`;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Timed out waiting for ${id}`)), 10_000);
    const listener = (data: WebSocket.RawData) => {
      const value = JSON.parse(data.toString());
      if (value.id === id) {
        clearTimeout(timeout);
        socket.off('message', listener);
        resolve(value);
      }
    };
    socket.on('message', listener);
    socket.send(JSON.stringify({ id, ...command }));
  });
}

function event(socket: WebSocket, type: string, filter?: string | ((event: PimoteEvent) => boolean)): Promise<any> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      socket.off('message', listener);
      reject(new Error(`Timed out waiting for ${type}`));
    }, 10_000);
    const listener = (data: WebSocket.RawData) => {
      const value = JSON.parse(data.toString());
      if (value.type === type && (typeof filter === 'string' ? value.historyId === filter : (filter?.(value) ?? true))) {
        clearTimeout(timeout);
        socket.off('message', listener);
        resolve(value);
      }
    };
    socket.on('message', listener);
  });
}

async function fixture() {
  const repo = join(directory, 'repo');
  const outside = join(directory, 'outside');
  const member = join(repo, 'member');
  await mkdir(repo);
  await mkdir(outside);
  await mkdir(member);
  await git(repo, ['-c', 'init.defaultBranch=main', 'init']);
  await git(outside, ['-c', 'init.defaultBranch=main', 'init']);
  await git(member, ['-c', 'init.defaultBranch=main', 'init']);
  await writeFile(join(repo, 'root.txt'), 'before\n');
  await writeFile(join(outside, 'child.txt'), 'before\n');
  const rootFile = join(directory, 'root.jsonl');
  const childFile = join(directory, 'child.jsonl');
  const emptyFile = join(directory, 'empty.jsonl');
  const timestamp = '2026-01-01T00:00:00.000Z';
  const message = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', timestamp: 1 });
  await writeFile(
    rootFile,
    [
      { type: 'session', version: 3, id: 'root', timestamp, cwd: repo },
      { type: 'message', id: 'user', parentId: null, timestamp, message: { role: 'user', content: 'hello', timestamp: 1 } },
      { type: 'message', id: 'old', parentId: 'user', timestamp, message: message('Old branch') },
      { type: 'message', id: 'current', parentId: 'user', timestamp, message: message('Current branch') },
    ]
      .map((entry) => JSON.stringify(entry))
      .join('\n'),
  );
  await writeFile(
    childFile,
    [
      { type: 'session', version: 3, id: 'child', timestamp, cwd: outside },
      { type: 'message', id: 'child-entry', parentId: null, timestamp, message: message('Child branch') },
    ]
      .map((entry) => JSON.stringify(entry))
      .join('\n'),
  );
  await writeFile(emptyFile, JSON.stringify({ type: 'session', version: 3, id: 'empty-root', timestamp, cwd: repo }));
  const recorder = new ConversationChangeRecorder({
    stateDir: join(directory, 'state'),
    workspaces: {
      readHistoryWorkspace: async () =>
        ({ kind: 'found', value: { path: repo, members: [{ name: 'member', path: member, nature: 'code', representation: 'worktree', worktreePath: member }] } }) as never,
    },
    conversationRecords: { listConversationRecords: async () => [] },
  });
  await recorder.ensureBaseline('root', repo, rootFile);
  await writeFile(join(repo, 'root.txt'), 'after\n');
  await recorder.capture('root', { conversationId: 'root', messageEntryId: 'old' }, { cwd: repo, sessionFilePath: rootFile });
  const child = { conversationId: 'child', cwd: outside, sessionFile: childFile, childPath: ['worker'] };
  await recorder.ensureChildBaseline('root', child, { cwd: repo, sessionFilePath: rootFile });
  await writeFile(join(outside, 'child.txt'), 'after\n');
  await recorder.capture('root', { ...child, messageEntryId: 'child-entry' }, { cwd: repo, sessionFilePath: rootFile });
  const profiles = new UserProfiles(join(directory, 'profiles.json'));
  const metadataFile = join(directory, 'metadata.json');
  const metadata = new FileConversationMetadataStore(metadataFile);
  await metadata.initialize();
  await metadata.setArchived(rootFile, true);
  const openConversations: Array<string> = [];
  const manager = {
    getConversation: () => undefined,
    getSlot: () => undefined,
    getAllConversations: () => [...openConversations],
    openConversation: () => {
      openConversations.push('root');
      throw new Error('A history read must not open a conversation');
    },
  };
  const records = { resolveConversationPath: async (_workspace: string, id: string) => (id === 'root' ? rootFile : id === 'empty-root' ? emptyFile : undefined) };
  server = await createServer(
    { roots: [], managerRoot: repo, idleTimeout: 60_000, bufferSize: 10, port: 0 },
    manager as never,
    records as never,
    {} as never,
    metadata,
    undefined,
    {} as never,
    {} as never,
    undefined,
    undefined,
    undefined,
    undefined,
    { changeHistoryRecorder: recorder },
    profiles,
  );
  const port = await server.start(0, '127.0.0.1');
  const socket = await openSocket(port);
  return { repo, member, outside, rootFile, childFile, recorder, profiles, metadata, metadataFile, openConversations, manager, socket, port };
}

async function quoteFixture() {
  const data = await fixture();
  const { socket, rootFile, repo, metadata, manager } = data;
  const live = SessionManager.inMemory(repo, undefined, parseSessionEntries(await readFile(rootFile, 'utf8')));
  const slot = { session: { sessionId: 'root', sessionFile: rootFile, sessionManager: live } };
  await metadata.setArchived(rootFile, false);
  Object.assign(manager, { getConversation: (id: string) => (id === 'root' ? slot : undefined) });
  const refs = async (historyId = 'root') => {
    const response = await request(socket, { type: 'get_change_history', conversationId: 'root', historyId, initialComparison: {} });
    const { revision, comparison } = response.data;
    const files = new Map<string, ChangeQuoteRef>();
    for (const repo of comparison.repositories as ReadonlyArray<ChangeHistoryRepositoryComparison>) {
      if (repo.kind === 'available') {
        for (const file of repo.files) {
          files.set(file.path, { historyId, revision, from: comparison.from, to: comparison.to, repoId: repo.checkoutId, fileKey: file.key });
        }
      }
    }
    return files;
  };
  const check = async (...quotes: Array<ChangeQuoteRef>) => {
    const result = await request(socket, { type: 'check_change_quotes', conversationId: 'root', quotes });
    expect(result.success).toBe(true);
    return result.data.stale;
  };
  return { ...data, live, slot, refs, check };
}

beforeEach(async () => {
  directory = await mkdtemp(join(await realpath(tmpdir()), 'ws-change-history-'));
});

afterEach(async () => {
  for (const socket of sockets.splice(0)) {
    socket.terminate();
  }
  await server?.close();
  server = undefined;
  await rm(directory, { recursive: true, force: true });
});

async function startExternalHistoryServer(workspacePath: string, harness: ExternalHarness) {
  const workspace = { path: workspacePath, name: 'Workspace', nature: 'code', tags: [], missing: false, activeConversationCount: 0 };
  const conversationRecords = { listConversationRecords: async () => [], resolveConversationPath: async () => undefined };
  const recorder = new ConversationChangeRecorder({
    stateDir: join(directory, 'history'),
    workspaces: { readHistoryWorkspace: async () => ({ kind: 'none' }) },
    conversationRecords,
  });
  const metadata = new FileConversationMetadataStore(join(directory, 'metadata.json'));
  await metadata.initialize();
  server = await createServer(
    {
      roots: [workspacePath],
      managerRoot: join(directory, 'manager'),
      defaultModel: { harnessId: harness.id, modelId: 'test-model' },
      idleTimeout: 60_000,
      bufferSize: 20,
      port: 0,
    },
    { getAllConversations: () => [], getConversation: () => undefined, withConversationOperation: <T>(_id: string, run: () => Promise<T>) => run() } as never,
    conversationRecords as never,
    { notify: async () => {} } as never,
    metadata,
    undefined,
    {} as never,
    {} as never,
    undefined,
    undefined,
    { onChange() {}, listLazy: async () => [workspace], requestStatusRefresh: async () => {} } as never,
    undefined,
    { changeHistoryRecorder: recorder, getExternalHarnesses: () => [harness], externalConversationsDirectory: join(directory, 'external') },
  );
  return server.start(0, '127.0.0.1');
}

function externalHarness(run: (text: string, emit: Parameters<ExternalHarness['open']>[0]['emit']) => Promise<void>): ExternalHarness {
  return {
    id: 'fixture',
    label: 'Fixture',
    async open({ externalId, emit }) {
      return {
        externalId: externalId ?? 'fixture-conversation',
        async prompt(text) {
          await run(text, emit);
          return 'completed';
        },
        async cancel() {},
        async dispose() {},
      };
    },
  };
}

async function externalPrompt(socket: WebSocket, conversationId: string, message: string): Promise<void> {
  const settled = event(socket, 'agent_settled');
  expect(await request(socket, { type: 'prompt', conversationId, message })).toMatchObject({ success: true });
  await settled;
}

function listsHistory(socket: WebSocket, conversationId: string) {
  return request(socket, { type: 'list_change_histories', conversationId });
}

describe('external root change history', () => {
  it('records real Git changes and resolves the persisted display transcript while live, saved and reopened', async () => {
    const repo = join(directory, 'workspace');
    await mkdir(repo);
    await git(repo, ['-c', 'init.defaultBranch=main', 'init']);
    const filePath = join(repo, 'notes.txt');
    await writeFile(filePath, 'before\n');
    await git(repo, ['add', 'notes.txt']);

    const pause = Promise.withResolvers<void>();
    const harness = externalHarness(async (text, emit) => {
      await writeFile(filePath, `${text}\n`);
      if (text === 'first edit') {
        emit({ type: 'tool', id: 'write', title: 'Write notes', status: 'completed', output: 'Wrote notes' });
        await pause.promise;
      }
    });
    const port = await startExternalHistoryServer(repo, harness);
    const socket = await openSocket(port);
    const viewer = await openSocket(port);
    const opened = await request(socket, { type: 'open_conversation', workspacePath: repo, harnessId: harness.id });
    expect(opened).toMatchObject({
      success: true,
      data: { meta: { gitBranch: 'main', gitScope: 'checkout' }, initialSnapshot: { state: { features: expect.arrayContaining(['changeHistory']) } } },
    });
    const conversationId = opened.data.conversationId;
    expect(await listsHistory(viewer, conversationId)).toMatchObject({ success: true, data: { histories: [] } });

    const started = event(viewer, 'change_history_changed', 'root');
    const firstTurn = externalPrompt(socket, conversationId, 'first edit');
    let captured: Promise<PimoteEvent> | undefined;
    try {
      expect(await started).toMatchObject({ conversationId, historyId: 'root' });
      expect(await request(viewer, { type: 'get_change_history', conversationId, historyId: 'root' })).toMatchObject({
        success: true,
        data: { history: { points: [expect.objectContaining({ anchor: { kind: 'none' } })] } },
      });
      captured = event(viewer, 'change_history_changed', 'root');
    } finally {
      pause.resolve();
      await firstTurn;
    }
    expect(await captured).toMatchObject({ conversationId, historyId: 'root' });
    await externalPrompt(socket, conversationId, 'second edit');

    const listed = await listsHistory(viewer, conversationId);
    expect(listed).toMatchObject({ success: true, data: { histories: [{ id: 'root', kind: 'root' }] } });
    const repoId = listed.data.histories[0].checkouts[0].id;
    const overview = await request(viewer, { type: 'get_change_history', conversationId, historyId: 'root' });
    expect(overview.success).toBe(true);
    const { baselineId, points } = overview.data.history;
    expect(points).toHaveLength(3);
    const [, first, second] = points;
    expect(first.anchor).toMatchObject({ kind: 'available', conversationId, branch: 'current', entryId: expect.any(String), turnEndEntryId: expect.any(String) });

    const compare = { type: 'compare_change_history', conversationId, historyId: 'root', from: baselineId, to: first.id, repoIds: [repoId] } as const;
    const compared = await request(viewer, compare);
    expect(compared).toMatchObject({ success: true, data: { comparison: { repositories: [{ kind: 'available', files: [{ path: 'notes.txt', status: 'modified' }] }] } } });
    const fileKey = compared.data.comparison.repositories[0].files[0].key;
    const patch = await request(viewer, { type: 'get_change_patch', conversationId, historyId: 'root', from: baselineId, to: first.id, repoId, fileKey });
    expect(patch).toMatchObject({ success: true, data: { patch: { kind: 'text', patch: expect.stringContaining('-before\n+first edit') } } });

    const firstTranscript = { type: 'get_change_transcript', conversationId, historyId: 'root', pointId: first.id } as const;
    const liveTranscript = await request(viewer, firstTranscript);
    expect(liveTranscript).toMatchObject({
      success: true,
      data: {
        kind: 'available',
        branch: 'current',
        entryId: first.anchor.entryId,
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'first edit' }] },
          { role: 'assistant', entryId: first.anchor.entryId, content: [{ type: 'tool_call', toolName: 'Write notes' }] },
          { role: 'toolResult', entryId: first.anchor.turnEndEntryId, content: [{ type: 'tool_result', result: 'Wrote notes' }] },
        ],
      },
    });
    const latest = await request(viewer, { ...firstTranscript, pointId: second.id });
    expect(latest).toMatchObject({ success: true, data: { entryId: second.anchor.entryId, branch: 'current' } });
    expect(latest.data.messages.at(-1)).toMatchObject({ role: 'user', entryId: second.anchor.entryId, content: [{ type: 'text', text: 'second edit' }] });
    expect(await request(viewer, { ...firstTranscript, conversationId: 'fixture-conversation' })).toMatchObject({ success: false });

    socket.terminate();
    viewer.terminate();
    await server!.close();
    const restarted = await startExternalHistoryServer(repo, harness);
    const reopened = await openSocket(restarted);
    expect(await listsHistory(reopened, conversationId)).toMatchObject({ success: true, data: { histories: [{ id: 'root', kind: 'root' }] } });
    expect((await request(reopened, firstTranscript)).data.messages.map((message: { entryId: string }) => message.entryId)).toEqual(
      liveTranscript.data.messages.map((message: { entryId: string }) => message.entryId),
    );
    expect(await request(reopened, { type: 'open_conversation', conversationId })).toMatchObject({
      success: true,
      data: { conversationId, restoreMode: 'disk_full_resync', meta: { gitBranch: 'main', gitScope: 'checkout' } },
    });
    expect(await request(reopened, { type: 'archive_conversation', conversationIds: [conversationId], workspacePath: repo, archived: true })).toMatchObject({ success: true });
    expect(await request(reopened, firstTranscript)).toMatchObject({ success: true, data: { entryId: first.anchor.entryId, branch: 'current' } });
  }, 30_000);

  it('refreshes branch and checkout scope for an observed idle conversation without a prompt', async () => {
    const repo = join(directory, 'workspace');
    await mkdir(repo);
    await git(repo, ['-c', 'init.defaultBranch=main', 'init']);
    const harness = externalHarness(async () => {});
    const port = await startExternalHistoryServer(repo, harness);
    const observer = await openSocket(port);
    const viewer = await openSocket(port);
    const opened = await request(observer, { type: 'open_conversation', workspacePath: repo, harnessId: harness.id });
    expect(opened).toMatchObject({ success: true, data: { meta: { gitBranch: 'main', gitScope: 'checkout' } } });
    const conversationId = opened.data.conversationId;
    const switched = event(
      viewer,
      'conversation_state_changed',
      (update) => update.type === 'conversation_state_changed' && update.conversationId === conversationId && update.gitBranch === 'review',
    );
    await git(repo, ['switch', '-c', 'review']);
    expect(await switched).toMatchObject({ liveStatus: 'idle', gitBranch: 'review', gitScope: 'checkout' });

    const removed = event(
      viewer,
      'conversation_state_changed',
      (update) => update.type === 'conversation_state_changed' && update.conversationId === conversationId && update.gitScope === 'none',
    );
    await rename(join(repo, '.git'), join(directory, 'workspace.git'));
    expect(await removed).toMatchObject({ liveStatus: 'idle', gitBranch: null, gitScope: 'none' });
    expect(await listsHistory(viewer, conversationId)).toMatchObject({ success: true, data: { histories: [] } });
  }, 30_000);

  it('leaves history empty for a bare Git repository without a checkout', async () => {
    const repo = join(directory, 'bare');
    await mkdir(repo);
    await git(repo, ['init', '--bare']);
    const harness = externalHarness(async (_text, emit) => emit({ type: 'text', text: 'Still usable' }));
    const socket = await openSocket(await startExternalHistoryServer(repo, harness));
    const opened = await request(socket, { type: 'open_conversation', workspacePath: repo, harnessId: harness.id });
    expect(opened).toMatchObject({ success: true, data: { meta: { gitBranch: null, gitScope: 'none' } } });
    expect(opened.data.initialSnapshot.state.features).not.toContain('changeHistory');
    const conversationId = opened.data.conversationId;
    await externalPrompt(socket, conversationId, 'check without a checkout');
    expect(await listsHistory(socket, conversationId)).toMatchObject({ success: true, data: { histories: [] } });
    expect(await request(socket, { type: 'get_change_history', conversationId, historyId: 'root' })).toMatchObject({ success: false });
  }, 30_000);
});

describe('unattached change-history requests', () => {
  it('lists an archived root and its outside checkout, then reads their exact recorded anchors', async () => {
    const { socket, rootFile, childFile, profiles, metadata, metadataFile, openConversations, manager, recorder, repo, member } = await fixture();
    const rootBefore = await readFile(rootFile);
    const childBefore = await readFile(childFile);
    const metadataBefore = await readFile(metadataFile);
    const profileBefore = JSON.stringify(profiles.get('default'));
    expect(metadata.isArchived(rootFile)).toBe(true);
    expect(manager.getAllConversations()).toEqual([]);
    const list = await request(socket, { type: 'list_change_histories', conversationId: 'root', childConversationId: 'child' });
    expect(list.success).toBe(true);
    expect(list.data.histories).toHaveLength(2);
    expect(list.data.selection).toMatchObject({ kind: 'available', historyId: expect.any(String), repoIds: expect.any(Array) });
    const childHistoryId = list.data.selection.historyId;
    expect(childHistoryId).not.toBe('root');
    expect(JSON.stringify(list.data)).not.toContain(directory);
    const childHistory = await request(socket, { type: 'get_change_history', conversationId: 'root', historyId: childHistoryId });
    expect(childHistory).toMatchObject({
      success: true,
      data: {
        history: {
          id: childHistoryId,
          points: expect.arrayContaining([
            expect.objectContaining({
              anchor: expect.objectContaining({ kind: 'available', conversationId: expect.stringMatching(/^[a-f0-9-]{36}~child$/), entryId: 'child-entry' }),
            }),
          ]),
        },
      },
    });
    const childTranscript = await request(socket, { type: 'get_change_transcript', conversationId: 'root', historyId: childHistoryId, pointId: 2 });
    expect(childTranscript).toMatchObject({ success: true, data: { kind: 'available', conversationId: expect.stringMatching(/^[a-f0-9-]{36}~child$/), entryId: 'child-entry' } });
    const rootTranscript = await request(socket, { type: 'get_change_transcript', conversationId: 'root', historyId: 'root', pointId: 2 });
    expect(rootTranscript).toMatchObject({
      success: true,
      data: { kind: 'available', conversationId: expect.stringMatching(/^[a-f0-9-]{36}~root$/), entryId: 'old', branch: 'abandoned' },
    });
    const listedByPublicId = await request(socket, {
      type: 'list_change_histories',
      conversationId: rootTranscript.data.conversationId,
      childConversationId: childTranscript.data.conversationId,
    });
    expect(listedByPublicId.data).toEqual(list.data);
    expect(manager.getAllConversations()).toEqual([]);
    expect(metadata.isArchived(rootFile)).toBe(true);
    const liveManager = SessionManager.inMemory(repo, undefined, parseSessionEntries(rootBefore.toString('utf8')));
    liveManager.branch('old');
    const leaf = liveManager.getLeafId();
    openConversations.push('root');
    Object.assign(manager, { getConversation: () => ({ session: { sessionId: 'root', sessionFile: rootFile, sessionManager: liveManager } }) });
    const liveTranscript = await request(socket, { type: 'get_change_transcript', conversationId: 'root', historyId: 'root', pointId: 2 });
    expect(liveTranscript).toMatchObject({ success: true, data: { entryId: 'old', branch: 'current' } });
    expect(liveManager.getLeafId()).toBe(leaf);
    await recorder.ensureChildBaseline('root', { conversationId: 'root-child', cwd: repo }, { cwd: repo, sessionFilePath: rootFile });
    await recorder.ensureChildBaseline('root', { conversationId: 'member-child', cwd: member }, { cwd: repo, sessionFilePath: rootFile });
    const rootChild = await request(socket, { type: 'list_change_histories', conversationId: 'root', childConversationId: 'root-child' });
    const memberChild = await request(socket, { type: 'list_change_histories', conversationId: 'root', childConversationId: 'member-child' });
    const rootScope = rootChild.data.histories.find((item: { id: string }) => item.id === 'root').checkouts;
    expect(rootChild.data.selection).toMatchObject({ kind: 'available', historyId: 'root', repoIds: expect.arrayContaining(rootScope.map((item: { id: string }) => item.id)) });
    const memberId = rootScope.find((item: { label: string }) => item.label === 'member').id;
    expect(memberChild.data.selection).toEqual({ kind: 'available', historyId: 'root', repoIds: [memberId] });
    expect(await readFile(rootFile)).toEqual(rootBefore);
    expect(await readFile(childFile)).toEqual(childBefore);
    expect(await readFile(metadataFile)).toEqual(metadataBefore);
    expect(metadata.isArchived(rootFile)).toBe(true);
    expect(JSON.stringify(profiles.get('default'))).toBe(profileBefore);
    expect(manager.getAllConversations()).toEqual(['root']);
  }, 30_000);

  it('opens the timeline with its selected file list and sends only new points while the prefix still matches', async () => {
    const { socket, recorder, repo, rootFile, manager } = await fixture();
    const command = { type: 'get_change_history', conversationId: 'root', historyId: 'root' };
    const list = await request(socket, { type: 'list_change_histories', conversationId: 'root' });
    const checkout = list.data.histories.find((item: { id: string }) => item.id === 'root').checkouts.find((item: { label: string }) => item.label === '.');
    const open = await request(socket, { ...command, initialComparison: { repoIds: [checkout.id] } });
    expect(open.success).toBe(true);
    const { history, comparison, revision } = open.data;
    expect(comparison).toMatchObject({ from: history.baselineId, to: history.points.at(-1).id, repositories: [{ checkoutId: checkout.id, files: [{ path: 'root.txt' }] }] });
    const unchanged = await request(socket, { ...command, known: revision });
    expect(unchanged.data).toEqual({ appendedPoints: [], revision });

    await writeFile(join(repo, 'root.txt'), 'next\n');
    await recorder.capture('root', { conversationId: 'root', messageEntryId: 'current' }, { cwd: repo });
    const append = await request(socket, { ...command, known: revision });
    expect(append.data).not.toHaveProperty('history');
    expect(append.data.appendedPoints).toMatchObject([{ id: append.data.revision.through, anchor: { entryId: 'current' } }]);
    expect(append.data.revision.through).toBeGreaterThan(revision.through);

    const live = SessionManager.inMemory(repo, undefined, parseSessionEntries((await readFile(rootFile)).toString('utf8')));
    live.branch('old');
    Object.assign(manager, { getConversation: () => ({ session: { sessionId: 'root', sessionFile: rootFile, sessionManager: live } }) });
    const switched = await request(socket, { ...command, known: append.data.revision });
    expect(switched.data.history.points.at(-1).anchor.branch).toBe('abandoned');
    await rename(join(repo, '.git'), join(repo, '.git-away'));
    const lost = await request(socket, { ...command, known: switched.data.revision });
    expect(lost.data.history.points[0].availability[checkout.id]).toBe('unavailable');
    expect(lost.data).not.toHaveProperty('appendedPoints');
    expect((await request(socket, { ...command, initialComparison: { repoIds: ['unknown'] } })).success).toBe(false);
  }, 30_000);

  it('returns only the review target and recorded file counts for the branch popover', async () => {
    const { socket } = await fixture();
    const response = await request(socket, { type: 'get_change_history_preview', conversationId: 'root' });
    expect(response.success).toBe(true);
    expect(response.data.preview.historyId).toBe('root');
    expect(response.data.preview.repositories).toContainEqual({
      label: '.',
      counts: { addedFiles: 0, modifiedFiles: 1, deletedFiles: 0, renamedFiles: 0, unknownContents: false },
    });
    expect(JSON.stringify(response.data)).not.toContain('root.txt');
    expect(response.data.preview).not.toHaveProperty('points');
    const detailed = await request(socket, { type: 'get_change_history_preview', conversationId: 'root', details: true });
    expect(detailed.data.preview.repositories).toContainEqual(
      expect.objectContaining({
        label: '.',
        branch: 'main',
        details: { addedLines: 1, removedLines: 1, unknownLines: false, files: [{ path: 'root.txt', status: 'modified', added: 1, removed: 1 }] },
      }),
    );
    const missing = await request(socket, { type: 'get_change_history_preview', conversationId: 'root', childConversationId: 'unknown-child' });
    expect(missing).toMatchObject({ success: true, data: { preview: null } });
  }, 30_000);

  it('reads each root and child capture through its exact persisted turn end', async () => {
    const { socket, rootFile, childFile, recorder, repo, outside } = await fixture();
    const timestamp = '2026-01-01T00:00:01.000Z';
    const turn = (id: string, parentId: string) => [
      {
        type: 'message',
        id: `${id}-anchor`,
        parentId,
        timestamp,
        message: { role: 'assistant', content: [{ type: 'toolCall', id: `${id}-call`, name: 'read', arguments: { path: 'file.txt' } }], stopReason: 'toolUse', timestamp: 1 },
      },
      {
        type: 'message',
        id: `${id}-result`,
        parentId: `${id}-anchor`,
        timestamp,
        message: { role: 'toolResult', toolCallId: `${id}-call`, toolName: 'read', content: [{ type: 'text', text: `${id} output` }], isError: false, timestamp: 1 },
      },
      {
        type: 'message',
        id: `${id}-other`,
        parentId: `${id}-anchor`,
        timestamp,
        message: { role: 'toolResult', toolCallId: `${id}-call`, toolName: 'read', content: [{ type: 'text', text: 'wrong branch' }], isError: false, timestamp: 1 },
      },
    ];
    await writeFile(
      rootFile,
      `${await readFile(rootFile, 'utf8')}\n${turn('root-turn', 'user')
        .map((entry) => JSON.stringify(entry))
        .join('\n')}\n`,
    );
    await writeFile(
      childFile,
      `${await readFile(childFile, 'utf8')}\n${turn('child-turn', 'child-entry')
        .map((entry) => JSON.stringify(entry))
        .join('\n')}\n`,
    );
    const rootBefore = await readFile(rootFile);
    const childBefore = await readFile(childFile);
    const rootSource = { conversationId: 'root', messageEntryId: 'root-turn-anchor', turnEndEntryId: 'root-turn-result' };
    const childSource = {
      conversationId: 'child',
      cwd: outside,
      sessionFile: childFile,
      childPath: ['worker'],
      messageEntryId: 'child-turn-anchor',
      turnEndEntryId: 'child-turn-result',
    };
    await writeFile(join(repo, 'root.txt'), 'root turn change\n');
    await recorder.capture('root', rootSource, { cwd: repo, sessionFilePath: rootFile });
    await writeFile(join(outside, 'child.txt'), 'child turn change\n');
    await recorder.capture('root', childSource, { cwd: repo, sessionFilePath: rootFile });
    const list = await request(socket, { type: 'list_change_histories', conversationId: 'root', childConversationId: 'child' });
    for (const [historyId, entryId, expectedResult] of [
      ['root', 'root-turn-anchor', 'root-turn output'],
      [list.data.selection.historyId, 'child-turn-anchor', 'child-turn output'],
    ]) {
      const stored = await recorder.read('root', historyId);
      const point = stored?.points.find((item) => item.source?.messageEntryId === entryId);
      expect(point).toBeDefined();
      const summary = await request(socket, { type: 'get_change_history', conversationId: 'root', historyId });
      expect(summary.data.history.points.find((item: { id: number }) => item.id === point!.id).anchor).toMatchObject({
        kind: 'available',
        entryId,
        turnEndEntryId: entryId.replace('-anchor', '-result'),
        branch: 'abandoned',
      });
      const transcript = await request(socket, { type: 'get_change_transcript', conversationId: 'root', historyId, pointId: point!.id });
      expect(transcript.data).toMatchObject({ kind: 'available', entryId });
      expect(transcript.data.messages.map((message: { entryId: string }) => message.entryId)).toContain(entryId.replace('-anchor', '-result'));
      expect(JSON.stringify(transcript.data.messages)).toContain(expectedResult);
      expect(JSON.stringify(transcript.data.messages)).not.toContain('wrong branch');
    }
    expect(await readFile(rootFile)).toEqual(rootBefore);
    expect(await readFile(childFile)).toEqual(childBefore);
  }, 30_000);

  it('uses an open child view branch for history and transcript without opening another view', async () => {
    const { socket, rootFile, childFile, manager, repo } = await fixture();
    const before = await readFile(childFile);
    const root = SessionManager.inMemory(repo, undefined, parseSessionEntries((await readFile(rootFile)).toString('utf8')));
    const host = {
      readViewBranch: (path: ReadonlyArray<string>, conversationId: string, file: string) =>
        JSON.stringify(path) === JSON.stringify(['worker']) && conversationId === 'child' && file === childFile ? [] : undefined,
    };
    Object.assign(manager, { getConversation: () => ({ session: { sessionId: 'root', sessionFile: rootFile, sessionManager: root }, subagentHost: host }) });
    const list = await request(socket, { type: 'list_change_histories', conversationId: 'root', childConversationId: 'child' });
    const historyId = list.data.selection.historyId;
    const history = await request(socket, { type: 'get_change_history', conversationId: 'root', historyId });
    expect(history.data.history.points.find((point: { id: number }) => point.id === 2).anchor).toMatchObject({ kind: 'available', branch: 'abandoned' });
    const transcript = await request(socket, { type: 'get_change_transcript', conversationId: 'root', historyId, pointId: 2 });
    expect(transcript.data).toMatchObject({ kind: 'available', conversationId: expect.stringMatching(/^[a-f0-9-]{36}~child$/), entryId: 'child-entry', branch: 'abandoned' });
    Object.assign(host, { readViewBranch: () => undefined });
    const closed = await request(socket, { type: 'get_change_transcript', conversationId: 'root', historyId, pointId: 2 });
    expect(closed.data).toMatchObject({ kind: 'available', branch: 'current' });
    expect(await readFile(childFile)).toEqual(before);
  }, 30_000);

  it('distinguishes empty results and unavailable data from unknown history inputs', async () => {
    const { socket, repo } = await fixture();
    const list = await request(socket, { type: 'list_change_histories', conversationId: 'root', childConversationId: 'unknown-child' });
    expect(list.success).toBe(true);
    expect(list.data.selection).toEqual({ kind: 'unavailable' });
    const unrecorded = await request(socket, { type: 'list_change_histories', conversationId: 'empty-root' });
    expect(unrecorded).toMatchObject({ success: true, data: { histories: [] } });
    const root = list.data.histories.find((item: { id: string }) => item.id === 'root');
    const repoId = root.checkouts[0].id;
    const projected = await request(socket, { type: 'get_change_history', conversationId: 'root', historyId: 'root' });
    expect(projected.data.history.points.find((point: { id: number }) => point.id === 1).availability[repoId]).toBe('available');
    expect(projected.data.history.points.find((point: { id: number }) => point.id === 2).availability[repoId]).toBe('available');
    const empty = await request(socket, { type: 'compare_change_history', conversationId: 'root', historyId: 'root', from: 1, to: 1, repoIds: [repoId] });
    expect(empty).toMatchObject({ success: true, data: { comparison: { repositories: [{ kind: 'available', files: [] }] } } });
    const forward = await request(socket, { type: 'compare_change_history', conversationId: 'root', historyId: 'root', from: 1, to: 2, repoIds: [repoId] });
    const file = forward.data.comparison.repositories[0].files[0];
    const patch = await request(socket, { type: 'get_change_patch', conversationId: 'root', historyId: 'root', from: 1, to: 2, repoId, fileKey: file.key });
    expect(patch).toMatchObject({ success: true, data: { patch: { kind: 'text', patch: expect.stringContaining('+after') } } });
    const reverse = await request(socket, { type: 'compare_change_history', conversationId: 'root', historyId: 'root', from: 2, to: 1, repoIds: [repoId] });
    expect(reverse).toMatchObject({ success: true, data: { comparison: { from: 2, to: 1, repositories: [{ files: [{ path: 'root.txt', status: 'modified' }] }] } } });
    const baseline = await request(socket, { type: 'get_change_transcript', conversationId: 'root', historyId: 'root', pointId: 1 });
    expect(baseline).toMatchObject({ success: true, data: { kind: 'unavailable' } });
    await rename(join(repo, '.git'), join(repo, '.git-away'));
    try {
      const unavailable = await request(socket, { type: 'compare_change_history', conversationId: 'root', historyId: 'root', from: 1, to: 2, repoIds: [repoId] });
      expect(unavailable).toMatchObject({ success: true, data: { comparison: { repositories: [{ kind: 'unavailable', checkoutId: repoId }] } } });
      const missingHistory = await request(socket, { type: 'get_change_history', conversationId: 'root', historyId: 'root' });
      expect(missingHistory.data.history.points.find((point: { id: number }) => point.id === 1).availability[repoId]).toBe('unavailable');
      expect(missingHistory.data.history.points.find((point: { id: number }) => point.id === 2).availability[repoId]).toBe('unavailable');
    } finally {
      await rename(join(repo, '.git-away'), join(repo, '.git'));
    }
    for (const command of [
      { type: 'get_change_history_preview', conversationId: 'unknown-root' },
      { type: 'get_change_history_preview', conversationId: 'root', childConversationId: '' },
      { type: 'get_change_history', conversationId: 'unknown-root', historyId: 'root' },
      { type: 'get_change_history', conversationId: 'root', historyId: 'foreign-history' },
      { type: 'get_change_history', conversationId: 'empty-root', historyId: list.data.histories.find((item: { kind: string }) => item.kind === 'checkout').id },
      { type: 'compare_change_history', conversationId: 'root', historyId: 'root', from: 1, to: 999, repoIds: [repoId] },
      { type: 'compare_change_history', conversationId: 'root', historyId: 'root', from: 1, to: 2, repoIds: ['unknown-repo'] },
      { type: 'get_change_patch', conversationId: 'root', historyId: 'root', from: 1, to: 2, repoId, fileKey: 'unknown-file' },
      { type: 'get_change_transcript', conversationId: 'root', historyId: 'root', pointId: 2, sessionFile: '/etc/passwd' },
    ]) {
      expect((await request(socket, command)).success).toBe(false);
    }
  }, 30_000);

  it('accepts only current quotes from a live unarchived root and the exact history revision', async () => {
    const { refs, check, repo, recorder, live, metadata, rootFile, manager, socket, openConversations } = await quoteFixture();
    const capture = () => recorder.capture('root', { conversationId: 'root', messageEntryId: 'current' }, { cwd: repo });
    await writeFile(join(repo, 'root.txt'), 'current branch change\n');
    await capture();
    const quote = (await refs()).get('root.txt')!;
    expect(
      await check(
        quote,
        { ...quote, to: quote.to - 1 },
        { ...quote, revision: { ...quote.revision, digest: '0'.repeat(64) } },
        { ...quote, repoId: 'missing' },
        { ...quote, fileKey: Buffer.from(JSON.stringify(['../child.jsonl', null])).toString('base64url') },
        { ...quote, from: quote.to },
        quote,
      ),
    ).toEqual([1, 2, 3, 4, 5]);
    const malformed = await request(socket, { type: 'check_change_quotes', conversationId: 'root', quotes: [{ ...quote, path: '../child.jsonl' }] });
    expect(malformed.success).toBe(false);
    live.branch('old');
    expect(await check((await refs()).get('root.txt')!)).toEqual([0]);
    live.branch('current');
    await writeFile(join(repo, 'next.txt'), 'another change on the current branch\n');
    await capture();
    const current = (await refs()).get('root.txt')!;
    expect(await check(quote, current)).toEqual([0]);
    await metadata.setArchived(rootFile, true);
    expect(await check(current)).toEqual([0]);
    await metadata.setArchived(rootFile, false);
    Object.assign(manager, { getConversation: () => undefined });
    expect(await check(current)).toEqual([0]);
    expect(openConversations).toEqual([]);
  }, 30_000);

  it('checks recorded text and both sides of moves and deletions without recapturing a working tree', async () => {
    const { refs, check, repo, recorder } = await quoteFixture();
    const capture = () => recorder.capture('root', { conversationId: 'root', messageEntryId: 'current' }, { cwd: repo });
    const original = join(repo, 'root.txt');
    const moved = join(repo, 'moved.txt');
    const other = join(repo, 'other.txt');
    const latest = join(repo, 'latest.txt');
    await rename(original, moved);
    await writeFile(moved, 'before\n');
    await writeFile(other, 'new file\n');
    await capture();
    const files = await refs();
    const renameQuote = files.get('moved.txt')!;
    const added = files.get('other.txt')!;
    await writeFile(latest, 'unrelated\n');
    expect(await check(renameQuote, added)).toEqual([]);
    await writeFile(original, 'recreated\n');
    expect(await check(renameQuote, added)).toEqual([0]);
    await rm(original);
    await writeFile(other, 'replacement\n');
    expect(await check(renameQuote, added)).toEqual([1]);
    await rm(moved);
    await capture();
    const deleted = (await refs()).get('root.txt')!;
    expect(await check(deleted)).toEqual([]);
    await symlink('missing', original);
    expect(await check(deleted)).toEqual([0]);
    expect(await readFile(other, 'utf8')).toBe('replacement\n');
    expect((await refs()).get('root.txt')).toEqual(deleted);
  }, 30_000);

  it('checks child checkout histories independently and honors live child branches', async () => {
    const { refs, check, repo, outside, rootFile, recorder, slot, socket } = await quoteFixture();
    await writeFile(join(repo, 'root.txt'), 'current root change\n');
    await recorder.capture('root', { conversationId: 'root', messageEntryId: 'current' }, { cwd: repo, sessionFilePath: rootFile });
    const list = await request(socket, { type: 'list_change_histories', conversationId: 'root', childConversationId: 'child' });
    const historyId = list.data.selection.historyId;
    const root = (await refs()).get('root.txt')!;
    const child = (await refs(historyId)).get('child.txt')!;
    expect(await check(root, child, { ...child, historyId: 'root' })).toEqual([2]);
    await writeFile(join(outside, 'child.txt'), 'drift\n');
    expect(await check(root, child)).toEqual([1]);
    await writeFile(join(outside, 'child.txt'), 'after\n');
    Object.assign(slot, { subagentHost: { readViewBranch: () => [] } });
    expect(await check((await refs(historyId)).get('child.txt')!)).toEqual([0]);
  }, 30_000);

  it('delivers fresh durable change notifications to unattached sockets', async () => {
    const { socket, port, recorder, repo } = await fixture();
    const second = await openSocket(port);
    const events = [event(socket, 'change_history_changed'), event(second, 'change_history_changed')];
    await writeFile(join(repo, 'root.txt'), 'another change\n');
    await recorder.capture('root', { conversationId: 'root', messageEntryId: 'current' }, { cwd: repo });
    const changes = await Promise.all(events);
    const publicId = changes[0].conversationId;
    for (const change of changes) {
      expect(change).toMatchObject({ type: 'change_history_changed', conversationId: expect.stringMatching(/^[a-f0-9-]{36}~root$/), historyId: 'root' });
      expect(change).not.toHaveProperty('cursor');
    }
    const list = await request(socket, { type: 'list_change_histories', conversationId: 'root', childConversationId: 'child' });
    const previousHistoryId = list.data.selection.historyId;
    const reassigned = [event(socket, 'change_history_changed', previousHistoryId), event(second, 'change_history_changed', 'root')];
    await recorder.ensureChildBaseline('root', { conversationId: 'child', cwd: repo }, { cwd: repo });
    await Promise.all(reassigned);
    second.terminate();
    const received: Array<{ type?: string }> = [];
    const reconnected = await openSocket(port, received);
    const history = await request(reconnected, { type: 'get_change_history', conversationId: publicId, historyId: 'root' });
    expect(history).toMatchObject({
      success: true,
      data: { history: { points: [{ id: 1 }, { id: 2 }, { id: 3, anchor: { kind: 'available', entryId: 'current' } }] } },
    });
    expect(received.some((message) => message.type === 'change_history_changed')).toBe(false);
  }, 30_000);
});
