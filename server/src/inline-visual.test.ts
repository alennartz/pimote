import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { resolveVisual } from './inline-visual.js';

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'visual-'));
});
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

const source = { path: 'series.csv', label: 'time', value: 'p95' };

it('snapshots only the requested CSV columns in file order, with quoted labels and numeric values', async () => {
  const path = join(cwd, source.path);
  await writeFile(path, '\uFEFFtime,ignore,p95\r\n"Feb 2, noon",hidden,12.5\r\n"Feb 1, noon",hidden,0\r\n');
  const result = await resolveVisual({ type: 'line', title: 'Latency', unit: 'ms', source }, cwd);
  await rm(path);
  expect(result).toEqual({
    type: 'line',
    title: 'Latency',
    unit: 'ms',
    items: [
      { label: 'Feb 2, noon', value: 12.5 },
      { label: 'Feb 1, noon', value: 0 },
    ],
  });
});

it('maps an absolute JSON source to the same cards as inline data', async () => {
  const path = join(cwd, 'stats.json');
  await writeFile(
    path,
    JSON.stringify([
      { metric: 'Tests', count: 24, change: '+2' },
      { metric: 'Status', count: 'Passed', change: 'Stable' },
    ]),
  );
  const visual = await resolveVisual({ type: 'metrics', title: 'Build', source: { path, label: 'metric', value: 'count', delta: 'change' } }, cwd);
  expect(visual).toEqual(
    await resolveVisual(
      {
        type: 'metrics',
        title: 'Build',
        items: [
          { label: 'Tests', value: 24, delta: '+2' },
          { label: 'Status', value: 'Passed', delta: 'Stable' },
        ],
      },
      cwd,
    ),
  );
});

it('accepts longer series but never silently truncates them', async () => {
  const data = Array.from({ length: 512 }, (_, i) => `${i},${i * 2}`).join('\n');
  const path = join(cwd, source.path);
  await writeFile(path, `time,p95\n${data}`);
  const line = await resolveVisual({ type: 'line', title: 'Latency', source }, cwd);
  expect(line.items.at(-1)).toEqual({ label: '511', value: 1022 });
  await writeFile(path, `time,p95\n${data}\n512,1024`);
  await expect(resolveVisual({ type: 'line', title: 'Latency', source }, cwd)).rejects.toThrow(/512/);
});

it.each(['time,p95\na,', 'time,p95\na,not-a-number', 'time,p95,p95\na,1,2', 'time,p50\na,1'])('rejects ambiguous or invalid input: %s', async (csv) => {
  await writeFile(join(cwd, source.path), csv);
  await expect(resolveVisual({ type: 'bar', title: 'Latency', source }, cwd)).rejects.toThrow();
});

it('requires exactly one data input', async () => {
  await expect(resolveVisual({ type: 'metrics', title: 'Counts' }, cwd)).rejects.toThrow(/exactly one/);
  await expect(resolveVisual({ type: 'metrics', title: 'Counts', source, items: [{ label: 'A', value: 1 }] }, cwd)).rejects.toThrow(/exactly one/);
});
