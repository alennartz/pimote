import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentText, fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentSystemMessage } from '@earendil-works/pi-ai';
import { createAgentSessionFromServices, createAgentSessionServices, ModelRuntime, SessionManager } from '@earendil-works/pi-coding-agent';
import { registerProvider } from '@pimote/sdk/subagents';
import type { SubagentPresentationProvider } from '@pimote/sdk/subagents';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { encodeReply, CONVERSATION_MESSAGE_TYPE } from '../../shared/dist/index.js';
import type { PimoteAgentMessage, TaskWorkspace } from '../../shared/dist/index.js';
import { parseConfig } from './config.js';
import { createPimoteDocsExtension } from './pimote-docs/index.js';
import type { PushNotificationService } from './push-notification.js';
import { RotationFacts } from './rotation-facts.js';
import { PimoteConversationManager } from './conversation-manager.js';
import { ConversationDelivery } from './conversation-message.js';
import { ConversationRecords, resolveConversationAcrossWorkspaces } from './conversation-records.js';
import { FileConversationMetadataStore } from './conversation-metadata.js';
import { dismissSlotUi, waitForSlotUiResponse } from './conversation-slot.js';
import { CONVERSATION_IDLE_MARKER } from './conversation-resume.js';
import type { SubagentHost } from './subagent-host.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function openRoot(conversationDoneCriteria?: string, goal?: string) {
  const cwd = await mkdtemp(join(tmpdir(), 'pimote-rotation-'));
  const agentDir = join(cwd, 'agent');
  await mkdir(agentDir);
  vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
  const taskGoal: Pick<TaskWorkspace, 'goal' | 'goalUpdatedAt'> = { goal };
  const config = parseConfig(JSON.stringify({ roots: [cwd], conversationDoneCriteria }));
  const faux = fauxProvider();
  const runtime = await ModelRuntime.create({ authPath: join(cwd, 'auth.json'), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  runtime.registerNativeProvider(faux.provider);
  vi.spyOn(ModelRuntime, 'create').mockResolvedValue(runtime);
  const changed = vi.fn();
  const dispatch = vi.fn();
  const store = join(cwd, 'rotation.json');
  const managers = new Set<PimoteConversationManager>();
  onTestFinished(async () => {
    for (const manager of managers) {
      await manager.dispose();
    }
    await rm(cwd, { recursive: true, force: true });
  });
  const records = new ConversationRecords();
  const metadata = new FileConversationMetadataStore(join(cwd, 'metadata.json'));
  async function start() {
    const facts = new RotationFacts(store, changed);
    await facts.load();
    const push = { notify: async () => {} } as unknown as PushNotificationService;
    const delivery: ConversationDelivery = new ConversationDelivery('', () => manager, {
      find: (id) => resolveConversationAcrossWorkspaces(records, [cwd], config.managerRoot, id),
      isArchived: (path) => metadata.isArchived(path),
    });
    const manager = await PimoteConversationManager.create(config, push, {
      delivery,
      rotationFacts: facts,
      rotationDispatch: dispatch,
      pimoteDocsFactory: createPimoteDocsExtension(),
      taskWorkspaces:
        goal !== undefined
          ? {
              primaryFor: () => join(cwd, 'project'),
              beginOpen: () => () => {},
              verify: async () => {},
              getByPath: (path) =>
                path === cwd
                  ? {
                      id: 'task',
                      primary: join(cwd, 'project'),
                      path: cwd,
                      name: 'Migration',
                      state: 'active',
                      createdAt: 1,
                      ...taskGoal,
                      checkouts: [{ name: 'project', mode: 'worktree', source: join(cwd, 'project') }],
                    }
                  : undefined,
            }
          : undefined,
    });
    managers.add(manager);
    return { facts, manager };
  }
  const { facts, manager } = await start();
  const id = await manager.openConversation(cwd);
  const slot = manager.getSlot(id)!;
  await slot.session.setModel(faux.getModel());
  return { cwd, agentDir, runtime, id, facts, manager, start, slot, faux, changed, dispatch, store, taskGoal, metadata };
}

it('starts and steers the original conversation, resuming it after close but never after archive', async () => {
  const { cwd, facts, manager, slot, faux, id, metadata } = await openRoot();
  const senderId = await manager.openConversation(cwd);
  const sender = manager.getSlot(senderId)!.session;
  sender.setSessionName('Review');
  const send = (conversationId: string, message: string) => sender.state.tools.find((tool) => tool.name === 'pimote_send_message')!.execute('send', { conversationId, message });
  faux.setResponses([declareDone(), fauxAssistantMessage('Finished.')]);
  await slot.session.prompt('Finish.');
  await slot.session.waitForIdle();
  expect(facts.get(id)?.phase).toBe('done');

  const surface = slot.conversationSurface!;
  const live: Array<PimoteAgentMessage> = [];
  surface.subscribe((event) => {
    if (event.type === 'message_end' && event.message.customType === CONVERSATION_MESSAGE_TYPE) {
      live.push(event.message);
    }
  });
  const requests: Array<Array<string>> = [];
  const capture = (messages: Parameters<typeof getCurrentSystemMessage>[0]) => {
    requests.push(messages.filter((message) => message.role === 'user').map((message) => contentText(message.content, '')));
  };
  const inFlight = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  faux.setResponses([
    async (context) => {
      capture(context.messages);
      inFlight.resolve();
      await release.promise;
      return declareDone();
    },
    (context) => {
      capture(context.messages);
      return fauxAssistantMessage('Build and tests checked.');
    },
  ]);
  const bodies = ['Check the build.', '  And the tests.\n'];
  try {
    await expect(send(id, bodies[0])).resolves.toMatchObject({ structuredContent: { conversationId: id, outcome: 'started' } });
    expect(facts.get(id)?.phase).toBe('active');
    await inFlight.promise;
    await expect(send(id, bodies[1])).resolves.toMatchObject({ structuredContent: { conversationId: id, outcome: 'queued' } });
  } finally {
    release.resolve();
    await slot.session.waitForIdle();
  }
  expect(facts.get(id)?.phase).toBe('blocked');
  const attribution = live[0].content[0].text;
  expect(attribution).toContain(`Message from agent conversation "Review" (conversationId: ${senderId})`);
  expect(attribution).toContain('visible to the user, not the sending agent');
  expect(attribution).toContain('must use pimote_send_message');
  const first = ['Finish.', attribution + bodies[0]];
  expect(requests).toEqual([first, [...first, attribution + bodies[1]]]);
  const expected = bodies.map((body) => ({
    customType: CONVERSATION_MESSAGE_TYPE,
    display: true,
    details: { conversationId: senderId, conversationName: 'Review', workspacePath: cwd },
    content: [
      { type: 'text', text: attribution },
      { type: 'text', text: body },
    ],
  }));
  const branch = SessionManager.open(slot.session.sessionFile!).getBranch();
  const saved = branch.filter((entry) => entry.type === 'custom_message' && entry.customType === CONVERSATION_MESSAGE_TYPE);
  expect(saved).toMatchObject(expected);
  expect(live).toMatchObject(expected.map((message, i) => ({ ...message, role: 'custom', entryId: saved[i].id })));
  const history = surface.history.window({ anchor: { kind: 'tail' }, count: 10 });
  expect(history.entries.flatMap(({ message }) => (message?.customType === CONVERSATION_MESSAGE_TYPE ? [message] : []))).toEqual(live);
  const users = (await surface.getMessages()).filter((message) => message.role === 'user');
  expect(users.map((message) => contentText(message.content))).toEqual(['Finish.']);
  await expect(send(senderId, 'Loop')).rejects.toThrow(/own conversation/);
  const path = slot.session.sessionFile!;
  await manager.closeConversation(id);
  faux.setResponses([fauxAssistantMessage('Resumed.')]);
  await expect(send(id, 'One more thing.')).resolves.toMatchObject({ structuredContent: { conversationId: id, outcome: 'started' } });
  const resumed = manager.getSlot(id)!;
  await resumed.session.waitForIdle();
  expect(resumed.session.sessionFile).toBe(path);
  expect(resumed.observers.size).toBe(0);
  expect(resumed.session.messages.filter((message) => message.role === 'custom' && message.customType === CONVERSATION_MESSAGE_TYPE)).toHaveLength(3);
  await manager.closeConversation(id);
  await metadata.setArchived(path, true);
  await expect(send(id, 'Do not wake.')).rejects.toThrow(/archived/);
  expect(manager.getSlot(id)).toBeNull();
  expect(metadata.isArchived(path)).toBe(true);
  await expect(send('missing', 'Unknown.')).rejects.toThrow(/not found/);
});

it('archives only the requested follow-up on a clean idle, even without another Done declaration', async () => {
  const { facts, manager, slot, faux, id } = await openRoot();
  const archive = vi.fn(async () => {});
  manager.onArchiveAfterReply = archive;
  faux.setResponses([declareDone(), fauxAssistantMessage('Finished.')]);
  await slot.session.prompt('Finish.');
  await slot.session.waitForIdle();
  const archiveAfterReplyRevision = facts.get(id)!.revision;
  const send = async () => {
    faux.setResponses([fauxAssistantMessage('Updated.')]);
    await slot.conversationSurface!.dispatch({ type: 'submit_chat_message', delivery: 'steer', message: 'One last edit.', archiveAfterReplyRevision }, { username: 'Sam' });
    await slot.session.waitForIdle();
  };
  await send();
  expect(archive).toHaveBeenCalledWith('Sam', id, slot.workspacePath);
  expect(facts.get(id)?.phase).toBe('blocked');
  await send();
  expect(archive).toHaveBeenCalledTimes(1);
});

const commit = 'a'.repeat(40);
const declareDone = () => fauxAssistantMessage(fauxToolCall('pimote_conversation_done', { landed: [{ name: 'project', commit }] }));

it('keeps an empty root out of the queue, waits for all dialogs during work, and never infers Done from prose', async () => {
  const { facts, manager, slot, faux, id, changed, cwd } = await openRoot();
  expect(facts.get(id)?.phase).toBe('new');
  expect(changed).toHaveBeenCalledWith(id, cwd);
  const phases: Array<string | undefined> = [];
  faux.setResponses([
    async () => {
      phases.push(facts.get(id)?.phase);
      const dialogs = ['a', 'b'].map((requestId) => waitForSlotUiResponse(slot, requestId, { type: 'extension_ui_request', requestId, method: 'confirm', title: 'Continue?' }));
      phases.push(facts.get(id)?.phase);
      dismissSlotUi(slot, 'a', true);
      phases.push(facts.get(id)?.phase);
      dismissSlotUi(slot, 'b', true);
      await Promise.all(dialogs);
      phases.push(facts.get(id)?.phase);
      return fauxAssistantMessage('All requested work is done. Nothing left.');
    },
  ]);
  await slot.session.prompt('Ship it.');
  await slot.session.waitForIdle();
  expect(phases).toEqual(['active', 'blocked', 'blocked', 'active']);
  const blocked = facts.get(id);
  expect(blocked?.phase).toBe('blocked');
  const file = slot.session.sessionFile;
  await manager.closeConversation(id);
  await manager.openConversation(slot.workspacePath, file);
  expect(facts.get(id)).toEqual(blocked);
});

it('shares a task goal across conversations without making it a condition of conversation completion', async () => {
  const goal = 'Migrate the database.\nKeep the service online.';
  const { cwd, facts, manager, slot, faux, id, start } = await openRoot('Finish the requested step.', goal);
  const second = await manager.openConversation(cwd);
  const other = manager.getSlot(second)!.session;
  await other.setModel(faux.getModel());
  const prompts: Array<string | undefined> = [];
  for (const [session, args] of [
    [slot.session, {}],
    [other, { taskGoalComplete: true }],
  ] as const) {
    expect(session.getToolDefinition('pimote_conversation_done')?.parameters).toHaveProperty('properties.taskGoalComplete.type', 'boolean');
    faux.setResponses([
      (context) => {
        const sections = getCurrentSystemMessage(context.messages)?.sections;
        prompts.push(sections?.['task-goal']);
        return fauxAssistantMessage(fauxToolCall('pimote_conversation_done', args));
      },
      fauxAssistantMessage('Finished.'),
    ]);
    await session.prompt('Finish this step.');
    await session.waitForIdle();
  }
  expect(prompts).toEqual([expect.stringContaining(goal), expect.stringContaining(goal)]);
  expect(facts.get(id)?.phase).toBe('done');
  expect(facts.get(id)?.taskGoalComplete).toBeUndefined();
  await manager.dispose();
  const restarted = await start();
  expect(restarted.facts.get(second)).toMatchObject({ phase: 'done', taskGoalComplete: true, assessedGoalVersion: 0 });
});

it('gives an independently loaded child the live task goal, docs and quote context without root completion authority', async () => {
  const { slot, faux, cwd, agentDir, runtime, taskGoal } = await openRoot(undefined, 'Plan the migration');
  const childCwd = await mkdtemp(join(tmpdir(), 'pimote-task-child-'));
  onTestFinished(() => rm(childCwd, { recursive: true, force: true }));
  let extensionFactories: ReturnType<Parameters<NonNullable<SubagentPresentationProvider['setChildExtensionFactory']>>[0]> = [];
  const unsubscribe = registerProvider(slot.eventBusRef.current!, {
    setChildExtensionFactory(factory) {
      extensionFactories = factory({ cwd: childCwd, path: ['worker', 'nested'] });
    },
    snapshot: () => ({ sequence: 0, ready: true, nodes: [] }),
    subscribe: () => () => {},
    acquire: async () => {
      throw new Error('No child view');
    },
    stop: async () => {},
    setHold: async () => {},
    teardown: async ({ path }) => ({ path, removed: false }),
    resurrect: async ({ path }) => ({ path }),
    presenters: { toolNames: [], customTypes: [], presentToolCall: () => undefined, presentMessage: () => undefined, runningToolProgress: () => undefined },
  });
  onTestFinished(unsubscribe);
  const services = await createAgentSessionServices({
    cwd: childCwd,
    agentDir,
    modelRuntime: runtime,
    resourceLoaderOptions: { extensionFactories: [...extensionFactories] },
  });
  const { session: child } = await createAgentSessionFromServices({ services, sessionManager: SessionManager.inMemory(childCwd), model: faux.getModel() });
  onTestFinished(() => child.dispose());
  await child.bindExtensions({});
  expect(child.sessionManager.getCwd()).not.toBe(cwd);
  const task = encodeReply(
    [{ ref: 'p', source: 'p', title: 'Step', body: '', passage: { conversationId: 's', message: 'row:1', block: 'b', start: 0, end: 4, excerpt: 'Step' } }],
    'Work on the assigned step.',
  );
  for (const goal of ['Plan the migration', 'Ship the migration', undefined]) {
    taskGoal.goal = goal;
    const seen: Array<NonNullable<ReturnType<typeof getCurrentSystemMessage>>['sections']> = [];
    let request = '';
    faux.setResponses([
      (context) => {
        request = contentText(context.messages.findLast((message) => message.role === 'user')!.content);
        seen.push(getCurrentSystemMessage(context.messages)?.sections);
        return fauxAssistantMessage('Finished the assigned step.');
      },
    ]);
    await child.prompt(task);
    expect(request).toBe('<quote>\n  <excerpt>Step</excerpt>\n</quote>\n\nWork on the assigned step.');
    expect(seen).toHaveLength(1);
    const [sections] = seen;
    expect(sections?.output).toContain('docs/shipped/markdown.md');
    expect(sections?.['task-goal']).toEqual(goal ? expect.stringContaining(goal) : undefined);
    expect(sections?.['conversation-completion-criteria']).toBeUndefined();
  }
  expect(child.getToolDefinition('pimote_conversation_done')).toBeUndefined();
  expect(child.getToolDefinition('pimote_send_message')).toBeUndefined();
});

it('refreshes the goal and completion tool between runs and ties assessments to the goal shown', async () => {
  const { slot, faux, facts, id, taskGoal } = await openRoot(undefined, '');
  const { session } = slot;
  const prompts: Array<string | undefined> = [];
  async function finish(revise?: () => void) {
    faux.setResponses([
      (context) => {
        prompts.push(getCurrentSystemMessage(context.messages)?.sections?.['task-goal']);
        revise?.();
        return fauxAssistantMessage(fauxToolCall('pimote_conversation_done', prompts.at(-1) ? { taskGoalComplete: true } : {}));
      },
      fauxAssistantMessage('Finished.'),
    ]);
    await session.prompt('Finish this step.');
    await session.waitForIdle();
    expect(facts.get(id)?.phase).toBe('done');
  }
  const tool = () => session.getToolDefinition('pimote_conversation_done')?.parameters;
  expect(tool()).not.toHaveProperty('properties.taskGoalComplete');
  taskGoal.goal = 'Plan the migration';
  taskGoal.goalUpdatedAt = 1;
  await finish(() => {
    taskGoal.goal = 'Ship the migration';
    taskGoal.goalUpdatedAt = 2;
  });
  expect(tool()).toHaveProperty('properties.taskGoalComplete');
  expect(facts.get(id)).toMatchObject({ taskGoalComplete: true, assessedGoalVersion: 1 });
  await finish();
  expect(facts.get(id)).toMatchObject({ taskGoalComplete: true, assessedGoalVersion: 2 });
  taskGoal.goal = undefined;
  taskGoal.goalUpdatedAt = 3;
  await finish();
  expect(tool()).not.toHaveProperty('properties.taskGoalComplete');
  expect(prompts).toEqual([expect.stringContaining('Plan the migration'), expect.stringContaining('Ship the migration'), undefined]);
});

it('settles an explicit root declaration, preserving the exact Done clock and evidence while detached and across a restart', async () => {
  const { facts, manager, start, slot, faux, id, cwd } = await openRoot('Finish the acceptance run.');
  const session = slot.session;
  const tool = session.getToolDefinition('pimote_conversation_done');
  expect([tool?.description, tool?.promptSnippet, ...(tool?.promptGuidelines ?? [])].join(' ')).not.toContain('Finish the acceptance run.');
  expect(tool?.parameters).not.toHaveProperty('properties.taskGoalComplete');
  expect(session.getToolDefinition('pimote_task_ready')).toBeUndefined();
  const phases: Array<string | undefined> = [];
  let criteria: string | undefined;
  let taskGoal: string | undefined;
  let rules: string | undefined;
  faux.setResponses([
    (context) => {
      const sections = getCurrentSystemMessage(context.messages)?.sections;
      criteria = sections?.['conversation-completion-criteria'];
      taskGoal = sections?.['task-goal'];
      rules = sections?.rules;
      return declareDone();
    },
    () => {
      phases.push(facts.get(id)?.phase);
      return fauxAssistantMessage('Acceptance passed.');
    },
  ]);
  await session.prompt('Finish.');
  await session.waitForIdle();
  expect(criteria).toContain('Finish the acceptance run.');
  expect(taskGoal).toBeUndefined();
  expect(rules).toContain('pimote_conversation_done');
  expect(phases).toEqual(['active']);
  const done = facts.get(id);
  expect(done?.phase).toBe('done');
  const file = session.sessionFile!;
  session.setSessionName('Complete assignment');
  await manager.dispose();
  const restarted = await start();
  expect(restarted.facts.get(id)).toEqual(done);
  expect(restarted.facts.landed(id)).toEqual({ project: commit });
  await restarted.manager.openConversation(cwd, file);
  expect(restarted.facts.get(id)).toEqual(done);
  const reopened = restarted.manager.getSlot(id)!;
  await reopened.session.setModel(faux.getModel());
  faux.setResponses([fauxAssistantMessage('I have a question.')]);
  await reopened.session.prompt('One more thing.');
  await reopened.session.waitForIdle();
  expect(restarted.facts.get(id)?.phase).toBe('blocked');
  expect(restarted.facts.get(id)?.revision).not.toBe(done?.revision);
  expect(restarted.facts.landed(id)).toBeUndefined();
});

it.each([{ type: 'compact' }, { type: 'submit_chat_message', delivery: 'steer', message: '/compact keep decisions' }] as const)(
  'advances the sender during manual compaction via $type and returns Done to Blocked without another turn',
  async (command) => {
    const { facts, slot, faux, id, dispatch } = await openRoot();
    const { session } = slot;
    faux.setResponses([fauxAssistantMessage('First step.'), declareDone(), fauxAssistantMessage('Finished.')]);
    await session.prompt('Start.');
    await session.prompt('Finish.');
    await session.waitForIdle();
    expect(facts.get(id)?.phase).toBe('done');

    vi.spyOn(session.settingsManager, 'getCompactionSettings').mockReturnValue({ enabled: false, reserveTokens: 1024, keepRecentTokens: 1 });
    const phases: Array<string | undefined> = [];
    faux.setResponses([
      () => {
        phases.push(facts.get(id)?.phase);
        expect(dispatch).toHaveBeenCalledExactlyOnceWith(id, ['Sam']);
        return fauxAssistantMessage('Summary of the work.');
      },
      fauxAssistantMessage('Summary of the turn.'),
    ]);
    await slot.conversationSurface!.dispatch(command, { username: 'Sam' });
    expect(phases).toEqual(['active']);
    expect(facts.get(id)?.phase).toBe('blocked');
    expect(facts.landed(id)).toBeUndefined();
  },
);

it('revokes a declaration on a continuation and invalidates stale approvals as soon as more chat is pending', async () => {
  const { facts, slot, faux, id, changed, dispatch } = await openRoot();
  const phases: Array<string | undefined> = [];
  faux.setResponses([
    declareDone(),
    async () => {
      await slot.session.followUp('Not quite, check again.');
      return fauxAssistantMessage('Finished.');
    },
    () => {
      phases.push(facts.get(id)?.phase);
      return fauxAssistantMessage('There is a problem.');
    },
  ]);
  await slot.session.prompt('Check the patch.');
  await slot.session.waitForIdle();
  expect(phases).toEqual(['active']);
  expect(facts.get(id)?.phase).toBe('blocked');
  faux.setResponses([declareDone(), fauxAssistantMessage('Fixed.')]);
  await slot.session.prompt('Fix it.');
  await slot.session.waitForIdle();
  expect(facts.get(id)?.phase).toBe('done');
  const submit = (delivery: 'nextTurn' | 'steer', message: string) => slot.conversationSurface!.dispatch({ type: 'submit_chat_message', delivery, message }, { username: 'Sam' });
  await submit('nextTurn', 'Also look into the timeout.');
  const staged = facts.get(id);
  expect(staged?.phase).toBe('blocked');
  changed.mockClear();
  await submit('nextTurn', 'And the retries.');
  expect(facts.get(id)?.revision).not.toBe(staged?.revision);
  expect(changed).toHaveBeenCalledWith(id, slot.workspacePath);
  expect(dispatch).not.toHaveBeenCalled();
  faux.setResponses([fauxAssistantMessage('There is more work to do.')]);
  await submit('steer', 'Check now.');
  await slot.session.waitForIdle();
  expect(dispatch).toHaveBeenCalledWith(id, ['Sam']);
  expect(facts.get(id)?.phase).toBe('blocked');
});

it('requires children to be settled both when the root declares completion and when its run ends', async () => {
  const { facts, slot, faux, id } = await openRoot();
  const child = { state: 'running', held: false };
  slot.subagentHost = {
    snapshot: () => ({ ready: true, nodes: [child] }),
    shutdown: async () => {},
  } as unknown as SubagentHost;
  const run = async (afterDeclaration: () => void) => {
    faux.setResponses([
      declareDone(),
      () => {
        afterDeclaration();
        return fauxAssistantMessage('Review finished.');
      },
    ]);
    await slot.session.prompt('Check completion.');
    await slot.session.waitForIdle();
    return facts.get(id)?.phase;
  };
  expect(
    await run(() => {
      child.state = 'idle';
    }),
  ).toBe('blocked');
  expect(
    await run(() => {
      child.held = true;
    }),
  ).toBe('blocked');
  child.held = false;
  expect(await run(() => {})).toBe('done');
});

it('keeps a shared Team clock across repeated activity reports and restarts', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'pimote-rotation-'));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const store = join(cwd, 'rotation.json');
  const changed = vi.fn();
  const facts = new RotationFacts(store, changed);
  const id = 'team-' + crypto.randomUUID();
  facts.recordTeam(id, false);
  const idle = facts.get(id)!;
  expect(idle.phase).toBe('blocked');
  facts.recordTeam(id, true);
  const active = facts.get(id)!;
  expect(active.phase).toBe('active');
  expect(active.revision).not.toBe(idle.revision);
  facts.recordTeam(id, true);
  expect(facts.get(id)).toEqual(active);
  facts.recordTeam(id, false);
  const settled = facts.get(id)!;
  expect(settled.phase).toBe('blocked');
  expect(settled.revision).not.toBe(idle.revision);
  await facts.flush();
  const restored = new RotationFacts(store, changed);
  await restored.load();
  restored.recordTeam(id, false);
  expect(restored.get(id)).toEqual(settled);
  expect(changed).toHaveBeenCalledTimes(3);
});

