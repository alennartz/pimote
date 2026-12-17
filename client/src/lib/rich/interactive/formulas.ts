import { check, numeric, signature } from './arguments.js';
import type { Call } from './arguments.js';
import type { Expr } from './parser.js';

type Scalar = string | number | boolean | null;
export type Row = { [field: string]: Value };
export type Value = Scalar | Row | Array<Value>;

// Charge every occurrence, even aliases: [a, a] doubles the expanded size of a when rendered.
function charge(budget: { remaining: number }, value: Value, depth = 0): void {
  budget.remaining -= 1 + (typeof value === 'string' ? value.length / 16 : 0);
  check(budget.remaining >= 0 && depth <= 20, 'Formula evaluation limit exceeded');
  if (typeof value === 'number') {
    numeric(value);
  }
  if (typeof value === 'string') {
    check(value.length <= 4096, 'String too long');
  }
  if (Array.isArray(value)) {
    check(value.length <= 256, 'Too many list items');
    for (const item of value) {
      charge(budget, item, depth + 1);
    }
  } else if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      charge(budget, key, depth + 1);
      charge(budget, item, depth + 1);
    }
  }
}

function list(value: Value): Array<Value> {
  check(Array.isArray(value), 'Expected a list');
  return value;
}

function isRow(value: Value): value is Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function field(row: Value, name: string): Value {
  if (row === null) {
    return null;
  }
  check(isRow(row), `Expected a row for .${name}`);
  return Object.hasOwn(row, name) ? row[name] : null;
}

function scalar(value: Value): Scalar {
  check(value === null || typeof value !== 'object', 'Expected a scalar value');
  return value;
}

function identity(item: Value): Scalar {
  if (!isRow(item)) {
    return scalar(item);
  }
  const id = field(item, 'id');
  check(typeof id === 'string' || typeof id === 'number', 'Set operations need row IDs');
  return id;
}

function combine(name: 'containsAll' | 'overlaps' | 'union' | 'intersect' | 'except', a: Array<Value>, b: Array<Value>): Value {
  if (name === 'containsAll' || name === 'overlaps') {
    const keys = new Set(a.map(identity));
    const matches = (item: Value) => keys.has(identity(item));
    return name === 'containsAll' ? b.length > 0 && b.every(matches) : b.some(matches);
  }
  const seen = new Set<Scalar>();
  const right = new Set(b.map(identity));
  const candidates = name === 'union' ? [...a, ...b] : a;
  return candidates.filter((item) => {
    const key = identity(item);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return name === 'union' || (name === 'intersect' ? right.has(key) : !right.has(key));
  });
}

function compare(a: Value, b: Value): number {
  check((typeof a === 'number' && typeof b === 'number') || (typeof a === 'string' && typeof b === 'string'), 'Compare two numbers or two strings');
  return a === b ? 0 : a < b ? -1 : 1;
}

function unique(rows: Array<Row>, key: string, window?: Value): Array<Row> {
  const seen = new Map<Scalar, number>();
  const timed = window !== undefined;
  const duration = timed ? numeric(window) : 0;
  check(duration >= 0, 'Expected a nonnegative time window');
  const time = (row: Row) => numeric(field(row, 'time'));
  const ordered = timed ? rows.toSorted((a, b) => time(a) - time(b)) : rows;
  return ordered.filter((row) => {
    check(Object.hasOwn(row, key), `Missing ${key} for unique`);
    const value = scalar(row[key]);
    const now = timed ? time(row) : 0;
    const previous = seen.get(value);
    if (previous !== undefined && (!timed || now - previous < duration)) {
      return false;
    }
    seen.set(value, now);
    return true;
  });
}

function binary(op: Exclude<Extract<Expr, { kind: 'binary' }>['op'], '&&' | '||'>, a: Value, b: Value): Value {
  if (op === 'in') {
    const key = identity(a);
    return list(b).some((item) => identity(item) === key);
  }
  if (op === '==') {
    return scalar(a) === scalar(b);
  }
  if (op === '!=') {
    return scalar(a) !== scalar(b);
  }
  if (a === null || b === null) {
    return null;
  }
  switch (op) {
    case '<':
      return compare(a, b) < 0;
    case '<=':
      return compare(a, b) <= 0;
    case '>':
      return compare(a, b) > 0;
    case '>=':
      return compare(a, b) >= 0;
    case '+':
      return typeof a === 'string' && typeof b === 'string' ? a + b : numeric(a) + numeric(b);
    case '-':
      return numeric(a) - numeric(b);
    case '*':
      return numeric(a) * numeric(b);
    case '/':
      return numeric(a) / numeric(b);
  }
}

