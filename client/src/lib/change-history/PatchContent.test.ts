// @vitest-environment jsdom
import type { ChangeHistoryFile, ChangeHistoryPatch } from '@pimote/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import PatchContent from './PatchContent.svelte';
import type { ReviewFeedback } from './feedback.js';
import { PatchDraft } from './patch-draft.svelte.js';

let component: ReturnType<typeof mount> | undefined;

const textPatch: ChangeHistoryPatch = {
  kind: 'text',
  patch: 'diff --git a/file b/file\nindex abc..def 100644\n--- a/file\n+++ b/file\n@@ -7,2 +9,3 @@\n shared\n-old\n+new\n+extra\n@@ -30 +40 @@\n-last\n+final\n',
};

async function render(
  patch: ChangeHistoryPatch,
  props: { mode?: 'split' | 'unified'; beforeLabel?: string; afterLabel?: string; file?: ChangeHistoryFile; feedback?: ReviewFeedback } = {},
) {
  const target = document.createElement('div');
  document.body.append(target);
  component = mount(PatchContent, { target, props: { patch, ...props } });
  await tick();
  return target;
}

afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  document.body.replaceChildren();
});

describe('PatchContent', () => {
  it('defaults to unified hunks with both line numbers and no file headers', async () => {
    const target = await render(textPatch);
    expect(target.querySelector('table')?.getAttribute('aria-label')).toBe('Unified diff');
    expect([...target.querySelectorAll('code')].map((code) => code.textContent)).toEqual(['shared', 'old', 'new', 'extra', 'last', 'final']);
    expect(target.querySelector('[aria-label="Before line 7"]')?.textContent).toBe('7');
    expect(target.querySelector('[aria-label="After line 9"]')?.textContent).toBe('9');
    expect(target.querySelector('[aria-label="Before line 30"]')?.textContent).toBe('30');
    expect(target.querySelector('[aria-label="After line 40"]')?.textContent).toBe('40');
    expect(target.textContent).not.toContain('diff --git');
    expect(target.textContent).not.toContain('index abc');
    expect(target.textContent).not.toContain('--- a/file');
    expect(target.textContent).not.toContain('+++ b/file');
    expect(target.textContent).not.toContain('Changed hunks only');
    expect(target.querySelector('button')).toBeNull();
    expect(target.querySelector('[aria-label="Unshown lines between hunks"]')).not.toBeNull();
  });

  it.each(['unified', 'split'] as const)('keeps wide %s diffs in a keyboard-accessible horizontal scroll region', async (mode) => {
    const line = 'longIdentifier'.repeat(100);
    const target = await render({ kind: 'text', patch: `@@ -1 +1 @@\n-old\n+${line}\n` }, { mode });
    const region = target.querySelector<HTMLElement>('[role="region"][aria-label="Patch hunks"]')!;
    expect(region.textContent).toContain(line);
    expect(region.tabIndex).toBe(0);
    expect(getComputedStyle(region).overflowX).toMatch(/^(auto|scroll)$/);
  });

  it('keeps unified patches compact without repeating range and file details', async () => {
    const target = await render(textPatch, {
      beforeLabel: 'Snapshot 12',
      afterLabel: 'Snapshot 18',
      file: { key: 'f', path: 'f', status: 'modified', content: 'text', added: 2, removed: 1, beforeSize: 1024, afterSize: 2048 },
    });
    expect(target.textContent).not.toMatch(/Snapshot|1 KB|2 KB/);
  });

  it.each([
    ['old mode 100644\nnew mode 100755\n', ['old mode 100644', 'new mode 100755']],
    ['new file mode 100755\n', ['new file mode 100755']],
    ['deleted file mode 120000\n', ['deleted file mode 120000']],
  ])('shows mode-only changes from %s', async (metadata, expected) => {
    const target = await render({ kind: 'text', patch: `diff --git a/file b/file\n${metadata}index abc..def 100644\n--- a/file\n+++ b/file\n` });
    for (const mode of expected) {
      expect(target.textContent).toContain(mode);
    }
    expect(target.textContent).toContain('File modes:');
    expect(target.textContent).not.toContain('diff --git');
    expect(target.textContent).not.toContain('index abc');
    expect(target.textContent).not.toContain('--- a/file');
    expect(target.textContent).not.toContain('+++ b/file');
    expect(target.querySelector('table')).toBeNull();
  });

  it('shows mode changes alongside numbered text changes', async () => {
    const target = await render({ kind: 'text', patch: `old mode 100644\nnew mode 100755\n${textPatch.patch}` });
    expect(target.textContent).toContain('old mode 100644');
    expect(target.textContent).toContain('new mode 100755');
    expect(target.querySelector('[aria-label="Before line 7"]')?.textContent).toBe('7');
    expect(target.querySelector('[aria-label="After line 9"]')?.textContent).toBe('9');
    expect(target.querySelector('table')?.textContent).toContain('shared');
  });

  it('shows supplied snapshot headings and aligned old/new rows in split mode', async () => {
    const target = await render(textPatch, { mode: 'split', beforeLabel: 'Snapshot 12', afterLabel: 'Snapshot 18' });
    const table = target.querySelector('table');
    expect(table?.getAttribute('aria-label')).toBe('Side-by-side diff');
    expect(table?.querySelector('thead')?.textContent).toContain('Snapshot 12');
    expect(table?.querySelector('thead')?.textContent).toContain('Snapshot 18');
    const rows = [...target.querySelectorAll('tbody tr')];
    const replaced = rows.find((row) => [...row.querySelectorAll('code')].some((code) => code.textContent === 'old'));
    expect([...replaced!.querySelectorAll('code')].map((code) => code.textContent)).toEqual(['old', 'new']);
    expect(replaced?.querySelector('[aria-label="Before line 8"]')).not.toBeNull();
    expect(replaced?.querySelector('[aria-label="After line 10"]')).not.toBeNull();
    const extra = rows.find((row) => row.querySelector('code')?.textContent === 'extra');
    expect(extra?.querySelector('[aria-label^="Before line"]')).toBeNull();
    expect(extra?.querySelector('[aria-label="After line 11"]')).not.toBeNull();
  });

  it('escapes highlighted source and snapshot labels and shows no-newline notices', async () => {
    const source = 'const snippet = "<img src=x onerror=alert(1)>";';
    const target = await render(
      { kind: 'text', patch: `@@ -0,0 +1 @@\n+${source}\n\\ No newline at end of file\n` },
      { mode: 'split', afterLabel: '<script>alert(1)</script>', file: { key: 'f', path: 'f.ts', status: 'added', content: 'text', added: 1, removed: 0 } },
    );
    await vi.waitFor(() => expect(target.querySelector('code span')).not.toBeNull());
    expect(target.querySelector('code')?.textContent).toBe(source);
    expect(target.querySelector('thead')?.textContent).toContain('<script>alert(1)</script>');
    expect(target.querySelector('img, script')).toBeNull();
    expect(target.textContent).toContain('No newline at end of file');
  });

  it.each([
    ['binary', 'Binary file. Text patch unavailable.'],
    ['omitted', 'File contents were omitted from this recording.'],
    ['unavailable', 'Patch unavailable for this capture.'],
  ] as const)('keeps the %s notice and endpoint sizes without showing a text diff', async (kind, notice) => {
    const target = await render(
      { kind },
      { file: { key: 'file', path: 'file', status: 'modified', content: kind === 'unavailable' ? 'text' : kind, added: null, removed: null, beforeSize: 1024, afterSize: 2048 } },
    );
    expect(target.textContent).toContain(notice);
    expect(target.textContent).toContain('Before: 1 KB');
    expect(target.textContent).toContain('After: 2 KB');
    expect(target.querySelector('table')).toBeNull();
  });

  it('keeps the preview warning and available hunk lines', async () => {
    const target = await render({ kind: 'preview', patch: '@@ -1,2 +1,3 @@\n first\n+partial' });
    expect(target.textContent).toContain('Preview only. The patch exceeds the display limit.');
    expect(target.querySelector('[aria-label="After line 2"]')).not.toBeNull();
    expect([...target.querySelectorAll('code')].map((code) => code.textContent)).toEqual(['first', 'partial']);
  });

  it('explains patches with no text hunks instead of showing metadata as code', async () => {
    const target = await render({ kind: 'text', patch: 'diff --git a/old b/new\nrename from old\nrename to new\n' });
    expect(target.textContent).toContain('No text hunks in this patch.');
    expect(target.querySelector('code')).toBeNull();
  });

  it('virtualizes large patches without limiting a hunk quote to the rendered window', async () => {
    const lines = Array.from({ length: 600 }, (_, i) => `+line ${i + 1}`);
    const largePatch: ChangeHistoryPatch = {
      kind: 'text',
      patch: `@@ -0,0 +1,${lines.length} @@\n${lines.join('\n')}\n`,
    };
    const feedback = makeFeedback();
    const target = await render(largePatch, { feedback });
    const renderedRows = target.querySelectorAll('tbody tr:not(.virtual-spacer)');
    expect(renderedRows.length).toBeGreaterThan(0);
    expect(renderedRows.length).toBeLessThan(200);
    expect(target.querySelector('code')?.textContent).toBe('line 1');
    await click('Quote hunk');
    await typeNote('Check all these lines.');
    await click('Add to reply');
    expect(feedback.add.mock.calls[0][0]).toHaveLength(600);
    expect(feedback.add.mock.calls[0][0].at(-1)?.text).toBe('line 600');
  });
});

