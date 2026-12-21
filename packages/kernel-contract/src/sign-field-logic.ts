// SPDX-License-Identifier: AGPL-3.0-only
// Shared pure AST formula parser, conditional visibility evaluator, graph validator,
// and formatting helpers for eSign Slice 7b-2 (#5695).
// Runs identically in browser (apps/app), kernel HTTP edge (apps/kernel), and sign module (modules/sign).
import { z } from 'zod';

export const SIGN_FIELD_KEY_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
export const SIGN_NUMERIC_VALUE_PATTERN = /^-?[0-9]+(?:\.[0-9]+)?$/;
export const SIGN_NUMERIC_MAX_LENGTH = 64;
const SIGN_FORMULA_MAX_ABS = '1000000000000000000000';
export const SIGN_FORMULA_EXPRESSION_MAX = 300;
export const SIGN_FORMULA_MAX_AST_NODES = 64;
export const SIGN_FORMULA_MAX_AST_DEPTH = 16;
export const SIGN_CONDITION_RULES_MAX = 10;
export const SIGN_CONDITION_VALUE_MAX = 200;

export const SIGN_CONDITION_MODES = ['all', 'any'] as const;
export type SignConditionMode = (typeof SIGN_CONDITION_MODES)[number];

export const SIGN_CONDITION_OPS = [
  'equals',
  'not_equals',
  'is_checked',
  'is_unchecked',
  'is_filled',
  'is_empty',
  'gt',
  'gte',
  'lt',
  'lte',
] as const;
export type SignConditionOp = (typeof SIGN_CONDITION_OPS)[number];

export const SIGN_FORMULA_DECIMALS = [0, 1, 2, 3, 4] as const;
export type SignFormulaDecimals = (typeof SIGN_FORMULA_DECIMALS)[number];

export const SIGN_FORMULA_CURRENCIES = ['VND', 'USD', 'none'] as const;
export type SignFormulaCurrency = (typeof SIGN_FORMULA_CURRENCIES)[number];

export const SIGN_UNCONDITIONAL_FIELD_TYPES: ReadonlySet<string> = new Set([
  'signature',
  'stamp',
  'initials',
]);

const SIGN_RESERVED_FIELD_KEYS: ReadonlySet<string> = new Set([
  'round',
  'min',
  'max',
  'sum',
  'if',
  'vat',
]);

export function isReservedSignFieldKey(key: string): boolean {
  return SIGN_RESERVED_FIELD_KEYS.has(key.toLowerCase());
}

export function isValidSignFieldKey(key: string): boolean {
  return SIGN_FIELD_KEY_PATTERN.test(key) && !isReservedSignFieldKey(key);
}

export interface SignDecimalLike<D = unknown> {
  plus(other: D | string | number): D;
  minus(other: D | string | number): D;
  times(other: D | string | number): D;
  div(other: D | string | number): D;
  cmp(other: D | string | number): number;
  abs(): D;
  isZero(): boolean;
  isFinite(): boolean;
  toDecimalPlaces(dp: number, rm?: number): D;
  toFixed(dp?: number): string;
}

export interface SignDecimalCtor<D extends SignDecimalLike<D>> {
  new (value: string | number): D;
  readonly ROUND_HALF_UP?: number;
}

export const zSignFieldKey = z
  .string()
  .regex(SIGN_FIELD_KEY_PATTERN, 'fieldKey must start with a-z and contain only a-z, 0-9, _ (max 64 chars)')
  .refine((val) => !isReservedSignFieldKey(val), 'fieldKey cannot be a reserved formula function name');

export const zSignConditionMode = z.enum(SIGN_CONDITION_MODES);
export const zSignConditionOp = z.enum(SIGN_CONDITION_OPS);
export const zSignFormulaDecimals = z.union([
  z.literal(0),
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
]);
export const zSignFormulaCurrency = z.enum(SIGN_FORMULA_CURRENCIES);

export const zSignFieldConditionRule = z
  .strictObject({
    fieldKey: zSignFieldKey,
    op: zSignConditionOp,
    value: z.string().max(SIGN_CONDITION_VALUE_MAX).optional(),
  })
  .superRefine((rule, ctx) => {
    if (rule.op === 'gt' || rule.op === 'gte' || rule.op === 'lt' || rule.op === 'lte') {
      const trimmed = (rule.value ?? '').trim();
      if (!SIGN_NUMERIC_VALUE_PATTERN.test(trimmed)) {
        ctx.addIssue({
          code: 'custom',
          path: ['value'],
          message: `Operator "${rule.op}" requires a valid decimal number value`,
        });
      }
    } else if (rule.op === 'equals' || rule.op === 'not_equals') {
      if (rule.value === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['value'],
          message: `Operator "${rule.op}" requires a value`,
        });
      }
    }
  });

export type SignFieldConditionRule = z.infer<typeof zSignFieldConditionRule>;

export const zSignFieldCondition = z.strictObject({
  mode: zSignConditionMode,
  rules: z.array(zSignFieldConditionRule).min(1).max(SIGN_CONDITION_RULES_MAX),
});

export type SignFieldCondition = z.infer<typeof zSignFieldCondition>;

export type SignFormulaCompareOp = '=' | '!=' | '<' | '<=' | '>' | '>=';
export type SignFormulaFnName = 'ROUND' | 'MIN' | 'MAX' | 'SUM' | 'IF' | 'VAT';

export type SignFormulaAstNode =
  | { kind: 'number'; raw: string }
  | { kind: 'ident'; fieldKey: string }
  | { kind: 'unary'; op: '+' | '-'; arg: SignFormulaAstNode }
  | { kind: 'binary'; op: '+' | '-' | '*' | '/'; left: SignFormulaAstNode; right: SignFormulaAstNode }
  | { kind: 'compare'; op: SignFormulaCompareOp; left: SignFormulaAstNode; right: SignFormulaAstNode }
  | { kind: 'call'; fn: SignFormulaFnName; args: readonly SignFormulaAstNode[] };

export type ParseSignFormulaResult =
  | { ok: true; ast: SignFormulaAstNode; references: string[]; nodeCount: number }
  | { ok: false; error: string };

interface FormulaToken {
  kind: 'number' | 'ident' | 'op' | 'lparen' | 'rparen' | 'comma';
  value: string;
  pos: number;
}

function isDigitChar(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

function isIdentStart(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_';
}

function isIdentRest(ch: string): boolean {
  return isIdentStart(ch) || isDigitChar(ch);
}

function tokenizeSignFormula(input: string): { ok: true; tokens: FormulaToken[] } | { ok: false; error: string } {
  const tokens: FormulaToken[] = [];
  let i = 0;
  const len = input.length;

  while (i < len) {
    const ch = input[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }

    if (isDigitChar(ch)) {
      const start = i;
      while (i < len && isDigitChar(input[i]!)) {
        i += 1;
      }
      if (i < len && input[i] === '.') {
        i += 1;
        if (i >= len || !isDigitChar(input[i]!)) {
          return { ok: false, error: `Invalid decimal number at position ${start}` };
        }
        while (i < len && isDigitChar(input[i]!)) {
          i += 1;
        }
      }
      if (i < len && input[i] === '.') {
        return { ok: false, error: `Unexpected decimal point at position ${i}` };
      }
      tokens.push({ kind: 'number', value: input.slice(start, i), pos: start });
      continue;
    }

    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentRest(input[i]!)) {
        i += 1;
      }
      tokens.push({ kind: 'ident', value: input.slice(start, i), pos: start });
      continue;
    }

    if (ch === '(') {
      tokens.push({ kind: 'lparen', value: '(', pos: i });
      i += 1;
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen', value: ')', pos: i });
      i += 1;
      continue;
    }
    if (ch === ',') {
      tokens.push({ kind: 'comma', value: ',', pos: i });
      i += 1;
      continue;
    }

    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '=') {
      tokens.push({ kind: 'op', value: ch, pos: i });
      i += 1;
      continue;
    }

    if (ch === '!' && i + 1 < len && input[i + 1] === '=') {
      tokens.push({ kind: 'op', value: '!=', pos: i });
      i += 2;
      continue;
    }

    if (ch === '<' || ch === '>') {
      if (i + 1 < len && input[i + 1] === '=') {
        tokens.push({ kind: 'op', value: `${ch}=`, pos: i });
        i += 2;
      } else {
        tokens.push({ kind: 'op', value: ch, pos: i });
        i += 1;
      }
      continue;
    }

    return { ok: false, error: `Unsupported character "${ch}" at position ${i}` };
  }

  return { ok: true, tokens };
}

const ALLOWED_FN_SET: ReadonlySet<string> = new Set(['ROUND', 'MIN', 'MAX', 'SUM', 'IF', 'VAT']);
const COMPARE_OPS: ReadonlySet<string> = new Set(['=', '!=', '<', '<=', '>', '>=']);

interface ConstExactDecimal {
  num: bigint;
  scale: number;
}

function alignExactDecimals(a: ConstExactDecimal, b: ConstExactDecimal): { aNum: bigint; bNum: bigint; scale: number } {
  if (a.scale === b.scale) {
    return { aNum: a.num, bNum: b.num, scale: a.scale };
  }
  if (a.scale < b.scale) {
    return { aNum: a.num * (10n ** BigInt(b.scale - a.scale)), bNum: b.num, scale: b.scale };
  }
  return { aNum: a.num, bNum: b.num * (10n ** BigInt(a.scale - b.scale)), scale: a.scale };
}

function parseExactNumberLiteral(raw: string): ConstExactDecimal {
  const dotIdx = raw.indexOf('.');
  if (dotIdx === -1) {
    return { num: BigInt(raw), scale: 0 };
  }
  const intPart = raw.slice(0, dotIdx);
  const fracPart = raw.slice(dotIdx + 1);
  return { num: BigInt(`${intPart}${fracPart}`), scale: fracPart.length };
}