it('migrates persisted phases once, preserving idle work and invalidating interrupted runs', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'pimote-rotation-'));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const store = join(cwd, 'rotation.json');
  const saved = (phase: string) => ({ anchor: cwd, fact: { phase, revision: 'original', since: 42 } });
  const agent = { created: 20, messageCount: 7 };
  await writeFile(store, JSON.stringify({ empty: saved('draft'), idle: { ...saved('waiting'), agent }, oldRun: saved('working'), run: saved('active') }));

  const facts = new RotationFacts(store, vi.fn());
  await facts.load();
  expect(facts.get('empty')).toEqual(saved('new').fact);
  expect(facts.get('idle')).toEqual(saved('blocked').fact);
  expect(facts.agentSummary('idle')).toEqual(agent);
  for (const id of ['oldRun', 'run']) {
    const interrupted = facts.get(id)!;
    expect(interrupted.phase).toBe('blocked');
    expect(interrupted.revision).not.toBe('original');
    expect(interrupted.since).toBeGreaterThan(42);
  }
  expect(JSON.parse(await readFile(store, 'utf8'))).toMatchObject({ empty: saved('new'), idle: saved('blocked') });
  const again = new RotationFacts(store, vi.fn());
  await again.load();
  for (const id of ['empty', 'idle', 'oldRun', 'run']) {
    expect(again.get(id)).toEqual(facts.get(id));
  }
});