export function createEvaluator(env: ReadonlyMap<string, Value>) {
  const budget = { remaining: 200_000 };

  function evaluate(expr: Expr, row?: Row): Value {
    const result = compute(expr, row);
    charge(budget, result);
    return result;
  }

  function compute(expr: Expr, row?: Row): Value {
    switch (expr.kind) {
      case 'literal':
        return expr.value;
      case 'ref': {
        if (row && expr.name === 'row') {
          return row;
        }
        if (row && Object.hasOwn(row, expr.name)) {
          return row[expr.name];
        }
        const binding = env.get(expr.name);
        check(binding !== undefined || !!row, `Unknown binding: ${expr.name}`);
        return binding ?? null;
      }
      case 'field': {
        const source = evaluate(expr.expr, row);
        return Array.isArray(source) ? source.map((item) => field(item, expr.name)) : field(source, expr.name);
      }
      case 'array':
        check(expr.items.length <= 256, 'Too many list items');
        return expr.items.map((item) => evaluate(item, row));
      case 'object':
        return Object.fromEntries(Object.entries(expr.fields).map(([key, item]) => [key, evaluate(item, row)]));
      case 'unary': {
        const value = evaluate(expr.expr, row);
        if (expr.op === '!') {
          return !scalar(value);
        }
        if (value === null) {
          return null;
        }
        return expr.op === '-' ? -numeric(value) : numeric(value);
      }
      case 'binary': {
        const left = evaluate(expr.left, row);
        if (expr.op === '&&') {
          return Boolean(scalar(left)) && Boolean(scalar(evaluate(expr.right, row)));
        }
        if (expr.op === '||') {
          return Boolean(scalar(left)) || Boolean(scalar(evaluate(expr.right, row)));
        }
        return binary(expr.op, left, evaluate(expr.right, row));
      }
      case 'call':
        return call(expr, row);
    }
  }

  function call(expr: Call, row?: Row): Value {
    const { name, args } = expr;
    const arity = name === 'count' || name === 'sum' ? 1 : 2;
    signature(expr, arity, name === 'unique' || name === 'sort' ? 3 : arity);
    const first = evaluate(args[0], row);
    if (name === 'coalesce') {
      return first ?? evaluate(args[1], row);
    }
    const items = list(first);
    switch (name) {
      case 'count':
        return items.length;
      case 'sum': {
        let total = 0;
        for (const item of items) {
          if (item === null) {
            return null;
          }
          total = numeric(total + numeric(item));
        }
        return total;
      }
      case 'containsAll':
      case 'overlaps':
      case 'intersect':
      case 'union':
      case 'except':
        return combine(name, items, list(evaluate(args[1], row)));
      case 'filter':
      case 'map':
      case 'unique':
      case 'sort': {
        check(items.every(isRow), `${name} expects rows`);
        if (name === 'filter') {
          return items.filter((item) => Boolean(scalar(evaluate(args[1], item))));
        }
        if (name === 'map') {
          return items.map((item) => evaluate(args[1], item));
        }
        const key = args[1].kind === 'ref' ? args[1].name : evaluate(args[1], row);
        check(typeof key === 'string', `${name} expects a field name`);
        const option = args[2] && evaluate(args[2], row);
        if (name === 'unique') {
          return unique(items, key, option);
        }
        check(option === undefined || option === 'asc' || option === 'desc', 'Sort direction must be asc or desc');
        return items.toSorted((a, b) => {
          const x = field(a, key);
          const y = field(b, key);
          if (x === null || y === null) {
            return Number(x === null) - Number(y === null);
          }
          return compare(x, y) * (option === 'desc' ? -1 : 1);
        });
      }
      default:
        throw new Error(`Unknown formula: ${name}`);
    }
  }

  return evaluate;
}
