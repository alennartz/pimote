import { execFileSync } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RotationAction, RotationEvent } from '../../shared/dist/index.js';
import type { WorkFact } from './rotation-facts.js';
import { ExternalConversations } from './external-conversations.js';
import { createExternalConversationManagement } from './external-conversation-management.js';
import { RotationCleanup } from './rotation-cleanup.js';
import { Rotation } from './rotation.js';
import { UserProfiles } from './user-profiles.js';
import { runSlotLifecycle } from './conversation-manager.js';
import type { ManagedSlot } from './conversation-manager.js';
import { FileConversationMetadataStore } from './conversation-metadata.js';
import { ConversationRecords } from './conversation-records.js';
import { sessionDirFor, ConversationSummaryIndex } from './conversation-summaries.js';
import { TaskWorkspaces } from './task-workspaces.js';

const git = (cwd: string, ...args: Array<string>) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
type Archive = Extract<RotationAction, { op: 'archive' }>;

describe('archiving from conversation rotation', () => {
  let root: string, primary: string, tasks: TaskWorkspaces, metadata: FileConversationMetadataStore, cleanup: RotationCleanup;
  const facts = new Map<string, WorkFact>();
  const landed = new Map<string, Record<string, string>>();
  const live = new Map<string, ManagedSlot>();
  const busy = new Set<string>();
  const external = new Set<string>();
  let hosted: ReturnType<typeof createExternalConversationManagement> | undefined;
  const archived = new Map<string, string | undefined>();
  const notified = new Set<string>();
  const shutdown = new Map<string, () => Promise<void>>();
  const recovered = new Set<string>();
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'rotation-')));
    primary = join(root, 'repo');
    await mkdir(primary);
    git(primary, 'init', '-q', '-b', 'main');
    git(primary, 'config', 'user.name', 'Test');
    git(primary, 'config', 'user.email', 'test@example.org');
    await writeFile(join(primary, 'file'), 'base');
    git(primary, 'add', '.');
    git(primary, 'commit', '-qm', 'base');
    tasks = await TaskWorkspaces.load(join(root, 'tasks'), {
      discover: async () => [{ path: primary, nature: 'code' }],
      closeIdle: async (paths, except) =>
        paths.filter((path) => external.has(path) || [...live.values()].some((slot) => slot.workspacePath === path && !except?.has(slot.slotState.id))),
      sharing: () => [],
      conversations: async () => [],
      transcript: async () => [],
    });
    metadata = new FileConversationMetadataStore(join(root, 'metadata.json'));
    cleanup = new RotationCleanup({
      tasks,
      metadata,
      records: new ConversationRecords(new ConversationSummaryIndex(root, (path) => !!tasks.getByPath(path))),
      get external() {
        return hosted;
      },
      facts: { get: (id) => facts.get(id) ?? hosted?.rotationFact(id), landed: (id) => landed.get(id) },
      manager: {
        getConversation: (id) => live.get(id),
        getAllConversations: () => [...live.values()],
        canArchive: (slot) => !busy.has(slot.slotState.id),
        withConversationOperation: (_, run) => run(),
        closeConversation: (id) =>
          runSlotLifecycle(live.get(id)!, 'close', async () => {
            try {
              await shutdown.get(id)?.();
            } finally {
              live.delete(id);
            }
          }),
      },
      closed: (id, slot) => {
        for (const client of slot.observers.keys()) {
          notified.add(`${client}:${id}:archived`);
        }
      },
      recover: async (id, slot) => {
        expect(tasks.isBusy(slot.workspacePath)).toBe(false);
        expect(metadata.isArchived(slot.session.sessionFile!)).toBe(false);
        for (const client of slot.observers.keys()) {
          recovered.add(`${client}:${id}`);
        }
        live.set(id, slot);
      },
      archived: async (id, _path, file) => {
        archived.set(id, file);
      },
    });
  });
  afterEach(async () => {
    for (const data of [facts, landed, live, busy, external, archived, notified, recovered, shutdown]) {
      data.clear();
    }
    hosted = undefined;
    await rm(root, { recursive: true, force: true });
  });

  const create = async () => (await tasks.request({ op: 'create', primary, name: 'Ticket', overrides: [] })).task!;
  async function record(cwd: string, id: string, phase?: WorkFact['phase'], open = false) {
    const dir = sessionDirFor(cwd, root);
    await mkdir(dir, { recursive: true });
    const file = join(dir, `${id}.jsonl`);
    const header = JSON.stringify({ type: 'session', version: 3, id, timestamp: new Date().toISOString(), cwd }) + '\n';
    await writeFile(file, header);
    if (phase) {
      facts.set(id, { phase, since: 1, revision: 'first' });
    }
    if (open) {
      live.set(id, {
        workspacePath: cwd,
        observers: new Map([
          ['alice', {}],
          ['bob', {}],
        ]),
        slotState: { id, pendingUiResponses: new Map() },
        session: { sessionFile: file },
      } as unknown as ManagedSlot);
    }
    return file;
  }
  const action = async (path: string, scope: Archive['scope'] = 'task'): Promise<Archive> => ({
    op: 'archive',
    conversationId: 'one',
    scope,
    revision: 'first',
    token: (await cleanup.summary(path))?.token,
  });

  it('keeps the latest explicit task assessment when archiving a conversation, without restricting manual archive', async () => {
    const { path } = (await tasks.request({ op: 'create', primary, name: 'Ticket', goal: 'Ship it', overrides: [] })).task!;
    const earlier = await record(path, 'earlier', 'done');
    await record(path, 'one', 'done');
    await metadata.setArchivedMany([earlier], true);
    expect(await cleanup.summary(path)).toMatchObject({ remaining: 1, allDone: true, taskGoalComplete: false });
    facts.set('earlier', { phase: 'done', since: 2, revision: 'second', taskGoalComplete: true });
    expect((await cleanup.summary(path))?.taskGoalComplete).toBe(true);
    facts.set('one', { phase: 'done', since: 3, revision: 'third', taskGoalComplete: false });
    expect((await cleanup.summary(path))?.taskGoalComplete).toBe(false);
    await cleanup.commit(path, { ...(await action(path)), revision: 'third' });
    expect(tasks.isArchived(path)).toBe(true);
  });

  it('discards old recommendations when the user revises or clears a task goal', async () => {
    const { path, id } = (await tasks.request({ op: 'create', primary, name: 'Ticket', goal: 'Plan the migration', overrides: [] })).task!;
    await record(path, 'one', 'done');
    facts.set('one', { phase: 'done', since: 1, revision: 'first', taskGoalComplete: true });
    expect((await cleanup.summary(path))?.taskGoalComplete).toBe(true);
    const old = await action(path);
    const { task } = await tasks.request({ op: 'set_goal', id, goal: 'Ship the migration' });
    expect(await cleanup.summary(path)).toMatchObject({ allDone: true, taskGoalComplete: false });
    await expect(cleanup.commit(path, old)).rejects.toThrow(/changed/);
    const late = { phase: 'done', since: task!.goalUpdatedAt! + 1, revision: 'late', taskGoalComplete: true } as const;
    facts.set('one', { ...late, assessedGoalVersion: 0 });
    expect(await cleanup.summary(path)).toMatchObject({ allDone: true, taskGoalComplete: false });
    facts.set('one', { ...late, assessedGoalVersion: task!.goalUpdatedAt });
    expect((await cleanup.summary(path))?.taskGoalComplete).toBe(true);
    await expect(tasks.request({ op: 'set_goal', id, goal: null })).rejects.toThrow(/changed/);
    await tasks.request({ op: 'set_goal', id, goal: null, expectedUpdatedAt: task!.goalUpdatedAt });
    expect((await cleanup.summary(path))?.taskGoalComplete).toBeUndefined();
  });

  it('stops a busy conversation only after shared approval, and keeps the task and sibling running', async () => {
    const { path } = await create();
    const one = await record(path, 'one', 'active', true);
    const two = await record(path, 'two', 'active', true);
    const profiles = new UserProfiles(join(root, 'profiles.json'));
    await profiles.load();
    for (const user of ['Alice', 'Bob']) {
      await profiles.link(user, { conversationId: 'one', workspacePath: path });
    }
    const rotation = new Rotation({ profiles, facts, tasks: () => [], emit: () => {}, participants: () => ['Alice', 'Bob'], cleanup });
    const stops: Array<string> = [];
    const slot = live.get('one')!;
    slot.conversationSurface = {
      async dispatch(command: { type: string }) {
        stops.push(command.type);
        facts.set('one', { phase: 'blocked', since: 2, revision: 'stopped' });
        rotation.changed('one', path);
      },
    } as ManagedSlot['conversationSurface'];
    const request = await action(path, 'conversation');
    await expect(rotation.action('Alice', request)).rejects.toThrow(/active/);
    const start = async () => {
      await rotation.action('Alice', { ...request, abort: true });
      const [pending] = (await rotation.snapshot('Bob')).archives;
      expect(pending.abort).toBe(true);
      return pending.id;
    };
    await rotation.action('Bob', { op: 'control', id: await start(), action: 'cancel' });
    const id = await start();
    expect(stops).toEqual([]);
    expect(metadata.isArchived(one)).toBe(false);
    await rotation.action('Bob', { op: 'control', id, action: 'now' });
    expect(stops).toEqual(['abort']);
    expect(archived).toEqual(new Map([['one', one]]));
    expect(metadata.isArchived(one)).toBe(true);
    expect(metadata.isArchived(two)).toBe(false);
    expect([...live.keys()]).toEqual(['two']);
    await tasks.verify(path);
  });

  it('does not abort the resident or archive the conversation underneath a guest', async () => {
    const file = await record(primary, 'one', 'done', true);
    const slot = live.get('one')!;
    const dispatch = vi.fn();
    slot.guestActive = () => true;
    slot.conversationSurface = { dispatch } as unknown as ManagedSlot['conversationSurface'];
    const request = await action(primary, 'conversation');
    await expect(cleanup.commit(primary, { ...request, abort: true })).rejects.toThrow('guest Agent');
    expect(dispatch).not.toHaveBeenCalled();
    expect(metadata.isArchived(file)).toBe(false);
    expect(live.get('one')).toBe(slot);
  });

  it('leaves the conversation open and unarchived when stopping fails', async () => {
    const file = await record(primary, 'one', 'active', true);
    live.get('one')!.conversationSurface = {
      async dispatch() {
        throw new Error('abort_timeout');
      },
    } as ManagedSlot['conversationSurface'];
    const request = { ...(await action(primary, 'conversation')), abort: true as const };
    await expect(cleanup.commit(primary, request)).rejects.toThrow('abort_timeout');
    expect(metadata.isArchived(file)).toBe(false);
    expect(live.has('one')).toBe(true);
    expect(archived.size).toBe(0);
  });

  it('attributes an entire task archive to the queue user', async () => {
    const { path } = await create();
    await record(path, 'one', 'done');
    const profiles = new UserProfiles(join(root, 'profiles.json'));
    await profiles.load();
    await profiles.link('Alice', { conversationId: 'one', workspacePath: path });
    const rotation = new Rotation({ profiles, facts, tasks: () => [], emit: () => {}, participants: () => ['Alice'], cleanup });
    await rotation.action('Alice', await action(path));
    expect(tasks.getByPath(path)).toMatchObject({ state: 'archived', archivedBy: 'Alice', archivedAt: expect.any(Number) });
  });

  it('archives a final reply after disconnect without retiring the task or its other conversations', async () => {
    const { path } = await create();
    const reply = await record(path, 'one', 'blocked', true);
    const sibling = await record(path, 'two', 'done');
    const profiles = new UserProfiles(join(root, 'profiles.json'));
    await profiles.load();
    await profiles.link('Alice', { conversationId: 'one', workspacePath: path });
    const rotation = new Rotation({ profiles, facts, tasks: () => [], emit: () => {}, participants: () => [], cleanup });
    await rotation.archiveAfterReply('Alice', 'one', path);
    expect(metadata.isArchived(reply)).toBe(true);
    expect(metadata.isArchived(sibling)).toBe(false);
    expect(tasks.isArchived(path)).toBe(false);
  });

  it('accepts only reviewed Done work and guards the entire selected scope through final admission', async () => {
    const { path } = await create();
    const one = await record(path, 'one', 'done');
    const two = await record(path, 'two', 'blocked');
    const profiles = new UserProfiles(join(root, 'profiles.json'));
    await profiles.load();
    let participant: string | undefined;
    const rotation = new Rotation({
      profiles,
      facts,
      tasks: () => [],
      emit: () => {},
      participants: (ids) => (participant && ids.includes(participant) ? ['Alice'] : []),
      cleanup,
    });
    const options = async () => (await rotation.inspectCompletion(path, 'one')).options;
    expect((await rotation.inspectCompletion(path, 'two')).options).toEqual([
      { scope: 'conversation', blocked: expect.any(String) },
      { scope: 'task', blocked: expect.any(String) },
    ]);
    const [conversation, task] = await options();
    expect(task.blocked).toMatch(/Done/);
    facts.set('two', { phase: 'done', since: 2, revision: 'second' });
    await expect(rotation.acceptCompletion(path, 'one', 'conversation', conversation.reviewToken!)).rejects.toThrow(/changed/);
    participant = 'two';
    const [allowed, denied] = await options();
    expect(denied.blocked).toMatch(/queue/);
    await rotation.acceptCompletion(path, 'one', 'conversation', allowed.reviewToken!);
    expect(metadata.isArchived(one)).toBe(true);
    expect(metadata.isArchived(two)).toBe(false);
    participant = undefined;
    const [last, whole] = (await rotation.inspectCompletion(path, 'two')).options;
    expect(last.reviewToken).toBeTruthy();
    const accept = () => rotation.acceptCompletion(path, 'two', 'task', whole.reviewToken!);
    const commit = cleanup.commit.bind(cleanup);
    cleanup.commit = (...args) => {
      participant = 'two';
      return commit(...args);
    };
    await expect(accept()).rejects.toThrow(/queue/);
    expect(metadata.isArchived(two)).toBe(false);
    await tasks.verify(path);
    participant = undefined;
    cleanup.commit = commit;
    await accept();
    expect(metadata.isArchived(two)).toBe(true);
    expect(tasks.isArchived(path)).toBe(true);
    expect(profiles.summaries()).toHaveLength(0);
  });

  it('archives only the selected conversation in a primary workspace, never the repository or its tasks', async () => {
    const task = await create();
    const first = await record(primary, 'one', 'done', true);
    const second = await record(primary, 'two', 'done');
    expect(await cleanup.summary(primary)).toBeUndefined();
    await expect(cleanup.commit(primary, await action(primary))).rejects.toThrow();
    await cleanup.commit(primary, await action(primary, 'conversation'));
    expect(metadata.isArchived(first)).toBe(true);
    expect(metadata.isArchived(second)).toBe(false);
    expect(archived).toEqual(new Map([['one', first]]));
    expect(live.size).toBe(0);
    await tasks.verify(task.path);
  });

  it('protects a task with an external sibling and requires fresh consent before aborting its turn', async () => {
    const { path } = await create();
    const pi = await record(path, 'one', 'done');
    const original = await action(path);
    const active = Promise.withResolvers<'cancelled'>();
    let cancelled = false;
    const service = await ExternalConversations.load({
      directory: join(root, 'external'),
      harnesses: () => [
        {
          id: 'fixture',
          label: 'Fixture',
          open: async () => ({
            externalId: 'provider-id',
            prompt: () => active.promise,
            async cancel() {
              cancelled = true;
              active.resolve('cancelled');
            },
            async dispose() {},
          }),
        },
      ],
      registerMcp: async () => ({ server: { name: 'pimote', url: 'http://localhost/mcp', headers: [] } }),
    });
    hosted = createExternalConversationManagement(service, {
      prepare: async () => {},
      opened: async () => {},
      archived: async () => {},
    });
    try {
      const slot = await service.create(path, 'fixture');
      const conversationId = slot.id;
      expect(await cleanup.summary(path)).toMatchObject({ remaining: 2, allDone: false });
      await expect(cleanup.commit(path, original)).rejects.toThrow(/changed/);
      await expect(cleanup.commit(path, await action(path))).rejects.toThrow(/Done/);
      const initial = hosted.rotationFact(conversationId)!;
      expect(initial.phase).toBe('new');
      const beforeRun = { ...(await action(path, 'conversation')), conversationId, revision: initial.revision };
      await slot.prompt({ text: 'Work' });
      await expect(cleanup.commit(path, beforeRun)).rejects.toThrow(/changed/);
      const current = hosted.rotationFact(conversationId)!;
      expect(current.phase).toBe('active');
      const running = { ...(await action(path, 'conversation')), conversationId, revision: current.revision };
      await expect(cleanup.commit(path, running)).rejects.toThrow(/active/);
      const abort = { ...running, abort: true as const };
      await expect(
        cleanup.commit(path, abort, () => {
          throw new Error('Another user joined');
        }),
      ).rejects.toThrow(/joined/);
      expect(cancelled).toBe(false);
      await cleanup.commit(path, abort);
      expect(cancelled).toBe(true);
      expect(service.getSummary(conversationId)).toMatchObject({ archived: true, liveStatus: null });
      expect(metadata.isArchived(pi)).toBe(false);
      expect(await cleanup.summary(path)).toMatchObject({ remaining: 1, allDone: true });
      expect(await hosted.unarchiveConversation(conversationId)).toMatchObject({ changed: true });
      expect(service.getLive(conversationId)).toBeUndefined();
      expect(await cleanup.summary(path)).toMatchObject({ remaining: 2, allDone: false });
      await hosted.archiveConversation(conversationId);
      await cleanup.commit(path, await action(path));
      expect(tasks.isArchived(path)).toBe(true);
    } finally {
      await service.shutdown();
    }
  });

  it('retires a mixed Pi and external task together once every remaining conversation is Done', async () => {
    const { path } = await create();
    const pi = await record(path, 'one', 'done');
    const notified: Array<string> = [];
    const service = await ExternalConversations.load({
      directory: join(root, 'external-done'),
      harnesses: () => [
        {
          id: 'fixture',
          label: 'Fixture',
          open: async () => ({
            externalId: 'provider-done',
            async prompt() {
              return 'completed';
            },
            async cancel() {},
            async dispose() {},
          }),
        },
      ],
      registerMcp: async () => ({ server: { name: 'pimote', url: 'http://localhost/mcp', headers: [] } }),
    });
    hosted = createExternalConversationManagement(service, {
      prepare: async () => {},
      opened: async () => {},
      archived: async (id) => {
        notified.push(id);
      },
    });
    try {
      const slot = await service.create(path, 'fixture');
      const extId = slot.id;
      facts.set(extId, { phase: 'done', since: 2, revision: `rev-${extId}` });
      expect(await cleanup.summary(path)).toMatchObject({ remaining: 2, allDone: true });
      await cleanup.commit(path, await action(path));
      expect(metadata.isArchived(pi)).toBe(true);
      expect(service.getSummary(extId)).toMatchObject({ archived: true, liveStatus: null });
      expect(notified).toEqual([extId]);
      expect(tasks.isArchived(path)).toBe(true);
    } finally {
      await service.shutdown();
    }
  });

  it('counts detached and unknown conversations but not archived records, leaving unfinished siblings alone', async () => {
    const { path } = await create();
    const first = await record(path, 'one', 'done', true);
    const second = await record(path, 'two');
    await metadata.setArchived(await record(path, 'old', 'blocked'), true);
    expect(await cleanup.summary(path)).toMatchObject({ remaining: 2, allDone: false });
    await expect(cleanup.affected(path, await action(path))).rejects.toThrow();
    await cleanup.commit(path, await action(path, 'conversation'));
    expect(metadata.isArchived(first)).toBe(true);
    expect(metadata.isArchived(second)).toBe(false);
    expect(await cleanup.summary(path)).toMatchObject({ remaining: 1, allDone: false });
    await tasks.verify(path);
  });

  it('archives the last Done conversation without removing its task checkout', async () => {
    const { path } = await create();
    const file = await record(path, 'one', 'done', true);
    await cleanup.commit(path, await action(path, 'conversation'));
    expect(metadata.isArchived(file)).toBe(true);
    expect(tasks.isArchived(path)).toBe(false);
    await tasks.verify(path);
  });

  it('retains records across whole-task checkout removal and restore', async () => {
    const { path, id } = await create();
    const first = await record(path, 'one', 'done', true);
    const second = await record(path, 'two', 'done');
    expect(await cleanup.summary(path)).toMatchObject({ id, name: 'Ticket', remaining: 2, allDone: true });
    expect(await cleanup.affected(path, await action(path, 'conversation'))).toEqual(['one']);
    const request = await action(path);
    expect((await cleanup.affected(path, request)).sort()).toEqual(['one', 'two']);
    await metadata.setArchived(second, true);
    await expect(cleanup.commit(path, request)).rejects.toThrow();
    await metadata.setArchived(second, false);
    await cleanup.commit(path, await action(path));
    expect(archived).toEqual(
      new Map([
        ['one', first],
        ['two', second],
      ]),
    );
    expect(tasks.isArchived(path)).toBe(true);
    await expect(realpath(path)).rejects.toThrow();
    const saved = new FileConversationMetadataStore(join(root, 'metadata.json'));
    await saved.initialize();
    for (const file of [first, second]) {
      expect(saved.isArchived(file)).toBe(true);
      expect(await readFile(file, 'utf8')).toContain(path);
    }
    await tasks.request({ op: 'restore', id, replacements: {} });
    await tasks.verify(path);
  });

  it('refuses a stale decision after new work or a new sibling even if every conversation is Done again', async () => {
    const { path } = await create();
    await record(path, 'one', 'done', true);
    await record(path, 'two', 'done');
    const original = await action(path);
    facts.set('two', { phase: 'active', since: 2, revision: 'running' });
    expect(await cleanup.summary(path)).toMatchObject({ remaining: 2, allDone: false });
    await expect(cleanup.commit(path, original)).rejects.toThrow();
    facts.set('two', { phase: 'done', since: 2, revision: 'second' });
    await expect(cleanup.commit(path, original)).rejects.toThrow();
    const updated = await action(path);
    await record(path, 'new', 'done');
    await expect(cleanup.commit(path, updated)).rejects.toThrow();
    await expect(cleanup.commit(path, { ...(await action(path)), revision: 'stale' })).rejects.toThrow();
    expect(live.has('one')).toBe(true);
    expect(archived.size).toBe(0);
    await tasks.verify(path);
  });

  it('admits the entire set before closing any slot; respects checkout, liveness, reset and last-moment consent guards', async () => {
    const { path } = await create();
    const first = await record(path, 'one', 'done', true);
    const second = await record(path, 'two', 'done', true);
    const request = await action(path);
    const attempt = () => cleanup.commit(path, request);
    const release = tasks.beginOpen(path);
    await expect(attempt()).rejects.toThrow();
    release();
    external.add(path);
    await expect(attempt()).rejects.toThrow();
    external.clear();
    busy.add('two');
    await expect(attempt()).rejects.toThrow();
    busy.clear();
    await runSlotLifecycle(live.get('two')!, 'reset', async () => {
      await expect(attempt()).rejects.toThrow();
    });
    await writeFile(join(path, 'local'), 'unpublished');
    await expect(attempt()).rejects.toThrow(/untracked/i);
    await rm(join(path, 'local'));
    await expect(
      cleanup.commit(path, request, () => {
        throw new Error('Cancelled');
      }),
    ).rejects.toThrow('Cancelled');
    expect(live.size).toBe(2);
    expect(archived.size).toBe(0);
    expect([first, second].some((file) => metadata.isArchived(file))).toBe(false);
    expect(tasks.getByPath(path)?.state).toBe('active');
    await tasks.verify(path);
    expect(notified.size).toBe(0);
    await attempt();
    expect(live.size).toBe(0);
    expect(notified).toEqual(new Set(['alice:one:archived', 'bob:one:archived', 'alice:two:archived', 'bob:two:archived']));
    expect(tasks.isArchived(path)).toBe(true);
  });

  it('keeps a Done conversation archivable after an out-of-context shell command', async () => {
    const { path } = await create();
    const file = await record(path, 'one', 'done', true);
    const request = await action(path);
    await appendFile(file, '{"type":"message","message":{"role":"bashExecution","command":"pwd","excludeFromContext":true}}\n');
    await cleanup.commit(path, request);
    expect(metadata.isArchived(file)).toBe(true);
  });

  it.each(['new sibling', 'new revision'])('rechecks after shutdown and reconciles both observers on a %s', async (change) => {
    const { path } = await create();
    const first = await record(path, 'one', 'done', true);
    const second = await record(path, 'two', 'done', true);
    shutdown.set('two', async () => {
      if (change === 'new sibling') {
        await record(path, 'new', 'blocked');
      } else {
        facts.set('one', { phase: 'blocked', since: 2, revision: 'new' });
      }
    });
    await expect(cleanup.commit(path, await action(path))).rejects.toThrow();
    expect(notified.size).toBe(0);
    expect(archived.size).toBe(0);
    expect(recovered).toEqual(new Set(['alice:one', 'bob:one', 'alice:two', 'bob:two']));
    expect([first, second].some((file) => metadata.isArchived(file))).toBe(false);
    await tasks.verify(path);
  });

  it('reconciles only the stopped runtimes if disposal fails midway through a task', async () => {
    const { path } = await create();
    const ids = ['one', 'two', 'three'];
    const files = await Promise.all(ids.map((id) => record(path, id, 'done', true)));
    const disposed: Array<string> = [];
    for (const id of ids) {
      shutdown.set(id, async () => {
        disposed.push(id);
        if (disposed.length === 2) {
          throw new Error('Failed disposal');
        }
      });
    }
    await expect(cleanup.commit(path, await action(path))).rejects.toThrow('Failed disposal');
    expect(notified.size).toBe(0);
    expect(recovered).toEqual(new Set(disposed.flatMap((id) => [`alice:${id}`, `bob:${id}`])));
    expect(live.size).toBe(3);
    expect(files.some((file) => metadata.isArchived(file))).toBe(false);
    await tasks.verify(path);
  });

  it('preserves a late checkout edit and rolls back all flags if Git refuses removal after shutdown', async () => {
    const { path } = await create();
    const first = await record(path, 'one', 'done', true);
    const second = await record(path, 'two', 'done');
    shutdown.set('one', () => writeFile(join(path, 'late'), 'do not lose'));
    await expect(cleanup.commit(path, await action(path))).rejects.toThrow(/untracked/i);
    expect(await readFile(join(path, 'late'), 'utf8')).toBe('do not lose');
    expect(notified.size).toBe(0);
    expect(recovered).toEqual(new Set(['alice:one', 'bob:one']));
    expect(live.has('one')).toBe(true);
    expect([first, second].some((file) => metadata.isArchived(file))).toBe(false);
    expect(archived.size).toBe(0);
    await tasks.verify(path);
  });

  it('does not retire the task if the archive flags cannot be persisted', async () => {
    const { path } = await create();
    const first = await record(path, 'one', 'done', true);
    await mkdir(join(root, 'metadata.json'));
    await expect(cleanup.commit(path, await action(path))).rejects.toThrow();
    expect(metadata.isArchived(first)).toBe(false);
    expect(live.has('one')).toBe(true);
    expect(archived.size).toBe(0);
    await tasks.verify(path);
  });

  it.each(['discardToken', 'preserveToken'] as const)('does not discard a newly abandoned commit during conversation shutdown with %s', async (decision) => {
    const { id, path } = await create();
    const file = await record(path, 'one', 'done', true);
    git(path, 'commit', '--allow-empty', '-qm', 'unpublished');
    const tip = git(path, 'rev-parse', 'HEAD');
    const token = (await tasks.request({ op: 'archive_review', id })).review?.token;
    expect(token).toBeTruthy();
    shutdown.set('one', async () => {
      git(path, 'commit', '--allow-empty', '-qm', 'late');
      git(path, 'reset', '--hard', tip);
    });
    await expect(cleanup.commit(path, { ...(await action(path)), [decision]: token })).rejects.toThrow(/earlier commits/i);
    expect(metadata.isArchived(file)).toBe(false);
    expect(tasks.isArchived(path)).toBe(false);
    expect(live.has('one')).toBe(true);
  });

  it('keeps the task and conversations open until the initiator confirms preserving unpublished commits', async () => {
    const { path } = await create();
    const file = await record(path, 'one', 'done', true);
    git(path, 'commit', '--allow-empty', '-qm', 'unpublished');
    const profiles = new UserProfiles(join(root, 'profiles.json'));
    await profiles.load();
    await profiles.link('Alice', { conversationId: 'one', workspacePath: path });
    const events: Array<RotationEvent> = [];
    const rotation = new Rotation({ profiles, facts, tasks: () => [], emit: (_, event) => events.push(event), participants: () => [], cleanup });
    await rotation.action('Alice', await action(path));
    const prompt = events.find((event) => event.type === 'rotation_error');
    expect(prompt?.retry?.action.preserveToken).toBeTruthy();
    expect(metadata.isArchived(file)).toBe(false);
    expect(live.has('one')).toBe(true);
    expect(tasks.isArchived(path)).toBe(false);
    await rotation.action('Alice', prompt!.retry!.action);
    expect(metadata.isArchived(file)).toBe(true);
    expect(tasks.isArchived(path)).toBe(true);
  });

  it('keeps Done conversations open when a feature branch holds the task tip until the default branch catches up', async () => {
    const { path } = await create();
    const file = await record(path, 'one', 'done', true);
    git(path, 'commit', '--allow-empty', '-qm', 'work');
    git(path, 'branch', 'feature');
    await expect(cleanup.commit(path, await action(path))).rejects.toThrow(/feature.*not merged into main/);
    expect(metadata.isArchived(file)).toBe(false);
    expect(live.has('one')).toBe(true);
    git(primary, 'merge', '--ff-only', 'feature');
    await cleanup.commit(path, await action(path));
    expect(tasks.isArchived(path)).toBe(true);
  });

  it('verifies squash evidence retained from individually archived conversations instead of trusting detached HEAD', async () => {
    const { path } = await create();
    await record(path, 'one', 'done', true);
    const file = await record(path, 'merged', 'done');
    await metadata.setArchived(file, true);
    await writeFile(join(path, 'file'), 'change');
    git(path, 'commit', '-qam', 'detached work');
    await expect(cleanup.commit(path, await action(path))).rejects.toThrow(/final commit.*not on.*branch/i);
    await writeFile(join(primary, 'file'), 'change');
    git(primary, 'commit', '-qam', 'squashed');
    landed.set('merged', { repo: git(primary, 'rev-parse', 'HEAD') });
    await cleanup.commit(path, await action(path));
    expect(tasks.isArchived(path)).toBe(true);
  });
});
