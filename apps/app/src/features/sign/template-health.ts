// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic template health evaluator for /sign/templates (Wave 42C, Slice 129).
// Operates client-side from the template list summary (including per-signer counts and bundle
// inspection flags) or full template detail roles and fields with zero extra backend endpoints,
// zero migrations, and 100% AI-off parity.
import type { SignFieldType, SignInspectStatus, SignSignerRole } from '../../lib/sign-fields.ts';
import type { SignTemplateStatus } from '../../lib/sign-api.ts';

/** Threshold (90 days) after which an active or draft template is flagged as stale. */
export const TEMPLATE_STALE_THRESHOLD_DAYS = 90;
const DAY_MS = 86_400_000;

export const TEMPLATE_HEALTH_ISSUE_CODES = [
  'inspection_failed',
  'missing_signature_field',
  'unassigned_role',
  'direct_link_unready',
  'stale_template',
] as const;

export type TemplateHealthIssueCode = (typeof TEMPLATE_HEALTH_ISSUE_CODES)[number];
/**
 * - `'ready'`: verified (all signer roles have required signature/stamp and fields, and PDF inspection passed).
 * - `'ok'`: basic checks passed without full signer-role counts (or inspection still pending).
 * - `'needs_review'`: one or more deterministic health issues detected.
 * - `'archived'`: retired template, never flagged for review.
 */
export type TemplateHealthStatus = 'ready' | 'ok' | 'needs_review' | 'archived';
export type TemplateHealthPrecision = 'summary' | 'detail';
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

export interface TemplateHealthDocumentInput {
  readonly inspectStatus: SignInspectStatus;
}

export interface TemplateHealthInput {
  readonly id: string;
  readonly status: SignTemplateStatus;
  readonly inspectStatus?: SignInspectStatus | undefined;
  /** Optional bundle child documents so detail evaluation catches failed/pending child PDFs. */
  readonly documents?: readonly TemplateHealthDocumentInput[] | undefined;
  readonly roleCount: number;
  readonly nonCcRoleCount?: number | undefined;
  /** Exact signer-only role count from `sign.template.list` (excludes approvers and CC). */
  readonly signerRoleCount?: number | undefined;
  /** Signer roles with zero fields from `sign.template.list`. */
  readonly signerRolesWithoutFields?: number | undefined;
  /** Signer roles lacking a required signature/stamp field from `sign.template.list`. */
  readonly signerRolesWithoutSignature?: number | undefined;
  /** True when any bundled child document failed PDF inspection. */
  readonly anyDocumentInspectFailed?: boolean | undefined;
  /** True when any bundled child document is still pending PDF inspection. */
  readonly anyDocumentInspectPending?: boolean | undefined;
  readonly fieldCount: number;
  readonly directLink?: { readonly enabled: boolean } | null | undefined;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Optional detail roles for exact per-role labels when loaded. */
  readonly roles?: readonly TemplateHealthRoleInput[] | undefined;
  /** Optional detail fields for exact per-role checks when loaded. */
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
  /** Labels of signer roles with zero fields when detail roles are available. */
  readonly roleLabels?: readonly string[] | undefined;
}

export interface TemplateHealthResult {
  readonly templateId: string;
  readonly status: TemplateHealthStatus;
  readonly precision: TemplateHealthPrecision;
  readonly needsReview: boolean;
  readonly issues: readonly TemplateHealthIssue[];
  /** Highest-priority issue for compact card pills, or null when ready/ok/archived. */
  readonly primaryIssue: TemplateHealthIssue | null;
  /** Whole days elapsed since updatedAt (or createdAt fallback), or null when unavailable/SSR. */
  readonly daysSinceUpdate: number | null;
}

