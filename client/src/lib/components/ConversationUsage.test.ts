// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { Component } from 'svelte';
import type { ConversationMeta, ConversationMetaUpdatedEvent } from '@pimote/shared';
import MobileUsageChip from './MobileUsageChip.svelte';
import ComposerUsage from './ComposerUsage.svelte';
import StatusBar from './StatusBar.svelte';
import { rotation } from '#lib/stores/rotation.svelte.js';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';

let component: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  conversationRegistry.addConversation('root', '/workspace', 'workspace');
  conversationRegistry.switchTo('root');
});

afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  document.body.replaceChildren();
  conversationRegistry.clearSubagentRoot('root');
  conversationRegistry.conversations = {};
  conversationRegistry.viewedConversationId = null;
});

async function renderUsage(surface: Component = MobileUsageChip): Promise<HTMLElement> {
  const target = document.createElement('div');
  document.body.append(target);
  component = mount(surface, { target });
  await tick();
  return target;
}

function openChild(): void {
  conversationRegistry.handleEvent({
    type: 'subagent_view_snapshot',
    conversationId: 'root',
    childConversationId: 'child-conversation',
    path: ['worker'],
    incarnation: 'inc-1',
    viewCursor: 1,
    state: {
      conversationId: 'child-conversation',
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
  conversationRegistry.selectSubagentView('root', ['worker']);
}

function addChildUsage(): void {
  conversationRegistry.handleEvent({
    type: 'subagent_snapshot',
    conversationId: 'root',
    sequence: 1,
    ready: true,
    nodes: [
      {
        path: ['worker'],
        conversationId: 'child-conversation',
        incarnation: 'inc-1',
        state: 'running',
        contextFill: 27,
        usage: {
          input: 120,
          output: 30,
          cacheRead: 50,
          cacheWrite: 0,
          cost: 0.25,
          costBreakdown: { input: 0.12, output: 0.08, cacheRead: 0.05, cacheWrite: 0 },
          turns: 1,
        },
        channels: [],
        waitingFor: [],
        hasSubgroup: false,
        held: false,
      },
    ],
  });
}

function metaUpdate(conversationId: string, cursor: number, meta: ConversationMeta): ConversationMetaUpdatedEvent {
  return { type: 'conversation_meta_updated', conversationId, cursor, timestamp: '2026-08-20T12:00:00Z', meta };
}

function updateChildMeta(viewCursor: number, meta: ConversationMeta): void {
  conversationRegistry.handleEvent({
    type: 'subagent_view_event',
    conversationId: 'root',
    childConversationId: 'child-conversation',
    path: ['worker'],
    incarnation: 'inc-1',
    viewCursor,
    event: metaUpdate('child-conversation', viewCursor, meta),
  });
}

async function openChip(target: HTMLElement): Promise<void> {
  const button = target.querySelector<HTMLButtonElement>('button');
  if (!button) {
    throw new Error('Usage button not found');
  }
  button.click();
  await tick();
  await tick();
}

it.each([MobileUsageChip, ComposerUsage])('shows advertised context usage without a cost affordance', async (surface) => {
  const conversation = conversationRegistry.viewed!;
  conversation.harnessId = 'context-test-harness';
  conversation.features = ['contextUsage'];
  conversationRegistry.updateMeta('root', { gitBranch: null, contextUsage: { percent: 42, contextWindow: 200_000 }, lifetimeCostUsd: 0 });

  const target = await renderUsage(surface);
  if (surface === MobileUsageChip) {
    expect(target.querySelector('[title="Context window usage"]')?.textContent).toContain('42');
  } else {
    expect(target.querySelector('button[aria-label="42% of context used"]')).not.toBeNull();
  }
  expect(target.textContent).not.toContain('0.00¢');
  expect(target.querySelector('button[aria-label*="breakdown"]')).toBeNull();
});

it.each([MobileUsageChip, StatusBar])('uses the existing usage disclosure for reported tokens without prices', async (surface) => {
  conversationRegistry.addConversation('root', '/workspace', 'workspace', { harnessId: 'token-test-harness', features: ['contextUsage'] });
  const tokenUsage = { input: 60, output: 15, cacheRead: 20, reasoning: 5, total: 75 };
  const contextUsage = { percent: 42, contextWindow: 200_000 };
  conversationRegistry.handleEvent(metaUpdate('root', 1, { gitBranch: null, contextUsage, tokenUsage }));
  const target = await renderUsage(surface);
  expect(target.querySelector('button[aria-label*="breakdown"]')).toBeNull();

  conversationRegistry.handleEvent({
    type: 'conversation_settings_changed',
    conversationId: 'root',
    features: ['contextUsage', 'usage'],
    model: null,
    thinkingLevel: 'off',
    availableThinkingLevels: [],
    autoCompactionEnabled: false,
  });
  await tick();

  const trigger = target.querySelector<HTMLButtonElement>('button[aria-label*="75 tokens"][aria-label*="breakdown"]');
  expect(trigger?.textContent).toContain('75 tok');
  if (surface === MobileUsageChip) {
    expect(target.textContent).toContain('42');
  }
  trigger?.click();
  await tick();
  await tick();

  const dialog = document.querySelector('[role="dialog"]');
  const tokenCount = (category: string) => [...(dialog?.querySelectorAll('dt') ?? [])].find((label) => label.textContent === category)?.nextElementSibling?.textContent;
  expect(dialog?.textContent).toContain('Conversation token usage');
  expect(dialog?.textContent).not.toMatch(/Cost|[$¢]/);
  expect(tokenCount('Input')).toBe('60 tok');
  expect(tokenCount('Output')).toBe('15 tok');
  expect(tokenCount('Cache read')).toBe('20 tok');
  expect(tokenCount('Cache write')).toBe('—');
  expect(tokenCount('Reasoning')).toBe('5 tok');
  expect(tokenCount('Total')).toBe('75 tok');
  expect(trigger?.getAttribute('aria-expanded')).toBe('true');
  dialog?.querySelector<HTMLButtonElement>('button[aria-label="Close token breakdown"]')?.click();
  await tick();
  expect(trigger?.getAttribute('aria-expanded')).toBe('false');

  conversationRegistry.handleEvent(metaUpdate('root', 2, { gitBranch: null, contextUsage }));
  await tick();
  expect(target.querySelector('button[aria-label*="breakdown"]')).toBeNull();
});

describe('mobile usage chip', () => {
  it('shows conversation context and cost in one button that opens the breakdown', async () => {
    const usageBreakdown = {
      tokens: { input: 100, output: 20, cacheRead: 50, cacheWrite: 0, total: 170 },
      cost: { input: 1, output: 0.2, cacheRead: 0.03, cacheWrite: 0 },
    };
    conversationRegistry.handleEvent(metaUpdate('root', 1, { gitBranch: null, contextUsage: { percent: 42.3, contextWindow: 200_000 }, lifetimeCostUsd: 1.23, usageBreakdown }));
    const target = await renderUsage();
    const button = target.querySelector<HTMLButtonElement>('button')!;
    expect(button.textContent).toContain('42%');
    expect(button.textContent).toContain('$1.23');
    expect(button.getAttribute('aria-label')).toContain('context 42%');
    expect(button.getAttribute('aria-label')).toContain('cost $1.23');

    await openChip(target);
    let dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.textContent).toContain('Conversation cost');
    expect(dialog?.textContent).toContain('100 tok');
    expect(dialog?.textContent).toContain('$1.23');
    expect(button.getAttribute('aria-expanded')).toBe('true');

    dialog?.querySelector<HTMLButtonElement>('button[aria-label="Close cost breakdown"]')?.click();
    await tick();
    await openChip(target);
    dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.textContent).toContain('Conversation cost');

    conversationRegistry.handleEvent(metaUpdate('root', 2, { gitBranch: null, contextUsage: { percent: 73, contextWindow: 200_000 }, lifetimeCostUsd: 2.5, usageBreakdown }));
    await tick();
    expect(button.textContent).toContain('73%');
    expect(button.textContent).toContain('$2.50');
    expect(dialog?.textContent).toContain('$2.50');
  });

  it('uses topology for an attached child until live conversation metadata arrives', async () => {
    conversationRegistry.updateMeta('root', { gitBranch: null, contextUsage: { percent: 99, contextWindow: 200_000 }, lifetimeCostUsd: 12 });
    const target = await renderUsage();
    await openChip(target);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();

    addChildUsage();
    openChild();
    await tick();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    const button = target.querySelector<HTMLButtonElement>('button')!;
    expect(button.textContent).toContain('27%');
    expect(button.textContent).toContain('$0.25');
    expect(button.textContent).not.toContain('99%');
    expect(button.textContent).not.toContain('$12.00');

    await openChip(target);
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.textContent).toContain('Child cost');
    expect(dialog?.textContent).toContain('120 tok');
    expect(dialog?.textContent).toContain('$0.25');

    updateChildMeta(2, {
      gitBranch: null,
      contextUsage: { percent: 81, contextWindow: 200_000 },
      lifetimeCostUsd: 1.75,
      usageBreakdown: {
        tokens: { input: 700, output: 30, cacheRead: 50, cacheWrite: 0, total: 780 },
        cost: { input: 1.62, output: 0.08, cacheRead: 0.05, cacheWrite: 0 },
      },
    });
    await tick();
    expect(button.textContent).toContain('81%');
    expect(button.textContent).toContain('$1.75');
    expect(dialog?.textContent).toContain('700 tok');
    expect(dialog?.textContent).not.toContain('120 tok');
    expect(dialog?.textContent).toContain('$1.75');

    updateChildMeta(3, { gitBranch: null, contextUsage: null, lifetimeCostUsd: 0 });
    await tick();
    expect(button.textContent).toContain('0.00¢');
    expect(dialog?.textContent).toContain('Detailed usage breakdown unavailable.');
  });

  it('uses child conversation data when node usage is unavailable, without borrowing root context', async () => {
    conversationRegistry.updateMeta('root', { gitBranch: null, contextUsage: { percent: 88, contextWindow: 200_000 }, lifetimeCostUsd: 9 });
    openChild();
    conversationRegistry.updateMeta('child-conversation', { gitBranch: null, contextUsage: null, lifetimeCostUsd: 0.03 });
    const target = await renderUsage();
    const button = target.querySelector<HTMLButtonElement>('button')!;
    expect(button.textContent).toContain('3.00¢');
    expect(button.textContent).not.toContain('88%');
    expect(button.textContent).not.toContain('$9.00');

    button.click();
    await tick();
    await tick();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Detailed usage breakdown unavailable.');
  });

  it('shows zero cost and opens the available usage details', async () => {
    conversationRegistry.updateMeta('root', { gitBranch: null, contextUsage: { percent: 0, contextWindow: 200_000 }, lifetimeCostUsd: 0 });
    const target = await renderUsage();
    const button = target.querySelector<HTMLButtonElement>('button')!;
    expect(button.textContent).toContain('0%');
    expect(button.textContent).toContain('0.00¢');

    await openChip(target);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Detailed usage breakdown unavailable.');
  });
});

