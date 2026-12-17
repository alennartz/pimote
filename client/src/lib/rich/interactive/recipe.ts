import { check, label, rows, signature } from './arguments.js';
import type { Call, Read } from './arguments.js';
import { createEvaluator } from './formulas.js';
import type { Value } from './formulas.js';
import { input, inputs } from './inputs.js';
import { parseExpression, parseRecipe } from './parser.js';
import type { Expr, Statement } from './parser.js';
import type { Answer, Control, Row } from './types.js';

export type Answers = Record<string, Answer>;
type Alternative = { title: string; items: Array<string>; matches: boolean };
export type View =
  | { kind: 'control'; control: Control }
  | { kind: 'text'; text: string }
  | { kind: 'list'; title: string; rows: Array<Row> }
  | { kind: 'table'; columns: Array<string>; cells: Array<Array<string>> }
  | { kind: 'compare'; expected: Array<string>; alternatives: Array<Alternative> };
export type Interaction = { views: Array<View>; rowCount: number; answers: Answers; reply: string; replyTitle: string; replyId?: string; constraint?: string };

function display(value: Value): string {
  if (value === null) {
    return 'Unknown';
  }
  if (typeof value === 'boolean') {
    return value ? 'Yes' : 'No';
  }
  if (typeof value === 'number') {
    return String(Number(value.toPrecision(12)));
  }
  check(typeof value === 'string', 'Expected a single value');
  return value;
}

function summary(value: Value, control?: Control): string {
  if (Array.isArray(value)) {
    return value.length ? value.map((item) => summary(item, control)).join(', ') : 'None';
  }
  if (value && typeof value === 'object') {
    const estimate = control && 'estimate' in control ? control.estimate : undefined;
    const ambiguous = control && 'rows' in control && control.rows.some((r) => r.label === value.label && r.id !== value.id);
    const name = label(value.label) + (ambiguous ? ` [${label(value.id)}]` : '') + (estimate ? ` (${estimate}: ${display(value[estimate])})` : '');
    return Object.hasOwn(value, 'group') ? `${name} → ${value.group === null ? 'Unassigned' : display(value.group)}` : name;
  }
  return display(value);
}

function questionId(id?: Expr) {
  if (!id) {
    return;
  }
  check(id.kind === 'literal' && typeof id.value === 'string' && /^[a-z0-9][a-z0-9_.:-]{0,31}$/i.test(id.value), 'Expected a short reply ID');
  return id.value;
}

function response(call: Call, read: Read, controls: Map<string, Control>) {
  signature(call, 1, 2, ['id']);
  const [first, second] = call.args;
  const title = second ? label(read(first)) : first.kind === 'ref' ? first.name : 'Answer';
  // The composer interprets leading slash and bang as commands, not conversation.
  const prefix = /^[a-z0-9]/i.test(title) ? '' : 'Answer: ';
  const arg = second ?? first;
  const control = arg.kind === 'ref' ? controls.get(arg.name) : undefined;
  const line = `${prefix}${title}: ${summary(read(arg), control)}`;
  return { id: questionId(call.named.id), title: second ? title : control?.title || title, line };
}

function chipTitle(label: string) {
  const chars = Array.from(label.replaceAll(/\s+/g, ' '));
  return chars.length > 48 ? chars.slice(0, 47).join('') + '…' : chars.join('');
}

