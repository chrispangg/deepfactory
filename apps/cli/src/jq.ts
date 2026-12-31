/**
 * Small pure-TS jq subset for agent-friendly CLI filtering.
 * Supported: `.`, `.foo`, `.foo.bar`, `.[0]`, `.[]`, pipes `|`, literals,
 * `select(.field == "x")` / `!=` (and `<`, `<=`, `>`, `>=`, `and`, `or`),
 * array construction `[expr]`, and object construction `{id, status}` / `{id: .id}`.
 */

export class JqError extends Error {
  override readonly name = "JqError";
}

interface Token {
  kind: "dot" | "lbracket" | "rbracket" | "lbrace" | "rbrace" | "lparen" | "rparen" | "pipe" | "comma" | "colon" | "op" | "string" | "number" | "ident" | "eof";
  text: string;
  value?: unknown;
  pos: number;
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const push = (kind: Token["kind"], text: string, pos: number, value?: unknown) => {
    tokens.push({ kind, text, ...(value !== undefined ? { value } : {}), pos });
  };
  while (i < source.length) {
    const ch = source[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === ".") {
      push("dot", ch, i);
      i++;
      continue;
    }
    if (ch === "[") {
      push("lbracket", ch, i);
      i++;
      continue;
    }
    if (ch === "]") {
      push("rbracket", ch, i);
      i++;
      continue;
    }
    if (ch === "{") {
      push("lbrace", ch, i);
      i++;
      continue;
    }
    if (ch === "}") {
      push("rbrace", ch, i);
      i++;
      continue;
    }
    if (ch === "(") {
      push("lparen", ch, i);
      i++;
      continue;
    }
    if (ch === ")") {
      push("rparen", ch, i);
      i++;
      continue;
    }
    if (ch === "|") {
      push("pipe", ch, i);
      i++;
      continue;
    }
    if (ch === ",") {
      push("comma", ch, i);
      i++;
      continue;
    }
    if (ch === ":") {
      push("colon", ch, i);
      i++;
      continue;
    }
    if (ch === "=" && source[i + 1] === "=") {
      push("op", "==", i);
      i += 2;
      continue;
    }
    if (ch === "!" && source[i + 1] === "=") {
      push("op", "!=", i);
      i += 2;
      continue;
    }
    if (ch === "<" && source[i + 1] === "=") {
      push("op", "<=", i);
      i += 2;
      continue;
    }
    if (ch === ">" && source[i + 1] === "=") {
      push("op", ">=", i);
      i += 2;
      continue;
    }
    if (ch === "<" || ch === ">") {
      push("op", ch, i);
      i++;
      continue;
    }
    if (ch === '"') {
      const start = i;
      i++;
      let escaped = false;
      while (i < source.length) {
        const c = source[i]!;
        if (escaped) {
          escaped = false;
          i++;
          continue;
        }
        if (c === "\\") {
          escaped = true;
          i++;
          continue;
        }
        if (c === '"') break;
        i++;
      }
      if (source[i] !== '"') throw new JqError(`Unterminated string at position ${start}.`);
      const raw = source.slice(start, i + 1);
      i++;
      try {
        push("string", raw, start, JSON.parse(raw) as string);
      } catch {
        throw new JqError(`Invalid string literal at position ${start}.`);
      }
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "-" && /[0-9]/.test(source[i + 1] ?? ""))) {
      const match = /^-?\d+(?:\.\d+)?/.exec(source.slice(i))!;
      push("number", match[0], i, Number(match[0]));
      i += match[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const match = /^[A-Za-z_][A-Za-z0-9_-]*/.exec(source.slice(i))!;
      push("ident", match[0], i);
      i += match[0].length;
      continue;
    }
    throw new JqError(`Unexpected character '${ch}' at position ${i}.`);
  }
  tokens.push({ kind: "eof", text: "", pos: source.length });
  return tokens;
}

type Expr =
  | { kind: "literal"; value: unknown }
  | { kind: "identity" }
  | { kind: "field"; input: Expr; name: string }
  | { kind: "index"; input: Expr; index: number }
  | { kind: "iterate"; input: Expr }
  | { kind: "pipe"; left: Expr; right: Expr }
  | { kind: "array"; expr: Expr | null }
  | { kind: "object"; entries: Array<{ key: string; value: Expr }> }
  | { kind: "select"; condition: Condition };

type Condition =
  | { kind: "compare"; op: "==" | "!=" | "<" | "<=" | ">" | ">="; left: Expr; right: Expr }
  | { kind: "truthy"; value: Expr }
  | { kind: "not"; value: Condition }
  | { kind: "and" | "or"; left: Condition; right: Condition };

class Parser {
  private index = 0;

  constructor(private readonly tokens: Token[]) {}

  private peek(offset = 0): Token {
    return this.tokens[this.index + offset] ?? this.tokens[this.tokens.length - 1]!;
  }

