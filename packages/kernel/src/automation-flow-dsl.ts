// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic condition evaluator and safe single-pass template interpolator for Ludy Flows
// (#13408, Refs #13365, docs/plan/ludy-flows.md §4).
// Uses Decimal from @ludy/l10n-vn for all money/decimal comparisons, NFC-normalized lowercase substring
// checks (zero regex/ReDoS), and Map-only lookups blocking prototype keys and nested braces.
import { Decimal } from '@ludy/l10n-vn';
import {
  FLOW_LIMITS,
  type FlowConditionGroup,
  type FlowConditionLeaf,
  type FlowConditions,
} from '@ludy/kernel-contract';

function isBlockedKey(key: string): boolean {
  return key === '__proto__' || key === 'prototype' || Object.hasOwn(Object.prototype, key);
}

export type FlowFieldKind = 'decimal' | 'number' | 'string' | 'boolean';

export interface FlowFieldSpec {
  readonly kind: FlowFieldKind;
}

export type FlowFieldAllowlist = Readonly<Record<string, FlowFieldSpec>>;

export interface FlowSnapshotContext {
  readonly trigger: ReadonlyMap<string, unknown>;
  readonly steps: ReadonlyMap<string, ReadonlyMap<string, unknown>>;
}

function normalizeString(value: string): string {
  return value.normalize('NFC').toLowerCase();
}

function parseDecimalSafe(value: unknown): InstanceType<typeof Decimal> | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^-?\d+(\.\d+)?$/.test(trimmed)) return null;
    try {
      return new Decimal(trimmed);
    } catch {
      return null;
    }
  }
  return null;
}

