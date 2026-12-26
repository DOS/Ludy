// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain model, exact scaled-BigInt decimal-string variance/remaining/utilization math
// (zero JS floating-point math on money), staleness fencing, single-flight action lock,
// scoped idempotency store, and strongly-typed LudyClient RPC helpers for Mobile Project BOQ
// Budget Lines & Click-Only Metered @Vy BOQ Advisor (issue #12053, Wave 38B Slice 2).

import {
  isMfaRequired,
  isOrgAccessRevoked,
  isUnauthenticated,
  type LudyClient,
} from '@ludy/client';
import type { MessageKey } from '../../i18n.ts';
import { createIdempotencyKey, type Locale, type RandomBytesPort } from '../approvals/format.ts';
import { isLikelyNetworkError, readErrorCodeAndStatus } from '../approvals/model.ts';
import type {
  CachedBoqCategory,
  CachedBoqCurrency,
  CachedBoqLine,
  CachedBoqStatus,
  CachedBoqVarianceStatus,
  CachedProjectBoqSnapshot,
  TeamworkBoqCache,
} from './boq-cache.ts';
import {
  compareDecimalStrings,
  createScopedFieldOpsIdempotencyStore,
  formatScaledBigInt,
  parseDecimalToScaledBigInt,
  subtractDecimalStrings,
  sumDecimalMoneyStrings,
  type ScopedFieldOpsIdempotencyStore,
} from './field-ops-model.ts';
import type { TeamworkErrorKind } from './model.ts';

export const BOQ_CATEGORIES: readonly CachedBoqCategory[] = [
  'materials',
  'subcontractor',
  'labor',
  'equipment',
  'travel',
  'software',
  'overhead',
  'other',
];

export const BOQ_FILTER_MODES = ['all', 'active', 'attention', 'archived'] as const;
export type BoqFilterMode = (typeof BOQ_FILTER_MODES)[number];

type BoqDisplayStatus =
  | 'no_budget'
  | 'under'
  | 'warning'
  | 'over_committed'
  | 'over_budget';

export const MAX_BOQ_CODE_LEN = 32;
export const MAX_BOQ_NAME_LEN = 200;
export const MAX_BOQ_UNIT_LEN = 40;
export const MAX_BOQ_NOTE_LEN = 2000;
const BOQ_THRESHOLD_MIN = 1;
const BOQ_THRESHOLD_MAX = 200;
export const BOQ_THRESHOLD_DEFAULT = 80;

type BoqCreateApiResult = Awaited<ReturnType<LudyClient['projects']['budgetLines']['create']>>;
type BoqUpdateApiResult = Awaited<ReturnType<LudyClient['projects']['budgetLines']['update']>>;
type BoqBulkUpsertApiResult = Awaited<
  ReturnType<LudyClient['projects']['budgetLines']['bulkUpsert']>
>;
type BoqBatchAssignApiResult = Awaited<
  ReturnType<LudyClient['projects']['budgetLines']['batchAssign']>
>;
export type BoqVyAdviseApiResult = Awaited<
  ReturnType<LudyClient['projects']['budgetLines']['vyAdvise']>
>;
export type BoqVyAdvisorMode = Parameters<
  LudyClient['projects']['budgetLines']['vyAdvise']
>[0]['mode'];
export type BoqVyRetagSuggestion = BoqVyAdviseApiResult['retagSuggestions'][number];
type BoqVyAdvisorAiState = BoqVyAdviseApiResult['aiState'];
type BoqVyAdvisorFlagCode = BoqVyAdviseApiResult['flags'][number]['code'];
type BoqVyAdvisorConfidence = BoqVyRetagSuggestion['confidence'];
type BoqAssignKind = BoqVyRetagSuggestion['itemKind'];

export interface BoqClient {
  projects: {
    budgetLines: Pick<
      LudyClient['projects']['budgetLines'],
      'list' | 'varianceSummary' | 'create' | 'update' | 'bulkUpsert' | 'batchAssign' | 'vyAdvise'
    >;
  };
}

export interface BoqPickerOption {
  id: string;
  code: string;
  name: string;
  category: CachedBoqCategory;
  status: CachedBoqStatus;
}

type BoqErrorKind = TeamworkErrorKind | 'validation';

export type BoqActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      kind: BoqErrorKind;
      code: string | null;
      message: string | null;
      partialUpdatedCount?: number;
    };

type BoqLoadOutcome =
  | { ok: true; value: CachedProjectBoqSnapshot }
  | { ok: false; kind: TeamworkErrorKind; code: string | null; message: string | null };

export const sharedBoqIdempotencyStore: ScopedFieldOpsIdempotencyStore =
  createScopedFieldOpsIdempotencyStore();

export function shouldRetainBoqIdempotencyKeyAfterError(
  kind: BoqErrorKind,
  code?: string | null,
): boolean {
  if (code === 'IDEMPOTENCY_MISMATCH') return false;
  return kind === 'offline' || kind === 'generic' || kind === 'mfa';
}

// ============================================================================
// Staleness Fencing & Single-Flight Action Lock
// ============================================================================

interface BoqRequestToken {
  scopeKey: string;
  projectId: string;
  seq: number;
}

interface BoqRequestFence {
  next(scopeKey: string, projectId: string): BoqRequestToken;
  invalidate(): void;
  isCurrent(token: BoqRequestToken): boolean;
}

export function createBoqRequestFence(): BoqRequestFence {
  let activeScope = '';
  let activeProjectId = '';
  let counter = 0;
  return {
    next(scopeKey: string, projectId: string): BoqRequestToken {
      counter += 1;
      activeScope = scopeKey;
      activeProjectId = projectId;
      return { scopeKey, projectId, seq: counter };
    },
    invalidate(): void {
      counter += 1;
      activeScope = '';
      activeProjectId = '';
    },
    isCurrent(token: BoqRequestToken): boolean {
      return (
        token.seq === counter &&
        token.scopeKey === activeScope &&
        token.projectId === activeProjectId
      );
    },
  };
}

interface BoqActionLock {
  isBusy(key: string): boolean;
  tryAcquire(key: string): boolean;
  release(key: string): void;
  lockedKeys(): ReadonlySet<string>;
}

