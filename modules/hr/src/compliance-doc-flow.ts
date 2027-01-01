// SPDX-License-Identifier: AGPL-3.0-only
// Read-only system command and query backing Ludy Flows scheduled trigger hr.compliance_doc.expiring_soon (#14274).
// Uses worker-only SECURITY DEFINER ludy_hr.flow_compliance_doc_expiring_snapshot because
// ludy_hr.employee_certificate and ludy_hr.employee_document enforce RESTRICTIVE RLS requiring
// ctx_actor_type() = 'user' (plus sealed-closed MCP/member-Vy policies on employee_document).
// Returns strictly non-PII per-legal_entity_id aggregate counts, urgency bucket, and opaque key-only
// stateDigest (never exposed in FLOW_TRIGGER_SPECS, payloads, prompts, or UI):
// zero employee names, zero employee UUIDs, zero CCCDs, zero certificate numbers, and zero file names or IDs.
import { sql } from 'kysely';
import {
  localDateInTimeZone,
  resolveOrgTimezone,
  zHrFlowComplianceDocExpiring,
  zHrFlowComplianceDocExpiringInput,
  type HrCertificateCompletionStatus,
  type HrCertificateExpiryState,
  type HrCertificateStatus,
  type HrComplianceDocExpiryBucket,
  type HrEmployeeDocumentExpiryState,
  type HrEmployeeDocumentStatus,
  type HrFlowComplianceDocExpiring,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { computeCertificateExpiryState } from './certificates.ts';
import { computeDocumentExpiryState } from './employee-documents.ts';

interface ComplianceDocExpiringSnapshotRow {
  legal_entity_id: string;
  expired_cert_count: number;
  expiring_cert_count: number;
  expired_doc_count: number;
  expiring_doc_count: number;
  missing_mandatory_doc_count: number;
  bucket: string;
  state_digest: string;
}

const DEFAULT_HORIZON_DAYS = 30;
const MAX_HORIZON_DAYS = 60;

function parseStrictUtcDateMs(dateStr: string): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  const ms = Date.UTC(y!, m! - 1, d!);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== dateStr) {
    throw new DomainError(
      'VALIDATION',
      422,
      'Invalid calendar date for compliance document expiry evaluation',
    );
  }
  return ms;
}

