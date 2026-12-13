// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { fromStore, writable } from 'svelte/store';
import type {
  AgentPath,
  PimoteAgentMessage,
  PimoteMessageContent,
  PimoteSubagentPresentation,
  SubagentNodeSnapshot,
  SubagentOperationKind,
  SubagentPresentationData,
  SubagentPresentationState,
} from '@pimote/shared';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
import { connection } from '#lib/stores/connection.svelte.js';
import Message from './Message.svelte';
import type { MessageToolExecution } from './Message.svelte';

let component: ReturnType<typeof mount> | undefined;

const resurrectionRoot = 'resurrection-root';
const awaitRoot = 'await-root';
const messageRoot = 'message-identity-root';
const usage = { input: 5, output: 6, cacheRead: 7, cacheWrite: 8, cost: 0.015, turns: 2 };

afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  sessionRegistry.clearSubagentRoot(resurrectionRoot);
  sessionRegistry.clearSubagentRoot(awaitRoot);
  sessionRegistry.clearSubagentRoot(messageRoot);
  if (sessionRegistry.sessions[awaitRoot]) {
    sessionRegistry.removeSession(awaitRoot);
  }
  if (sessionRegistry.sessions[messageRoot]) {
    sessionRegistry.removeSession(messageRoot);
  }
  document.body.replaceChildren();
});

function presentation(data: SubagentPresentationData, state: SubagentPresentationState = 'complete', path: AgentPath = ['team']): PimoteSubagentPresentation {
  return { kind: data.operation, state, path, data };
}

function assistantWith(card: PimoteSubagentPresentation | undefined): PimoteAgentMessage {
  const operationCall: PimoteMessageContent = { type: 'tool_call', toolCallId: 'operation-call', toolName: 'subagent', args: {} };
  if (card) {
    operationCall.presentation = card;
  }
  return {
    role: 'assistant',
    entryId: 'assistant-entry',
    content: [{ type: 'text', text: 'I will ask the worker.' }, operationCall, { type: 'tool_call', toolCallId: 'read-call', toolName: 'read', args: { path: 'config.json' } }],
  };
}

function customWith(cards: ReadonlyArray<PimoteSubagentPresentation> | undefined): PimoteAgentMessage {
  const message: PimoteAgentMessage = { role: 'custom', customType: 'subagents', content: [{ type: 'text', text: 'Agent team/worker settled.' }] };
  if (cards) {
    message.presentations = cards;
  }
  return message;
}

type RenderOptions = { rootSessionId?: string; agentPath?: AgentPath; readOnly?: boolean; toolExecutions?: Record<string, MessageToolExecution> };

async function renderMessage(initial: PimoteAgentMessage, options: RenderOptions = {}) {
  const messages = writable<PimoteAgentMessage>(initial);
  const current = fromStore(messages);
  const target = document.createElement('div');
  document.body.append(target);
  component = mount(Message, {
    target,
    props: {
      get message() {
        return current.current;
      },
      subagentRootSessionId: options.rootSessionId ?? '',
      agentPath: options.agentPath,
      readOnly: options.readOnly ?? false,
      toolExecutions: options.toolExecutions ?? {},
    },
  });
  await tick();
  return {
    target,
    async update(next: PimoteAgentMessage) {
      messages.set(next);
      await tick();
    },
  };
}

async function renderToolCard(card: PimoteSubagentPresentation, options: RenderOptions = {}) {
  const rendered = await renderMessage(assistantWith(card), options);
  return {
    target: rendered.target,
    update: (next: PimoteSubagentPresentation) => rendered.update(assistantWith(next)),
  };
}

async function renderCustomCards(cards: ReadonlyArray<PimoteSubagentPresentation>, options: RenderOptions = {}) {
  return renderMessage(customWith(cards), options);
}

function card(target: HTMLElement, kind: SubagentOperationKind): HTMLElement {
  const element = target.querySelector<HTMLElement>(`[data-subagent-kind="${kind}"]`);
  expect(element, `The ${kind} card is rendered`).not.toBeNull();
  return element!;
}

function section(target: Element, label: string): HTMLElement {
  const value = [...target.querySelectorAll<HTMLElement>('[aria-label]')].find((entry) => entry.getAttribute('aria-label') === label);
  expect(value, `The ${label} section is rendered`).toBeDefined();
  return value!;
}

function statusText(element: HTMLElement): string {
  return element.querySelector('.subagent-status')?.textContent ?? '';
}

function agentRow(element: HTMLElement, path: string): HTMLElement {
  const chip = element.querySelector(`.subagent-body [data-agent-path="${path}"]`);
  expect(chip, `The ${path} row is rendered`).not.toBeNull();
  return chip!.closest<HTMLElement>('.subagent-agent-row')!;
}

function awaitNode(path: AgentPath, extra: Partial<SubagentNodeSnapshot> = {}): SubagentNodeSnapshot {
  return {
    path,
    sessionId: path.join('-'),
    incarnation: 'first',
    state: 'running',
    usage,
    channels: [],
    waitingFor: [],
    hasSubgroup: false,
    held: false,
    ...extra,
  };
}

function attachMessageView(node: SubagentNodeSnapshot): void {
  sessionRegistry.handleEvent({
    type: 'subagent_view_snapshot',
    sessionId: messageRoot,
    childSessionId: node.sessionId,
    path: node.path,
    incarnation: node.incarnation,
    viewCursor: 1,
    state: {
      sessionId: node.sessionId,
      sessionFile: undefined,
      model: null,
      thinkingLevel: 'off',
      availableThinkingLevels: [],
      isStreaming: false,
      isCompacting: false,
      autoCompactionEnabled: true,
      messageCount: 0,
    },
    messages: [],
  });
}

function attachMessageViews(parentPath: AgentPath, attachParent = true): void {
  const child = awaitNode([...parentPath, 'worker']);
  const parent = parentPath.length > 0 ? awaitNode(parentPath, { persona: 'reviewer' }) : undefined;
  const nodes = parent ? [parent, child] : [child];
  sessionRegistry.addSession(messageRoot, '/workspace', 'workspace');
  sessionRegistry.handleEvent({ type: 'subagent_snapshot', sessionId: messageRoot, sequence: 1, ready: true, nodes });
  attachMessageView(child);
  if (parent && attachParent) {
    attachMessageView(parent);
  }
  sessionRegistry.selectSubagentView(messageRoot, child.path);
}

function messagePresentation(operation: 'send' | 'message_received' | 'respond', participant: AgentPath): PimoteSubagentPresentation {
  const owner = [...participant, 'worker'];
  switch (operation) {
    case 'send':
      return presentation(
        { operation, parameters: { to: 'parent', target: participant, message: 'Update.', expectResponse: false }, result: { phase: 'complete' } },
        'complete',
        owner,
      );
    case 'message_received':
      return presentation({ operation, parameters: { from: participant, message: 'Update.', expectResponse: false }, result: {} }, 'complete', owner);
    case 'respond':
      return presentation({ operation, parameters: { to: participant, message: 'Update.' }, result: {} }, 'complete', owner);
  }
}

async function renderMessagePresentation(value: PimoteSubagentPresentation) {
  return value.kind === 'message_received' ? renderCustomCards([value], { rootSessionId: messageRoot }) : renderToolCard(value, { rootSessionId: messageRoot });
}

function expectUsage(element: HTMLElement, input: number, output: number, turns: number): void {
  expect(element.textContent).toContain(`↑${input} ↓${output}`);
  expect(element.textContent).toContain('cache:');
  expect(element.textContent).toContain(`${turns} turns`);
}

function expectUsageBottomRight(container: HTMLElement): void {
  const usageElement = container.querySelector<HTMLElement>('.subagent-usage');
  expect(usageElement).not.toBeNull();
  expect(usageElement!.parentElement).toBe(container);
  expect(container.lastElementChild).toBe(usageElement);
}