export function createBoqActionLock(): BoqActionLock {
  const active = new Set<string>();
  return {
    isBusy(key: string): boolean {
      return active.has(key);
    },
    tryAcquire(key: string): boolean {
      const k = key.trim();
      if (!k || active.has(k)) return false;
      active.add(k);
      return true;
    },
    release(key: string): void {
      active.delete(key.trim());
    },
    lockedKeys(): ReadonlySet<string> {
      return new Set(active);
    },
  };
}

// ============================================================================
// Pure BigInt Decimal-String Math & Variance Calculations (ZERO JS float math)
// ============================================================================

const NON_NEGATIVE_MONEY_4_RE = /^(?:0|[1-9]\d{0,13})(?:\.\d{1,4})?$/;
const VND_DOT_GROUPED_RE = /^[1-9]\d{0,2}(?:\.\d{3})+$/;
const VND_COMMA_GROUPED_RE = /^[1-9]\d{0,2}(?:,\d{3})+$/;
const VND_INT_ZERO_FRAC_RE = /^(\d{1,14})(?:\.0{1,4})?$/;
const THRESHOLD_INT_RE = /^\d{1,3}$/;

function formatScaledBigIntFixed(scaled: bigint, scaleDigits: number): string {
  const negative = scaled < 0n;
  const abs = negative ? -scaled : scaled;
  let factor = 1n;
  for (let i = 0; i < scaleDigits; i += 1) {
    factor *= 10n;
  }
  const intPart = abs / factor;
  const fracPart = abs % factor;
  const sign = negative ? '-' : '';
  return `${sign}${intPart.toString()}.${fracPart.toString().padStart(scaleDigits, '0')}`;
}

/**
 * Computes exact utilization percentage `(numerator / denominator) * 100` to 2 decimals using pure
 * BigInt integer arithmetic with half-up rounding. Returns null when `denominator <= 0`.
 */
export function computeBoqUtilizationPct(
  numerator: string,
  denominator: string,
): string | null {
  const numScaled = parseDecimalToScaledBigInt(numerator, 4);
  const denScaled = parseDecimalToScaledBigInt(denominator, 4);
  if (numScaled === null || denScaled === null || denScaled <= 0n) {
    return null;
  }
  const negative = numScaled < 0n;
  const absNum = negative ? -numScaled : numScaled;
  // Scale by 10_000 (100 for percentage * 100 for 2 decimal places) with half-up rounding.
  const scaledPct = (absNum * 10_000n + denScaled / 2n) / denScaled;
  return formatScaledBigIntFixed(negative ? -scaledPct : scaledPct, 2);
}

/**
 * Clamps a decimal percentage string (e.g. `"87.45"` or `"145.00"`) into an integer `0..100`
 * strictly via BigInt so progress bars never pass money/variance strings through JS floats.
 */
export function computeBoqProgressBarWidthPct(utilizationPct: string | null | undefined): number {
  if (!utilizationPct) return 0;
  const scaled = parseDecimalToScaledBigInt(utilizationPct, 2);
  if (scaled === null || scaled <= 0n) return 0;
  if (scaled >= 10_000n) return 100;
  const roundedWhole = (scaled + 50n) / 100n;
  const asInt = parseInt(roundedWhole.toString(), 10);
  if (Number.isNaN(asInt) || asInt <= 0) return 0;
  return asInt >= 100 ? 100 : asInt;
}

/**
 * Derives the 5-state variance badge matching Web `project-budget-lines-card.tsx` using pure
 * BigInt comparison (never JS floating-point numbers).
 */
export function deriveBudgetLineDisplayStatus(line: {
  varianceStatus: CachedBoqVarianceStatus;
  actualAmount: string;
  revisedAmount: string;
}): BoqDisplayStatus {
  if (line.varianceStatus === 'no_budget') return 'no_budget';
  if (line.varianceStatus === 'over_budget') {
    const cmp = compareDecimalStrings(line.actualAmount, line.revisedAmount, 4);
    if (cmp !== null && cmp > 0) return 'over_budget';
    return 'over_committed';
  }
  if (line.varianceStatus === 'warning') return 'warning';
  return 'under';
}

interface ComputedBoqLineVarianceMetrics {
  totalExposureAmount: string;
  remainingAmount: string;
  varianceAmount: string;
  actualUtilizationPct: string | null;
  exposureUtilizationPct: string | null;
  varianceStatus: CachedBoqVarianceStatus;
  displayStatus: BoqDisplayStatus;
  progressBarPct: number;
}

/**
 * Computes exact BOQ line variance metrics purely via BigInt decimal-string math.
 */
export function computeBoqLineVarianceMetrics(input: {
  revisedAmount: string;
  actualAmount: string;
  committedAmount: string;
  alertThresholdPct: number;
}): ComputedBoqLineVarianceMetrics {
  const totalExposureAmount = sumDecimalMoneyStrings([input.actualAmount, input.committedAmount]);
  const remainingAmount = subtractDecimalStrings(input.revisedAmount, totalExposureAmount, 4) ?? '0';
  const varianceAmount = subtractDecimalStrings(input.revisedAmount, input.actualAmount, 4) ?? '0';
  const actualUtilizationPct = computeBoqUtilizationPct(input.actualAmount, input.revisedAmount);
  const exposureUtilizationPct = computeBoqUtilizationPct(totalExposureAmount, input.revisedAmount);

  const revisedScaled = parseDecimalToScaledBigInt(input.revisedAmount, 4) ?? 0n;
  const exposureScaled = parseDecimalToScaledBigInt(totalExposureAmount, 4) ?? 0n;

  let varianceStatus: CachedBoqVarianceStatus;
  if (revisedScaled <= 0n) {
    varianceStatus = exposureScaled > 0n ? 'over_budget' : 'no_budget';
  } else if (exposureScaled > revisedScaled) {
    varianceStatus = 'over_budget';
  } else {
    const clampedThreshold = Math.min(
      BOQ_THRESHOLD_MAX,
      Math.max(BOQ_THRESHOLD_MIN, Math.trunc(input.alertThresholdPct)),
    );
    const thresholdScaled = BigInt(clampedThreshold) * 100n;
    const utilScaled = exposureUtilizationPct
      ? parseDecimalToScaledBigInt(exposureUtilizationPct, 2)
      : null;
    varianceStatus = utilScaled !== null && utilScaled >= thresholdScaled ? 'warning' : 'healthy';
  }

  const displayStatus = deriveBudgetLineDisplayStatus({
    varianceStatus,
    actualAmount: input.actualAmount,
    revisedAmount: input.revisedAmount,
  });

  return {
    totalExposureAmount,
    remainingAmount,
    varianceAmount,
    actualUtilizationPct,
    exposureUtilizationPct,
    varianceStatus,
    displayStatus,
    progressBarPct: computeBoqProgressBarWidthPct(exposureUtilizationPct),
  };
}