async function resolveComplianceOrgDate(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<string> {
  const tenant = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select(['localization_pack', 'country_code'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  const localizationPack: 'vn' | 'global' =
    tenant?.localization_pack === 'global' ? 'global' : 'vn';
  const orgTimezone = resolveOrgTimezone({
    localizationPack,
    countryCode: tenant?.country_code ?? null,
  });
  return localDateInTimeZone(new Date(), orgTimezone);
}

export function complianceDocExpiryBucketOf(args: {
  expiredCertCount: number;
  expiringCertCount: number;
  expiredDocCount: number;
  expiringDocCount: number;
  missingMandatoryDocCount: number;
}): HrComplianceDocExpiryBucket | null {
  if (args.expiredCertCount + args.expiredDocCount > 0) return 'expired';
  if (args.expiringCertCount + args.expiringDocCount > 0) return 'expiring_soon';
  if (args.missingMandatoryDocCount > 0) return 'missing_mandatory';
  return null;
}

// Reuses computeCertificateExpiryState and computeDocumentExpiryState so expiry classification
// parity with certificates.ts and employee-documents.ts stays explicit and testable.
export function classifyComplianceCertificateExpiry(args: {
  status: HrCertificateStatus;
  completionStatus: HrCertificateCompletionStatus;
  issuedOn?: string;
  expiresOn: string | null;
  asOfDate: string;
  horizonDays: number;
}): { expiryState: HrCertificateExpiryState; bucketHit: 'expired' | 'expiring_soon' | null } {
  const res = computeCertificateExpiryState(
    args.status,
    args.expiresOn,
    args.asOfDate,
    args.horizonDays,
  );
  if (
    args.status !== 'valid' ||
    args.completionStatus !== 'completed' ||
    (args.issuedOn !== undefined && args.issuedOn > args.asOfDate)
  ) {
    return { expiryState: res.expiryState, bucketHit: null };
  }
  if (res.expiryState === 'expired') return { expiryState: res.expiryState, bucketHit: 'expired' };
  if (res.expiryState === 'expiring_soon') {
    return { expiryState: res.expiryState, bucketHit: 'expiring_soon' };
  }
  return { expiryState: res.expiryState, bucketHit: null };
}

export function classifyComplianceDocumentExpiry(args: {
  status: HrEmployeeDocumentStatus;
  erasedAt: string | null;
  expiresOn: string | null;
  asOfDate: string;
  horizonDays: number;
}): { expiryState: HrEmployeeDocumentExpiryState; bucketHit: 'expired' | 'expiring_soon' | null } {
  if (args.erasedAt !== null || args.status === 'revoked') {
    return { expiryState: 'revoked', bucketHit: null };
  }
  const res = computeDocumentExpiryState(
    args.status,
    args.expiresOn,
    args.asOfDate,
    args.horizonDays,
  );
  if (res.expiryState === 'expired') return { expiryState: res.expiryState, bucketHit: 'expired' };
  if (res.expiryState === 'expiring_soon') {
    return { expiryState: res.expiryState, bucketHit: 'expiring_soon' };
  }
  return { expiryState: res.expiryState, bucketHit: null };
}

async function findFlowComplianceDocExpiring(
  ctx: QueryContext,
  input: unknown,
): Promise<HrFlowComplianceDocExpiring[]> {
  if (ctx.actor.type !== 'system') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Only the system actor may read compliance document expiry flow alerts',
    );
  }
  const parsed = zHrFlowComplianceDocExpiringInput.parse(input);
  const asOfDate = parsed.asOfDate ?? (await resolveComplianceOrgDate(ctx));
  parseStrictUtcDateMs(asOfDate);
  const horizonDays = parsed.horizonDays ?? DEFAULT_HORIZON_DAYS;
  if (horizonDays < 1 || horizonDays > MAX_HORIZON_DAYS) {
    throw new DomainError(
      'VALIDATION',
      422,
      `Compliance document expiry horizon must be between 1 and ${MAX_HORIZON_DAYS} days`,
    );
  }

  const { rows } = await sql<ComplianceDocExpiringSnapshotRow>`
    SELECT
      legal_entity_id,
      expired_cert_count,
      expiring_cert_count,
      expired_doc_count,
      expiring_doc_count,
      missing_mandatory_doc_count,
      bucket,
      state_digest
    FROM ludy_hr.flow_compliance_doc_expiring_snapshot(
      ${asOfDate}::date,
      ${horizonDays}::integer,
      ${parsed.legalEntityId ?? null}::uuid
    )
  `.execute(ctx.trx);

  const out: HrFlowComplianceDocExpiring[] = [];
  for (const row of rows) {
    const expiredCertCount = Math.max(0, Number(row.expired_cert_count));
    const expiringCertCount = Math.max(0, Number(row.expiring_cert_count));
    const expiredDocCount = Math.max(0, Number(row.expired_doc_count));
    const expiringDocCount = Math.max(0, Number(row.expiring_doc_count));
    const missingMandatoryDocCount = Math.max(0, Number(row.missing_mandatory_doc_count));
    const bucket = complianceDocExpiryBucketOf({
      expiredCertCount,
      expiringCertCount,
      expiredDocCount,
      expiringDocCount,
      missingMandatoryDocCount,
    });
    if (!bucket) continue;
    out.push(
      zHrFlowComplianceDocExpiring.parse({
        legalEntityId: row.legal_entity_id,
        expiredCertCount,
        expiringCertCount,
        expiredDocCount,
        expiringDocCount,
        missingMandatoryDocCount,
        bucket,
        stateDigest: String(row.state_digest),
      }),
    );
  }
  return out;
}

export const flowComplianceDocExpiring = defineCommand({
  name: 'hr.flow.compliance_doc_expiring',
  input: zHrFlowComplianceDocExpiringInput,
  risk: 'R0',
  sideEffect: 'none',
  access: 'system',
  handler: findFlowComplianceDocExpiring,
});

// Read-only system query counterpart to hr.flow.compliance_doc_expiring so scheduled sweeps
// never write nested R0 audit_event rows (#14101, #14104).
export const flowComplianceDocExpiringQuery = defineQuery({
  name: 'hr.flow.compliance_doc_expiring_eval',
  input: zHrFlowComplianceDocExpiringInput,
  access: 'system',
  handler: findFlowComplianceDocExpiring,
});

export const hrComplianceDocFlowCommands = [flowComplianceDocExpiring];
export const hrComplianceDocFlowQueries = [flowComplianceDocExpiringQuery];
