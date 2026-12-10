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
  { path: 'short.txt', oldText: 'before', newText: 'after' },
];

export async function setup({ projectDir }) {
  await Promise.all(edits.map(({ path, oldText }) => writeFile(join(projectDir, path), oldText)));
}

async function layouts(browser) {
  await browser('eval', 'document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))');
  return JSON.parse(
    await browser(
      'eval',
      `Array.from(document.querySelectorAll('pre.edit-diff')).map(diff => {
        const output = diff.closest('.tool-content').querySelector('.bounded-output-text');
        return {
          overflow: diff.scrollWidth > diff.clientWidth,
          gap: output.closest('.tool-section').getBoundingClientRect().top - diff.getBoundingClientRect().bottom,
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
  for (const layout of desktop) {
    assert.ok(layout.gap >= 24, `The edit diff has only ${layout.gap}px of desktop clearance.`);
    assert.ok(Math.abs(layout.gap - desktop[1].gap) < 1, 'Edit spacing does not depend on horizontal overflow.');
  }
  await capture('desktop');

  await browser('set', 'viewport', '520', '900');
  const mobile = await layouts(browser);
  assert.equal(mobile.length, 2);
  assert.equal(mobile[0].overflow, true);
  assert.equal(mobile[1].overflow, false);
  for (const [index, layout] of mobile.entries()) {
    assert.ok(layout.gap >= 0, 'The mobile diff does not overlap its result.');
    assert.ok(desktop[index].gap - layout.gap >= 8, 'Mobile edit diffs omit the extra desktop clearance.');
    assert.ok(Math.abs(layout.gap - mobile[1].gap) < 1, 'Mobile edit spacing does not depend on horizontal overflow.');
  }
  await capture('mobile');
}