describe('desktop status bar usage', () => {
  it('updates the total cost color when Live cost preferences change', async () => {
    const original = rotation.snapshot;
    try {
      conversationRegistry.viewed!.lifetimeCostUsd = 12.84;
      const target = await renderUsage(StatusBar);
      expect(target.querySelector('[title="Total conversation cost"]')?.getAttribute('data-band')).toBe('high');
      rotation.snapshot = { ...original, costBands: [10, 20, 50, 100] };
      await tick();
      expect(target.querySelector('[title="Total conversation cost"]')?.getAttribute('data-band')).toBe('typical');
    } finally {
      rotation.snapshot = original;
    }
  });

  it('shows live root and child totals and preserves a reported zero', async () => {
    const target = await renderUsage(StatusBar);
    conversationRegistry.handleEvent(metaUpdate('root', 1, { gitBranch: null, contextUsage: null, lifetimeCostUsd: 2 }));
    await tick();
    expect(target.querySelector('button[aria-label^="Conversation: $2.00"]')).not.toBeNull();

    addChildUsage();
    openChild();
    await tick();
    expect(target.querySelector('[title="Child cost"]')?.textContent).toBe('$0.25');

    updateChildMeta(2, { gitBranch: null, contextUsage: null, lifetimeCostUsd: 1.75 });
    await tick();
    expect(target.querySelector('[title="Child cost"]')?.textContent).toBe('$1.75');
    expect(target.textContent).not.toContain('$2.00');

    updateChildMeta(3, { gitBranch: null, contextUsage: null, lifetimeCostUsd: 0 });
    await tick();
    expect(target.querySelector('[title="Child cost"]')?.textContent).toBe('0.00¢');
  });
});
