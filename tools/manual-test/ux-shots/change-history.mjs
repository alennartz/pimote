import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const write = (content, text) => `tool write ${JSON.stringify({ path: 'README.md', content })}\nnext\ntext "${text}"`;

export default async function ({ turn, browser, capture, workspaceDir }) {
  const intro = '# Uploads\n\nSelect a file, then press Upload.\n';
  await turn('Document uploads.', write(intro, 'Documented uploads.'));
  await browser('wait', '--text', 'Documented uploads.');
  await browser('wait', 'button[title="Send"]');
  const longLine = `const description = "${'A long source line '.repeat(40)}";`;
  const longToken = `const identifier = "${'x'.repeat(300)}";`;
  await turn('Add retries and format examples.', write(`${intro}\nRetry three times.\n\n${longLine}\n${longToken}\n`, 'Added retry details.'));
  await browser('wait', '--text', 'Added retry details.');
  await browser('wait', 'button[title="Send"]');
  await browser('fill', '#session-composer', 'Keep the rest as is.');
  await browser('click', 'button[aria-label^="Git branch info"]');
  await browser('wait', 'a[href^="/change-history/"]');
  await browser('click', 'a[href^="/change-history/"]');
  await browser('wait', '[aria-label="Unified diff"]');
  await browser('wait', '[aria-label="Change timeline"]');
  await browser('click', 'button[title="README.md"]');
  await browser('wait', 'button[aria-label="Quote line 5"]');
  await capture('unified');
  await browser('find', 'role', 'button', 'click', '--name', 'Split', '--exact');

  for (const [index, width] of [1440, 900, 741, 390, 1440].entries()) {
    await browser('set', 'viewport', String(width), '900');
    const compact = width <= 740;
    await browser('wait', compact ? '[aria-label="Unified diff"]' : '[aria-label="Side-by-side diff"]');
    const dimensions = JSON.parse(
      await browser(
        'eval',
        `(() => {
      const patch = document.querySelector('[aria-label="Patch hunks"]');
      const table = document.querySelector('[aria-label="Side-by-side diff"]');
      const columns = table ? [...table.querySelectorAll('thead th')].map(cell => cell.getBoundingClientRect().width) : [];
      return { viewport: innerWidth, page: document.documentElement.scrollWidth, patchWidth: patch.clientWidth, contentWidth: patch.scrollWidth, columns };
    })()`,
      ),
    );
    assert.ok(dimensions.page <= dimensions.viewport, `Page overflows at ${width}px: ${JSON.stringify(dimensions)}`);
    assert.ok(dimensions.contentWidth <= dimensions.patchWidth + 1, `Diff overflows at ${width}px: ${JSON.stringify(dimensions)}`);
    if (!compact) {
      assert.ok(Math.abs(dimensions.columns[0] - dimensions.columns[1]) <= 1, `Split columns differ at ${width}px`);
    }
    await capture(`width-${width}-${index + 1}`);
    if (width === 390 || index === 0) {
      await browser('click', 'button[aria-label="Compare snapshots"]');
      await browser('wait', 'button[aria-label^="Move start"]');
      await capture(`picker-${width}`);
      await browser('click', 'button[aria-label="Close"]');
    }
  }

  await browser('click', 'button[aria-label^="Change 1 ·"]');
  await browser('wait', '--text', 'Historical diff');
  await browser('wait', '[aria-label="Side-by-side diff"]');
  assert.equal(await browser('get', 'count', 'button[aria-label^="Quote line"]'), '0');
  await browser('find', 'role', 'button', 'click', '--name', 'End at latest');
  await browser('wait', 'button[aria-label="Quote line 5"]');
  await browser('set', 'viewport', '390', '844');
  await browser('wait', '[aria-label="Unified diff"]');
  await browser('click', 'button[aria-label="Quote line 5"]');
  await browser('fill', 'textarea[aria-label="Feedback on quoted lines"]', 'Which errors should we retry?');
  await capture('mobile-note');
  await browser('find', 'role', 'button', 'click', '--name', 'Add to reply');
  await browser('click', 'button[aria-label^="Open reply · 1 pending"]');
  await browser('wait', '#session-composer');
  await browser('wait', 'button[aria-label^="Remove README.md"]');
  assert.equal(await browser('get', 'value', '#session-composer'), 'Keep the rest as is.');
  await browser('wait', 'button[title="Send"]:enabled');
  await capture('quoted-reply');

  const path = join(workspaceDir, 'README.md');
  const recorded = await readFile(path);
  await writeFile(path, 'File changed after the last snapshot.\n');
  await browser('click', 'button[title="Send"]');
  await browser('wait', '--text', 'Review latest');
  await capture('stale');
  await writeFile(path, recorded);
  await browser('find', 'role', 'link', 'click', '--name', 'Review latest');
  await browser('wait', 'button[aria-label="Quote line 5"]');
  await browser('click', 'button[aria-label="Quote line 5"]');
  assert.equal(await browser('get', 'value', 'textarea[aria-label="Feedback on quoted lines"]'), 'Which errors should we retry?');
  await browser('find', 'role', 'button', 'click', '--name', 'Update reply');
  await browser('click', 'button[aria-label^="Open reply · 1 pending"]');
  await browser('wait', 'button[title="Send"]:enabled');
  assert.equal(await browser('get', 'value', '#session-composer'), 'Keep the rest as is.');
}
