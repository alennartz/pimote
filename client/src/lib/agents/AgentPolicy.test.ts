// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { fromStore, writable } from 'svelte/store';
import type { AgentSettingsModel, AgentSettingsValues } from '@pimote/shared';
import AgentPolicy from './AgentPolicy.svelte';
import { countAgentOverrides } from '@pimote/shared';
import { policyError } from './agent-policy.js';

const rate = { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 1.25 };
const chat: AgentSettingsModel = {
  provider: 'pi',
  id: 'family/chat',
  name: 'Chat One',
  kind: 'chat',
  thinkingLevels: ['low', 'high'],
  contextWindow: 200_000,
  cost: {
    ...rate,
    tiers: [
      { ...rate, inputTokensAbove: 120_000, input: 2 },
      { ...rate, inputTokensAbove: 40_000, output: 2 },
      { ...rate, inputTokensAbove: 80_000, cacheRead: 0.2 },
    ],
  },
};
const models: Array<AgentSettingsModel> = [
  chat,
  { ...chat, id: 'small', name: 'Small', contextWindow: 32_000 },
  { ...chat, id: 'decide', name: 'Decide', kind: 'classifier', thinkingLevels: [] },
];
let app: ReturnType<typeof mount>;

function render(settings: AgentSettingsValues, defaults?: AgentSettingsValues) {
  const draft = fromStore(writable(settings));
  const search = fromStore(writable(''));
  const overrides = fromStore(writable(false));
  app = mount(AgentPolicy, {
    target: document.body,
    props: {
      models,
      defaults,
      get settings() {
        return draft.current;
      },
      get search() {
        return search.current;
      },
      get overridesOnly() {
        return overrides.current;
      },
      onChange(next: AgentSettingsValues) {
        draft.current = next;
      },
    },
  });
  return { draft, search, overrides };
}

afterEach(async () => {
  await unmount(app);
});

function field(title: string) {
  const label = [...document.querySelectorAll('label')].find((element) => element.textContent === title);
  if (!label?.control) {
    throw new Error(`Missing field: ${title}`);
  }
  return label.control;
}

async function fill(title: string, value: string) {
  const input = field(title);
  if (!(input instanceof HTMLInputElement || input instanceof HTMLSelectElement)) {
    throw new Error(`Not an input: ${title}`);
  }
  input.value = value;
  input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  await tick();
}

async function mode(title: string, name: string) {
  const group = document.querySelector(`[role="group"][aria-label="${title}"]`)!;
  const button = [...group.querySelectorAll('button')].find((item) => item.textContent.trim() === name)!;
  button.click();
  await tick();
}

it('prices the inherited Pi chat model, clamps custom input and follows the window when the model changes', async () => {
  const { draft } = render({ name: 'Ada', context: { strict: true } }, { model: 'pi/family/chat:high' });
  expect(document.querySelector('output')?.textContent).toContain('80,000 tokens');
  expect(document.body.textContent).toContain('$0.20 cache read');
  expect(field('Chat model').textContent).not.toContain('Decide');
  expect(field('Classifier').textContent).toContain('pi/decide');
  await mode('Input token budget', 'Custom');
  expect(document.activeElement).toBe(field('Input token budget'));
  expect(draft.current.context).toEqual({ strict: true, limit: 80_000 });
  await fill('Input token budget', '300000');
  expect(draft.current.context?.limit).toBe(200_000);
  await fill('Chat model', 'pi/small:low');
  expect(document.body.textContent).toContain('Using 32,000 of 200,000 requested tokens');
  await mode('Input token budget', 'First price tier');
  expect(document.querySelector('output')?.textContent).toContain('32,000 tokens');
  expect(document.body.textContent).toContain('No price increase');
  document.querySelector<HTMLButtonElement>('[aria-label^="Reset Input token budget"]')!.click();
  await tick();
  expect(draft.current).toEqual({ name: 'Ada', model: 'pi/small:low', context: { strict: true } });
});

it('retains disabled overrides, finds them by search and resets individual fields to All Agents', async () => {
  const { draft, search, overrides } = render({ memory: { dreamIdleMinutes: 15 }, web: 'off' }, { memory: { enabled: false, dreamIdleMinutes: 3 } });
  expect(document.body.textContent).not.toContain('Wait before dreaming');
  expect(document.body.textContent).toContain('Maximum reminders');
  search.current = 'dream';
  await tick();
  expect(document.body.textContent).toContain('Wait before dreaming');
  search.current = '';
  overrides.current = true;
  await tick();
  expect(countAgentOverrides(draft.current)).toBe(2);
  expect(document.body.textContent).not.toContain('Long-term memory');
  document.querySelector<HTMLButtonElement>('[aria-label="Reset Wait before dreaming to All Agents: 3 min"]')!.click();
  await tick();
  expect(draft.current).toEqual({ web: 'off' });
  expect(document.body.textContent).not.toContain('Wait before dreaming');
});

it('edits global delegation, memory, reminders and tool access without losing a zero or an invalid draft', async () => {
  const { draft } = render({});
  await fill('Maximum width', '0');
  field('Allow subagents').click();
  await tick();
  expect(document.body.textContent).not.toContain('Maximum width');
  expect(policyError(draft.current)).toContain('Maximum width');
  field('Allow subagents').click();
  await tick();
  await fill('Maximum width', '3');
  await fill('Save after a pause', '0');
  await fill('Search time limit', '1.5');
  await mode('Maximum reminders', 'Custom');
  await fill('Maximum reminders', '6');
  await fill('Web tools', 'fetch');
  expect(policyError(draft.current)).toBe('');
  expect(draft.current).toEqual({ subagents: { enabled: true, maxConcurrent: 3 }, memory: { idleFlushMs: 0 }, recall: { timeoutMs: 1500, maxHints: 6 }, web: 'fetch' });
});
