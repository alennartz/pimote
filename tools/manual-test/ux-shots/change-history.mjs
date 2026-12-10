import assert from 'node:assert/strict';

export default async function ({ turn, browser, capture }) {
  const longLine = `const description = "${'A long source line '.repeat(40)}";`;
  const longToken = `const identifier = "${'x'.repeat(300)}";`;
  await turn(
    'Update the readme.',
    `tool write ${JSON.stringify({ path: 'README.md', content: `# Review fixture\n\n${longLine}\n${longToken}\n` })}\nnext\ntext "Updated the readme."`,
  );
  await browser('wait', '--text', 'Updated the readme.');
  await browser('wait', 'button[title="Send"]');
  await browser('click', 'button[aria-label^="Git branch info"]');
  await browser('click', 'a[href^="/change-history/"]');
  await browser('wait', '[aria-label="Side-by-side diff"]');
  await browser('wait', '[aria-label="Change timeline"]');
  assert.equal(await browser('get', 'count', 'button:has-text("Explore timeline")'), '0');

  for (const [index, width] of [1440, 900, 741, 390, 1440].entries()) {
    await browser('set', 'viewport', String(width), '900');
    const compact = width <= 740;
    await browser('wait', compact ? '[aria-label="Unified diff"]' : '[aria-label="Side-by-side diff"]');
    const dimensions = JSON.parse(await browser('eval', `(() => {
      const patch = document.querySelector('[aria-label="Patch hunks"]');
      const table = document.querySelector('[aria-label="Side-by-side diff"]');
      const columns = table ? [...table.querySelectorAll('thead th')].map(cell => cell.getBoundingClientRect().width) : [];
      return { viewport: innerWidth, page: document.documentElement.scrollWidth, patchWidth: patch.clientWidth, contentWidth: patch.scrollWidth, columns };
    })()`));
    assert.ok(dimensions.page <= dimensions.viewport, `Page overflows at ${width}px: ${JSON.stringify(dimensions)}`);
    if (!compact) {
      assert.ok(dimensions.contentWidth <= dimensions.patchWidth + 1, `Diff overflows at ${width}px: ${JSON.stringify(dimensions)}`);
      assert.ok(Math.abs(dimensions.columns[0] - dimensions.columns[1]) <= 1, `Split columns differ at ${width}px`);
      await browser('wait', '[aria-label="Change timeline"]');
    }
    await capture(`width-${width}-${index + 1}`);
  }

  await browser('set', 'viewport', '900', '900');
  await browser('click', 'button:has-text("Unified")');
  await browser('wait', '[aria-label="Unified diff"]');
  const [viewportWidth, contentWidth] = JSON.parse(await browser('eval', `(() => {
    const patch = document.querySelector('[aria-label="Patch hunks"]');
    return [patch.clientWidth, patch.scrollWidth];
  })()`));
  assert.ok(contentWidth <= viewportWidth + 1, 'Unified diff overflows at 900px');
  await capture('unified-900');
  await browser('click', 'button:has-text("Split view")');
  await browser('wait', '[aria-label="Side-by-side diff"]');

  await browser('click', 'button[aria-label^="Change 1 ·"]');
  await browser('wait', '--text', 'Single change');
  await browser('click', 'button:has-text("All session changes")');
  await browser('wait', '--text', 'Session summary');
  await browser('wait', '[aria-label="Change timeline"]');
}
