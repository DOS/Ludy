// SPDX-License-Identifier: AGPL-3.0-only
// System-actor read-only query for Ludy Flows Wave 50-2 (#14385):
// sign.flow.seal_cert_expiring_eval reads ONLY non-secret columns
// ['mode', 'enabled', 'cert_valid_until'] from ludy_sign.org_seal_config
// (RLS permits ctx_actor_type() = 'system') and reuses classifySealCertExpiry
// from modules/sign/src/seal-config.ts.
// - $0 self-signed default (mode = 'self_signed' or enabled = false) stays silent.
// - Valid BYO certs (> 30 days left) and missing/unparseable dates stay silent.
// - Zero serials, subjects, issuers, labels, CSC URLs, credential IDs, hints,
//   or ciphertext are ever selected or emitted.
// - Zero nested R0 audit_event writes (#14104).
import { sql } from 'kysely';
import { z } from 'zod';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { classifySealCertExpiry } from './seal-config.ts';
import type { SignQueryList } from './shared.ts';

const ISO_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const PERIOD_YM_RE = /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/;

export const SEAL_CERT_EXPIRY_BUCKET_KEYS = ['expired', 'd7', 'd14', 'd30'] as const;
export type SealCertExpiryBucketKey = (typeof SEAL_CERT_EXPIRY_BUCKET_KEYS)[number];

export interface FlowSealCertExpiringCandidate {
  readonly hasData: boolean;
  readonly status: 'active';
  readonly asOfDate: string;
  readonly period: string;
  readonly mode: 'pkcs12' | 'csc';
  readonly expiryStatus: 'expiring_soon' | 'expired';
  readonly daysUntilExpiry: number;
  readonly bucket: SealCertExpiryBucketKey;
  readonly expiredCount: number;
  readonly expiringSoonCount: number;
  readonly sevenDayCount: number;
  readonly fourteenDayCount: number;
  readonly thirtyDayCount: number;
  readonly needsReview: boolean;
  readonly runKey: string;
}

function isValidUtcIsoDate(raw: string): boolean {
  if (!ISO_DATE_RE.test(raw)) return false;
  const [y, m, d] = raw.split('-').map(Number) as [number, number, number];
  const parsed = new Date(Date.UTC(y, m - 1, d));
  return parsed.toISOString().slice(0, 10) === raw;
}

function parseUtcIsoDateStart(raw: string): Date {
  const [y, m, d] = raw.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d, 0, 0, 0, 0));
}

export function classifySealCertExpiryBucket(
  expiryStatus: 'none' | 'valid' | 'expiring_soon' | 'expired',
  daysUntilExpiry: number | null,
): SealCertExpiryBucketKey | null {
  if (expiryStatus === 'expired') return 'expired';
  if (expiryStatus !== 'expiring_soon') return null;
  if (daysUntilExpiry === null) return null;
  if (daysUntilExpiry <= 7) return 'd7';
  if (daysUntilExpiry <= 14) return 'd14';
  return 'd30';
}

// Compact org UUID + expiry bucket + YYYY-MM period run key (<= 48 chars,
// fitting sched:<flowId>:sealcert:<runKey> <= 100 <= 160 chars) with zero
// certificate serials, subjects, issuers, labels, CSC URLs, or credential hints.
// Same-bucket alerts dedup within a calendar month while escalations
// (d30 -> d14 -> d7 -> expired) emit immediately.
export function compactSealCertExpiryRunKey(
  orgId: string,
  bucket: SealCertExpiryBucketKey,
  periodKey: string,
): string {
  const compactOrg = orgId.replace(/-/g, '').toLowerCase();
  return `${compactOrg}:${bucket}:${periodKey}`;
}

const flowSealCertExpiringInput = z.strictObject({
  period: z.string().regex(PERIOD_YM_RE, 'Invalid YYYY-MM period').optional(),
  asOfDate: z.string().refine(isValidUtcIsoDate, 'Invalid UTC ISO date').optional(),
  preferredBucket: z.enum(SEAL_CERT_EXPIRY_BUCKET_KEYS).nullable().optional(),
  excludeRunKeys: z.array(z.string().max(180)).max(2000).default([]),
});

async function evaluateSealCertExpiring(
  ctx: QueryContext,
  input: z.infer<typeof flowSealCertExpiringInput>,
): Promise<FlowSealCertExpiringCandidate | null> {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Only system workers can evaluate seal certificate expiry');
  }
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'sign') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return null;
  }

  // Strictly select non-secret columns only; never select label, csc_base_url,
  // csc_credential_id, credential_key_id, credential_ciphertext, credential_hint,
  // cert_subject, cert_issuer, or cert_serial.
  const row = await ctx.trx
    .selectFrom('ludy_sign.org_seal_config')
    .select(['mode', 'enabled', 'cert_valid_until'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();

  // $0 self-signed default stays silent.
  if (!row || !row.enabled || (row.mode !== 'pkcs12' && row.mode !== 'csc')) {
    return null;
  }

  let now: Date;
  let asOfDate: string;
  if (input.asOfDate) {
    now = parseUtcIsoDateStart(input.asOfDate);
    asOfDate = input.asOfDate;
  } else {
    const { rows: nowRows } = await sql<{ now: Date | string }>`SELECT pg_catalog.now() AS now`.execute(ctx.trx);
    const rawNow = nowRows[0]?.now;
    now = rawNow instanceof Date ? rawNow : rawNow ? new Date(rawNow) : new Date();
    asOfDate = now.toISOString().slice(0, 10);
  }
  const period = input.period ?? asOfDate.slice(0, 7);

  const { daysUntilExpiry, expiryStatus } = classifySealCertExpiry(row.cert_valid_until, now);
  const bucket = classifySealCertExpiryBucket(expiryStatus, daysUntilExpiry);
  if (!bucket || (expiryStatus !== 'expiring_soon' && expiryStatus !== 'expired')) {
    return null;
  }

  if (input.preferredBucket != null && bucket !== input.preferredBucket) {
    return null;
  }

  const runKey = compactSealCertExpiryRunKey(ctx.orgId, bucket, period);
  const excluded = new Set(input.excludeRunKeys.map((k) => k.toLowerCase()));
  if (excluded.has(runKey.toLowerCase())) {
    return null;
  }

  return {
    hasData: true,
    status: 'active',
    asOfDate,
    period,
    mode: row.mode,
    expiryStatus,
    daysUntilExpiry: expiryStatus === 'expired' ? 0 : (daysUntilExpiry ?? 0),
    bucket,
    expiredCount: expiryStatus === 'expired' ? 1 : 0,
    expiringSoonCount: expiryStatus === 'expiring_soon' ? 1 : 0,
    sevenDayCount: bucket === 'd7' ? 1 : 0,
    fourteenDayCount: bucket === 'd14' ? 1 : 0,
    thirtyDayCount: bucket === 'd30' ? 1 : 0,
    needsReview: true,
    runKey,
  };
}

// Read-only system query so scheduled sweeps and dispatch hydration never write nested
// R0 audit_event rows (#14104).
export const signFlowSealCertExpiringQuery = defineQuery({
  name: 'sign.flow.seal_cert_expiring_eval',
  input: flowSealCertExpiringInput,
  access: 'system',
  handler: evaluateSealCertExpiring,
});

export const signSealCertFlowQueries: SignQueryList = [signFlowSealCertExpiringQuery];
