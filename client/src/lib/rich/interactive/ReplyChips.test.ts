// @vitest-environment jsdom
import { flushSync, mount, tick, unmount } from 'svelte';
import { fromStore, writable } from 'svelte/store';
import { afterEach, expect, it, vi } from 'vitest';
import ReplyChips from './ReplyChips.svelte';
import type { ReplyChip } from './replies.js';

const mobile = { source: 'q1:1', ref: 'mobile', title: 'Mobile priority for launch', body: 'Reconnects' };
const desktop = { source: 'q1:2', ref: 'desktop', title: 'Desktop priority', body: 'Search' };
let component: ReturnType<typeof mount>;

afterEach(async () => {
  await unmount(component);
  document.body.replaceChildren();
});

function render(chips: Array<ReplyChip>, editable = true) {
  const state = fromStore(writable(chips));
  const onPlainText = vi.fn();
  const form = document.createElement('form');
  document.body.append(form);
  component = mount(ReplyChips, {
    target: form,
    props: {
      get chips() {
        return state.current;
      },
      onchange: editable ? (next) => (state.current = next) : undefined,
      onPlainText,
    },
  });
  flushSync();
  return { state, form, onPlainText };
}

it('keeps the inspected snapshot and its edits through keyboard moves, even with a repeated source', async () => {
  const later = { ...mobile, body: 'Widgets' };
  const { state, form, onPlainText } = render([mobile, later, desktop]);
  const submit = vi.fn((event: Event) => event.preventDefault());
  form.addEventListener('submit', submit);
  const buttons = form.querySelectorAll<HTMLButtonElement>(`[aria-label="${mobile.title}"]`);
  expect(buttons[1].textContent).toBe('Mobile priority');
  buttons[1].click();
  await tick();
  const editor = form.querySelector('textarea')!;
  expect(editor.value).toBe('Widgets');
  editor.value = 'Maps\nthen Widgets';
  editor.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
  const edited = { ...later, body: editor.value };
  expect(state.current).toEqual([mobile, edited, desktop]);
  const grips = form.querySelectorAll<HTMLElement>('[role="slider"]');
  grips[1].focus();
  grips[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
  await tick();
  expect(state.current).toEqual([mobile, desktop, edited]);
  await vi.waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe(`Reorder ${mobile.title}`));
  expect(form.querySelector('textarea')?.value).toBe(edited.body);
  form.querySelector<HTMLButtonElement>(`[aria-label="Remove ${mobile.title}"]`)!.click();
  await tick();
  expect(state.current).toEqual([desktop, edited]);
  Array.from(form.querySelectorAll('button'))
    .find((button) => button.textContent === 'Make text')!
    .click();
  expect(onPlainText).toHaveBeenCalledWith(1);
  expect(submit).not.toHaveBeenCalled();
});

it('keeps multiline editing and Escape local and returns focus to the chip', async () => {
  const { form } = render([mobile]);
  const trigger = form.querySelector('button')!;
  trigger.click();
  await tick();
  const editor = form.querySelector('textarea')!;
  editor.focus();
  const hotkey = vi.fn();
  window.addEventListener('keydown', hotkey);
  try {
    expect(editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))).toBe(true);
    editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await tick();
    expect(hotkey).not.toHaveBeenCalled();
    expect(form.querySelector('textarea')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  } finally {
    window.removeEventListener('keydown', hotkey);
  }
});

it('jumps only to the mounted question in the current conversation', async () => {
  const { form } = render([desktop]);
  form.classList.add('conversation-column');
  const question = document.createElement('button');
  question.dataset.replySource = desktop.source;
  question.scrollIntoView = vi.fn();
  document.body.prepend(question.cloneNode());
  form.append(question);
  form.querySelector<HTMLButtonElement>(`[aria-label="${desktop.title}"]`)!.click();
  await tick();
  Array.from(form.querySelectorAll('button'))
    .find((button) => button.textContent?.includes('Show question'))!
    .click();
  expect(document.activeElement).toBe(question);
  expect(question.scrollIntoView).toHaveBeenCalled();
});

it('allows touch reordering across lines and ignores cancelled drags', async () => {
  const { state, form } = render([mobile, desktop]);
  const grips = form.querySelectorAll<HTMLElement>('[role="slider"]');
  grips.forEach((grip, i) => {
    grip.parentElement!.getBoundingClientRect = () => new DOMRect(0, i * 40, 160, 34);
  });
  const grip = grips[0];
  grip.setPointerCapture = vi.fn();
  function pointer(type: string, clientY: number) {
    grip.dispatchEvent(new PointerEvent(type, { pointerType: 'touch', clientX: 15, clientY, isPrimary: true, pointerId: 1, bubbles: true }));
  }
  pointer('pointerdown', 15);
  pointer('pointermove', 55);
  pointer('pointercancel', 55);
  await tick();
  expect(state.current).toEqual([mobile, desktop]);
  pointer('pointerdown', 15);
  pointer('pointerup', 55);
  await tick();
  expect(state.current).toEqual([desktop, mobile]);
});

it('only discloses the answer as text in the transcript', async () => {
  const { form } = render([{ ...desktop, body: '<b>Search</b> & filters' }], false);
  expect(form.textContent).not.toContain('filters');
  form.querySelector('button')!.click();
  await tick();
  expect(form.textContent).toContain('<b>Search</b> & filters');
  expect(form.querySelectorAll('button')).toHaveLength(1);
  expect(form.querySelector('textarea, [role="slider"], b')).toBeNull();
});
