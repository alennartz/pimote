// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { PimoteResponse } from '@pimote/shared';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { recapDialog } from '#lib/stores/recap-dialog.svelte.js';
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
async function openRecap() {
  await vi.waitFor(() => expect(recapDialog.isEligible('a')).toBe(true));
  recapDialog.request('a');
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
}
async function click(label: string) {
  await vi.waitFor(() => expect(button(label)?.disabled).toBe(false));
  button(label)!.click();
  await tick();
}

beforeEach(() => {
  connection.ready = true;
  for (const id of ['a', 'b']) {
    conversationRegistry.addConversation(id, '/work', id);
  }
  conversationRegistry.adoptRouteView('a');
});
afterEach(async () => {
  if (mounted) {
    await unmount(mounted);
  }
  document.body.replaceChildren();
  conversationRegistry.conversations = {};
  conversationRegistry.viewedConversationId = null;
  connection.ready = false;
  vi.restoreAllMocks();
});

it('freezes the anchor before a contribution, keeps the recap private, and marks only the covered end', async () => {
  let participation = 'before-visit';
  const anchors: Array<unknown> = [];
  let visitAnchor: string | undefined;
  const marks: Array<string> = [];
  vi.spyOn(connection, 'send').mockImplementation(async (command) => {
    if (command.type === 'get_recap_anchor') {
      visitAnchor = participation;
      return ok({ anchorId: visitAnchor, eligible: true });
    }
    if (command.type === 'request_recap') {
      anchors.push(command.anchorId);
      return ok(recap('**Private decision**'));
    }
    if (command.type === 'mark_caught_up') {
      marks.push(command.throughId);
    }
    return ok();
  });
  await render();
  await vi.waitFor(() => expect(visitAnchor).toBe('before-visit'));
  expect(document.body.textContent?.trim()).toBe('');
  expect(anchors).toEqual([]);
  participation = 'new-contribution';
  document.dispatchEvent(new Event('scroll'));
  await openRecap();
  await vi.waitFor(() => expect(document.querySelector('strong')?.textContent).toBe('Private decision'));
  expect(document.body.textContent).toContain('Only visible to you');
  expect(anchors).toEqual(['before-visit']);
  expect(marks).toEqual([]);
  expect(conversationRegistry.viewed?.messages).toHaveLength(0);
  await click('Mark caught up');
  expect(marks).toEqual(['covered']);
  await vi.waitFor(() => expect(document.body.textContent).toContain('Marked caught up'));
  expect(recapDialog.isEligible('a')).toBe(false);
  const navigate = vi.spyOn(conversationRegistry, 'showTranscriptEntry').mockReturnValue(true);
  expect(document.querySelector('details')?.open).toBe(false);
  document.querySelector('summary')!.click();
  await click('Decision');
  expect(navigate).toHaveBeenCalledWith('a', 'source');
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
});

it.each([true, false])('resolves early intent only for an eligible visit (eligible: %s)', async (eligible) => {
  const anchor = Promise.withResolvers<PimoteResponse>();
  const requests: Array<unknown> = [];
  vi.spyOn(connection, 'send').mockImplementation(async (command) => {
    if (command.type === 'get_recap_anchor') {
      return anchor.promise;
    }
    if (command.type === 'request_recap') {
      requests.push(command.anchorId);
    }
    return ok(recap('Your recap'));
  });
  recapDialog.setEligible('a', true);
  recapDialog.request('a');
  await render();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(requests).toEqual([]);
  const origin = document.createElement('button');
  document.body.append(origin);
  origin.focus();
  anchor.resolve(ok({ anchorId: 'frozen', eligible }));
  await vi.waitFor(() => expect(recapDialog.isEligible('a')).toBe(eligible));
  if (eligible) {
    await vi.waitFor(() => expect(document.body.textContent).toContain('Your recap'));
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')?.contains(document.activeElement)).toBe(true));
    await click('Close');
    await vi.waitFor(() => expect(document.activeElement).toBe(origin));
  }
  expect(requests).toEqual(eligible ? ['frozen'] : []);
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
});

it('ignores a late eligible anchor after leaving the conversation', async () => {
  const anchor = Promise.withResolvers<PimoteResponse>();
  vi.spyOn(connection, 'send').mockImplementation(async (command) => {
    if (command.type === 'get_recap_anchor' && command.conversationId === 'a') {
      return anchor.promise;
    }
    return ok({ anchorId: null, eligible: true });
  });
  await render();
  conversationRegistry.adoptRouteView('b');
  await vi.waitFor(() => expect(recapDialog.isEligible('b')).toBe(true));
  anchor.resolve(ok({ anchorId: null, eligible: true }));
  await tick();
  expect(recapDialog.isEligible('b')).toBe(true);
  expect(recapDialog.isEligible('a')).toBe(false);
});

it('starts a new visit when switching back and never shows the previous visit’s late reply', async () => {
  const pending = Promise.withResolvers<PimoteResponse>();
  let marker = 'first';
  vi.spyOn(connection, 'send').mockImplementation(async (command) => {
    if (command.type === 'get_recap_anchor') {
      return ok({ anchorId: marker, eligible: true });
    }
    if (command.type === 'request_recap') {
      return command.anchorId === 'first' ? pending.promise : ok(recap(String(command.anchorId)));
    }
    return ok();
  });
  await render();
  await openRecap();
  conversationRegistry.adoptRouteView('b');
  await tick();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  marker = 'before-return';
  conversationRegistry.adoptRouteView('a');
  await tick();
  await openRecap();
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
      return ok({ anchorId: marker, eligible: true });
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
  await openRecap();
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
      return ok({ anchorId: null, eligible: true });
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
  await openRecap();
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain('Lost connection'));
  await click('Try again');
  await click('Mark caught up');
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain('Marker unavailable'));
  expect(document.body.textContent).toContain('Recovered');
  expect(button('Mark caught up')?.disabled).toBe(false);
});