function roundExactHalfUp(val: ConstExactDecimal, dp: number): ConstExactDecimal {
  if (val.scale <= dp) return val;
  const diff = val.scale - dp;
  const divisor = 10n ** BigInt(diff);
  const half = divisor / 2n;
  const neg = val.num < 0n;
  const absNum = neg ? -val.num : val.num;
  const q = absNum / divisor;
  const rem = absNum % divisor;
  const rounded = rem >= half ? q + 1n : q;
  return { num: neg ? -rounded : rounded, scale: dp };
}

function evaluateConstantAstNode(node: SignFormulaAstNode): ConstExactDecimal | null {
  switch (node.kind) {
    case 'number':
      return parseExactNumberLiteral(node.raw);
    case 'ident':
      return null;
    case 'unary': {
      const inner = evaluateConstantAstNode(node.arg);
      if (!inner) return null;
      return node.op === '-' ? { num: -inner.num, scale: inner.scale } : inner;
    }
    case 'binary': {
      const left = evaluateConstantAstNode(node.left);
      const right = evaluateConstantAstNode(node.right);
      if (!left || !right) return null;
      if (node.op === '+' || node.op === '-') {
        const aligned = alignExactDecimals(left, right);
        return {
          num: node.op === '+' ? aligned.aNum + aligned.bNum : aligned.aNum - aligned.bNum,
          scale: aligned.scale,
        };
      }
      if (node.op === '*') {
        return { num: left.num * right.num, scale: left.scale + right.scale };
      }
      // Division: constant 0 divisor already rejected; if numerator is 0, result is exact 0.
      if (right.num === 0n) return null;
      if (left.num === 0n) return { num: 0n, scale: 0 };
      const aligned = alignExactDecimals(left, right);
      if (aligned.aNum % aligned.bNum === 0n) {
        return { num: aligned.aNum / aligned.bNum, scale: 0 };
      }
      return null;
    }
    case 'compare': {
      const left = evaluateConstantAstNode(node.left);
      const right = evaluateConstantAstNode(node.right);
      if (!left || !right) return null;
      const aligned = alignExactDecimals(left, right);
      let matched = false;
      switch (node.op) {
        case '=':
          matched = aligned.aNum === aligned.bNum;
          break;
        case '!=':
          matched = aligned.aNum !== aligned.bNum;
          break;
        case '<':
          matched = aligned.aNum < aligned.bNum;
          break;
        case '<=':
          matched = aligned.aNum <= aligned.bNum;
          break;
        case '>':
          matched = aligned.aNum > aligned.bNum;
          break;
        case '>=':
          matched = aligned.aNum >= aligned.bNum;
          break;
      }
      return { num: matched ? 1n : 0n, scale: 0 };
    }
    case 'call': {
      if (node.fn === 'IF') {
        const cond = evaluateConstantAstNode(node.args[0]!);
        if (!cond) return null;
        return evaluateConstantAstNode(cond.num !== 0n ? node.args[1]! : node.args[2]!);
      }
      const args: ConstExactDecimal[] = [];
      for (const arg of node.args) {
        const val = evaluateConstantAstNode(arg);
        if (!val) return null;
        args.push(val);
      }
      switch (node.fn) {
        case 'ROUND':
          return roundExactHalfUp(args[0]!, Number(args[1]!.num));
        case 'VAT':
          return {
            num: args[0]!.num * args[1]!.num,
            scale: args[0]!.scale + args[1]!.scale + 2,
          };
        case 'SUM': {
          let acc: ConstExactDecimal = { num: 0n, scale: 0 };
          for (const val of args) {
            const aligned = alignExactDecimals(acc, val);
            acc = { num: aligned.aNum + aligned.bNum, scale: aligned.scale };
          }
          return acc;
        }
        case 'MIN': {
          let best = args[0]!;
          for (let i = 1; i < args.length; i += 1) {
            const aligned = alignExactDecimals(args[i]!, best);
            if (aligned.aNum < aligned.bNum) best = args[i]!;
          }
          return best;
        }
        case 'MAX': {
          let best = args[0]!;
          for (let i = 1; i < args.length; i += 1) {
            const aligned = alignExactDecimals(args[i]!, best);
            if (aligned.aNum > aligned.bNum) best = args[i]!;
          }
          return best;
        }
      }
    }
  }
}

function isLiteralZeroNode(node: SignFormulaAstNode): boolean {
  const evaluated = evaluateConstantAstNode(node);
  return evaluated !== null && evaluated.num === 0n;
}

export function parseSignFormulaAst(expression: string): ParseSignFormulaResult {
  const trimmed = expression.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: 'Formula expression must not be empty' };
  }
  if (trimmed.length > SIGN_FORMULA_EXPRESSION_MAX) {
    return { ok: false, error: `Formula expression exceeds ${SIGN_FORMULA_EXPRESSION_MAX} characters` };
  }

  const lexed = tokenizeSignFormula(trimmed);
  if (!lexed.ok) {
    return lexed;
  }
  const tokens = lexed.tokens;
  if (tokens.length === 0) {
    return { ok: false, error: 'Formula expression must not be empty' };
  }

  let cursor = 0;
  let nodeCount = 0;
  const refSet = new Set<string>();
  const references: string[] = [];

  const peek = (): FormulaToken | undefined => tokens[cursor];
  const consume = (): FormulaToken => {
    const tok = tokens[cursor]!;
    cursor += 1;
    return tok;
  };

  const countNode = (depth: number, node: SignFormulaAstNode): SignFormulaAstNode => {
    if (depth > SIGN_FORMULA_MAX_AST_DEPTH) {
      throw new Error(`Formula exceeds maximum nesting depth of ${SIGN_FORMULA_MAX_AST_DEPTH}`);
    }
    nodeCount += 1;
    if (nodeCount > SIGN_FORMULA_MAX_AST_NODES) {
      throw new Error(`Formula exceeds maximum complexity of ${SIGN_FORMULA_MAX_AST_NODES} AST nodes`);
    }
    return node;
  };

  const parseAdditive = (depth: number): SignFormulaAstNode => {
    if (depth > SIGN_FORMULA_MAX_AST_DEPTH) {
      throw new Error(`Formula exceeds maximum nesting depth of ${SIGN_FORMULA_MAX_AST_DEPTH}`);
    }
    let left = parseMultiplicative(depth);
    while (true) {
      const tok = peek();
      if (!tok || tok.kind !== 'op' || (tok.value !== '+' && tok.value !== '-')) {
        break;
      }
      consume();
      const right = parseMultiplicative(depth + 1);
      left = countNode(depth, { kind: 'binary', op: tok.value, left, right });
    }
    return left;
  };

  const parseMultiplicative = (depth: number): SignFormulaAstNode => {
    if (depth > SIGN_FORMULA_MAX_AST_DEPTH) {
      throw new Error(`Formula exceeds maximum nesting depth of ${SIGN_FORMULA_MAX_AST_DEPTH}`);
    }
    let left = parseUnary(depth);
    while (true) {
      const tok = peek();
      if (!tok || tok.kind !== 'op' || (tok.value !== '*' && tok.value !== '/')) {
        break;
      }
      consume();
      const right = parseUnary(depth + 1);
      if (tok.value === '/' && isLiteralZeroNode(right)) {
        throw new Error('Division by zero in formula');
      }
      left = countNode(depth, { kind: 'binary', op: tok.value, left, right });
    }
    return left;
  };

  const parseUnary = (depth: number): SignFormulaAstNode => {
    if (depth > SIGN_FORMULA_MAX_AST_DEPTH) {
      throw new Error(`Formula exceeds maximum nesting depth of ${SIGN_FORMULA_MAX_AST_DEPTH}`);
    }
    const tok = peek();
    if (tok && tok.kind === 'op' && (tok.value === '+' || tok.value === '-')) {
      consume();
      const arg = parseUnary(depth + 1);
      return countNode(depth, { kind: 'unary', op: tok.value, arg });
    }
    return parsePrimary(depth);
  };

  const parseIfCondition = (depth: number): SignFormulaAstNode => {
    const left = parseAdditive(depth);
    const tok = peek();
    if (tok && tok.kind === 'op' && COMPARE_OPS.has(tok.value)) {
      consume();
      const right = parseAdditive(depth + 1);
      return countNode(depth, {
        kind: 'compare',
        op: tok.value as SignFormulaCompareOp,
        left,
        right,
      });
    }
    return left;
  };

  const parsePrimary = (depth: number): SignFormulaAstNode => {
    if (depth > SIGN_FORMULA_MAX_AST_DEPTH) {
      throw new Error(`Formula exceeds maximum nesting depth of ${SIGN_FORMULA_MAX_AST_DEPTH}`);
    }
    const tok = peek();
    if (!tok) {
      throw new Error('Unexpected end of formula expression');
    }

    if (tok.kind === 'number') {
      consume();
      return countNode(depth, { kind: 'number', raw: tok.value });
    }

    if (tok.kind === 'lparen') {
      consume();
      const inner = parseAdditive(depth + 1);
      const close = peek();
      if (!close || close.kind !== 'rparen') {
        throw new Error(`Missing closing parenthesis for "(" at position ${tok.pos}`);
      }
      consume();
      return inner;
    }

    if (tok.kind === 'ident') {
      consume();
      const next = peek();
      if (next && next.kind === 'lparen') {
        const upper = tok.value.toUpperCase();
        if (!ALLOWED_FN_SET.has(upper)) {
          throw new Error(`Unsupported formula function "${tok.value}"`);
        }
        const fnName = upper as SignFormulaFnName;
        consume(); // '('
        const args: SignFormulaAstNode[] = [];
        if (peek()?.kind !== 'rparen') {
          while (true) {
            const argNode =
              fnName === 'IF' && args.length === 0 ? parseIfCondition(depth + 1) : parseAdditive(depth + 1);
            args.push(argNode);
            const after = peek();
            if (!after) {
              throw new Error(`Unclosed function call "${fnName}("`);
            }
            if (after.kind === 'comma') {
              consume();
              continue;
            }
            if (after.kind === 'rparen') {
              break;
            }
            throw new Error(`Unexpected token "${after.value}" inside "${fnName}(...)" at position ${after.pos}`);
          }
        }
        const close = peek();
        if (!close || close.kind !== 'rparen') {
          throw new Error(`Missing closing parenthesis in "${fnName}(...)"`);
        }
        consume();

        if (fnName === 'ROUND') {
          if (args.length !== 2) {
            throw new Error('ROUND(x, n) requires exactly 2 arguments');
          }
          const scaleArg = args[1]!;
          if (scaleArg.kind !== 'number' || !/^[0-9]+$/.test(scaleArg.raw)) {
            throw new Error('ROUND(x, n) second argument must be an integer between 0 and 4');
          }
          const scaleNum = Number(scaleArg.raw);
          if (!Number.isInteger(scaleNum) || scaleNum < 0 || scaleNum > 4) {
            throw new Error('ROUND(x, n) precision must be between 0 and 4');
          }
        } else if (fnName === 'IF') {
          if (args.length !== 3) {
            throw new Error('IF(cond, thenValue, elseValue) requires exactly 3 arguments');
          }
        } else if (fnName === 'VAT') {
          if (args.length !== 2) {
            throw new Error('VAT(amount, percent) requires exactly 2 arguments');
          }
        } else {
          if (args.length < 1 || args.length > 32) {
            throw new Error(`${fnName}(...) requires between 1 and 32 arguments`);
          }
        }

        return countNode(depth, { kind: 'call', fn: fnName, args });
      }

      if (!SIGN_FIELD_KEY_PATTERN.test(tok.value)) {
        throw new Error(`Invalid field reference "${tok.value}" at position ${tok.pos}`);
      }
      if (!refSet.has(tok.value)) {
        refSet.add(tok.value);
        references.push(tok.value);
      }
      return countNode(depth, { kind: 'ident', fieldKey: tok.value });
    }

    throw new Error(`Unexpected token "${tok.value}" at position ${tok.pos}`);
  };

  try {
    const ast = parseAdditive(1);
    if (cursor < tokens.length) {
      const leftover = tokens[cursor]!;
      return { ok: false, error: `Unexpected token "${leftover.value}" at position ${leftover.pos}` };
    }
    return { ok: true, ast, references, nodeCount };
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : 'Invalid formula syntax' };
  }
}

