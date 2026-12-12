// @vitest-environment jsdom
import type { ChangeHistoryFile, ChangeHistoryPatch } from '@pimote/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import PatchContent from './PatchContent.svelte';

let component: ReturnType<typeof mount> | undefined;

const textPatch: ChangeHistoryPatch = {
  kind: 'text',
  patch: 'diff --git a/file b/file\nindex abc..def 100644\n--- a/file\n+++ b/file\n@@ -7,2 +9,3 @@\n shared\n-old\n+new\n+extra\n@@ -30 +40 @@\n-last\n+final\n',
};

async function render(patch: ChangeHistoryPatch, props: { mode?: 'split' | 'unified'; beforeLabel?: string; afterLabel?: string; file?: ChangeHistoryFile } = {}) {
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
    expect(target.textContent).toContain('Changed hunks only');
    expect(target.querySelector('[aria-label="Unshown lines between hunks"]')).not.toBeNull();
  });

  it('labels both snapshots in the unified heading', async () => {
    const target = await render(textPatch, { mode: 'unified', beforeLabel: 'Snapshot 12 · 10:30', afterLabel: 'Snapshot 18 · 10:45' });
    const heading = target.querySelector('thead');
    expect(heading?.textContent).toContain('Before: Snapshot 12 · 10:30');
    expect(heading?.textContent).toContain('After: Snapshot 18 · 10:45');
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

  it('escapes source and snapshot labels and shows no-newline notices', async () => {
    const target = await render(
      { kind: 'text', patch: '@@ -0,0 +1 @@\n+<img src=x onerror=alert(1)>\n\\ No newline at end of file\n' },
      { afterLabel: '<script>alert(1)</script>' },
    );
    expect(target.querySelector('code')?.textContent).toBe('<img src=x onerror=alert(1)>');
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

  it('virtualizes large patches so only a bounded window of rows mounts', async () => {
    const lines = Array.from({ length: 600 }, (_, i) => `+line ${i + 1}`);
    const largePatch: ChangeHistoryPatch = {
      kind: 'text',
      patch: `@@ -0,0 +1,${lines.length} @@\n${lines.join('\n')}\n`,
    };
    const target = await render(largePatch, { mode: 'unified' });
    const renderedRows = target.querySelectorAll('tbody tr:not(.virtual-spacer)');
    expect(renderedRows.length).toBeGreaterThan(0);
    expect(renderedRows.length).toBeLessThan(200);
    expect(target.querySelector('code')?.textContent).toBe('line 1');
  });
});
