// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { BacklogItem } from '@pimote/shared';
import { connection } from '#lib/stores/connection.svelte.js';
import { rotation } from '#lib/stores/rotation.svelte.js';
import { drainBodyScrollLockCleanup } from '../../test/bits-ui-cleanup.js';
import BacklogDialog from './BacklogDialog.svelte';

it('creates a backlog entry and pulls it before exposing queue actions', async () => {
  const items: Array<BacklogItem> = [];
  const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => {
    const response = { id: 'test', success: true };
    if (command.type === 'get_backlog') {
      return { ...response, data: { items: structuredClone(items) } };
    }
    if (command.type !== 'work_item_action') {
      return response;
    }
    const { action } = command;
    if (action.op === 'create') {
      items.push({ title: action.title, id: 'item', state: 'new', source: 'Backlog', queued: false, revision: '1', since: 1 });
      return { ...response, data: { id: 'item' } };
    }
    if (action.op === 'pull') {
      items[0].queued = true;
    }
    if (action.op === 'lock') {
      items[0].locked = action.locked;
    }
    if (action.op === 'remove') {
      items[0].queued = false;
    }
    return response;
  });
  const button = (label: string) => [...document.querySelectorAll('button')].find((button) => button.textContent.trim() === label);
  rotation.openWork();
  const dialog = mount(BacklogDialog, { target: document.body });
  try {
    const title = await vi.waitFor(() => {
      const input = document.querySelector<HTMLInputElement>('input[aria-label="Title"]');
      if (!input) {
        throw new Error('Missing title input');
      }
      return input;
    });
    title.value = 'Review checkout';
    title.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    button('Create')!.click();
    await vi.waitFor(() => expect(button('Pull into queue')).toBeDefined());
    expect(document.body.textContent).toContain('Review checkout');
    expect(button('Park')).toBeUndefined();
    button('Pull into queue')!.click();
    await vi.waitFor(() => expect(button('Park')).toBeDefined());
    expect(send).toHaveBeenCalledWith({ type: 'work_item_action', action: { op: 'pull', id: 'item' } });
    button('Lock')!.click();
    await vi.waitFor(() => expect(button('Unlock')).toBeDefined());
    button('Backlog')!.click();
    await vi.waitFor(() => expect(items[0].locked).toBe(false));
    await vi.waitFor(() => {
      const entry = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('Review checkout'));
      expect(entry).toBeDefined();
      entry!.click();
    });
    await vi.waitFor(() => expect(button('Remove from queue')).toBeDefined());
    button('Remove from queue')!.click();
    await vi.waitFor(() => expect(button('Pull into queue')).toBeDefined());
    expect(button('Park')).toBeUndefined();
  } finally {
    await unmount(dialog);
    rotation.workPanel = null;
    send.mockRestore();
    await drainBodyScrollLockCleanup();
  }
});
