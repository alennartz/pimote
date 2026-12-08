// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, tick, unmount } from 'svelte';
import type { PimoteSessionEvent } from '@pimote/shared';
import { sessionRegistry } from '$lib/stores/session-registry.svelte.js';
import { connection } from '$lib/stores/connection.svelte.js';

vi.mock('$lib/stores/connection.svelte.js', () => ({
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
const { default: MessageList } = await import('$lib/components/MessageList.svelte');
const { default: InputBar } = await import('$lib/components/InputBar.svelte');
let component: ReturnType<typeof mount> | undefined;
afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  sessionRegistry.sessions = {};
  sessionRegistry.clearSubagentRoot('root');
  sessionRegistry.viewedSessionId = null;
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
  sessionRegistry.addSession('root', '/workspace', 'workspace');
  sessionRegistry.switchTo('root');
  const path = ['worker'];
  let cursor = 0;
  if (kind === 'child') {
    sessionRegistry.handleEvent({
      type: 'subagent_view_snapshot',
      sessionId: 'root',
      childSessionId: 'child',
      path,
      incarnation: 'inc',
      viewCursor: cursor,
      state: {
        sessionId: 'child',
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
    sessionRegistry.selectSubagentView('root', path);
  }
  const dispatch = (type: string, payload: Record<string, unknown> = {}) => {
    const event = { type, sessionId: kind === 'child' ? 'child' : 'root', cursor: ++cursor, ...payload } as PimoteSessionEvent;
    sessionRegistry.handleEvent(
      kind === 'child'
        ? {
            type: 'subagent_view_event',
            sessionId: 'root',
            childSessionId: 'child',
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
      return kind === 'child' ? sessionRegistry.getSubagentAttachment('root', path)! : sessionRegistry.sessions.root;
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

describe.each(['root', 'child'] as const)('%s live behavior', (kind) => {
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

  it('keeps the reasoning disclosure open when the assistant message finishes', () => {
    const f = fixture(kind);
    f.dispatch('agent_start');
    f.dispatch('message_start', { role: 'assistant' });
    f.dispatch('message_update', { subtype: 'start', contentIndex: 0, content: { type: 'thinking', text: '' } });
    f.dispatch('message_update', {
      subtype: 'delta',
      contentIndex: 0,
      content: { type: 'thinking', text: 'Compare both session paths and keep each reasoning disclosure open until the reader closes it.' },
    });
    const target = f.mount();
    expect(target.textContent).toContain('Compare both session paths and keep each reasoning disclosure open until the reader closes it.');
    f.dispatch('message_end', {
      message: { role: 'assistant', content: [{ type: 'thinking', text: 'Compare both session paths and keep each reasoning disclosure open until the reader closes it.' }] },
    });
    expect(target.textContent).toContain('Compare both session paths and keep each reasoning disclosure open until the reader closes it.');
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

type TranscriptRegistry = typeof sessionRegistry & { showTranscriptEntry(sessionId: string, entryId: string): boolean };
const transcriptRegistry = sessionRegistry as TranscriptRegistry;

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

  it('requires both the selected child session and exact entry to match', async () => {
    const f = fixture('child');
    f.surface.messages = [{ role: 'assistant', entryId: 'shared-id', content: [{ type: 'text', text: 'Child answer' }] }];
    f.surface.messageKeys = ['child-row'];
    sessionRegistry.sessions.root.messages = [{ role: 'assistant', entryId: 'shared-id', content: [{ type: 'text', text: 'Root answer' }] }];
    sessionRegistry.sessions.root.messageKeys = ['root-row'];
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
      expect(commandTypes).not.toContain('open_session');
    } finally {
      Element.prototype.scrollIntoView = previousScroll;
    }
  });

  it('does not focus a colliding entry after the viewed session changes during a jump', async () => {
    const f = fixture('root');
    f.surface.messages = [{ role: 'assistant', entryId: 'same-entry', content: [{ type: 'text', text: 'Original answer' }] }];
    f.surface.messageKeys = ['same-row'];
    sessionRegistry.addSession('other', '/other', 'other');
    sessionRegistry.sessions.other.messages = [{ role: 'assistant', entryId: 'same-entry', content: [{ type: 'text', text: 'Other answer' }] }];
    sessionRegistry.sessions.other.messageKeys = ['same-row'];
    const previousScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = vi.fn();
    try {
      const target = f.mount();
      expect(transcriptRegistry.showTranscriptEntry('root', 'same-entry')).toBe(true);
      sessionRegistry.switchTo('other');
      await tick();
      await tick();
      expect(target.contains(document.activeElement) && document.activeElement?.textContent?.includes('Other answer')).toBeFalsy();
    } finally {
      Element.prototype.scrollIntoView = previousScroll;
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
            sessionId: 'saved-child',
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