export function extractSignFormulaReferences(expression: string): string[] {
  const parsed = parseSignFormulaAst(expression);
  return parsed.ok ? parsed.references : [];
}

export const zSignFieldFormula = z
  .strictObject({
    expression: z.string().trim().min(1).max(SIGN_FORMULA_EXPRESSION_MAX),
    decimals: zSignFormulaDecimals,
    currency: zSignFormulaCurrency.optional(),
  })
  .superRefine((formula, ctx) => {
    const parsed = parseSignFormulaAst(formula.expression);
    if (!parsed.ok) {
      ctx.addIssue({
        code: 'custom',
        path: ['expression'],
        message: parsed.error,
      });
    }
  });

export type SignFieldFormula = z.infer<typeof zSignFieldFormula>;

export const SIGN_PRICING_TABLE_MAX_PACKAGES = 10;
export const SIGN_PRICING_TABLE_MAX_ADDONS = 15;
export const SIGN_PRICING_TABLE_MAX_QTY = 999;
export const SIGN_PRICING_TABLE_ITEM_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
export const SIGN_PRICING_NON_NEGATIVE_DECIMAL_PATTERN = /^[0-9]+(?:\.[0-9]{1,4})?$/;
export const SIGN_PRICING_SELECTION_MODES = ['single', 'multi'] as const;
export type SignPricingSelectionMode = (typeof SIGN_PRICING_SELECTION_MODES)[number];
export const zSignPricingSelectionMode = z.enum(SIGN_PRICING_SELECTION_MODES);

function hasControlOrLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

const zSignPricingUnitPrice = z
  .string()
  .trim()
  .min(1)
  .max(20)
  .regex(SIGN_PRICING_NON_NEGATIVE_DECIMAL_PATTERN, 'unitPrice must be a non-negative decimal string');

function makeSignPricingPercentSchema(fieldName: string) {
  return z
    .string()
    .trim()
    .min(1)
    .max(12)
    .regex(SIGN_PRICING_NON_NEGATIVE_DECIMAL_PATTERN, `${fieldName} must be a decimal string between 0 and 100`)
    .refine((val) => {
      const parsed = parseExactNumberLiteral(val);
      const maxHundred = { num: 100n, scale: 0 };
      const aligned = alignExactDecimals(parsed, maxHundred);
      return aligned.aNum >= 0n && aligned.aNum <= aligned.bNum;
    }, `${fieldName} must be between 0 and 100`);
}

const zSignPricingVatRate = makeSignPricingPercentSchema('vatRate');
const zSignPricingDiscountPercent = makeSignPricingPercentSchema('discountPercent');

const zSignPricingLabelText = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine((val) => !hasControlOrLoneSurrogate(val), 'Name must be printable UTF-8 text');

const zSignPricingDescription = z
  .string()
  .trim()
  .max(300)
  .refine((val) => !hasControlOrLoneSurrogate(val), 'Description must be printable UTF-8 text');

const zSignPricingUnitLabel = z
  .string()
  .trim()
  .max(32)
  .refine((val) => !hasControlOrLoneSurrogate(val), 'Unit label must be printable UTF-8 text');

export const zSignPricingTablePackage = z.strictObject({
  id: z.string().trim().regex(SIGN_PRICING_TABLE_ITEM_ID_PATTERN, 'Invalid package id'),
  name: zSignPricingLabelText,
  description: zSignPricingDescription.optional(),
  unitLabel: zSignPricingUnitLabel.optional(),
  unitPrice: zSignPricingUnitPrice,
  optional: z.boolean().optional(),
  defaultSelected: z.boolean().optional(),
});

export type SignPricingTablePackage = z.infer<typeof zSignPricingTablePackage>;

export const zSignPricingTableAddon = z
  .strictObject({
    id: z.string().trim().regex(SIGN_PRICING_TABLE_ITEM_ID_PATTERN, 'Invalid add-on id'),
    name: zSignPricingLabelText,
    description: zSignPricingDescription.optional(),
    unitLabel: zSignPricingUnitLabel.optional(),
    unitPrice: zSignPricingUnitPrice,
    allowQuantity: z.boolean().optional(),
    minQty: z.number().int().min(0).max(SIGN_PRICING_TABLE_MAX_QTY).optional(),
    maxQty: z.number().int().min(1).max(SIGN_PRICING_TABLE_MAX_QTY).optional(),
    defaultQty: z.number().int().min(0).max(SIGN_PRICING_TABLE_MAX_QTY).optional(),
  })
  .superRefine((addon, ctx) => {
    const minQty = addon.minQty ?? 0;
    const maxQty = addon.allowQuantity ? (addon.maxQty ?? 10) : 1;
    if (addon.allowQuantity && maxQty < minQty) {
      ctx.addIssue({ code: 'custom', path: ['maxQty'], message: 'maxQty must be >= minQty' });
    }
    if (!addon.allowQuantity && addon.maxQty !== undefined && addon.maxQty > 1) {
      ctx.addIssue({ code: 'custom', path: ['maxQty'], message: 'maxQty cannot exceed 1 when allowQuantity is false' });
    }
    if (!addon.allowQuantity && minQty > 1) {
      ctx.addIssue({ code: 'custom', path: ['minQty'], message: 'minQty cannot exceed 1 when allowQuantity is false' });
    }
    if (addon.defaultQty !== undefined && (addon.defaultQty < minQty || addon.defaultQty > maxQty)) {
      ctx.addIssue({ code: 'custom', path: ['defaultQty'], message: 'defaultQty must be within [minQty, maxQty]' });
    }
  });

export type SignPricingTableAddon = z.infer<typeof zSignPricingTableAddon>;

export const zSignPricingTableConfig = z
  .strictObject({
    currency: z.literal('VND'),
    selectionMode: zSignPricingSelectionMode.optional(),
    vatRate: zSignPricingVatRate,
    discountPercent: zSignPricingDiscountPercent.optional(),
    packages: z.array(zSignPricingTablePackage).min(1).max(SIGN_PRICING_TABLE_MAX_PACKAGES),
    addons: z.array(zSignPricingTableAddon).max(SIGN_PRICING_TABLE_MAX_ADDONS).default([]),
  })
  .superRefine((cfg, ctx) => {
    const pkgIds = new Set<string>();
    for (let i = 0; i < cfg.packages.length; i += 1) {
      const id = cfg.packages[i]!.id;
      if (pkgIds.has(id)) {
        ctx.addIssue({ code: 'custom', path: ['packages', i, 'id'], message: `Duplicate package id "${id}"` });
      }
      pkgIds.add(id);
    }
    const addonIds = new Set<string>();
    for (let i = 0; i < cfg.addons.length; i += 1) {
      const id = cfg.addons[i]!.id;
      if (addonIds.has(id)) {
        ctx.addIssue({ code: 'custom', path: ['addons', i, 'id'], message: `Duplicate add-on id "${id}"` });
      }
      addonIds.add(id);
    }
  });

export type SignPricingTableConfig = z.infer<typeof zSignPricingTableConfig>;

