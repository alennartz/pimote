import assert from 'node:assert/strict';

const title = 'Where should we go for lunch?';
const question = {
  title,
  options: [{ label: 'Tacos', description: 'Quick and casual' }, { label: 'Ramen', description: 'Sit down for a bowl' }, { label: 'Sandwiches' }],
};

export default async function ({ turn, browser, capture }) {
  const dialog = `[role="dialog"][aria-label="${title}"]`;
  await turn('Ask me to pick a lunch spot.', `tool ask_user ${JSON.stringify(question)}\nnext\ntext "Lunch plan saved."`);
  await browser('wait', dialog);
  await browser('wait', '--text', 'Awaiting answer');
  await capture('waiting');
  await browser('click', `${dialog} button[data-inline-answer]:has-text("Ramen")`);
  await browser('wait', '[role="group"][aria-label="Answer"]');
  await browser('wait', '--text', 'Lunch plan saved.');

  const check = () =>
    browser(
      'eval',
      `(() => {
        const answer = document.querySelector('[role="group"][aria-label="Answer"]');
        const card = answer.parentElement;
        const options = card.querySelector('details');
        return answer.innerText.includes('Ramen') && !answer.innerText.includes('Sit down for a bowl') &&
          !options.open && !options.contains(answer) && card.innerText.includes(${JSON.stringify(title)});
      })()`,
    );
  assert.equal(await check(), 'true');
  await browser('reload');
  await browser('wait', '[role="group"][aria-label="Answer"]');
  assert.equal(await check(), 'true');
}