function expectAgentState(element: HTMLElement, path: string, state: string): void {
  const chip = agentRow(element, path).querySelector('[data-agent-chip]');
  expect(chip?.getAttribute('aria-label')).toContain(`, ${state}`);
  expect(chip?.getAttribute('title')).toContain(`, ${state}`);
}

function stubIntersectionObserver(): (visible: boolean) => Promise<void> {
  const callbacks: Array<(entries: ReadonlyArray<IntersectionObserverEntry>) => void> = [];
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(callback: (entries: ReadonlyArray<IntersectionObserverEntry>) => void) {
        callbacks.push(callback);
      }
      observe() {}
      disconnect() {}
    },
  );
  return async (visible) => {
    for (const callback of callbacks) {
      callback([{ isIntersecting: visible } as IntersectionObserverEntry]);
    }
    await tick();
  };
}

describe('message participant identities', () => {
  it.each(['send', 'message_received', 'respond'] as const)('links the root participant on a folded %s card', async (operation) => {
    attachMessageViews([]);
    const { target } = await renderMessagePresentation(messagePresentation(operation, []));
    const messageCard = card(target, operation);
    const toggle = messageCard.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
    expect(toggle.getAttribute('aria-label')).toContain('Root');
    expect(toggle.getAttribute('aria-label')).toContain('Update.');
    toggle.click();
    await tick();

    const identity = messageCard.querySelector<HTMLButtonElement>('button[aria-label="Open root session"]');
    expect(identity?.textContent).toContain('Root');
    identity!.click();
    expect(sessionRegistry.getSelectedSubagentPath(messageRoot)).toBeNull();
  });

  it.each(['send', 'message_received', 'respond'] as const)('links a nested parent on a %s card', async (operation) => {
    const parent = ['lead'];
    attachMessageViews(parent);
    const { target } = await renderMessagePresentation(messagePresentation(operation, parent));
    const identity = card(target, operation).querySelector<HTMLButtonElement>('button[aria-label="Open lead view"]');
    expect(identity?.textContent).toMatch(/reviewer\s*:\s*lead/);
    identity!.click();
    expect(sessionRegistry.getSelectedSubagentPath(messageRoot)).toEqual(parent);
  });

  it.each([{ parent: [] }, { parent: ['lead'] }])('links a parent send without a resolved target at path $parent', async ({ parent }) => {
    attachMessageViews(parent);
    const owner = [...parent, 'worker'];
    const value = presentation({ operation: 'send', parameters: { to: 'parent', message: 'Update.', expectResponse: false }, result: { phase: 'complete' } }, 'complete', owner);
    const { target } = await renderMessagePresentation(value);
    const label = parent.length === 0 ? 'Open root session' : 'Open lead view';
    const identity = card(target, 'send').querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    expect(identity).not.toBeNull();
    identity!.click();
    expect(sessionRegistry.getSelectedSubagentPath(messageRoot)).toEqual(parent.length === 0 ? null : parent);
  });

  it('opens a parent view that is not already attached', async () => {
    const parent = ['lead'];
    attachMessageViews(parent, false);
    vi.spyOn(connection, 'send').mockImplementation(async (command) => {
      if (command.type !== 'subagent_open_view' || command.sessionId !== messageRoot || command.path.join('/') !== 'lead') {
        return { id: 'open', success: false };
      }
      attachMessageView(awaitNode(parent, { persona: 'reviewer' }));
      return { id: 'open', success: true };
    });
    const { target } = await renderMessagePresentation(messagePresentation('send', parent));
    card(target, 'send').querySelector<HTMLButtonElement>('button[aria-label="Open lead view"]')!.click();
    await vi.waitFor(() => expect(sessionRegistry.getSelectedSubagentPath(messageRoot)).toEqual(parent));
  });

  it('offers navigation only while a participant is available', async () => {
    attachMessageViews([]);
    const value = presentation(
      { operation: 'send', parameters: { to: 'missing', target: ['missing'], message: 'Update.', expectResponse: false }, result: { phase: 'complete' } },
      'complete',
      ['worker'],
    );
    const { target } = await renderMessagePresentation(value);
    const sendCard = card(target, 'send');
    expect(sendCard.textContent).toContain('missing');
    expect(sendCard.querySelector('button[aria-label="Open missing view"]')).toBeNull();

    sessionRegistry.handleEvent({ type: 'subagent_snapshot', sessionId: messageRoot, sequence: 2, ready: true, nodes: [awaitNode(['worker']), awaitNode(['missing'])] });
    await tick();
    expect(sendCard.querySelector('button[aria-label="Open missing view"]')).not.toBeNull();

    sessionRegistry.handleEvent({ type: 'subagent_snapshot', sessionId: messageRoot, sequence: 3, ready: true, nodes: [awaitNode(['worker'])] });
    await tick();
    expect(sendCard.querySelector('button[aria-label="Open missing view"]')).toBeNull();
  });

  it('shows identities without navigation in a read-only transcript', async () => {
    attachMessageViews([]);
    const { target } = await renderToolCard(messagePresentation('send', []), { rootSessionId: messageRoot, readOnly: true });
    const sendCard = card(target, 'send');
    expect(sendCard.textContent).toContain('Root');
    expect(sendCard.querySelector('button[aria-label="Open root session"]')).toBeNull();
  });

  it('does not identify the sender as an unknown response recipient', async () => {
    attachMessageViews(['lead']);
    const value = presentation({ operation: 'respond', parameters: { message: 'Update.' }, result: {} }, 'complete', ['lead', 'worker']);
    const { target } = await renderMessagePresentation(value);
    expect(card(target, 'respond').querySelector('[data-agent-chip]')).toBeNull();
  });
});

