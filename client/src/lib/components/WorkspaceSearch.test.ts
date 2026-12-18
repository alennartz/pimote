// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import WorkspaceSearch from './WorkspaceSearch.svelte';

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
  const component = mount(WorkspaceSearch, { target: document.body, props: { results } });
  destroy = () => unmount(component);
  await tick();
  const input = document.querySelector('input')!;
  const type = async (text: string) => {
    input.value = text;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
  };
  function press(key: string) {
    input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  }
  return { input, type, press, open, result };
}

afterEach(async () => {
  await destroy();
  document.body.replaceChildren();
});

describe('Workspace search', () => {
  it('Enter opens the chosen result; Escape deselects before clearing the search', async () => {
    const { input, type, press, open } = await render();
    await type('draft');
    press('ArrowDown');
    press('Enter');
    expect(open).toHaveBeenCalledOnce();
    press('Escape');
    expect(input.value).toBe('draft');
    press('Enter');
    expect(open).toHaveBeenCalledOnce();
    press('Escape');
    await tick();
    expect(input.value).toBe('');
  });
  it('never sends a selected result to Manager if a live update removes it', async () => {
    const { type, press, result, open } = await render();
    await type('draft');
    press('ArrowDown');
    result.remove();
    press('Enter');
    expect(open).not.toHaveBeenCalled();
    await type('What needs my attention?');
    press('Enter');
    expect(open).not.toHaveBeenCalled();
  });
});
