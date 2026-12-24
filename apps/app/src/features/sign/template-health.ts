// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic template health evaluator for /sign/templates (Wave 42C, Slice 129).
// Operates client-side from the existing template list payload (and optional detail roles/fields
// when loaded) with zero extra backend endpoints, zero migrations, and 100% AI-off parity.
import type { SignFieldType, SignInspectStatus, SignSignerRole } from '../../lib/sign-fields.ts';
import type { SignTemplateStatus } from '../../lib/sign-api.ts';

/** Threshold (90 days) after which an active or draft template is flagged as stale. */
export const TEMPLATE_STALE_THRESHOLD_DAYS = 90;
const DAY_MS = 86_400_000;

export const TEMPLATE_HEALTH_ISSUE_CODES = [
  'missing_signature_field',
  'unassigned_role',
  'direct_link_unready',
  'stale_template',
] as const;

export type TemplateHealthIssueCode = (typeof TEMPLATE_HEALTH_ISSUE_CODES)[number];
export type TemplateHealthStatus = 'ready' | 'needs_review' | 'archived';
export type TemplateHealthIssueSeverity = 'error' | 'warning';

export interface TemplateHealthRoleInput {
  readonly id: string;
  readonly signerRole: SignSignerRole;
  readonly roleLabel?: string | null | undefined;
}

export interface TemplateHealthFieldInput {
  readonly templateRoleId: string;
  readonly fieldType: SignFieldType;
  readonly required: boolean;
}

export interface TemplateHealthInput {
  readonly id: string;
  readonly status: SignTemplateStatus;
  readonly inspectStatus?: SignInspectStatus | undefined;
  readonly roleCount: number;
  readonly nonCcRoleCount?: number | undefined;
  readonly fieldCount: number;
  readonly directLink?: { readonly enabled: boolean } | null | undefined;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Optional detail roles for exact per-role and required signature checks when loaded. */
  readonly roles?: readonly TemplateHealthRoleInput[] | undefined;
  /** Optional detail fields for exact required signature/stamp and per-role checks when loaded. */
  readonly fields?: readonly TemplateHealthFieldInput[] | undefined;
}

export interface TemplateHealthOptions {
  /** Reference epoch in ms; pass null during SSR to avoid hydration mismatch on time-windowed checks. */
  readonly nowMs?: number | null | undefined;
  /** Custom staleness threshold in days (defaults to 90). */
  readonly staleDays?: number | undefined;
}

export interface TemplateHealthIssue {
  readonly code: TemplateHealthIssueCode;
  readonly severity: TemplateHealthIssueSeverity;
  /** Affected role count (for unassigned_role) or elapsed days (for stale_template). */
  readonly count?: number | undefined;
  /** Labels of non-CC roles with zero fields when detail roles are available. */
  readonly roleLabels?: readonly string[] | undefined;
}

export interface TemplateHealthResult {
  readonly templateId: string;
  readonly status: TemplateHealthStatus;
  readonly needsReview: boolean;
  readonly issues: readonly TemplateHealthIssue[];
  /** Highest-priority issue for compact card pills, or null when ready/archived. */
  readonly primaryIssue: TemplateHealthIssue | null;
  /** Whole days elapsed since updatedAt (or createdAt fallback), or null when unavailable/SSR. */
  readonly daysSinceUpdate: number | null;
}

export interface TemplateLibraryHealthSummary {
  readonly healthById: ReadonlyMap<string, TemplateHealthResult>;
  readonly readyCount: number;
  readonly needsReviewCount: number;
  readonly archivedCount: number;
  readonly issueCounts: Readonly<Record<TemplateHealthIssueCode, number>>;
}

function resolveNowMs(options?: TemplateHealthOptions): number | null {
  if (options && 'nowMs' in options) {
    return options.nowMs ?? null;
  }
  return Date.now();
}

function resolveStaleDays(options?: TemplateHealthOptions): number {
  const custom = options?.staleDays;
  if (typeof custom === 'number' && Number.isFinite(custom) && custom > 0) {
    return custom;
  }
  return TEMPLATE_STALE_THRESHOLD_DAYS;
}

