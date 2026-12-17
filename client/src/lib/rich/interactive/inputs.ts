import { boolean, check, distinct, label, numeric, rows, signature } from './arguments.js';
import type { Call, Read } from './arguments.js';
import type { Value } from './formulas.js';
import type { Answer, Control, Row } from './types.js';

export const inputs = new Set(['pick', 'order', 'group', 'splice', 'range', 'check', 'input']);

type Input = { control: Control; result: Value };

function restoreOrder(items: Array<Row>, previous?: Answer) {
  const visible = new Map(items.map((r) => [r.id, r]));
  const removed = previous?.removed ?? [];
  check(removed.length <= 100, 'Too many hidden items');
  for (const id of removed) {
    visible.delete(id);
  }
  const ordered: Array<Row> = [];
  for (const id of previous?.ids ?? []) {
    const row = visible.get(id);
    if (row) {
      ordered.push(row);
      visible.delete(id);
    }
  }
  return { removed, rows: ordered.concat([...visible.values()]) };
}

function collection(name: string, call: Call, read: Read, previous?: Answer): Input {
  const { name: kind, named, args } = call;
  check(kind === 'pick' || kind === 'order' || kind === 'group', 'Unknown selection control');
  const required = kind === 'group' ? 2 : 1;
  const options = ['custom', 'estimate'];
  if (kind === 'pick') {
    options.push('initial', 'style', 'min', 'max');
  }
  signature(call, required, required + 1, options);
  const title = args[required] ? label(read(args[required])) : name;
  const source = read(args[0]);
  const base = rows(source);
  const estimate = named.estimate ? label(read(named.estimate)) : undefined;
  const custom = named.custom
    ? boolean(read(named.custom))
    : estimate !== undefined ||
      (Array.isArray(source) && (source.length > 0 || !!previous?.added?.length || args[0].kind === 'array') && source.every((item) => typeof item === 'string'));
  if (estimate) {
    check(/^[a-zA-Z]\w*$/.test(estimate) && !['id', 'label', 'detail', 'group', 'constructor', 'prototype'].includes(estimate), 'Invalid estimate field');
  }
  if (custom) {
    for (const row of base) {
      check(
        Object.keys(row).every((key) => key === 'id' || key === 'label' || key === 'detail' || key === estimate),
        'New items must not require additional data',
      );
      if (estimate) {
        check(typeof row[estimate] === 'number' || row[estimate] === null, `Missing numeric ${estimate}`);
      }
    }
  }
  const added = custom ? (previous?.added ?? []) : [];
  const items = distinct([...base, ...added]);
  const min = named.min ? numeric(read(named.min)) : 0;
  const max = named.max ? numeric(read(named.max)) : 100;
  check(Number.isInteger(min) && Number.isInteger(max) && min >= 0 && min <= max && max > 0 && max <= 100, 'Invalid selection limits');
  const requested = named.style ? read(named.style) : 'checklist';
  // Earlier transcripts used chips for compact picks.
  const style = requested === 'chips' ? 'cards' : requested;
  check(style === 'cards' || style === 'checklist', 'Unknown pick style');
  const groups: Array<string> = [];
  const value: Answer = { added };
  const control: Control = { name, title, kind, rows: items, value, min, max, style, custom, estimate, groups };
  if (kind === 'order') {
    const ordered = restoreOrder(items, previous);
    value.removed = ordered.removed;
    control.rows = ordered.rows;
    value.ids = ordered.rows.map((r) => r.id);
    return { control, result: ordered.rows };
  }
  if (kind === 'group') {
    const names = read(args[1]);
    check(Array.isArray(names) && names.length > 0 && names.length <= 20, 'Use 1–20 groups');
    groups.push(...names.map(label));
    check(new Set(groups).size === groups.length, 'Group names must be unique');
    const assignments: Record<string, string> = {};
    Object.setPrototypeOf(assignments, null);
    value.ids = items.map((r) => r.id);
    value.groups = assignments;
    const result = items.map((row) => {
      const group = previous?.groups?.[row.id];
      if (group && groups.includes(group)) {
        assignments[row.id] = group;
      }
      return { ...row, group: assignments[row.id] ?? null };
    });
    return { control, result };
  }

  const initial = named.initial ? read(named.initial) : 'none';
  check(initial === 'all' || initial === 'none' || (Array.isArray(initial) && initial.every((x) => typeof x === 'string')), 'Expected initial: "all", "none" or IDs');
  // Never implicitly select newly eligible work after a user narrows an earlier choice.
  const ids = previous?.ids ?? (initial === 'all' ? items.map((r) => r.id) : initial === 'none' ? [] : initial);
  const selected = items.filter((r) => ids.includes(r.id)).slice(0, max);
  value.ids = selected.map((r) => r.id);
  return { control, result: selected };
}

export function input(name: string, call: Call, read: Read, previous?: Answer): Input {
  const { name: kind, args, named } = call;
  switch (kind) {
    case 'splice': {
      signature(call, 2, 3);
      const base = rows(read(args[0]));
      const options = rows(read(args[1]));
      for (const row of distinct([...base, ...options])) {
        numeric(row.time);
      }
      const selected = options.find((r) => r.id === previous?.value);
      const result = (selected ? [...base, selected] : [...base]).sort((a, b) => Number(a.time) - Number(b.time));
      return { control: { name, kind, title: args[2] ? label(read(args[2])) : name, rows: base, options, value: { value: selected?.id ?? '' } }, result };
    }
    case 'range': {
      signature(call, 3, 4, ['step', 'unit']);
      const [min, max, initial] = args.slice(0, 3).map((arg) => numeric(read(arg)));
      const step = named.step ? numeric(read(named.step)) : 1;
      check(min < max && initial >= min && initial <= max && step > 0 && (max - min) / step <= 1e6, 'Invalid range');
      const unit = named.unit ? label(read(named.unit)) : '';
      const ticks = Math.round((numeric(previous?.value ?? initial) - min) / step);
      const last = Math.floor((max - min) / step + 1e-9);
      const result = Number((min + Math.max(0, Math.min(last, ticks)) * step).toPrecision(15));
      return { control: { name, kind, title: args[3] ? label(read(args[3])) : name, min, max, step, unit, value: { value: result } }, result };
    }
    case 'check': {
      signature(call, 1, 2);
      const initial = args[1] ? boolean(read(args[1])) : false;
      const result = boolean(previous?.value ?? initial);
      return { control: { name, kind, title: label(read(args[0])), value: { value: result } }, result };
    }
    case 'input': {
      signature(call, 1, 1, ['placeholder', 'multiline']);
      const result = previous?.value ?? '';
      check(typeof result === 'string' && result.length <= 2000, 'Invalid text input');
      const placeholder = named.placeholder ? label(read(named.placeholder)) : '';
      const multiline = named.multiline ? boolean(read(named.multiline)) : false;
      return { control: { name, kind, title: label(read(args[0])), value: { value: result }, placeholder, multiline }, result };
    }
    default:
      return collection(name, call, read, previous);
  }
}