// Non-strict by design: any client-tampered price/total fields (unitPrice, subtotal, discountAmount,
// netSubtotal, grandTotal, vatRate, discountPercent) are stripped and ignored; server recomputes
// strictly from server-side SignPricingTableConfig.
export const zSignPricingTableSelection = z
  .object({
    packageId: z.string().trim().regex(SIGN_PRICING_TABLE_ITEM_ID_PATTERN, 'Invalid package id').optional(),
    packageIds: z
      .array(z.string().trim().regex(SIGN_PRICING_TABLE_ITEM_ID_PATTERN, 'Invalid package id'))
      .max(SIGN_PRICING_TABLE_MAX_PACKAGES)
      .optional(),
    addons: z
      .record(
        z.string().trim().regex(SIGN_PRICING_TABLE_ITEM_ID_PATTERN, 'Invalid add-on id'),
        z.number().int().min(0).max(SIGN_PRICING_TABLE_MAX_QTY),
      )
      .default({}),
  })
  .superRefine((sel, ctx) => {
    const hasSingle = typeof sel.packageId === 'string' && sel.packageId.length > 0;
    const hasMulti = Array.isArray(sel.packageIds);
    if (!hasSingle && !hasMulti) {
      ctx.addIssue({
        code: 'custom',
        path: ['packageId'],
        message: 'Selection must include packageId or packageIds',
      });
    }
  });

export type SignPricingTableSelection = z.infer<typeof zSignPricingTableSelection>;

export interface SignPricingTableComputedPackage {
  id: string;
  name: string;
  unitPrice: string;
  unitLabel?: string | undefined;
  optional?: boolean | undefined;
}

export interface SignPricingTableComputedAddon {
  id: string;
  name: string;
  unitLabel?: string | undefined;
  qty: number;
  unitPrice: string;
  lineTotal: string;
}

export interface SignPricingTableComputed {
  selectionMode?: SignPricingSelectionMode | undefined;
  packageId: string;
  packageName: string;
  packagePrice: string;
  packages?: SignPricingTableComputedPackage[] | undefined;
  addons: SignPricingTableComputedAddon[];
  currency: 'VND';
  subtotal: string;
  discountPercent?: string | undefined;
  discountAmount?: string | undefined;
  netSubtotal?: string | undefined;
  vatRate: string;
  vatAmount: string;
  grandTotal: string;
  summaryText: string;
}

export type EvaluateSignPricingTableResult =
  | { ok: true; result: SignPricingTableComputed }
  | { ok: false; error: string };

export function buildDefaultSignPricingTableSelection(
  config: SignPricingTableConfig,
  options?: { fallbackToFirstPackage?: boolean | undefined } | undefined,
): SignPricingTableSelection | null {
  const mode: SignPricingSelectionMode = config.selectionMode === 'multi' ? 'multi' : 'single';
  const fallbackToFirst = options?.fallbackToFirstPackage === true;
  const addons: Record<string, number> = {};
  for (const addon of config.addons) {
    const minQty = addon.minQty ?? 0;
    const maxQty = addon.allowQuantity ? (addon.maxQty ?? 10) : 1;
    const rawQty = Math.max(addon.defaultQty ?? 0, minQty);
    const boundedQty = Math.min(rawQty, maxQty);
    if (boundedQty > 0) {
      addons[addon.id] = boundedQty;
    }
  }

  if (mode === 'multi') {
    const packageIds: string[] = [];
    for (const pkg of config.packages) {
      if (pkg.optional !== true || pkg.defaultSelected === true) {
        packageIds.push(pkg.id);
      }
    }
    if (packageIds.length === 0 && Object.keys(addons).length === 0) {
      if (fallbackToFirst && config.packages[0]) {
        packageIds.push(config.packages[0].id);
      } else {
        return null;
      }
    }
    return {
      ...(packageIds[0] ? { packageId: packageIds[0] } : {}),
      packageIds,
      addons,
    };
  }

  const defaultPkg = config.packages.find((p) => p.defaultSelected) ?? (fallbackToFirst ? config.packages[0] : undefined);
  if (!defaultPkg) {
    return null;
  }
  return {
    packageId: defaultPkg.id,
    addons,
  };
}

export function evaluateSignPricingTable<D extends SignDecimalLike<D>>(
  rawConfig: unknown,
  rawSelection: unknown,
  Decimal: SignDecimalCtor<D>,
): EvaluateSignPricingTableResult {
  const cfgParsed = zSignPricingTableConfig.safeParse(rawConfig);
  if (!cfgParsed.success) {
    return { ok: false, error: cfgParsed.error.issues[0]?.message ?? 'Invalid pricing table configuration' };
  }
  const selParsed = zSignPricingTableSelection.safeParse(rawSelection);
  if (!selParsed.success) {
    return { ok: false, error: selParsed.error.issues[0]?.message ?? 'Invalid pricing table selection' };
  }

  const config = cfgParsed.data;
  const selection = selParsed.data;
  const mode: SignPricingSelectionMode = config.selectionMode === 'multi' ? 'multi' : 'single';
  const packageMap = new Map(config.packages.map((p) => [p.id, p]));
  const selectedPackages: SignPricingTablePackage[] = [];

  if (mode === 'multi') {
    const rawIds =
      selection.packageIds !== undefined
        ? selection.packageIds
        : selection.packageId !== undefined
          ? [selection.packageId]
          : [];
    const seenPkgIds = new Set<string>();
    for (const id of rawIds) {
      if (!packageMap.has(id)) {
        return { ok: false, error: `Selected package "${id}" does not exist` };
      }
      seenPkgIds.add(id);
    }
    for (const pkg of config.packages) {
      if (pkg.optional !== true && !seenPkgIds.has(pkg.id)) {
        return { ok: false, error: `Mandatory item "${pkg.name}" must remain selected` };
      }
      if (seenPkgIds.has(pkg.id)) {
        selectedPackages.push(pkg);
      }
    }
  } else {
    if (selection.packageIds && selection.packageIds.length > 1) {
      return { ok: false, error: 'Single-select pricing table allows only one package' };
    }
    const chosenId = selection.packageId ?? selection.packageIds?.[0];
    if (!chosenId) {
      return { ok: false, error: 'A package must be selected' };
    }
    const pkg = packageMap.get(chosenId);
    if (!pkg) {
      return { ok: false, error: `Selected package "${chosenId}" does not exist` };
    }
    selectedPackages.push(pkg);
  }

  const addonMap = new Map(config.addons.map((a) => [a.id, a]));
  for (const addonId of Object.keys(selection.addons)) {
    if (!addonMap.has(addonId)) {
      return { ok: false, error: `Selected add-on "${addonId}" does not exist` };
    }
  }

  const roundHalfUp = Decimal.ROUND_HALF_UP;
  const roundVnd = (val: D): D =>
    roundHalfUp !== undefined ? val.toDecimalPlaces(0, roundHalfUp) : val.toDecimalPlaces(0);
  const maxAbs = new Decimal(SIGN_FORMULA_MAX_ABS);

  let subtotal = new Decimal(0);
  let packagesPriceRaw = new Decimal(0);
  const computedPackages: SignPricingTableComputedPackage[] = [];

  for (const pkg of selectedPackages) {
    const pkgPriceDec = assertSignDecimalInRange(new Decimal(pkg.unitPrice), maxAbs);
    packagesPriceRaw = assertSignDecimalInRange(packagesPriceRaw.plus(pkgPriceDec), maxAbs);
    subtotal = assertSignDecimalInRange(subtotal.plus(pkgPriceDec), maxAbs);
    computedPackages.push({
      id: pkg.id,
      name: pkg.name,
      unitPrice: roundVnd(pkgPriceDec).toFixed(0),
      ...(pkg.unitLabel ? { unitLabel: pkg.unitLabel } : {}),
      ...(pkg.optional === true ? { optional: true } : {}),
    });
  }

  const computedAddons: SignPricingTableComputedAddon[] = [];
  for (const addon of config.addons) {
    const qty = selection.addons[addon.id] ?? 0;
    const minQty = addon.minQty ?? 0;
    const maxQty = addon.allowQuantity ? (addon.maxQty ?? 10) : 1;
    if (!Number.isInteger(qty) || qty < minQty || qty > maxQty) {
      return {
        ok: false,
        error: `Add-on "${addon.name}" quantity must be an integer between ${minQty} and ${maxQty}`,
      };
    }
    if (qty > 0) {
      const lineRaw = assertSignDecimalInRange(new Decimal(addon.unitPrice).times(qty), maxAbs);
      const lineTotal = roundVnd(lineRaw);
      subtotal = assertSignDecimalInRange(subtotal.plus(lineRaw), maxAbs);
      computedAddons.push({
        id: addon.id,
        name: addon.name,
        ...(addon.unitLabel ? { unitLabel: addon.unitLabel } : {}),
        qty,
        unitPrice: addon.unitPrice,
        lineTotal: lineTotal.toFixed(0),
      });
    }
  }

  if (computedPackages.length + computedAddons.length < 1) {
    return { ok: false, error: 'At least one item must be selected' };
  }

  const subtotalRounded = roundVnd(subtotal);
  const discountPercentStr = config.discountPercent ?? '0';
  const discountPercentDec = new Decimal(discountPercentStr);
  const hasDiscount = discountPercentDec.cmp(0) > 0;
  const discountAmountRounded = hasDiscount
    ? roundVnd(assertSignDecimalInRange(subtotalRounded.times(discountPercentDec).div(100), maxAbs))
    : new Decimal(0);
  const netSubtotalRounded = roundVnd(assertSignDecimalInRange(subtotalRounded.minus(discountAmountRounded), maxAbs));
  const vatRateDec = new Decimal(config.vatRate);
  const vatAmountRounded = roundVnd(assertSignDecimalInRange(netSubtotalRounded.times(vatRateDec).div(100), maxAbs));
  const grandTotalRounded = roundVnd(assertSignDecimalInRange(netSubtotalRounded.plus(vatAmountRounded), maxAbs));

  const subtotalStr = subtotalRounded.toFixed(0);
  const discountAmountStr = discountAmountRounded.toFixed(0);
  const netSubtotalStr = netSubtotalRounded.toFixed(0);
  const vatAmountStr = vatAmountRounded.toFixed(0);
  const grandTotalStr = grandTotalRounded.toFixed(0);
  const primaryPkg = selectedPackages[0];
  const pkgIdOut = primaryPkg?.id ?? '';
  const pkgNameOut =
    selectedPackages.length <= 1
      ? (primaryPkg?.name ?? '')
      : selectedPackages.map((p) => p.name).join(' + ').slice(0, 120);
  const pkgPriceStr = roundVnd(packagesPriceRaw).toFixed(0);

  const summaryParts: string[] = [];
  if (mode === 'multi') {
    if (computedPackages.length > 0) {
      const pkgList = computedPackages
        .map((p) => `${p.name} (${formatSignNumericValue(p.unitPrice, { decimals: 0, currency: 'VND' })})`)
        .join(', ');
      summaryParts.push(pkgList);
    }
  } else if (primaryPkg) {
    summaryParts.push(`${primaryPkg.name}: ${formatSignNumericValue(pkgPriceStr, { decimals: 0, currency: 'VND' })}`);
  }
  if (computedAddons.length > 0) {
    const addonList = computedAddons
      .map((a) => `${a.name}${a.qty > 1 ? ` x${a.qty}` : ''} (${formatSignNumericValue(a.lineTotal, { decimals: 0, currency: 'VND' })})`)
      .join(', ');
    summaryParts.push(`+ ${addonList}`);
  }
  summaryParts.push(`Subtotal: ${formatSignNumericValue(subtotalStr, { decimals: 0, currency: 'VND' })}`);
  if (hasDiscount) {
    summaryParts.push(
      `Discount ${discountPercentStr}%: -${formatSignNumericValue(discountAmountStr, { decimals: 0, currency: 'VND' })}`,
    );
    summaryParts.push(`Net: ${formatSignNumericValue(netSubtotalStr, { decimals: 0, currency: 'VND' })}`);
  }
  summaryParts.push(`VAT ${config.vatRate}%: ${formatSignNumericValue(vatAmountStr, { decimals: 0, currency: 'VND' })}`);
  summaryParts.push(`Total: ${formatSignNumericValue(grandTotalStr, { decimals: 0, currency: 'VND' })}`);

  const summaryText = summaryParts.join(' | ').slice(0, 600);

  return {
    ok: true,
    result: {
      selectionMode: mode,
      packageId: pkgIdOut,
      packageName: pkgNameOut,
      packagePrice: pkgPriceStr,
      ...(mode === 'multi' ? { packages: computedPackages } : {}),
      addons: computedAddons,
      currency: 'VND',
      subtotal: subtotalStr,
      discountPercent: discountPercentStr,
      discountAmount: discountAmountStr,
      netSubtotal: netSubtotalStr,
      vatRate: config.vatRate,
      vatAmount: vatAmountStr,
      grandTotal: grandTotalStr,
      summaryText,
    },
  };
}