function parseNumberSafe(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^-?\d+(\.\d+)?$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function isEmptyValue(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return value.trim().length === 0;
  return false;
}

function evaluateLeaf(
  leaf: FlowConditionLeaf,
  values: ReadonlyMap<string, unknown>,
  allowlist: FlowFieldAllowlist,
): boolean {
  if (!Object.hasOwn(allowlist, leaf.field)) {
    return false;
  }
  const spec = allowlist[leaf.field]!;
  const actual = values.get(leaf.field);

  if (leaf.op === 'is_empty') return isEmptyValue(actual);
  if (leaf.op === 'is_set') return !isEmptyValue(actual);
  if (actual === null || actual === undefined) return false;

  if (spec.kind === 'decimal') {
    const left = parseDecimalSafe(actual);
    if (!left) return false;
    if (leaf.op === 'in' || leaf.op === 'not_in') {
      if (!Array.isArray(leaf.value)) return false;
      let matched = false;
      for (const item of leaf.value) {
        const right = parseDecimalSafe(item);
        if (right && left.equals(right)) {
          matched = true;
          break;
        }
      }
      return leaf.op === 'in' ? matched : !matched;
    }
    const right = parseDecimalSafe(leaf.value);
    if (!right) return false;
    switch (leaf.op) {
      case 'eq':
        return left.equals(right);
      case 'neq':
        return !left.equals(right);
      case 'gt':
        return left.greaterThan(right);
      case 'gte':
        return left.greaterThanOrEqualTo(right);
      case 'lt':
        return left.lessThan(right);
      case 'lte':
        return left.lessThanOrEqualTo(right);
      default:
        return false;
    }
  }

  if (spec.kind === 'number') {
    const left = parseNumberSafe(actual);
    if (left === null) return false;
    if (leaf.op === 'in' || leaf.op === 'not_in') {
      if (!Array.isArray(leaf.value)) return false;
      let matched = false;
      for (const item of leaf.value) {
        const right = parseNumberSafe(item);
        if (right !== null && left === right) {
          matched = true;
          break;
        }
      }
      return leaf.op === 'in' ? matched : !matched;
    }
    const right = parseNumberSafe(leaf.value);
    if (right === null) return false;
    switch (leaf.op) {
      case 'eq':
        return left === right;
      case 'neq':
        return left !== right;
      case 'gt':
        return left > right;
      case 'gte':
        return left >= right;
      case 'lt':
        return left < right;
      case 'lte':
        return left <= right;
      default:
        return false;
    }
  }

  if (spec.kind === 'boolean') {
    if (typeof actual !== 'boolean' || typeof leaf.value !== 'boolean') return false;
    if (leaf.op === 'eq') return actual === leaf.value;
    if (leaf.op === 'neq') return actual !== leaf.value;
    return false;
  }

  // String field: NFC-normalized lowercase comparison, plain substring checks only.
  if (typeof actual !== 'string') return false;
  const left = normalizeString(actual);
  if (leaf.op === 'in' || leaf.op === 'not_in') {
    if (!Array.isArray(leaf.value)) return false;
    let matched = false;
    for (const item of leaf.value) {
      if (typeof item === 'string' && normalizeString(item) === left) {
        matched = true;
        break;
      }
    }
    return leaf.op === 'in' ? matched : !matched;
  }
  if (typeof leaf.value !== 'string') return false;
  const right = normalizeString(leaf.value);
  switch (leaf.op) {
    case 'eq':
      return left === right;
    case 'neq':
      return left !== right;
    case 'contains':
      return left.includes(right);
    case 'not_contains':
      return !left.includes(right);
    case 'starts_with':
      return left.startsWith(right);
    default:
      return false;
  }
}

export function validateConditionFields(
  conditions: FlowConditions | FlowConditionGroup,
  allowlist: FlowFieldAllowlist,
): string | null {
  let leaves = 0;
  const checkGroup = (group: FlowConditionGroup, depth: number): string | null => {
    if (depth > FLOW_LIMITS.MAX_CONDITION_DEPTH) {
      return `Condition group nesting exceeds max depth ${FLOW_LIMITS.MAX_CONDITION_DEPTH}`;
    }
    for (const item of group.rules) {
      if (item.kind === 'rule') {
        leaves += 1;
        if (leaves > FLOW_LIMITS.MAX_CONDITION_LEAVES) {
          return `Condition rule count exceeds max ${FLOW_LIMITS.MAX_CONDITION_LEAVES}`;
        }
        if (!Object.hasOwn(allowlist, item.field)) {
          return `Condition field '${item.field}' is not allowed for this trigger`;
        }
        const spec = allowlist[item.field]!;
        if ((item.op === 'gt' || item.op === 'gte' || item.op === 'lt' || item.op === 'lte') && spec.kind !== 'decimal' && spec.kind !== 'number') {
          return `Numeric operator '${item.op}' is not valid for field '${item.field}'`;
        }
        if ((item.op === 'contains' || item.op === 'not_contains' || item.op === 'starts_with') && spec.kind !== 'string') {
          return `String operator '${item.op}' is not valid for field '${item.field}'`;
        }
        if (spec.kind === 'decimal' && item.op !== 'is_set' && item.op !== 'is_empty') {
          if (item.op === 'in' || item.op === 'not_in') {
            if (!Array.isArray(item.value) || item.value.some((v) => parseDecimalSafe(v) === null)) {
              return `Decimal list condition on '${item.field}' must contain valid decimal strings`;
            }
          } else if (parseDecimalSafe(item.value) === null) {
            return `Decimal condition on '${item.field}' must use a valid decimal string`;
          }
        }
      } else {
        const err = checkGroup(item, depth + 1);
        if (err) return err;
      }
    }
    return null;
  };
  return checkGroup(conditions, 1);
}

export function evaluateFlowConditions(
  conditions: FlowConditions | FlowConditionGroup,
  values: ReadonlyMap<string, unknown>,
  allowlist: FlowFieldAllowlist,
): boolean {
  const evalGroup = (group: FlowConditionGroup, depth: number): boolean => {
    if (depth > FLOW_LIMITS.MAX_CONDITION_DEPTH) return false;
    if (group.rules.length === 0) return true;
    if (group.combinator === 'and') {
      for (const item of group.rules) {
        const ok = item.kind === 'rule' ? evaluateLeaf(item, values, allowlist) : evalGroup(item, depth + 1);
        if (!ok) return false;
      }
      return true;
    }
    for (const item of group.rules) {
      const ok = item.kind === 'rule' ? evaluateLeaf(item, values, allowlist) : evalGroup(item, depth + 1);
      if (ok) return true;
    }
    return false;
  };
  return evalGroup(conditions, 1);
}

export interface InterpolateResult {
  readonly text: string;
  readonly usedTainted: boolean;
}

// Single-pass token interpolation over Map-backed values.
// Supports {{trigger.<field>}} and {{steps.<step_id>.<field>}}.
// Blocks prototype keys and nested braces. Never re-parses substituted text.
export function interpolateFlowTemplate(
  template: string,
  context: FlowSnapshotContext,
  taintedStepIds: ReadonlySet<string>,
  maxLength: number,
): InterpolateResult {
  let out = '';
  let usedTainted = false;
  let cursor = 0;

  while (cursor < template.length) {
    const start = template.indexOf('{{', cursor);
    if (start === -1) {
      out += template.slice(cursor);
      break;
    }
    out += template.slice(cursor, start);
    const end = template.indexOf('}}', start + 2);
    if (end === -1) {
      out += template.slice(start);
      break;
    }
    const rawToken = template.slice(start + 2, end).trim();
    cursor = end + 2;

    if (rawToken.length === 0 || rawToken.includes('{') || rawToken.includes('}')) {
      continue;
    }
    const parts = rawToken.split('.');
    if (parts.some((p) => p.length === 0 || isBlockedKey(p))) {
      continue;
    }

    let resolved: unknown;
    if (parts[0] === 'trigger' && parts.length >= 2) {
      const fieldKey = parts.slice(1).join('.');
      resolved = context.trigger.get(fieldKey);
    } else if (parts[0] === 'steps' && parts.length >= 3) {
      const stepId = parts[1]!;
      const fieldKey = parts.slice(2).join('.');
      const stepMap = context.steps.get(stepId);
      if (stepMap) {
        resolved = stepMap.get(fieldKey);
        if (resolved === undefined && parts.length === 4) {
          const parent = stepMap.get(parts[2]!);
          const childKey = parts[3]!;
          if (parent && typeof parent === 'object' && !Array.isArray(parent) && Object.hasOwn(parent, childKey)) {
            resolved = (parent as Record<string, unknown>)[childKey];
          }
        }
        if (resolved !== undefined && taintedStepIds.has(stepId)) {
          usedTainted = true;
        }
      }
    }

    if (typeof resolved === 'string' || typeof resolved === 'number' || typeof resolved === 'boolean') {
      out += String(resolved);
    }
  }

  const trimmed = out.length > maxLength ? out.slice(0, maxLength) : out;
  return { text: trimmed, usedTainted };
}
