// @vitest-environment jsdom
import { tick } from 'svelte';
import { describe, expect, it } from 'vitest';
import { mountComparison, mountMap, mountTimeline } from './cards.js';

describe('native Markdown cards', () => {
  it('preserves timeline order and displays untrusted prose as text', () => {
    const host = document.createElement('div');
    const view = mountTimeline(
      host,
      JSON.stringify({
        title: 'Roadmap',
        events: [
          { date: 'Now', title: 'Review', description: '<img src="https://example.org">' },
          { date: 'Later', title: 'Ship' },
        ],
      }),
    );
    expect(host.querySelector('figcaption')?.textContent).toBe('Roadmap');
    const events = host.querySelectorAll('li');
    expect(events[0].textContent).toContain('<img src=');
    expect(events[1].textContent).toContain('Ship');
    expect(host.querySelector('img')).toBeNull();
    view?.dispose();
    expect(host.textContent).toBe('');
  });

  it('associates comparison cells with row and column headers and keeps false and zero', () => {
    const host = document.createElement('div');
    const view = mountComparison(
      host,
      JSON.stringify({
        columns: ['Basic', 'Plus'],
        rows: [
          { label: 'Cost', values: [0, '$5'] },
          { label: 'Sync', values: [false, true] },
        ],
      }),
    );
    const table = host.querySelector('table')!;
    expect(Array.from(table.querySelectorAll('th[scope=col]'), (cell) => cell.textContent)).toEqual(['Basic', 'Plus']);
    expect(Array.from(table.tBodies[0].rows, (row) => Array.from(row.cells, (cell) => cell.textContent))).toEqual([
      ['Cost', '0', '$5'],
      ['Sync', 'No', 'Yes'],
    ]);
    view?.dispose();
  });

  it('plots both hemispheres locally and lets the reader highlight a location', async () => {
    const host = document.createElement('div');
    const view = mountMap(
      host,
      JSON.stringify({
        markers: [
          { label: 'Sydney', lat: -34, lon: 151 },
          { label: 'London', lat: 51.5, lon: -0.1 },
        ],
      }),
    );
    expect(host.querySelector('[href], [src], image, iframe')).toBeNull();
    const pins = host.querySelectorAll('svg g:has(title)');
    expect(pins[0].getAttribute('transform')).toBe('translate(151 34)');
    expect(pins[1].getAttribute('transform')).toBe('translate(-0.1 -51.5)');
    const buttons = host.querySelectorAll('button');
    expect(buttons[0].textContent).toContain('Sydney');
    buttons[0].click();
    await tick();
    expect(buttons[0].getAttribute('aria-pressed')).toBe('true');
    buttons[1].click();
    await tick();
    expect(buttons[0].getAttribute('aria-pressed')).toBe('false');
    expect(buttons[1].getAttribute('aria-pressed')).toBe('true');
    view?.dispose();
  });

  it('leaves malformed, incomplete and out-of-range fences untouched for fallback', () => {
    const host = document.createElement('div');
    host.textContent = 'fallback';
    expect(mountTimeline(host, '{')).toBeUndefined();
    expect(mountTimeline(host, '{"events":[{"date":" ","title":"Ship"}]}')).toBeUndefined();
    expect(mountComparison(host, '{"columns":["A","B"],"rows":[{"label":"Cost","values":[1]}]}')).toBeUndefined();
    expect(mountMap(host, '{"markers":[]}')).toBeUndefined();
    expect(mountMap(host, '{"markers":[{"label":"A","lat":91,"lon":0}]}')).toBeUndefined();
    expect(mountMap(host, '{"markers":[{"label":"B","lat":0,"lon":-181}]}')).toBeUndefined();
    expect(host.textContent).toBe('fallback');
  });
});