it('sweeps orphaned conversations at boot without losing landed evidence for archived records', async () => {
  const { manager, slot, faux, id, cwd, start } = await openRoot();
  faux.setResponses([declareDone(), fauxAssistantMessage('Finished.')]);
  await slot.session.prompt('Finish.');
  await slot.session.waitForIdle();
  const orphan = await manager.openConversation(cwd);
  await manager.dispose();
  const boot = await start();
  expect(boot.facts.get(orphan)?.phase).toBe('new');
  await boot.facts.gc(new Set([id]));
  const next = await start();
  expect(next.facts.get(orphan)).toBeUndefined();
  expect(next.facts.landed(id)).toEqual({ project: commit });
});

it('retries a failed snapshot without another conversation event', async () => {
  const { facts, manager, id, cwd, store } = await openRoot();
  const removed = await manager.openConversation(cwd);
  await manager.closeConversation(removed);
  await facts.flush();
  await rm(store);
  await mkdir(store);
  try {
    facts.clear(removed);
    await expect(facts.flush()).rejects.toThrow();
  } finally {
    await rm(store, { recursive: true, force: true });
  }
  await vi.waitFor(
    async () => {
      const recovered = new RotationFacts(store, () => {});
      await recovered.load();
      expect(recovered.get(id)).toEqual(facts.get(id));
      expect(recovered.get(removed)).toBeUndefined();
    },
    { timeout: 3000 },
  );
});

it('rejects stale completions after transcript changes or a root replacement', async () => {
  const { facts, manager, slot, faux, id, cwd } = await openRoot();
  faux.setResponses([declareDone(), fauxAssistantMessage('Finished.')]);
  await slot.session.prompt('Finish.');
  await slot.session.waitForIdle();
  expect(facts.get(id)?.phase).toBe('done');
  const file = slot.session.sessionFile!;
  const oldState = slot.slotState;
  await slot.runtime.newSession();
  const fresh = slot.session.sessionId;
  oldState.rotationDispatch?.(['Pat']);
  expect(facts.get(fresh)?.phase).toBe('new');
  expect(facts.get(id)?.phase).toBe('done');
  const external = SessionManager.open(file);
  external.appendMessage({ role: 'user', content: 'Another question', timestamp: Date.now() });
  external.appendCustomEntry(CONVERSATION_IDLE_MARKER);
  await manager.openConversation(cwd, file);
  expect(facts.get(id)?.phase).toBe('blocked');
  expect(facts.landed(id)).toBeUndefined();
});
