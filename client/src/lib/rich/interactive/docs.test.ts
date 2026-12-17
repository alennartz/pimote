import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { runRecipe } from './recipe.js';

it('runs the shipped interactive recipes, including both reply drafts and local demonstrations', () => {
  const guide = readFileSync(new URL('../../../../../docs/shipped/delivery.md', import.meta.url), 'utf8');
  const examples = guide.matchAll(/^```interactive\r?\n([\s\S]*?)^```\r?$/gm);
  const replies = Array.from(examples, ([, source]) => runRecipe(source).reply);

  expect(replies).toContain('');
  expect(replies).toContainEqual(expect.stringMatching(/\S/));
});
