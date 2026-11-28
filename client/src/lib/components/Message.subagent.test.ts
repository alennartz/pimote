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
import { sessionRegistry } from '$lib/stores/session-registry.svelte.js';
import Message from './Message.svelte';
import type { MessageToolExecution } from './Message.svelte';

let component: ReturnType<typeof mount> | undefined;

const resurrectionRoot = 'resurrection-root';
const awaitRoot = 'await-root';
const usage = { input: 5, output: 6, cacheRead: 7, cacheWrite: 8, cost: 0.015, turns: 2 };

afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  vi.unstubAllGlobals();
  sessionRegistry.clearSubagentRoot(resurrectionRoot);
  sessionRegistry.clearSubagentRoot(awaitRoot);
  if (sessionRegistry.sessions[awaitRoot]) {
    sessionRegistry.removeSession(awaitRoot);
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

type RenderOptions = { rootSessionId?: string; agentPath?: AgentPath; toolExecutions?: Record<string, MessageToolExecution> };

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

function expectCumulativeUsage(element: HTMLElement, expected: { turns: number; inputIncludingCache: number; output: number }): void {
  const summaries = [...element.querySelectorAll('[aria-label="Cumulative usage"]')];
  const terms = summaries.map((summary) => Object.fromEntries([...summary.querySelectorAll('dt')].map((term) => [term.textContent, term.nextElementSibling?.textContent?.trim()])));
  expect(terms).toContainEqual(
    expect.objectContaining({
      Turns: String(expected.turns),
      'Input tokens': expect.stringMatching(new RegExp(`\\b${expected.inputIncludingCache}\\b[^0-9]*incl(?:uding|\\.)? cache`, 'i')),
      'Output tokens': String(expected.output),
    }),
  );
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

    messageCard.querySelector<HTMLButtonElement>('.subagent-header')?.click();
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
    expect(awaitCard.textContent).toContain('Awaited agents');
    expect(agentRow(awaitCard, 'team/worker').textContent).toContain('Waiting');
    expect(awaitCard.textContent).not.toMatch(/Last activity:|Cumulative usage:/);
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
    expect(agentRow(awaitCard, 'team/worker').textContent).toContain('Working');
    expect(agentRow(awaitCard, 'team/missing').textContent).toContain('Waiting');
    expect(awaitCard.querySelector('[data-agent-path="team/other"]')).toBeNull();
    expect(awaitCard.textContent).toContain('Last activity: Checking keyboard navigation');
    expectCumulativeUsage(awaitCard, { turns: 2, inputIncludingCache: 20, output: 6 });

    sessionRegistry.handleEvent({
      type: 'subagent_event',
      sessionId: awaitRoot,
      cursor: 1,
      sequence: 2,
      kind: 'node_updated',
      node: { ...worker, state: 'waiting', activity: 'Asked for a review', usage: { ...usage, turns: 3, input: 15, output: 11 } },
    });
    await tick();
    expect(agentRow(awaitCard, 'team/worker').textContent).toContain('Waiting');
    expect(awaitCard.textContent).toContain('Last activity: Asked for a review');
    expectCumulativeUsage(awaitCard, { turns: 3, inputIncludingCache: 30, output: 11 });
    expect(awaitCard.textContent).not.toContain('Checking keyboard navigation');

    awaitCard.querySelector<HTMLButtonElement>('button[aria-label="Open team/worker view"]')!.click();
    expect(sessionRegistry.getSelectedSubagentPath(awaitRoot)).toEqual(path);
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
    expect(awaitCard.textContent).toContain('Result held. Not delivered to the parent.');
    expect(agentRow(awaitCard, 'team/failed-worker').textContent).toContain('Failed');
    expect(awaitCard.textContent).toContain('Error: Runner stopped unexpectedly');
    expect(agentRow(awaitCard, 'team/working-worker').textContent).toContain('Working');
    expect(awaitCard.textContent).toContain('Results on hold');
    expect(awaitCard.querySelector('[aria-label="Output"]')).toBeNull();
  });

  it('does not borrow live usage for a settled result while waiting for another agent', async () => {
    const path = ['team', 'worker'];
    const worker = awaitNode(path, { usage: { ...usage, turns: 17 } });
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
    expect(agentRow(awaitCard, 'team/other').textContent).toContain('Waiting');
    expect(section(awaitCard, 'Output').textContent).toContain('The result before the next run');
    expect(awaitCard.textContent).not.toMatch(/cumulative usage|17 turns/i);
  });

  it('renders recorded results after settling without borrowing a later runtime’s activity, usage or persona', async () => {
    const path = ['team', 'worker'];
    const worker = awaitNode(path, { persona: 'reviewer', activity: 'Checking results', usage: { ...usage, turns: 17 } });
    const parameters = { agents: ['worker'] };
    sessionRegistry.handleEvent({ type: 'subagent_snapshot', sessionId: awaitRoot, sequence: 1, ready: true, nodes: [worker] });
    const { target, update } = await renderToolCard(presentation({ operation: 'await', parameters, result: { statuses: [] } }, 'active'), { rootSessionId: awaitRoot });
    expect(card(target, 'await').textContent).toContain('Last activity: Checking results');

    await update(
      presentation({
        operation: 'await',
        parameters,
        result: { statuses: [{ path, state: 'idle', output: 'Recorded **result**.', sessionId: worker.sessionId, usage }] },
      }),
    );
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
    expect(agentRow(awaitCard, 'team/worker').textContent).toContain('Idle');
    expect(awaitCard.textContent).toContain('2 turns');
    expect(section(awaitCard, 'Output').querySelector('strong')?.textContent).toBe('result');
    expect(awaitCard.textContent).not.toMatch(/reviewer|tester|Last activity|Cumulative usage|99 turns/);
    expect(awaitCard.querySelector('button[aria-label="Open team/worker view"]')).toBeNull();
  });

  it('labels each awaited agent with its outcome, held and removed included', async () => {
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
    expect(agentRow(awaitCard, 'team/worker').textContent).toContain('Idle');
    expect(agentRow(awaitCard, 'team/scout').textContent).toContain('Held');
    expect(agentRow(awaitCard, 'team/old').textContent).toContain('Removed');
    expectCumulativeUsage(awaitCard, { turns: 2, inputIncludingCache: 20, output: 6 });
    expect(awaitCard.textContent).toContain('Held findings');
    expect(awaitCard.textContent).toContain('Partial notes');
    const outputs = [...awaitCard.querySelectorAll<HTMLElement>('[aria-label="Output"]')];
    expect(outputs[0].querySelector('strong')?.textContent).toBe('healthy');
    expect(outputs[0].querySelectorAll('li')).toHaveLength(2);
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
    expect(awaitCard.textContent).toContain('Last activity: Checking the original task');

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
    expect(awaitCard.textContent).toContain('Last activity: Checking the original task');
    expect(awaitCard.textContent).not.toContain('Checking a later task');
    expectCumulativeUsage(awaitCard, { turns: 2, inputIncludingCache: 20, output: 6 });
    if (state === 'complete') {
      expect(agentRow(awaitCard, 'team/worker').textContent).toContain('Waiting');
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
    expect(agentRow(awaitCard, 'team/worker').textContent).toContain('Running');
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
  });
});
