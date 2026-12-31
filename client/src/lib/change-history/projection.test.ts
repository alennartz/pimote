import { describe, expect, it } from 'vitest';
import { projectHistory } from './projection.js';
import { counts, history } from './fixtures.test-support.js';

describe('change history projection', () => {
  it('projects a combined change once and retains a revert', () => {
    const view = projectHistory(history(), ['a', 'b']);

    expect(view.stops.map(({ point, from }) => [point.id, from])).toEqual([
      [11, 10],
      [12, 11],
      [13, 12],
      [14, 13],
      [17, 14],
    ]);
    expect(view.stops.find(({ point }) => point.id === 13)?.summary.files).toBe(2);
  });

  it('seeks from the preceding visible observation after filtering', () => {
    const view = projectHistory(history(), ['a']);

    expect(view.stops.map(({ point, from }) => [point.id, from])).toEqual([
      [11, 10],
      [13, 11],
      [14, 13],
      [17, 14],
    ]);
  });

  it('keeps unavailable gaps and incomplete changes distinct from unchanged observations', () => {
    const view = projectHistory(history(), ['a']);

    expect(view.gaps.map(({ point, repoIds }) => [point.id, repoIds])).toEqual([
      [16, ['a']],
      [18, ['a']],
    ]);
    expect(view.stops.find(({ point }) => point.id === 17)?.incomplete).toBe(true);
    expect(view.stops.some(({ point }) => point.id === 15 || point.id === 16)).toBe(false);
  });

  it('seeks from the first available observation after an unavailable baseline', () => {
    const source = history();
    const [baseline, first, , changed] = source.points;
    const view = projectHistory(
      {
        ...source,
        points: [
          { ...baseline, availability: { a: 'unavailable', b: 'available' } },
          { ...first, availability: { a: 'available', b: 'available' }, deltas: { ...first.deltas, a: { kind: 'unavailable', checkoutId: 'a' } } },
          changed,
        ],
      },
      ['a'],
    );

    expect(view.gaps.map(({ point }) => point.id)).toEqual([10]);
    expect(view.stops.map(({ point, from }) => [point.id, from])).toEqual([[13, 11]]);
  });

  it('preserves the preceding visible stop when later captures do not change selected checkouts', () => {
    const source = history();
    const view = projectHistory({ ...source, points: source.points.slice(0, 6) }, ['a']);

    expect(view.stops.map(({ point, from }) => [point.id, from])).toEqual([
      [11, 10],
      [13, 11],
      [14, 13],
    ]);
  });

  it('marks checkouts partial when no single prior capture represents both deltas', () => {
    const source = history();
    const [baseline, first, second, third] = source.points;
    const available = (checkoutId: string, files: number, incomplete = false) => ({ kind: 'available' as const, checkoutId, summary: counts(files), incomplete });
    const unavailable = (checkoutId: string) => ({ kind: 'unavailable' as const, checkoutId });
    const view = projectHistory(
      {
        ...source,
        points: [
          baseline,
          { ...first, availability: { a: 'unavailable', b: 'available' }, deltas: { a: unavailable('a'), b: available('b', 1) } },
          { ...second, availability: { a: 'available', b: 'unavailable' }, deltas: { a: available('a', 0, true), b: unavailable('b') } },
          { ...third, availability: { a: 'available', b: 'available' }, deltas: { a: available('a', 1), b: available('b', 1, true) } },
        ],
      },
      ['a', 'b'],
    );
    const stop = view.stops.at(-1)!;
    expect([stop.from, stop.point.id]).toEqual([11, 13]);
    expect(stop.summary.files).toBe(1);
    expect(stop.unknownDeltaRepoIds).toEqual(['a']);
    expect(stop.notComparableRepoIds).toEqual([]);
  });

  it('does not use an available capture whose predecessor state is unknown', () => {
    const source = history();
    const [baseline, first, second, third, fourth] = source.points;
    const available = (checkoutId: string, files: number, incomplete = false) => ({ kind: 'available' as const, checkoutId, summary: counts(files), incomplete });
    const unavailable = (checkoutId: string) => ({ kind: 'unavailable' as const, checkoutId });
    const view = projectHistory(
      {
        ...source,
        points: [
          baseline,
          { ...first, availability: { a: 'unavailable', b: 'available' }, deltas: { a: unavailable('a'), b: available('b', 1) } },
          { ...second, availability: { a: 'unavailable', b: 'available' }, deltas: { a: unavailable('a'), b: unavailable('b') } },
          { ...third, availability: { a: 'available', b: 'unavailable' }, deltas: { a: available('a', 0, true), b: unavailable('b') } },
          { ...fourth, availability: { a: 'available', b: 'available' }, deltas: { a: available('a', 1), b: available('b', 1, true) } },
        ],
      },
      ['a', 'b'],
    );
    const stop = view.stops.at(-1)!;
    expect([stop.from, stop.point.id]).toEqual([12, 14]);
    expect(stop.summary.files).toBe(1);
    expect(stop.unknownDeltaRepoIds).toEqual(['a']);
    expect(stop.notComparableRepoIds).toEqual([]);
  });

  it('excludes an available checkout when its earlier state is not its delta predecessor', () => {
    const source = history();
    const [baseline, first, second, third, fourth, fifth] = source.points;
    const available = (checkoutId: string, files: number, incomplete = false) => ({ kind: 'available' as const, checkoutId, summary: counts(files), incomplete });
    const unavailable = (checkoutId: string) => ({ kind: 'unavailable' as const, checkoutId });
    const view = projectHistory(
      {
        ...source,
        points: [
          baseline,
          { ...first, availability: { a: 'unavailable', b: 'available' }, deltas: { a: unavailable('a'), b: available('b', 1) } },
          { ...second, availability: { a: 'available', b: 'available' }, deltas: { a: available('a', 0, true), b: available('b', 0) } },
          { ...third, availability: { a: 'available', b: 'available' }, deltas: { a: available('a', 0), b: available('b', 0) } },
          { ...fourth, availability: { a: 'unavailable', b: 'available' }, deltas: { a: unavailable('a'), b: unavailable('b') } },
          { ...fifth, availability: { a: 'available', b: 'available' }, deltas: { a: available('a', 1, true), b: available('b', 1) } },
        ],
      },
      ['a', 'b'],
    );
    const stop = view.stops.at(-1)!;
    expect([stop.from, stop.point.id]).toEqual([12, 15]);
    expect(stop.summary.files).toBe(1);
    expect(stop.unknownDeltaRepoIds).toEqual(['b']);
    expect(stop.notComparableRepoIds).toEqual(['b']);
  });

  it('preserves the actual latest raw point and its distinct anchor', () => {
    const source = history();
    const view = projectHistory({ ...source, points: source.points.slice(0, 6) }, ['a', 'b']);

    expect(view.latest?.id).toBe(15);
    expect(view.latest?.anchor).toEqual({ kind: 'available', conversationId: 'child', entryId: 'unchanged', branch: 'current' });
    expect(view.stops.at(-1)?.point.id).toBe(14);
  });

  it('keeps an empty repository selection empty', () => {
    const view = projectHistory(history(), []);

    expect(view.stops).toEqual([]);
    expect(view.gaps).toEqual([]);
    expect(view.latest?.id).toBe(18);
  });
});