export function serializeSignPricingTableComputed(computed: SignPricingTableComputed): string {
  const maxSerializedChars = 1200;
  const fallbackSummary = `Total: ${formatSignNumericValue(computed.grandTotal, { decimals: 0, currency: 'VND' })}`;
  const rawAddons = Array.isArray(computed.addons) ? computed.addons : [];
  const rawPackages =
    computed.selectionMode === 'multi' && Array.isArray(computed.packages) ? computed.packages : [];
  const hasDiscount =
    typeof computed.discountAmount === 'string' &&
    SIGN_NUMERIC_VALUE_PATTERN.test(computed.discountAmount) &&
    computed.discountAmount !== '0';

  const buildJson = (
    summaryText: string,
    pkgNameMax: number,
    addonIdMax: number,
    addonNameMax: number,
    addonLimit: number,
    packageLimit: number,
  ): string => {
    const addons: SignPricingTableComputedAddon[] = rawAddons.slice(0, addonLimit).map((a) => ({
      id: a.id.slice(0, addonIdMax),
      name: a.name.slice(0, addonNameMax),
      ...(a.unitLabel ? { unitLabel: a.unitLabel.slice(0, 32) } : {}),
      qty: a.qty,
      unitPrice: a.unitPrice,
      lineTotal: a.lineTotal,
    }));
    const packages: SignPricingTableComputedPackage[] | undefined =
      computed.selectionMode === 'multi' && packageLimit > 0
        ? rawPackages.slice(0, packageLimit).map((p) => ({
            id: p.id.slice(0, addonIdMax),
            name: p.name.slice(0, addonNameMax),
            unitPrice: p.unitPrice,
            ...(p.unitLabel ? { unitLabel: p.unitLabel.slice(0, 32) } : {}),
            ...(p.optional === true ? { optional: true } : {}),
          }))
        : undefined;
    return JSON.stringify({
      ...(computed.selectionMode === 'multi' ? { selectionMode: 'multi' as const } : {}),
      packageId: computed.packageId.slice(0, 64),
      packageName: computed.packageName.slice(0, pkgNameMax),
      packagePrice: computed.packagePrice,
      ...(packages ? { packages } : {}),
      addons,
      currency: computed.currency,
      subtotal: computed.subtotal,
      ...(hasDiscount
        ? {
            discountPercent: computed.discountPercent ?? '0',
            discountAmount: computed.discountAmount,
            netSubtotal: computed.netSubtotal ?? computed.subtotal,
          }
        : {}),
      vatRate: computed.vatRate,
      vatAmount: computed.vatAmount,
      grandTotal: computed.grandTotal,
      summaryText,
    });
  };

  // Trim summaryText first so selected packages and add-ons remain intact within the 1200-char storage budget.
  for (const summaryLimit of [500, 420, 340, 260, 180, 100, 60]) {
    const json = buildJson(
      computed.summaryText.slice(0, summaryLimit),
      120,
      64,
      120,
      rawAddons.length,
      rawPackages.length,
    );
    if (json.length <= maxSerializedChars) {
      return json;
    }
  }

  const withFallbackSummary = buildJson(fallbackSummary, 120, 64, 120, rawAddons.length, rawPackages.length);
  if (withFallbackSummary.length <= maxSerializedChars) {
    return withFallbackSummary;
  }

  // If many items have long names, tighten text lengths before dropping any entries.
  const tightSteps = [
    { pkgNameMax: 80, addonIdMax: 48, addonNameMax: 60 },
    { pkgNameMax: 60, addonIdMax: 32, addonNameMax: 32 },
    { pkgNameMax: 48, addonIdMax: 24, addonNameMax: 20 },
    { pkgNameMax: 32, addonIdMax: 16, addonNameMax: 12 },
  ] as const;
  for (const step of tightSteps) {
    const json = buildJson(
      fallbackSummary,
      step.pkgNameMax,
      step.addonIdMax,
      step.addonNameMax,
      rawAddons.length,
      rawPackages.length,
    );
    if (json.length <= maxSerializedChars) {
      return json;
    }
  }

  // Final safety cap: keep as many add-ons and packages as fit within the 1200-char budget.
  for (let count = rawAddons.length - 1; count >= 0; count -= 1) {
    const json = buildJson(fallbackSummary, 32, 16, 12, count, rawPackages.length);
    if (json.length <= maxSerializedChars) {
      return json;
    }
  }

  for (let pkgCount = rawPackages.length - 1; pkgCount >= 0; pkgCount -= 1) {
    const json = buildJson(fallbackSummary, 32, 16, 12, 0, pkgCount);
    if (json.length <= maxSerializedChars) {
      return json;
    }
  }

  return buildJson(fallbackSummary, 32, 16, 12, 0, 0);
}

