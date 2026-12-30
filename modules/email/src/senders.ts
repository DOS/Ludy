// SPDX-License-Identifier: AGPL-3.0-only
// Sender domains (email plan docs/plan/email.md section 3.4, issue #540). The domain checks read DNS in the worker, never here: no network in a
// handler.
// - email.sender_domain.add: owners and admins add a domain the org sends from. The API made the proof token and the DKIM key and sealed the private
//   half; the command stores the row (pending) and the sealed key. The worker's first check runs within the minute.
// - email.sender_domain.check: owners and admins ask for a recheck now (at most one a minute); the worker's sweep takes it.
// - email.sender_domain.remove: owners and admins remove a domain: it stops being a sender, and another org may then verify it.
// - email.sender_domain.record_check: the worker records what a check read, in the org's system context. It decides the status (domain.ts): verified
//   when the org proves it controls the domain and SPF or DKIM is set, failing when a verified domain stops proving, pending while it never has.
// - email.sender_domain.list: what the Email screen reads.
// - email.sender.from: the From a mail of a stream may carry (domain.ts resolveFrom), for the other modules that send mail.
// - email.sender.verified_domains: the names of the org's verified sender domains and nothing else, for the modules that must know which domains are the org's own (#12177).
// - email.sender.transactional_from: the same for a transactional mail that another module's template builds in the mail worker (the meeting follow-up, #12170), read as the system
//   per mail, with the domain's id and DKIM selector so the worker signs it; null when the org has no verified domain.
import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  zEmailApiGuardEvaluateInput,
  zEmailApiGuardResumeInput,
  zEmailFromInput,
  zEmailTransactionalFromInput,
  zEmailSenderDomainAdd,
  zEmailSenderDomainRecordCheck,
  zEmailSenderDomainRef,
  tableWrite,
  vietnamDayBounds,
  vietnamMonth,
  vietnamToday,
  type EmailApiGuardEvaluateResult,
  type EmailApiGuardResumeResult,
  type EmailByoProvider,
  type EmailDeliverabilityHealth,
  type EmailDmarcPolicy,
  type EmailFrom,
  type EmailTransactionalFrom,
  type EmailGuardPauseReason,
  type EmailSenderDomain,
  type EmailSenderDomainList,
} from '@ludy/kernel-contract';
import { kernelManifest, notifyMembers, ownersAndAdmins } from '@ludy/kernel';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  EMAIL_API_GUARD_WINDOW_DAYS,
  computeStreamDeliverabilityStatus,
  effectiveDefaultDomainId,
  effectiveDmarcPolicy,
  evaluateApiGuardRates,
} from './deliverability.ts';
import { defaultQcLabelForPack } from './domain/locale.ts';
import { readOrgEmailLocale } from './org-locale.ts';
import {
  MAX_SENDER_DOMAINS_PER_ORG,
  RECHECK_MIN_SECONDS,
  effectiveSpfInclude,
  effectiveSpfOk,
  expectedRecords,
  hasPendingSpfRecheck,
  marketingEligible,
  nextStatus,
  normalizeDomain,
  resolveFrom,
  spfCheckedIncludeToken,
  spfIncludeOf,
  type DomainEvaluation,
  type SenderDomainState,
  type SenderDomainStatus,
} from './domain.ts';
import { emailManifest } from './manifest.ts';
import { activeProviderAccountOf, providerAccountByoSummary } from './provider.ts';
import {
  apiRequiresVerifiedDomain,
  complaintsSupported,
  configuredMailProvider,
  defaultMonthlySendCap,
  deploymentSender,
} from './settings.ts';

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const MEMBERS: readonly MemberRole[] = ['owner', 'admin', 'member'];

const notFound = () => new DomainError('SENDER_DOMAIN_NOT_FOUND', 404, 'Không tìm thấy tên miền gửi thư này');

type DomainFailingReason = 'dns_unavailable' | 'held_elsewhere' | 'dns_mismatch';

/**
 * Notify every owner and admin in the organization when a verified domain transitions to failing
 * and stops marketing sends, deduplicated once per domain per Vietnam day (#6612, #8208).
 */
async function notifyDomainFailing(
  ctx: CommandContext,
  input: { id: string; domain: string; reason: DomainFailingReason },
): Promise<void> {
  const users = await ownersAndAdmins(ctx);
  if (users.length === 0) return;
  await notifyMembers(ctx, {
    kind: 'email.domain_failing',
    users,
    key: `email_domain_failing:${ctx.orgId}:${input.id}:${vietnamToday(ctx.now)}`,
    subject: { type: 'email.sender_domain', id: input.id },
    required: true,
    detail: {
      domain: input.domain,
      reason: input.reason,
    },
  });
}

interface Row {
  id: string;
  domain: string;
  status: SenderDomainStatus;
  is_default: boolean;
  verify_token: string;
  dkim_selector: string;
  dkim_public_key: string;
  txt_ok: boolean | null;
  spf_ok: boolean | null;
  spf_checked_include: string | null;
  dkim_ok: boolean | null;
  dmarc_present: boolean | null;
  dmarc_policy: EmailDmarcPolicy | null;
  check_error: 'dns_unavailable' | null;
  held_elsewhere: boolean;
  verified_at: Date | null;
  failing_since: Date | null;
  checked_at: Date | null;
  created_at: Date;
}

const COLUMNS = [
  'id', 'domain', 'status', 'is_default', 'verify_token', 'dkim_selector', 'dkim_public_key', 'txt_ok', 'spf_ok', 'spf_checked_include', 'dkim_ok', 'dmarc_present', 'dmarc_policy', 'check_error',
  'held_elsewhere', 'verified_at', 'failing_since', 'checked_at', 'created_at',
] as const;

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