describe('subagent cards on tool calls', () => {
  it('replaces a presented tool call with a card and keeps other calls native', async () => {
    const active = presentation(
      { operation: 'send', parameters: { to: 'worker', target: ['team', 'worker'], message: 'Check the config.', expectResponse: true }, result: { phase: 'waiting' } },
      'active',
    );
    const { target, update } = await renderToolCard(active);
    const sendCard = card(target, 'send');
    expect(sendCard.querySelector('.subagent-name')?.textContent).toBe('send');
    expect(sendCard.querySelector('.subagent-state-icon.spinning')).not.toBeNull();
    expect(statusText(sendCard)).toContain('waiting');
    expect(sendCard.querySelector('.agent-chip[data-agent-path="team/worker"]')).not.toBeNull();
    expect(sendCard.querySelector('[aria-label="Response"]')).toBeNull();
    expect([...target.querySelectorAll('.tool-name')].map((name) => name.textContent)).toEqual(['read']);

    await update(
      presentation(
        {
          operation: 'send',
          parameters: { to: 'worker', message: 'Check the config.', expectResponse: true },
          result: { phase: 'responding', response: 'The config is valid.' },
        },
        'active',
      ),
    );
    expect(section(card(target, 'send'), 'Response').textContent).toContain('The config is valid');
  });

  it('names the raw recipient of a send whose target is not resolved, without a link', async () => {
    const { target } = await renderToolCard(
      presentation({ operation: 'send', parameters: { to: 'reviewer', message: 'Look.', expectResponse: false }, result: { phase: 'sending' } }, 'active'),
    );
    const sendCard = card(target, 'send');
    expect(sendCard.querySelector('.subagent-detail')?.textContent).toContain('reviewer');
    expect(sendCard.querySelector('.agent-chip')).toBeNull();
  });

  it('renders a tool call without a presentation natively', async () => {
    const { target } = await renderMessage(assistantWith(undefined));
    expect(target.querySelector('[data-subagent-kind]')).toBeNull();
    expect([...target.querySelectorAll('.tool-name')].map((name) => name.textContent)).toEqual(['subagent', 'read']);
  });

  it('shows success and the tool execution duration once the call completes', async () => {
    const complete = presentation({ operation: 'send', parameters: { to: 'worker', message: 'check', expectResponse: true }, result: { phase: 'complete', response: 'done' } });
    const { target } = await renderToolCard(complete, {
      toolExecutions: { 'operation-call': { name: 'subagent', args: {}, partialResult: '', status: 'completed', durationMs: 1250 } },
    });
    const sendCard = card(target, 'send');
    expect(sendCard.querySelector('.subagent-state-icon.succeeded')).not.toBeNull();
    expect(statusText(sendCard)).toContain('replied');
    expect(statusText(sendCard)).toContain('1s');
  });

  it('shows the failure text of a failed operation on every card kind', async () => {
    const failures: ReadonlyArray<Readonly<{ data: SubagentPresentationData; error: string }>> = [
      {
        data: { operation: 'delegation', parameters: { agents: [], fork: false }, result: { children: [], error: 'Persona "nope" not found.' } },
        error: 'Persona "nope" not found.',
      },
      {
        data: { operation: 'send', parameters: { to: 'gone', message: 'hello', expectResponse: false }, result: { phase: 'complete', error: 'No agent gone.' } },
        error: 'No agent gone.',
      },
      { data: { operation: 'interrupt', parameters: {}, result: { interrupted: [], pending: [], failed: [], error: 'No agent matched.' } }, error: 'No agent matched.' },
      { data: { operation: 'teardown', parameters: { source: 'model' }, result: { affectedAgents: [], error: 'Agent is gone.' } }, error: 'Agent is gone.' },
      { data: { operation: 'resurrect', parameters: { agents: [], source: 'model' }, result: { affectedAgents: [], error: 'Session expired.' } }, error: 'Session expired.' },
    ];
    for (const { data, error } of failures) {
      const { target } = await renderToolCard(presentation(data, 'error'));
      const rendered = card(target, data.operation);
      expect(rendered.querySelector('.subagent-state-icon.failed'), `${data.operation} marks the failure`).not.toBeNull();
      expect(statusText(rendered), `${data.operation} reports the failure`).toContain('failed');
      expect(section(rendered, 'Error').textContent, `${data.operation} shows the failure text`).toContain(error);
    }
    const { target: bareTarget } = await renderToolCard(presentation({ operation: 'delegation', parameters: { agents: [], fork: false }, result: { children: [] } }, 'error'));
    expect(card(bareTarget, 'delegation').querySelector('.subagent-failure-note')?.textContent).toContain('failed without an error message');
  });

  it('marks an aborted call as interrupted', async () => {
    const { target } = await renderToolCard(
      presentation({ operation: 'send', parameters: { to: 'worker', message: 'hello', expectResponse: true }, result: { phase: 'waiting' } }, 'aborted'),
    );
    const sendCard = card(target, 'send');
    expect(sendCard.querySelector('.subagent-state-icon[aria-label="Interrupted"]')).not.toBeNull();
    expect(statusText(sendCard)).toContain('aborted');
  });

  it('names the child agent in the assistant avatar slot', async () => {
    const { target } = await renderToolCard(
      presentation({ operation: 'send', parameters: { to: 'worker', message: 'check', expectResponse: false }, result: { phase: 'complete' } }),
      {
        rootSessionId: 'root-session',
        agentPath: ['team', 'worker'],
      },
    );
    const chips = [...target.querySelectorAll<HTMLElement>('[data-agent-leading="bot"]')];
    expect(chips).toHaveLength(1);
    expect(chips[0].dataset.agentPath).toBe('team/worker');
  });

  it('keeps a settled card folded when a presentation update replaces its block', async () => {
    const setVisible = stubIntersectionObserver();
    const delegation = (task: string) =>
      presentation({ operation: 'delegation', parameters: { agents: [{ id: 'worker', task }], fork: false }, result: { children: [{ path: ['team', 'worker'], task }] } });
    const { target, update } = await renderToolCard(delegation('Review the config.'));
    expect(card(target, 'delegation').querySelector('.subagent-body')).not.toBeNull();

    await setVisible(true);
    await setVisible(false);
    expect(card(target, 'delegation').querySelector('.subagent-body')).toBeNull();

    await update(delegation('Review the config and the tests.'));
    expect(card(target, 'delegation').querySelector('.subagent-body')).toBeNull();
    expect(card(target, 'delegation').querySelector('.subagent-detail-text')?.textContent).toContain('the tests');
  });
});

