import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const edits = [
  {
    path: 'PatchContent.svelte',
    oldText: '  .empty {\n    background: var(--muted);\n  }',
    newText:
      '  .empty {\n    background: color-mix(in srgb, var(--pimote-editor-foreground, var(--foreground)) 4%, var(--pimote-editor-background, var(--background)));\n  }',
  },
  { path: 'short.txt', oldText: 'one\nbefore\nthree', newText: 'one\nafter\nthree' },
];

export async function setup({ workspaceDir }) {
  await Promise.all(edits.map(({ path, oldText }) => writeFile(join(workspaceDir, path), oldText)));
}

async function layouts(browser) {
  await browser('eval', 'document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))');
  return JSON.parse(
    await browser(
      'eval',
      `Array.from(document.querySelectorAll('pre.edit-diff')).map(diff => {
        const viewport = diff.closest('[aria-label="Edit preview"]') ?? diff;
        const output = diff.closest('.tool-content').querySelector('.bounded-output-text');
        viewport.scrollLeft = viewport.scrollWidth;
        const end = viewport.scrollLeft;
        viewport.scrollLeft = 0;
        return {
          overflow: viewport.scrollWidth > viewport.clientWidth,
          end,
          height: output.getBoundingClientRect().top - viewport.getBoundingClientRect().top,
        };
      })`,
    ),
  );
}

export default async function ({ turn, browser, capture }) {
  await browser('set', 'viewport', '1000', '900');
  const calls = edits.map(({ path, oldText, newText }) => `tool edit ${JSON.stringify({ path, edits: [{ oldText, newText }] })}`).join('\n');
  await turn('Update the default light and the short example.', `${calls}\nnext\ntext "Edits finished."`);
  await browser('wait', '--text', 'Edits finished.');
  await browser('eval', `Array.from(document.querySelectorAll('button.tool-header')).filter(button => button.querySelector('.tool-name')?.textContent === 'edit' && button.getAttribute('aria-expanded') === 'false').forEach(button => button.click())`);

  const desktop = await layouts(browser);
  assert.equal(desktop.length, 2);
  assert.equal(desktop[0].overflow, true);
  assert.equal(desktop[1].overflow, false);
  assert.ok(desktop[0].end > 0, 'The end of the overflowing edit is reachable.');
  assert.ok(Math.abs(desktop[0].height - desktop[1].height) < 1, 'Horizontal overflow does not move the edit output.');
  await capture('desktop');

  await browser('set', 'viewport', '520', '900');
  const mobile = await layouts(browser);
  assert.equal(mobile.length, 2);
  assert.equal(mobile[0].overflow, true);
  assert.equal(mobile[1].overflow, false);
  assert.ok(mobile[0].end > 0, 'The end of the overflowing edit is reachable on mobile.');
  assert.ok(Math.abs(mobile[0].height - mobile[1].height) < 1, 'Horizontal overflow does not move the edit output on mobile.');
  await capture('mobile');
}
