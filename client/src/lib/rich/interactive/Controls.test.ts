// @vitest-environment jsdom
import { flushSync, mount, tick, unmount } from 'svelte';
import { fromStore, writable } from 'svelte/store';
import { afterEach, expect, it, vi } from 'vitest';
import Controls from './Controls.svelte';
import { createEvaluator } from './formulas.js';
import { input } from './inputs.js';
import { parseExpression } from './parser.js';
import type { Answer } from './types.js';

const mounted = new Set<ReturnType<typeof mount>>();

afterEach(async () => {
  for (const component of mounted) {
    await unmount(component);
  }
  mounted.clear();
  vi.unstubAllGlobals();
});

function render(source: string) {
  const call = parseExpression(source);
  if (call.kind !== 'call') {
    throw new Error('Expected a control');
  }
  const evaluate = (previous?: Answer) => input('answer', call, createEvaluator(new Map()), previous);
  const state = fromStore(writable(evaluate()));
  mounted.add(
    mount(Controls, {
      target: document.body,
      props: {
        get control() {
          return state.current.control;
        },
        onchange(value) {
          state.current = evaluate(value);
        },
      },
    }),
  );
  flushSync();
  return () => state.current.result;
}

async function fill(field: HTMLInputElement, value: string) {
  field.value = value;
  field.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
}

async function add(label: string) {
  await fill(document.querySelector<HTMLInputElement>('[aria-label="New item"]')!, label);
  document.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
  await tick();
}

it('keeps an added item selected and distinguishes unknown from an explicit zero estimate', async () => {
  const answer = render('pick([{id:"a",label:"Reconnect",hours:3}],"Scope",estimate:"hours",style:"cards",max:1)');
  document.querySelector<HTMLInputElement>('input[type="radio"]')!.click();
  await tick();
  expect(answer()).toEqual([{ id: 'a', label: 'Reconnect', hours: 3 }]);
  await add('Restore drafts');
  const field = document.querySelector<HTMLInputElement>('[aria-label="Estimated hours for Restore drafts"]')!;
  expect(answer()).toMatchObject([{ label: 'Restore drafts', hours: null }]);
  await fill(field, '0');
  expect(answer()).toMatchObject([{ hours: 0 }]);
  await fill(field, '1.5');
  expect(answer()).toMatchObject([{ hours: 1.5 }]);
  await fill(field, '');
  expect(answer()).toMatchObject([{ hours: null }]);
  document.querySelector<HTMLButtonElement>('[aria-label="Remove Restore drafts"]')!.click();
  await tick();
  expect(answer()).toEqual([]);
});

it('opens legacy chips as cards and switches layouts without losing selected or custom answers', async () => {
  const answer = render('pick(["Reliability", "Performance"], "Priorities", style: "chips")');
  document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
  await tick();
  await add('Polish');
  const selected = answer();
  for (const style of ['checklist', 'cards', 'checklist']) {
    const toggle = document.querySelector<HTMLButtonElement>(`button[aria-label="Switch Priorities to ${style}"]`);
    expect(toggle).not.toBeNull();
    toggle!.click();
    await tick();
    expect(document.querySelectorAll('input:checked')).toHaveLength(2);
    expect(answer()).toEqual(selected);
  }
});

it('assigns a new item to a bucket and lets it return to unassigned', async () => {
  const answer = render('group(["Reconnect"],["Now","Later"],"Plan")');
  await add('Restore drafts');
  const bucket = document.querySelector<HTMLSelectElement>('[aria-label="Group for Restore drafts"]')!;
  for (const group of ['Later', 'Now', '']) {
    bucket.value = group;
    bucket.dispatchEvent(new Event('change', { bubbles: true }));
    await tick();
    expect(answer()).toMatchObject([
      { label: 'Reconnect', group: null },
      { label: 'Restore drafts', group: group || null },
    ]);
  }
});

it('supports moving an addition with the keyboard, tapping to move it back and omitting a suggestion', async () => {
  const answer = render('order(["A","B"],"Priority")');
  await add('C');
  const grip = document.querySelector<HTMLElement>('[aria-label="Reorder C"]')!;
  grip.focus();
  grip.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
  await tick();
  expect(answer()).toMatchObject([{ label: 'C' }, { label: 'A' }, { label: 'B' }]);
  await vi.waitFor(() => expect(document.activeElement).toBe(grip));
  document.querySelector<HTMLButtonElement>('[aria-label="Move C down"]')!.click();
  await tick();
  document.querySelector<HTMLButtonElement>('[aria-label="Remove B"]')!.click();
  await tick();
  expect(answer()).toMatchObject([{ label: 'A' }, { label: 'C' }]);
});

it('reorders by touch without a position dropdown and respects cancellation', async () => {
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }));
  const answer = render('order(["A","B","C"])');
  const grip = document.querySelector<HTMLElement>('[aria-label="Reorder A"]')!;
  grip.setPointerCapture = vi.fn();
  document.querySelectorAll('li').forEach((row, i) => {
    row.getBoundingClientRect = () => new DOMRect(0, i * 50, 300, 50);
  });
  async function pointer(type: string, clientY: number) {
    grip.dispatchEvent(new PointerEvent(type, { pointerType: 'touch', clientY, isPrimary: true, pointerId: 1, bubbles: true }));
    await tick();
  }
  await pointer('pointerdown', 25);
  await pointer('pointermove', 115);
  expect(grip.getAttribute('aria-valuenow')).toBe('3');
  await pointer('pointercancel', 115);
  expect(answer()).toMatchObject([{ label: 'A' }, { label: 'B' }, { label: 'C' }]);
  await pointer('pointerdown', 25);
  await pointer('pointerup', 115);
  expect(answer()).toMatchObject([{ label: 'B' }, { label: 'C' }, { label: 'A' }]);
  expect(document.querySelector('select')).toBeNull();
  expect(grip.getAttribute('aria-valuenow')).toBe('3');
});

it('inserts one event at a time and can revert to the original trace', async () => {
  const answer = render('splice([{id:"base",label:"Retry",time:4}], [{id:"a",label:"Send",time:3},{id:"b",label:"Send",time:5}])');
  const [before, after] = document.querySelectorAll<HTMLButtonElement>('button');
  before.click();
  await tick();
  expect(answer()).toMatchObject([{ time: 3 }, { time: 4 }]);
  after.click();
  await tick();
  expect(answer()).toMatchObject([{ time: 4 }, { time: 5 }]);
  after.click();
  await tick();
  expect(answer()).toMatchObject([{ time: 4 }]);
});