function presentation(call: Call, read: Read): View {
  const { name, args } = call;
  const [first, second] = args;
  switch (name) {
    case 'text': {
      signature(call, 1, 1);
      // Only parse template expressions from the authored literal, never interpolated input.
      const text =
        first.kind === 'literal' && typeof first.value === 'string'
          ? first.value.replaceAll(/\{([^{}]+)\}/g, (_, formula: string) => summary(read(parseExpression(formula))))
          : summary(read(first));
      check(text.length <= 4096, 'Too much text');
      return { kind: name, text };
    }
    case 'list': {
      signature(call, 1, 2);
      return { kind: name, title: second ? label(read(second)) : '', rows: rows(read(first)) };
    }
    case 'table': {
      signature(call, 2, 9);
      const columns = args.slice(1).map((arg) => (arg.kind === 'ref' ? arg.name : label(read(arg))));
      const table = read(first);
      check(Array.isArray(table) && table.length <= 100, 'Expected at most 100 records');
      const cells = table.map((row) => {
        check(row && typeof row === 'object' && !Array.isArray(row), 'Expected records');
        return columns.map((key) => display(Object.hasOwn(row, key) ? row[key] : null));
      });
      return { kind: name, columns, cells };
    }
    case 'compare': {
      signature(call, 3, 17);
      check(args.length % 2 === 1, 'Supply a label for each comparison');
      const sequence = (arg: Expr) => {
        const items = read(arg);
        check(Array.isArray(items) && items.length <= 100, 'Expected a sequence');
        return items;
      };
      const expected = sequence(first);
      const alternatives: Array<Alternative> = [];
      for (let i = 1; i < args.length; i += 2) {
        const actual = sequence(args[i + 1]);
        const matches = expected.length === actual.length && actual.every((value, index) => value === expected[index]);
        alternatives.push({ title: label(read(args[i])), items: actual.map(display), matches });
      }
      return { kind: name, expected: expected.map(display), alternatives };
    }
    default:
      throw new Error(`Unknown view: ${name}`);
  }
}

export function evaluate(statements: Array<Statement>, previous: Answers = {}): Interaction {
  const env = new Map<string, Value>();
  const read = createEvaluator(env);
  const answers: Answers = {};
  Object.setPrototypeOf(answers, null);
  const views: Array<View> = [];
  const lines: Array<string> = [];
  let replyTitle = '';
  let replyId: string | undefined;
  const controls = new Map<string, Control>();
  let constraint: string | undefined;
  let rowCount = 0;
  for (const { name, expr } of statements) {
    if (!name) {
      check(expr.kind === 'call', 'Expected an output');
      if (expr.name === 'reply') {
        const { id, title, line } = response(expr, read, controls);
        check(!id || !replyId || replyId === id, 'Use one reply ID per block');
        replyId ??= id;
        replyTitle ||= chipTitle(title);
        lines.push(line);
      } else {
        const view = presentation(expr, read);
        if (view.kind === 'table') {
          rowCount += view.cells.length * view.columns.length;
        }
        if (view.kind === 'list') {
          rowCount += view.rows.length;
        }
        if (view.kind === 'compare') {
          rowCount += view.expected.length + view.alternatives.reduce((n, item) => n + item.items.length, 0);
        }
        views.push(view);
      }
    } else {
      check(!env.has(name), `Duplicate name: ${name}`);
      if (expr.kind === 'call' && inputs.has(expr.name)) {
        const { control, result } = input(name, expr, read, Object.hasOwn(previous, name) ? previous[name] : undefined);
        views.push({ kind: 'control', control });
        answers[name] = control.value;
        controls.set(name, control);
        env.set(name, result);
        if ('rows' in control) {
          rowCount += control.rows.length * (control.kind === 'group' ? 1 + control.groups.length : 1);
          if (control.kind === 'splice') {
            rowCount += control.options.length;
          }
        }
        if (control.kind === 'pick' && (control.value.ids?.length ?? 0) < control.min) {
          constraint ??= `${control.title}: choose at least ${control.min}.`;
        }
      } else {
        env.set(name, read(expr));
      }
    }
    check(views.length <= 32 && rowCount <= 400, 'Too many elements');
  }
  check(Object.keys(answers).length > 0, 'Expected at least one control');
  const reply = lines.join('\n');
  check(reply.length <= 8192, 'Reply too long');
  return { views, rowCount, answers, reply, replyTitle, replyId, constraint };
}

export function runRecipe(source: string, previous?: Answers): Interaction {
  return evaluate(parseRecipe(source), previous);
}