export function parseSignPricingTableComputed(raw: string | null | undefined): SignPricingTableComputed | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    if (
      typeof obj.packageId !== 'string' ||
      typeof obj.packageName !== 'string' ||
      typeof obj.subtotal !== 'string' ||
      typeof obj.vatRate !== 'string' ||
      typeof obj.vatAmount !== 'string' ||
      typeof obj.grandTotal !== 'string' ||
      typeof obj.summaryText !== 'string' ||
      !SIGN_NUMERIC_VALUE_PATTERN.test(obj.grandTotal)
    ) {
      return null;
    }
    const selectionMode: SignPricingSelectionMode | undefined =
      obj.selectionMode === 'multi' ? 'multi' : obj.selectionMode === 'single' ? 'single' : undefined;
    const packages: SignPricingTableComputedPackage[] | undefined = Array.isArray(obj.packages)
      ? obj.packages
          .filter((p): p is Record<string, unknown> => {
            if (!p || typeof p !== 'object' || Array.isArray(p)) return false;
            const rec = p as Record<string, unknown>;
            return (
              typeof rec.id === 'string' &&
              typeof rec.name === 'string' &&
              typeof rec.unitPrice === 'string' &&
              SIGN_NUMERIC_VALUE_PATTERN.test(rec.unitPrice)
            );
          })
          .map((rec) => ({
            id: rec.id as string,
            name: rec.name as string,
            unitPrice: rec.unitPrice as string,
            ...(typeof rec.unitLabel === 'string' && rec.unitLabel.length > 0 ? { unitLabel: rec.unitLabel } : {}),
            ...(rec.optional === true ? { optional: true } : {}),
          }))
      : undefined;
    const addons: SignPricingTableComputedAddon[] = Array.isArray(obj.addons)
      ? obj.addons
          .filter((a): a is Record<string, unknown> => {
            if (!a || typeof a !== 'object' || Array.isArray(a)) return false;
            const rec = a as Record<string, unknown>;
            return (
              typeof rec.id === 'string' &&
              typeof rec.name === 'string' &&
              typeof rec.qty === 'number' &&
              Number.isInteger(rec.qty) &&
              rec.qty > 0 &&
              typeof rec.unitPrice === 'string' &&
              SIGN_NUMERIC_VALUE_PATTERN.test(rec.unitPrice) &&
              typeof rec.lineTotal === 'string' &&
              SIGN_NUMERIC_VALUE_PATTERN.test(rec.lineTotal)
            );
          })
          .map((rec) => ({
            id: rec.id as string,
            name: rec.name as string,
            ...(typeof rec.unitLabel === 'string' && rec.unitLabel.length > 0 ? { unitLabel: rec.unitLabel } : {}),
            qty: rec.qty as number,
            unitPrice: rec.unitPrice as string,
            lineTotal: rec.lineTotal as string,
          }))
      : [];
    const discountPercent =
      typeof obj.discountPercent === 'string' && SIGN_NUMERIC_VALUE_PATTERN.test(obj.discountPercent)
        ? obj.discountPercent
        : undefined;
    const discountAmount =
      typeof obj.discountAmount === 'string' && SIGN_NUMERIC_VALUE_PATTERN.test(obj.discountAmount)
        ? obj.discountAmount
        : undefined;
    const netSubtotal =
      typeof obj.netSubtotal === 'string' && SIGN_NUMERIC_VALUE_PATTERN.test(obj.netSubtotal)
        ? obj.netSubtotal
        : undefined;
    return {
      ...(selectionMode ? { selectionMode } : {}),
      packageId: obj.packageId,
      packageName: obj.packageName,
      packagePrice: typeof obj.packagePrice === 'string' ? obj.packagePrice : obj.subtotal,
      ...(packages ? { packages } : {}),
      addons,
      currency: 'VND',
      subtotal: obj.subtotal,
      ...(discountPercent !== undefined ? { discountPercent } : {}),
      ...(discountAmount !== undefined ? { discountAmount } : {}),
      ...(netSubtotal !== undefined ? { netSubtotal } : {}),
      vatRate: obj.vatRate,
      vatAmount: obj.vatAmount,
      grandTotal: obj.grandTotal,
      summaryText: obj.summaryText,
    };
  } catch {
    return null;
  }
}

export interface SignDependencyFieldValue {
  fieldType?: string | null | undefined;
  valueText?: string | null | undefined;
  valueChecked?: boolean | null | undefined;
  filled?: boolean | undefined;
}

export interface SignLogicGraphFieldInput {
  id?: string | null | undefined;
  fieldKey?: string | null | undefined;
  fieldType: string;
  ownerId: string;
  routingOrder: number;
  condition?: SignFieldCondition | null | undefined;
  formula?: SignFieldFormula | null | undefined;
}

export interface SignLogicGraphValidationResult {
  ok: boolean;
  errors: string[];
  topologicalOrder: number[];
}

export function extractSignConditionReferences(condition: SignFieldCondition | null | undefined): string[] {
  if (!condition) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const rule of condition.rules) {
    if (!seen.has(rule.fieldKey)) {
      seen.add(rule.fieldKey);
      out.push(rule.fieldKey);
    }
  }
  return out;
}

