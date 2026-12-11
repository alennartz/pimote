import assert from 'node:assert/strict';

async function scriptLayout(browser) {
  return JSON.parse(
    await browser(
      'eval',
      `document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
        const heading = Array.from(document.querySelectorAll('span[id]')).find(el => el.textContent === 'Tool calls');
        const script = heading.closest('.tool-block').querySelector('pre');
        const viewport = script.closest('[data-scroll-area-viewport]') ?? script;
        resolve({
          overflow: viewport.scrollWidth > viewport.clientWidth,
          height: heading.closest('.codemode-calls').getBoundingClientRect().top - script.getBoundingClientRect().top,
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

  await browser('set', 'viewport', '520', '900');
  const narrow = await scriptLayout(browser);
  assert.equal(narrow.overflow, true);
  assert.ok(Math.abs(narrow.height - wide.height) < 1, 'Horizontal overflow does not move the tool-call list.');
  await capture('narrow');

  await browser('set', 'viewport', '1000', '900');
  const restored = await scriptLayout(browser);
  assert.equal(restored.overflow, false);
  assert.ok(Math.abs(restored.height - wide.height) < 1);
}
