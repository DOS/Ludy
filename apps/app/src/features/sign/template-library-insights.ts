// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic Template Library Usage Insights & Stale-Template Advisor analyzer
// for /sign/templates (Wave 51C, Slice 176, #12916).
// Zero React imports, zero LLM calls, 100% AI-off, Asia/Ho_Chi_Minh (ICT) calendar math.
import type { SignTemplateStatus } from '../../lib/sign-api.ts';
import type { SignInspectStatus } from '../../lib/sign-fields.ts';

export const TEMPLATE_INSIGHTS_TIME_ZONE = 'Asia/Ho_Chi_Minh';
export const TEMPLATE_INSIGHTS_STALE_DAYS = 90;
export const TEMPLATE_INSIGHTS_TOP_USED_LIMIT = 3;

export const TEMPLATE_INSIGHTS_FILTERS = [
  'all',
  'most_used',
  'needs_attention',
  'stale',
] as const;

export type TemplateInsightsFilter = (typeof TEMPLATE_INSIGHTS_FILTERS)[number];

export type TemplateIncompleteReason =
  | 'zero_fields'
  | 'zero_signer_roles'
  | 'missing_signature_field'
  | 'inspection_failed';

export interface TemplateLibraryInsightInput {
  readonly id: string;
  readonly title: string;
  readonly status: SignTemplateStatus;
  readonly inspectStatus?: SignInspectStatus | undefined;
  readonly roleCount: number;
  readonly nonCcRoleCount?: number | undefined;
  readonly signerRoleCount?: number | undefined;
  readonly signerRolesWithoutFields?: number | undefined;
  readonly signerRolesWithoutSignature?: number | undefined;
  readonly anyDocumentInspectFailed?: boolean | undefined;
  readonly fieldCount: number;
  readonly directLink?:
    | {
        readonly enabled: boolean;
        readonly usesCount?: number | undefined;
      }
    | null
    | undefined;
  readonly usageCount?: number | undefined;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TemplateLibraryInsightsOptions {
  /** Reference epoch in ms; pass null during SSR to skip time-windowed staleness checks. */
  readonly nowMs?: number | null | undefined;
  /** Custom staleness threshold in ICT calendar days (defaults to 90). */
  readonly staleDays?: number | undefined;
  /** Maximum number of top-used templates returned (defaults to 3). */
  readonly topUsedLimit?: number | undefined;
}

export interface TemplateInsightItem {
  readonly id: string;
  readonly title: string;
  readonly status: SignTemplateStatus;
  readonly usesCount: number;
  readonly daysSinceUpdate: number | null;
  readonly isStale: boolean;
  readonly needsAttention: boolean;
  readonly incompleteReasons: readonly TemplateIncompleteReason[];
}

export interface TemplateLibraryInsightsResult {
  readonly totalTemplates: number;
  readonly activeTemplates: number;
  readonly draftTemplates: number;
  readonly archivedTemplates: number;
  readonly totalDirectLinkUses: number;
  readonly usedTemplateCount: number;
  readonly topUsedTemplates: readonly TemplateInsightItem[];
  readonly staleCount: number;
  readonly incompleteSetupCount: number;
  readonly needsAttentionCount: number;
  readonly filterCounts: Readonly<Record<TemplateInsightsFilter, number>>;
  readonly byId: ReadonlyMap<string, TemplateInsightItem>;
  readonly staleThresholdDays: number;
  readonly timeZone: typeof TEMPLATE_INSIGHTS_TIME_ZONE;
}

const MS_PER_DAY = 86_400_000;
const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const ICT_DATE_PARTS_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: TEMPLATE_INSIGHTS_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function parseYmdToUtcMs(ymd: string): number | null {
  const match = YMD_RE.exec(ymd);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utcMs = Date.UTC(year, month - 1, day);
  const check = new Date(utcMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return utcMs;
}

/**
 * Formats an epoch timestamp (ms) into a `YYYY-MM-DD` calendar date in Vietnam ICT (Asia/Ho_Chi_Minh).
 */
export function formatIctYmdFromMs(epochMs: number): string | null {
  if (!Number.isFinite(epochMs)) return null;
  const parts = ICT_DATE_PARTS_FORMATTER.formatToParts(new Date(epochMs));
  const year = parts.find((p) => p.type === 'year')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  const day = parts.find((p) => p.type === 'day')?.value;
  if (!year || !month || !day) return null;
  return `${year.padStart(4, '0')}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
}

/**
 * Computes whole elapsed calendar days in Vietnam ICT (Asia/Ho_Chi_Minh) between
 * a template's last update timestamp (`updatedAt` or `createdAt` fallback) and `nowMs`.
 * Returns `null` when `nowMs` is `null` (SSR) or timestamps are unparseable.
 */
export function computeIctDaysSinceUpdate(
  updatedAt: string,
  createdAt: string,
  nowMs: number | null,
): number | null {
  if (nowMs === null || !Number.isFinite(nowMs)) return null;
  const sourceIso = updatedAt || createdAt;
  if (!sourceIso) return null;
  const sourceMs = Date.parse(sourceIso);
  if (!Number.isFinite(sourceMs)) return null;

  const nowYmd = formatIctYmdFromMs(nowMs);
  const sourceYmd = formatIctYmdFromMs(sourceMs);
  if (!nowYmd || !sourceYmd) return null;

  const nowUtcDay = parseYmdToUtcMs(nowYmd);
  const sourceUtcDay = parseYmdToUtcMs(sourceYmd);
  if (nowUtcDay === null || sourceUtcDay === null) return null;

  const diffDays = Math.round((nowUtcDay - sourceUtcDay) / MS_PER_DAY);
  return diffDays > 0 ? diffDays : 0;
}

function resolveNowMs(options?: TemplateLibraryInsightsOptions): number | null {
  if (options && 'nowMs' in options) {
    return options.nowMs ?? null;
  }
  return Date.now();
}

function resolveStaleDays(options?: TemplateLibraryInsightsOptions): number {
  const custom = options?.staleDays;
  if (typeof custom === 'number' && Number.isFinite(custom) && custom > 0) {
    return Math.floor(custom);
  }
  return TEMPLATE_INSIGHTS_STALE_DAYS;
}

function resolveTopUsedLimit(options?: TemplateLibraryInsightsOptions): number {
  const custom = options?.topUsedLimit;
  if (typeof custom === 'number' && Number.isFinite(custom) && custom >= 0) {
    return Math.floor(custom);
  }
  return TEMPLATE_INSIGHTS_TOP_USED_LIMIT;
}

function resolveUsesCount(template: TemplateLibraryInsightInput): number {
  const candidate =
    typeof template.usageCount === 'number'
      ? template.usageCount
      : template.directLink?.usesCount;
  if (typeof candidate !== 'number' || !Number.isFinite(candidate) || candidate <= 0) {
    return 0;
  }
  return Math.floor(candidate);
}

function parseTimestampMs(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function detectIncompleteReasons(
  template: TemplateLibraryInsightInput,
): readonly TemplateIncompleteReason[] {
  if (template.status === 'archived') return [];
  const reasons: TemplateIncompleteReason[] = [];

  if (template.inspectStatus === 'failed' || template.anyDocumentInspectFailed === true) {
    reasons.push('inspection_failed');
  }

  const effectiveNonCcRoleCount = template.nonCcRoleCount ?? template.roleCount;

  if (effectiveNonCcRoleCount <= 0) {
    reasons.push('zero_signer_roles');
  }

  const requiresFields = template.signerRoleCount === undefined || template.signerRoleCount > 0;

  if (requiresFields && template.fieldCount <= 0) {
    reasons.push('zero_fields');
  } else if (
    typeof template.signerRolesWithoutSignature === 'number' &&
    template.signerRolesWithoutSignature > 0
  ) {
    reasons.push('missing_signature_field');
  }

  return reasons;
}

/**
 * Analyzes loaded template summaries in a single deterministic pass to produce:
 * - Total templates and status breakdown
 * - Most-used templates (non-archived templates with positive direct-link / usage count)
 * - Stale templates (>90 ICT calendar days untouched, excluding archived)
 * - Incomplete-setup / needs-attention templates (0 fields, 0 signer roles, missing signature field, or failed inspection)
 */
export function analyzeTemplateLibraryInsights(
  templates: readonly TemplateLibraryInsightInput[],
  options?: TemplateLibraryInsightsOptions,
): TemplateLibraryInsightsResult {
  const nowMs = resolveNowMs(options);
  const staleThresholdDays = resolveStaleDays(options);
  const topUsedLimit = resolveTopUsedLimit(options);

  let activeTemplates = 0;
  let draftTemplates = 0;
  let archivedTemplates = 0;
  let totalDirectLinkUses = 0;
  let staleCount = 0;
  let incompleteSetupCount = 0;

  const byId = new Map<string, TemplateInsightItem>();
  const usedCandidates: Array<{
    readonly insight: TemplateInsightItem;
    readonly updatedMs: number;
  }> = [];

  for (const template of templates) {
    if (template.status === 'active') activeTemplates += 1;
    else if (template.status === 'draft') draftTemplates += 1;
    else archivedTemplates += 1;

    const usesCount = resolveUsesCount(template);
    if (template.status !== 'archived') {
      totalDirectLinkUses += usesCount;
    }

    const daysSinceUpdate = computeIctDaysSinceUpdate(
      template.updatedAt,
      template.createdAt,
      nowMs,
    );
    const isStale =
      template.status !== 'archived' &&
      daysSinceUpdate !== null &&
      daysSinceUpdate > staleThresholdDays;

    const incompleteReasons = detectIncompleteReasons(template);
    const needsAttention = incompleteReasons.length > 0;

    if (isStale) staleCount += 1;
    if (needsAttention) incompleteSetupCount += 1;

    const insight: TemplateInsightItem = {
      id: template.id,
      title: template.title,
      status: template.status,
      usesCount,
      daysSinceUpdate,
      isStale,
      needsAttention,
      incompleteReasons,
    };

    byId.set(template.id, insight);

    if (template.status !== 'archived' && usesCount > 0) {
      usedCandidates.push({
        insight,
        updatedMs: parseTimestampMs(template.updatedAt || template.createdAt),
      });
    }
  }

  usedCandidates.sort((a, b) => {
    const usesDiff = b.insight.usesCount - a.insight.usesCount;
    if (usesDiff !== 0) return usesDiff;
    const updatedDiff = b.updatedMs - a.updatedMs;
    if (updatedDiff !== 0) return updatedDiff;
    return a.insight.id.localeCompare(b.insight.id);
  });

  const topUsedTemplates = usedCandidates.slice(0, topUsedLimit).map((entry) => entry.insight);
  const usedTemplateCount = usedCandidates.length;

  return {
    totalTemplates: templates.length,
    activeTemplates,
    draftTemplates,
    archivedTemplates,
    totalDirectLinkUses,
    usedTemplateCount,
    topUsedTemplates,
    staleCount,
    incompleteSetupCount,
    needsAttentionCount: incompleteSetupCount,
    filterCounts: {
      all: templates.length,
      most_used: usedTemplateCount,
      needs_attention: incompleteSetupCount,
      stale: staleCount,
    },
    byId,
    staleThresholdDays,
    timeZone: TEMPLATE_INSIGHTS_TIME_ZONE,
  };
}

/**
 * Filters a template list according to the active Library Insights pill.
 * For `'most_used'`, returns non-archived used templates sorted by usage count descending.
 */
export function filterTemplatesByInsight<T extends TemplateLibraryInsightInput>(
  templates: readonly T[],
  filter: TemplateInsightsFilter,
  insights: TemplateLibraryInsightsResult,
): T[] {
  if (filter === 'all') {
    return [...templates];
  }

  if (filter === 'most_used') {
    return templates
      .filter((item) => {
        const entry = insights.byId.get(item.id);
        return Boolean(entry && entry.status !== 'archived' && entry.usesCount > 0);
      })
      .sort((a, b) => {
        const usesA = insights.byId.get(a.id)?.usesCount ?? 0;
        const usesB = insights.byId.get(b.id)?.usesCount ?? 0;
        if (usesB !== usesA) return usesB - usesA;
        const updatedDiff =
          parseTimestampMs(b.updatedAt || b.createdAt) -
          parseTimestampMs(a.updatedAt || a.createdAt);
        if (updatedDiff !== 0) return updatedDiff;
        return a.id.localeCompare(b.id);
      });
  }

  if (filter === 'needs_attention') {
    return templates.filter((item) => Boolean(insights.byId.get(item.id)?.needsAttention));
  }

  return templates.filter((item) => Boolean(insights.byId.get(item.id)?.isStale));
}
