// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import { projectDetachedTurns } from '#lib/change-history/turn-projection.js';
import type { PimoteAgentMessage, PimoteConversationEvent } from '@pimote/shared';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { showTranscript } from '#lib/change-history/route.js';
import type { PendingTranscriptJump } from '#lib/transcript-navigation.js';

vi.mock('#lib/stores/connection.svelte.js', () => ({
  connection: new Proxy(
    {
      status: 'connected',
      managerRoot: null,
      send: vi.fn(async () => ({
        success: true,
        data: { steering: ['queued question'], followUp: [] },
      })),
    },
    {
      get(target, property) {
        return property in target ? target[property as keyof typeof target] : vi.fn();
      },
    },
  ),
}));
const { default: MessageList } = await import('#lib/components/MessageList.svelte');
const { default: InputBar } = await import('#lib/components/InputBar.svelte');
let component: ReturnType<typeof mount> | undefined;
afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  conversationRegistry.conversations = {};
  conversationRegistry.clearSubagentRoot('root');
  conversationRegistry.viewedConversationId = null;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function fixture(kind: 'root' | 'child') {
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  conversationRegistry.addConversation('root', '/workspace', 'workspace');
  conversationRegistry.switchTo('root');
  const path = ['worker'];
  let cursor = 0;
  if (kind === 'child') {
    conversationRegistry.handleEvent({
      type: 'subagent_view_snapshot',
      conversationId: 'root',
      childConversationId: 'child',
      path,
      incarnation: 'inc',
      viewCursor: cursor,
      state: {
        conversationId: 'child',
        sessionFile: undefined,
        model: null,
        thinkingLevel: 'high',
        availableThinkingLevels: [],
        isStreaming: true,
        isCompacting: false,
        autoCompactionEnabled: false,
        messageCount: 0,
      },
      messages: [],
    });
    conversationRegistry.selectSubagentView('root', path);
  }
  const dispatch = (type: string, payload: Record<string, unknown> = {}) => {
    const event = { type, conversationId: kind === 'child' ? 'child' : 'root', cursor: ++cursor, ...payload } as PimoteConversationEvent;
    conversationRegistry.handleEvent(
      kind === 'child'
        ? {
            type: 'subagent_view_event',
            conversationId: 'root',
            childConversationId: 'child',
            path,
            incarnation: 'inc',
            viewCursor: cursor,
            event,
          }
        : event,
    );
    flushSync();
  };
  return {
    path,
    dispatch,
    get surface() {
      return kind === 'child' ? conversationRegistry.getSubagentAttachment('root', path)! : conversationRegistry.conversations.root;
    },
    mount() {
      const target = document.createElement('div');
      document.body.append(target);
      component = mount(MessageList, { target });
      flushSync();
      return target;
    },
  };
}

it('renders a transcript without loading an unadvertised message tree', () => {
  vi.mocked(connection.send).mockClear();
  const f = fixture('root');
  f.surface.harnessId = 'registered-tool';
  f.surface.features = [];
  f.dispatch('message_end', { message: { role: 'user', entryId: 'external-entry', content: [{ type: 'text', text: 'External prompt' }] } });

  const target = f.mount();

  expect(target.textContent).toContain('External prompt');
  expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'get_tree' }));
});

it('exposes mobile Abort only while a streaming conversation advertises cancellation', async ({ onTestFinished }) => {
  const viewport = vi.spyOn(await import('#lib/mobile-viewport.svelte.js'), 'isMobileViewport').mockReturnValue(true);
  onTestFinished(() => viewport.mockRestore());
  const f = fixture('root');
  f.surface.features = [];
  f.dispatch('agent_start');
  const target = f.mount();
  const abort = () => target.querySelector('button[aria-label="Abort"]');
  expect(abort()).toBeNull();

  f.surface.features = ['cancel'];
  flushSync();
  expect(abort()).not.toBeNull();
  f.dispatch('agent_settled');
  expect(abort()).toBeNull();
});