export function senderDomainView(
  row: Row,
  spfInclude: string | null = spfIncludeOf(),
  hasByoProvider = false,
): EmailSenderDomain {
  const spfOk = effectiveSpfOk({
    checkedAt: row.checked_at,
    spfOk: row.spf_ok,
    spfCheckedInclude: row.spf_checked_include,
    effectiveInclude: spfInclude,
    hasByoProvider,
  });
  const found = { verify: row.txt_ok, spf: spfOk, dkim: row.dkim_ok, dmarc: row.dmarc_present } as const;
  // A check that could not read leaves the flags as they were; they show as found or not found only when the last check read them.
  return {
    id: row.id,
    domain: row.domain,
    status: row.status,
    isDefault: row.is_default,
    dmarcPolicy: row.dmarc_policy,
    records: expectedRecords(
      { domain: row.domain, verifyToken: row.verify_token, dkimSelector: row.dkim_selector, dkimPublicKey: row.dkim_public_key },
      spfInclude,
    ).map((r) => ({
      ...r,
      ok: row.checked_at === null ? null : found[r.purpose],
    })),
    checkError: row.check_error,
    heldElsewhere: row.held_elsewhere,
    marketingReady: marketingEligible({ status: row.status, spfOk, dkimOk: row.dkim_ok, dmarcPresent: row.dmarc_present }, spfInclude),
    verifiedAt: iso(row.verified_at),
    failingSince: iso(row.failing_since),
    checkedAt: iso(row.checked_at),
    createdAt: row.created_at.toISOString(),
  };
}

