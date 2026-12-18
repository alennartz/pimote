import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { runRecipe } from './recipe.js';

it('runs the shipped interactive recipes, including a multi-line answer, an unnamed answer and a local demo', () => {
  const guide = readFileSync(new URL('../../../../../docs/shipped/markdown.md', import.meta.url), 'utf8');
  const examples = guide.matchAll(/^```interactive\r?\n([\s\S]*?)^```\r?$/gm);
  const recipes = Array.from(examples, ([, source]) => runRecipe(source));

  expect(recipes.some(({ reply }) => !reply)).toBe(true);
  expect(recipes.some(({ reply, replyId }) => reply && !replyId)).toBe(true);
  expect(recipes.some(({ reply, replyId, replyTitle }) => replyId && reply.startsWith(`${replyTitle}: `) && reply.includes('\n'))).toBe(true);
});

it('keeps the question ID independent of the controls and unambiguous across reply lines', () => {
  const control = 'choice = input("Priority")\n';
  for (const reply of ['reply(choice, id: choice)', 'reply(choice, id: "bad id")', 'reply(choice, id: "mobile")\nreply(choice, id: "desktop")']) {
    expect(() => runRecipe(control + reply), reply).toThrow();
  }
});