export function validateSignFieldLogicGraph(
  fields: readonly SignLogicGraphFieldInput[],
  options?: { routingMode?: 'parallel' | 'sequential' | string | undefined },
): SignLogicGraphValidationResult {
  const errors: string[] = [];
  const routingMode = options?.routingMode === 'sequential' ? 'sequential' : 'parallel';
  const indexByKey = new Map<string, number>();

  for (let i = 0; i < fields.length; i += 1) {
    const f = fields[i]!;
    const rawKey = f.fieldKey ?? null;
    if (rawKey !== null && rawKey !== undefined) {
      if (!SIGN_FIELD_KEY_PATTERN.test(rawKey)) {
        errors.push(`Field #${i + 1} has invalid fieldKey "${rawKey}"`);
      } else if (isReservedSignFieldKey(rawKey)) {
        errors.push(`Field #${i + 1} fieldKey "${rawKey}" cannot use a reserved formula function name`);
      } else if (indexByKey.has(rawKey)) {
        errors.push(`Duplicate fieldKey "${rawKey}"`);
      } else {
        indexByKey.set(rawKey, i);
      }
    }

    if (f.condition !== null && f.condition !== undefined) {
      if (SIGN_UNCONDITIONAL_FIELD_TYPES.has(f.fieldType)) {
        errors.push(`Conditional visibility is not allowed on "${f.fieldType}" fields`);
      }
      const condParsed = zSignFieldCondition.safeParse(f.condition);
      if (!condParsed.success) {
        errors.push(condParsed.error.issues[0]?.message ?? `Invalid condition on field #${i + 1}`);
      }
    }

    if (f.fieldType === 'formula') {
      if (!f.formula) {
        errors.push(`Formula field "${rawKey ?? `#${i + 1}`}" requires a formula definition`);
      } else {
        const formulaParsed = zSignFieldFormula.safeParse(f.formula);
        if (!formulaParsed.success) {
          errors.push(formulaParsed.error.issues[0]?.message ?? `Invalid formula on field #${i + 1}`);
        }
      }
    } else if (f.formula !== null && f.formula !== undefined) {
      errors.push(`Field #${i + 1} of type "${f.fieldType}" cannot define a formula`);
    }
  }

  const n = fields.length;
  const inDegree = Array.from({ length: n }, () => 0);
  const dependents: number[][] = Array.from({ length: n }, () => []);
  const edgeSet = new Set<string>();

  for (let i = 0; i < n; i += 1) {
    const f = fields[i]!;
    const refs = new Set<string>();
    for (const k of extractSignConditionReferences(f.condition)) refs.add(k);
    if (f.fieldType === 'formula' && f.formula) {
      for (const k of extractSignFormulaReferences(f.formula.expression)) refs.add(k);
    }

    for (const refKey of refs) {
      const targetIdx = indexByKey.get(refKey);
      if (targetIdx === undefined) {
        errors.push(`Field "${f.fieldKey ?? `#${i + 1}`}" references unknown fieldKey "${refKey}"`);
        continue;
      }
      if (targetIdx === i) {
        errors.push(`Field "${refKey}" cannot reference itself`);
        continue;
      }
      const depField = fields[targetIdx]!;
      const sameOwner = depField.ownerId === f.ownerId;
      if (routingMode === 'parallel') {
        if (!sameOwner) {
          errors.push(
            `Field "${f.fieldKey ?? `#${i + 1}`}" cannot depend on "${refKey}" belonging to another signer in parallel routing mode`,
          );
        }
      } else {
        const strictlyEarlierOrder = depField.routingOrder < f.routingOrder;
        if (!sameOwner && !strictlyEarlierOrder) {
          errors.push(
            `Field "${f.fieldKey ?? `#${i + 1}`}" (order ${f.routingOrder}) can only depend on same-signer or strictly earlier signingOrder fields (referenced "${refKey}" is order ${depField.routingOrder})`,
          );
        }
      }

      const edgeId = `${targetIdx}->${i}`;
      if (!edgeSet.has(edgeId)) {
        edgeSet.add(edgeId);
        dependents[targetIdx]!.push(i);
        inDegree[i] = (inDegree[i] ?? 0) + 1;
      }
    }
  }

  const queue: number[] = [];
  for (let i = 0; i < n; i += 1) {
    if (inDegree[i] === 0) queue.push(i);
  }
  const order: number[] = [];
  let head = 0;
  while (head < queue.length) {
    const u = queue[head]!;
    head += 1;
    order.push(u);
    for (const v of dependents[u]!) {
      inDegree[v] = (inDegree[v] ?? 0) - 1;
      if (inDegree[v] === 0) {
        queue.push(v);
      }
    }
  }

  if (order.length < n) {
    errors.push('Cyclic dependency detected across conditional/formula fields');
  }

  return {
    ok: errors.length === 0,
    errors,
    topologicalOrder: order,
  };
}

export interface SignEvaluatableField {
  id: string;
  fieldKey?: string | null | undefined;
  fieldType: string;
  required: boolean;
  valueText?: string | null | undefined;
  options?: unknown;
  condition?: SignFieldCondition | null | undefined;
  formula?: SignFieldFormula | null | undefined;
}

export interface SignFieldAnswerInput {
  valueText?: string | null | undefined;
  valueChecked?: boolean | null | undefined;
  signaturePngBase64?: string | null | undefined;
  hasAttachment?: boolean | undefined;
}

export type SignFormulaEvalErrorCode =
  | 'SYNTAX_ERROR'
  | 'DIVISION_BY_ZERO'
  | 'NON_NUMERIC_DEPENDENCY'
  | 'CYCLE_ERROR'
  | 'OVERFLOW';

export interface EvaluateSignFieldLogicResult {
  visibleByFieldId: Record<string, boolean>;
  hiddenFieldIds: string[];
  computedFormulas: Record<string, string>;
  formulaErrors: Record<string, SignFormulaEvalErrorCode>;
  computedPricingTables: Record<string, SignPricingTableComputed>;
  pricingTableErrors: Record<string, string>;
}

interface ResolvedFieldRuntimeState {
  visible: boolean;
  fieldType: string;
  filled: boolean;
  valueText: string;
  valueChecked: boolean;
}

function resolveNumericString(state: ResolvedFieldRuntimeState | undefined): { ok: true; value: string } | { ok: false } {
  if (!state || !state.visible) {
    return { ok: true, value: '0' };
  }
  if (state.fieldType === 'checkbox') {
    return { ok: true, value: state.valueChecked ? '1' : '0' };
  }
  const trimmed = state.valueText.trim();
  if (trimmed === '') {
    return { ok: true, value: '0' };
  }
  if (state.fieldType === 'pricing_table' && trimmed.startsWith('{')) {
    const parsed = parseSignPricingTableComputed(trimmed);
    if (!parsed) return { ok: false };
    return { ok: true, value: parsed.grandTotal };
  }
  if (trimmed.length > SIGN_NUMERIC_MAX_LENGTH || !SIGN_NUMERIC_VALUE_PATTERN.test(trimmed)) {
    return { ok: false };
  }
  return { ok: true, value: trimmed };
}

function assertSignDecimalInRange<D extends SignDecimalLike<D>>(val: D, maxAbs: D): D {
  if (!val.isFinite() || val.abs().cmp(maxAbs) > 0) {
    throw new Error('OVERFLOW');
  }
  return val;
}

function evaluateConditionRule<D extends SignDecimalLike<D>>(
  rule: SignFieldConditionRule,
  depState: ResolvedFieldRuntimeState | undefined,
  Decimal: SignDecimalCtor<D>,
): boolean {
  const visible = depState?.visible ?? true;
  const filled = visible && Boolean(depState?.filled);
  const checked = visible && Boolean(depState?.valueChecked);
  const textVal = visible ? (depState?.valueText ?? '').trim() : '';

  switch (rule.op) {
    case 'is_filled':
      return filled;
    case 'is_empty':
      return !filled;
    case 'is_checked':
      return checked;
    case 'is_unchecked':
      return !checked;
    case 'equals':
      return textVal === (rule.value ?? '').trim();
    case 'not_equals':
      return textVal !== (rule.value ?? '').trim();
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const numeric = resolveNumericString(depState);
      if (!numeric.ok) return false;
      const rhsRaw = (rule.value ?? '').trim();
      if (rhsRaw.length > SIGN_NUMERIC_MAX_LENGTH || !SIGN_NUMERIC_VALUE_PATTERN.test(rhsRaw)) return false;
      const cmp = new Decimal(numeric.value).cmp(rhsRaw);
      if (rule.op === 'gt') return cmp > 0;
      if (rule.op === 'gte') return cmp >= 0;
      if (rule.op === 'lt') return cmp < 0;
      return cmp <= 0;
    }
  }
}

function evaluateCondition<D extends SignDecimalLike<D>>(
  condition: SignFieldCondition | null | undefined,
  resolvedByKey: ReadonlyMap<string, ResolvedFieldRuntimeState>,
  Decimal: SignDecimalCtor<D>,
): boolean {
  if (!condition) return true;
  if (condition.rules.length === 0) return true;
  if (condition.mode === 'all') {
    return condition.rules.every((r) => evaluateConditionRule(r, resolvedByKey.get(r.fieldKey), Decimal));
  }
  return condition.rules.some((r) => evaluateConditionRule(r, resolvedByKey.get(r.fieldKey), Decimal));
}

function evaluateFormulaAstNode<D extends SignDecimalLike<D>>(
  node: SignFormulaAstNode,
  resolvedByKey: ReadonlyMap<string, ResolvedFieldRuntimeState>,
  Decimal: SignDecimalCtor<D>,
  maxAbs: D,
): D {
  switch (node.kind) {
    case 'number':
      return assertSignDecimalInRange(new Decimal(node.raw), maxAbs);
    case 'ident': {
      const numeric = resolveNumericString(resolvedByKey.get(node.fieldKey));
      if (!numeric.ok) {
        throw new Error('NON_NUMERIC_DEPENDENCY');
      }
      return assertSignDecimalInRange(new Decimal(numeric.value), maxAbs);
    }
    case 'unary': {
      const val = evaluateFormulaAstNode(node.arg, resolvedByKey, Decimal, maxAbs);
      return node.op === '-' ? assertSignDecimalInRange(new Decimal(0).minus(val), maxAbs) : val;
    }
    case 'binary': {
      const left = evaluateFormulaAstNode(node.left, resolvedByKey, Decimal, maxAbs);
      const right = evaluateFormulaAstNode(node.right, resolvedByKey, Decimal, maxAbs);
      switch (node.op) {
        case '+':
          return assertSignDecimalInRange(left.plus(right), maxAbs);
        case '-':
          return assertSignDecimalInRange(left.minus(right), maxAbs);
        case '*':
          return assertSignDecimalInRange(left.times(right), maxAbs);
        case '/': {
          if (right.isZero()) {
            throw new Error('DIVISION_BY_ZERO');
          }
          return assertSignDecimalInRange(left.div(right), maxAbs);
        }
      }
    }
    case 'compare': {
      const left = evaluateFormulaAstNode(node.left, resolvedByKey, Decimal, maxAbs);
      const right = evaluateFormulaAstNode(node.right, resolvedByKey, Decimal, maxAbs);
      const cmp = left.cmp(right);
      let matched = false;
      if (node.op === '=') matched = cmp === 0;
      else if (node.op === '!=') matched = cmp !== 0;
      else if (node.op === '<') matched = cmp < 0;
      else if (node.op === '<=') matched = cmp <= 0;
      else if (node.op === '>') matched = cmp > 0;
      else matched = cmp >= 0;
      return new Decimal(matched ? 1 : 0);
    }
    case 'call': {
      switch (node.fn) {
        case 'ROUND': {
          const val = evaluateFormulaAstNode(node.args[0]!, resolvedByKey, Decimal, maxAbs);
          const dpNode = node.args[1]!;
          const dp = dpNode.kind === 'number' ? Number(dpNode.raw) : 0;
          return assertSignDecimalInRange(val.toDecimalPlaces(dp), maxAbs);
        }
        case 'MIN': {
          let minVal = evaluateFormulaAstNode(node.args[0]!, resolvedByKey, Decimal, maxAbs);
          for (let i = 1; i < node.args.length; i += 1) {
            const nextVal = evaluateFormulaAstNode(node.args[i]!, resolvedByKey, Decimal, maxAbs);
            if (nextVal.cmp(minVal) < 0) {
              minVal = nextVal;
            }
          }
          return minVal;
        }
        case 'MAX': {
          let maxVal = evaluateFormulaAstNode(node.args[0]!, resolvedByKey, Decimal, maxAbs);
          for (let i = 1; i < node.args.length; i += 1) {
            const nextVal = evaluateFormulaAstNode(node.args[i]!, resolvedByKey, Decimal, maxAbs);
            if (nextVal.cmp(maxVal) > 0) {
              maxVal = nextVal;
            }
          }
          return maxVal;
        }
        case 'SUM': {
          let acc: D = new Decimal(0);
          for (const arg of node.args) {
            const nextVal = evaluateFormulaAstNode(arg, resolvedByKey, Decimal, maxAbs);
            acc = assertSignDecimalInRange(acc.plus(nextVal), maxAbs);
          }
          return acc;
        }
        case 'IF': {
          const condVal = evaluateFormulaAstNode(node.args[0]!, resolvedByKey, Decimal, maxAbs);
          const branch = !condVal.isZero() ? node.args[1]! : node.args[2]!;
          return evaluateFormulaAstNode(branch, resolvedByKey, Decimal, maxAbs);
        }
        case 'VAT': {
          const amount = evaluateFormulaAstNode(node.args[0]!, resolvedByKey, Decimal, maxAbs);
          const percent = evaluateFormulaAstNode(node.args[1]!, resolvedByKey, Decimal, maxAbs);
          return assertSignDecimalInRange(amount.times(percent).div(100), maxAbs);
        }
      }
    }
  }
}

export function evaluateSignFieldLogic<D extends SignDecimalLike<D>>(params: {
  fields: readonly SignEvaluatableField[];
  answers: Readonly<Record<string, SignFieldAnswerInput | undefined>>;
  dependencyValues?: Readonly<Record<string, SignDependencyFieldValue | string | null | undefined>> | undefined;
  Decimal: SignDecimalCtor<D>;
}): EvaluateSignFieldLogicResult {
  const { fields, answers, dependencyValues, Decimal } = params;
  const maxAbs = new Decimal(SIGN_FORMULA_MAX_ABS);
  const visibleByFieldId: Record<string, boolean> = {};
  const hiddenFieldIds: string[] = [];
  const computedFormulas: Record<string, string> = {};
  const formulaErrors: Record<string, SignFormulaEvalErrorCode> = {};
  const computedPricingTables: Record<string, SignPricingTableComputed> = {};
  const pricingTableErrors: Record<string, string> = {};

  const resolvedByKey = new Map<string, ResolvedFieldRuntimeState>();
  if (dependencyValues) {
    for (const [key, rawDep] of Object.entries(dependencyValues)) {
      if (!SIGN_FIELD_KEY_PATTERN.test(key)) continue;
      if (typeof rawDep === 'string') {
        const trimmed = rawDep.trim();
        resolvedByKey.set(key, {
          visible: true,
          fieldType: 'text',
          filled: trimmed.length > 0,
          valueText: trimmed,
          valueChecked: false,
        });
      } else if (rawDep && typeof rawDep === 'object') {
        const textVal = typeof rawDep.valueText === 'string' ? rawDep.valueText.trim() : '';
        const checkedVal = rawDep.valueChecked === true;
        const fieldType = typeof rawDep.fieldType === 'string' && rawDep.fieldType ? rawDep.fieldType : 'text';
        const filled =
          typeof rawDep.filled === 'boolean'
            ? rawDep.filled
            : fieldType === 'checkbox'
              ? checkedVal
              : textVal.length > 0;
        resolvedByKey.set(key, {
          visible: true,
          fieldType,
          filled,
          valueText: textVal,
          valueChecked: checkedVal,
        });
      }
    }
  }

  const indexByKey = new Map<string, number>();
  for (let i = 0; i < fields.length; i += 1) {
    const k = fields[i]!.fieldKey;
    if (k && SIGN_FIELD_KEY_PATTERN.test(k) && !indexByKey.has(k)) {
      indexByKey.set(k, i);
    }
  }

  const n = fields.length;
  const inDegree = Array.from({ length: n }, () => 0);
  const dependents: number[][] = Array.from({ length: n }, () => []);
  const edgeSet = new Set<string>();

  for (let i = 0; i < n; i += 1) {
    const f = fields[i]!;
    const refs = new Set<string>();
    for (const k of extractSignConditionReferences(f.condition)) refs.add(k);
    if (f.fieldType === 'formula' && f.formula) {
      for (const k of extractSignFormulaReferences(f.formula.expression)) refs.add(k);
    }
    for (const refKey of refs) {
      const targetIdx = indexByKey.get(refKey);
      if (targetIdx === undefined || targetIdx === i) continue;
      const edgeId = `${targetIdx}->${i}`;
      if (!edgeSet.has(edgeId)) {
        edgeSet.add(edgeId);
        dependents[targetIdx]!.push(i);
        inDegree[i] = (inDegree[i] ?? 0) + 1;
      }
    }
  }

  const queue: number[] = [];
  for (let i = 0; i < n; i += 1) {
    if (inDegree[i] === 0) queue.push(i);
  }
  const order: number[] = [];
  let head = 0;
  while (head < queue.length) {
    const u = queue[head]!;
    head += 1;
    order.push(u);
    for (const v of dependents[u]!) {
      inDegree[v] = (inDegree[v] ?? 0) - 1;
      if (inDegree[v] === 0) queue.push(v);
    }
  }

  const inOrderSet = new Set(order);
  for (const idx of order) {
    const f = fields[idx]!;
    const isUnconditionalType = SIGN_UNCONDITIONAL_FIELD_TYPES.has(f.fieldType);
    const visible = isUnconditionalType ? true : evaluateCondition(f.condition, resolvedByKey, Decimal);
    visibleByFieldId[f.id] = visible;

    if (!visible) {
      hiddenFieldIds.push(f.id);
      if (f.fieldKey) {
        resolvedByKey.set(f.fieldKey, {
          visible: false,
          fieldType: f.fieldType,
          filled: false,
          valueText: '',
          valueChecked: false,
        });
      }
      continue;
    }

    if (f.fieldType === 'formula') {
      if (!f.formula) {
        formulaErrors[f.id] = 'SYNTAX_ERROR';
        if (f.fieldKey) {
          resolvedByKey.set(f.fieldKey, {
            visible: true,
            fieldType: 'formula',
            filled: false,
            valueText: '',
            valueChecked: false,
          });
        }
        continue;
      }
      const parsed = parseSignFormulaAst(f.formula.expression);
      if (!parsed.ok) {
        formulaErrors[f.id] = 'SYNTAX_ERROR';
        if (f.fieldKey) {
          resolvedByKey.set(f.fieldKey, {
            visible: true,
            fieldType: 'formula',
            filled: false,
            valueText: '',
            valueChecked: false,
          });
        }
        continue;
      }
      try {
        const rawValue = evaluateFormulaAstNode(parsed.ast, resolvedByKey, Decimal, maxAbs);
        const rounded = assertSignDecimalInRange(rawValue.toDecimalPlaces(f.formula.decimals), maxAbs);
        const canonical = rounded.toFixed(f.formula.decimals);
        computedFormulas[f.id] = canonical;
        if (f.fieldKey) {
          resolvedByKey.set(f.fieldKey, {
            visible: true,
            fieldType: 'formula',
            filled: true,
            valueText: canonical,
            valueChecked: false,
          });
        }
      } catch (err: unknown) {
        const code = err instanceof Error ? err.message : '';
        if (code === 'DIVISION_BY_ZERO') {
          formulaErrors[f.id] = 'DIVISION_BY_ZERO';
        } else if (code === 'NON_NUMERIC_DEPENDENCY') {
          formulaErrors[f.id] = 'NON_NUMERIC_DEPENDENCY';
        } else if (code === 'OVERFLOW') {
          formulaErrors[f.id] = 'OVERFLOW';
        } else {
          formulaErrors[f.id] = 'SYNTAX_ERROR';
        }
        if (f.fieldKey) {
          resolvedByKey.set(f.fieldKey, {
            visible: true,
            fieldType: 'formula',
            filled: false,
            valueText: '',
            valueChecked: false,
          });
        }
      }
      continue;
    }

    if (f.fieldType === 'pricing_table') {
      const ans = answers[f.id];
      const rawSelectionText = (ans?.valueText ?? '').trim();
      if (rawSelectionText.length === 0) {
        if (f.fieldKey) {
          resolvedByKey.set(f.fieldKey, {
            visible: true,
            fieldType: 'pricing_table',
            filled: false,
            valueText: '',
            valueChecked: false,
          });
        }
        continue;
      }
      let parsedSelection: unknown = null;
      try {
        parsedSelection = JSON.parse(rawSelectionText) as unknown;
      } catch {
        pricingTableErrors[f.id] = 'Pricing table selection must be valid JSON';
        if (f.fieldKey) {
          resolvedByKey.set(f.fieldKey, {
            visible: true,
            fieldType: 'pricing_table',
            filled: false,
            valueText: '',
            valueChecked: false,
          });
        }
        continue;
      }
      const evaluated = evaluateSignPricingTable(f.options, parsedSelection, Decimal);
      if (!evaluated.ok) {
        pricingTableErrors[f.id] = evaluated.error;
        if (f.fieldKey) {
          resolvedByKey.set(f.fieldKey, {
            visible: true,
            fieldType: 'pricing_table',
            filled: false,
            valueText: '',
            valueChecked: false,
          });
        }
        continue;
      }
      computedPricingTables[f.id] = evaluated.result;
      if (f.fieldKey) {
        resolvedByKey.set(f.fieldKey, {
          visible: true,
          fieldType: 'pricing_table',
          filled: true,
          valueText: evaluated.result.grandTotal,
          valueChecked: false,
        });
      }
      continue;
    }

    const ans = answers[f.id];
    const valueText = (ans?.valueText ?? f.valueText ?? '').trim();
    const valueChecked = ans?.valueChecked === true;
    let filled = false;
    if (f.fieldType === 'signature' || f.fieldType === 'stamp' || f.fieldType === 'image') {
      filled = Boolean(ans?.signaturePngBase64);
    } else if (f.fieldType === 'initials') {
      filled = Boolean(ans?.signaturePngBase64 || valueText);
    } else if (f.fieldType === 'checkbox') {
      filled = valueChecked;
    } else if (f.fieldType === 'attachment') {
      filled = Boolean(ans?.hasAttachment);
    } else {
      filled = valueText.length > 0;
    }

    if (f.fieldKey) {
      resolvedByKey.set(f.fieldKey, {
        visible: true,
        fieldType: f.fieldType,
        filled,
        valueText,
        valueChecked,
      });
    }
  }

  for (let i = 0; i < n; i += 1) {
    if (!inOrderSet.has(i)) {
      const f = fields[i]!;
      visibleByFieldId[f.id] = true;
      if (f.fieldType === 'formula') {
        formulaErrors[f.id] = 'CYCLE_ERROR';
      }
    }
  }

  return {
    visibleByFieldId,
    hiddenFieldIds,
    computedFormulas,
    formulaErrors,
    computedPricingTables,
    pricingTableErrors,
  };
}

function addThousandsCommas(intDigits: string): string {
  if (intDigits.length <= 3) return intDigits;
  let out = '';
  let count = 0;
  for (let i = intDigits.length - 1; i >= 0; i -= 1) {
    if (count > 0 && count % 3 === 0) {
      out = `,${out}`;
    }
    out = `${intDigits[i]}${out}`;
    count += 1;
  }
  return out;
}

export function formatSignNumericValue(
  canonicalDecimal: string | null | undefined,
  options?: { decimals?: SignFormulaDecimals | undefined; currency?: SignFormulaCurrency | undefined } | undefined,
): string {
  const raw = (canonicalDecimal ?? '').trim();
  if (!raw || !SIGN_NUMERIC_VALUE_PATTERN.test(raw)) {
    return raw;
  }
  const negative = raw.startsWith('-');
  const unsigned = negative ? raw.slice(1) : raw;
  const dotIdx = unsigned.indexOf('.');
  const intPartRaw = dotIdx === -1 ? unsigned : unsigned.slice(0, dotIdx);
  const fracPartRaw = dotIdx === -1 ? '' : unsigned.slice(dotIdx + 1);
  const intPartClean = intPartRaw.replace(/^0+(?=\d)/, '') || '0';

  let fracOut = fracPartRaw;
  if (options?.decimals !== undefined) {
    if (options.decimals === 0) {
      fracOut = '';
    } else if (fracPartRaw.length < options.decimals) {
      fracOut = fracPartRaw.padEnd(options.decimals, '0');
    } else {
      fracOut = fracPartRaw.slice(0, options.decimals);
    }
  }

  const grouped = addThousandsCommas(intPartClean);
  const numberBody = fracOut.length > 0 ? `${grouped}.${fracOut}` : grouped;
  const currency = options?.currency ?? 'none';

  if (currency === 'VND') {
    return `${negative ? '-' : ''}${numberBody} VND`;
  }
  if (currency === 'USD') {
    return `${negative ? '-$' : '$'}${numberBody}`;
  }
  return `${negative ? '-' : ''}${numberBody}`;
}
