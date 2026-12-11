import assert from 'node:assert/strict';

const commands = [
  String.raw`printf 'LONG_RESULT\n' #` + 'long'.repeat(150),
  String.raw`printf 'MEDIUM_RESULT\n' #` + 'm'.repeat(65),
  String.raw`printf 'SHORT_RESULT\n'`,
];

const bashButtons = `(() => {
  const region = Array.from(document.querySelectorAll('[role="region"]')).find(el =>
    document.getElementById(el.getAttribute('aria-labelledby'))?.textContent.trim() === 'Tool calls'
  );
  return Array.from(region.querySelectorAll('button[aria-controls]')).filter(button => button.textContent.trim().startsWith('bash'));
})()`;

const standaloneBashButtons = `Array.from(document.querySelectorAll('button.tool-header')).filter(button => button.querySelector('.tool-name')?.textContent === 'bash')`;
const nestedBashPanels = `${bashButtons}.map(button => document.getElementById(button.getAttribute('aria-controls')))`;

async function settleLayout(browser) {
  await browser('eval', `document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))`);
}

async function layouts(browser, panels = nestedBashPanels) {
  return JSON.parse(
    await browser(
      'eval',
      `${panels}.map(panel => {
        const command = panel.querySelector('pre > code').parentElement;
        const viewport = command.closest('[data-scroll-area-viewport]') ?? command;
        const label = Array.from(panel.querySelectorAll('span')).find(el => el.textContent.trim() === 'Final output');
        return {
          overflow: viewport.scrollWidth > viewport.clientWidth,
          height: label.getBoundingClientRect().top - command.getBoundingClientRect().top,
        };
      })`,
    ),
  );
}

export default async function ({ turn, browser, capture }) {
  await browser('set', 'viewport', '1000', '900');
  const code = commands.map((command) => `text((await tools.bash(${JSON.stringify({ command, timeout: null })})).output);`).join('\n');
  await turn('Show the command results.', `tool codemode ${JSON.stringify({ code })}\nnext\ntext "Finished."`);
  await browser('wait', '--text', 'Finished.');
  await browser('wait', '--fn', `${bashButtons}.length === 3`);
  await browser('eval', `${bashButtons}.forEach(button => button.click())`);
  await settleLayout(browser);

  let [long, medium, short] = await layouts(browser);
  assert.equal(long.overflow, true);
  assert.equal(medium.overflow, false);
  assert.equal(short.overflow, false);
  for (const layout of [long, medium, short]) {
    assert.ok(Math.abs(layout.height - short.height) < 1, 'Horizontal overflow does not move the command output.');
  }
  await capture('wide');

  await browser('set', 'viewport', '520', '900');
  await settleLayout(browser);
  [long, medium, short] = await layouts(browser);
  assert.equal(medium.overflow, true);
  assert.equal(short.overflow, false);
  for (const layout of [long, medium, short]) {
    assert.ok(Math.abs(layout.height - short.height) < 1, 'Horizontal overflow does not move the command output on mobile.');
  }
  await capture('narrow');

  await browser('set', 'viewport', '1000', '900');
  await settleLayout(browser);
  [, medium, short] = await layouts(browser);
  assert.equal(medium.overflow, false);
  assert.ok(Math.abs(medium.height - short.height) < 1);

  const standaloneCalls = [commands[0], commands[2]].map((command) => `tool bash ${JSON.stringify({ command, timeout: null })}\nnext`).join('\n');
  await turn('Show standalone command results.', `${standaloneCalls}\ntext "Standalone commands finished."`);
  await browser('wait', '--text', 'Standalone commands finished.');
  await browser('eval', `${standaloneBashButtons}.filter(button => button.getAttribute('aria-expanded') === 'false').forEach(button => button.click())`);
  await settleLayout(browser);
  [long, short] = await layouts(browser, `${standaloneBashButtons}.map(button => button.parentElement)`);
  assert.equal(long.overflow, true);
  assert.equal(short.overflow, false);
  for (const layout of [long, short]) {
    assert.ok(Math.abs(layout.height - short.height) < 1, 'Horizontal overflow does not move standalone command output.');
  }
  await capture('standalone');

  const command = [String.raw`printf 'COLLAPSED_RESULT\n' #` + 'long'.repeat(150), ...Array.from({ length: 24 }, (_, i) => `# Line ${i + 1}`)].join('\n');
  await turn('Show a long script.', `tool bash ${JSON.stringify({ command, timeout: null })}\nnext\ntext "Long script finished."`);
  await browser('wait', '--text', 'Long script finished.');
  const preview = `${standaloneBashButtons}.at(-1).parentElement`;
  const viewport = `${preview}.querySelector('[aria-label="Source code"]')`;
  await browser('eval', `(() => {
    const panel = ${preview};
    const header = panel.querySelector('button.tool-header');
    if (header.getAttribute('aria-expanded') === 'false') header.click();
  })()`);
  await browser('wait', '--fn', `Boolean(${viewport})`);
  await browser('eval', `Array.from(${preview}.querySelectorAll('button')).find(button => button.textContent.trim() === 'Show less')?.click()`);
  await browser('wait', '--fn', `${viewport}.scrollHeight > ${viewport}.clientHeight`);

  const track = `${viewport}.parentElement.querySelector('[data-scroll-area-scrollbar][data-orientation="horizontal"]')`;
  await browser('wait', '--fn', `Boolean(${track}?.querySelector('[data-scroll-area-thumb]'))`);
  await browser('eval', `${track}.scrollIntoView({block: 'center'})`);
  await settleLayout(browser);
  const { x, y, end } = JSON.parse(await browser('eval', `(() => {
    const track = ${track};
    const thumb = track.querySelector('[data-scroll-area-thumb]').getBoundingClientRect();
    return { x: Math.round(thumb.left + thumb.width / 2), y: Math.round(thumb.top + thumb.height / 2), end: Math.round(track.getBoundingClientRect().right - 5) };
  })()`));
  await browser('mouse', 'move', String(x), String(y));
  await browser('mouse', 'down', 'left');
  await browser('mouse', 'move', String(end), String(y));
  await browser('mouse', 'up', 'left');
  await browser('wait', '--fn', `${viewport}.scrollLeft > 0`);
  await capture('collapsed');
}