describe('team board cards', () => {
  it('links resolved local mentions to the parent and siblings, not the worker’s children', async () => {
    attachMessageViews(['lead']);
    const { target, update } = await renderToolCard(
      presentation({ operation: 'board_post', parameters: { message: '@all **Ready**' }, result: {} }, 'active', ['lead', 'worker']),
      { rootSessionId: messageRoot },
    );
    expect(statusText(card(target, 'board_post'))).toContain('posting…');
    await update(
      presentation(
        {
          operation: 'board_post',
          parameters: { board: 'local', message: '@all **Ready**' },
          result: { sequence: 9, mentions: ['parent', 'api'] },
        },
        'complete',
        ['lead', 'worker'],
      ),
    );
    const posted = card(target, 'board_post');
    expect(statusText(posted)).toContain('posted');
    expect(posted.textContent).toContain('Local board · #9');
    const message = section(posted, 'Message');
    expect(message.querySelector('strong')?.textContent).toBe('Ready');
    expect(posted.textContent).not.toContain('Mentioned');
    expect(posted.querySelector('.subagent-header [data-agent-path="lead/api"]')).not.toBeNull();
    expect(message.querySelector('[data-agent-path="lead/api"]')).not.toBeNull();
    message.querySelector<HTMLButtonElement>('button[aria-label="Open lead view"]')!.click();
    expect(sessionRegistry.getSelectedSubagentPath(messageRoot)).toEqual(['lead']);
  });

  it('shows the returned page in order, including assignments, user posts and earlier history', async () => {
    const { target, update } = await renderToolCard(
      presentation({
        operation: 'board_read',
        parameters: { board: 'downstream', limit: 2 },
        result: {
          latest: 4,
          nextBefore: 3,
          members: ['parent', 'worker'],
          posts: [
            { kind: 'assignment', sequence: 3, author: 'parent', mentions: ['worker'], message: 'Test the build.' },
            { kind: 'post', sequence: 4, author: 'user', mentions: ['worker'], message: '@worker Try mobile.' },
          ],
        },
      }),
    );
    const read = card(target, 'board_read');
    expect(statusText(read)).toContain('2 posts');
    expect(read.textContent).toContain('Earlier posts available before #3');
    const posts = section(read, 'Board posts');
    expect(posts.textContent).toMatch(/#3.*Assigned to.*Test the build\..*#4.*User.*Try mobile\./s);
    expect(posts.querySelector('li:last-child [data-agent-path="team/worker"]')).not.toBeNull();
    expect(posts.textContent).not.toContain('@worker');
    await update(presentation({ operation: 'board_read', parameters: { board: 'downstream', before: 1 }, result: { latest: 4, posts: [] } }));
    expect(read.textContent).toContain('No earlier posts.');
  });

  it('distinguishes a stalled or refused wait from a notice', async () => {
    const { target, update } = await renderToolCard(presentation({ operation: 'board_wait', parameters: {}, result: {} }, 'active'));
    const wait = card(target, 'board_wait');
    expect(statusText(wait)).toContain('waiting…');
    await update(presentation({ operation: 'board_wait', parameters: {}, result: { reason: 'stalled', explanation: 'Possible deadlock.' } }));
    expect(statusText(wait)).toContain('stalled');
    expect(wait.textContent).toContain('Possible deadlock.');
    await update(presentation({ operation: 'board_wait', parameters: {}, result: { reason: 'refused', error: 'No one is working.' } }, 'error'));
    expect(statusText(wait)).toContain('refused');
    expect(section(wait, 'Error').textContent).toContain('No one is working.');
    await update(presentation({ operation: 'board_wait', parameters: {}, result: { reason: 'notice' } }));
    expect(statusText(wait)).toContain('notified');
  });

  it('renders a presented mention once, in order with the completion in the same notice', async () => {
    const post = { board: 'downstream', sequence: 5, author: 'worker', message: '@parent Review this.' } as const;
    const row = customWith([
      presentation({ operation: 'completion', parameters: {}, result: { path: ['team', 'api'], state: 'idle', output: 'API done.' } }),
      presentation({ operation: 'board_mention', parameters: post, result: {} }),
    ]);
    const { target } = await renderMessage({ ...row, details: { boardPosts: [{ ...post, noticeIndex: 1 }], noticeCount: 2 } });
    expect(target.textContent).toMatch(/API done\..*Downstream board · #5/s);
    expect(target.querySelectorAll('[data-subagent-kind="board_mention"]')).toHaveLength(1);
    const mention = card(target, 'board_mention');
    agentRow(mention, 'team/worker');
    const message = section(mention, 'Message');
    expect(message.querySelector('[data-agent-path="team"]')).not.toBeNull();
    expect(message.textContent).not.toContain('@parent');
    expect(target.textContent).not.toContain('[subagents]');
  });
});

describe('subagent cards on custom rows', () => {
  it('renders one card per presentation, in order', async () => {
    const { target } = await renderCustomCards([
      presentation({ operation: 'completion', parameters: {}, result: { path: ['team', 'worker'], state: 'idle', output: 'Done.' } }),
      presentation({ operation: 'message_received', parameters: { from: ['team', 'scout'], message: 'Found it.', expectResponse: false }, result: {} }),
    ]);
    const kinds = [...target.querySelectorAll<HTMLElement>('[data-subagent-kind]')].map((element) => element.dataset.subagentKind);
    expect(kinds).toEqual(['completion', 'message_received']);
    expect(target.textContent).not.toContain('[subagents]');
  });

  it('labels board mentions without exposing the envelope or hiding mixed notices', async () => {
    const boardPosts = [
      { board: 'upstream', sequence: 3, author: 'user', message: '@worker Please check.' },
      { board: 'downstream', sequence: 7, author: 'scout', message: '@parent Done.' },
    ];
    const row = customWith(undefined);
    const { target, update } = await renderMessage({ ...row, details: { boardPosts, boardPostsOnly: true } });
    expect(target.textContent).toContain('Local board · #3 · User');
    expect(target.textContent).toContain('Downstream board · #7 · @scout');
    expect(target.textContent).toContain('@worker Please check.');
    expect(target.textContent).not.toContain('[subagents]');
    await update({ ...row, details: { boardPosts, boardPostsOnly: false } });
    expect(target.textContent).toContain('Agent team/worker settled.');
  });

  it('shows saved mentions alongside result cards and keeps interleaved notices in delivery order', async () => {
    const completed = (agent: string, output: string) =>
      presentation({ operation: 'completion', parameters: {}, result: { path: ['design', agent], state: 'idle', output } }, 'complete', ['design']);
    const row = customWith([completed('mobile', 'Mobile passed.'), completed('desktop', 'Desktop passed.')]);
    row.content = [{ type: 'text', text: '<board_post>request</board_post>\n<agent_idle>result</agent_idle>' }];
    const question = { board: 'local', sequence: 6, author: 'api', message: '@design Send changed fields only.' };
    const { target, update } = await renderMessage({ ...row, details: { boardPosts: [question], boardPostsOnly: false } });
    expect(target.textContent).toContain('Local board · #6 · @api');
    expect(target.textContent).toContain(question.message);
    expect(target.querySelectorAll('[data-subagent-kind="completion"]')).toHaveLength(2);
    expect(target.textContent).not.toMatch(/<board_post|<agent_idle|\[subagents\]/);

    const followUp = { board: 'downstream', sequence: 8, author: 'user', message: '@all Check narrow screens too.' };
    await update({
      ...row,
      details: {
        boardPostsOnly: false,
        noticeCount: 4,
        boardPosts: [
          { ...question, noticeIndex: 1 },
          { ...followUp, noticeIndex: 3 },
        ],
      },
    });
    expect(target.textContent).toMatch(/Mobile passed\..*Local board · #6 · @api.*Desktop passed\..*Downstream board · #8 · User/s);
    expect(target.textContent).toContain(followUp.message);
    expect(target.textContent).not.toMatch(/<board_post|<agent_idle|\[subagents\]/);
  });

  it('renders a custom row without presentations natively', async () => {
    const { target } = await renderMessage(customWith(undefined));
    expect(target.querySelector('[data-subagent-kind]')).toBeNull();
    expect(target.textContent).toContain('[subagents]');
    expect(target.textContent).toContain('Agent team/worker settled.');
  });

  it('keeps a settled card open when it scrolls out of view, and the reader can fold it', async () => {
    const setVisible = stubIntersectionObserver();
    const { target } = await renderCustomCards([
      presentation({ operation: 'message_received', parameters: { from: ['team', 'worker'], message: 'Status **update**.', expectResponse: false }, result: {} }),
    ]);
    const messageCard = card(target, 'message_received');
    expect(messageCard.querySelector('.subagent-name')?.textContent).toBe('message');

    await setVisible(true);
    await setVisible(false);
    expect(card(target, 'message_received').querySelector('.subagent-body')).not.toBeNull();

    messageCard.querySelector<HTMLButtonElement>('button[aria-expanded]')?.click();
    await tick();
    expect(card(target, 'message_received').querySelector('.subagent-body')).toBeNull();
  });

  it('renders an incoming request with its sender and Markdown body', async () => {
    const { target } = await renderCustomCards(
      [presentation({ operation: 'message_received', parameters: { from: ['team', 'worker'], message: 'Please **check** the `config`.', expectResponse: true }, result: {} })],
      { rootSessionId: 'root-session' },
    );
    const messageCard = card(target, 'message_received');
    expect(messageCard.querySelector('.subagent-name')?.textContent).toBe('request');
    expect(messageCard.querySelector('[data-agent-path="team/worker"]')).not.toBeNull();
    expect(section(messageCard, 'Message').querySelector('strong')?.textContent).toBe('check');
    expect(section(messageCard, 'Message').querySelector('code')?.textContent).toBe('config');
    expect(messageCard.textContent).toContain('Response expected');
  });
});

describe('subagent card content', () => {
  it.each([false, true])('streams requested delegation tasks before children exist (fork: %s)', async (fork) => {
    const pending = (task: string, state: SubagentPresentationState = 'active') =>
      presentation({ operation: 'delegation', parameters: { agents: [{ id: 'worker', task }], fork }, result: { children: [] } }, state);
    const { target, update } = await renderToolCard(pending('Review the config'), { rootSessionId: 'root-session' });
    expect(card(target, 'delegation').querySelector('.subagent-body')?.textContent).toContain('Review the confi');
    expect(card(target, 'delegation').querySelector('[aria-label="Open team/worker view"]')).toBeNull();

    await update(pending('Review the configuration and tests.'));
    expect(card(target, 'delegation').querySelector('.subagent-body')?.textContent).toContain('configuration and tests');

    await update(pending('Review the configuration and tests.', 'error'));
    expect(card(target, 'delegation').querySelector('.subagent-body')?.textContent).toContain('configuration and tests');

    await update(
      presentation({
        operation: 'delegation',
        parameters: { agents: [{ id: 'worker', task: 'Review the configuration and tests.' }], fork },
        result: { children: [{ path: ['team', 'worker'], task: 'Review the configuration and tests.' }] },
      }),
    );
    expect(card(target, 'delegation').querySelector('.subagent-body')?.textContent).toContain('configuration and tests');
    expect(card(target, 'delegation').querySelector('[aria-label="Open team/worker view"]')).not.toBeNull();
  });

  it('streams each requested delegation task even before its id arrives', async () => {
    const { target } = await renderToolCard(
      presentation(
        {
          operation: 'delegation',
          parameters: {
            agents: [
              { id: '', task: 'Review the config' },
              { id: '', task: 'Inspect the server' },
            ],
            fork: false,
          },
          result: { children: [] },
        },
        'active',
      ),
    );
    const body = card(target, 'delegation').querySelector('.subagent-body');
    expect(body?.textContent).toContain('Review the confi');
    expect(body?.textContent).toContain('Inspect the serve');
  });

  it('renders delegation progress as Markdown and offers a view per child', async () => {
    const agents = [{ id: 'worker', task: 'Review **config' }];
    const { target, update } = await renderToolCard(
      presentation(
        { operation: 'delegation', parameters: { agents, fork: false }, result: { children: [{ path: ['team', 'worker'], task: 'Review **config', persona: 'scout' }] } },
        'active',
      ),
      { rootSessionId: 'root-session' },
    );
    const spawnCard = card(target, 'delegation');
    expect(spawnCard.querySelector('.subagent-name')?.textContent).toBe('spawn');
    expect(statusText(spawnCard)).toContain('starting');
    expect(spawnCard.querySelector('.subagent-text-section')?.textContent).toContain('confi');
    expect(spawnCard.querySelector<HTMLElement>('[data-agent-path="team/worker"]')?.getAttribute('aria-label')).toBe('scout:worker');
    expect(spawnCard.querySelector('.subagent-view-button')?.getAttribute('aria-label')).toBe('Open team/worker view');

    await update(
      presentation({
        operation: 'delegation',
        parameters: { agents, fork: false },
        result: { children: [{ path: ['team', 'worker'], task: 'Review **configuration** and run `tests`.', persona: 'scout', status: 'running' }] },
      }),
    );
    const settled = card(target, 'delegation');
    expect(statusText(settled)).toContain('started');
    expect(settled.querySelector('.subagent-text-section strong')?.textContent).toBe('configuration');
    expect(settled.querySelector('.subagent-text-section code')?.textContent).toBe('tests');
    expect(agentRow(settled, 'team/worker').textContent).not.toContain('Running');
  });

  it('bounds long spawn tasks and offers show-more', async () => {
    const task = Array.from({ length: 25 }, (_, index) => `Task line ${index + 1}`).join('\n');
    const { target } = await renderToolCard(
      presentation({ operation: 'delegation', parameters: { agents: [{ id: 'worker', task }], fork: false }, result: { children: [{ path: ['worker'], task }] } }),
    );
    const showMore = [...card(target, 'delegation').querySelectorAll('button')].find((button) => button.textContent?.includes('Show more'));
    expect(showMore).toBeDefined();
  });

  it('separates an expected send response from its message', async () => {
    const { target, update } = await renderToolCard(
      presentation({
        operation: 'send',
        parameters: { to: 'worker', message: 'Check **settings**.', expectResponse: true },
        result: { phase: 'complete', response: 'The settings are `valid`.' },
      }),
    );
    const sendCard = card(target, 'send');
    expect(section(sendCard, 'Message').querySelector('strong')?.textContent).toBe('settings');
    expect(section(sendCard, 'Response').querySelector('code')?.textContent).toBe('valid');
    expect(section(sendCard, 'Response').classList.contains('subagent-text-section-separated')).toBe(true);

    await update(
      presentation({
        operation: 'send',
        parameters: { to: 'worker', message: 'Send an update.', expectResponse: false },
        result: { phase: 'complete', response: 'Delivered.' },
      }),
    );
    expect(section(card(target, 'send'), 'Response').classList.contains('subagent-text-section-separated')).toBe(false);
  });

  it('renders a reply with its recipient and Markdown body', async () => {
    const { target } = await renderToolCard(
      presentation({ operation: 'respond', parameters: { to: ['lead'], message: 'All **clear**.' }, result: {} }, 'complete', ['lead', 'worker']),
    );
    const respondCard = card(target, 'respond');
    expect(respondCard.querySelector('.subagent-name')?.textContent).toBe('response');
    expect(respondCard.querySelector('[data-agent-path="lead"]')).not.toBeNull();
    expect(statusText(respondCard)).toContain('replied');
    expect(section(respondCard, 'Reply').querySelector('strong')?.textContent).toBe('clear');
  });

  it('shows a requested agent without inventing activity or usage when topology is missing', async () => {
    sessionRegistry.addSession(awaitRoot, '/workspace', 'workspace');
    const { target } = await renderToolCard(presentation({ operation: 'await', parameters: { agents: ['worker'] }, result: { statuses: [] } }, 'active'), {
      rootSessionId: awaitRoot,
    });
    const awaitCard = card(target, 'await');
    expect(statusText(awaitCard)).toContain('waiting…');
    expect(agentRow(awaitCard, 'team/worker').textContent).toContain('worker');
    expect(awaitCard.textContent).not.toMatch(/Awaited agents|Last activity:|Cumulative usage|\bWaiting\b/);
    expect(awaitCard.querySelector('button[aria-label="Open team/worker view"]')).toBeNull();
  });

  it('updates the requested agents from topology and opens their existing child views', async () => {
    const path = ['team', 'worker'];
    const worker = awaitNode(path, { persona: 'reviewer', activity: 'Checking keyboard navigation' });
    sessionRegistry.addSession(awaitRoot, '/workspace', 'workspace');
    sessionRegistry.handleEvent({ type: 'subagent_snapshot', sessionId: awaitRoot, sequence: 1, ready: true, nodes: [worker, awaitNode(['team', 'other'])] });
    sessionRegistry.handleEvent({
      type: 'subagent_view_snapshot',
      sessionId: awaitRoot,
      childSessionId: worker.sessionId,
      path,
      incarnation: worker.incarnation,
      viewCursor: 1,
      state: {
        sessionId: worker.sessionId,
        sessionFile: undefined,
        model: null,
        thinkingLevel: 'off',
        availableThinkingLevels: [],
        isStreaming: false,
        isCompacting: false,
        autoCompactionEnabled: true,
        messageCount: 0,
      },
      messages: [],
    });
    const { target } = await renderToolCard(
      presentation({ operation: 'await', parameters: { agents: ['worker', 'missing'] }, result: { statuses: [{ path, state: 'running' }] } }, 'active'),
      { rootSessionId: awaitRoot },
    );
    const awaitCard = card(target, 'await');
    expect(agentRow(awaitCard, 'team/worker').querySelector('[aria-label*="reviewer:worker"]')).not.toBeNull();
    expectAgentState(awaitCard, 'team/worker', 'running');
    expect(agentRow(awaitCard, 'team/worker').textContent).not.toMatch(/Working|Running/);
    expect(agentRow(awaitCard, 'team/missing').textContent).not.toContain('Waiting');
    expect(awaitCard.querySelector('[data-agent-path="team/other"]')).toBeNull();
    expect(awaitCard.textContent).toContain('Checking keyboard navigation');
    expect(awaitCard.textContent).not.toMatch(/Awaited agents|Last activity:|Cumulative usage/);
    expectUsage(awaitCard, 5, 6, 2);
    const workerRow = agentRow(awaitCard, 'team/worker');
    expectUsageBottomRight(workerRow.closest('.subagent-agent-block')!);

    sessionRegistry.handleEvent({
      type: 'subagent_event',
      sessionId: awaitRoot,
      cursor: 1,
      sequence: 2,
      kind: 'node_updated',
      node: { ...worker, state: 'waiting', activity: 'Asked for a review', usage: { ...usage, turns: 3, input: 15, output: 11 } },
    });
    await tick();
    expectAgentState(awaitCard, 'team/worker', 'waiting');
    expect(agentRow(awaitCard, 'team/worker').textContent).not.toContain('Waiting');
    expect(awaitCard.textContent).toContain('Asked for a review');
    expectUsage(awaitCard, 15, 11, 3);
    expect(awaitCard.textContent).not.toContain('Checking keyboard navigation');

    const rowIdentity = workerRow.querySelector<HTMLButtonElement>('button[aria-label="Open team/worker view"]');
    expect(rowIdentity?.textContent).toMatch(/reviewer\s*:\s*worker/);
    expect([...awaitCard.querySelectorAll('button')].some((button) => button.textContent?.trim() === 'View')).toBe(false);
    rowIdentity!.click();
    expect(sessionRegistry.getSelectedSubagentPath(awaitRoot)).toEqual(path);

    sessionRegistry.selectSubagentView(awaitRoot, null);
    const toggle = awaitCard.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
    toggle.click();
    await tick();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    const headerIdentity = awaitCard.querySelector<HTMLButtonElement>('button[aria-label="Open team/worker view"]');
    expect(headerIdentity?.textContent).toMatch(/reviewer\s*:\s*worker/);
    headerIdentity!.click();
    await tick();
    expect(sessionRegistry.getSelectedSubagentPath(awaitRoot)).toEqual(path);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
  });

  it('distinguishes undelivered settlements and live failures without waiting for a result update', async () => {
    const held = awaitNode(['team', 'held-worker'], { held: true, heldSettlement: 'idle', state: 'idle' });
    const failed = awaitNode(['team', 'failed-worker'], { state: 'errored', lastError: 'Runner stopped unexpectedly' });
    const working = awaitNode(['team', 'working-worker'], { held: true });
    sessionRegistry.handleEvent({ type: 'subagent_snapshot', sessionId: awaitRoot, sequence: 1, ready: true, nodes: [held, failed, working] });
    const { target } = await renderToolCard(
      presentation({ operation: 'await', parameters: {}, result: { statuses: [held, failed, working].map(({ path }) => ({ path, state: 'running' })) } }, 'active'),
      { rootSessionId: awaitRoot },
    );
    const awaitCard = card(target, 'await');
    expect(agentRow(awaitCard, 'team/held-worker').textContent).toContain('Held');
    expectAgentState(awaitCard, 'team/failed-worker', 'errored');
    expect(agentRow(awaitCard, 'team/failed-worker').textContent).not.toContain('Failed');
    expect(awaitCard.textContent).toContain('Error: Runner stopped unexpectedly');
    expectAgentState(awaitCard, 'team/working-worker', 'running');
    expect(agentRow(awaitCard, 'team/working-worker').textContent).toContain('On hold');
    expect(awaitCard.querySelector('[aria-label="Output"]')).toBeNull();
  });

  it('does not borrow live usage for a settled result while waiting for another agent', async () => {
    const path = ['team', 'worker'];
    const worker = awaitNode(path, { held: true, heldSettlement: 'idle', usage: { ...usage, turns: 17 } });
    sessionRegistry.handleEvent({ type: 'subagent_snapshot', sessionId: awaitRoot, sequence: 1, ready: true, nodes: [worker] });
    const { target } = await renderToolCard(
      presentation(
        {
          operation: 'await',
          parameters: { agents: ['worker', 'other'] },
          result: { statuses: [{ path, state: 'idle', output: 'The result before the next run.', sessionId: worker.sessionId }] },
        },
        'active',
      ),
      { rootSessionId: awaitRoot },
    );
    const awaitCard = card(target, 'await');
    expect(agentRow(awaitCard, 'team/other').textContent).toContain('other');
    expect(section(awaitCard, 'Output').textContent).toContain('The result before the next run');
    expect(agentRow(awaitCard, 'team/worker').textContent).not.toMatch(/held|hold/i);
    expect(awaitCard.textContent).not.toMatch(/cumulative usage|17 turns/i);
  });

  it('renders recorded results after settling without borrowing a later runtime’s activity, usage or persona', async () => {
    const path = ['team', 'worker'];
    const worker = awaitNode(path, { persona: 'reviewer', activity: 'Checking results', usage: { ...usage, turns: 17 } });
    const parameters = { agents: ['worker'] };
    sessionRegistry.handleEvent({ type: 'subagent_snapshot', sessionId: awaitRoot, sequence: 1, ready: true, nodes: [worker] });
    const { target, update } = await renderToolCard(presentation({ operation: 'await', parameters, result: { statuses: [] } }, 'active'), { rootSessionId: awaitRoot });
    expect(card(target, 'await').textContent).toContain('Checking results');

    await update(
      presentation({
        operation: 'await',
        parameters,
        result: { statuses: [{ path, state: 'idle', output: 'Recorded **result**.', sessionId: worker.sessionId, usage }] },
      }),
    );
    const settledIdentity = agentRow(card(target, 'await'), 'team/worker').querySelector('button[aria-label="Open team/worker view"]');
    expect(settledIdentity?.textContent?.trim()).toBe('worker');

    sessionRegistry.handleEvent({
      type: 'subagent_event',
      sessionId: awaitRoot,
      cursor: 1,
      sequence: 2,
      kind: 'node_updated',
      node: { ...worker, sessionId: 'later-run', persona: 'tester', activity: 'A new task', usage: { ...usage, turns: 99 } },
    });
    await tick();
    const awaitCard = card(target, 'await');
    expect(statusText(awaitCard)).toContain('completed');
    expectAgentState(awaitCard, 'team/worker', 'idle');
    expect(awaitCard.querySelector('.subagent-header [data-agent-chip]')?.getAttribute('aria-label')).toContain(', idle');
    expect(agentRow(awaitCard, 'team/worker').textContent).not.toContain('Idle');
    expectUsage(awaitCard, 5, 6, 2);
    expect(section(awaitCard, 'Output').querySelector('strong')?.textContent).toBe('result');
    expect(awaitCard.textContent).not.toMatch(/reviewer|tester|Checking results|A new task|Cumulative usage|99 turns/);
    expect(awaitCard.querySelector('button[aria-label="Open team/worker view"]')).toBeNull();
  });

  it('shows outcomes in agent chips and calls out a held result', async () => {
    const output = 'Deployment is **healthy**.\n\n- New process started\n- No failed units';
    const { target } = await renderToolCard(
      presentation(
        {
          operation: 'await',
          parameters: { agents: ['worker', 'scout', 'old'] },
          result: {
            statuses: [
              { path: ['team', 'worker'], state: 'idle', output, usage },
              { path: ['team', 'scout'], state: 'held', output: 'Held findings.' },
              { path: ['team', 'old'], state: 'removed', output: 'Partial notes.' },
            ],
          },
        },
        'active',
      ),
    );
    const awaitCard = card(target, 'await');
    expect(statusText(awaitCard)).toContain('waiting…');
    expect(awaitCard.querySelector('.subagent-state-icon.failed')).toBeNull();
    expectAgentState(awaitCard, 'team/worker', 'idle');
    expect(agentRow(awaitCard, 'team/worker').textContent).not.toContain('Idle');
    expect(agentRow(awaitCard, 'team/scout').textContent).toContain('Held');
    expectAgentState(awaitCard, 'team/old', 'removed');
    expect(agentRow(awaitCard, 'team/old').textContent).not.toContain('Removed');
    expectUsage(awaitCard, 5, 6, 2);
    expect(awaitCard.textContent).toContain('Held findings');
    expect(awaitCard.textContent).toContain('Partial notes');
    const outputs = [...awaitCard.querySelectorAll<HTMLElement>('[aria-label="Output"]')];
    expect(outputs[0].querySelector('strong')?.textContent).toBe('healthy');
    expect(outputs[0].querySelectorAll('li')).toHaveLength(2);
  });

  it.each(['complete', 'aborted'] as const)('shows a recorded hold in a settled wait (%s)', async (state) => {
    const { target } = await renderToolCard(
      presentation(
        {
          operation: 'await',
          parameters: { agents: ['worker'] },
          result: { statuses: [{ path: ['team', 'worker'], state: 'held', output: 'Pending delivery.' }], interrupted: state === 'aborted' },
        },
        state,
      ),
    );
    const awaitCard = card(target, 'await');
    expect(agentRow(awaitCard, 'team/worker').textContent).toContain('Held');
    expectAgentState(awaitCard, 'team/worker', 'held');
    expect(section(awaitCard, 'Output').textContent).toContain('Pending delivery.');
  });

  it('notes a settlement that replaced an undelivered held result', async () => {
    const { target } = await renderToolCard(
      presentation({
        operation: 'await',
        parameters: { agents: ['worker'] },
        result: { statuses: [{ path: ['worker'], state: 'idle', output: 'Second run.', replacedHeldResult: true }] },
      }),
    );
    expect(card(target, 'await').textContent).toContain('Replaced an undelivered held result');

    const { target: plainTarget } = await renderToolCard(
      presentation({ operation: 'await', parameters: { agents: ['worker'] }, result: { statuses: [{ path: ['worker'], state: 'idle' }] } }),
    );
    expect(statusText(card(plainTarget, 'await'))).toContain('completed');
    expect(card(plainTarget, 'await').textContent).not.toContain('Replaced an undelivered held result');
  });

  it.each(['complete', 'aborted'] as const)('keeps the last displayed await details when interrupted (%s)', async (state) => {
    const path = ['team', 'worker'];
    const worker = awaitNode(path, { activity: 'Checking the original task' });
    sessionRegistry.handleEvent({ type: 'subagent_snapshot', sessionId: awaitRoot, sequence: 1, ready: true, nodes: [worker] });
    const { target, update } = await renderToolCard(presentation({ operation: 'await', parameters: {}, result: { statuses: [{ path, state: 'running' }] } }, 'active'), {
      rootSessionId: awaitRoot,
    });
    const awaitCard = card(target, 'await');
    expect(awaitCard.textContent).toContain('Checking the original task');

    const result =
      state === 'complete'
        ? {
            statuses: [
              { path, state: 'waiting' as const },
              { path: ['team', 'scout'], state: 'idle' as const, output: 'Review complete.' },
            ],
            interrupted: true,
          }
        : { statuses: [] };
    await update(presentation({ operation: 'await', parameters: {}, result }, state));
    sessionRegistry.handleEvent({
      type: 'subagent_event',
      sessionId: awaitRoot,
      cursor: 1,
      sequence: 2,
      kind: 'node_updated',
      node: { ...worker, activity: 'Checking a later task', usage: { ...usage, turns: 99 } },
    });
    await tick();

    expect(statusText(awaitCard)).toContain('interrupted');
    expect(awaitCard.textContent).toContain('Checking the original task');
    expect(awaitCard.textContent).not.toContain('Checking a later task');
    expect(awaitCard.textContent).not.toMatch(/Awaited agents|Cumulative usage/);
    expectUsage(awaitCard, 5, 6, 2);
    if (state === 'complete') {
      expectAgentState(awaitCard, 'team/worker', 'waiting');
      expect(agentRow(awaitCard, 'team/worker').textContent).not.toContain('Waiting');
      expect(section(awaitCard, 'Output').textContent).toContain('Review complete.');
    }
  });

  it('shows the recorded output when opening an already interrupted wait', async () => {
    const worker = awaitNode(['team', 'worker'], { activity: 'Checking a later task' });
    sessionRegistry.handleEvent({ type: 'subagent_snapshot', sessionId: awaitRoot, sequence: 1, ready: true, nodes: [worker] });
    const { target } = await renderToolCard(
      presentation(
        {
          operation: 'await',
          parameters: { agents: ['worker'] },
          result: { statuses: [{ path: worker.path, state: 'running', output: 'Halfway **there**.' }], interrupted: true },
        },
        'aborted',
      ),
      { rootSessionId: awaitRoot },
    );
    const awaitCard = card(target, 'await');
    expect(awaitCard.querySelector('.subagent-state-icon[aria-label="Interrupted"]')).not.toBeNull();
    expect(statusText(awaitCard)).toContain('interrupted');
    expectAgentState(awaitCard, 'team/worker', 'running');
    expect(agentRow(awaitCard, 'team/worker').textContent).not.toContain('Running');
    expect(section(awaitCard, 'Output').querySelector('strong')?.textContent).toBe('there');
    expect(awaitCard.textContent).not.toMatch(/Checking a later task|Cumulative usage/);
  });

  it('renders completion identity, outcome, output, and usage', async () => {
    const { target } = await renderCustomCards([
      presentation({
        operation: 'completion',
        parameters: {},
        result: {
          path: ['team', 'worker'],
          state: 'idle',
          output: 'The **deploy** passed.',
          usage: {
            input: 101,
            output: 202,
            cacheRead: 303,
            cacheWrite: 404,
            cost: 0.125,
            turns: 3,
            costBreakdown: { input: 0.01, output: 0.1, cacheRead: 0.005, cacheWrite: 0.01 },
          },
        },
      }),
    ]);
    const completionCard = card(target, 'completion');
    expect(completionCard.querySelector('.subagent-name')?.textContent).toBe('agent');
    expect(completionCard.querySelector('[data-agent-path="team/worker"]')).not.toBeNull();
    expect(statusText(completionCard)).toContain('idle');
    expect(completionCard.querySelector('.subagent-text-section strong')?.textContent).toBe('deploy');
    expect(completionCard.textContent).toContain('cache: 37.5%');
    expect(completionCard.textContent).toContain('$0.1250');
    expectUsageBottomRight(completionCard.querySelector<HTMLElement>('.subagent-body')!);
  });

  it('reports a completion outcome of held, replaced, or errored', async () => {
    const { target } = await renderCustomCards([
      presentation({ operation: 'completion', parameters: {}, result: { path: ['worker'], state: 'held', output: 'Kept back.', replacedHeldResult: true } }),
      presentation({ operation: 'completion', parameters: {}, result: { path: ['scout'], state: 'errored', error: 'Model **refused**.' } }),
    ]);
    const [held, errored] = [...target.querySelectorAll<HTMLElement>('[data-subagent-kind="completion"]')];
    expect(statusText(held)).toContain('held');
    expect(held.querySelector('.subagent-state-icon.failed')).toBeNull();
    expect(held.textContent).toContain('Replaced an undelivered held result');
    expect(statusText(errored)).toContain('errored');
    expect(errored.querySelector('.subagent-state-icon.failed')).not.toBeNull();
    expect(section(errored, 'Error').querySelector('strong')?.textContent).toBe('refused');
  });

  it('shows requested interrupt targets until outcomes arrive', async () => {
    const { target, update } = await renderToolCard(
      presentation({ operation: 'interrupt', parameters: { agents: ['worker'] }, result: { interrupted: [], pending: [], failed: [] } }, 'active'),
    );
    expect(agentRow(card(target, 'interrupt'), 'team/worker')).toBeDefined();

    await update(presentation({ operation: 'interrupt', parameters: { agents: ['worker', 'scout'] }, result: { interrupted: [], pending: [], failed: [] } }, 'active'));
    const interruptCard = card(target, 'interrupt');
    expect(agentRow(interruptCard, 'team/scout')).toBeDefined();
    expect(interruptCard.querySelector('.subagent-body')?.textContent).not.toContain('Interrupted');

    await update(
      presentation({
        operation: 'interrupt',
        parameters: { agents: ['worker', 'scout'] },
        result: { interrupted: [{ path: ['team', 'worker'] }], pending: [], failed: [{ path: ['team', 'scout'], error: 'No runtime.' }] },
      }),
    );
    expect(agentRow(card(target, 'interrupt'), 'team/worker').textContent).toContain('Interrupted');
    expect(agentRow(card(target, 'interrupt'), 'team/scout').textContent).toContain('Failed');
  });

  it('keeps requested interrupt targets visible when the call fails', async () => {
    const { target } = await renderToolCard(
      presentation({ operation: 'interrupt', parameters: { agents: ['worker'] }, result: { interrupted: [], pending: [], failed: [], error: 'No runtime.' } }, 'error'),
    );
    expect(agentRow(card(target, 'interrupt'), 'team/worker')).toBeDefined();
    expect(section(card(target, 'interrupt'), 'Error').textContent).toContain('No runtime');
  });

  it('renders interrupt outcomes as agent rows', async () => {
    const { target } = await renderToolCard(
      presentation({
        operation: 'interrupt',
        parameters: { agents: ['worker'] },
        result: {
          interrupted: [{ path: ['team', 'worker'], output: 'Stopped at **checkpoint**.' }],
          pending: [{ path: ['slow'], output: '`Still running`' }],
          failed: [{ path: ['gone'], error: '**Missing runtime**' }],
        },
      }),
    );
    const interruptCard = card(target, 'interrupt');
    expect(agentRow(interruptCard, 'team/worker').textContent).toContain('Interrupted');
    expect(agentRow(interruptCard, 'slow').textContent).toContain('Pending');
    expect(agentRow(interruptCard, 'gone').textContent).toContain('Failed');
    expect(section(interruptCard, 'Output').querySelector('strong')?.textContent).toBe('checkpoint');
    expect(section(interruptCard, 'Error').querySelector('strong')?.textContent).toBe('Missing runtime');
    expect(statusText(interruptCard)).toContain('partially failed');
  });

  it('renders teardown rows with outcome, usage, held output, and a resurrect action', async () => {
    const { target } = await renderToolCard(
      presentation({
        operation: 'teardown',
        parameters: { agent: 'worker', source: 'model' },
        result: {
          affectedAgents: [
            {
              path: ['team', 'worker'],
              sessionId: 'saved-session',
              incarnation: 'incarnation-2',
              state: 'removed',
              task: 'Continue the review',
              channels: ['parent', 'scout'],
              model: 'provider/model',
              usage,
              output: 'Held **findings**.',
            },
          ],
        },
      }),
      { rootSessionId: resurrectionRoot },
    );
    const teardownCard = card(target, 'teardown');
    expect(statusText(teardownCard)).toContain('removed');
    expect(agentRow(teardownCard, 'team/worker').textContent).toContain('Removed');
    expect(teardownCard.textContent).toContain('$0.0150');
    expect(section(teardownCard, 'Output').querySelector('strong')?.textContent).toBe('findings');
    expectUsageBottomRight(agentRow(teardownCard, 'team/worker').closest('.subagent-agent-block')!);

    teardownCard.querySelector<HTMLButtonElement>('[aria-label="Resurrect team/worker"]')!.click();
    await tick();
    const pending = sessionRegistry.getPendingSubagentResurrection(resurrectionRoot);
    expect(pending?.path).toEqual(['team', 'worker']);
    expect(pending?.resurrection).toEqual({ savedSessionId: 'saved-session', task: 'Continue the review', channels: ['parent', 'scout'], model: 'provider/model' });
  });

  it('names the requested agent of a user teardown without results and offers resurrection', async () => {
    const { target } = await renderCustomCards([presentation({ operation: 'teardown', parameters: { agent: 'worker', source: 'user' }, result: { affectedAgents: [] } })], {
      rootSessionId: resurrectionRoot,
    });
    const teardownCard = card(target, 'teardown');
    expect(teardownCard.querySelector('[data-agent-path="team/worker"]')).not.toBeNull();
    teardownCard.querySelector<HTMLButtonElement>('[aria-label="Resurrect team/worker"]')!.click();
    await tick();
    expect(sessionRegistry.getPendingSubagentResurrection(resurrectionRoot)?.path).toEqual(['team', 'worker']);
  });

  it('streams resurrection tasks and keeps them with the matching agents after completion', async () => {
    const requested = (task: string) => [
      { id: 'worker', sessionId: 'worker-session', task },
      { id: 'scout', sessionId: 'scout-session', task: 'Inspect the deployment.' },
    ];
    const { target, update } = await renderToolCard(
      presentation({ operation: 'resurrect', parameters: { agents: requested('Continue the review'), source: 'model' }, result: { affectedAgents: [] } }, 'active'),
      { rootSessionId: 'root-session' },
    );
    expect(card(target, 'resurrect').querySelector('.subagent-body')?.textContent).toContain('Continue the revie');
    expect(card(target, 'resurrect').querySelector('.subagent-body')?.textContent).toContain('Inspect the deployment');
    expect(card(target, 'resurrect').querySelector('[aria-label="Open team/worker view"]')).toBeNull();

    await update(
      presentation({ operation: 'resurrect', parameters: { agents: requested('Continue the review and tests.'), source: 'model' }, result: { affectedAgents: [] } }, 'active'),
    );
    expect(card(target, 'resurrect').querySelector('.subagent-body')?.textContent).toContain('review and tests');

    await update(
      presentation({
        operation: 'resurrect',
        parameters: { agents: requested('Continue the review and tests.'), source: 'model' },
        result: {
          affectedAgents: [
            { path: ['team', 'scout'], sessionId: 'scout-session', state: 'running' },
            { path: ['team', 'worker'], sessionId: 'worker-session', state: 'running' },
          ],
        },
      }),
    );
    const resurrectCard = card(target, 'resurrect');
    expect(agentRow(resurrectCard, 'team/worker').parentElement?.textContent).toContain('review and tests');
    expect(agentRow(resurrectCard, 'team/scout').parentElement?.textContent).toContain('Inspect the deployment');
    expect(resurrectCard.querySelector('[aria-label="Open team/worker view"]')).not.toBeNull();
  });

  it('keeps a resurrection task visible when the call fails', async () => {
    const { target } = await renderToolCard(
      presentation(
        {
          operation: 'resurrect',
          parameters: { agents: [{ id: 'worker', sessionId: 'saved', task: 'Continue the review.' }], source: 'model' },
          result: { affectedAgents: [], error: 'Session not found.' },
        },
        'error',
      ),
    );
    const resurrectCard = card(target, 'resurrect');
    expect(agentRow(resurrectCard, 'team/worker')).toBeDefined();
    expect(resurrectCard.querySelector('.subagent-body')?.textContent).toContain('Continue the review');
    expect(section(resurrectCard, 'Error').textContent).toContain('Session not found');
  });

  it('shows a view action, outcome, session identity, and output on resurrection', async () => {
    const { target } = await renderCustomCards(
      [
        presentation({
          operation: 'resurrect',
          parameters: { agents: [{ id: 'worker', sessionId: 'saved-session', task: 'continue', channels: ['parent'] }], source: 'user' },
          result: {
            affectedAgents: [{ path: ['team', 'worker'], sessionId: 'saved-session', incarnation: 'incarnation-2', state: 'idle', usage, output: 'The `review` is **done**.' }],
          },
        }),
      ],
      { rootSessionId: 'root-session' },
    );
    const resurrectCard = card(target, 'resurrect');
    expect(statusText(resurrectCard)).toContain('restored');
    expect(resurrectCard.querySelector('.subagent-view-button')?.getAttribute('aria-label')).toBe('Open team/worker view');
    expect(agentRow(resurrectCard, 'team/worker').textContent).toContain('Idle');
    expect(resurrectCard.textContent).toContain('saved-session');
    expect(section(resurrectCard, 'Output').querySelector('code')?.textContent).toBe('review');
    expectUsageBottomRight(agentRow(resurrectCard, 'team/worker').closest('.subagent-agent-block')!);
  });
});
