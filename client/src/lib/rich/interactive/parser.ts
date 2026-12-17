const precedence = { '||': 1, '&&': 2, '==': 3, '!=': 3, in: 3, '<': 4, '<=': 4, '>': 4, '>=': 4, '+': 5, '-': 5, '*': 6, '/': 6 };
const maxDepth = 32;

export type Statement = { name?: string; expr: Expr };
export type Expr =
  | { kind: 'literal'; value: string | number | boolean | null }
  | { kind: 'ref'; name: string }
  | { kind: 'field'; expr: Expr; name: string }
  | { kind: 'call'; name: string; args: Array<Expr>; named: Record<string, Expr> }
  | { kind: 'array'; items: Array<Expr> }
  | { kind: 'object'; fields: Record<string, Expr> }
  | { kind: 'unary'; op: '!' | '-' | '+'; expr: Expr }
  | { kind: 'binary'; op: keyof typeof precedence; left: Expr; right: Expr };

function tokens(source: string): Array<string> {
  if (source.length > 32_768) {
    throw new SyntaxError('Recipe too long');
  }
  const token = /[ \t]+|\r\n?|\n|[A-Za-z_]\w*|(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[!=<>]=|&&|\|\||[()[\]{},:.+*/!=<>-]/y;
  const result: Array<string> = [];
  let nesting = 0;
  while (token.lastIndex < source.length) {
    const offset = token.lastIndex;
    const match = token.exec(source);
    if (!match) {
      throw new SyntaxError(`Unexpected character at ${offset}`);
    }
    const raw = match[0];
    if (/^[ \t]/.test(raw)) {
      continue;
    }
    if (/^[\r\n]/.test(raw)) {
      if (!nesting && result.length && result.at(-1) !== '\n') {
        result.push('\n');
      }
      continue;
    }
    if ('([{'.includes(raw)) {
      nesting++;
    }
    if (')]}'.includes(raw)) {
      nesting--;
    }
    if (result.length >= 8192) {
      throw new SyntaxError('Too many tokens');
    }
    result.push(raw);
  }
  return result;
}

function quoted(raw: string): boolean {
  return raw.startsWith('"') || raw.startsWith("'");
}

function stringValue(raw: string): string {
  if (raw.startsWith("'")) {
    const inner = raw.slice(1, -1).replaceAll(/\\.|"/g, (part) => (part === String.raw`\'` ? "'" : part === '"' ? String.raw`\"` : part));
    return String(JSON.parse(`"${inner}"`));
  }
  return String(JSON.parse(raw));
}

function isOperator(raw: string): raw is keyof typeof precedence {
  return Object.hasOwn(precedence, raw);
}

function safeName(name: string): string {
  if (name === '__proto__' || name === 'prototype' || name === 'constructor') {
    throw new SyntaxError('Reserved name');
  }
  return name;
}

// Long left-associative chains and projections grow the tree without recursing in the parser.
function checkTree(expr: Expr, depth = 1): void {
  if (depth > maxDepth) {
    throw new SyntaxError('Expression too deep');
  }
  const visit = (child: Expr) => checkTree(child, depth + 1);
  switch (expr.kind) {
    case 'literal':
    case 'ref':
      break;
    case 'binary':
      visit(expr.left);
      visit(expr.right);
      break;
    case 'unary':
    case 'field':
      visit(expr.expr);
      break;
    case 'call':
      expr.args.forEach(visit);
      Object.values(expr.named).forEach(visit);
      break;
    case 'object':
      Object.values(expr.fields).forEach(visit);
      break;
    case 'array':
      expr.items.forEach(visit);
  }
}

class Parser {
  private index = 0;
  private readonly input: Array<string>;

  constructor(source: string) {
    this.input = tokens(source);
  }

  private peek(ahead = 0): string {
    return this.input[this.index + ahead] ?? '';
  }

  private take(raw: string): boolean {
    if (this.peek() !== raw) {
      return false;
    }
    this.index++;
    return true;
  }

  private expect(raw: string): void {
    if (!this.take(raw)) {
      throw new SyntaxError(`Expected ${raw} at token ${this.index + 1}`);
    }
  }

  private identifier(): string {
    const raw = this.peek();
    if (!/^[A-Za-z_]/.test(raw)) {
      throw new SyntaxError(`Expected name at token ${this.index + 1}`);
    }
    this.index++;
    return safeName(raw);
  }

  private list(end: string, depth: number) {
    const args: Array<Expr> = [];
    const named: Record<string, Expr> = {};
    Object.setPrototypeOf(named, null);
    let hasNamed = false;
    while (!this.take(end)) {
      if (end === '}' || (end === ')' && this.peek(1) === ':')) {
        const key = end === '}' && quoted(this.peek()) ? safeName(stringValue(this.input[this.index++])) : this.identifier();
        this.expect(':');
        if (Object.hasOwn(named, key)) {
          throw new SyntaxError('Duplicate key');
        }
        named[key] = this.expression(depth);
        hasNamed = true;
      } else {
        if (hasNamed) {
          throw new SyntaxError('Expected a named argument');
        }
        args.push(this.expression(depth));
      }
      if (this.peek() !== end) {
        this.expect(',');
      }
    }
    return { args, named };
  }

  private atom(depth: number): Expr {
    const raw = this.peek();
    if (raw === '!' || raw === '-' || raw === '+') {
      this.index++;
      return { kind: 'unary', op: raw, expr: this.expression(depth, 7) };
    }
    if (this.take('(')) {
      const inner = this.expression(depth);
      this.expect(')');
      return inner;
    }
    if (this.take('[')) {
      return { kind: 'array', items: this.list(']', depth).args };
    }
    if (this.take('{')) {
      return { kind: 'object', fields: this.list('}', depth).named };
    }
    if (quoted(raw)) {
      this.index++;
      return { kind: 'literal', value: stringValue(raw) };
    }
    if (/^\d/.test(raw)) {
      this.index++;
      const value = Number(raw);
      if (!Number.isFinite(value)) {
        throw new SyntaxError('Number out of range');
      }
      return { kind: 'literal', value };
    }
    if (this.take('true')) {
      return { kind: 'literal', value: true };
    }
    if (this.take('false')) {
      return { kind: 'literal', value: false };
    }
    if (this.take('null')) {
      return { kind: 'literal', value: null };
    }
    const name = this.identifier();
    if (name === 'in') {
      throw new SyntaxError('Expected expression');
    }
    return this.take('(') ? { kind: 'call', name, ...this.list(')', depth) } : { kind: 'ref', name };
  }

  private expression(depth: number, min = 1): Expr {
    if (depth > maxDepth) {
      throw new SyntaxError('Expression too deep');
    }
    let left = this.atom(depth + 1);
    while (this.take('.')) {
      left = { kind: 'field', expr: left, name: this.identifier() };
    }
    while (true) {
      const op = this.peek();
      if (!isOperator(op) || precedence[op] < min) {
        return left;
      }
      this.index++;
      left = { kind: 'binary', op, left, right: this.expression(depth + 1, precedence[op] + 1) };
    }
  }

  recipe(): Array<Statement> {
    const statements: Array<Statement> = [];
    while (this.peek()) {
      if (statements.length >= 64) {
        throw new SyntaxError('Too many statements');
      }
      const name = this.peek(1) === '=' ? this.identifier() : undefined;
      if (name) {
        if (['true', 'false', 'null', 'in'].includes(name)) {
          throw new SyntaxError('Reserved name');
        }
        this.expect('=');
      }
      const expr = this.expression(1);
      checkTree(expr);
      statements.push(name ? { name, expr } : { expr });
      if (this.peek() && !this.take('\n')) {
        throw new SyntaxError(`Expected end of statement at token ${this.index + 1}`);
      }
    }
    return statements;
  }
}

export function parseRecipe(source: string): Array<Statement> {
  return new Parser(source).recipe();
}

export function parseExpression(source: string): Expr {
  const statements = parseRecipe(source);
  if (statements.length !== 1 || statements[0].name) {
    throw new SyntaxError('Expected a single expression');
  }
  return statements[0].expr;
}
