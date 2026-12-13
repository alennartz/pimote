import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { obj, opt, str } from '@earendil-works/pi-schema';
import type { Static } from '@earendil-works/pi-schema';
import { parse } from 'csv-parse/sync';
import { MAX_LINE_POINTS } from '../../shared/dist/index.js';

const maxBytes = 1024 * 1024;
export const visualSource = obj({
  path: str({ minLength: 1, description: 'Absolute or workspace-relative path to a UTF-8 .csv with headers or .json array of objects, up to 1 MiB.' }),
  label: str({ minLength: 1, description: 'Column or key for labels.' }),
  value: str({ minLength: 1, description: 'Column or key for values.' }),
  delta: opt(str({ minLength: 1, description: 'Optional change column or key for metrics only.' })),
});

async function readSource(path: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maxBytes) {
      throw new Error('Use a regular CSV or JSON file no larger than 1 MiB.');
    }
    const stream = file.createReadStream({ autoClose: false, end: maxBytes, signal });
    const bytes = await buffer(stream);
    if (bytes.length > maxBytes) {
      throw new Error('Source exceeds 1 MiB.');
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } finally {
    await file.close();
  }
}

function rowsFrom(text: string, csv: boolean): Array<unknown> {
  if (csv) {
    return parse(text, {
      skip_empty_lines: true,
      to: MAX_LINE_POINTS + 1,
      columns: (headers: Array<string>) => {
        if (new Set(headers).size !== headers.length) {
          throw new Error('CSV column names must be unique.');
        }
        return headers;
      },
    });
  }
  const rows: unknown = JSON.parse(text);
  if (!Array.isArray(rows)) {
    throw new Error('Expected a JSON array of objects.');
  }
  return rows;
}

export async function readVisualItems(source: Static<typeof visualSource>, cwd: string, metrics: boolean, signal?: AbortSignal) {
  const path = resolve(cwd, source.path);
  const extension = extname(path).toLowerCase();
  if (extension !== '.csv' && extension !== '.json') {
    throw new Error('Use a .csv or .json file.');
  }
  const rows = rowsFrom(await readSource(path, signal), extension === '.csv');
  if (rows.length > MAX_LINE_POINTS) {
    throw new Error(`Source exceeds ${MAX_LINE_POINTS} rows. Aggregate or filter the data first.`);
  }
  return rows.map((row, index) => {
    function cell(key: string) {
      const value: unknown = row && typeof row === 'object' && !Array.isArray(row) ? Object.getOwnPropertyDescriptor(row, key)?.value : undefined;
      if (typeof value === 'number' && Number.isFinite(value)) {
        return value;
      }
      if (typeof value === 'string' && value.trim()) {
        return value.trim();
      }
      throw new Error(`Missing or invalid ${key} in data row ${index + 1}.`);
    }
    const label = String(cell(source.label));
    const raw = cell(source.value);
    const numeric = typeof raw === 'number' || /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(raw);
    const value = numeric && (!metrics || extension === '.csv') ? Number(raw) : raw;
    if (!metrics && !Number.isFinite(value)) {
      throw new Error(`Expected a numeric ${source.value} in data row ${index + 1}.`);
    }
    return source.delta === undefined ? { label, value } : { label, value, delta: String(cell(source.delta)) };
  });
}