function isRequiredSigningField(field: TemplateHealthFieldInput): boolean {
  return field.required && (field.fieldType === 'signature' || field.fieldType === 'stamp');
}

function computeElapsedMs(template: Pick<TemplateHealthInput, 'updatedAt' | 'createdAt'>, nowMs: number | null): number | null {
  if (nowMs === null || !Number.isFinite(nowMs)) return null;
  const iso = template.updatedAt || template.createdAt;
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  return nowMs - parsed;
}

/**
 * Evaluates deterministic template health checks on a template summary (optionally enriched
 * with detail roles and fields). Archived templates are never flagged as needing review.
 */
export function evaluateTemplateHealth(
  template: TemplateHealthInput,
  options?: TemplateHealthOptions,
): TemplateHealthResult {
  const nowMs = resolveNowMs(options);
  const elapsedMs = computeElapsedMs(template, nowMs);
  const daysSinceUpdate = elapsedMs === null ? null : elapsedMs > 0 ? Math.floor(elapsedMs / DAY_MS) : 0;

  if (template.status === 'archived') {
    return {
      templateId: template.id,
      status: 'archived',
      needsReview: false,
      issues: [],
      primaryIssue: null,
      daysSinceUpdate,
    };
  }

  const issues: TemplateHealthIssue[] = [];
  const hasRolesDetail = Array.isArray(template.roles);
  const hasFieldsDetail = Array.isArray(template.fields);

  const nonCcRoles = hasRolesDetail ? template.roles!.filter((role) => role.signerRole !== 'cc') : [];
  const signerRoles = hasRolesDetail ? template.roles!.filter((role) => role.signerRole === 'signer') : [];
  const effectiveNonCcRoleCount = hasRolesDetail
    ? nonCcRoles.length
    : (template.nonCcRoleCount ?? template.roleCount);
  const effectiveFieldCount = hasFieldsDetail ? template.fields!.length : template.fieldCount;

  // 1. Missing required signature or stamp field.
  let missingSignatureField = false;
  if (hasFieldsDetail) {
    const requiredSigFields = template.fields!.filter(isRequiredSigningField);
    if (hasRolesDetail && signerRoles.length > 0) {
      const signedRoleIds = new Set(requiredSigFields.map((field) => field.templateRoleId));
      missingSignatureField = signerRoles.some((role) => !signedRoleIds.has(role.id));
    } else {
      missingSignatureField = requiredSigFields.length === 0;
    }
  } else {
    missingSignatureField = effectiveFieldCount <= 0;
  }
  if (missingSignatureField) {
    issues.push({
      code: 'missing_signature_field',
      severity: 'error',
    });
  }

  // 2. Unassigned signing role (no non-CC roles at all, or at least one non-CC role with 0 fields).
  let hasUnassignedRole = false;
  if (hasRolesDetail && hasFieldsDetail) {
    if (nonCcRoles.length === 0) {
      hasUnassignedRole = true;
      issues.push({
        code: 'unassigned_role',
        severity: 'error',
        count: 0,
      });
    } else {
      const fieldCountByRoleId = new Map<string, number>();
      for (const field of template.fields!) {
        fieldCountByRoleId.set(field.templateRoleId, (fieldCountByRoleId.get(field.templateRoleId) ?? 0) + 1);
      }
      const zeroFieldRoles = nonCcRoles.filter((role) => (fieldCountByRoleId.get(role.id) ?? 0) === 0);
      if (zeroFieldRoles.length > 0) {
        hasUnassignedRole = true;
        issues.push({
          code: 'unassigned_role',
          severity: 'error',
          count: zeroFieldRoles.length,
          roleLabels: zeroFieldRoles.map((role) => role.roleLabel?.trim() || role.id),
        });
      }
    }
  } else if (effectiveNonCcRoleCount <= 0) {
    hasUnassignedRole = true;
    issues.push({
      code: 'unassigned_role',
      severity: 'error',
      count: 0,
    });
  } else if (effectiveFieldCount < effectiveNonCcRoleCount) {
    hasUnassignedRole = true;
    issues.push({
      code: 'unassigned_role',
      severity: 'error',
      count: effectiveNonCcRoleCount - Math.max(0, effectiveFieldCount),
    });
  }

  // 3. Direct link enabled without ready fields (or while draft / not passed inspection).
  const directLinkEnabled = Boolean(template.directLink?.enabled);
  if (directLinkEnabled) {
    const inspectNotPassed = template.inspectStatus !== undefined && template.inspectStatus !== 'passed';
    const templateNotActive = template.status !== 'active';
    if (
      missingSignatureField ||
      hasUnassignedRole ||
      effectiveFieldCount <= 0 ||
      inspectNotPassed ||
      templateNotActive
    ) {
      issues.push({
        code: 'direct_link_unready',
        severity: 'error',
      });
    }
  }

  // 4. Stale > 90 days since last update (strictly greater than threshold; skipped when nowMs is null).
  const staleDays = resolveStaleDays(options);
  if (elapsedMs !== null && elapsedMs > staleDays * DAY_MS) {
    issues.push({
      code: 'stale_template',
      severity: 'warning',
      count: daysSinceUpdate ?? staleDays,
    });
  }

  const needsReview = issues.length > 0;
  return {
    templateId: template.id,
    status: needsReview ? 'needs_review' : 'ready',
    needsReview,
    issues,
    primaryIssue: issues[0] ?? null,
    daysSinceUpdate,
  };
}