  private consume(): Token {
    return this.tokens[this.index++]!;
  }

  private expect(kind: Token["kind"], text?: string): Token {
    const token = this.peek();
    if (token.kind !== kind || (text !== undefined && token.text !== text)) {
      throw new JqError(
        `Expected ${text ?? kind} at position ${token.pos}, found ${token.text ? `'${token.text}'` : "end of expression"}.`,
      );
    }
    return this.consume();
  }

  private isIdent(word: string): boolean {
    const token = this.peek();
    return token.kind === "ident" && token.text === word;
  }

  parse(): Expr {
    const expr = this.parsePipeline();
    if (this.peek().kind !== "eof") {
      const token = this.peek();
      throw new JqError(`Unexpected '${token.text}' at position ${token.pos}.`);
    }
    return expr;
  }

  private parsePipeline(): Expr {
    let left = this.parseTerm();
    while (this.peek().kind === "pipe") {
      this.consume();
      const right = this.parseTerm();
      left = { kind: "pipe", left, right };
    }
    return left;
  }

  private parseSelectors(base: Expr, allowIdent: boolean): Expr {
    let expr = base;
    let expectingAfterDot = allowIdent;
    for (;;) {
      if (this.peek().kind === "dot") {
        this.consume();
        expectingAfterDot = true;
        continue;
      }
      if (expectingAfterDot && this.peek().kind === "ident") {
        const name = this.consume().text;
        expr = { kind: "field", input: expr, name };
        expectingAfterDot = false;
        continue;
      }
      if (this.peek().kind === "lbracket") {
        this.consume();
        if (this.peek().kind === "rbracket") {
          this.consume();
          expr = { kind: "iterate", input: expr };
        } else if (this.peek().kind === "number") {
          const n = this.consume().value as number;
          this.expect("rbracket");
          expr = { kind: "index", input: expr, index: n };
        } else if (this.peek().kind === "string") {
          const name = this.consume().value as string;
          this.expect("rbracket");
          expr = { kind: "field", input: expr, name };
        } else {
          const token = this.peek();
          throw new JqError(`Expected a number or string inside [] at position ${token.pos}.`);
        }
        expectingAfterDot = false;
        continue;
      }
      return expr;
    }
  }

  private parseTerm(): Expr {
    if (this.peek().kind === "dot") {
      this.consume();
      return this.parseSelectors({ kind: "identity" }, true);
    }
    if (this.peek().kind === "lbrace") return this.parseSelectors(this.parseObject(), false);
    if (this.peek().kind === "lbracket") return this.parseSelectors(this.parseArray(), false);
    if (this.peek().kind === "lparen") {
      this.consume();
      const inner = this.parsePipeline();
      this.expect("rparen");
      return this.parseSelectors(inner, false);
    }
    if (this.peek().kind === "string") {
      const token = this.consume();
      return this.parseSelectors({ kind: "literal", value: token.value }, false);
    }
    if (this.peek().kind === "number") {
      const token = this.consume();
      return this.parseSelectors({ kind: "literal", value: token.value }, false);
    }
    if (this.peek().kind === "ident") {
      if (this.isIdent("select")) return this.parseSelect();
      if (this.isIdent("true")) {
        this.consume();
        return { kind: "literal", value: true };
      }
      if (this.isIdent("false")) {
        this.consume();
        return { kind: "literal", value: false };
      }
      if (this.isIdent("null")) {
        this.consume();
        return { kind: "literal", value: null };
      }
      const token = this.peek();
      throw new JqError(`Unexpected identifier '${token.text}' at position ${token.pos}.`);
    }
    const token = this.peek();
    throw new JqError(
      `Expected an expression at position ${token.pos}, found ${token.text ? `'${token.text}'` : "end of expression"}.`,
    );
  }

  private parseObject(): Expr {
    this.expect("lbrace");
    const entries: Array<{ key: string; value: Expr }> = [];
    while (this.peek().kind !== "rbrace") {
      if (this.peek().kind === "ident") {
        const key = this.consume().text;
        if (this.peek().kind === "colon") {
          this.consume();
          entries.push({ key, value: this.parsePipeline() });
        } else {
          entries.push({ key, value: { kind: "field", input: { kind: "identity" }, name: key } });
        }
      } else if (this.peek().kind === "string") {
        const key = this.consume().value as string;
        this.expect("colon");
        entries.push({ key, value: this.parsePipeline() });
      } else {
        const token = this.peek();
        throw new JqError(`Expected an object key at position ${token.pos}.`);
      }
      if (this.peek().kind === "comma") {
        this.consume();
        continue;
      }
      break;
    }
    this.expect("rbrace");
    return { kind: "object", entries };
  }

