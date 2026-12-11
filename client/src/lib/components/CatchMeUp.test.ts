// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { PimoteResponse } from '@pimote/shared';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
import { connection } from '#lib/stores/connection.svelte.js';
import CatchMeUp from './CatchMeUp.svelte';

let mounted: ReturnType<typeof mount> | undefined;
const ok = (data?: unknown): PimoteResponse => ({ id: 'test', success: true, data });
const recap = (text: string, throughId = 'covered') => ({ text, throughId, sources: [{ entryId: 'source', label: 'Decision' }] });
function button(label: string) {
  return [...document.querySelectorAll('button')].find((element) => element.textContent?.trim() === label);
}
async function render() {
  mounted = mount(CatchMeUp, { target: document.body });
  await tick();
}
async function click(label: string) {
  await vi.waitFor(() => expect(button(label)?.disabled).toBe(false));
  button(label)!.click();
  await tick();
}

beforeEach(() => {
  connection.ready = true;
  for (const id of ['a', 'b']) {
    sessionRegistry.addSession(id, '/work', id);
  }
  sessionRegistry.adoptRouteView('a');
});
afterEach(async () => {
  if (mounted) {
    await unmount(mounted);
  }
  document.body.replaceChildren();
  sessionRegistry.sessions = {};
  sessionRegistry.viewedSessionId = null;
  connection.ready = false;
  vi.restoreAllMocks();
});

it('freezes the anchor before a contribution, keeps the recap private, and marks only the covered end', async () => {
  let participation = 'before-visit';
  let seenAnchor: unknown;
  const marks: Array<string> = [];
  vi.spyOn(connection, 'send').mockImplementation(async (command) => {
    if (command.type === 'get_recap_anchor') {
      return ok({ anchorId: participation });
    }
    if (command.type === 'request_recap') {
      seenAnchor = command.anchorId;
      return ok(recap('Private decision'));
    }
    if (command.type === 'mark_caught_up') {
      marks.push(command.throughId);
    }
    return ok();
  });
  await render();
  await vi.waitFor(() => expect(button('Catch me up')?.disabled).toBe(false));
  participation = 'new-contribution';
  document.dispatchEvent(new Event('scroll'));
  await click('Catch me up');
  await vi.waitFor(() => expect(document.body.textContent).toContain('Private decision'));
  expect(seenAnchor).toBe('before-visit');
  expect(marks).toEqual([]);
  expect(sessionRegistry.viewed?.messages).toHaveLength(0);
  await click('Mark caught up');
  expect(marks).toEqual(['covered']);
  await vi.waitFor(() => expect(document.body.textContent).toContain('Marked caught up'));
  const navigate = vi.spyOn(sessionRegistry, 'showTranscriptEntry').mockReturnValue(true);
  await click('Decision');
  expect(navigate).toHaveBeenCalledWith('a', 'source');
  expect(button('Catch me up')?.getAttribute('aria-expanded')).toBe('false');
});

it('starts a new visit when switching back and never shows the previous visit’s late reply', async () => {
  const pending = Promise.withResolvers<PimoteResponse>();
  let marker = 'first';
  vi.spyOn(connection, 'send').mockImplementation(async (command) => {
    if (command.type === 'get_recap_anchor') {
      return ok({ anchorId: marker });
    }
    if (command.type === 'request_recap') {
      return command.anchorId === 'first' ? pending.promise : ok(recap(String(command.anchorId)));
    }
    return ok();
  });
  await render();
  await click('Catch me up');
  sessionRegistry.adoptRouteView('b');
  await tick();
  expect(button('Catch me up')?.getAttribute('aria-expanded')).toBe('false');
  marker = 'before-return';
  sessionRegistry.adoptRouteView('a');
  await tick();
  await vi.waitFor(() => expect(button('Catch me up')?.disabled).toBe(false));
  marker = 'contribution-after-return';
  await click('Catch me up');
  pending.resolve(ok(recap('obsolete reply')));
  await tick();
  await vi.waitFor(() => expect(document.body.textContent).toContain('before-return'));
  expect(document.body.textContent).not.toContain('obsolete reply');
});

it('freezes a new anchor on foreground return without moving the end of an open recap', async () => {
  let marker = 'first-visit';
  let marked: string | undefined;
  vi.spyOn(connection, 'send').mockImplementation(async (command) => {
    if (command.type === 'get_recap_anchor') {
      return ok({ anchorId: marker });
    }
    if (command.type === 'request_recap') {
      return ok(recap(`After ${command.anchorId}`, `end-${command.anchorId}`));
    }
    if (command.type === 'mark_caught_up') {
      marked = command.throughId;
    }
    return ok();
  });
  await render();
  await click('Catch me up');
  await vi.waitFor(() => expect(document.body.textContent).toContain('After first-visit'));
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  document.dispatchEvent(new Event('visibilitychange'));
  marker = 'on-return';
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event('visibilitychange'));
  await tick();
  await click('Mark caught up');
  expect(marked).toBe('end-first-visit');
  marker = 'later-participation';
  await click('Refresh recap');
  await vi.waitFor(() => expect(document.body.textContent).toContain('After on-return'));
});

it('keeps a failed request private and lets the reader retry without losing the visit anchor', async () => {
  let failed = false;
  vi.spyOn(connection, 'send').mockImplementation(async (command) => {
    if (command.type === 'get_recap_anchor') {
      return ok({ anchorId: null });
    }
    if (command.type === 'request_recap') {
      if (failed) {
        return ok(recap('Recovered'));
      }
      failed = true;
      throw new Error('Lost connection');
    }
    return { id: 'test', success: false, error: 'Marker unavailable' };
  });
  await render();
  await click('Catch me up');
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain('Lost connection'));
  await click('Try again');
  await click('Mark caught up');
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain('Marker unavailable'));
  expect(document.body.textContent).toContain('Recovered');
  expect(button('Mark caught up')?.disabled).toBe(false);
});