function makeFeedback() {
  return { canQuote: true, draft: new PatchDraft(), count: 0, selectionKey: 'snapshot 1', add: vi.fn<ReviewFeedback['add']>(), openReply: vi.fn() };
}

async function click(label: string) {
  const button = [...document.querySelectorAll('button')].find((item) => (item.getAttribute('aria-label') ?? item.textContent.trim()) === label);
  expect(button, label).toBeDefined();
  button!.click();
  await tick();
}

async function typeNote(value: string) {
  const textarea = document.querySelector('textarea')!;
  textarea.value = value;
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
}

describe('Quoting a diff', () => {
  it.each(['unified', 'split'] as const)('extends a %s selection backwards without changing the note or patch order', async (mode) => {
    const feedback = makeFeedback();
    const target = await render(textPatch, { feedback, mode });
    await click('Quote line 11');
    expect(target.querySelector<HTMLButtonElement>('button[type=submit]')?.disabled).toBe(true);
    await typeNote('Why remove this?');
    await click('Quote old line 8');
    expect(target.querySelectorAll('button[aria-pressed=true]')).toHaveLength(3);
    expect(target.querySelector('form')?.textContent).toContain('Old L8 → L10–11');
    expect(feedback.add).not.toHaveBeenCalled();
    await click('Add to reply');
    expect(feedback.add.mock.calls[0][0].map((line) => line.text)).toEqual(['old', 'new', 'extra']);
    expect(feedback.add.mock.calls[0][1]).toBe('Why remove this?');
    expect(feedback.openReply).not.toHaveBeenCalled();
    expect(target.querySelector('textarea')).toBeNull();
    expect(target.querySelector('button[aria-pressed=true]')).toBeNull();
  });

  it('starts a new selection across a hunk gap and supports keyboard submission and retry', async () => {
    const feedback = makeFeedback();
    feedback.add.mockReturnValueOnce('Reply unavailable');
    const target = await render(textPatch, { feedback });
    await click('Quote line 9');
    await click('Quote old line 30');
    expect(target.querySelector('form')?.textContent).toContain('Old L30');
    await typeNote('Keep this.');
    const textarea = target.querySelector('textarea')!;
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
    await tick();
    expect(target.querySelector('[role=alert]')?.textContent).toBe('Reply unavailable');
    expect(textarea.value).toBe('Keep this.');
    await click('Add to reply');
    expect(feedback.add.mock.calls[1][0].map((line) => line.text)).toEqual(['last']);
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Quote old line 30');
  });

  it('keeps a note through a new snapshot, but requires selecting fresh lines before adding it', async () => {
    const feedback = makeFeedback();
    await render(textPatch, { feedback });
    await click('Quote line 10');
    await typeNote('Please update.');
    await unmount(component!);
    const latest = { ...feedback, selectionKey: 'snapshot 2' };
    const target = await render({ kind: 'text', patch: '@@ -0,0 +10 @@\n+updated\n' }, { feedback: latest });
    expect(target.querySelector('button[aria-pressed=true]')).toBeNull();
    expect(target.querySelector('textarea')?.value).toBe('Please update.');
    expect(target.textContent).not.toContain('Add to reply');
    await click('Quote line 10');
    await click('Add to reply');
    expect(latest.add).toHaveBeenCalledWith([expect.objectContaining({ text: 'updated' })], 'Please update.');
  });

  it('lets the user reselect an existing quote and cancel without touching the reply', async () => {
    const feedback = { ...makeFeedback(), replacing: { title: 'old.ts · L1', comment: 'Keep it', cancel: vi.fn() } };
    const target = await render(textPatch, { feedback });
    await click('Quote line 9');
    expect(target.querySelector('textarea')?.value).toBe('Keep it');
    expect(target.textContent).toContain('Update reply');
    await click('Cancel quote');
    expect(target.querySelector('textarea')).toBeNull();
    expect(feedback.add).not.toHaveBeenCalled();
  });

  it('keeps historical patches read-only even when the user has a live reply', async () => {
    const target = await render(textPatch, { feedback: { ...makeFeedback(), canQuote: false } });
    expect(target.querySelector('button')).toBeNull();
    expect(target.textContent).toContain('new');
  });
});
