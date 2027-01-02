// SPDX-License-Identifier: AGPL-3.0-only
// Open-core monthly eSign, outbound email, and active storage quota seam (Issue #12738 Slice 1E;
// docs/plan/ludy-cloud-billing-entitlements.md Section 4.4). Zero payment SDKs or retail pricing logic:
// self-hosted deployments (self_host) and cold-start billing outages (unavailable) fail open (ADR-0053).
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { Database } from '@ludy/db';
import { DomainError, defineCommand, type CommandContext } from '@ludy/kernel-runtime';
import { QUOTA_WARNING, notifyMembers, ownersAndAdmins } from './notifications.ts';

export interface SoftHardQuota {
  readonly soft: number | null;
  readonly hard: number | null;
}

export type MonthlyQuotaResource = 'esign_envelopes' | 'outbound_emails' | 'storage_bytes';

export type SoftHardQuotaField = 'esignEnvelopesPerMonth' | 'outboundEmailsPerMonth' | 'storageBytes';

export interface ResourceQuotasSnapshot {
  readonly quotas: {
    readonly seats?: { readonly hard: number | null } | undefined;
    readonly esignEnvelopesPerMonth?: SoftHardQuota | undefined;
    readonly outboundEmailsPerMonth?: SoftHardQuota | undefined;
    readonly storageBytes?: SoftHardQuota | undefined;
  };
}

export type ResourceQuotaSnapshotResult =
  | { readonly kind: 'self_host' }
  | { readonly kind: 'fresh'; readonly snapshot: ResourceQuotasSnapshot }
  | { readonly kind: 'stale'; readonly snapshot: ResourceQuotasSnapshot }
  | { readonly kind: 'unavailable'; readonly reason?: string | undefined };

export type ResourceQuotaSnapshotReader = (orgId: string) => Promise<ResourceQuotaSnapshotResult>;

export const QUOTA_SOFT_REACHED_EVENT = 'kernel.quota.soft_reached';
export const SIGN_QUOTA_SOFT_REACHED_EVENT = 'sign.quota.soft_reached';

// Security-critical and verification/legal/abuse email templates exempt from commercial outbound-email hard caps
// (Section 4.4). Auth emails (password reset, step-up MFA, magic link, signup confirmation, reauth) are sent by
// Supabase Auth outside ludy_kernel.mail_message and are inherently exempt; stream = 'system' (member invites)
// is also always exempt.
export const OUTBOUND_EMAIL_QUOTA_EXEMPT_TEMPLATES: readonly string[] = [
  'kernel.member.invite',
  'kernel.usage.deferred',
  'sign.otp',
  'sign.direct_otp',
  // In-flight eSign ceremony emails (sequential next-signer invite, delegation, completion): bounded by
  // quotas.esignEnvelopesPerMonth and exempt from email hard caps so in-flight signing never stalls (Section 4.4).
  'sign.invite',
  'sign.delegated',
  'sign.completed',
  'projects.portal_otp',
  'projects.roadmap_otp',
  'notes.share_otp',
  'notes.wiki_otp',
  'email.signup_direct_confirm',
  'email.signup_confirm',
  'email.landing_page.doi',
  'email.api_v1.doi',
];

const EXEMPT_TEMPLATE_SET: ReadonlySet<string> = new Set(OUTBOUND_EMAIL_QUOTA_EXEMPT_TEMPLATES);

const EXEMPT_SOURCE_SET: ReadonlySet<string> = new Set([
  'kernel.member.invite.create',
  'kernel.usage.defer',
]);

export function isCommercialEmailQuotaExempt(
  stream: string,
  templateKey: string,
  source?: string | null,
): boolean {
  if (stream === 'system') return true;
  if (EXEMPT_TEMPLATE_SET.has(templateKey)) return true;
  if (source && EXEMPT_SOURCE_SET.has(source)) return true;
  return false;
}

const VN_MONTH_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Ho_Chi_Minh',
  year: 'numeric',
  month: '2-digit',
});

// Canonical Vietnam calendar month bounds (Asia/Ho_Chi_Minh, fixed UTC+07:00, no DST), matching
// packages/kernel/src/ai-budget.ts and modules/email/src/campaigns.ts.
export function vietnamMonthBounds(now: Date = new Date()): {
  readonly period: string;
  readonly start: Date;
  readonly nextStart: Date;
} {
  const parts = VN_MONTH_FORMATTER.formatToParts(now);
  const year = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const period = `${year}-${month}`;
  const start = new Date(`${year}-${month}-01T00:00:00+07:00`);
  const monthNum = Number(month);
  const nextYear = monthNum === 12 ? Number(year) + 1 : Number(year);
  const nextMonth = monthNum === 12 ? '01' : String(monthNum + 1).padStart(2, '0');
  const nextStart = new Date(`${nextYear}-${nextMonth}-01T00:00:00+07:00`);
  return { period, start, nextStart };
}

