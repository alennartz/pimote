// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createSessionHistory } from './session-navigation-history.js';

const state = vi.hoisted(() => ({
  select: vi.fn(),
  openOverview: vi.fn(),
  mobile: false,
}));
vi.mock('./mobile-viewport.svelte.js', () => ({ isMobileViewport: () => state.mobile }));
vi.mock('./stores/rotation.svelte.js', () => ({ rotation: state }));
vi.mock('./stores/session-registry.svelte.js', () => ({ sessionRegistry: { isActiveSession: (id: string) => id !== 'closed' } }));

function setup() {
  const history = createSessionHistory();
  window.addEventListener('keydown', history.keydown);
  return {
    visit(id?: string) {
      history.record(id ? '/sessions/[sessionId]' : '/sessions', id);
    },
    dispose: () => window.removeEventListener('keydown', history.keydown),
  };
}

function press(key: string, target: HTMLElement = document.body) {
  return !target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

afterEach(() => {
  document.body.replaceChildren();
  state.mobile = false;
  vi.clearAllMocks();
});

it('traverses committed visits, skips closed sessions and drops the forward branch on a new visit', ({ onTestFinished }) => {
  const { visit, dispose } = setup();
  onTestFinished(dispose);
  visit('a');
  visit('closed');
  visit('b');
  visit('b');
  visit();
  press('ArrowLeft');
  expect(state.select).toHaveBeenLastCalledWith('b');
  visit('b');
  press('ArrowRight');
  expect(state.openOverview).toHaveBeenCalledOnce();
  visit();
  press('ArrowLeft');
  visit('b');
  press('ArrowLeft');
  expect(state.select).toHaveBeenLastCalledWith('a');
  visit('a');
  expect(press('ArrowLeft')).toBe(false);
  visit('c');
  expect(press('ArrowRight')).toBe(false);
});

it('allows arrows in the auto-focused empty composer but not while editing, in dialogs or on mobile', ({ onTestFinished }) => {
  const { visit, dispose } = setup();
  onTestFinished(dispose);
  visit('a');
  visit('b');
  const composer = document.createElement('textarea');
  composer.id = 'session-composer';
  document.body.append(composer);
  composer.value = 'draft';
  expect(press('ArrowLeft', composer)).toBe(false);
  composer.value = '';
  const dialog = document.createElement('dialog');
  dialog.open = true;
  document.body.append(dialog);
  expect(press('ArrowLeft', composer)).toBe(false);
  dialog.remove();
  state.mobile = true;
  expect(press('ArrowLeft', composer)).toBe(false);
  state.mobile = false;
  expect(press('ArrowLeft', composer)).toBe(true);
  expect(state.select).toHaveBeenCalledWith('a');
});
