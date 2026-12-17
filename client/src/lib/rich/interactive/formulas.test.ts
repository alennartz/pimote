import { describe, expect, it } from 'vitest';
import { createEvaluator } from './formulas.js';
import type { Row, Value } from './formulas.js';
import { parseExpression } from './parser.js';

function formulas(bindings: Row) {
  const evaluate = createEvaluator(new Map(Object.entries(bindings)));
  return (source: string) => evaluate(parseExpression(source));
}

describe('interactive formulas', () => {
  it('distinguishes shared work from possible work and compares decisions by ID', () => {
    const run = formulas({
      tasks: [
        { id: 'hide', plans: ['unlist', 'retire'] },
        { id: 'remove', plans: ['retire'] },
        { id: 'other', plans: [] },
      ],
      selected: [{ id: 'unlist' }, { id: 'retire' }],
      accepted: [{ id: 'hide', label: 'Hide theme' }],
    });
    expect(run('filter(tasks, containsAll(plans, selected.id)).id')).toEqual(['hide']);
    expect(run('filter(tasks, containsAll(plans, [])).id')).toEqual([]);
    expect(run('except(filter(tasks, overlaps(plans, selected)), accepted).id')).toEqual(['remove']);
    expect(run('intersect(accepted, tasks).label')).toEqual(['Hide theme']);
    expect(run('union(accepted.id, ["remove", "hide"])')).toEqual(['hide', 'remove']);
  });

  it('preserves unknown estimates until an explicit fallback is chosen', () => {
    const run = formulas({
      tasks: [{ id: 'A', hours: 3 }, { id: 'B', hours: null }, { id: 'C' }, { id: 'D', hours: 0 }],
      rate: 12,
    });
    expect(run('sum(tasks.hours) * rate')).toBeNull();
    expect(run('sum(map(tasks, coalesce(hours, 1) * rate))')).toBe(60);
    expect(run('count(filter(tasks, !(id in ["C"]) && (row.hours == null || hours >= 2)))')).toBe(2);
    expect(run('filter(tasks, hours != null && hours != 0 && rate / hours > 2).id')).toEqual(['A']);
  });

  it('expires a window relative to the last accepted event without changing the input order', () => {
    const run = formulas({
      attempts: [
        { id: 'retry', text: 'OK', time: 4 },
        { id: 'send', text: 'OK', time: 0 },
        { id: 'again', text: 'OK', time: 5 },
      ],
    });
    expect(run('unique(attempts, text, 5).id')).toEqual(['send', 'again']);
    expect(run('unique(sort(attempts, time, "desc"), "text").id')).toEqual(['again']);
    expect(run('attempts.id')).toEqual(['retry', 'send', 'again']);
  });

  it('rejects oversized intermediate values even when the final result would be small', () => {
    const run = formulas({ text: 'x'.repeat(3000), rows: Array.from({ length: 100 }, (_, id) => ({ id })) });
    expect(() => run('(text + text) == ""')).toThrow();
    expect(() => run('sum([9007199254740991, 1, -1])')).toThrow();
    expect(() => run('count(map(rows, count(map(rows, rows))))')).toThrow();
  });

  it('shares the expansion limit across bindings but not across evaluations', () => {
    const env = new Map<string, Value>([['x', 1]]);
    const run = createEvaluator(env);
    const duplicate = parseExpression('{ left: x, right: x }');
    expect(() => {
      for (let i = 0; i < 20; i++) {
        env.set('x', run(duplicate));
      }
    }).toThrow();
    expect(formulas({ x: 1 })('x + 2')).toBe(3);
  });
});