function normalizeLimit(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

// Resolves a commercial soft/hard quota ceiling from the billing snapshot port.
// Fails open (returns null) on self-host, unavailable snapshots, unbounded ceilings (both null), or adapter errors.
export async function resolveSoftHardQuota(
  reader: ResourceQuotaSnapshotReader | undefined,
  orgId: string,
  field: SoftHardQuotaField,
): Promise<SoftHardQuota | null> {
  if (!reader) return null;
  let result: ResourceQuotaSnapshotResult;
  try {
    result = await reader(orgId);
  } catch {
    return null;
  }
  if (result.kind !== 'fresh' && result.kind !== 'stale') return null;
  const raw = result.snapshot.quotas[field];
  if (!raw) return null;
  const soft = normalizeLimit(raw.soft);
  const hard = normalizeLimit(raw.hard);
  if (soft === null && hard === null) return null;
  return { soft, hard };
}

function formatBytesHuman(bytes: number): string {
  const gib = 1024 * 1024 * 1024;
  const mib = 1024 * 1024;
  if (bytes >= gib) {
    const val = bytes / gib;
    return `${Number.isInteger(val) ? val : val.toFixed(1)} GB`;
  }
  if (bytes >= mib) {
    const val = bytes / mib;
    return `${Number.isInteger(val) ? val : val.toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${Math.ceil(bytes / 1024)} KB`;
  }
  return `${bytes} B`;
}

export function esignQuotaExceededError(limit: number, current: number): DomainError {
  return new DomainError(
    'QUOTA_EXCEEDED',
    403,
    `Tổ chức đã đạt giới hạn gửi tài liệu ký kết trong tháng của gói hiện tại (tối đa ${limit} bộ hồ sơ/tháng, hiện đã gửi ${current}); hãy nâng cấp gói hoặc chờ sang tháng mới`,
    { resource: 'esign_envelopes', limit, current },
  );
}

// Non-disclosing variant for unauthenticated public signing routes (sign-direct-link, sign-public-hub):
// never reveals the tenant's commercial tier ceiling or monthly signing volume to anonymous visitors.
export function esignPublicQuotaExceededError(): DomainError {
  return new DomainError(
    'QUOTA_EXCEEDED',
    403,
    'Biểu mẫu ký tạm thời không khả dụng; vui lòng liên hệ đơn vị gửi tài liệu',
    { resource: 'esign_envelopes' },
  );
}

export function outboundEmailQuotaExceededError(limit: number, current: number): DomainError {
  return new DomainError(
    'QUOTA_EXCEEDED',
    403,
    `Tổ chức đã đạt giới hạn gửi email trong tháng của gói hiện tại (tối đa ${limit} email/tháng, hiện đã gửi ${current}); hãy nâng cấp gói hoặc chờ sang tháng mới`,
    { resource: 'outbound_emails', limit, current },
  );
}

export function storageQuotaExceededError(
  limitBytes: number,
  currentBytes: number,
  requestedBytes?: number,
): DomainError {
  const details: Record<string, unknown> = {
    resource: 'storage_bytes',
    limit: limitBytes,
    current: currentBytes,
  };
  if (requestedBytes !== undefined) details.requested = requestedBytes;
  return new DomainError(
    'QUOTA_EXCEEDED',
    403,
    `Tổ chức đã đạt giới hạn dung lượng lưu trữ của gói hiện tại (tối đa ${formatBytesHuman(limitBytes)}, hiện đang dùng ${formatBytesHuman(currentBytes)}); hãy nâng cấp gói hoặc xóa bớt tệp không còn cần thiết`,
    details,
  );
}

export const STORAGE_RESERVATION_TTL_MS = 60 * 1_000;

// RLS-independent active tenant storage bytes via sealed-context STABLE SECURITY DEFINER function
// ludy_kernel.org_active_storage_bytes() (reads ludy_kernel.ctx_org_id() only) plus unexpired per-admit
// upload reservations in ludy_kernel.org_storage_reservation so concurrent admits cannot race past hard limits.
export async function countActiveOrgStorageBytes(
  trx: Transaction<Database>,
  orgId: string,
  now: Date = new Date(),
): Promise<bigint> {
  const { rows } = await sql<{ total_bytes: string }>`
    SELECT (
      COALESCE(ludy_kernel.org_active_storage_bytes(), 0)
      + COALESCE(
          (SELECT pg_catalog.sum(r.size_bytes)
             FROM ludy_kernel.org_storage_reservation r
            WHERE r.org_id = ${orgId}::uuid
              AND r.expires_at > ${now}),
          0
        )
    )::text AS total_bytes
  `.execute(trx);
  return BigInt(rows[0]?.total_bytes ?? '0');
}

// Prunes expired storage reservations for orgId and records one per-admit short-TTL reservation under ludy.upload_limit:<orgId>.
// Returns the inserted reservation id so isolated attachment commits can release it in the same transaction.
export async function reserveOrgStorageBytes(
  trx: Transaction<Database>,
  orgId: string,
  sizeBytes: number,
  sha256: string | undefined,
  now: Date,
): Promise<string> {
  await sql`
    DELETE FROM ludy_kernel.org_storage_reservation
     WHERE org_id = ${orgId}::uuid
       AND expires_at <= ${now}
  `.execute(trx);
  const expiresAt = new Date(now.getTime() + STORAGE_RESERVATION_TTL_MS);
  const { rows } = await sql<{ id: string }>`
    INSERT INTO ludy_kernel.org_storage_reservation (org_id, size_bytes, sha256, expires_at)
    VALUES (${orgId}::uuid, ${String(sizeBytes)}::bigint, ${sha256 ?? null}, ${expiresAt})
    RETURNING id::text AS id
  `.execute(trx);
  const id = rows[0]?.id;
  if (!id) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
  return id;
}

// Releases one matching per-admit reservation by sha256 when ingestFileRow commits (new or duplicate file).
export async function releaseOrgStorageReservation(
  trx: Transaction<Database>,
  orgId: string,
  sha256: string,
): Promise<void> {
  await sql`
    DELETE FROM ludy_kernel.org_storage_reservation
     WHERE org_id = ${orgId}::uuid
       AND id = (
         SELECT r.id
           FROM ludy_kernel.org_storage_reservation r
          WHERE r.org_id = ${orgId}::uuid
            AND r.sha256 = ${sha256}
          ORDER BY r.created_at ASC
          LIMIT 1
       )
  `.execute(trx);
}

// Releases one non-deduped per-admit reservation (sha256 IS NULL) by exact id and byte size when an isolated
// attachment row (Messenger or Inbox outbound staging) commits into org_active_storage_bytes() (#13918).
export async function releaseOrgStorageReservationById(
  trx: Transaction<Database>,
  orgId: string,
  reservationId: string,
  sizeBytes: number,
): Promise<boolean> {
  const { rows } = await sql<{ id: string }>`
    DELETE FROM ludy_kernel.org_storage_reservation
     WHERE org_id = ${orgId}::uuid
       AND id = ${reservationId}::uuid
       AND sha256 IS NULL
       AND size_bytes = ${String(sizeBytes)}::bigint
    RETURNING id::text AS id
  `.execute(trx);
  return rows.length > 0;
}

// Billable outbound emails in the current Vietnam calendar month (excluding stream = 'system' and security-critical
// OTP / verification / abuse-deferral templates). Uses mail_message_org_created_idx (org_id, created_at DESC).
export async function countMonthlyBillableOutboundEmails(
  trx: Transaction<Database>,
  orgId: string,
  now: Date,
  options: { readonly includeQueued?: boolean; readonly excludeMessageId?: string } = {},
): Promise<number> {
  const { start, nextStart } = vietnamMonthBounds(now);
  const statuses = options.includeQueued
    ? ['queued', 'scheduled', 'sending', 'sent', 'delivered', 'bounced', 'complained', 'ambiguous']
    : ['sending', 'sent', 'delivered', 'bounced', 'complained', 'ambiguous'];
  const exemptTemplates = [...OUTBOUND_EMAIL_QUOTA_EXEMPT_TEMPLATES];
  const { rows } = await sql<{ cnt: number }>`
    SELECT pg_catalog.count(*)::int AS cnt
      FROM ludy_kernel.mail_message
     WHERE org_id = ${orgId}::uuid
       AND stream IN ('transactional', 'marketing')
       AND status = ANY(${statuses}::text[])
       AND template_key <> ALL(${exemptTemplates}::text[])
       AND COALESCE(sent_at, scheduled_at, created_at) >= ${start}
       AND COALESCE(sent_at, scheduled_at, created_at) < ${nextStart}
       ${options.excludeMessageId ? sql`AND id <> ${options.excludeMessageId}::uuid` : sql``}
  `.execute(trx);
  return Number(rows[0]?.cnt ?? 0);
}

export interface QuotaSoftWarningInput {
  readonly resource: MonthlyQuotaResource;
  readonly period: string;
  readonly limit: number;
  readonly current: number;
  // Optional pre-operation usage so user-actor commands emit outbox events only on threshold crossing
  // (avoiding both outbox spam and mid-transaction process-global cache poisoning on rollback).
  readonly before?: number | undefined;
  // Module-owned outbox event name (Runtime requires event prefix === command module prefix).
  readonly eventName?: string | undefined;
}

// Emits an outbox event (default kernel.quota.soft_reached, or sign.quota.soft_reached for sign.* commands)
// handled by kernel.notification.dispatch -> kernel.quota_warning. Safe to call from both user-actor and
// system-actor commands inside a transaction; DB UNIQUE (org_id, user_id, dedupe_key) guarantees once-per-month delivery.
export async function emitQuotaSoftWarning(
  ctx: CommandContext,
  input: QuotaSoftWarningInput,
): Promise<boolean> {
  if (input.current < input.limit) return false;
  if (input.before !== undefined && input.before >= input.limit && !(input.limit === 0 && input.before === 0)) {
    return false;
  }
  const payload = {
    resource: input.resource,
    period: input.period,
    limit: String(input.limit),
    current: String(input.current),
  };
  if (input.eventName === SIGN_QUOTA_SOFT_REACHED_EVENT) {
    await ctx.emit('sign.quota.soft_reached', payload);
  } else {
    await ctx.emit('kernel.quota.soft_reached', payload);
  }
  return true;
}

// Directly notifies owners and admins inside a system-actor command (e.g. kernel.mail.queue.begin or kernel.quota.warn).
// Deduplicates strictly in PostgreSQL (never mutating in-process state inside an uncommitted transaction).
export async function notifyQuotaSoftWarning(
  ctx: CommandContext,
  input: QuotaSoftWarningInput,
): Promise<number> {
  const dedupeKey = `quota_warning:${input.resource}:${input.period}`;
  const existing = await ctx.trx
    .selectFrom('ludy_kernel.notification')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('kind', '=', QUOTA_WARNING)
    .where('dedupe_key', '=', dedupeKey)
    .limit(1)
    .executeTakeFirst();
  if (existing) return 0;
  return notifyMembers(ctx, {
    kind: QUOTA_WARNING,
    users: await ownersAndAdmins(ctx),
    key: dedupeKey,
    detail: {
      resource: input.resource,
      period: input.period,
      limit: String(input.limit),
      current: String(input.current),
    },
    required: true,
  });
}

const zQuotaResource = z.enum(['esign_envelopes', 'outbound_emails', 'storage_bytes']);

// System command invoked by orgless HTTP edge routes (sign-api-v1, sign-direct-link, sign-public-hub, email-api-v1)
// after a SECURITY DEFINER write crosses a soft quota limit.
export const quotaWarnCommand = defineCommand({
  name: 'kernel.quota.warn',
  input: z.strictObject({
    resource: zQuotaResource,
    period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
    limit: z.number().int().min(0),
    current: z.number().int().min(0),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ sent: number }> => {
    const sent = await notifyQuotaSoftWarning(ctx, input);
    return { sent };
  },
});

// Maps a PostgreSQL P0001 QUOTA_EXCEEDED exception raised by the billing quota triggers into a typed 403 DomainError.
export function mapBillingQuotaPgError(error: unknown): DomainError | null {
  const pg = error as { code?: string; message?: string; detail?: string } | null;
  if (pg?.code !== 'P0001' || pg.message !== 'QUOTA_EXCEEDED') return null;
  let parsed: { resource?: unknown; limit?: unknown; current?: unknown; public?: unknown } = {};
  try {
    parsed = JSON.parse(pg.detail ?? '{}') as typeof parsed;
  } catch {
    parsed = {};
  }
  const limit = typeof parsed.limit === 'number' && Number.isSafeInteger(parsed.limit) ? parsed.limit : 0;
  const current = typeof parsed.current === 'number' && Number.isSafeInteger(parsed.current) ? parsed.current : 0;
  if (parsed.resource === 'esign_envelopes') {
    return parsed.public === true ? esignPublicQuotaExceededError() : esignQuotaExceededError(limit, current);
  }
  if (parsed.resource === 'outbound_emails') {
    return outboundEmailQuotaExceededError(limit, current);
  }
  return new DomainError(
    'QUOTA_EXCEEDED',
    403,
    'Tổ chức đã đạt giới hạn của gói hiện tại; hãy nâng cấp gói hoặc giảm bớt mức sử dụng',
  );
}
