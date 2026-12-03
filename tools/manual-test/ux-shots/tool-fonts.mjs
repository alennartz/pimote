import assert from 'node:assert/strict';

const command = String.raw`printf 'Font sample\n'`;
const args = JSON.stringify({ command, timeout: null });
const code = `text((await tools.bash(${args})).output);`;

export default async function ({ turn, browser }) {
  await turn('Compare tool text.', `tool bash ${args}\nnext\ntool codemode ${JSON.stringify({ code })}\nnext\ntext "Font comparison ready."`);
  await browser('wait', '--text', 'Font comparison ready.');

  const sizes = JSON.parse(
    await browser(
      'eval',
      `(() => {
        const header = name => Array.from(document.querySelectorAll('.tool-header')).find(el => el.querySelector('.tool-name')?.textContent === name);
        const expand = el => { if (el.getAttribute('aria-expanded') === 'false') el.click(); };
        const bash = header('bash');
        const codemode = header('codemode');
        expand(bash);
        expand(codemode);
        return new Promise(resolve => requestAnimationFrame(() => {
          const nested = document.querySelector('button.call-summary');
          expand(nested);
          requestAnimationFrame(() => {
            const read = (name, script, output) => ({
              name: getComputedStyle(name).fontSize,
              script: metrics(script),
              output: metrics(output),
            });
            const metrics = el => {
              const { fontSize, lineHeight } = getComputedStyle(el);
              return { fontSize, lineHeight };
            };
            const panel = document.getElementById(nested.getAttribute('aria-controls'));
            resolve({
              bash: read(bash.querySelector('.tool-name'), bash.parentElement.querySelector('pre > code'), bash.parentElement.querySelector('.bounded-output-text')),
              codemode: read(codemode.querySelector('.tool-name'), codemode.parentElement.querySelector('pre > code'), codemode.parentElement.querySelector(':scope > .tool-content > .tool-section-output .bounded-output-text')),
              nested: read(nested.querySelector('.call-name'), panel.querySelector('pre > code'), panel.querySelector('.bounded-output-text')),
            });
          });
        }));
      })()`,
    ),
  );

  assert.deepEqual(sizes.codemode, sizes.bash, 'Codemode text matches standalone Bash.');
  assert.deepEqual(sizes.nested, sizes.bash, 'Nested Bash text matches standalone Bash.');
}
