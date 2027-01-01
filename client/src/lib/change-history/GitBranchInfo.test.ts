// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { ChangeHistoryBranchPreview, PimoteEvent, PimoteResponse } from '@pimote/shared';
import { connection } from '#lib/stores/connection.svelte.js';
import GitBranchInfo from './GitBranchInfo.svelte';

let component: ReturnType<typeof mount> | undefined;

async function render(childConversationId?: string, desktop = false): Promise<HTMLButtonElement> {
  connection.status = 'connected';
  component = mount(GitBranchInfo, { target: document.body, props: { conversationId: 'conversation', childConversationId, label: 'main', desktop, workspace: 'pimote' } });
  await tick();
  return document.querySelector<HTMLButtonElement>('button[aria-label="Git branch info: main"]')!;
}

afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  connection.status = 'disconnected';
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function response(preview: ChangeHistoryBranchPreview | null): PimoteResponse {
  return { id: 'preview', success: true, data: { preview } };
}

function stats(modifiedFiles: number): PimoteResponse {
  return response({
    historyId: 'root',
    repositories: [
      { label: '.', counts: { addedFiles: 1, modifiedFiles, deletedFiles: 0, renamedFiles: 2, unknownContents: true } },
      { label: 'member', counts: null },
    ],
  });
}

const counts = { addedFiles: 0, modifiedFiles: 0, deletedFiles: 0, renamedFiles: 0, unknownContents: false };

it('shows a single checkout with net line changes, file stats and a scoped timeline link', async () => {
  const send = vi.spyOn(connection, 'send').mockResolvedValue(
    response({
      historyId: 'root',
      repoIds: ['checkout'],
      repositories: [
        {
          label: '.',
          branch: 'main',
          counts: { ...counts, modifiedFiles: 1 },
          details: { addedLines: 7, removedLines: 3, unknownLines: false, files: [{ path: 'src/input.ts', status: 'modified', added: 7, removed: 3 }] },
        },
      ],
    }),
  );
  const trigger = await render('child', true);
  trigger.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain('src/input.ts'));
  expect(send).toHaveBeenCalledWith({ type: 'get_change_history_preview', conversationId: 'conversation', childConversationId: 'child', details: true });
  for (const text of ['pimote', 'Since conversation start', '1 modified', '+7', '−3']) {
    expect(document.body.textContent).toContain(text);
  }
  expect(document.querySelector('a')?.href).toContain('checkout');
});

it('shows changed repos first with totals and expandable files, grouping unchanged branches', async () => {
  vi.spyOn(connection, 'send').mockResolvedValue(
    response({
      historyId: 'root',
      repositories: [
        { label: 'quiet', branch: 'main', counts },
        {
          label: 'client',
          branch: 'feature/ui',
          counts: { ...counts, modifiedFiles: 8 },
          details: { addedLines: 200, removedLines: 24, unknownLines: false, files: [{ path: 'src/preview.ts', status: 'modified', added: 4, removed: 2 }] },
        },
        { label: 'server', branch: 'release', counts: { ...counts, addedFiles: 2 }, details: { addedLines: 50, removedLines: 0, unknownLines: false, files: [] } },
      ],
    }),
  );
  const trigger = await render(undefined, true);
  trigger.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain('10 files · 2 of 3 repos'));
  expect(document.body.textContent).toContain('+250');
  const summaries = document.querySelectorAll('summary');
  expect(summaries[0].textContent).toContain('feature/ui');
  expect(summaries[1].textContent).toContain('release');
  expect(summaries[2].textContent).toContain('1 unchanged repository');
  summaries[0].click();
  expect(document.querySelector('details[open]')?.textContent).toContain('+ 7 more in timeline');
  summaries[2].click();
  expect(document.querySelector('details[open]:last-child')?.textContent).toContain('quiet · main');
});

function historyEvents() {
  const listeners = new Set<(event: PimoteEvent) => void>();
  vi.spyOn(connection, 'onEvent').mockImplementation((callback) => {
    listeners.add(callback);
    return () => listeners.delete(callback);
  });
  return (conversationId: string, historyId: string) => {
    for (const listener of listeners) {
      listener({ type: 'change_history_changed', conversationId, historyId });
    }
  };
}

it('requests only the compact preview on open and reuses it until the history changes', async () => {
  const changed = historyEvents();
  const send = vi.spyOn(connection, 'send').mockResolvedValue(stats(3));
  const trigger = await render();
  expect(send).not.toHaveBeenCalled();
  trigger.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain('Modified 3'));
  for (const text of ['Root checkout', 'Renamed 2', 'Some file contents are unknown.', 'member', 'Capture unavailable.']) {
    expect(document.body.textContent).toContain(text);
  }
  expect(document.querySelector('a[href="/change-history/conversation/root"]')).not.toBeNull();
  expect(send.mock.calls).toEqual([[{ type: 'get_change_history_preview', conversationId: 'conversation' }]]);

  trigger.click();
  await tick();
  changed('other-conversation', 'root');
  changed('conversation', 'unrelated');
  trigger.click();
  await tick();
  expect(document.body.textContent).toContain('Modified 3');
  expect(send).toHaveBeenCalledTimes(1);

  trigger.click();
  await tick();
  changed('conversation', 'root');
  expect(send).toHaveBeenCalledTimes(1);
  const refresh = Promise.withResolvers<PimoteResponse>();
  send.mockReturnValueOnce(refresh.promise);
  trigger.click();
  await tick();
  expect(send).toHaveBeenCalledTimes(2);
  expect(document.body.textContent).toContain('Modified 3');
  refresh.resolve(stats(4));
  await vi.waitFor(() => expect(document.body.textContent).toContain('Modified 4'));
});

it('refreshes a missing child preview when history becomes available, including a change during the request', async () => {
  const changed = historyEvents();
  const slow = Promise.withResolvers<PimoteResponse>();
  const send = vi.spyOn(connection, 'send').mockResolvedValueOnce(response(null)).mockReturnValueOnce(slow.promise).mockResolvedValue(stats(5));
  const trigger = await render('child');
  trigger.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain('No recorded history is available for this checkout.'));
  expect(send).toHaveBeenCalledWith({ type: 'get_change_history_preview', conversationId: 'conversation', childConversationId: 'child' });
  expect(document.querySelector('a')).toBeNull();
  trigger.click();
  await tick();
  trigger.click();
  await tick();
  expect(document.body.textContent).toContain('No recorded history is available for this checkout.');
  changed('conversation', 'root');
  changed('conversation', 'root');
  slow.resolve(response(null));
  await vi.waitFor(() => expect(document.body.textContent).toContain('Modified 5'));
});

it('retries an error on reopen and discards cached stats after a disconnect', async () => {
  const send = vi.spyOn(connection, 'send').mockResolvedValueOnce({ id: 'error', success: false, error: 'History read failed.' }).mockResolvedValueOnce(stats(1));
  const trigger = await render();
  trigger.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain('History read failed.'));
  trigger.click();
  await tick();
  trigger.click();
  await vi.waitFor(() => expect(document.body.textContent).toContain('Modified 1'));
  connection.status = 'disconnected';
  await tick();
  expect(document.body.textContent).toContain('Connect to view conversation changes.');
  expect(document.querySelector('a')).toBeNull();
  send.mockResolvedValue(stats(2));
  connection.status = 'connected';
  await vi.waitFor(() => expect(document.body.textContent).toContain('Modified 2'));
});
