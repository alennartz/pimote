// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { onRotationLauncherRequest } from '#lib/launcher/rotation-launcher.js';
import HomeToolbar from './HomeToolbar.svelte';

let destroy: () => Promise<void>;

async function render() {
  const results = document.createElement('div');
  const result = document.createElement('button');
  result.setAttribute('data-home-result', '');
  result.textContent = 'Offline drafts';
  result.scrollIntoView = vi.fn();
  const open = vi.fn();
  result.onclick = open;
  results.append(result);
  document.body.append(results);
  const launcher = vi.fn();
  const off = onRotationLauncherRequest(launcher);
  const ask = vi.fn();
  const component = mount(HomeToolbar, { target: document.body, props: { results, managerReady: true, onSubmitManager: ask } });
  destroy = async () => {
    off();
    await unmount(component);
  };
  await tick();
  const input = document.querySelector('textarea')!;
  const type = async (text: string) => {
    input.value = text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
  };
  function press(key: string) {
    input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  }
  return { input, type, press, launcher, open, ask, result };
}

afterEach(async () => {
  await destroy();
  document.body.replaceChildren();
});

describe('Home search', () => {
  it('focuses with / and filters in place; only the separate command button opens the launcher', async () => {
    const { input, type, launcher } = await render();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(input);
    input.click();
    await type('offline');
    expect(launcher).not.toHaveBeenCalled();
    document.querySelector<HTMLButtonElement>('button[aria-label="Command palette"]')!.click();
    expect(launcher).toHaveBeenCalledWith({ view: 'global' });
    expect(input.value).toBe('offline');
  });
  it('Enter opens the chosen result; Escape deselects before clearing the search', async () => {
    const { input, type, press, open, ask } = await render();
    await type('draft');
    press('ArrowDown');
    press('Enter');
    expect(open).toHaveBeenCalledOnce();
    expect(ask).not.toHaveBeenCalled();
    press('Escape');
    expect(input.value).toBe('draft');
    press('Enter');
    expect(ask).toHaveBeenCalledWith('draft');
    press('Escape');
    await tick();
    expect(input.value).toBe('');
  });
  it('never sends a selected result to Manager if a live update removes it', async () => {
    const { type, press, result, ask, open } = await render();
    await type('draft');
    press('ArrowDown');
    result.remove();
    press('Enter');
    expect(ask).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    await type('What needs my attention?');
    press('Enter');
    expect(ask).toHaveBeenCalledWith('What needs my attention?');
  });
});