/**
 * Sums non-negative BOQ planned amounts across starter rows using pure BigInt math.
 */
export function sumBoqMoneyStrings(values: readonly string[]): string {
  return sumDecimalMoneyStrings(values);
}

// ============================================================================
// Contract-Aligned Input Validators
// ============================================================================

function hasControlChar(value: string): boolean {
  return value.includes('\u0000');
}

export function validateBoqCode(
  raw: string,
): { ok: true; value: string } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_BOQ_CODE_LEN || hasControlChar(trimmed)) {
    return { ok: false };
  }
  return { ok: true, value: trimmed };
}

export function validateBoqName(
  raw: string,
): { ok: true; value: string } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_BOQ_NAME_LEN || hasControlChar(trimmed)) {
    return { ok: false };
  }
  return { ok: true, value: trimmed };
}

function validateBoqUnit(
  raw: string,
): { ok: true; value: string | null } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  if (trimmed.length > MAX_BOQ_UNIT_LEN || hasControlChar(trimmed)) {
    return { ok: false };
  }
  return { ok: true, value: trimmed };
}

function validateBoqNote(
  raw: string,
): { ok: true; value: string | null } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  if (trimmed.length > MAX_BOQ_NOTE_LEN || hasControlChar(trimmed)) {
    return { ok: false };
  }
  return { ok: true, value: trimmed };
}

export function validateBoqAlertThresholdPct(
  raw: string,
): { ok: true; value: number } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: BOQ_THRESHOLD_DEFAULT };
  if (!THRESHOLD_INT_RE.test(trimmed)) return { ok: false };
  const parsed = parseInt(trimmed, 10);
  if (Number.isNaN(parsed) || parsed < BOQ_THRESHOLD_MIN || parsed > BOQ_THRESHOLD_MAX) {
    return { ok: false };
  }
  return { ok: true, value: parsed };
}

function normalizeBoqDecimalInput(
  raw: string,
  currency: CachedBoqCurrency,
  locale: Locale,
): string | null {
  const compact = raw.trim().replace(/\s+/g, '');
  if (!compact) return null;

  if (currency === 'VND') {
    if (VND_DOT_GROUPED_RE.test(compact)) {
      return compact.replace(/\./g, '');
    }
    if (VND_COMMA_GROUPED_RE.test(compact)) {
      return compact.replace(/,/g, '');
    }
    if (/^\d{1,14}$/.test(compact)) return compact;
    return null;
  }

  const hasDot = compact.includes('.');
  const hasComma = compact.includes(',');
  if (hasDot && hasComma) {
    const lastDot = compact.lastIndexOf('.');
    const lastComma = compact.lastIndexOf(',');
    if (lastComma > lastDot) {
      if (!/^\d{1,3}(?:\.\d{3})+(?:,\d{1,4})?$/.test(compact)) return null;
      return compact.replace(/\./g, '').replace(',', '.');
    }
    if (!/^\d{1,3}(?:,\d{3})+(?:\.\d{1,4})?$/.test(compact)) return null;
    return compact.replace(/,/g, '');
  }
  if (hasComma && !hasDot) {
    if (locale === 'en' && VND_COMMA_GROUPED_RE.test(compact)) {
      return compact.replace(/,/g, '');
    }
    if (/^\d{1,14},\d{1,4}$/.test(compact)) {
      return compact.replace(',', '.');
    }
    if (VND_COMMA_GROUPED_RE.test(compact)) {
      return compact.replace(/,/g, '');
    }
    return null;
  }
  if (hasDot && !hasComma) {
    if (locale === 'vi' && VND_DOT_GROUPED_RE.test(compact)) {
      return compact.replace(/\./g, '');
    }
    if (/^\d{1,14}\.\d{1,4}$/.test(compact)) {
      return compact;
    }
    return null;
  }
  return /^\d{1,14}$/.test(compact) ? compact : null;
}

function validateCanonicalBoqMoneyString(
  raw: string,
  currency: CachedBoqCurrency,
): { ok: true; value: string } | { ok: false } {
  const trimmed = raw.trim();
  if (!trimmed || !NON_NEGATIVE_MONEY_4_RE.test(trimmed)) return { ok: false };
  const scaleDigits = currency === 'VND' ? 0 : 4;
  if (currency === 'VND') {
    const zeroFrac = VND_INT_ZERO_FRAC_RE.exec(trimmed);
    if (!zeroFrac) return { ok: false };
    const intOnly = zeroFrac[1] ?? '';
    const scaled = parseDecimalToScaledBigInt(intOnly, 0);
    if (scaled === null || scaled < 0n) return { ok: false };
    const canonical = formatScaledBigInt(scaled, 0);
    return NON_NEGATIVE_MONEY_4_RE.test(canonical) ? { ok: true, value: canonical } : { ok: false };
  }
  const scaled = parseDecimalToScaledBigInt(trimmed, scaleDigits);
  if (scaled === null || scaled < 0n) return { ok: false };
  const canonical = formatScaledBigInt(scaled, scaleDigits);
  return NON_NEGATIVE_MONEY_4_RE.test(canonical) ? { ok: true, value: canonical } : { ok: false };
}

/**
 * Validates a non-negative BOQ budget amount string (allows `'0'`, enforces VND whole numbers
 * and up to 4 decimal places for USD/EUR, matching `zProjectBudgetLineMoneyInput`).
 */