// Reads the member-readable active BYO provider mirror on ludy_email.marketing_setting so every org role
// (owner, admin, member, system) evaluates the same effective SPF include without hitting provider_account RLS.
async function orgByoProviderOf(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<EmailByoProvider | null> {
  const row = await ctx.trx
    .selectFrom('ludy_email.marketing_setting')
    .select(['byo_provider'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  return (row?.byo_provider as EmailByoProvider | null | undefined) ?? null;
}

async function domainsOf(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<Row[]> {
  return (await ctx.trx.selectFrom('ludy_email.sender_domain').select(COLUMNS).where('org_id', '=', ctx.orgId).orderBy('domain').execute()) as Row[];
}

export const emailSenderDomainAdd = defineCommand({
  name: 'email.sender_domain.add',
  input: zEmailSenderDomainAdd,
  // It stores a row and a sealed key; the DNS check that follows only reads. Nothing leaves Ludy.
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'sender_domain', ['domain', 'verify_token', 'dkim_selector', 'dkim_public_key', 'created_by']),
    tableWrite(emailManifest.tables, 'ludy_email', 'dkim_key', ['key_id', 'envelope']),
  ],
  handler: async (ctx, input): Promise<EmailSenderDomain> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên đang đăng nhập mới thêm được tên miền gửi thư');
    const domain = normalizeDomain(input.domain);
    if (!domain) throw new DomainError('SENDER_DOMAIN_INVALID', 422, 'Hãy nhập tên miền công khai của doanh nghiệp, ví dụ congty.vn (không phải địa chỉ thư, đường dẫn hay tên nội bộ)');
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_email.sender_domain:${ctx.orgId}`}, 0))`.execute(ctx.trx);
    const have = await ctx.trx.selectFrom('ludy_email.sender_domain').select(['domain']).where('org_id', '=', ctx.orgId).execute();
    if (have.some((d) => d.domain === domain)) throw new DomainError('SENDER_DOMAIN_EXISTS', 409, 'Tên miền này đã có trong danh sách của bạn');
    if (have.length >= MAX_SENDER_DOMAINS_PER_ORG) throw new DomainError('SENDER_DOMAIN_LIMIT', 409, `Mỗi tổ chức có tối đa ${MAX_SENDER_DOMAINS_PER_ORG} tên miền gửi thư`);
    const inserted = await ctx.trx
      .insertInto('ludy_email.sender_domain')
      .values({ org_id: ctx.orgId, domain, verify_token: randomBytes(16).toString('hex'), dkim_selector: input.dkimSelector, dkim_public_key: input.dkimPublicKey, created_by: ctx.actor.userId })
      .returning(COLUMNS)
      .executeTakeFirstOrThrow();
    await sql`SELECT ludy_email.dkim_key_put(${inserted.id}::uuid, ${input.credential.keyId}, decode(${input.credential.envelope}, 'base64'))`.execute(ctx.trx);
    const byoProvider = await orgByoProviderOf(ctx);
    ctx.audit({ domain });
    return senderDomainView(inserted as Row, effectiveSpfInclude(byoProvider), byoProvider !== null);
  },
});

export const emailSenderDomainCheck = defineCommand({
  name: 'email.sender_domain.check',
  input: zEmailSenderDomainRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [tableWrite(emailManifest.tables, 'ludy_email', 'sender_domain', ['check_requested_at', 'next_check_at', 'updated_at'])],
  handler: async (ctx, input): Promise<{ queued: true }> => {
    const row = await ctx.trx
      .selectFrom('ludy_email.sender_domain')
      .select(['domain', 'checked_at', 'check_requested_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw notFound();
    const recentAt = Math.max(row.checked_at?.getTime() ?? 0, row.check_requested_at?.getTime() ?? 0);
    if (recentAt > 0 && ctx.now.getTime() - recentAt < RECHECK_MIN_SECONDS * 1000) {
      throw new DomainError('CHECK_TOO_SOON', 409, 'Vừa kiểm tra xong. Hãy đợi một phút rồi kiểm tra lại', { retryAfterSeconds: RECHECK_MIN_SECONDS });
    }
    await ctx.trx.updateTable('ludy_email.sender_domain').set({ check_requested_at: ctx.now, next_check_at: ctx.now, updated_at: ctx.now }).where('org_id', '=', ctx.orgId).where('id', '=', input.id).execute();
    ctx.audit({ domain: row.domain });
    return { queued: true };
  },
});

export const emailSenderDomainRemove = defineCommand({
  name: 'email.sender_domain.remove',
  input: zEmailSenderDomainRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [tableWrite(emailManifest.tables, 'ludy_email', 'sender_domain', ['domain']), tableWrite(emailManifest.tables, 'ludy_email', 'dkim_key', ['key_id'])],
  handler: async (ctx, input): Promise<{ removed: true }> => {
    const row = await ctx.trx.selectFrom('ludy_email.sender_domain').select(['domain', 'status']).where('org_id', '=', ctx.orgId).where('id', '=', input.id).forUpdate().executeTakeFirst();
    if (!row) throw notFound();
    await ctx.trx.deleteFrom('ludy_email.sender_domain').where('org_id', '=', ctx.orgId).where('id', '=', input.id).execute();
    ctx.audit({ domain: row.domain, status: row.status });
    return { removed: true };
  },
});

export const emailSenderDomainRecordCheck = defineCommand({
  name: 'email.sender_domain.record_check',
  input: zEmailSenderDomainRecordCheck,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'sender_domain', [
      'status', 'is_default', 'txt_ok', 'spf_ok', 'spf_checked_include', 'dkim_ok', 'dmarc_present', 'dmarc_policy', 'check_error', 'held_elsewhere', 'verified_at', 'failing_since', 'unavailable_since', 'checked_at', 'next_check_at', 'updated_at',
    ]),
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'notification', [
      'org_id', 'id', 'user_id', 'kind', 'dedupe_key', 'event_id', 'subject_type', 'subject_id', 'detail', 'created_at',
    ]),
  ],
  handler: async (ctx, input): Promise<{ status: SenderDomainStatus }> => {
    const row = await ctx.trx
      .selectFrom('ludy_email.sender_domain')
      .select(['domain', 'status', 'is_default', 'txt_ok', 'spf_ok', 'spf_checked_include', 'dkim_ok', 'dmarc_present', 'dmarc_policy', 'verified_at', 'failing_since', 'unavailable_since'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw notFound();
    const previous = row.status as SenderDomainStatus;
    if (input.spfCheckedInclude !== undefined) {
      const currentByo = await activeProviderAccountOf(ctx);
      const currentInclude = effectiveSpfInclude(currentByo?.provider ?? null);
      if (spfCheckedIncludeToken(input.spfCheckedInclude) !== spfCheckedIncludeToken(currentInclude)) {
        // In-flight DNS check evaluated an outdated SPF include (provider switched, connected, or disconnected
        // while the check was running): do not apply its stale status or extend next_check_at; reschedule now.
        await ctx.trx
          .updateTable('ludy_email.sender_domain')
          .set({ next_check_at: ctx.now, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', input.id)
          .execute();
        ctx.audit({
          domain: row.domain,
          previous,
          status: previous,
          staleSpfInclude: true,
        });
        return { status: previous };
      }
    }
    const recordedSpfInclude =
      input.spfCheckedInclude !== undefined ? spfCheckedIncludeToken(input.spfCheckedInclude) : null;
    const evaluation: DomainEvaluation = {
      txtOk: input.txtOk,
      spfOk: input.spfOk,
      dkimOk: input.dkimOk,
      dmarcPresent: input.dmarcPresent,
      ...(input.dmarcPolicy !== undefined ? { dmarcPolicy: input.dmarcPolicy } : {}),
      unavailable: input.unavailable,
      ...(input.txtChecked !== undefined ? { txtChecked: input.txtChecked } : {}),
      ...(input.spfChecked !== undefined ? { spfChecked: input.spfChecked } : {}),
      ...(input.dkimChecked !== undefined ? { dkimChecked: input.dkimChecked } : {}),
      ...(input.dmarcChecked !== undefined ? { dmarcChecked: input.dmarcChecked } : {}),
    };
    const held = !evaluation.unavailable && (await sql<{ held: boolean }>`SELECT ludy_email.domain_held_elsewhere(${row.domain}) AS held`.execute(ctx.trx)).rows[0]?.held === true;
    const step = nextStatus(previous, evaluation, held, {
      nowMs: ctx.now.getTime(),
      unavailableSinceMs: row.unavailable_since ? row.unavailable_since.getTime() : null,
      failingSinceMs: row.failing_since ? row.failing_since.getTime() : null,
    });
    const next = new Date(ctx.now.getTime() + step.nextCheckSeconds * 1000);
    const stoppedMarketing = previous !== 'failing' && step.status === 'failing';
    const releasedHold = previous === 'failing' && step.status === 'pending';
    const nextIsDefault = step.status === 'verified' ? row.is_default : false;
    const resolvedDmarcPolicy: EmailDmarcPolicy | null =
      input.dmarcPolicy !== undefined ? input.dmarcPolicy : (input.dmarcPresent ? (row.dmarc_policy ?? 'none') : null);
    if (evaluation.unavailable) {
      // The resolver did not answer a deciding lookup: keep last flags for unanswered records (bounded by DNS_UNAVAILABLE_LIMIT_SECONDS),
      // while recording any records that did answer (such as confirmed DMARC removal during an unrelated TXT timeout).
      await ctx.trx
        .updateTable('ludy_email.sender_domain')
        .set({
          status: step.status,
          is_default: nextIsDefault,
          txt_ok: input.txtChecked === true ? evaluation.txtOk : row.txt_ok,
          spf_ok: input.spfChecked === true ? evaluation.spfOk : row.spf_ok,
          spf_checked_include: input.spfChecked === true ? recordedSpfInclude : row.spf_checked_include,
          dkim_ok: input.dkimChecked === true ? evaluation.dkimOk : row.dkim_ok,
          dmarc_present: input.dmarcChecked === true ? evaluation.dmarcPresent : row.dmarc_present,
          dmarc_policy: input.dmarcChecked === true ? resolvedDmarcPolicy : row.dmarc_policy,
          check_error: 'dns_unavailable',
          held_elsewhere: false,
          verified_at: step.status === 'pending' ? null : row.verified_at,
          failing_since: step.status === 'failing' ? (row.failing_since ?? ctx.now) : null,
          unavailable_since: releasedHold ? null : (row.unavailable_since ?? ctx.now),
          checked_at: ctx.now,
          next_check_at: next,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.id)
        .execute();
      if (stoppedMarketing) {
        await notifyDomainFailing(ctx, { id: input.id, domain: row.domain, reason: 'dns_unavailable' });
      }
      ctx.audit({
        domain: row.domain,
        previous,
        status: step.status,
        unavailable: true,
        ...(stoppedMarketing ? { stoppedMarketing: true } : {}),
        ...(releasedHold ? { releasedHold: true } : {}),
      });
      return { status: step.status };
    }
    await ctx.trx
      .updateTable('ludy_email.sender_domain')
      .set({
        status: step.status,
        is_default: nextIsDefault,
        txt_ok: input.txtChecked === false ? null : evaluation.txtOk,
        spf_ok: input.spfChecked === false ? null : evaluation.spfOk,
        // Non-unavailable branch (unavailable branch above preserves row.spf_checked_include): store the
        // attempted include even when spfChecked === false so 24h/1h backoff is preserved; undefined only
        // occurs from pre-migration workers during rolling deploys and intentionally writes NULL for reclaim.
        spf_checked_include: recordedSpfInclude,
        dkim_ok: input.dkimChecked === false ? null : evaluation.dkimOk,
        dmarc_present: input.dmarcChecked === false ? null : evaluation.dmarcPresent,
        dmarc_policy: input.dmarcChecked === false ? null : resolvedDmarcPolicy,
        check_error: null,
        held_elsewhere: step.heldElsewhere,
        verified_at: step.status === 'pending' ? null : step.status === 'verified' && previous !== 'verified' ? ctx.now : row.verified_at,
        failing_since: step.status === 'failing' ? (row.failing_since ?? ctx.now) : null,
        unavailable_since: null,
        checked_at: ctx.now,
        next_check_at: next,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .execute();
    if (stoppedMarketing) {
      await notifyDomainFailing(ctx, {
        id: input.id,
        domain: row.domain,
        reason: step.heldElsewhere ? 'held_elsewhere' : 'dns_mismatch',
      });
    }
    // The audit row is the alert's record: a verified domain that turned failing stops marketing from it.
    ctx.audit({
      domain: row.domain,
      previous,
      status: step.status,
      heldElsewhere: step.heldElsewhere,
      ...(stoppedMarketing ? { stoppedMarketing: true } : {}),
      ...(releasedHold ? { releasedHold: true } : {}),
    });
    return { status: step.status };
  },
});

function isHumanUser<T extends Pick<QueryContext, 'actor' | 'agent' | 'memberVy'>>(
  ctx: T,
): ctx is T & { actor: { type: 'user'; userId: string } } {
  return ctx.actor.type === 'user' && !ctx.actor.mcp && !ctx.actor.extension && !ctx.agent && !ctx.memberVy;
}

export const emailSenderDomainSetDefault = defineCommand({
  name: 'email.sender_domain.set_default',
  input: zEmailSenderDomainRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [tableWrite(emailManifest.tables, 'ludy_email', 'sender_domain', ['is_default', 'updated_at'])],
  handler: async (ctx, input): Promise<EmailSenderDomain> => {
    if (!isHumanUser(ctx)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên đang đăng nhập mới đặt tên miền gửi mặc định được');
    }
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_email.sender_domain:${ctx.orgId}`}, 0))`.execute(ctx.trx);
    const row = (await ctx.trx
      .selectFrom('ludy_email.sender_domain')
      .select(COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst()) as Row | undefined;
    if (!row) throw notFound();
    if (row.status !== 'verified') {
      throw new DomainError('SENDER_DOMAIN_NOT_VERIFIED', 422, 'Chỉ tên miền đã xác minh mới có thể đặt làm mặc định');
    }
    if (row.is_default) {
      const byoProvider = await orgByoProviderOf(ctx);
      ctx.audit({ domain: row.domain, alreadyDefault: true });
      return senderDomainView(row, effectiveSpfInclude(byoProvider), byoProvider !== null);
    }
    await ctx.trx
      .updateTable('ludy_email.sender_domain')
      .set({ is_default: false, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('is_default', '=', true)
      .where('id', '!=', input.id)
      .execute();
    const updated = (await ctx.trx
      .updateTable('ludy_email.sender_domain')
      .set({ is_default: true, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .returning(COLUMNS)
      .executeTakeFirstOrThrow()) as Row;
    const byoProvider = await orgByoProviderOf(ctx);
    ctx.audit({ domain: updated.domain });
    return senderDomainView(updated, effectiveSpfInclude(byoProvider), byoProvider !== null);
  },
});

export const emailApiGuardEvaluate = defineCommand({
  name: 'email.api_guard.evaluate',
  input: zEmailApiGuardEvaluateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'marketing_setting', [
      'api_guard_paused_at',
      'api_guard_pause_reason',
      'api_guard_complaint_rate',
      'api_guard_bounce_rate',
      'updated_at',
    ]),
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'notification', [
      'org_id',
      'id',
      'user_id',
      'kind',
      'dedupe_key',
      'event_id',
      'subject_type',
      'subject_id',
      'detail',
      'created_at',
    ]),
  ],
  handler: async (ctx, input): Promise<EmailApiGuardEvaluateResult> => {
    const msg = await ctx.trx
      .selectFrom('ludy_kernel.mail_message')
      .select(['id', 'source'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.messageId)
      .executeTakeFirst();
    if (!msg || msg.source !== 'email.api_v1') {
      return { evaluated: false, paused: false, newlyPaused: false, reason: null };
    }

    const setting = await ctx.trx
      .selectFrom('ludy_email.marketing_setting')
      .select(['api_guard_paused_at', 'api_guard_pause_reason', 'api_guard_resumed_at'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    if (setting?.api_guard_paused_at) {
      return {
        evaluated: true,
        paused: true,
        newlyPaused: false,
        reason: (setting.api_guard_pause_reason ?? null) as EmailGuardPauseReason | null,
      };
    }

    const sevenDaysAgo = new Date(ctx.now.getTime() - EMAIL_API_GUARD_WINDOW_DAYS * 86_400_000);
    const resumedAt = setting?.api_guard_resumed_at ?? null;
    const windowStart = resumedAt && resumedAt.getTime() > sevenDaysAgo.getTime() ? resumedAt : sevenDaysAgo;

    const { rows: evRows } = await sql<{ complaints: string; hard_bounces: string }>`
      SELECT
        pg_catalog.count(DISTINCT CASE WHEN e.kind = 'complaint' THEN e.message_id END)::text AS complaints,
        pg_catalog.count(DISTINCT CASE WHEN e.kind = 'bounce_hard' THEN e.message_id END)::text AS hard_bounces
        FROM ludy_kernel.mail_event e
        JOIN ludy_kernel.mail_message m ON m.org_id = e.org_id AND m.id = e.message_id
       WHERE e.org_id = ${ctx.orgId}::uuid
         AND m.source = 'email.api_v1'
         AND COALESCE(m.sent_at, m.created_at) >= ${windowStart}
         AND e.occurred_at >= ${windowStart}
         AND e.kind IN ('complaint', 'bounce_hard')`.execute(ctx.trx);

    const complained = Number(evRows[0]?.complaints ?? '0');
    const hardBounced = Number(evRows[0]?.hard_bounces ?? '0');
    if (complained === 0 && hardBounced === 0) {
      return { evaluated: true, paused: false, newlyPaused: false, reason: null };
    }

    const { rows: sentRows } = await sql<{ sent_cnt: string }>`
      SELECT pg_catalog.count(*)::text AS sent_cnt
        FROM ludy_kernel.mail_message m
       WHERE m.org_id = ${ctx.orgId}::uuid
         AND m.source = 'email.api_v1'
         AND m.status IN ('sent', 'delivered', 'bounced', 'complained')
         AND COALESCE(m.sent_at, m.created_at) >= ${windowStart}`.execute(ctx.trx);

    const sent = Number(sentRows[0]?.sent_cnt ?? '0');
    const evaluation = evaluateApiGuardRates({ sent, hardBounced, complained });
    if (!evaluation.breached || !evaluation.pauseReason) {
      return { evaluated: true, paused: false, newlyPaused: false, reason: null };
    }

    // Re-check under row lock so a concurrent pause or human resume cannot race with this breach decision.
    const lockedSetting = await ctx.trx
      .selectFrom('ludy_email.marketing_setting')
      .select(['api_guard_paused_at', 'api_guard_pause_reason', 'api_guard_resumed_at'])
      .where('org_id', '=', ctx.orgId)
      .forUpdate()
      .executeTakeFirst();
    if (lockedSetting?.api_guard_paused_at) {
      return {
        evaluated: true,
        paused: true,
        newlyPaused: false,
        reason: (lockedSetting.api_guard_pause_reason ?? null) as EmailGuardPauseReason | null,
      };
    }
    if ((lockedSetting?.api_guard_resumed_at?.getTime() ?? null) !== (resumedAt?.getTime() ?? null)) {
      return { evaluated: true, paused: false, newlyPaused: false, reason: null };
    }
    if (!lockedSetting) {
      const orgLocale = await readOrgEmailLocale(ctx);
      await ctx.trx
        .insertInto('ludy_email.marketing_setting')
        .values({
          org_id: ctx.orgId,
          qc_label_enabled: defaultQcLabelForPack(orgLocale.localizationPack),
        })
        .onConflict((oc) => oc.column('org_id').doNothing())
        .execute();
    }

    const complaintRateFixed = Math.min(1, Math.max(0, Number(evaluation.complaintRate.toFixed(5))));
    const bounceRateFixed = Math.min(1, Math.max(0, Number(evaluation.hardBounceRate.toFixed(5))));
    const { rows: pauseRows } = await sql<{ paused: boolean }>`
      SELECT ludy_email.api_guard_pause(
        ${ctx.now.toISOString()}::timestamptz,
        ${evaluation.pauseReason},
        ${String(complaintRateFixed)}::numeric,
        ${String(bounceRateFixed)}::numeric
      ) AS paused`.execute(ctx.trx);
    const newlyPaused = pauseRows[0]?.paused === true;

    if (newlyPaused) {
      const users = await ownersAndAdmins(ctx);
      if (users.length > 0) {
        const hourBucket = ctx.now.toISOString().slice(0, 13);
        await notifyMembers(ctx, {
          kind: 'email.api_guard_paused',
          users,
          key: `email_api_guard_paused:${ctx.orgId}:${hourBucket}`,
          required: true,
          detail: {
            reason: evaluation.pauseReason,
            complaintRate: String(complaintRateFixed),
            hardBounceRate: String(bounceRateFixed),
            sent: String(sent),
          },
        });
      }
      ctx.audit({
        event: 'api_guard_paused',
        pauseReason: evaluation.pauseReason,
        complaintRate: complaintRateFixed,
        hardBounceRate: bounceRateFixed,
        sent,
        triggerKind: input.kind,
      });
    }

    return { evaluated: true, paused: true, newlyPaused, reason: evaluation.pauseReason };
  },
});

export const emailApiGuardResume = defineCommand({
  name: 'email.api_guard.resume',
  input: zEmailApiGuardResumeInput,
  risk: 'R2',
  sideEffect: 'external',
  access: MANAGERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'marketing_setting', [
      'api_guard_paused_at',
      'api_guard_pause_reason',
      'api_guard_resumed_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx): Promise<EmailApiGuardResumeResult> => {
    if (!isHumanUser(ctx)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên đang đăng nhập mới mở lại gửi API được');
    }
    const existing = await ctx.trx
      .selectFrom('ludy_email.marketing_setting')
      .select(['api_guard_paused_at'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    if (!existing?.api_guard_paused_at) {
      throw new DomainError('API_GUARD_NOT_PAUSED', 409, 'Luồng gửi API hiện không bị tạm dừng bởi cơ chế bảo vệ');
    }
    const { rows } = await sql<{ resumed: boolean }>`
      SELECT ludy_email.api_guard_resume(${ctx.now.toISOString()}::timestamptz) AS resumed`.execute(ctx.trx);
    if (rows[0]?.resumed !== true) {
      throw new DomainError('API_GUARD_NOT_PAUSED', 409, 'Luồng gửi API hiện không bị tạm dừng bởi cơ chế bảo vệ');
    }
    const resumedAt = ctx.now.toISOString();
    ctx.audit({ event: 'api_guard_resumed', resumedAt });
    return { resumed: true, resumedAt };
  },
});

export const EMAIL_MARKETING_GUARD_SOURCES = [
  'email.campaign',
  'email.welcome',
  'email.sequence',
  'email.journey',
  'email.campaign_test_external',
] as const;

const MARKETING_GUARD_SOURCES_PARAM = [...EMAIL_MARKETING_GUARD_SOURCES];

export const emailDeliverabilityHealth = defineQuery({
  name: 'email.deliverability.health',
  input: z.strictObject({}),
  access: MANAGERS,
  handler: async (ctx): Promise<EmailDeliverabilityHealth> => {
    const now = new Date();
    const sevenDaysAgo = new Date(now.getTime() - EMAIL_API_GUARD_WINDOW_DAYS * 86_400_000);
    const setting = await ctx.trx
      .selectFrom('ludy_email.marketing_setting')
      .select([
        'warmup_daily_cap',
        'max_daily_cap',
        'monthly_send_cap',
        'api_daily_send_cap',
        'guard_paused_at',
        'guard_pause_reason',
        'guard_resumed_at',
        'api_guard_paused_at',
        'api_guard_pause_reason',
        'api_guard_resumed_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();

    const mktResumedAt = setting?.guard_resumed_at ?? null;
    const mktWindowStart = mktResumedAt && mktResumedAt.getTime() > sevenDaysAgo.getTime() ? mktResumedAt : sevenDaysAgo;
    const apiResumedAt = setting?.api_guard_resumed_at ?? null;
    const apiWindowStart = apiResumedAt && apiResumedAt.getTime() > sevenDaysAgo.getTime() ? apiResumedAt : sevenDaysAgo;

    const { rows: mktSentRows } = await sql<{ sent_cnt: string }>`
      SELECT pg_catalog.count(*)::text AS sent_cnt
        FROM ludy_kernel.mail_message m
       WHERE m.org_id = ${ctx.orgId}::uuid
         AND m.stream = 'marketing'
         AND m.source = ANY(${MARKETING_GUARD_SOURCES_PARAM}::text[])
         AND m.status IN ('sent', 'delivered', 'bounced', 'complained')
         AND COALESCE(m.sent_at, m.created_at) >= ${mktWindowStart}`.execute(ctx.trx);

    const { rows: mktEvRows } = await sql<{
      delivered: string;
      hard_bounces: string;
      soft_bounces: string;
      complaints: string;
    }>`
      SELECT
        pg_catalog.count(DISTINCT CASE WHEN e.kind = 'delivered' THEN e.message_id END)::text AS delivered,
        pg_catalog.count(DISTINCT CASE WHEN e.kind = 'bounce_hard' THEN e.message_id END)::text AS hard_bounces,
        pg_catalog.count(DISTINCT CASE WHEN e.kind = 'bounce_soft' THEN e.message_id END)::text AS soft_bounces,
        pg_catalog.count(DISTINCT CASE WHEN e.kind = 'complaint' THEN e.message_id END)::text AS complaints
        FROM ludy_kernel.mail_event e
        JOIN ludy_kernel.mail_message m ON m.org_id = e.org_id AND m.id = e.message_id
       WHERE e.org_id = ${ctx.orgId}::uuid
         AND m.stream = 'marketing'
         AND m.source = ANY(${MARKETING_GUARD_SOURCES_PARAM}::text[])
         AND COALESCE(m.sent_at, m.created_at) >= ${mktWindowStart}
         AND e.occurred_at >= ${mktWindowStart}
         AND e.kind IN ('delivered', 'bounce_hard', 'bounce_soft', 'complaint')`.execute(ctx.trx);

    const { rows: apiSentRows } = await sql<{ sent_cnt: string }>`
      SELECT pg_catalog.count(*)::text AS sent_cnt
        FROM ludy_kernel.mail_message m
       WHERE m.org_id = ${ctx.orgId}::uuid
         AND m.source = 'email.api_v1'
         AND m.status IN ('sent', 'delivered', 'bounced', 'complained')
         AND COALESCE(m.sent_at, m.created_at) >= ${apiWindowStart}`.execute(ctx.trx);

    const { rows: apiEvRows } = await sql<{
      delivered: string;
      hard_bounces: string;
      soft_bounces: string;
      complaints: string;
    }>`
      SELECT
        pg_catalog.count(DISTINCT CASE WHEN e.kind = 'delivered' THEN e.message_id END)::text AS delivered,
        pg_catalog.count(DISTINCT CASE WHEN e.kind = 'bounce_hard' THEN e.message_id END)::text AS hard_bounces,
        pg_catalog.count(DISTINCT CASE WHEN e.kind = 'bounce_soft' THEN e.message_id END)::text AS soft_bounces,
        pg_catalog.count(DISTINCT CASE WHEN e.kind = 'complaint' THEN e.message_id END)::text AS complaints
        FROM ludy_kernel.mail_event e
        JOIN ludy_kernel.mail_message m ON m.org_id = e.org_id AND m.id = e.message_id
       WHERE e.org_id = ${ctx.orgId}::uuid
         AND m.source = 'email.api_v1'
         AND COALESCE(m.sent_at, m.created_at) >= ${apiWindowStart}
         AND e.occurred_at >= ${apiWindowStart}
         AND e.kind IN ('delivered', 'bounce_hard', 'bounce_soft', 'complaint')`.execute(ctx.trx);

    const { start: todayStart, end: todayEnd } = vietnamDayBounds(vietnamToday(now));
    const { rows: mktTodayRows } = await sql<{ today_cnt: string }>`
      SELECT pg_catalog.count(*)::text AS today_cnt
        FROM ludy_kernel.mail_message m
       WHERE m.org_id = ${ctx.orgId}::uuid
         AND m.stream = 'marketing'
         AND m.source = ANY(${MARKETING_GUARD_SOURCES_PARAM}::text[])
         AND m.status IN ('queued', 'sending', 'sent', 'delivered', 'bounced', 'complained', 'ambiguous')
         AND m.created_at >= ${todayStart}
         AND m.created_at < ${todayEnd}`.execute(ctx.trx);

    const monthStart = vietnamDayBounds(`${vietnamMonth(now)}-01`).start;
    const nextMonthStart = vietnamDayBounds(`${vietnamMonth(new Date(monthStart.getTime() + 32 * 86_400_000))}-01`).start;
    const { rows: mktMonthRows } = await sql<{ month_cnt: string }>`
      SELECT pg_catalog.count(*)::text AS month_cnt
        FROM ludy_kernel.mail_message m
       WHERE m.org_id = ${ctx.orgId}::uuid
         AND m.stream = 'marketing'
         AND m.source = ANY(${MARKETING_GUARD_SOURCES_PARAM}::text[])
         AND m.status IN ('queued', 'sending', 'sent', 'delivered', 'bounced', 'complained', 'ambiguous')
         AND m.created_at >= ${monthStart}
         AND m.created_at < ${nextMonthStart}`.execute(ctx.trx);

    const { rows: apiTodayRows } = await sql<{ cnt: number }>`
      SELECT ludy_email.api_daily_usage_today() AS cnt`.execute(ctx.trx);

    const domainRows = await domainsOf(ctx);
    const defaultId = effectiveDefaultDomainId(
      domainRows.map((d) => ({
        id: d.id,
        domain: d.domain,
        status: d.status,
        isDefault: d.is_default,
        verifiedAt: d.verified_at,
        createdAt: d.created_at,
      })),
    );

    const mktSent = Number(mktSentRows[0]?.sent_cnt ?? '0');
    const mktDelivered = Number(mktEvRows[0]?.delivered ?? '0');
    const mktHardBounced = Number(mktEvRows[0]?.hard_bounces ?? '0');
    const mktSoftBounced = Number(mktEvRows[0]?.soft_bounces ?? '0');
    const mktComplained = Number(mktEvRows[0]?.complaints ?? '0');
    const mktRates = evaluateApiGuardRates({ sent: mktSent, hardBounced: mktHardBounced, complained: mktComplained });
    const mktPausedAt = iso(setting?.guard_paused_at ?? null);

    const apiSent = Number(apiSentRows[0]?.sent_cnt ?? '0');
    const apiDelivered = Number(apiEvRows[0]?.delivered ?? '0');
    const apiHardBounced = Number(apiEvRows[0]?.hard_bounces ?? '0');
    const apiSoftBounced = Number(apiEvRows[0]?.soft_bounces ?? '0');
    const apiComplained = Number(apiEvRows[0]?.complaints ?? '0');
    const apiRates = evaluateApiGuardRates({ sent: apiSent, hardBounced: apiHardBounced, complained: apiComplained });
    const apiPausedAt = iso(setting?.api_guard_paused_at ?? null);

    const activeByo = await activeProviderAccountOf(ctx);
    const byoSummary = providerAccountByoSummary(activeByo);
    const effectiveInclude = effectiveSpfInclude(activeByo?.provider ?? null);

    return {
      marketing: {
        status: computeStreamDeliverabilityStatus({
          pausedAt: mktPausedAt,
          complaintRate: mktRates.complaintRate,
          hardBounceRate: mktRates.hardBounceRate,
        }),
        windowStart: mktWindowStart.toISOString(),
        sent: mktSent,
        delivered: mktDelivered,
        hardBounced: mktHardBounced,
        softBounced: mktSoftBounced,
        complained: mktComplained,
        hardBounceRate: mktRates.hardBounceRate,
        complaintRate: mktRates.complaintRate,
        pausedAt: mktPausedAt,
        pauseReason: (setting?.guard_pause_reason ?? null) as EmailGuardPauseReason | null,
        resumedAt: iso(mktResumedAt),
      },
      apiV1: {
        status: computeStreamDeliverabilityStatus({
          pausedAt: apiPausedAt,
          complaintRate: apiRates.complaintRate,
          hardBounceRate: apiRates.hardBounceRate,
        }),
        windowStart: apiWindowStart.toISOString(),
        sent: apiSent,
        delivered: apiDelivered,
        hardBounced: apiHardBounced,
        softBounced: apiSoftBounced,
        complained: apiComplained,
        hardBounceRate: apiRates.hardBounceRate,
        complaintRate: apiRates.complaintRate,
        pausedAt: apiPausedAt,
        pauseReason: (setting?.api_guard_pause_reason ?? null) as EmailGuardPauseReason | null,
        resumedAt: iso(apiResumedAt),
      },
      quotas: {
        warmupDailyCap: setting?.warmup_daily_cap ?? 50,
        maxDailyCap: setting?.max_daily_cap ?? 1000,
        marketingSentToday: Number(mktTodayRows[0]?.today_cnt ?? '0'),
        marketingSentMonth: Number(mktMonthRows[0]?.month_cnt ?? '0'),
        monthlySendCap: setting?.monthly_send_cap ?? defaultMonthlySendCap(),
        apiDailyCap: setting?.api_daily_send_cap ?? 1000,
        apiSentToday: Number(apiTodayRows[0]?.cnt ?? 0),
      },
      provider: {
        mailProvider: activeByo ? activeByo.provider : configuredMailProvider(),
        complaintsSupported: activeByo ? activeByo.webhook_configured : complaintsSupported(),
        requireVerifiedDomain: apiRequiresVerifiedDomain(),
        spfInclude: effectiveInclude,
        byoProvider: byoSummary,
      },
      domains: domainRows.map((d) => ({
        id: d.id,
        domain: d.domain,
        status: d.status,
        isDefault: d.is_default,
        effectiveDefault: defaultId !== null && d.id === defaultId,
        spfOk: effectiveSpfOk({
          checkedAt: d.checked_at,
          spfOk: d.spf_ok,
          spfCheckedInclude: d.spf_checked_include,
          effectiveInclude,
          hasByoProvider: activeByo !== null,
        }),
        dkimOk: d.dkim_ok,
        dmarcPresent: d.dmarc_present,
        dmarcPolicy: effectiveDmarcPolicy(d.dmarc_present, d.dmarc_policy),
      })),
    };
  },
});

export const emailSenderDomainList = defineQuery({
  name: 'email.sender_domain.list',
  input: z.strictObject({}),
  access: MANAGERS,
  handler: async (ctx): Promise<EmailSenderDomainList> => {
    const rows = await domainsOf(ctx);
    const byoProvider = await orgByoProviderOf(ctx);
    const spfInclude = effectiveSpfInclude(byoProvider);
    return { domains: rows.map((row) => senderDomainView(row, spfInclude, byoProvider !== null)) };
  },
});

const addressOf = (sender: string): string => /<([^<>@\s]+@[^<>\s]+)>\s*$/.exec(sender)?.[1] ?? sender.trim();

// The From a mail may carry, for the modules that send (Finance's invoices, the campaigns of a later step). Marketing without a verified, aligned
// domain with DMARC is answered `ok: false`: the sender of a campaign shows the org why.
export const emailSenderFrom = defineQuery({
  name: 'email.sender.from',
  input: zEmailFromInput,
  access: MEMBERS,
  handler: async (ctx, input): Promise<EmailFrom> => {
    const tenant = await ctx.trx.selectFrom('ludy_kernel.tenant').select(['name']).where('org_id', '=', ctx.orgId).executeTakeFirst();
    const fallback = deploymentSender();
    const rows = await domainsOf(ctx);
    const byoProvider = input.stream === 'marketing' ? await orgByoProviderOf(ctx) : null;
    const spfInclude = effectiveSpfInclude(byoProvider);
    const domains: SenderDomainState[] = rows.map((r) => ({
      domain: r.domain,
      status: r.status,
      isDefault: r.is_default,
      spfOk:
        input.stream === 'marketing'
          ? effectiveSpfOk({
              checkedAt: r.checked_at,
              spfOk: r.spf_ok,
              spfCheckedInclude: r.spf_checked_include,
              effectiveInclude: spfInclude,
              hasByoProvider: byoProvider !== null,
            })
          : r.spf_ok,
      dkimOk: r.dkim_ok,
      dmarcPresent: r.dmarc_present,
    }));
    if (input.stream !== 'marketing' && !domains.some((d) => d.status === 'verified') && !fallback) {
      throw new DomainError('MAIL_NOT_CONFIGURED', 503, 'Máy chủ này chưa cấu hình địa chỉ gửi thư');
    }
    const decision = resolveFrom(
      {
        stream: input.stream,
        orgName: tenant?.name ?? '',
        orgReplyTo: input.replyTo ?? null,
        ...(input.localPart ? { localPart: input.localPart } : {}),
        deploymentFrom: fallback ? addressOf(fallback) : '',
        domains,
      },
      spfInclude,
    );
    return decision.ok
      ? { ok: true, address: decision.address, name: decision.name, replyTo: decision.replyTo, domain: decision.domain, code: null }
      : { ok: false, address: null, name: null, replyTo: null, domain: null, code: decision.code };
  },
});

// The names of the org's verified sender domains, a small read for the modules that ask whether an address is the org's own (the follow-up email's external flag, #12177). Names only: no status detail, no DNS record, no key. A domain
// that is not verified is not listed, so a name typed into the Email screen proves nothing until its check passes. Members read it like `email.sender.from`.
export const emailSenderVerifiedDomains = defineQuery({
  name: 'email.sender.verified_domains',
  input: z.strictObject({}),
  access: MEMBERS,
  handler: async (ctx): Promise<{ domains: string[] }> => {
    const rows = await ctx.trx
      .selectFrom('ludy_email.sender_domain')
      .select(['domain'])
      .where('org_id', '=', ctx.orgId)
      .where('status', '=', 'verified')
      .orderBy('domain')
      .limit(50)
      .execute();
    return { domains: rows.map((r) => r.domain) };
  },
});

// (#12170) The From of a transactional mail that another module's template builds in the mail worker (the meeting follow-up): the org's first verified domain
// (the default one first, as `resolveFrom` orders them) whose DKIM record was found, with its id and DKIM selector, so the worker signs it; null when the org
// has none, and the caller then leaves the From as it was, the deployment's own sender. The local part is always `no-reply`: the query takes no input. The worker
// reads it as the system, per mail, so a domain removed or failing after the mail was queued is not used.
export const emailSenderTransactionalFrom = defineQuery({
  name: 'email.sender.transactional_from',
  input: zEmailTransactionalFromInput,
  access: 'system',
  handler: async (ctx): Promise<EmailTransactionalFrom> => {
    const tenant = await ctx.trx.selectFrom('ludy_kernel.tenant').select(['name']).where('org_id', '=', ctx.orgId).executeTakeFirst();
    const rows = await domainsOf(ctx);
    // The worker signs this mail with the domain's DKIM key, so only a domain whose DKIM record was found qualifies (`email.sender.from`, shared with the campaigns,
    // also accepts an SPF-only domain; that rule stays as it is).
    const domains: SenderDomainState[] = rows
      .filter((r) => r.dkim_ok === true)
      .map((r) => ({
        domain: r.domain,
        status: r.status,
        isDefault: r.is_default,
        spfOk: r.spf_ok,
        dkimOk: r.dkim_ok,
        dmarcPresent: r.dmarc_present,
      }));
    const decision = resolveFrom({ stream: 'transactional', orgName: tenant?.name ?? '', orgReplyTo: null, deploymentFrom: '', domains });
    if (!decision.ok || !decision.domain) return { sender: null };
    const matched = rows.find((r) => r.domain === decision.domain);
    if (!matched) return { sender: null };
    return { sender: { address: decision.address, name: decision.name, domain: decision.domain, senderDomainId: matched.id, dkimSelector: matched.dkim_selector } };
  },
});

const zEmailMarketingSpfPendingInput = z.strictObject({ messageId: z.string().uuid() });

// System-only guard called by the mail worker before transitioning a queued marketing mail to `sending`.
// While a verified DMARC-ready domain's SPF result is temporarily pending recheck after connecting,
// switching, or disconnecting a BYO provider, leave queued marketing rows untouched in `queued` rather
// than burning them as terminal TEMPLATE_DATA failures (#12104).
export const emailSenderMarketingSpfPending = defineQuery({
  name: 'email.sender.marketing_spf_pending',
  input: zEmailMarketingSpfPendingInput,
  access: 'system',
  handler: async (ctx, input): Promise<{ pending: boolean }> => {
    const msg = await ctx.trx
      .selectFrom('ludy_kernel.mail_message')
      .select(['stream', 'template_key'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.messageId)
      .executeTakeFirst();
    if (!msg || msg.stream !== 'marketing' || !msg.template_key.startsWith('email.')) return { pending: false };
    const rows = await domainsOf(ctx);
    const activeByo = await activeProviderAccountOf(ctx);
    const byoProvider = activeByo?.provider ?? null;
    const spfInclude = effectiveSpfInclude(byoProvider);
    return {
      pending: hasPendingSpfRecheck(
        rows.map((r) => ({
          status: r.status,
          checkedAt: r.checked_at,
          spfOk: r.spf_ok,
          spfCheckedInclude: r.spf_checked_include,
          dkimOk: r.dkim_ok,
          dmarcPresent: r.dmarc_present,
        })),
        spfInclude,
        byoProvider !== null,
      ),
    };
  },
});

export const senderCommands = [
  emailSenderDomainAdd,
  emailSenderDomainCheck,
  emailSenderDomainRemove,
  emailSenderDomainSetDefault,
  emailSenderDomainRecordCheck,
  emailApiGuardEvaluate,
  emailApiGuardResume,
];
export const senderQueries = [emailSenderDomainList, emailSenderFrom, emailSenderVerifiedDomains, emailSenderTransactionalFrom, emailDeliverabilityHealth, emailSenderMarketingSpfPending];
