import assert from 'node:assert/strict';

async function scriptLayout(browser) {
  return JSON.parse(
    await browser(
      'eval',
      `document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
        const heading = Array.from(document.querySelectorAll('span[id]')).find(el => el.textContent === 'Tool calls');
        const script = heading.closest('.tool-block').querySelector('pre');
        resolve({
          overflow: script.scrollWidth > script.clientWidth,
          gap: heading.closest('.codemode-calls').getBoundingClientRect().top - script.getBoundingClientRect().bottom,
        });
      }))))`,
    ),
  );
}

export default async function ({ turn, browser, capture }) {
  await browser('set', 'viewport', '1000', '900');
  const code = `const result = await tools.bash({command: "printf 'Hello from codemode'", timeout: null});\ntext(result.output);`;
  await turn('Show the command result.', `tool codemode ${JSON.stringify({ code })}\nnext\ntext "Finished."`);
  await browser('wait', '--text', 'Finished.');
  await browser('wait', '--text', 'Tool calls');
  const wide = await scriptLayout(browser);
  assert.equal(wide.overflow, false);
  assert.ok(Math.abs(wide.gap) < 1, `The desktop script has an external gap of ${wide.gap}px.`);

  await browser('set', 'viewport', '520', '900');
  const narrow = await scriptLayout(browser);
  assert.equal(narrow.overflow, true);
  assert.ok(Math.abs(narrow.gap) < 1, `The mobile script has an external gap of ${narrow.gap}px.`);
  await capture('narrow');

  await browser('set', 'viewport', '1000', '900');
  const restored = await scriptLayout(browser);
  assert.equal(restored.overflow, false);
  assert.ok(Math.abs(restored.gap - wide.gap) < 1);
}