export function validateBoqMoneyInput(
  raw: string,
  currency: CachedBoqCurrency = 'VND',
  locale: Locale = 'vi',
): { ok: true; value: string } | { ok: false } {
  const normalized = normalizeBoqDecimalInput(raw, currency, locale);
  if (!normalized) return { ok: false };
  // Normalize leading zeros like "00" -> "0", "005" -> "5" before regex check.
  const scaled = parseDecimalToScaledBigInt(normalized, currency === 'VND' ? 0 : 4);
  if (scaled === null || scaled < 0n) return { ok: false };
  const canonical = formatScaledBigInt(scaled, currency === 'VND' ? 0 : 4);
  if (!NON_NEGATIVE_MONEY_4_RE.test(canonical)) return { ok: false };
  return { ok: true, value: canonical };
}

// ============================================================================
// Label & Tone Helpers
// ============================================================================

export function boqFilterLabelKey(mode: BoqFilterMode): MessageKey {
  switch (mode) {
    case 'active':
      return 'teamwork.boq.filter.active';
    case 'attention':
      return 'teamwork.boq.filter.attention';
    case 'archived':
      return 'teamwork.boq.filter.archived';
    default:
      return 'teamwork.boq.filter.all';
  }
}

export function boqCategoryLabelKey(category: CachedBoqCategory): MessageKey {
  switch (category) {
    case 'materials':
      return 'teamwork.boq.category.materials';
    case 'subcontractor':
      return 'teamwork.boq.category.subcontractor';
    case 'labor':
      return 'teamwork.boq.category.labor';
    case 'equipment':
      return 'teamwork.boq.category.equipment';
    case 'travel':
      return 'teamwork.boq.category.travel';
    case 'software':
      return 'teamwork.boq.category.software';
    case 'overhead':
      return 'teamwork.boq.category.overhead';
    default:
      return 'teamwork.boq.category.other';
  }
}

export interface BoqEditBaseline {
  code: string;
  name: string;
  category: CachedBoqCategory;
  unit: string;
  plannedAmount: string;
  revisedAmount: string;
  baselinePlannedRaw: string;
  baselineRevisedRaw: string;
  changeOrderId: string | null;
  thresholdPct: string;
  note: string;
}

interface BoqEditDraft {
  code: string;
  name: string;
  category: CachedBoqCategory;
  unit: string;
  plannedAmount: string;
  revisedAmount: string;
  thresholdPct: string;
  note: string;
}

interface BoqEditPatch {
  code?: string;
  name?: string;
  category?: CachedBoqCategory;
  unit?: string;
  plannedAmount?: string;
  revisedAmount?: string;
  alertThresholdPct?: string;
  note?: string;
}

/**
 * Mirrors planned-amount edits into revisedAmount while the user has not explicitly touched
 * revisedAmount and the line had no prior revision (baseline planned equals revised AND no
 * changeOrderId). Matches kernel `budgetLines.update` auto-sync semantics.
 */
export function shouldMirrorBoqRevisedFromPlanned(input: {
  baseline: BoqEditBaseline | null;
  revisedTouched: boolean;
}): boolean {
  if (!input.baseline || input.revisedTouched || input.baseline.changeOrderId !== null) {
    return false;
  }
  return (
    (compareDecimalStrings(
      input.baseline.baselineRevisedRaw,
      input.baseline.baselinePlannedRaw,
      4,
    ) ?? 1) === 0
  );
}

/**
 * Builds the minimal BOQ edit patch from draft vs baseline. When the manager explicitly touches
 * `revisedAmount`, it is always included in the patch even if its text matches the baseline so
 * editing `plannedAmount` does not let the server silently overwrite `revisedAmount`.
 */
export function buildBoqEditPatch(input: {
  baseline: BoqEditBaseline | null;
  draft: BoqEditDraft;
  revisedTouched: boolean;
}): BoqEditPatch {
  const { baseline, draft, revisedTouched } = input;
  const patch: BoqEditPatch = {};
  if (!baseline || draft.code.trim() !== baseline.code.trim()) patch.code = draft.code;
  if (!baseline || draft.name.trim() !== baseline.name.trim()) patch.name = draft.name;
  if (!baseline || draft.category !== baseline.category) patch.category = draft.category;
  if (!baseline || draft.unit.trim() !== baseline.unit.trim()) patch.unit = draft.unit;
  if (!baseline || draft.plannedAmount.trim() !== baseline.plannedAmount.trim()) {
    patch.plannedAmount = draft.plannedAmount;
  }
  const mirrorRevised = shouldMirrorBoqRevisedFromPlanned({ baseline, revisedTouched });
  const revisedChanged =
    !baseline || draft.revisedAmount.trim() !== baseline.revisedAmount.trim();
  if (revisedTouched || (revisedChanged && !mirrorRevised)) {
    patch.revisedAmount = draft.revisedAmount;
  }
  if (!baseline || draft.thresholdPct.trim() !== baseline.thresholdPct.trim()) {
    patch.alertThresholdPct = draft.thresholdPct;
  }
  if (!baseline || draft.note.trim() !== baseline.note.trim()) patch.note = draft.note;
  return patch;
}

export function boqStatusLabelKey(status: CachedBoqStatus): MessageKey {
  switch (status) {
    case 'locked':
      return 'teamwork.boq.status.locked';
    case 'archived':
      return 'teamwork.boq.status.archived';
    default:
      return 'teamwork.boq.status.active';
  }
}

export function boqDisplayStatusLabelKey(status: BoqDisplayStatus): MessageKey {
  switch (status) {
    case 'over_budget':
      return 'teamwork.boq.variance.over_budget';
    case 'over_committed':
      return 'teamwork.boq.variance.over_committed';
    case 'warning':
      return 'teamwork.boq.variance.warning';
    case 'under':
      return 'teamwork.boq.variance.under';
    default:
      return 'teamwork.boq.variance.no_budget';
  }
}

export function boqDisplayStatusTone(
  status: BoqDisplayStatus,
): 'danger' | 'warn' | 'success' | 'info' {
  switch (status) {
    case 'over_budget':
      return 'danger';
    case 'over_committed':
    case 'warning':
      return 'warn';
    case 'under':
      return 'success';
    default:
      return 'info';
  }
}