const chartAnswer: PimoteAgentMessage = {
  role: 'assistant',
  content: [{ type: 'text', text: 'Summary\n\n```chart\n{"type":"bar","title":"Load","items":[{"label":"Today","value":23}]}\n```' }],
};

it('renders a Markdown chart in a detached transcript', () => {
  fixture('root');
  const messages = [chartAnswer];
  const messageKeys = ['answer'];
  const source = { conversationId: 'detached', messages, messageKeys, toolExecutions: {}, ...projectDetachedTurns(messages, messageKeys) };
  component = mount(MessageList, { target: document.body, props: { source, readOnly: true } });
  flushSync();
  expect(document.querySelectorAll('figure')).toHaveLength(1);
  expect(document.body.textContent).toMatch(/Summary[\s\S]*Today/);
});

describe('inline static reports', () => {
  const host = { toolName: 'pimote_static_host', toolCallId: 'host' };
  const args = { title: 'Menu preview', slug: 'demo', folder: '/tmp/menu' };
  const request = { role: 'assistant', content: [{ type: 'tool_call', ...host, args }] };
  const output = { slug: 'demo-2', url: '/s/demo-2/' };
  const card = { id: 'static-host:static-host:demo-2', header: { title: 'Menu preview' }, href: output.url };

  it('links a completed call to the resolved route, keeping its input and output accessible until and after removal', async () => {
    const f = fixture('root');
    f.dispatch('message_start', { role: 'assistant' });
    f.dispatch('message_end', { message: request });
    f.dispatch('tool_execution_start', { ...host, args });
    f.dispatch('panel_update', { cards: [card] });
    const target = f.mount();
    expect(target.querySelector('a')).toBeNull();
    expect(target.textContent).toContain('running');
    f.dispatch('tool_execution_end', { ...host, result: { content: [], structuredContent: output } });
    const link = target.querySelector('a')!;
    expect(link.getAttribute('href')).toBe(output.url);
    expect(link.target).toBe('_blank');
    expect(link.textContent).toContain(card.header.title);
    expect(target.textContent).not.toContain(args.folder);
    target.querySelector<HTMLButtonElement>('[aria-label="Tool details: pimote_static_host"]')!.click();
    await tick();
    expect(target.textContent).toContain(args.folder);
    expect(target.textContent).toContain(output.url);
    f.dispatch('panel_update', { cards: [] });
    expect(target.querySelector('a')).toBeNull();
    expect(target.textContent).toContain(host.toolName);
    expect(target.textContent).toContain(args.folder);
  });

  it('replays alreadyHosted against the original card, using the federated href in the current tab on mobile', async ({ onTestFinished }) => {
    const viewport = vi.spyOn(await import('#lib/mobile-viewport.svelte.js'), 'isMobileViewport').mockReturnValue(true);
    onTestFinished(() => viewport.mockRestore());
    const f = fixture('root');
    const result = JSON.stringify({ ...output, alreadyHosted: true });
    f.dispatch('full_resync', { state: f.surface, messages: [request, { role: 'toolResult', content: [{ type: 'tool_result', ...host, result }] }] });
    const target = f.mount();
    expect(target.querySelector('a')).toBeNull();
    const original = { ...card, href: '/s/~peer/demo-2/', header: { title: 'Original report' } };
    f.dispatch('panel_update', { cards: [original] });
    const link = target.querySelector('a')!;
    expect(link.getAttribute('href')).toBe(original.href);
    expect(link.textContent).toContain(original.header.title);
    expect(link.target).toBe('');
  });

  it.each([
    { kind: 'root', result: JSON.stringify(output), isError: true },
    { kind: 'root', result: 'unrecognized response' },
    { kind: 'root', result: JSON.stringify({ ...output, url: `https://elsewhere.test${output.url}` }) },
    { kind: 'child', result: JSON.stringify(output) },
  ] as const)('keeps the ordinary disclosure for an error, unsupported result, or another conversation’s card: $kind $result', ({ kind, ...response }) => {
    const f = fixture(kind);
    f.dispatch('message_start', { role: 'assistant' });
    f.dispatch('message_end', { message: request });
    f.dispatch('tool_execution_start', { ...host, args });
    f.dispatch('tool_execution_end', { ...host, ...response });
    conversationRegistry.handleEvent({ type: 'panel_update', conversationId: 'root', cards: [card] });
    const target = f.mount();
    expect(target.querySelector('a')).toBeNull();
    expect(target.textContent).toContain(host.toolName);
  });
});

