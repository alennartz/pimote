import type { Expr } from './parser.js';
import type { Value } from './formulas.js';
import type { Row } from './types.js';

export type Call = Extract<Expr, { kind: 'call' }>;
export type Read = (expr: Expr) => Value;

export function check(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

export function signature(call: Call, min: number, max: number, options: Array<string> = []) {
  check(call.args.length >= min && call.args.length <= max, `Unexpected argument count for ${call.name}`);
  for (const key of Object.keys(call.named)) {
    check(options.includes(key), `Unknown option ${key} for ${call.name}`);
  }
}

export function label(value: unknown): string {
  check(typeof value === 'string' && value.trim() && value.length <= 200 && !/[\r\n]/.test(value), 'Expected a short label');
  return value.trim();
}

export function numeric(value: unknown): number {
  check(typeof value === 'number' && Math.abs(value) <= Number.MAX_SAFE_INTEGER, 'Expected a number in the safe range');
  return value;
}

export function boolean(value: unknown): boolean {
  check(typeof value === 'boolean', 'Expected true or false');
  return value;
}

export function distinct(rows: Array<Row>) {
  check(rows.length <= 100 && new Set(rows.map((row) => row.id)).size === rows.length, 'Use at most 100 rows with distinct IDs');
  return rows;
}

export function rows(value: Value): Array<Row> {
  check(Array.isArray(value), 'Expected a collection of items');
  return distinct(
    value.map((item) => {
      if (typeof item === 'string') {
        return { id: label(item), label: label(item) };
      }
      check(item && typeof item === 'object' && !Array.isArray(item), 'Expected a string or record');
      const row: Row = { ...item, id: label(item.id), label: label(item.label) };
      if (item.detail !== undefined) {
        row.detail = label(item.detail);
      }
      return row;
    }),
  );
}