export function boqVyAiStateLabelKey(aiState: BoqVyAdvisorAiState): MessageKey | null {
  switch (aiState) {
    case 'off':
      return 'teamwork.boq.vy.aiState.off';
    case 'paused':
      return 'teamwork.boq.vy.aiState.paused';
    case 'budget':
      return 'teamwork.boq.vy.aiState.budget';
    case 'forbidden':
      return 'teamwork.boq.vy.aiState.forbidden';
    case 'busy':
      return 'teamwork.boq.vy.aiState.busy';
    case 'refused':
      return 'teamwork.boq.vy.aiState.refused';
    case 'unavailable':
      return 'teamwork.boq.vy.aiState.unavailable';
    default:
      return null;
  }
}

export function boqVyFlagLabelKey(code: BoqVyAdvisorFlagCode): MessageKey {
  switch (code) {
    case 'LINE_OVER_BUDGET':
      return 'teamwork.boq.vy.flag.LINE_OVER_BUDGET';
    case 'LINE_NEAR_THRESHOLD':
      return 'teamwork.boq.vy.flag.LINE_NEAR_THRESHOLD';
    case 'COMMITTED_EXPOSURE_SPIKE':
      return 'teamwork.boq.vy.flag.COMMITTED_EXPOSURE_SPIKE';
    case 'UNALLOCATED_COST_POOL':
      return 'teamwork.boq.vy.flag.UNALLOCATED_COST_POOL';
    case 'BUDGET_ALLOCATION_MISMATCH':
      return 'teamwork.boq.vy.flag.BUDGET_ALLOCATION_MISMATCH';
    default:
      return 'teamwork.boq.vy.flag.NO_BUDGET_LINES';
  }
}

export function boqAssignKindLabelKey(kind: BoqAssignKind): MessageKey {
  switch (kind) {
    case 'expense':
      return 'teamwork.boq.vy.kind.expense';
    case 'material_issue':
      return 'teamwork.boq.vy.kind.material_issue';
    case 'work_order':
      return 'teamwork.boq.vy.kind.work_order';
    default:
      return 'teamwork.boq.vy.kind.cash_advance';
  }
}

export function boqConfidenceLabelKey(confidence: BoqVyAdvisorConfidence): MessageKey {
  switch (confidence) {
    case 'high':
      return 'teamwork.boq.vy.confidence.high';
    case 'medium':
      return 'teamwork.boq.vy.confidence.medium';
    default:
      return 'teamwork.boq.vy.confidence.low';
  }
}

// ============================================================================
// Filter, Grouping & Cache Purge Helpers
// ============================================================================

export function filterBoqLines(
  lines: readonly CachedBoqLine[],
  mode: BoqFilterMode,
): CachedBoqLine[] {
  if (mode === 'all') return lines.slice();
  if (mode === 'archived') return lines.filter((line) => line.status === 'archived');
  if (mode === 'active') return lines.filter((line) => line.status !== 'archived');
  return lines.filter((line) => {
    if (line.status === 'archived') return false;
    return line.varianceStatus === 'over_budget' || line.varianceStatus === 'warning';
  });
}

export function countBoqLinesByFilter(
  lines: readonly CachedBoqLine[],
): Record<BoqFilterMode, number> {
  let active = 0;
  let attention = 0;
  let archived = 0;
  for (const line of lines) {
    if (line.status === 'archived') {
      archived += 1;
    } else {
      active += 1;
      if (line.varianceStatus === 'over_budget' || line.varianceStatus === 'warning') {
        attention += 1;
      }
    }
  }
  return {
    all: lines.length,
    active,
    attention,
    archived,
  };
}

/**
 * Groups selected @Vy re-tag suggestions by target `suggestedBudgetLineId` so each target line
 * receives a single idempotent `batchAssign` call with `onlyIfUnallocated: true`.
 */
export function groupBoqRetagSuggestionsByLine(
  suggestions: readonly BoqVyRetagSuggestion[],
): Array<{
  budgetLineId: string;
  items: Array<{ kind: BoqAssignKind; id: string }>;
}> {
  const byLine = new Map<string, Array<{ kind: BoqAssignKind; id: string }>>();
  const seenItems = new Set<string>();
  for (const suggestion of suggestions) {
    const itemKey = `${suggestion.itemKind}:${suggestion.itemId}`;
    if (seenItems.has(itemKey)) continue;
    seenItems.add(itemKey);
    const existing = byLine.get(suggestion.suggestedBudgetLineId);
    const entry = { kind: suggestion.itemKind, id: suggestion.itemId };
    if (existing) {
      existing.push(entry);
    } else {
      byLine.set(suggestion.suggestedBudgetLineId, [entry]);
    }
  }
  return [...byLine.entries()].map(([budgetLineId, items]) => ({ budgetLineId, items }));
}

export async function purgeBoqCacheOnError(input: {
  kind: TeamworkErrorKind;
  cache: Pick<TeamworkBoqCache, 'removeProject' | 'clearScope'>;
  scope: { serverUrl: string; orgId: string; userId: string } | null;
  projectId: string;
}): Promise<'project' | 'scope' | 'none'> {
  if (!input.scope) return 'none';
  try {
    if (input.kind === 'forbidden' || input.kind === 'not-found') {
      await input.cache.removeProject(input.scope, input.projectId);
      return 'project';
    }
    if (input.kind === 'auth' || input.kind === 'module-disabled') {
      await input.cache.clearScope(input.scope);
      return 'scope';
    }
  } catch {
    // Best-effort purge: never propagate Keychain errors to callers.
  }
  return 'none';
}

// ============================================================================
// Error Normalization & Server RPC Helpers
// ============================================================================

