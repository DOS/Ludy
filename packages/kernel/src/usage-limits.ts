// Per-org abuse limits (#675, plan §4.12): how much one org may use in any 24 hours of inbound email, attachment
// bytes, extraction pages and AI cost, so one org cannot spend the whole deployment's AI budget or flood the shared
// extraction queue (#432 made it fair, not bounded). The worker reserves usage under a per-org advisory lock with
// kernel.usage.reserve (#7271) before it files a message or reads a document (and records any extra pages with
// kernel.usage.record). An item over a limit is never dropped: the worker keeps it, records a deferral
// (kernel.usage.defer) and tries it again once enough of the window has passed; the org's owners get one mail per
// metric in any 24 hours. Counted in ludy_kernel.org_usage, a sliding window like the auth email budget.
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import { UPLOAD_USAGE_METRIC, USAGE_DEFERRAL_METRICS, USAGE_DEFERRAL_SUBJECTS, USAGE_METRICS, type Database, type UsageMetric } from '@ludy/db';
import { zId } from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext } from '@ludy/kernel-runtime';
import { acquireAdvisoryXactLock, advisoryLockKey } from './advisory-lock.ts';
import {
  countActiveOrgStorageBytes,
  emitQuotaSoftWarning,
  releaseOrgStorageReservationById,
  reserveOrgStorageBytes,
  resolveSoftHardQuota,
  storageQuotaExceededError,
  vietnamMonthBounds,
  type ResourceQuotaSnapshotReader,
} from './billing-quotas.ts';
import { STORAGE_RESERVATION_WRITES } from './inbox-items.ts';
import { createMailMessage } from './mail.ts';

export const USAGE_DEFERRED_TEMPLATE = 'kernel.usage.deferred';
// The window every limit counts over, in hours.
export const USAGE_WINDOW_HOURS = 24;

// The limit of each metric over the window: attachment bytes in bytes, AI cost in the deployment's price unit
// (AI_PRICE_*), as a decimal string.
export type UsageLimits = Record<UsageMetric, string>;

// Defaults for one small or medium business: far above a normal day of invoices, low enough that one org cannot use
// the deployment's whole AI budget. ai_cost counts only once AI prices are configured.
export const DEFAULT_USAGE_LIMITS: UsageLimits = {
  inbound_emails: '300',
  attachment_bytes: String(1000 * 1024 * 1024),
  extraction_pages: '1500',
  ai_cost: '20',
  conversation_emails: '300',
};

const zAmount = z.string().regex(/^\d{1,14}(\.\d{1,6})?$/);
const zMetric = z.enum(USAGE_METRICS);

export interface UsageOver {
  metric: UsageMetric;
  used: string;
  limit: string;
  // When enough of the window has passed for the org to be under the limit again.
  retryAt: string;
}

export type UsageReserveResult =
  | { reserved: true; over: null; duplicate?: boolean }
  | { reserved: false; over: UsageOver };

async function checkWindowOver(
  trx: CommandContext['trx'],
  orgId: string,
  metric: UsageMetric,
  limit: string,
  refuseZeroLimit = false,
): Promise<UsageOver | null> {
  // The rows of the window, oldest first, with the running total: the org is back under the limit once the rows up
  // to the first one whose removal leaves less than the limit have left the window.
  const { rows } = await sql<{ used: string; over: boolean; retry_at: Date | null }>`
    WITH w AS (
      SELECT created_at, amount,
             sum(amount) OVER (ORDER BY created_at, id) AS prefix,
             sum(amount) OVER () AS total
      FROM ludy_kernel.org_usage
      WHERE org_id = ${orgId} AND metric = ${metric}
        -- The day's AI cost bounds the extraction queue (#675): what drafts and rewrites cost is the month's budget's (#2382).
        AND (metric <> 'ai_cost' OR feature IS NULL OR module IN ('finance', 'conversation'))
        AND created_at > pg_catalog.now() - pg_catalog.make_interval(hours => ${USAGE_WINDOW_HOURS}::int)
    )
    SELECT (SELECT coalesce(max(total), 0)::text FROM w) AS used,
           (SELECT coalesce(max(total), 0) >= ${limit}::numeric FROM w) AS over,
           (SELECT created_at + pg_catalog.make_interval(hours => ${USAGE_WINDOW_HOURS}::int) FROM w
            WHERE total - prefix < ${limit}::numeric ORDER BY created_at LIMIT 1) AS retry_at`.execute(trx);
  const row = rows[0];
  if (!row?.over) return null;
  if (!row.retry_at) {
    if (!refuseZeroLimit) return null;
    return {
      metric,
      used: row.used,
      limit,
      retryAt: new Date(Date.now() + USAGE_WINDOW_HOURS * 3600 * 1000).toISOString(),
    };
  }
  return { metric, used: row.used, limit, retryAt: row.retry_at.toISOString() };
}

