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
        const label = Array.from(panel.querySelectorAll('span')).find(el => el.textContent.trim() === 'Final output');
        return {
          overflow: command.scrollWidth > command.clientWidth,
          gap: label.closest('.tool-section').getBoundingClientRect().top - command.getBoundingClientRect().bottom,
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
    assert.ok(Math.abs(layout.gap) < 1, `The desktop command has an external gap of ${layout.gap}px.`);
    assert.ok(Math.abs(layout.gap - short.gap) < 1, 'Command spacing does not depend on horizontal overflow.');
  }
  await capture('wide');

  await browser('set', 'viewport', '520', '900');
  await settleLayout(browser);
  [long, medium, short] = await layouts(browser);
  assert.equal(medium.overflow, true);
  assert.equal(short.overflow, false);
  for (const layout of [long, medium, short]) {
    assert.ok(Math.abs(layout.gap) < 1, `The mobile command has an external gap of ${layout.gap}px.`);
    assert.ok(Math.abs(layout.gap - short.gap) < 1, 'Command spacing stays consistent on mobile.');
  }
  await capture('narrow');

  await browser('set', 'viewport', '1000', '900');
  await settleLayout(browser);
  [, medium, short] = await layouts(browser);
  assert.equal(medium.overflow, false);
  assert.ok(Math.abs(medium.gap - short.gap) < 1);

  const standaloneCalls = [commands[0], commands[2]].map((command) => `tool bash ${JSON.stringify({ command, timeout: null })}\nnext`).join('\n');
  await turn('Show standalone command results.', `${standaloneCalls}\ntext "Standalone commands finished."`);
  await browser('wait', '--text', 'Standalone commands finished.');
  await browser('eval', `${standaloneBashButtons}.filter(button => button.getAttribute('aria-expanded') === 'false').forEach(button => button.click())`);
  await settleLayout(browser);
  [long, short] = await layouts(browser, `${standaloneBashButtons}.map(button => button.parentElement)`);
  assert.equal(long.overflow, true);
  assert.equal(short.overflow, false);
  for (const layout of [long, short]) {
    assert.ok(Math.abs(layout.gap) < 1, `The standalone command has an external gap of ${layout.gap}px.`);
    assert.ok(Math.abs(layout.gap - short.gap) < 1, 'Standalone command spacing does not depend on horizontal overflow.');
  }
  await capture('standalone');
}
