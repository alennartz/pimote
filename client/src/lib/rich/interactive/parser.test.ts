import { describe, expect, it } from 'vitest';
import { parseExpression, parseRecipe } from './parser.js';

describe('interactive recipe syntax', () => {
  it('preserves statement boundaries and quoted text across a multiline recipe', () => {
    const recipe = parseRecipe(String.raw`
      tasks = [
        {id: "a", "label": 'Don\'t skip "review"', cost: 1.25e1},
        {id: "b", label: "Ship", cost: null},
      ]

      chosen = pick(
        filter(tasks, cost != null),
        "Tasks", style: "cards",
      )
      reply("Hours: {sum(chosen.cost)}", chosen.label)
    `);
    expect(recipe).toMatchObject([
      { name: 'tasks', expr: { items: [{ fields: { label: { value: `Don't skip "review"` }, cost: { value: 12.5 } } }, { fields: { cost: { value: null } } }] } },
      { name: 'chosen', expr: { name: 'pick', args: [{ name: 'filter' }, { value: 'Tasks' }], named: { style: { value: 'cards' } } } },
      { expr: { name: 'reply', args: [{ value: 'Hours: {sum(chosen.cost)}' }, { kind: 'field', name: 'label' }] } },
    ]);
  });

  it('binds projections, negations, arithmetic, membership and boolean operators in order', () => {
    expect(parseExpression('!done && id in filter(rows, active).id || -a + b * c / d - e <= limit')).toEqual(
      parseExpression('((!done) && (id in (filter(rows, active).id))) || (((-a) + ((b * c) / d) - e) <= limit)'),
    );
  });

  it('rejects incomplete input, ambiguous arguments, unsafe names and extra expressions', () => {
    for (const source of [
      'x = y = 2',
      'pick("unfinished)',
      'pick([1 2])',
      'pick(style: "chips", rows)',
      'pick(rows, style: 1, style: 2)',
      '{id: 1, "id": 2}',
      '{"__proto__": true}',
      'a.constructor',
      'a.method()',
      'reply() extra()',
      'reply(1e999)',
      'reply([1, 2])\nmissing =',
    ]) {
      expect(() => parseRecipe(source), source).toThrow(SyntaxError);
    }
    expect(() => parseExpression('a = 3')).toThrow(SyntaxError);
    expect(() => parseExpression('a\nb')).toThrow(SyntaxError);
  });

  it('bounds source, token count, statements, nested syntax and left-growing trees', () => {
    for (const source of [' '.repeat(40_000), `[${'0,'.repeat(5000)}]`, 'input()\n'.repeat(100), `${'!'.repeat(2000)}false`, `a${'.b'.repeat(2000)}`, `1${'+2'.repeat(2000)}`]) {
      expect(() => parseRecipe(source)).toThrow(SyntaxError);
    }
  });
});