// The first of the metrics the org is at or over its limit on, with when it falls back under; null when it is under
// all of them. A check before use: one item may take an org past a limit, the next one waits.
export const usageOver = defineQuery({
  name: 'kernel.usage.over',
  input: z.strictObject({ metrics: z.array(zMetric).min(1).max(USAGE_METRICS.length), limits: z.partialRecord(zMetric, zAmount) }),
  access: 'system',
  handler: async (ctx, input): Promise<UsageOver | null> => {
    for (const metric of input.metrics) {
      const limit = input.limits[metric];
      if (limit === undefined) continue;
      const over = await checkWindowOver(ctx.trx, ctx.orgId, metric, limit);
      if (over) return over;
    }
    return null;
  },
});

const zReserveEntry = z.strictObject({
  metric: zMetric,
  limit: zAmount,
  amount: zAmount,
});

const zReserveDedupe = z.strictObject({
  kind: z.enum(['inbound_email', 'conversation_email']),
  messageId: z.string().min(1).max(500),
});

// Reserves daily abuse-limit usage under a per-org, per-metric advisory transaction lock (#7271): sums the 24-hour
// window, refuses past any limit (inserting nothing), and inserts positive usage rows in the same transaction so
// concurrent jobs at the edge of a limit cannot both pass. When `dedupe` names an email message already stored for
// this org, redelivery is admitted without consuming additional quota.
export const usageReserve = defineCommand({
  name: 'kernel.usage.reserve',
  input: z.strictObject({
    entries: z
      .array(zReserveEntry)
      .min(1)
      .max(USAGE_METRICS.length)
      .refine((entries) => new Set(entries.map((e) => e.metric)).size === entries.length, 'each metric may appear at most once'),
    dedupe: zReserveDedupe.optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<UsageReserveResult> => {
    await sql`SET LOCAL lock_timeout = '2s'`.execute(ctx.trx);
    const orgKey = ctx.orgId.toLowerCase();
    // Acquire locks in deterministic metric order so multi-metric reservations never deadlock.
    for (const metric of input.entries.map((e) => e.metric).sort()) {
      await acquireAdvisoryXactLock(ctx.trx, advisoryLockKey('ludy.usage_limit', metric, orgKey));
    }
    if (input.dedupe) {
      const existing =
        input.dedupe.kind === 'inbound_email'
          ? await ctx.trx
              .selectFrom('ludy_kernel.inbound_message')
              .select('id')
              .where('org_id', '=', ctx.orgId)
              .where('message_id', '=', input.dedupe.messageId)
              .limit(1)
              .executeTakeFirst()
          : await ctx.trx
              .selectFrom('ludy_kernel.conversation_message')
              .select('id')
              .where('org_id', '=', ctx.orgId)
              .where('kind', '=', 'email')
              .where('external_message_id', '=', input.dedupe.messageId)
              .limit(1)
              .executeTakeFirst();
      if (existing) return { reserved: true, over: null, duplicate: true };
    }
    for (const entry of input.entries) {
      const over = await checkWindowOver(ctx.trx, ctx.orgId, entry.metric, entry.limit, true);
      if (over) return { reserved: false, over };
    }
    const values = input.entries
      .filter((e) => /[1-9]/.test(e.amount))
      .map((e) => ({ org_id: ctx.orgId, metric: e.metric, amount: e.amount }));
    if (values.length > 0) {
      await ctx.trx.insertInto('ludy_kernel.org_usage').values(values).execute();
    }
    return { reserved: true, over: null };
  },
});

// What the worker used for one item. Amounts of zero are left out.
export const usageRecord = defineCommand({
  name: 'kernel.usage.record',
  input: z.strictObject({ entries: z.array(z.strictObject({ metric: zMetric, amount: zAmount })).min(1).max(USAGE_METRICS.length) }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    const values = input.entries.filter((e) => /[1-9]/.test(e.amount)).map((e) => ({ org_id: ctx.orgId, metric: e.metric, amount: e.amount }));
    if (values.length > 0) await ctx.trx.insertInto('ludy_kernel.org_usage').values(values).execute();
    return { recorded: values.length };
  },
});

const METRIC_LABELS: Record<UsageMetric, string> = {
  inbound_emails: 'số email nhận',
  attachment_bytes: 'dung lượng tệp đính kèm',
  extraction_pages: 'số trang đọc chứng từ',
  ai_cost: 'chi phí AI',
  conversation_emails: 'số email khách gửi vào Hộp thư',
};

// An item kept for later because its org is over a limit. The owners are mailed at most once per metric in any 24
// hours, under a per-org lock so two jobs deferring at once send one mail.
export const usageDefer = defineCommand({
  name: 'kernel.usage.defer',
  input: z.strictObject({
    metric: z.enum(USAGE_DEFERRAL_METRICS),
    subjectType: z.enum(USAGE_DEFERRAL_SUBJECTS),
    subjectId: z.string().min(1).max(100),
    retryAt: z.iso.datetime({ offset: true }),
  }),
  // It queues the next day's mail (plan §4.7: a send derives R2; #1563). A system command, so the job runs as before.
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  handler: async (ctx, input) => {
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`crove.usage_deferral:${ctx.orgId}:${input.metric}`}, 0))`.execute(ctx.trx);
    const told = await ctx.trx
      .selectFrom('ludy_kernel.usage_deferral')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('metric', '=', input.metric)
      .where('notified', '=', true)
      .where(sql<boolean>`created_at > pg_catalog.now() - pg_catalog.make_interval(hours => ${USAGE_WINDOW_HOURS}::int)`)
      .limit(1)
      .executeTakeFirst();
    let queued = 0;
    // A document waiting for the AI budget (#2382) mails nobody: the budget's own notice (80% and 100%, once a month) told the
    // owners and admins, and the Inbox shows the file as waiting.
    const aiBudget = input.metric === 'ai_budget';
    if (!told && !aiBudget) {
      const org = await ctx.trx.selectFrom('ludy_kernel.tenant').select(['slug', 'name']).where('org_id', '=', ctx.orgId).executeTakeFirstOrThrow();
      const owners = await ctx.trx.selectFrom('ludy_kernel.tenant_member').select('user_id').where('org_id', '=', ctx.orgId).where('role', '=', 'owner').orderBy('user_id').execute();
      const ids = owners.map((o) => o.user_id);
      const { rows: people } = ids.length
        ? await sql<{ user_id: string; email: string | null }>`SELECT user_id, email FROM ludy_kernel.member_emails(${ids}::uuid[])`.execute(ctx.trx)
        : { rows: [] };
      for (const person of people) {
        if (!person.email) continue;
        const mail = await createMailMessage(ctx, {
          stream: 'transactional',
          source: 'kernel.usage.defer',
          sourceId: null,
          templateKey: USAGE_DEFERRED_TEMPLATE,
          to: person.email,
          subject: `Tổ chức đã dùng hết hạn mức ${METRIC_LABELS[input.metric as UsageMetric]} trong ngày`,
          payload: { metric: input.metric, org: org.name, retryAt: input.retryAt, path: input.metric === 'conversation_emails' ? `/${org.slug}/social/inbox` : `/${org.slug}/inbox` },
          status: 'queued',
        });
        if (mail.status === 'queued') queued++;
      }
    }
    // The org's owners count as told even when none had an address: the audit row says how many were mailed.
    await ctx.trx
      .insertInto('ludy_kernel.usage_deferral')
      .values({
        org_id: ctx.orgId,
        metric: input.metric,
        subject_type: input.subjectType,
        subject_id: input.subjectId,
        retry_at: input.retryAt,
        notified: !told && !aiBudget,
      })
      .execute();
    if (input.subjectType === 'file') {
      await ctx.activity(
        'kernel.file',
        input.subjectId,
        'file.deferred',
        aiBudget ? 'Chờ ngân sách AI: Vy đã hết ngân sách tháng này, tệp sẽ được đọc khi ngân sách được nâng hoặc sang tháng mới' : `Chờ hạn mức ngày mai: tổ chức đã dùng hết ${METRIC_LABELS[input.metric as UsageMetric]} trong ngày`,
      );
    }
    ctx.audit({ metric: input.metric, subjectType: input.subjectType, retryAt: input.retryAt, mailed: queued });
    return { notified: !told && !aiBudget, queued };
  },
});

// The bytes members upload themselves (#7253, plan section 4.12 "upload MB"): the sum of what the org's members stored in
// any 24 hours is capped, and each upload path asks kernel.file.upload.admit before it writes a blob. Unlike the checks
// above this one reserves: the bytes are counted when the upload is admitted, under a per-org lock, so concurrent
// uploads cannot pass the limit together (a refusal by the cap inserts nothing; an upload that fails after it was admitted still
// counts: that is the point against a retry loop).
// A file the org already stores in ludy_kernel.file adds nothing (the blob is content addressed); a caller that writes
// elsewhere (the sign .docx is a tmp blob, not a file row) does not pass the hash, so each of its uploads counts. It fails closed: any error, and a count
// that cannot be read, refuse the upload because the blob is written only after this returns.
export const DEFAULT_UPLOAD_BYTES_PER_DAY = String(10_240 * 1024 * 1024);
// Max whole-number amount that fits in ludy_kernel.org_usage.amount numeric(20, 6) (14 integer digits, < 10^14; #7274 N4).
export const MAX_ORG_USAGE_INTEGER_BYTES = 99_999_999_999_999;
export const MAX_ORG_LIMIT_UPLOAD_MB_PER_DAY = Math.floor(MAX_ORG_USAGE_INTEGER_BYTES / (1024 * 1024));
const UPLOAD_MEMBERS = ['owner', 'admin', 'member'] as const;

// "3 giờ 5 phút", "20 phút", for a wait in seconds (at least one minute).
function waitText(seconds: number): string {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h === 0 ? `${m} phút` : m === 0 ? `${h} giờ` : `${h} giờ ${m} phút`;
}

const megabytes = (bytes: string) => String(Math.floor(Number(bytes) / (1024 * 1024)));

// Read-only "already over" check for kernel.file.upload.begin (#7263): refuses issuing a presigned staging grant
// when the org has already reached its 24-hour upload byte cap, without locking or inserting usage rows.
export async function assertUploadCapNotReached(
  trx: Transaction<Database>,
  orgId: string,
  limitBytes: string = DEFAULT_UPLOAD_BYTES_PER_DAY,
): Promise<void> {
  if (!/^[1-9]\d{0,13}$/.test(limitBytes)) throw new Error('the upload limit must be a whole number of bytes of at most 14 digits');
  const { rows } = await sql<{ used: string; wait_seconds: number | null }>`
    WITH w AS (
      SELECT created_at, amount,
             sum(amount) OVER (ORDER BY created_at, id) AS prefix,
             sum(amount) OVER () AS total
      FROM ludy_kernel.org_usage
      WHERE org_id = ${orgId} AND metric = ${UPLOAD_USAGE_METRIC}
        AND created_at > pg_catalog.now() - pg_catalog.make_interval(hours => ${USAGE_WINDOW_HOURS}::int)
    )
    SELECT (SELECT coalesce(max(total), 0)::text FROM w) AS used,
           (SELECT ceil(extract(epoch FROM created_at + pg_catalog.make_interval(hours => ${USAGE_WINDOW_HOURS}::int) - pg_catalog.now()))::int
            FROM w WHERE total - prefix < ${limitBytes}::numeric ORDER BY created_at LIMIT 1) AS wait_seconds`.execute(trx);
  const row = rows[0];
  if (!row) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
  if (BigInt(row.used.split('.')[0] ?? '0') >= BigInt(limitBytes)) {
    const limitMb = megabytes(limitBytes);
    const wait = row.wait_seconds ?? USAGE_WINDOW_HOURS * 3600;
    throw new DomainError(
      'UPLOAD_LIMIT_REACHED',
      429,
      `Tổ chức đã tải lên đủ ${limitMb} MB trong 24 giờ qua; hãy thử lại sau ${waitText(wait)}`,
      { rule: 'upload_bytes_per_day', limitMb: Number(limitMb), usedMb: Number(megabytes(row.used)), retryAfterSeconds: wait },
    );
  }
}

export interface AdmitUploadOptions {
  readonly billingSnapshot?: ResourceQuotaSnapshotReader | undefined;
}

export async function admitOrgUploadBytes(
  ctx: CommandContext,
  input: { sizeBytes: number; sha256?: string | undefined },
  limitBytes: string = DEFAULT_UPLOAD_BYTES_PER_DAY,
  options?: AdmitUploadOptions,
): Promise<{ counted: boolean; storageReservationId?: string }> {
  if (!/^[1-9]\d{0,13}$/.test(limitBytes)) throw new Error('the upload limit must be a whole number of bytes of at most 14 digits');
  // Resolve commercial storage quota before acquiring any DB advisory lock (Section 3.5 / 4.4).
  const storageQuota = await resolveSoftHardQuota(options?.billingSnapshot, ctx.orgId, 'storageBytes');
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy.upload_limit:${ctx.orgId}`}, 0))`.execute(ctx.trx);
  if (input.sha256 !== undefined) {
    const stored = await ctx.trx
      .selectFrom('ludy_kernel.file')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('sha256', '=', input.sha256)
      .where('original_deleted_at', 'is', null)
      .limit(1)
      .executeTakeFirst();
    if (stored) return { counted: false };
  }
  let currentStorageBytes: bigint | null = null;
  let projectedStorageBytes: bigint | null = null;
  if (storageQuota) {
    currentStorageBytes = await countActiveOrgStorageBytes(ctx.trx, ctx.orgId, ctx.now);
    projectedStorageBytes = currentStorageBytes + BigInt(input.sizeBytes);
    if (storageQuota.hard !== null && (currentStorageBytes >= BigInt(storageQuota.hard) || projectedStorageBytes > BigInt(storageQuota.hard))) {
      throw storageQuotaExceededError(storageQuota.hard, Number(currentStorageBytes), input.sizeBytes);
    }
  }
  const { rows } = await sql<{ used: string; wait_seconds: number | null }>`
    WITH w AS (
      SELECT created_at, amount,
             sum(amount) OVER (ORDER BY created_at, id) AS prefix,
             sum(amount) OVER () AS total
      FROM ludy_kernel.org_usage
      WHERE org_id = ${ctx.orgId} AND metric = ${UPLOAD_USAGE_METRIC}
        AND created_at > pg_catalog.now() - pg_catalog.make_interval(hours => ${USAGE_WINDOW_HOURS}::int)
    )
    SELECT (SELECT coalesce(max(total), 0)::text FROM w) AS used,
           (SELECT ceil(extract(epoch FROM created_at + pg_catalog.make_interval(hours => ${USAGE_WINDOW_HOURS}::int) - pg_catalog.now()))::int
            FROM w WHERE total - prefix + ${String(input.sizeBytes)}::numeric <= ${limitBytes}::numeric ORDER BY created_at LIMIT 1) AS wait_seconds`.execute(ctx.trx);
  const row = rows[0];
  if (!row) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');
  const limitMb = megabytes(limitBytes);
  if (BigInt(input.sizeBytes) > BigInt(limitBytes)) {
    throw new DomainError('UPLOAD_LIMIT_REACHED', 429, `Tệp lớn hơn giới hạn tải lên của tổ chức (${limitMb} MB trong 24 giờ)`, { rule: 'upload_bytes_per_day', limitMb: Number(limitMb), usedMb: Number(megabytes(row.used)), retryAfterSeconds: null });
  }
  if (BigInt(row.used.split('.')[0] ?? '0') + BigInt(input.sizeBytes) > BigInt(limitBytes)) {
    const wait = row.wait_seconds ?? USAGE_WINDOW_HOURS * 3600;
    throw new DomainError(
      'UPLOAD_LIMIT_REACHED',
      429,
      `Tổ chức đã tải lên đủ ${limitMb} MB trong 24 giờ qua; hãy thử lại sau ${waitText(wait)}`,
      { rule: 'upload_bytes_per_day', limitMb: Number(limitMb), usedMb: Number(megabytes(row.used)), retryAfterSeconds: wait },
    );
  }
  await ctx.trx.insertInto('ludy_kernel.org_usage').values({ org_id: ctx.orgId, metric: UPLOAD_USAGE_METRIC, amount: String(input.sizeBytes) }).execute();
  let storageReservationId: string | undefined;
  if (storageQuota) {
    const reservationId = await reserveOrgStorageBytes(ctx.trx, ctx.orgId, input.sizeBytes, input.sha256, ctx.now);
    // Only expose reservation ids for non-deduped (sha256 IS NULL) isolated attachment uploads (#13918).
    // Content-addressed ludy_kernel.file and avatar uploads release by sha256 via releaseOrgStorageReservation.
    if (input.sha256 === undefined && !(ctx.actor.type === 'user' && ctx.actor.extension)) {
      storageReservationId = reservationId;
    }
  }
  if (storageQuota && storageQuota.soft !== null && projectedStorageBytes !== null && currentStorageBytes !== null && projectedStorageBytes >= BigInt(storageQuota.soft)) {
    await emitQuotaSoftWarning(ctx, {
      resource: 'storage_bytes',
      period: vietnamMonthBounds(ctx.now).period,
      limit: storageQuota.soft,
      current: Number(projectedStorageBytes),
      before: Number(currentStorageBytes),
    });
  }
  return storageReservationId === undefined ? { counted: true } : { counted: true, storageReservationId };
}

export function admitUploadCommand(limitBytes: string = DEFAULT_UPLOAD_BYTES_PER_DAY, options?: AdmitUploadOptions) {
  if (!/^[1-9]\d{0,13}$/.test(limitBytes)) throw new Error('the upload limit must be a whole number of bytes of at most 14 digits');
  return defineCommand({
    name: 'kernel.file.upload.admit',
    input: z.strictObject({
      sizeBytes: z.number().int().min(1).max(MAX_ORG_USAGE_INTEGER_BYTES),
      // The file's content hash when the caller knows it: a file the org already stores adds nothing.
      sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    }),
    risk: 'R1',
    sideEffect: 'internal',
    access: UPLOAD_MEMBERS,
    // Extension and desktop tokens with the meetings scope count their meeting media and live-chunk uploads (#7256).
    extension: { scope: 'meetings' },
    handler: async (ctx, input): Promise<{ counted: boolean; storageReservationId?: string }> => {
      // Defense-in-depth (#7256): extension and desktop meeting uploads are sealed per meeting and never deduplicated
      // against ludy_kernel.file, so refuse sha256 for extension actors before any file lookup.
      if (ctx.actor.type === 'user' && ctx.actor.extension && input.sha256 !== undefined) {
        throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', { rule: 'extension_scope' });
      }
      return admitOrgUploadBytes(ctx, input, limitBytes, options);
    },
  });
}

// Exact allowlist of parent commands permitted to invoke kernel.file.upload.release_reservation in the same transaction
// once their committed row is counted by ludy_kernel.org_active_storage_bytes() (#13918). Never use wildcards.
const RESERVATION_RELEASE_PARENT_COMMANDS: ReadonlySet<string> = new Set([
  'messenger.attachment.create',
  'notes.attachment.create',
  'kernel.coworker.attachment.create',
  'projects.task.attachment.create',
  'projects.comms.attachment.create',
  'projects.proof.revision_add',
  'projects.site_log.photo_attach',
  'projects.punch_item.photo_attach',
  'projects.equipment_photo.attach',
  'projects.drawing_revision.create',
]);

// Internal sub-command invoked by allowlisted attachment commit commands inside the same transaction once the
// attachment row is committed into org_active_storage_bytes() (#13918). Never callable directly via RPC.
export const releaseUploadStorageReservation = defineCommand({
  name: 'kernel.file.upload.release_reservation',
  input: z.strictObject({
    reservationId: zId,
    sizeBytes: z.number().int().min(1).max(MAX_ORG_USAGE_INTEGER_BYTES),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: UPLOAD_MEMBERS,
  writes: [...STORAGE_RESERVATION_WRITES],
  handler: async (ctx, input): Promise<{ released: boolean }> => {
    if (!ctx.parentCommand || !RESERVATION_RELEASE_PARENT_COMMANDS.has(ctx.parentCommand)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ được giải phóng hạn mức tạm khi hoàn tất lưu tệp đính kèm');
    }
    const reservationId = input.reservationId.toLowerCase();
    const released = await releaseOrgStorageReservationById(ctx.trx, ctx.orgId, reservationId, input.sizeBytes);
    ctx.audit({ reservationId, sizeBytes: input.sizeBytes, released });
    return { released };
  },
});

// Internal server-only cleanup invoked by HTTP upload handlers when a post-admit step fails (blob put error,
// commit error, or losing a concurrent clientUploadToken replay race) so the uncommitted non-deduped reservation
// is freed immediately instead of waiting for the 60 s TTL sweep (#14406). Never exposed via oRPC or MCP.
export const releaseFailedUploadStorageReservation = defineCommand({
  name: 'kernel.file.upload.release_failed_reservation',
  input: z.strictObject({
    reservationId: zId,
    sizeBytes: z.number().int().min(1).max(MAX_ORG_USAGE_INTEGER_BYTES),
    releaseCause: z.enum(['blob_put_failed', 'commit_failed', 'replay_race']),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: UPLOAD_MEMBERS,
  writes: [...STORAGE_RESERVATION_WRITES],
  handler: async (ctx, input): Promise<{ released: boolean }> => {
    if (ctx.actor.type !== 'user' || ctx.actor.extension || ctx.parentCommand) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ được giải phóng hạn mức tạm khi hoàn tất xử lý lỗi tải tệp');
    }
    const reservationId = input.reservationId.toLowerCase();
    const released = await releaseOrgStorageReservationById(ctx.trx, ctx.orgId, reservationId, input.sizeBytes);
    ctx.audit({ reservationId, sizeBytes: input.sizeBytes, releaseCause: input.releaseCause, released });
    return { released };
  },
});

export const admitUpload = admitUploadCommand();

export const usageCommands = [
  usageRecord,
  usageReserve,
  usageDefer,
  releaseUploadStorageReservation,
  releaseFailedUploadStorageReservation,
];
export const usageQueries = [usageOver];