export interface TemplateLibraryHealthSummary {
  readonly healthById: ReadonlyMap<string, TemplateHealthResult>;
  /** Count of non-archived templates with zero detected issues (`ready` or `ok`). */
  readonly okCount: number;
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
 * Evaluates deterministic template health checks on a template summary or detail payload.
 *
 * Rules:
 * - Failed PDF inspection (on the primary document or any bundled child document) always flags
 *   `inspection_failed`, and pending inspection never returns `'ready'`.
 * - Only `signer` roles require a signature/stamp field and at least one field; `approver`
 *   and `cc` roles may validly have zero fields, and approver-only templates need no signature field.
 * - Signature checks require `field.required === true` so signers cannot complete without signing.
 * - When `sign.template.list` provides exact per-signer counts (`signerRoleCount`,
 *   `signerRolesWithoutFields`, `signerRolesWithoutSignature`), list and detail evaluations agree
 *   100%. For legacy callers omitting those fields, we never guess role mix and return `'ok'`
 *   instead of `'ready'`.
 * - Archived templates are never flagged as needing review.
 */
export function evaluateTemplateHealth(
  template: TemplateHealthInput,
  options?: TemplateHealthOptions,
): TemplateHealthResult {
  const hasRolesDetail = Array.isArray(template.roles);
  const hasFieldsDetail = Array.isArray(template.fields);
  const hasRoleFieldDetail = hasRolesDetail && hasFieldsDetail;
  const hasServerHealthCounts =
    typeof template.signerRoleCount === 'number' &&
    typeof template.signerRolesWithoutFields === 'number' &&
    typeof template.signerRolesWithoutSignature === 'number';
  const precision: TemplateHealthPrecision = hasRoleFieldDetail || hasServerHealthCounts ? 'detail' : 'summary';

  const nowMs = resolveNowMs(options);
  const elapsedMs = computeElapsedMs(template, nowMs);
  const daysSinceUpdate = elapsedMs === null ? null : elapsedMs > 0 ? Math.floor(elapsedMs / DAY_MS) : 0;

  if (template.status === 'archived') {
    return {
      templateId: template.id,
      status: 'archived',
      precision,
      needsReview: false,
      issues: [],
      primaryIssue: null,
      daysSinceUpdate,
    };
  }

  const issues: TemplateHealthIssue[] = [];

  // 0. PDF inspection failure on the template or any bundled child document.
  const anyDocFailed =
    template.inspectStatus === 'failed' ||
    template.anyDocumentInspectFailed === true ||
    Boolean(template.documents?.some((doc) => doc.inspectStatus === 'failed'));
  const anyDocPending =
    template.inspectStatus === 'pending' ||
    template.anyDocumentInspectPending === true ||
    Boolean(template.documents?.some((doc) => doc.inspectStatus === 'pending'));
  if (anyDocFailed) {
    issues.push({
      code: 'inspection_failed',
      severity: 'error',
    });
  }

  const nonCcRoles = hasRolesDetail ? template.roles!.filter((role) => role.signerRole !== 'cc') : [];
  const signerRoles = hasRolesDetail ? template.roles!.filter((role) => role.signerRole === 'signer') : [];
  const effectiveNonCcRoleCount = hasRolesDetail
    ? nonCcRoles.length
    : (template.nonCcRoleCount ?? template.roleCount);
  const effectiveFieldCount = hasFieldsDetail ? template.fields!.length : template.fieldCount;

  // 1. Missing required signature or stamp field (signer roles only).
  let missingSignatureField = false;
  if (hasRoleFieldDetail) {
    if (signerRoles.length > 0) {
      const signedRoleIds = new Set(
        template.fields!.filter(isRequiredSigningField).map((field) => field.templateRoleId),
      );
      missingSignatureField = signerRoles.some((role) => !signedRoleIds.has(role.id));
    }
  } else if (hasServerHealthCounts) {
    missingSignatureField =
      template.signerRoleCount! > 0 && template.signerRolesWithoutSignature! > 0;
  } else if (typeof template.signerRoleCount === 'number') {
    missingSignatureField = template.signerRoleCount > 0 && effectiveFieldCount <= 0;
  }
  if (missingSignatureField) {
    issues.push({
      code: 'missing_signature_field',
      severity: 'error',
    });
  }

  // 2. Unassigned signing role:
  // - No non-CC (signer or approver) roles configured at all.
  // - Any `signer` role with zero fields (approver and CC roles may validly have zero fields).
  let hasUnassignedRole = false;
  if (hasRoleFieldDetail) {
    if (nonCcRoles.length === 0) {
      hasUnassignedRole = true;
      issues.push({
        code: 'unassigned_role',
        severity: 'error',
        count: 0,
      });
    } else if (signerRoles.length > 0) {
      const fieldCountByRoleId = new Map<string, number>();
      for (const field of template.fields!) {
        fieldCountByRoleId.set(field.templateRoleId, (fieldCountByRoleId.get(field.templateRoleId) ?? 0) + 1);
      }
      const zeroFieldSignerRoles = signerRoles.filter((role) => (fieldCountByRoleId.get(role.id) ?? 0) === 0);
      if (zeroFieldSignerRoles.length > 0) {
        hasUnassignedRole = true;
        issues.push({
          code: 'unassigned_role',
          severity: 'error',
          count: zeroFieldSignerRoles.length,
          roleLabels: zeroFieldSignerRoles.map((role) => role.roleLabel?.trim() || role.id),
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
  } else if (hasServerHealthCounts && template.signerRolesWithoutFields! > 0) {
    hasUnassignedRole = true;
    issues.push({
      code: 'unassigned_role',
      severity: 'error',
      count: template.signerRolesWithoutFields!,
    });
  }

  // 3. Direct link enabled without ready fields (or while draft / not passed inspection).
  const directLinkEnabled = Boolean(template.directLink?.enabled);
  if (directLinkEnabled) {
    const inspectNotPassed = anyDocFailed || anyDocPending;
    const templateNotActive = template.status !== 'active';
    if (
      missingSignatureField ||
      hasUnassignedRole ||
      inspectNotPassed ||
      templateNotActive
    ) {
      issues.push({
        code: 'direct_link_unready',
        severity: 'error',
      });
    }
  }

  // 4. Stale > 90 days since last update (strictly greater than 90 full days; skipped when nowMs is null).
  const staleDays = resolveStaleDays(options);
  if (daysSinceUpdate !== null && daysSinceUpdate > staleDays) {
    issues.push({
      code: 'stale_template',
      severity: 'warning',
      count: daysSinceUpdate,
    });
  }

  const needsReview = issues.length > 0;
  const status: TemplateHealthStatus = needsReview
    ? 'needs_review'
    : precision === 'detail' && !anyDocPending
      ? 'ready'
      : 'ok';

  return {
    templateId: template.id,
    status,
    precision,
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
  let okCount = 0;
  let needsReviewCount = 0;
  let archivedCount = 0;
  const issueCounts: Record<TemplateHealthIssueCode, number> = {
    inspection_failed: 0,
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
      okCount += 1;
    }
  }

  return {
    healthById,
    okCount,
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

/**
 * Returns the polling interval (2000ms) for `sign.template.list` while any non-archived template
 * or bundled child document is still pending PDF inspection, so card health badges and the
 * "Needs review" filter update automatically when inspection settles to passed or failed.
 */
export function shouldPollTemplateList(
  data:
    | {
        readonly items: ReadonlyArray<{
          readonly status: SignTemplateStatus;
          readonly inspectStatus?: SignInspectStatus | undefined;
          readonly anyDocumentInspectPending?: boolean | undefined;
        }>;
      }
    | null
    | undefined,
): 2000 | false {
  if (!data?.items?.length) return false;
  for (const item of data.items) {
    if (item.status === 'archived') continue;
    if (item.inspectStatus === 'pending' || item.anyDocumentInspectPending) {
      return 2000;
    }
  }
  return false;
}