/**
 * Evaluates health for an entire template list in a single O(n) pass.
 */
export function evaluateTemplatesHealthMap(
  templates: readonly TemplateHealthInput[],
  options?: TemplateHealthOptions,
): Map<string, TemplateHealthResult> {
  const resolvedNowMs = resolveNowMs(options);
  const resolvedOptions: TemplateHealthOptions = {
    nowMs: resolvedNowMs,
    staleDays: resolveStaleDays(options),
  };
  const map = new Map<string, TemplateHealthResult>();
  for (const template of templates) {
    map.set(template.id, evaluateTemplateHealth(template, resolvedOptions));
  }
  return map;
}

/**
 * Computes per-template health and aggregate library counts in a single O(n) pass.
 */
export function summarizeLibraryHealth(
  templates: readonly TemplateHealthInput[],
  options?: TemplateHealthOptions,
): TemplateLibraryHealthSummary {
  const healthById = evaluateTemplatesHealthMap(templates, options);
  let readyCount = 0;
  let needsReviewCount = 0;
  let archivedCount = 0;
  const issueCounts: Record<TemplateHealthIssueCode, number> = {
    missing_signature_field: 0,
    unassigned_role: 0,
    direct_link_unready: 0,
    stale_template: 0,
  };

  for (const result of healthById.values()) {
    if (result.status === 'archived') {
      archivedCount += 1;
    } else if (result.needsReview) {
      needsReviewCount += 1;
      for (const issue of result.issues) {
        issueCounts[issue.code] += 1;
      }
    } else {
      readyCount += 1;
    }
  }

  return {
    healthById,
    readyCount,
    needsReviewCount,
    archivedCount,
    issueCounts,
  };
}

/**
 * Counts templates flagged as needing review from a precomputed health map.
 */
export function countTemplatesNeedingReview(
  healthById: ReadonlyMap<string, TemplateHealthResult>,
): number {
  let count = 0;
  for (const result of healthById.values()) {
    if (result.needsReview) count += 1;
  }
  return count;
}

/**
 * Filters a template list to only items flagged as needing review, preserving input order.
 */
export function filterTemplatesNeedingReview<T extends { readonly id: string }>(
  templates: readonly T[],
  healthById: ReadonlyMap<string, TemplateHealthResult>,
): T[] {
  return templates.filter((item) => Boolean(healthById.get(item.id)?.needsReview));
}