  private parseArray(): Expr {
    this.expect("lbracket");
    if (this.peek().kind === "rbracket") {
      this.consume();
      return { kind: "array", expr: null };
    }
    const expr = this.parsePipeline();
    this.expect("rbracket");
    return { kind: "array", expr };
  }

  private parseSelect(): Expr {
    this.expect("ident", "select");
    this.expect("lparen");
    const condition = this.parseOr();
    this.expect("rparen");
    return { kind: "select", condition };
  }

  private parseOr(): Condition {
    let left = this.parseAnd();
    while (this.isIdent("or")) {
      this.consume();
      left = { kind: "or", left, right: this.parseAnd() };
    }
    return left;
  }

  private parseAnd(): Condition {
    let left = this.parseComparison();
    while (this.isIdent("and")) {
      this.consume();
      left = { kind: "and", left, right: this.parseComparison() };
    }
    return left;
  }

  private parseComparison(): Condition {
    const left = this.parseTerm();
    if (this.peek().kind === "op") {
      const op = this.consume().text as "==" | "!=" | "<" | "<=" | ">" | ">=";
      const right = this.parseTerm();
      return { kind: "compare", op, left, right };
    }
    return { kind: "truthy", value: left };
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => deepEqual(item, b[index]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const ak = Object.keys(ao);
    const bk = Object.keys(bo);
    if (ak.length !== bk.length) return false;
    return ak.every((key) => Object.hasOwn(bo, key) && deepEqual(ao[key], bo[key]));
  }
  return false;
}

function compareValues(a: unknown, b: unknown, op: string): boolean {
  if (op === "==") return deepEqual(a, b);
  if (op === "!=") return !deepEqual(a, b);
  if ((typeof a === "number" && typeof b === "number") || (typeof a === "string" && typeof b === "string")) {
    if (op === "<") return a < b;
    if (op === "<=") return a <= b;
    if (op === ">") return a > b;
    if (op === ">=") return a >= b;
  }
  return false;
}

function evaluateExpr(expr: Expr, input: unknown): unknown[] {
  switch (expr.kind) {
    case "literal":
      return [expr.value];
    case "identity":
      return [input];
    case "field": {
      return evaluateExpr(expr.input, input).flatMap((value) => {
        if (value && typeof value === "object" && !Array.isArray(value)) {
          const record = value as Record<string, unknown>;
          return [Object.hasOwn(record, expr.name) ? record[expr.name] : null];
        }
        return [null];
      });
    }
    case "index": {
      return evaluateExpr(expr.input, input).flatMap((value) => {
        if (Array.isArray(value)) {
          const index = expr.index < 0 ? value.length + expr.index : expr.index;
          return [index >= 0 && index < value.length ? value[index] : null];
        }
        return [null];
      });
    }
    case "iterate": {
      return evaluateExpr(expr.input, input).flatMap((value) => {
        if (Array.isArray(value)) return value;
        if (value && typeof value === "object") return Object.values(value as Record<string, unknown>);
        return [];
      });
    }
    case "pipe": {
      return evaluateExpr(expr.left, input).flatMap((value) => evaluateExpr(expr.right, value));
    }
    case "array": {
      if (!expr.expr) return [[]];
      return [evaluateExpr(expr.expr, input)];
    }
    case "object": {
      const out: Record<string, unknown> = {};
      for (const entry of expr.entries) {
        const values = evaluateExpr(entry.value, input);
        out[entry.key] = values.length > 0 ? values[0] : null;
      }
      return [out];
    }
    case "select": {
      return evaluateCondition(expr.condition, input) ? [input] : [];
    }
  }
}

function truthy(value: unknown): boolean {
  return value !== false && value !== null && value !== undefined;
}

function evaluateCondition(condition: Condition, input: unknown): boolean {
  switch (condition.kind) {
    case "compare": {
      const left = evaluateExpr(condition.left, input);
      const right = evaluateExpr(condition.right, input);
      return compareValues(left[0] ?? null, right[0] ?? null, condition.op);
    }
    case "truthy":
      return evaluateExpr(condition.value, input).some(truthy);
    case "not":
      return !evaluateCondition(condition.value, input);
    case "and":
      return evaluateCondition(condition.left, input) && evaluateCondition(condition.right, input);
    case "or":
      return evaluateCondition(condition.left, input) || evaluateCondition(condition.right, input);
  }
}

export interface CompiledJq {
  readonly source: string;
  run(value: unknown): unknown[];
}

/** Compiles and validates a filter before any HTTP request is made. */
export function compileJq(source: string): CompiledJq {
  const trimmed = source.trim();
  if (!trimmed) throw new JqError("--jq needs a filter expression.");
  const parser = new Parser(tokenize(trimmed));
  const ast = parser.parse();
  return {
    source: trimmed,
    run(value: unknown) {
      return evaluateExpr(ast, value);
    },
  };
}