function normalizeBoqError(
  error: unknown,
  onKernelError?: (err: unknown) => void,
): { ok: false; kind: TeamworkErrorKind; code: string | null; message: string | null } {
  onKernelError?.(error);
  const { code, status } = readErrorCodeAndStatus(error);
  const message =
    error instanceof Error && typeof error.message === 'string' && error.message.trim().length > 0
      ? error.message.trim()
      : null;

  if (isUnauthenticated(error) || isOrgAccessRevoked(error)) {
    return { ok: false, kind: 'auth', code, message };
  }
  if (isMfaRequired(error)) {
    return { ok: false, kind: 'mfa', code, message };
  }
  if (code === 'MODULE_OFF' || code === 'MODULE_DISABLED' || code === 'PROJECTS_DISABLED') {
    return { ok: false, kind: 'module-disabled', code, message };
  }
  if (status === 403 || code === 'FORBIDDEN' || code === 'INSUFFICIENT_ROLE') {
    return { ok: false, kind: 'forbidden', code, message };
  }
  if (status === 404 || code === 'NOT_FOUND' || code === 'PROJECT_NOT_FOUND') {
    return { ok: false, kind: 'not-found', code, message };
  }
  if (
    status === 409 ||
    code === 'CONFLICT' ||
    code === 'DUPLICATE_CODE' ||
    code === 'BUDGET_LINE_CODE_EXISTS' ||
    code === 'IDEMPOTENCY_MISMATCH'
  ) {
    return { ok: false, kind: 'conflict', code, message };
  }
  if (isLikelyNetworkError(error)) {
    return { ok: false, kind: 'offline', code, message };
  }
  return { ok: false, kind: 'generic', code, message };
}

/**
 * Loads full project BOQ lines and variance summary from the server.
 * Zero AI auto-spend: never invokes `vyAdvise`.
 */
