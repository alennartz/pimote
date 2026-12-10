// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { AssistantRowUsage, PimoteAgentMessage } from '@pimote/shared';
import Message from './Message.svelte';

const mounted: Array<ReturnType<typeof mount>> = [];

afterEach(async () => {
  for (const component of mounted.splice(0)) {
    await unmount(component);
  }
  document.body.replaceChildren();
});

const rowUsage: AssistantRowUsage = {
  totalCostUsd: 0.13,
  breakdown: {
    tokens: { input: 100, output: 20, cacheRead: 50, cacheWrite: 0, total: 170 },
    cost: { input: 0.1, output: 0.02, cacheRead: 0.01, cacheWrite: 0 },
  },
};

describe('Message assistant cost layout', () => {
  it('places the cost breakdown after the message actions below the answer', async () => {
    const target = document.createElement('div');
    document.body.append(target);
    mounted.push(
      mount(Message, {
        target,
        props: {
          message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }] } as PimoteAgentMessage,
          assistantRowUsage: rowUsage,
        },
      }),
    );
    await tick();

    const answer = target.querySelector('.markdown-content')!;
    const actions = target.querySelector('button[aria-label="Assistant message actions"]')!;
    const cost = target.querySelector<HTMLButtonElement>('button[aria-label*="Show cost breakdown"]')!;
    expect(answer.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(actions.compareDocumentPosition(cost) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(cost.textContent).toContain('$0.13');
    cost.click();
    await tick();
    expect(document.querySelector('[aria-label="Assistant response cost breakdown"]')).not.toBeNull();
  });

  it('prefers the assistant response cost when both cost and turn tokens are available', async () => {
    const target = document.createElement('div');
    document.body.append(target);
    mounted.push(
      mount(Message, {
        target,
        props: {
          message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
          assistantRowUsage: rowUsage,
          turnTokenUsage: { input: 300, output: 60, total: 360 },
        },
      }),
    );
    await tick();

    expect(target.querySelector('button[aria-label^="Assistant response: $0.13"]')?.textContent?.trim()).toBe('$0.13');
    expect(target.querySelector('button[aria-label*="token breakdown"]')).toBeNull();
  });
});