describe.each(['root', 'child'] as const)('%s live behavior', (kind) => {
  it('renders a Markdown chart in the answer without a tool call', () => {
    const f = fixture(kind);
    const target = f.mount();
    f.dispatch('message_start', { role: 'assistant' });
    f.dispatch('message_end', { message: chartAnswer });
    expect(target.querySelector('figure')?.textContent).toContain('Today');
  });

  it('keeps keyboard focus on the tool while bash arguments stream', () => {
    const f = fixture(kind);
    f.dispatch('agent_start');
    f.dispatch('message_start', { role: 'assistant' });
    f.dispatch('message_update', {
      subtype: 'start',
      contentIndex: 0,
      content: { type: 'tool_call', text: '' },
      toolCallId: 'bash-call',
      toolName: 'bash',
    });
    f.dispatch('message_update', {
      subtype: 'delta',
      contentIndex: 0,
      content: { type: 'tool_call', text: '{"command":"printf hello' },
    });
    const target = f.mount();
    const header = [...target.querySelectorAll('button')].find((button) => button.textContent?.includes('bash'))!;
    expect(header).not.toBeNull();
    header.focus();
    expect(document.activeElement?.tagName === 'BUTTON' && document.activeElement.textContent?.includes('bash')).toBe(true);
    f.dispatch('message_update', {
      subtype: 'delta',
      contentIndex: 0,
      content: { type: 'tool_call', text: ' world"}' },
    });
    expect(document.activeElement?.tagName === 'BUTTON' && document.activeElement.textContent?.includes('bash')).toBe(true);
  });

  it.each([
    { toolCallId: '__proto__', toolName: 'ssh_read' },
    { toolCallId: 'constructor', toolName: 'ssh_read' },
    { toolCallId: 'toString', toolName: 'ssh_read' },
    { toolCallId: '__proto__', toolName: 'codemode' },
  ])('renders live $toolName results with the reserved ID $toolCallId', async ({ toolCallId, toolName }) => {
    const f = fixture(kind);
    const builtin = toolCallId === '__proto__' ? Object.prototype : toolCallId === 'constructor' ? Object : Object.prototype.toString;
    const properties = ['status', 'result', 'data', 'images', 'isError', 'durationMs'];
    const before = properties.map((property) => Object.getOwnPropertyDescriptor(builtin, property));
    try {
      f.dispatch('message_start', { role: 'assistant' });
      f.dispatch('message_end', { message: { role: 'assistant', content: [{ type: 'tool_call', toolCallId, toolName, args: {} }] } });
      const target = f.mount();
      f.dispatch('tool_execution_start', { toolCallId, toolName, args: {} });
      f.dispatch('tool_execution_end', { toolCallId, result: 'Live result' });
      const header = target.querySelector<HTMLButtonElement>('.tool-header')!;
      if (header.getAttribute('aria-expanded') === 'false') {
        header.click();
      }
      await tick();
      expect(target.textContent).toContain('Live result');
      expect(target.textContent?.toLowerCase()).toContain('completed');
      for (const [index, property] of properties.entries()) {
        expect(Object.getOwnPropertyDescriptor(builtin, property)).toEqual(before[index]);
      }
    } finally {
      for (const [index, property] of properties.entries()) {
        if (before[index]) {
          Object.defineProperty(builtin, property, before[index]);
        } else {
          Reflect.deleteProperty(builtin, property);
        }
      }
    }
  });

  it('handles a reserved call ID when the tool never starts', () => {
    const f = fixture(kind);
    const before = Object.getOwnPropertyDescriptor(Object.prototype, 'status');
    f.dispatch('message_start', { role: 'assistant' });
    f.dispatch('message_end', { message: { role: 'assistant', content: [{ type: 'tool_call', toolCallId: '__proto__', toolName: 'ssh_read', args: {} }] } });
    expect(() => f.dispatch('agent_end')).not.toThrow();
    expect(Object.getOwnPropertyDescriptor(Object.prototype, 'status')).toEqual(before);
  });

  it('keeps the reasoning disclosure open when the assistant message finishes', () => {
    const f = fixture(kind);
    f.dispatch('agent_start');
    f.dispatch('message_start', { role: 'assistant' });
    f.dispatch('message_update', { subtype: 'start', contentIndex: 0, content: { type: 'thinking', text: '' } });
    f.dispatch('message_update', {
      subtype: 'delta',
      contentIndex: 0,
      content: { type: 'thinking', text: 'Compare both conversation paths and keep each reasoning disclosure open until the reader closes it.' },
    });
    const target = f.mount();
    expect(target.textContent).toContain('Compare both conversation paths and keep each reasoning disclosure open until the reader closes it.');
    f.dispatch('message_end', {
      message: { role: 'assistant', content: [{ type: 'thinking', text: 'Compare both conversation paths and keep each reasoning disclosure open until the reader closes it.' }] },
    });
    expect(target.textContent).toContain('Compare both conversation paths and keep each reasoning disclosure open until the reader closes it.');
  });

  it('returns queued text to the composer after Abort', async () => {
    const f = fixture(kind);
    f.surface.draftText = 'keep draft';
    f.dispatch('agent_start');
    f.dispatch('queue_update', { steering: ['queued question'], followUp: [] });
    const target = document.createElement('div');
    document.body.append(target);
    component = mount(InputBar, { target });
    flushSync();
    target.querySelector<HTMLButtonElement>('button[title="Abort"]')!.click();
    await vi.waitFor(() => {
      flushSync();
      expect(target.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')?.value).toBe('queued question\nkeep draft');
    });
  });

  it('shows the summary where compaction finished even after a long retained turn', () => {
    const f = fixture(kind);
    const target = f.mount();
    const kept = Array.from({ length: 80 }, (_, i) => ({
      role: 'assistant',
      entryId: `kept-${i}`,
      content: [{ type: 'text', text: `Answer ${i}` }],
    }));
    f.dispatch('full_resync', {
      state: { ...f.surface, isStreaming: false, isCompacting: false },
      branchEntryIds: [...kept.map((message) => message.entryId), 'compact', 'later'],
      messages: [
        { role: 'compactionSummary', entryId: 'compact', content: [{ type: 'text', text: 'Saved decisions' }] },
        ...kept,
        { role: 'user', entryId: 'later', content: [{ type: 'text', text: 'Next question' }] },
      ],
    });
    expect(target.textContent).toMatch(/Answer 79.*context compacted.*Next question/s);
    const chip = Array.from(target.querySelectorAll('button')).find((button) => button.textContent?.includes('context compacted'));
    chip!.click();
    flushSync();
    expect(target.textContent).toContain('Saved decisions');
  });

  it('shows a compacting indicator in the transcript while context compaction runs', () => {
    const f = fixture(kind);
    const target = f.mount();
    expect(target.textContent).not.toContain('Compacting context…');
    f.dispatch('auto_compaction_start', { reason: 'manual' });
    expect(target.textContent).toContain('Compacting context…');
    f.dispatch('auto_compaction_end', { result: {}, aborted: false, willRetry: false });
    expect(target.textContent).not.toContain('Compacting context…');
  });
});

type TranscriptRegistry = typeof conversationRegistry & {
  showTranscriptEntry(conversationId: string, entryId: string, turnEndEntryId?: string, jump?: PendingTranscriptJump): boolean;
};
const transcriptRegistry = conversationRegistry as TranscriptRegistry;

describe('exact transcript anchors', () => {
  it('mounts and focuses an old entry in the already-viewed root transcript', async () => {
    const f = fixture('root');
    f.surface.messages = Array.from({ length: 200 }, (_, index) => ({
      role: 'assistant' as const,
      entryId: `entry-${index}`,
      content: [{ type: 'text' as const, text: `Saved answer ${index}` }],
    }));
    f.surface.messageKeys = f.surface.messages.map((_, index) => `row-${index}`);
    const previousScroll = Element.prototype.scrollIntoView;
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    try {
      const target = f.mount();
      expect(target.textContent).not.toContain('Saved answer 5');
      expect(transcriptRegistry.showTranscriptEntry('root', 'entry-5')).toBe(true);
      await tick();
      await tick();
      expect(document.activeElement).not.toBe(document.body);
      expect(target.contains(document.activeElement)).toBe(true);
      expect(document.activeElement?.textContent).toContain('Saved answer 5');
      expect(scroll).toHaveBeenCalled();
    } finally {
      Element.prototype.scrollIntoView = previousScroll;
    }
  });

  it('requires both the selected child conversation and exact entry to match', async () => {
    const f = fixture('child');
    f.surface.messages = [{ role: 'assistant', entryId: 'shared-id', content: [{ type: 'text', text: 'Child answer' }] }];
    f.surface.messageKeys = ['child-row'];
    conversationRegistry.conversations.root.messages = [{ role: 'assistant', entryId: 'shared-id', content: [{ type: 'text', text: 'Root answer' }] }];
    conversationRegistry.conversations.root.messageKeys = ['root-row'];
    const previousScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = vi.fn();
    try {
      const target = f.mount();
      vi.mocked(connection.send).mockClear();
      expect(transcriptRegistry.showTranscriptEntry('root', 'shared-id')).toBe(false);
      expect(transcriptRegistry.showTranscriptEntry('child', 'missing')).toBe(false);
      expect(transcriptRegistry.showTranscriptEntry('child', 'shared-id')).toBe(true);
      await tick();
      await tick();
      expect(document.activeElement).not.toBe(document.body);
      expect(target.contains(document.activeElement)).toBe(true);
      expect(document.activeElement?.textContent).toContain('Child answer');
      const commandTypes = vi.mocked(connection.send).mock.calls.map(([command]) => command.type);
      expect(commandTypes).not.toContain('navigate_tree');
      expect(commandTypes).not.toContain('open_conversation');
    } finally {
      Element.prototype.scrollIntoView = previousScroll;
    }
  });

  it.each(['root', 'child'] as const)('requires the exact turn end on the current %s branch', async (kind) => {
    const f = fixture(kind);
    const conversationId = kind === 'root' ? 'root' : 'child';
    f.surface.messages = [{ role: 'assistant', entryId: 'anchor', content: [{ type: 'text', text: 'Exact anchor' }] }];
    f.surface.isStreaming = false;
    f.surface.messageKeys = ['row'];
    f.surface.branchEntryIds = ['prior', 'anchor', 'turn-result'];
    const previousScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = vi.fn();
    try {
      const target = f.mount();
      expect(transcriptRegistry.showTranscriptEntry(conversationId, 'anchor', 'turn-result')).toBe(true);
      await tick();
      await tick();
      expect(target.contains(document.activeElement)).toBe(true);
      expect(document.activeElement?.textContent).toContain('Exact anchor');
      f.surface.branchEntryIds = ['prior', 'anchor', 'other-result'];
      expect(transcriptRegistry.showTranscriptEntry(conversationId, 'anchor', 'turn-result')).toBe(false);
      f.surface.branchEntryIds = ['turn-result', 'anchor'];
      expect(transcriptRegistry.showTranscriptEntry(conversationId, 'anchor', 'turn-result')).toBe(false);
      f.surface.branchEntryIds = undefined;
      expect(transcriptRegistry.showTranscriptEntry(conversationId, 'anchor', 'turn-result')).toBe(false);
      f.surface.branchEntryIds = ['anchor', 'turn-result'];
      f.dispatch('tree_navigation_start', { summarizing: false });
      expect(transcriptRegistry.showTranscriptEntry(conversationId, 'anchor', 'turn-result')).toBe(false);
      f.dispatch('tree_navigation_end');
      expect(transcriptRegistry.showTranscriptEntry(conversationId, 'anchor', 'turn-result')).toBe(false);
    } finally {
      Element.prototype.scrollIntoView = previousScroll;
    }
  });

  it('uses mounted message IDs for a completed turn appended after the last branch snapshot', async () => {
    const f = fixture('root');
    f.surface.isStreaming = false;
    f.surface.messages = [
      {
        role: 'assistant',
        entryId: 'anchor',
        content: [
          { type: 'text', text: 'Recent turn' },
          { type: 'tool_call', toolCallId: 'recent-call', toolName: 'read', args: {} },
        ],
      },
      { role: 'toolResult', entryId: 'result', content: [{ type: 'tool_result', toolCallId: 'recent-call', toolName: 'read', result: 'Output' }] },
    ];
    f.surface.messageKeys = ['recent', 'recent-result'];
    f.surface.branchEntryIds = ['older-entry'];
    const previousScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = vi.fn();
    try {
      const target = f.mount();
      const navigate = vi.fn();
      const open = () =>
        showTranscript(
          {
            conversationId: 'root',
            historyId: 'history',
            pointId: 42,
            anchor: { kind: 'available', conversationId: 'root', entryId: 'anchor', turnEndEntryId: 'result', branch: 'current' },
          },
          { showEntry: (conversationId, entryId, end, jump) => transcriptRegistry.showTranscriptEntry(conversationId, entryId, end, jump), navigate },
        );
      open();
      await tick();
      await tick();
      expect(navigate).not.toHaveBeenCalled();
      expect(target.contains(document.activeElement)).toBe(true);
      expect(document.activeElement?.textContent).toContain('Recent turn');
      f.dispatch('tree_navigation_start', { summarizing: false });
      f.dispatch('tree_navigation_end');
      open();
      expect(navigate).toHaveBeenCalledWith('/change-history/root/history/transcript/42');
    } finally {
      if (component) {
        await unmount(component);
      }
      component = undefined;
      await tick();
      Element.prototype.scrollIntoView = previousScroll;
    }
  });

  it('routes detached when the mounted transcript reuses a tool-call ID', async () => {
    const f = fixture('root');
    f.surface.messages = [
      { role: 'assistant', entryId: 'anchor', content: [{ type: 'tool_call', toolCallId: 'reused', toolName: 'read', args: {} }] },
      { role: 'toolResult', entryId: 'result', content: [{ type: 'tool_result', toolCallId: 'reused', toolName: 'read', result: 'First output' }] },
      { role: 'assistant', entryId: 'later', content: [{ type: 'tool_call', toolCallId: 'reused', toolName: 'read', args: {} }] },
      { role: 'toolResult', entryId: 'later-result', content: [{ type: 'tool_result', toolCallId: 'reused', toolName: 'read', result: 'Later output' }] },
    ];
    f.surface.messageKeys = ['first', 'first-result', 'second', 'second-result'];
    f.surface.branchEntryIds = ['anchor', 'result', 'later', 'later-result'];
    const previousScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = vi.fn();
    try {
      f.mount();
      const navigate = vi.fn();
      showTranscript(
        {
          conversationId: 'root',
          historyId: 'history',
          pointId: 42,
          anchor: { kind: 'available', conversationId: 'root', entryId: 'anchor', turnEndEntryId: 'result', branch: 'current' },
        },
        { showEntry: (conversationId, entryId, end, jump) => transcriptRegistry.showTranscriptEntry(conversationId, entryId, end, jump), navigate },
      );
      expect(navigate).toHaveBeenCalledWith('/change-history/root/history/transcript/42');
    } finally {
      if (component) {
        await unmount(component);
      }
      component = undefined;
      await tick();
      Element.prototype.scrollIntoView = previousScroll;
    }
  });

  it.each(['root', 'child'] as const)('routes detached if the accepted %s branch changes before focus', async (kind) => {
    const f = fixture(kind);
    const conversationId = kind === 'root' ? 'root' : 'child';
    f.surface.isStreaming = false;
    f.surface.messages = [{ role: 'assistant', entryId: 'anchor', content: [{ type: 'text', text: 'Recorded turn' }] }];
    f.surface.messageKeys = ['row'];
    f.surface.branchEntryIds = ['anchor', 'turn-result'];
    const previousScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = vi.fn();
    try {
      const target = f.mount();
      const navigate = vi.fn();
      vi.mocked(connection.send).mockClear();
      showTranscript(
        {
          conversationId: 'root',
          historyId: 'history',
          pointId: 42,
          anchor: { kind: 'available', conversationId, entryId: 'anchor', turnEndEntryId: 'turn-result', branch: 'current' },
        },
        { showEntry: (viewId, entryId, end, jump) => transcriptRegistry.showTranscriptEntry(viewId, entryId, end, jump), navigate },
      );
      f.surface.branchEntryIds = ['anchor', 'other-result'];
      await tick();
      await tick();
      expect(navigate).toHaveBeenCalledOnce();
      expect(navigate).toHaveBeenCalledWith('/change-history/root/history/transcript/42');
      expect(target.contains(document.activeElement) && document.activeElement?.textContent?.includes('Recorded turn')).toBeFalsy();
      expect(vi.mocked(connection.send)).not.toHaveBeenCalled();
    } finally {
      if (component) {
        await unmount(component);
      }
      component = undefined;
      await tick();
      Element.prototype.scrollIntoView = previousScroll;
    }
  });

  it.each([
    { branchChanged: false, pointer: true },
    { branchChanged: true, pointer: true },
    { branchChanged: false, pointer: false },
  ])('does not navigate or steal focus after a newer user action ($branchChanged, $pointer)', async ({ branchChanged, pointer }) => {
    const f = fixture('root');
    f.surface.messages = [{ role: 'assistant', entryId: 'anchor', content: [{ type: 'text', text: 'Recorded turn' }] }];
    f.surface.messageKeys = ['row'];
    f.surface.branchEntryIds = ['anchor', 'turn-result'];
    const nextAction = document.createElement('button');
    nextAction.textContent = 'New action';
    document.body.append(nextAction);
    const previousScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = vi.fn();
    try {
      f.mount();
      const navigate = vi.fn();
      showTranscript(
        {
          conversationId: 'root',
          historyId: 'history',
          pointId: 42,
          anchor: { kind: 'available', conversationId: 'root', entryId: 'anchor', turnEndEntryId: 'turn-result', branch: 'current' },
        },
        { showEntry: (viewId, entryId, end, jump) => transcriptRegistry.showTranscriptEntry(viewId, entryId, end, jump), navigate },
      );
      if (pointer) {
        nextAction.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      }
      nextAction.focus();
      if (branchChanged) {
        f.surface.branchEntryIds = ['anchor', 'other-result'];
      }
      await tick();
      await tick();
      expect(navigate).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(nextAction);
    } finally {
      if (component) {
        await unmount(component);
      }
      component = undefined;
      await tick();
      Element.prototype.scrollIntoView = previousScroll;
    }
  });

  it('does not route a pending jump after the viewed conversation changes', async () => {
    const f = fixture('root');
    f.surface.messages = [{ role: 'assistant', entryId: 'anchor', content: [{ type: 'text', text: 'Recorded turn' }] }];
    f.surface.messageKeys = ['row'];
    f.surface.branchEntryIds = ['anchor', 'turn-result'];
    conversationRegistry.addConversation('other', '/other', 'other');
    const previousScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = vi.fn();
    try {
      f.mount();
      const navigate = vi.fn();
      showTranscript(
        {
          conversationId: 'root',
          historyId: 'history',
          pointId: 42,
          anchor: { kind: 'available', conversationId: 'root', entryId: 'anchor', turnEndEntryId: 'turn-result', branch: 'current' },
        },
        { showEntry: (viewId, entryId, end, jump) => transcriptRegistry.showTranscriptEntry(viewId, entryId, end, jump), navigate },
      );
      conversationRegistry.switchTo('other');
      await tick();
      await tick();
      expect(navigate).not.toHaveBeenCalled();
    } finally {
      if (component) {
        await unmount(component);
      }
      component = undefined;
      await tick();
      Element.prototype.scrollIntoView = previousScroll;
    }
  });

  it('does not focus an anchor when its completed branch changes during a jump', async () => {
    const f = fixture('root');
    f.surface.messages = [{ role: 'assistant', entryId: 'anchor', content: [{ type: 'text', text: 'Recorded turn' }] }];
    f.surface.messageKeys = ['row'];
    f.surface.branchEntryIds = ['anchor', 'turn-result'];
    const previousScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = vi.fn();
    try {
      const target = f.mount();
      expect(transcriptRegistry.showTranscriptEntry('root', 'anchor', 'turn-result')).toBe(true);
      f.surface.branchEntryIds = ['anchor', 'other-result'];
      await tick();
      await tick();
      expect(target.contains(document.activeElement) && document.activeElement?.textContent?.includes('Recorded turn')).toBeFalsy();
    } finally {
      if (component) {
        await unmount(component);
      }
      component = undefined;
      await tick();
      Element.prototype.scrollIntoView = previousScroll;
    }
  });

  it('does not focus a colliding entry after the viewed conversation changes during a jump', async () => {
    const f = fixture('root');
    f.surface.messages = [{ role: 'assistant', entryId: 'same-entry', content: [{ type: 'text', text: 'Original answer' }] }];
    f.surface.messageKeys = ['same-row'];
    conversationRegistry.addConversation('other', '/other', 'other');
    conversationRegistry.conversations.other.messages = [{ role: 'assistant', entryId: 'same-entry', content: [{ type: 'text', text: 'Other answer' }] }];
    conversationRegistry.conversations.other.messageKeys = ['same-row'];
    const previousScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = vi.fn();
    try {
      const target = f.mount();
      expect(transcriptRegistry.showTranscriptEntry('root', 'same-entry')).toBe(true);
      conversationRegistry.switchTo('other');
      await tick();
      await tick();
      expect(target.contains(document.activeElement) && document.activeElement?.textContent?.includes('Other answer')).toBeFalsy();
    } finally {
      Element.prototype.scrollIntoView = previousScroll;
    }
  });

  it('keeps a non-detached read-only transcript pointer-inert', async () => {
    const f = fixture('root');
    f.dispatch('message_end', { message: { role: 'assistant', content: [{ type: 'tool_call', toolCallId: 'call', toolName: 'read', args: {} }] } });
    const stylesheet = document.createElement('style');
    stylesheet.textContent = '.pointer-events-none { pointer-events: none; }';
    document.head.append(stylesheet);
    const target = document.createElement('div');
    document.body.append(target);
    try {
      component = mount(MessageList, { target, props: { readOnly: true } });
      await tick();
      const header = target.querySelector<HTMLButtonElement>('.tool-header');
      expect(header).not.toBeNull();
      expect(getComputedStyle(header!).pointerEvents).toBe('none');
    } finally {
      stylesheet.remove();
    }
  });

  it('focuses a detached persisted entry without exposing live transcript actions', async () => {
    fixture('child');
    const target = document.createElement('div');
    document.body.append(target);
    const previousScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = vi.fn();
    try {
      component = mount(MessageList, {
        target,
        props: {
          readOnly: true,
          anchorEntryId: 'saved-entry',
          source: {
            conversationId: 'saved-child',
            messages: [{ role: 'assistant', entryId: 'saved-entry', content: [{ type: 'text', text: 'Saved child answer' }] }],
            messageKeys: ['saved-row'],
            toolExecutions: {},
          },
        } as never,
      });
      await tick();
      await tick();
      expect(document.activeElement).not.toBe(document.body);
      expect(target.contains(document.activeElement)).toBe(true);
      expect(document.activeElement?.textContent).toContain('Saved child answer');
      expect(target.querySelector('button[title="Redo from here"]')).toBeNull();
      expect(target.querySelector('button[aria-label="Fork from this message"]')).toBeNull();
    } finally {
      Element.prototype.scrollIntoView = previousScroll;
    }
  });
});
