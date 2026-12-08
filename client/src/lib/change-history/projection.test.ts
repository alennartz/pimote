import { describe, expect, it } from 'vitest';
import { projectHistory } from './projection.js';
import { history } from './fixtures.test-support.js';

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

  it('preserves the actual latest raw point and its distinct anchor', () => {
    const source = history();
    const view = projectHistory({ ...source, points: source.points.slice(0, 6) }, ['a', 'b']);

    expect(view.latest?.id).toBe(15);
    expect(view.latest?.anchor).toEqual({ kind: 'available', sessionId: 'child', entryId: 'unchanged', branch: 'current' });
    expect(view.stops.at(-1)?.point.id).toBe(14);
  });

  it('keeps an empty repository selection empty', () => {
    const view = projectHistory(history(), []);

    expect(view.stops).toEqual([]);
    expect(view.gaps).toEqual([]);
    expect(view.latest?.id).toBe(18);
  });
});