export async function loadProjectBoqFromServer(input: {
  client: Pick<BoqClient, 'projects'>;
  projectId: string;
  projectName: string;
  savedAt?: number;
  isOffline?: boolean;
  onKernelError?: (err: unknown) => void;
}): Promise<BoqLoadOutcome> {
  if (input.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  const savedAt = input.savedAt ?? Date.now();
  try {
    const [listRes, varianceRes] = await Promise.all([
      input.client.projects.budgetLines.list({
        projectId: input.projectId,
        includeArchived: true,
      }),
      input.client.projects.budgetLines.varianceSummary({
        projectId: input.projectId,
        includeArchived: true,
      }),
    ]);

    const lines: CachedBoqLine[] = varianceRes.lines.map((item) => ({
      id: item.id,
      projectId: item.projectId,
      code: item.code,
      name: item.name,
      category: item.category,
      unit: item.unit,
      plannedQuantity: item.plannedQuantity,
      plannedUnitRate: item.plannedUnitRate,
      plannedAmount: item.plannedAmount,
      revisedAmount: item.revisedAmount,
      currency: item.currency,
      changeOrderId: item.changeOrderId,
      sourceKind: item.sourceKind,
      alertThresholdPct: item.alertThresholdPct,
      status: item.status,
      sortOrder: item.sortOrder,
      note: item.note,
      actualExpenseAmount: item.actualExpenseAmount,
      actualMaterialAmount: item.actualMaterialAmount,
      actualAmount: item.actualAmount,
      committedWorkOrderAmount: item.committedWorkOrderAmount,
      committedAdvanceAmount: item.committedAdvanceAmount,
      committedAmount: item.committedAmount,
      totalExposureAmount: item.totalExposureAmount,
      remainingAmount: item.remainingAmount,
      varianceAmount: item.varianceAmount,
      actualUtilizationPct: item.actualUtilizationPct,
      exposureUtilizationPct: item.exposureUtilizationPct,
      varianceStatus: item.varianceStatus,
      expenseCount: item.expenseCount,
      materialIssueCount: item.materialIssueCount,
      openWorkOrderCount: item.openWorkOrderCount,
      openAdvanceCount: item.openAdvanceCount,
      updatedAt: item.updatedAt,
    }));

    const snapshot: CachedProjectBoqSnapshot = {
      projectId: input.projectId,
      projectName: input.projectName,
      projectCurrency: varianceRes.projectCurrency ?? listRes.projectCurrency,
      savedAt,
      canManage: listRes.canManageProject,
      canWrite: listRes.canWrite,
      lines,
      linesTotal: lines.length,
      linesTruncated: false,
      unallocated: { ...varianceRes.unallocated },
      totals: { ...varianceRes.totals },
    };

    return { ok: true, value: snapshot };
  } catch (error) {
    return normalizeBoqError(error, input.onKernelError);
  }
}

/**
 * Loads BOQ lines for Field Ops cost-line pickers and badges (online first, Keychain cache fallback
 * only when offline or on transient failures). Auth, forbidden, not-found, and module-disabled
 * responses purge the cached BOQ data and return `[]` immediately to prevent cross-revocation leaks.
 */
export async function loadBoqPickerOptions(input: {
  client: {
    projects: {
      budgetLines?: Pick<LudyClient['projects']['budgetLines'], 'list'> | undefined;
    };
  };
  cache?:
    | Pick<TeamworkBoqCache, 'loadProject' | 'loadByVerifiedSlug' | 'removeProject' | 'clearScope'>
    | undefined;
  cacheScope?: { serverUrl: string; orgId: string; userId: string } | null | undefined;
  verifiedSlugFallback?: { serverUrl: string; orgSlug: string; userId: string } | null | undefined;
  projectId: string;
  isOffline?: boolean;
  onKernelError?: (err: unknown) => void;
}): Promise<BoqPickerOption[]> {
  if (!input.isOffline && input.client.projects.budgetLines) {
    try {
      const res = await input.client.projects.budgetLines.list({
        projectId: input.projectId,
        includeArchived: true,
      });
      return res.lines.map((line) => ({
        id: line.id,
        code: line.code,
        name: line.name,
        category: line.category,
        status: line.status,
      }));
    } catch (error) {
      const normalized = normalizeBoqError(error, input.onKernelError);
      if (
        normalized.kind === 'auth' ||
        normalized.kind === 'forbidden' ||
        normalized.kind === 'not-found' ||
        normalized.kind === 'module-disabled'
      ) {
        if (input.cache) {
          await purgeBoqCacheOnError({
            kind: normalized.kind,
            cache: input.cache,
            scope: input.cacheScope ?? null,
            projectId: input.projectId,
          });
        }
        return [];
      }
      // Fall through to cached BOQ lines only on offline/transient failures.
    }
  }
  if (input.cache) {
    try {
      let cached: CachedProjectBoqSnapshot | null = null;
      if (input.cacheScope) {
        cached = await input.cache.loadProject(input.cacheScope, input.projectId);
      } else if (input.verifiedSlugFallback) {
        const verified = await input.cache.loadByVerifiedSlug(
          input.verifiedSlugFallback.serverUrl,
          input.verifiedSlugFallback.orgSlug,
          input.verifiedSlugFallback.userId,
        );
        cached = verified?.projects.find((p) => p.projectId === input.projectId) ?? null;
      }
      if (cached) {
        return cached.lines.map((line) => ({
          id: line.id,
          code: line.code,
          name: line.name,
          category: line.category,
          status: line.status,
        }));
      }
    } catch {
      return [];
    }
  }
  return [];
}

export async function createBoqLineOnServer(input: {
  client: Pick<BoqClient, 'projects'>;
  crypto: RandomBytesPort;
  projectId: string;
  currency: CachedBoqCurrency;
  code: string;
  name: string;
  category: CachedBoqCategory;
  unit?: string;
  plannedAmount: string;
  alertThresholdPct?: string;
  note?: string;
  locale?: Locale;
  isOffline?: boolean;
  idempotencyKey?: string;
  onKernelError?: (err: unknown) => void;
}): Promise<BoqActionOutcome<BoqCreateApiResult>> {
  if (input.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  const codeCheck = validateBoqCode(input.code);
  if (!codeCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_CODE', message: null };
  }
  const nameCheck = validateBoqName(input.name);
  if (!nameCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_NAME', message: null };
  }
  const amountCheck = validateBoqMoneyInput(
    input.plannedAmount,
    input.currency,
    input.locale ?? 'vi',
  );
  if (!amountCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_AMOUNT', message: null };
  }
  const unitCheck = validateBoqUnit(input.unit ?? '');
  if (!unitCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_UNIT', message: null };
  }
  const thresholdCheck = validateBoqAlertThresholdPct(input.alertThresholdPct ?? '');
  if (!thresholdCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_THRESHOLD', message: null };
  }
  const noteCheck = validateBoqNote(input.note ?? '');
  if (!noteCheck.ok) {
    return { ok: false, kind: 'validation', code: 'INVALID_NOTE', message: null };
  }

  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  try {
    const value = await input.client.projects.budgetLines.create({
      projectId: input.projectId,
      code: codeCheck.value,
      name: nameCheck.value,
      category: input.category,
      ...(unitCheck.value !== null ? { unit: unitCheck.value } : {}),
      plannedAmount: amountCheck.value,
      alertThresholdPct: thresholdCheck.value,
      ...(noteCheck.value !== null ? { note: noteCheck.value } : {}),
      sourceKind: 'manual',
      idempotencyKey,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeBoqError(error, input.onKernelError);
  }
}

export async function updateBoqLineOnServer(input: {
  client: Pick<BoqClient, 'projects'>;
  crypto: RandomBytesPort;
  projectId: string;
  budgetLineId: string;
  currency: CachedBoqCurrency;
  code?: string;
  name?: string;
  category?: CachedBoqCategory;
  unit?: string;
  plannedAmount?: string;
  revisedAmount?: string;
  alertThresholdPct?: string;
  status?: CachedBoqStatus;
  note?: string;
  locale?: Locale;
  isOffline?: boolean;
  idempotencyKey?: string;
  onKernelError?: (err: unknown) => void;
}): Promise<BoqActionOutcome<BoqUpdateApiResult>> {
  if (input.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }

  let validCode: string | undefined;
  if (input.code !== undefined) {
    const c = validateBoqCode(input.code);
    if (!c.ok) return { ok: false, kind: 'validation', code: 'INVALID_CODE', message: null };
    validCode = c.value;
  }
  let validName: string | undefined;
  if (input.name !== undefined) {
    const n = validateBoqName(input.name);
    if (!n.ok) return { ok: false, kind: 'validation', code: 'INVALID_NAME', message: null };
    validName = n.value;
  }
  let validUnit: string | null | undefined;
  if (input.unit !== undefined) {
    const u = validateBoqUnit(input.unit);
    if (!u.ok) return { ok: false, kind: 'validation', code: 'INVALID_UNIT', message: null };
    validUnit = u.value;
  }
  let validPlanned: string | undefined;
  if (input.plannedAmount !== undefined) {
    const p = validateBoqMoneyInput(input.plannedAmount, input.currency, input.locale ?? 'vi');
    if (!p.ok) return { ok: false, kind: 'validation', code: 'INVALID_AMOUNT', message: null };
    validPlanned = p.value;
  }
  let validRevised: string | undefined;
  if (input.revisedAmount !== undefined) {
    const r = validateBoqMoneyInput(input.revisedAmount, input.currency, input.locale ?? 'vi');
    if (!r.ok) return { ok: false, kind: 'validation', code: 'INVALID_AMOUNT', message: null };
    validRevised = r.value;
  }
  let validThreshold: number | undefined;
  if (input.alertThresholdPct !== undefined) {
    const th = validateBoqAlertThresholdPct(input.alertThresholdPct);
    if (!th.ok) return { ok: false, kind: 'validation', code: 'INVALID_THRESHOLD', message: null };
    validThreshold = th.value;
  }
  let validNote: string | null | undefined;
  if (input.note !== undefined) {
    const nt = validateBoqNote(input.note);
    if (!nt.ok) return { ok: false, kind: 'validation', code: 'INVALID_NOTE', message: null };
    validNote = nt.value;
  }

  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  try {
    const value = await input.client.projects.budgetLines.update({
      projectId: input.projectId,
      budgetLineId: input.budgetLineId,
      ...(validCode !== undefined ? { code: validCode } : {}),
      ...(validName !== undefined ? { name: validName } : {}),
      ...(input.category !== undefined ? { category: input.category } : {}),
      ...(validUnit !== undefined ? { unit: validUnit } : {}),
      ...(validPlanned !== undefined ? { plannedAmount: validPlanned } : {}),
      ...(validRevised !== undefined ? { revisedAmount: validRevised } : {}),
      ...(validThreshold !== undefined ? { alertThresholdPct: validThreshold } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(validNote !== undefined ? { note: validNote } : {}),
      idempotencyKey,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeBoqError(error, input.onKernelError);
  }
}

/**
 * Click-only metered @Vy BOQ Advisor invocation. NEVER called automatically on mount or refresh.
 * Works 100% when AI is off (kernel returns deterministic analysis with `source: 'deterministic'`).
 */
export async function requestVyBoqAdviceOnServer(input: {
  client: Pick<BoqClient, 'projects'>;
  projectId: string;
  mode: BoqVyAdvisorMode;
  locale: Locale;
  isOffline?: boolean;
  onKernelError?: (err: unknown) => void;
}): Promise<BoqActionOutcome<BoqVyAdviseApiResult>> {
  if (input.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const value = await input.client.projects.budgetLines.vyAdvise({
      projectId: input.projectId,
      mode: input.mode,
      locale: input.locale,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeBoqError(error, input.onKernelError);
  }
}

/**
 * Applies human-confirmed @Vy starter BOQ rows via `bulkUpsert` with `onConflict: 'skip'`.
 * Set `canonicalAmounts: true` when rows already carry canonical dot-decimal strings so
 * locale grouping rules are never applied twice.
 */
export async function applyBoqStarterRowsOnServer(input: {
  client: Pick<BoqClient, 'projects'>;
  crypto: RandomBytesPort;
  projectId: string;
  expectedCurrency: CachedBoqCurrency;
  rows: ReadonlyArray<{
    code: string;
    name: string;
    category: CachedBoqCategory;
    unit: string | null;
    plannedAmount: string;
    alertThresholdPct: number;
  }>;
  canonicalAmounts?: boolean;
  locale?: Locale;
  isOffline?: boolean;
  idempotencyKey?: string;
  onKernelError?: (err: unknown) => void;
}): Promise<BoqActionOutcome<BoqBulkUpsertApiResult>> {
  if (input.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  if (input.rows.length === 0) {
    return { ok: false, kind: 'validation', code: 'EMPTY_ROWS', message: null };
  }
  const items: Parameters<LudyClient['projects']['budgetLines']['bulkUpsert']>[0]['items'] = [];
  for (let i = 0; i < input.rows.length; i += 1) {
    const row = input.rows[i]!;
    const codeCheck = validateBoqCode(row.code);
    if (!codeCheck.ok) {
      return { ok: false, kind: 'validation', code: 'INVALID_CODE', message: null };
    }
    const nameCheck = validateBoqName(row.name);
    if (!nameCheck.ok) {
      return { ok: false, kind: 'validation', code: 'INVALID_NAME', message: null };
    }
    const amountCheck = input.canonicalAmounts
      ? validateCanonicalBoqMoneyString(row.plannedAmount, input.expectedCurrency)
      : validateBoqMoneyInput(row.plannedAmount, input.expectedCurrency, input.locale ?? 'vi');
    if (!amountCheck.ok) {
      return { ok: false, kind: 'validation', code: 'INVALID_AMOUNT', message: null };
    }
    const rawThreshold = Number.isFinite(row.alertThresholdPct)
      ? Math.trunc(row.alertThresholdPct)
      : BOQ_THRESHOLD_DEFAULT;
    items.push({
      code: codeCheck.value,
      name: nameCheck.value,
      category: row.category,
      ...(row.unit ? { unit: row.unit } : {}),
      plannedAmount: amountCheck.value,
      alertThresholdPct: Math.min(BOQ_THRESHOLD_MAX, Math.max(BOQ_THRESHOLD_MIN, rawThreshold)),
      sourceKind: 'template',
      sortOrder: (i + 1) * 10,
    });
  }

  const idempotencyKey = input.idempotencyKey ?? createIdempotencyKey(input.crypto);
  try {
    const value = await input.client.projects.budgetLines.bulkUpsert({
      projectId: input.projectId,
      expectedCurrency: input.expectedCurrency,
      onConflict: 'skip',
      items,
      idempotencyKey,
    });
    return { ok: true, value };
  } catch (error) {
    return normalizeBoqError(error, input.onKernelError);
  }
}

interface BoqBatchRetagSummary {
  updatedCount: number;
  skippedCount: number;
  batches: BoqBatchAssignApiResult[];
}

/**
 * Applies human-confirmed @Vy re-tag suggestions grouped by `suggestedBudgetLineId` using
 * `batchAssign` with `onlyIfUnallocated: true` so existing assignments are never overwritten.
 */
export async function applyBoqRetagSuggestionsOnServer(input: {
  client: Pick<BoqClient, 'projects'>;
  crypto: RandomBytesPort;
  projectId: string;
  suggestions: readonly BoqVyRetagSuggestion[];
  isOffline?: boolean;
  idempotencyKeyForLine?: (budgetLineId: string, batchIndex: number) => string;
  onKernelError?: (err: unknown) => void;
}): Promise<BoqActionOutcome<BoqBatchRetagSummary>> {
  if (input.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  const groups = groupBoqRetagSuggestionsByLine(input.suggestions);
  if (groups.length === 0) {
    return { ok: false, kind: 'validation', code: 'EMPTY_SELECTION', message: null };
  }

  const batches: BoqBatchAssignApiResult[] = [];
  let updatedCount = 0;
  let skippedCount = 0;

  try {
    for (let i = 0; i < groups.length; i += 1) {
      const group = groups[i]!;
      const idempotencyKey =
        input.idempotencyKeyForLine?.(group.budgetLineId, i) ??
        createIdempotencyKey(input.crypto);
      const res = await input.client.projects.budgetLines.batchAssign({
        projectId: input.projectId,
        budgetLineId: group.budgetLineId,
        onlyIfUnallocated: true,
        items: group.items,
        idempotencyKey,
      });
      batches.push(res);
      updatedCount += res.updatedCount;
      skippedCount += res.skippedCount ?? 0;
    }
    return {
      ok: true,
      value: {
        updatedCount,
        skippedCount,
        batches,
      },
    };
  } catch (error) {
    const normalized = normalizeBoqError(error, input.onKernelError);
    return {
      ...normalized,
      ...(updatedCount > 0 ? { partialUpdatedCount: updatedCount } : {}),
    };
  }
}
