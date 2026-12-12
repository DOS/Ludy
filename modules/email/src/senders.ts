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
import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  zEmailFromInput,
  zEmailSenderDomainAdd,
  zEmailSenderDomainRecordCheck,
  zEmailSenderDomainRef,
  tableWrite,
  vietnamToday,
  type EmailFrom,
  type EmailSenderDomain,
  type EmailSenderDomainList,
} from '@ludy/kernel-contract';
import { kernelManifest, notifyMembers, ownersAndAdmins } from '@ludy/kernel';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  MAX_SENDER_DOMAINS_PER_ORG,
  RECHECK_MIN_SECONDS,
  expectedRecords,
  marketingEligible,
  nextStatus,
  normalizeDomain,
  resolveFrom,
  type DomainEvaluation,
  type SenderDomainState,
  type SenderDomainStatus,
} from './domain.ts';
import { emailManifest } from './manifest.ts';
import { deploymentSender } from './settings.ts';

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
  verify_token: string;
  dkim_selector: string;
  dkim_public_key: string;
  txt_ok: boolean | null;
  spf_ok: boolean | null;
  dkim_ok: boolean | null;
  dmarc_present: boolean | null;
  check_error: 'dns_unavailable' | null;
  held_elsewhere: boolean;
  verified_at: Date | null;
  failing_since: Date | null;
  checked_at: Date | null;
  created_at: Date;
}

const COLUMNS = [
  'id', 'domain', 'status', 'verify_token', 'dkim_selector', 'dkim_public_key', 'txt_ok', 'spf_ok', 'dkim_ok', 'dmarc_present', 'check_error',
  'held_elsewhere', 'verified_at', 'failing_since', 'checked_at', 'created_at',
] as const;

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

export function senderDomainView(row: Row): EmailSenderDomain {
  const found = { verify: row.txt_ok, spf: row.spf_ok, dkim: row.dkim_ok, dmarc: row.dmarc_present } as const;
  // A check that could not read leaves the flags as they were; they show as found or not found only when the last check read them.
  return {
    id: row.id,
    domain: row.domain,
    status: row.status,
    records: expectedRecords({ domain: row.domain, verifyToken: row.verify_token, dkimSelector: row.dkim_selector, dkimPublicKey: row.dkim_public_key }).map((r) => ({
      ...r,
      ok: row.checked_at === null ? null : found[r.purpose],
    })),
    checkError: row.check_error,
    heldElsewhere: row.held_elsewhere,
    marketingReady: marketingEligible({ status: row.status, spfOk: row.spf_ok, dkimOk: row.dkim_ok, dmarcPresent: row.dmarc_present }),
    verifiedAt: iso(row.verified_at),
    failingSince: iso(row.failing_since),
    checkedAt: iso(row.checked_at),
    createdAt: row.created_at.toISOString(),
  };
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
    ctx.audit({ domain });
    return senderDomainView(inserted as Row);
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
      'status', 'txt_ok', 'spf_ok', 'dkim_ok', 'dmarc_present', 'check_error', 'held_elsewhere', 'verified_at', 'failing_since', 'unavailable_since', 'checked_at', 'next_check_at', 'updated_at',
    ]),
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'notification', [
      'org_id', 'id', 'user_id', 'kind', 'dedupe_key', 'event_id', 'subject_type', 'subject_id', 'detail', 'created_at',
    ]),
  ],
  handler: async (ctx, input): Promise<{ status: SenderDomainStatus }> => {
    const row = await ctx.trx
      .selectFrom('ludy_email.sender_domain')
      .select(['domain', 'status', 'txt_ok', 'spf_ok', 'dkim_ok', 'dmarc_present', 'verified_at', 'failing_since', 'unavailable_since'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw notFound();
    const previous = row.status as SenderDomainStatus;
    const evaluation: DomainEvaluation = {
      txtOk: input.txtOk,
      spfOk: input.spfOk,
      dkimOk: input.dkimOk,
      dmarcPresent: input.dmarcPresent,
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
    if (evaluation.unavailable) {
      // The resolver did not answer a deciding lookup: keep last flags for unanswered records (bounded by DNS_UNAVAILABLE_LIMIT_SECONDS),
      // while recording any records that did answer (such as confirmed DMARC removal during an unrelated TXT timeout).
      await ctx.trx
        .updateTable('ludy_email.sender_domain')
        .set({
          status: step.status,
          txt_ok: input.txtChecked === true ? evaluation.txtOk : row.txt_ok,
          spf_ok: input.spfChecked === true ? evaluation.spfOk : row.spf_ok,
          dkim_ok: input.dkimChecked === true ? evaluation.dkimOk : row.dkim_ok,
          dmarc_present: input.dmarcChecked === true ? evaluation.dmarcPresent : row.dmarc_present,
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
        txt_ok: input.txtChecked === false ? null : evaluation.txtOk,
        spf_ok: input.spfChecked === false ? null : evaluation.spfOk,
        dkim_ok: input.dkimChecked === false ? null : evaluation.dkimOk,
        dmarc_present: input.dmarcChecked === false ? null : evaluation.dmarcPresent,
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

export const emailSenderDomainList = defineQuery({
  name: 'email.sender_domain.list',
  input: z.strictObject({}),
  access: MANAGERS,
  handler: async (ctx): Promise<EmailSenderDomainList> => ({ domains: (await domainsOf(ctx)).map(senderDomainView) }),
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
    const domains: SenderDomainState[] = rows.map((r) => ({ domain: r.domain, status: r.status, spfOk: r.spf_ok, dkimOk: r.dkim_ok, dmarcPresent: r.dmarc_present }));
    if (input.stream !== 'marketing' && !domains.some((d) => d.status === 'verified') && !fallback) {
      throw new DomainError('MAIL_NOT_CONFIGURED', 503, 'Máy chủ này chưa cấu hình địa chỉ gửi thư');
    }
    const decision = resolveFrom({
      stream: input.stream,
      orgName: tenant?.name ?? '',
      orgReplyTo: input.replyTo ?? null,
      ...(input.localPart ? { localPart: input.localPart } : {}),
      deploymentFrom: fallback ? addressOf(fallback) : '',
      domains,
    });
    return decision.ok
      ? { ok: true, address: decision.address, name: decision.name, replyTo: decision.replyTo, domain: decision.domain, code: null }
      : { ok: false, address: null, name: null, replyTo: null, domain: null, code: decision.code };
  },
});

export const senderCommands = [emailSenderDomainAdd, emailSenderDomainCheck, emailSenderDomainRemove, emailSenderDomainRecordCheck];
export const senderQueries = [emailSenderDomainList, emailSenderFrom];
