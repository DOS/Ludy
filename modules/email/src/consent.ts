// SPDX-License-Identifier: AGPL-3.0-only
// Email contacts, marketing topics, append-only consent ledger, hosted signup forms (/-/f/<form>),
// CSV import (with double opt-in or attested consent), and double opt-in confirmation mail helpers (#542, email plan 3.6 & 3.12).
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { ERASED_PARTY_NAME, batchCreateMailMessages, kernelManifest, mailAddressHash, mailAddressHashes } from '@ludy/kernel';
import {
  EMAIL_OPT_IN_TOKEN_TTL_DAYS,
  canLiftEmailSuppressionReason,
  isMailAddress,
  normalizeEmailEmbedOrigin,
  normalizeEmailSignupRedirectUrl,
  tableWrite,
  zEmailConsentHistoryQuery,
  zEmailContactCreateCall,
  zEmailContactInviteCall,
  zEmailContactListQuery,
  zEmailContactOptOutCall,
  zEmailImportCommitCall,
  zEmailImportPreviewCall,
  zEmailSignupConfirmMailPayload,
  zEmailSignupFormCreateCall,
  zEmailSignupFormUpdateCall,
  zEmailSubscriptionChangeCall,
  zEmailSuppressionAddCall,
  zEmailSuppressionListInput,
  zEmailSuppressionRemoveCall,
  zEmailTopicCreateCall,
  zEmailTopicUpdateCall,
  zId,
  type EmailConsentAction,
  type EmailConsentBasis,
  type EmailConsentEventView,
  type EmailContact,
  type EmailContactInviteResult,
  type EmailContactList,
  type EmailContactOptOutResult,
  type EmailImportCommitResult,
  type EmailImportPreviewResult,
  type EmailImportPreviewRow,
  type EmailSignupForm,
  type EmailSubscriptionStatus,
  type EmailSubscriptionSummary,
  type EmailSuppressionAddResult,
  type EmailSuppressionItem,
  type EmailSuppressionListResult,
  type EmailSuppressionReason,
  type EmailSuppressionRemoveResult,
  type EmailSuppressionScope,
  type EmailTopic,
  type EmailTopicList,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { maskApiRecipientEmail } from './api-usage.ts';
import { emailManifest } from './manifest.ts';
import { EMAIL_WEBHOOK_DELIVERY_ENQUEUE_WRITE, enqueueEmailWebhookEvent } from './webhooks.ts';

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const MEMBERS: readonly MemberRole[] = ['owner', 'admin', 'member'];

const WRAP_KEY_BYTES = 32;
const WRAP_ALPHABET = 'abcdefghijklmnop';
const SEALED_TOKEN_SHAPE = /^gcm1\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{22})$/;

export function normalizeContactEmail(raw: string): string | null {
  const norm = raw.trim().toLowerCase();
  if (!norm || !isMailAddress(norm)) return null;
  return norm;
}

function oneLine(raw: string, max: number): string {
  let out = '';
  for (const ch of raw) {
    const code = ch.charCodeAt(0);
    out += code < 32 || code === 127 ? ' ' : ch;
  }
  return out.replace(/\s+/g, ' ').trim().slice(0, max);
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function decodeWrapKey(wrapKey: string): Buffer {
  if (!/^[a-p]{64}$/.test(wrapKey)) {
    throw new DomainError('INVALID_WRAP_KEY', 400, 'Khóa mã hóa tạm thời không hợp lệ');
  }
  const out = Buffer.allocUnsafe(WRAP_KEY_BYTES);
  for (let i = 0; i < WRAP_KEY_BYTES; i += 1) {
    const hi = wrapKey.charCodeAt(i * 2) - 97;
    const lo = wrapKey.charCodeAt(i * 2 + 1) - 97;
    out[i] = (hi << 4) | lo;
  }
  return out;
}

/** Generates a 256-bit throwaway key encoded as [a-p]{64} so sealedInput stays clean in worker RAM. */
export function generateEphemeralOptInWrapKey(): string {
  const bytes = randomBytes(WRAP_KEY_BYTES);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!;
    out += WRAP_ALPHABET[b >> 4]! + WRAP_ALPHABET[b & 0x0f]!;
  }
  bytes.fill(0);
  return out;
}

export function sealEphemeralOptInToken(token: string, wrapKey: string, aad: string): string {
  const key = decodeWrapKey(wrapKey);
  try {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    const ct = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `gcm1.${iv.toString('base64url')}.${ct.toString('base64url')}.${tag.toString('base64url')}`;
  } finally {
    key.fill(0);
  }
}

export function openEphemeralOptInToken(sealed: string, wrapKey: string, aad: string): string {
  const match = SEALED_TOKEN_SHAPE.exec(sealed);
  if (!match) {
    throw new Error('Malformed ephemeral opt-in token envelope');
  }
  const key = decodeWrapKey(wrapKey);
  try {
    const iv = Buffer.from(match[1]!, 'base64url');
    const ct = Buffer.from(match[2]!, 'base64url');
    const tag = Buffer.from(match[3]!, 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } finally {
    key.fill(0);
  }
}

export function formatSignupConfirmMailBody(opts: {
  orgName: string;
  topicName: string;
  preferenceText: string;
  formTitle?: string | undefined;
  confirmUrl: string;
}): { subject: string; text: string; html: string } {
  const org = oneLine(opts.orgName, 200);
  const topic = oneLine(opts.topicName, 120);
  const pref = oneLine(opts.preferenceText, 500);
  const formLine = opts.formTitle ? oneLine(opts.formTitle, 120) : null;
  const safeUrl = opts.confirmUrl;
  const subject = `[${org}] Xác nhận đăng ký nhận email: ${topic}`;

  const text = [
    'Xin chào,',
    '',
    `Bạn đã yêu cầu nhận thông tin từ ${org} cho chủ đề "${topic}" (${pref}).`,
    ...(formLine ? [`Biểu mẫu: ${formLine}`] : []),
    '',
    'Vui lòng mở liên kết dưới đây để xác nhận đồng ý nhận email:',
    safeUrl,
    '',
    'Nếu bạn không thực hiện yêu cầu này, hãy bỏ qua thư này. Chúng tôi sẽ không gửi thư tiếp thị nếu bạn không xác nhận.',
  ].join('\n');

  const html = [
    '<div style="font-family:sans-serif;line-height:1.6;color:#111827">',
    '<p>Xin chào,</p>',
    `<p>Bạn đã yêu cầu nhận thông tin từ <strong>${escapeHtml(org)}</strong> cho chủ đề <strong>${escapeHtml(topic)}</strong> (${escapeHtml(pref)}).</p>`,
    ...(formLine ? [`<p>Biểu mẫu: ${escapeHtml(formLine)}</p>`] : []),
    '<p>Vui lòng nhấn nút dưới đây để xác nhận đồng ý nhận email:</p>',
    `<p><a href="${escapeHtml(safeUrl)}" style="display:inline-block;padding:10px 18px;background:#111827;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600">Xác nhận đăng ký</a></p>`,
    `<p style="font-size:13px;color:#4b5563">Hoặc sao chép liên kết: ${escapeHtml(safeUrl)}</p>`,
    '<p style="font-size:13px;color:#4b5563">Nếu bạn không thực hiện yêu cầu này, hãy bỏ qua thư này.</p>',
    '</div>',
  ].join('');

  return { subject, text, html };
}

export function renderSignupConfirmMail(
  raw: unknown,
  context: {
    confirmUrl: string;
  },
): { subject: string; text: string; html: string } {
  const mail = zEmailSignupConfirmMailPayload.parse(raw);
  return formatSignupConfirmMailBody({
    orgName: mail.orgName,
    topicName: mail.topicName,
    preferenceText: mail.preferenceText,
    formTitle: mail.formTitle,
    confirmUrl: context.confirmUrl,
  });
}

function derivedSubscriptionStatus(action: EmailConsentAction, basis: EmailConsentBasis): EmailSubscriptionStatus {
  if (action === 'opt_out') return 'unsubscribed';
  if (action === 'opt_in' && basis === 'double_opt_in') return 'pending';
  return 'subscribed';
}

// Strips control chars and neutralizes leading spreadsheet formula triggers (=, +, -, @) while capping length.
export function sanitizeContactText(raw: string | null | undefined, maxLen: number): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/\p{Cc}+/gu, ' ').trim();
  if (!cleaned) return null;
  if (/^[=+\-@]/.test(cleaned)) {
    return `'${cleaned.slice(0, Math.max(0, maxLen - 1))}`;
  }
  return cleaned.slice(0, maxLen);
}

export async function appendConsentAndSyncSubscription(
  ctx: CommandContext,
  params: {
    contactPointId: string;
    topicId: string;
    action: EmailConsentAction;
    basis: EmailConsentBasis;
    source: string;
    evidence: Record<string, unknown>;
    operatorNote?: string | null | undefined;
    occurredAt?: Date;
  },
): Promise<{ eventId: string; subscriptionId: string; status: EmailSubscriptionStatus; operatorNote: string | null }> {
  // Lock contact_point before inserting consent_event so concurrent writes or PDPL erasure serialize cleanly.
  const lockedCp = await ctx.trx
    .selectFrom('ludy_kernel.contact_point')
    .select(['id', 'erased_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', params.contactPointId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!lockedCp || lockedCp.erased_at !== null) {
    throw new DomainError('CONTACT_POINT_NOT_FOUND', 404, 'Không tìm thấy điểm liên hệ hoặc đã bị xóa theo PDPL');
  }

  const occurredAt = params.occurredAt ?? ctx.now;
  const status = derivedSubscriptionStatus(params.action, params.basis);
  const priorSub =
    params.action === 'opt_out'
      ? await ctx.trx
          .selectFrom('ludy_email.subscription')
          .select('status')
          .where('org_id', '=', ctx.orgId)
          .where('contact_point_id', '=', params.contactPointId)
          .where('topic_id', '=', params.topicId)
          .forUpdate()
          .executeTakeFirst()
      : undefined;
  const ev = await ctx.trx
    .insertInto('ludy_email.consent_event')
    .values({
      org_id: ctx.orgId,
      contact_point_id: params.contactPointId,
      topic_id: params.topicId,
      action: params.action,
      basis: params.basis,
      source: params.source,
      evidence: JSON.stringify(params.evidence),
      occurred_at: occurredAt,
    })
    .returning('id')
    .executeTakeFirstOrThrow();

  const sub = await ctx.trx
    .insertInto('ludy_email.subscription')
    .values({
      org_id: ctx.orgId,
      contact_point_id: params.contactPointId,
      topic_id: params.topicId,
      status,
      latest_event_id: ev.id,
      operator_note: params.operatorNote ?? null,
      created_at: ctx.now,
      updated_at: ctx.now,
    })
    .onConflict((oc) =>
      oc.columns(['org_id', 'contact_point_id', 'topic_id']).doUpdateSet({
        status,
        latest_event_id: ev.id,
        ...(params.operatorNote !== undefined ? { operator_note: params.operatorNote } : {}),
        updated_at: ctx.now,
      }),
    )
    .returning(['id', 'operator_note'])
    .executeTakeFirstOrThrow();

  if (
    params.action === 'opt_out' &&
    priorSub?.status !== 'unsubscribed' &&
    ((ctx.actor.type === 'user' && !ctx.actor.mcp) || ctx.actor.type === 'system')
  ) {
    await enqueueEmailWebhookEvent(ctx, {
      eventType: 'email.unsubscribed',
      occurredAt,
      contactPointId: params.contactPointId,
      topicId: params.topicId,
    });
  }
  return { eventId: ev.id, subscriptionId: sub.id, status, operatorNote: sub.operator_note };
}

async function liveSuppressionForHash(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  hash: string,
): Promise<{ scope: 'all' | 'marketing' | 'followup'; reason: string } | null> {
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.mail_suppression')
    .select(['scope', 'reason'])
    .where('org_id', '=', ctx.orgId)
    .where('to_hash', '=', hash)
    // A follow-up email stop (scope `followup`, #12178) is no bar to opting in to marketing.
    .where('scope', '<>', 'followup')
    .where('lifted_at', 'is', null)
    .execute();
  if (rows.length === 0) return null;
  const erasure = rows.find((r) => r.reason === 'erasure');
  if (erasure) return erasure;
  const all = rows.find((r) => r.scope === 'all');
  if (all) return all;
  return rows[0] ?? null;
}

function assertNotSuppressedForOptIn(sup: { scope: 'all' | 'marketing' | 'followup'; reason: string } | null): void {
  if (!sup) return;
  if (sup.reason === 'erasure') {
    throw new DomainError(
      'CONTACT_ERASED_SUPPRESSED',
      409,
      'Địa chỉ email này đã bị xóa theo yêu cầu bảo vệ dữ liệu cá nhân (PDPL) và không thể đăng ký nhận thư',
    );
  }
  if (sup.reason === 'complaint') {
    throw new DomainError(
      'MAIL_COMPLAINT_REQUIRES_DOI',
      409,
      'Người nhận đã báo thư là spam; chỉ chính họ xác nhận lại qua liên kết đăng ký hai bước mới nhận lại được thư',
    );
  }
  throw new DomainError('CONTACT_SUPPRESSED', 409, `Địa chỉ email này đang nằm trong danh sách chặn (${sup.reason})`);
}

async function resolveWelcomeTemplate(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  welcomeTemplateId: string | null | undefined,
): Promise<{ id: string; name: string } | null> {
  if (!welcomeTemplateId) return null;
  const tpl = await ctx.trx
    .selectFrom('ludy_email.template')
    .select(['id', 'name', 'kind', 'published_version', 'archived_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', welcomeTemplateId)
    .executeTakeFirst();
  if (!tpl || tpl.kind !== 'campaign' || tpl.archived_at !== null || tpl.published_version === null) {
    throw new DomainError(
      'WELCOME_TEMPLATE_INVALID',
      422,
      'Thư chào mừng phải là mẫu email chiến dịch đang hoạt động và đã xuất bản của tổ chức',
    );
  }
  return { id: tpl.id, name: tpl.name };
}

async function fetchTopicsWithCounts(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<EmailTopic[]> {
  const topics = await ctx.trx
    .selectFrom('ludy_email.topic as tp')
    .leftJoin('ludy_email.template as wt', (j) => j.onRef('wt.org_id', '=', 'tp.org_id').onRef('wt.id', '=', 'tp.welcome_template_id'))
    .select([
      'tp.id',
      'tp.name',
      'tp.preference_text',
      'tp.is_default',
      'tp.welcome_template_id',
      'wt.name as welcome_template_name',
      'tp.archived_at',
      'tp.created_at',
      'tp.updated_at',
    ])
    .where('tp.org_id', '=', ctx.orgId)
    .orderBy('tp.is_default', 'desc')
    .orderBy('tp.name', 'asc')
    .execute();
  const counts = await ctx.trx
    .selectFrom('ludy_email.subscription')
    .select([
      'topic_id',
      sql<number>`count(*) filter (where status = 'subscribed')::int`.as('subscribed_count'),
      sql<number>`count(*) filter (where status = 'pending')::int`.as('pending_count'),
    ])
    .where('org_id', '=', ctx.orgId)
    .groupBy('topic_id')
    .execute();
  const countMap = new Map(counts.map((c) => [c.topic_id, { subscribed: Number(c.subscribed_count), pending: Number(c.pending_count) }]));
  return topics.map((t) => {
    const c = countMap.get(t.id);
    return {
      id: t.id,
      name: t.name,
      preferenceText: t.preference_text,
      isDefault: t.is_default,
      welcomeTemplateId: t.welcome_template_id,
      welcomeTemplateName: t.welcome_template_name ?? null,
      archivedAt: t.archived_at ? t.archived_at.toISOString() : null,
      subscribedCount: c?.subscribed ?? 0,
      pendingCount: c?.pending ?? 0,
      createdAt: t.created_at.toISOString(),
      updatedAt: t.updated_at.toISOString(),
    };
  });
}

// ---------------------------------------------------------------------------
// 1. Topics
// ---------------------------------------------------------------------------
export const emailTopicList = defineQuery({
  name: 'email.topic.list',
  input: z.strictObject({}),
  access: MEMBERS,
  handler: async (ctx): Promise<EmailTopicList> => {
    return { topics: await fetchTopicsWithCounts(ctx) };
  },
});

export const emailTopicCreate = defineCommand({
  name: 'email.topic.create',
  input: zEmailTopicCreateCall.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [tableWrite(emailManifest.tables, 'ludy_email', 'topic', ['org_id', 'name', 'preference_text', 'is_default', 'welcome_template_id', 'created_by', 'updated_at'])],
  handler: async (ctx, input): Promise<EmailTopic> => {
    const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    const welcomeTemplate = await resolveWelcomeTemplate(ctx, input.welcomeTemplateId);
    if (input.isDefault) {
      await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_email.topic:${ctx.orgId}`}, 0))`.execute(ctx.trx);
      await ctx.trx
        .updateTable('ludy_email.topic')
        .set({ is_default: false, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('is_default', '=', true)
        .execute();
    }
    const created = await ctx.trx
      .insertInto('ludy_email.topic')
      .values({
        org_id: ctx.orgId,
        name: input.name.trim(),
        preference_text: input.preferenceText.trim(),
        is_default: input.isDefault ?? false,
        ...(welcomeTemplate ? { welcome_template_id: welcomeTemplate.id } : {}),
        created_by: actorUserId,
        updated_at: ctx.now,
      })
      .returning(['id', 'name', 'preference_text', 'is_default', 'archived_at', 'created_at', 'updated_at'])
      .executeTakeFirstOrThrow()
      .catch((error: unknown) => {
        if ((error as { code?: string }).code === '23505') {
          throw new DomainError('TOPIC_EXISTS', 409, 'Đã có chủ đề email cùng tên trong tổ chức');
        }
        throw error;
      });
    const welcomeTemplateId = welcomeTemplate?.id ?? null;
    ctx.audit({ topicId: created.id, isDefault: created.is_default, welcomeTemplateId });
    return {
      id: created.id,
      name: created.name,
      preferenceText: created.preference_text,
      isDefault: created.is_default,
      welcomeTemplateId,
      welcomeTemplateName: welcomeTemplate?.name ?? null,
      archivedAt: created.archived_at ? created.archived_at.toISOString() : null,
      subscribedCount: 0,
      pendingCount: 0,
      createdAt: created.created_at.toISOString(),
      updatedAt: created.updated_at.toISOString(),
    };
  },
});

export const emailTopicUpdate = defineCommand({
  name: 'email.topic.update',
  input: zEmailTopicUpdateCall.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [tableWrite(emailManifest.tables, 'ludy_email', 'topic', ['name', 'preference_text', 'is_default', 'welcome_template_id', 'archived_at', 'updated_at'])],
  handler: async (ctx, input): Promise<EmailTopic> => {
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_email.topic:${ctx.orgId}`}, 0))`.execute(ctx.trx);
    const before = await ctx.trx
      .selectFrom('ludy_email.topic')
      .select(['id', 'name', 'preference_text', 'is_default', 'welcome_template_id', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!before) throw new DomainError('TOPIC_NOT_FOUND', 404, 'Không tìm thấy chủ đề email');

    const welcomeTemplate = input.welcomeTemplateId !== undefined ? await resolveWelcomeTemplate(ctx, input.welcomeTemplateId) : undefined;

    if (input.isDefault === true && !before.is_default) {
      await ctx.trx
        .updateTable('ludy_email.topic')
        .set({ is_default: false, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('is_default', '=', true)
        .execute();
    }
    const patch: {
      name?: string;
      preference_text?: string;
      is_default?: boolean;
      welcome_template_id?: string | null;
      archived_at?: Date | null;
      updated_at: Date;
    } = { updated_at: ctx.now };
    if (input.name !== undefined) patch.name = input.name.trim();
    if (input.preferenceText !== undefined) patch.preference_text = input.preferenceText.trim();
    if (input.isDefault !== undefined) patch.is_default = input.isDefault;
    if (input.welcomeTemplateId !== undefined) patch.welcome_template_id = welcomeTemplate?.id ?? null;
    if (input.archived !== undefined) patch.archived_at = input.archived ? ctx.now : null;

    await ctx.trx
      .updateTable('ludy_email.topic')
      .set(patch)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', before.id)
      .execute()
      .catch((error: unknown) => {
        if ((error as { code?: string }).code === '23505') {
          throw new DomainError('TOPIC_EXISTS', 409, 'Đã có chủ đề email cùng tên trong tổ chức');
        }
        throw error;
      });
    ctx.audit({ topicId: before.id, ...(input.welcomeTemplateId !== undefined ? { welcomeTemplateId: patch.welcome_template_id ?? null } : {}) });
    const list = await fetchTopicsWithCounts(ctx);
    const updated = list.find((t) => t.id === before.id);
    if (!updated) throw new DomainError('TOPIC_NOT_FOUND', 404, 'Không tìm thấy chủ đề email');
    return updated;
  },
});

// ---------------------------------------------------------------------------
// 2. Contacts, subscriptions, and consent ledger
// ---------------------------------------------------------------------------
async function hydrateContacts(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  rows: Array<{
    id: string;
    party_id: string;
    party_name: string;
    kind: 'email' | 'phone';
    value_norm: string | null;
    source_trust: 'external' | 'user' | 'system';
    verified_at: Date | null;
    erased_at: Date | null;
    created_at: Date;
    updated_at: Date;
  }>,
  options: { includeOperatorNotes?: boolean } = { includeOperatorNotes: true },
): Promise<EmailContact[]> {
  if (rows.length === 0) return [];
  const includeOperatorNotes = options.includeOperatorNotes !== false;
  const cpIds = rows.map((r) => r.id);
  const subs = await ctx.trx
    .selectFrom('ludy_email.subscription as s')
    .innerJoin('ludy_email.topic as tp', (j) => j.onRef('tp.org_id', '=', 's.org_id').onRef('tp.id', '=', 's.topic_id'))
    .select(['s.id', 's.contact_point_id', 's.topic_id', 'tp.name as topic_name', 's.status', 's.latest_event_id', 's.operator_note', 's.updated_at'])
    .where('s.org_id', '=', ctx.orgId)
    .where('s.contact_point_id', 'in', cpIds)
    .orderBy('tp.name', 'asc')
    .execute();

  const subByCp = new Map<string, EmailSubscriptionSummary[]>();
  for (const s of subs) {
    const arr = subByCp.get(s.contact_point_id) ?? [];
    arr.push({
      id: s.id,
      topicId: s.topic_id,
      topicName: s.topic_name,
      status: s.status,
      latestEventId: s.latest_event_id,
      ...(includeOperatorNotes ? { operatorNote: s.operator_note } : {}),
      updatedAt: s.updated_at.toISOString(),
    });
    subByCp.set(s.contact_point_id, arr);
  }

  const uniqueEmails = [...new Set(rows.filter((r) => r.kind === 'email' && r.value_norm).map((r) => r.value_norm!))];
  const hashByEmail = await mailAddressHashes(ctx, uniqueEmails);
  const hashes = [...new Set(hashByEmail.values())];
  const supMap = new Map<string, { scope: 'all' | 'marketing' | 'followup'; reason: string }>();
  if (hashes.length > 0) {
    const sups = await ctx.trx
      .selectFrom('ludy_kernel.mail_suppression')
      .select(['to_hash', 'scope', 'reason'])
      .where('org_id', '=', ctx.orgId)
      .where('to_hash', 'in', hashes)
      // A follow-up email stop (scope `followup`, #12178) does not mark a contact as suppressed for marketing (#12195).
      .where('scope', '<>', 'followup')
      .where('lifted_at', 'is', null)
      .execute();
    for (const s of sups) {
      const cur = supMap.get(s.to_hash);
      if (!cur || s.reason === 'erasure' || s.scope === 'all') {
        supMap.set(s.to_hash, { scope: s.scope, reason: s.reason });
      }
    }
  }

  return rows.map((r) => {
    const h = r.value_norm ? hashByEmail.get(r.value_norm) : undefined;
    const sup = h ? supMap.get(h) : undefined;
    return {
      id: r.id,
      partyId: r.party_id,
      partyName: r.erased_at !== null ? ERASED_PARTY_NAME : r.party_name,
      kind: r.kind,
      valueNorm: r.value_norm,
      sourceTrust: r.source_trust,
      verifiedAt: r.verified_at ? r.verified_at.toISOString() : null,
      erasedAt: r.erased_at ? r.erased_at.toISOString() : null,
      suppressed: sup !== undefined,
      suppressionScope: sup?.scope ?? null,
      suppressionReason: sup?.reason ?? null,
      subscriptions: subByCp.get(r.id) ?? [],
      createdAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString(),
    };
  });
}

export const emailContactList = defineQuery({
  name: 'email.contact.list',
  input: zEmailContactListQuery,
  access: MEMBERS,
  handler: async (ctx, input): Promise<EmailContactList> => {
    const limit = input.limit ?? 100;
    let q = ctx.trx
      .selectFrom('ludy_kernel.contact_point as cp')
      .innerJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'cp.org_id').onRef('p.id', '=', 'cp.party_id'))
      .select([
        'cp.id',
        'cp.party_id',
        'p.name as party_name',
        'cp.kind',
        'cp.value_norm',
        'cp.source_trust',
        'cp.verified_at',
        'cp.erased_at',
        'cp.created_at',
        'cp.updated_at',
      ])
      .where('cp.org_id', '=', ctx.orgId)
      .where('cp.kind', '=', 'email');

    if (!input.includeErased) {
      q = q.where('cp.erased_at', 'is', null);
    }
    if (input.query) {
      const needle = `%${input.query.trim().toLowerCase()}%`;
      q = q.where((eb) => eb.or([eb(sql<string>`pg_catalog.lower(p.name)`, 'like', needle), eb('cp.value_norm', 'like', needle)]));
    }
    if (input.topicId || input.status) {
      q = q.where((eb) =>
        eb.exists(
          eb
            .selectFrom('ludy_email.subscription as s')
            .select('s.id')
            .whereRef('s.org_id', '=', 'cp.org_id')
            .whereRef('s.contact_point_id', '=', 'cp.id')
            .$if(Boolean(input.topicId), (sq) => sq.where('s.topic_id', '=', input.topicId!))
            .$if(Boolean(input.status), (sq) => sq.where('s.status', '=', input.status!)),
        ),
      );
    }

    const rows = await q.orderBy('cp.updated_at', 'desc').orderBy('cp.id', 'desc').limit(limit).execute();
    return { contacts: await hydrateContacts(ctx, rows) };
  },
});

export const emailContactCreate = defineCommand({
  name: 'email.contact.create',
  input: zEmailContactCreateCall.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  writes: [
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'party', ['org_id', 'id', 'kind', 'name', 'email', 'source_trust', 'created_at', 'updated_at']),
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'contact_point', ['org_id', 'party_id', 'kind', 'value_norm', 'source_trust', 'created_by', 'created_at', 'updated_at']),
    tableWrite(emailManifest.tables, 'ludy_email', 'consent_event', ['org_id', 'contact_point_id', 'topic_id', 'action', 'basis', 'source', 'evidence', 'occurred_at']),
    tableWrite(emailManifest.tables, 'ludy_email', 'subscription', ['org_id', 'contact_point_id', 'topic_id', 'status', 'latest_event_id', 'operator_note', 'created_at', 'updated_at']),
    tableWrite(emailManifest.tables, 'ludy_email', 'opt_in_token', ['consumed_at']),
  ],
  handler: async (ctx, input): Promise<EmailContact> => {
    const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    const emailNorm = normalizeContactEmail(input.email);
    if (!emailNorm) throw new DomainError('INVALID_EMAIL', 422, 'Địa chỉ email không hợp lệ');

    const toHash = await mailAddressHash(ctx, emailNorm);
    const topicIds = [...new Set(input.topicIds ?? [])];
    const operatorNote = typeof input.note === 'string' ? sanitizeContactText(input.note, 300) : input.note;
    if (operatorNote !== undefined && operatorNote !== null && topicIds.length === 0) {
      throw new DomainError('VALIDATION', 422, 'Hãy chọn ít nhất một chủ đề email khi nhập ghi chú đăng ký');
    }
    if (topicIds.length > 0) {
      assertNotSuppressedForOptIn(await liveSuppressionForHash(ctx, toHash));
      const foundTopics = await ctx.trx
        .selectFrom('ludy_email.topic')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', topicIds)
        .where('archived_at', 'is', null)
        .execute();
      if (foundTopics.length !== topicIds.length) {
        throw new DomainError('TOPIC_NOT_FOUND', 404, 'Chủ đề email không tồn tại hoặc đã lưu trữ');
      }
    }

    let party: { id: string; name: string } | undefined;
    if (input.partyId) {
      party = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select(['id', 'name'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.partyId)
        .executeTakeFirst();
      if (!party) throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy đối tác');
    } else {
      party = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select(['id', 'name'])
        .where('org_id', '=', ctx.orgId)
        .where('duplicate_of', 'is', null)
        .where(sql<string>`pg_catalog.lower(email)`, '=', emailNorm)
        .orderBy('created_at', 'asc')
        .limit(1)
        .executeTakeFirst();
      if (!party) {
        const displayName = sanitizeContactText(input.name, 200) ?? sanitizeContactText(emailNorm.split('@')[0], 200) ?? emailNorm.slice(0, 200);
        const newPartyId = randomUUID();
        await ctx.trx
          .insertInto('ludy_kernel.party')
          .values({
            org_id: ctx.orgId,
            id: newPartyId,
            kind: 'person',
            name: displayName,
            email: emailNorm,
            source_trust: 'user',
            created_at: ctx.now,
            updated_at: ctx.now,
          })
          .execute();
        party = { id: newPartyId, name: displayName };
      }
    }

    let cp = await ctx.trx
      .selectFrom('ludy_kernel.contact_point')
      .select(['id', 'party_id', 'kind', 'value_norm', 'source_trust', 'verified_at', 'erased_at', 'created_at', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('party_id', '=', party.id)
      .where('kind', '=', 'email')
      .where('value_norm', '=', emailNorm)
      .where('erased_at', 'is', null)
      .limit(1)
      .executeTakeFirst();

    if (!cp) {
      cp = await ctx.trx
        .insertInto('ludy_kernel.contact_point')
        .values({
          org_id: ctx.orgId,
          party_id: party.id,
          kind: 'email',
          value_norm: emailNorm,
          source_trust: 'user',
          created_by: actorUserId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning(['id', 'party_id', 'kind', 'value_norm', 'source_trust', 'verified_at', 'erased_at', 'created_at', 'updated_at'])
        .executeTakeFirstOrThrow();
    }

    const basis = input.consentBasis ?? 'in_person';
    const origin = input.consentSource;
    const source = origin ? `origin:${origin}` : actorUserId ? `member:${actorUserId}` : 'member';
    for (const topicId of topicIds) {
      await appendConsentAndSyncSubscription(ctx, {
        contactPointId: cp.id,
        topicId,
        action: 'opt_in',
        basis,
        source,
        evidence: {
          recordedBy: actorUserId,
          channel: 'manual',
          ...(origin ? { origin } : {}),
        },
        ...(operatorNote !== undefined ? { operatorNote } : {}),
      });
    }

    ctx.audit({ contactPointId: cp.id, partyId: party.id, topicCount: topicIds.length });
    // Omit mutable operator_note from command return so idempotency_key.response never caches PDPL-erasable notes.
    const hydrated = await hydrateContacts(ctx, [{ ...cp, party_name: party.name }], { includeOperatorNotes: false });
    return hydrated[0]!;
  },
});

export const emailConsentHistory = defineQuery({
  name: 'email.consent.history',
  input: zEmailConsentHistoryQuery,
  access: MEMBERS,
  handler: async (ctx, input): Promise<{ events: EmailConsentEventView[] }> => {
    const limit = input.limit ?? 100;
    const rows = await ctx.trx
      .selectFrom('ludy_email.consent_event as ce')
      .innerJoin('ludy_email.topic as tp', (j) => j.onRef('tp.org_id', '=', 'ce.org_id').onRef('tp.id', '=', 'ce.topic_id'))
      .select([
        'ce.id',
        'ce.contact_point_id',
        'ce.topic_id',
        'tp.name as topic_name',
        'ce.action',
        'ce.basis',
        'ce.source',
        'ce.evidence',
        'ce.occurred_at',
        'ce.created_at',
      ])
      .where('ce.org_id', '=', ctx.orgId)
      .where('ce.contact_point_id', '=', input.contactPointId)
      .orderBy('ce.created_at', 'desc')
      .orderBy('ce.id', 'desc')
      .limit(limit)
      .execute();

    return {
      events: rows.map((r) => ({
        id: r.id,
        contactPointId: r.contact_point_id,
        topicId: r.topic_id,
        topicName: r.topic_name,
        action: r.action,
        basis: r.basis,
        source: r.source,
        evidence: (typeof r.evidence === 'object' && r.evidence !== null ? r.evidence : {}) as Record<string, unknown>,
        occurredAt: r.occurred_at.toISOString(),
        createdAt: r.created_at.toISOString(),
      })),
    };
  },
});

export const emailSubscriptionChange = defineCommand({
  name: 'email.subscription.change',
  input: zEmailSubscriptionChangeCall.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'consent_event', ['org_id', 'contact_point_id', 'topic_id', 'action', 'basis', 'source', 'evidence', 'occurred_at']),
    tableWrite(emailManifest.tables, 'ludy_email', 'subscription', ['org_id', 'contact_point_id', 'topic_id', 'status', 'latest_event_id', 'operator_note', 'created_at', 'updated_at']),
    tableWrite(emailManifest.tables, 'ludy_email', 'opt_in_token', ['consumed_at']),
    EMAIL_WEBHOOK_DELIVERY_ENQUEUE_WRITE,
  ],
  handler: async (ctx, input): Promise<EmailSubscriptionSummary> => {
    const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    const cp = await ctx.trx
      .selectFrom('ludy_kernel.contact_point')
      .select(['id', 'kind', 'value_norm', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.contactPointId)
      .forUpdate()
      .executeTakeFirst();
    if (!cp || cp.erased_at !== null || !cp.value_norm) {
      throw new DomainError('CONTACT_POINT_NOT_FOUND', 404, 'Không tìm thấy điểm liên hệ hoặc đã bị xóa theo PDPL');
    }

    const topic = await ctx.trx
      .selectFrom('ludy_email.topic')
      .select(['id', 'name', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.topicId)
      .executeTakeFirst();
    if (!topic) throw new DomainError('TOPIC_NOT_FOUND', 404, 'Không tìm thấy chủ đề email');

    if (input.action === 'opt_in') {
      if (topic.archived_at !== null) {
        throw new DomainError('TOPIC_ARCHIVED', 409, 'Chủ đề đã lưu trữ, không thể đăng ký thêm');
      }
      if (cp.kind === 'email') {
        assertNotSuppressedForOptIn(await liveSuppressionForHash(ctx, await mailAddressHash(ctx, cp.value_norm)));
      }
    }

    const basis = input.basis ?? 'in_person';
    const origin = input.source;
    const source = origin ? `origin:${origin}` : actorUserId ? `member:${actorUserId}` : 'member';
    const noteClean = typeof input.note === 'string' ? sanitizeContactText(input.note, 300) : input.note;
    const res = await appendConsentAndSyncSubscription(ctx, {
      contactPointId: cp.id,
      topicId: topic.id,
      action: input.action,
      basis,
      source,
      evidence: {
        recordedBy: actorUserId,
        channel: 'manual',
        ...(origin ? { origin } : {}),
      },
      ...(noteClean !== undefined ? { operatorNote: noteClean } : {}),
    });

    ctx.audit({ contactPointId: cp.id, topicId: topic.id, action: input.action, status: res.status });
    return {
      id: res.subscriptionId,
      topicId: topic.id,
      topicName: topic.name,
      status: res.status,
      latestEventId: res.eventId,
      updatedAt: ctx.now.toISOString(),
    };
  },
});

// ---------------------------------------------------------------------------
// 3. Hosted signup forms (/-/f/<form>)
// ---------------------------------------------------------------------------
function normalizeOriginsInput(raw: readonly string[] | undefined): string[] {
  if (!raw || raw.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const normalized = normalizeEmailEmbedOrigin(item);
    if (!normalized) {
      throw new DomainError('VALIDATION', 422, 'Tên miền nhúng phải ở dạng https://<domain> hợp lệ, không dùng ký tự * hoặc đường dẫn');
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

function normalizeRedirectInput(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const normalized = normalizeEmailSignupRedirectUrl(raw);
  if (!normalized) {
    throw new DomainError('VALIDATION', 422, 'Liên kết chuyển hướng sau đăng ký phải là URL https:// hợp lệ');
  }
  return normalized;
}

async function fetchSignupForms(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<EmailSignupForm[]> {
  const rows = await ctx.trx
    .selectFrom('ludy_email.signup_form as sf')
    .innerJoin('ludy_email.topic as tp', (j) => j.onRef('tp.org_id', '=', 'sf.org_id').onRef('tp.id', '=', 'sf.topic_id'))
    .select([
      'sf.id',
      'sf.slug',
      'sf.title',
      'sf.description',
      'sf.topic_id',
      'tp.name as topic_name',
      'sf.consent_text',
      'sf.consent_text_version',
      'sf.double_opt_in',
      'sf.enabled',
      'sf.embed_enabled',
      'sf.embed_allowed_origins',
      'sf.button_label',
      'sf.accent_preset',
      'sf.collect_phone',
      'sf.collect_company',
      'sf.redirect_url',
      'sf.created_at',
      'sf.updated_at',
    ])
    .where('sf.org_id', '=', ctx.orgId)
    .orderBy('sf.created_at', 'desc')
    .execute();
  return rows.map((r) => ({
    id: r.id,
    slug: r.slug,
    title: r.title,
    description: r.description,
    topicId: r.topic_id,
    topicName: r.topic_name,
    consentText: r.consent_text,
    consentTextVersion: r.consent_text_version,
    doubleOptIn: r.double_opt_in,
    enabled: r.enabled,
    embedEnabled: r.embed_enabled,
    embedAllowedOrigins: [...r.embed_allowed_origins],
    buttonLabel: r.button_label,
    accentPreset: r.accent_preset,
    collectPhone: r.collect_phone,
    collectCompany: r.collect_company,
    redirectUrl: r.redirect_url,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  }));
}

export const emailSignupFormList = defineQuery({
  name: 'email.signup_form.list',
  input: z.strictObject({}),
  access: MEMBERS,
  handler: async (ctx) => ({ forms: await fetchSignupForms(ctx) }),
});

export const emailSignupFormCreate = defineCommand({
  name: 'email.signup_form.create',
  input: zEmailSignupFormCreateCall.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'signup_form', [
      'org_id',
      'slug',
      'title',
      'description',
      'topic_id',
      'consent_text',
      'consent_text_version',
      'double_opt_in',
      'enabled',
      'embed_enabled',
      'embed_allowed_origins',
      'button_label',
      'accent_preset',
      'collect_phone',
      'collect_company',
      'redirect_url',
      'created_by',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<EmailSignupForm> => {
    const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    const topic = await ctx.trx
      .selectFrom('ludy_email.topic')
      .select(['id', 'name'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.topicId)
      .where('archived_at', 'is', null)
      .executeTakeFirst();
    if (!topic) throw new DomainError('TOPIC_NOT_FOUND', 404, 'Chủ đề email không tồn tại hoặc đã lưu trữ');

    const embedEnabled = input.embedEnabled ?? false;
    const embedAllowedOrigins = normalizeOriginsInput(input.embedAllowedOrigins);
    const redirectUrl = normalizeRedirectInput(input.redirectUrl);
    const buttonLabel = input.buttonLabel === undefined || input.buttonLabel === null ? null : input.buttonLabel.trim() || null;
    const accentPreset = input.accentPreset ?? 'brand';
    const collectPhone = input.collectPhone ?? false;
    const collectCompany = input.collectCompany ?? false;

    const created = await ctx.trx
      .insertInto('ludy_email.signup_form')
      .values({
        org_id: ctx.orgId,
        slug: input.slug.trim(),
        title: input.title.trim(),
        description: input.description?.trim() || null,
        topic_id: topic.id,
        consent_text: input.consentText.trim(),
        consent_text_version: input.consentTextVersion?.trim() || 'v1',
        double_opt_in: input.doubleOptIn ?? true,
        enabled: input.enabled ?? true,
        ...(input.embedEnabled !== undefined ? { embed_enabled: embedEnabled } : {}),
        ...(input.embedAllowedOrigins !== undefined ? { embed_allowed_origins: embedAllowedOrigins } : {}),
        ...(input.buttonLabel !== undefined ? { button_label: buttonLabel } : {}),
        ...(input.accentPreset !== undefined ? { accent_preset: accentPreset } : {}),
        ...(input.collectPhone !== undefined ? { collect_phone: collectPhone } : {}),
        ...(input.collectCompany !== undefined ? { collect_company: collectCompany } : {}),
        ...(input.redirectUrl !== undefined ? { redirect_url: redirectUrl } : {}),
        created_by: actorUserId,
        updated_at: ctx.now,
      })
      .returning([
        'id',
        'slug',
        'title',
        'description',
        'topic_id',
        'consent_text',
        'consent_text_version',
        'double_opt_in',
        'enabled',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow()
      .catch((error: unknown) => {
        if ((error as { code?: string }).code === '23505') {
          throw new DomainError('SIGNUP_FORM_SLUG_TAKEN', 409, 'Đường dẫn biểu mẫu này đã được sử dụng');
        }
        throw error;
      });
    ctx.audit({
      formId: created.id,
      slug: created.slug,
      doubleOptIn: created.double_opt_in,
      embedEnabled,
      embedOriginCount: embedAllowedOrigins.length,
    });
    return {
      id: created.id,
      slug: created.slug,
      title: created.title,
      description: created.description,
      topicId: created.topic_id,
      topicName: topic.name,
      consentText: created.consent_text,
      consentTextVersion: created.consent_text_version,
      doubleOptIn: created.double_opt_in,
      enabled: created.enabled,
      embedEnabled,
      embedAllowedOrigins,
      buttonLabel,
      accentPreset,
      collectPhone,
      collectCompany,
      redirectUrl,
      createdAt: created.created_at.toISOString(),
      updatedAt: created.updated_at.toISOString(),
    };
  },
});

export const emailSignupFormUpdate = defineCommand({
  name: 'email.signup_form.update',
  input: zEmailSignupFormUpdateCall.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'signup_form', [
      'title',
      'description',
      'topic_id',
      'consent_text',
      'consent_text_version',
      'double_opt_in',
      'enabled',
      'embed_enabled',
      'embed_allowed_origins',
      'button_label',
      'accent_preset',
      'collect_phone',
      'collect_company',
      'redirect_url',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<EmailSignupForm> => {
    const existing = await ctx.trx
      .selectFrom('ludy_email.signup_form')
      .select(['id', 'consent_text', 'consent_text_version'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('SIGNUP_FORM_NOT_FOUND', 404, 'Không tìm thấy biểu mẫu đăng ký');

    if (input.consentText !== undefined) {
      const nextConsentText = input.consentText.trim();
      const nextConsentTextVersion = (input.consentTextVersion ?? existing.consent_text_version).trim();
      if (nextConsentText !== existing.consent_text.trim() && nextConsentTextVersion === existing.consent_text_version.trim()) {
        throw new DomainError(
          'VALIDATION',
          422,
          'Khi thay đổi nội dung đồng ý, cần cập nhật consentTextVersion sang phiên bản mới',
        );
      }
    }

    if (input.topicId !== undefined) {
      const topic = await ctx.trx
        .selectFrom('ludy_email.topic')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.topicId)
        .where('archived_at', 'is', null)
        .executeTakeFirst();
      if (!topic) throw new DomainError('TOPIC_NOT_FOUND', 404, 'Chủ đề email không tồn tại hoặc đã lưu trữ');
    }

    const patch: {
      title?: string;
      description?: string | null;
      topic_id?: string;
      consent_text?: string;
      consent_text_version?: string;
      double_opt_in?: boolean;
      enabled?: boolean;
      embed_enabled?: boolean;
      embed_allowed_origins?: string[];
      button_label?: string | null;
      accent_preset?: 'brand' | 'neutral' | 'emerald' | 'amber';
      collect_phone?: boolean;
      collect_company?: boolean;
      redirect_url?: string | null;
      updated_at: Date;
    } = { updated_at: ctx.now };
    if (input.title !== undefined) patch.title = input.title.trim();
    if (input.description !== undefined) patch.description = input.description === null ? null : input.description.trim() || null;
    if (input.topicId !== undefined) patch.topic_id = input.topicId;
    if (input.consentText !== undefined) patch.consent_text = input.consentText.trim();
    if (input.consentTextVersion !== undefined) patch.consent_text_version = input.consentTextVersion.trim();
    if (input.doubleOptIn !== undefined) patch.double_opt_in = input.doubleOptIn;
    if (input.enabled !== undefined) patch.enabled = input.enabled;
    if (input.embedEnabled !== undefined) patch.embed_enabled = input.embedEnabled;
    if (input.embedAllowedOrigins !== undefined) patch.embed_allowed_origins = normalizeOriginsInput(input.embedAllowedOrigins);
    if (input.buttonLabel !== undefined) patch.button_label = input.buttonLabel === null ? null : input.buttonLabel.trim() || null;
    if (input.accentPreset !== undefined) patch.accent_preset = input.accentPreset;
    if (input.collectPhone !== undefined) patch.collect_phone = input.collectPhone;
    if (input.collectCompany !== undefined) patch.collect_company = input.collectCompany;
    if (input.redirectUrl !== undefined) patch.redirect_url = normalizeRedirectInput(input.redirectUrl);

    await ctx.trx
      .updateTable('ludy_email.signup_form')
      .set(patch)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();
    ctx.audit({
      formId: existing.id,
      ...(patch.embed_enabled !== undefined ? { embedEnabled: patch.embed_enabled } : {}),
      ...(patch.embed_allowed_origins !== undefined ? { embedOriginCount: patch.embed_allowed_origins.length } : {}),
    });
    const forms = await fetchSignupForms(ctx);
    return forms.find((f) => f.id === existing.id)!;
  },
});

// ---------------------------------------------------------------------------
// 4. CSV import (preview + commit with double opt-in or attested consent)
// ---------------------------------------------------------------------------
interface ClassifiedImportRow {
  rowNumber: number;
  rawEmail: string;
  normalizedEmail: string | null;
  name: string | null;
  basis: 'none' | 'form' | 'in_person' | 'api' | null;
  status: EmailImportPreviewRow['status'];
  partyId: string | null;
  contactPointId: string | null;
  alreadySubscribed: boolean;
}

async function classifyImportRows(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  topicId: string | null,
  rows: ReadonlyArray<{ email: string; name?: string | null | undefined; basis?: 'none' | 'form' | 'in_person' | 'api' | undefined }>,
): Promise<{ rows: ClassifiedImportRow[]; hashMap: Map<string, string> }> {
  const seen = new Set<string>();
  const normalizedPerRow = rows.map((r, i) => {
    const norm = normalizeContactEmail(r.email);
    const trimmedName = sanitizeContactText(r.name, 200);
    const basis = r.basis ?? null;
    if (!norm) {
      return { rowNumber: i + 1, rawEmail: r.email, norm: null, name: trimmedName, basis, isDup: false };
    }
    const isDup = seen.has(norm);
    seen.add(norm);
    return { rowNumber: i + 1, rawEmail: r.email, norm, name: trimmedName, basis, isDup };
  });

  const uniqueEmails = [...seen];
  const hashMap = await mailAddressHashes(ctx, uniqueEmails);
  const uniqueHashes = [...new Set(hashMap.values())];
  const suppressedHashes = new Set<string>();
  if (uniqueHashes.length > 0) {
    const sups = await ctx.trx
      .selectFrom('ludy_kernel.mail_suppression')
      .select(['to_hash', 'scope', 'reason'])
      .where('org_id', '=', ctx.orgId)
      .where('to_hash', 'in', uniqueHashes)
      .where('scope', '<>', 'followup')
      .where('lifted_at', 'is', null)
      .execute();
    for (const s of sups) suppressedHashes.add(s.to_hash);
  }

  const cpMap = new Map<string, { id: string; party_id: string }>();
  const subscribedSet = new Set<string>();
  const partyMap = new Map<string, string>();

  if (uniqueEmails.length > 0) {
    const cps = await ctx.trx
      .selectFrom('ludy_kernel.contact_point')
      .select(['id', 'party_id', 'value_norm'])
      .where('org_id', '=', ctx.orgId)
      .where('kind', '=', 'email')
      .where('erased_at', 'is', null)
      .where('value_norm', 'in', uniqueEmails)
      .orderBy('created_at', 'asc')
      .execute();
    for (const cp of cps) {
      if (cp.value_norm && !cpMap.has(cp.value_norm)) {
        cpMap.set(cp.value_norm, { id: cp.id, party_id: cp.party_id });
      }
    }
    const cpIds = cps.map((c) => c.id);
    if (cpIds.length > 0 && topicId) {
      const subs = await ctx.trx
        .selectFrom('ludy_email.subscription')
        .select(['contact_point_id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('topic_id', '=', topicId)
        .where('contact_point_id', 'in', cpIds)
        .execute();
      for (const s of subs) {
        if (s.status === 'subscribed') subscribedSet.add(s.contact_point_id);
      }
    }
    const parties = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', sql<string>`pg_catalog.lower(email)`.as('email_norm')])
      .where('org_id', '=', ctx.orgId)
      .where('duplicate_of', 'is', null)
      .where(sql<string>`pg_catalog.lower(email)`, 'in', uniqueEmails)
      .orderBy('created_at', 'asc')
      .execute();
    for (const p of parties) {
      if (!partyMap.has(p.email_norm)) partyMap.set(p.email_norm, p.id);
    }
  }

  const classified = normalizedPerRow.map((r): ClassifiedImportRow => {
    if (!r.norm) {
      return {
        rowNumber: r.rowNumber,
        rawEmail: r.rawEmail,
        normalizedEmail: null,
        name: r.name,
        basis: r.basis,
        status: 'invalid',
        partyId: null,
        contactPointId: null,
        alreadySubscribed: false,
      };
    }
    if (r.isDup) {
      return {
        rowNumber: r.rowNumber,
        rawEmail: r.rawEmail,
        normalizedEmail: r.norm,
        name: r.name,
        basis: r.basis,
        status: 'duplicate_in_file',
        partyId: null,
        contactPointId: null,
        alreadySubscribed: false,
      };
    }
    const hash = hashMap.get(r.norm)!;
    if (suppressedHashes.has(hash)) {
      return {
        rowNumber: r.rowNumber,
        rawEmail: r.rawEmail,
        normalizedEmail: r.norm,
        name: r.name,
        basis: r.basis,
        status: 'suppressed',
        partyId: partyMap.get(r.norm) ?? null,
        contactPointId: cpMap.get(r.norm)?.id ?? null,
        alreadySubscribed: false,
      };
    }
    const existingCp = cpMap.get(r.norm);
    if (existingCp) {
      return {
        rowNumber: r.rowNumber,
        rawEmail: r.rawEmail,
        normalizedEmail: r.norm,
        name: r.name,
        basis: r.basis,
        status: 'existing_contact',
        partyId: existingCp.party_id,
        contactPointId: existingCp.id,
        alreadySubscribed: subscribedSet.has(existingCp.id),
      };
    }
    const existingPartyId = partyMap.get(r.norm) ?? null;
    if (existingPartyId) {
      return {
        rowNumber: r.rowNumber,
        rawEmail: r.rawEmail,
        normalizedEmail: r.norm,
        name: r.name,
        basis: r.basis,
        status: 'existing_party',
        partyId: existingPartyId,
        contactPointId: null,
        alreadySubscribed: false,
      };
    }
    return {
      rowNumber: r.rowNumber,
      rawEmail: r.rawEmail,
      normalizedEmail: r.norm,
      name: r.name,
      basis: r.basis,
      status: 'new',
      partyId: null,
      contactPointId: null,
      alreadySubscribed: false,
    };
  });
  return { rows: classified, hashMap };
}

export const emailImportPreview = defineQuery({
  name: 'email.import.preview',
  input: zEmailImportPreviewCall,
  access: MEMBERS,
  handler: async (ctx, input): Promise<EmailImportPreviewResult> => {
    let topicId: string | null = null;
    if (input.topicId) {
      const topic = await ctx.trx
        .selectFrom('ludy_email.topic')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.topicId)
        .where('archived_at', 'is', null)
        .executeTakeFirst();
      if (!topic) throw new DomainError('TOPIC_NOT_FOUND', 404, 'Chủ đề email không tồn tại hoặc đã lưu trữ');
      topicId = topic.id;
    }

    const { rows: classified } = await classifyImportRows(ctx, topicId, input.rows);
    let newCount = 0;
    let existingContactCount = 0;
    let existingPartyCount = 0;
    let duplicateInFileCount = 0;
    let suppressedCount = 0;
    let invalidCount = 0;
    for (const r of classified) {
      if (r.status === 'new') newCount += 1;
      else if (r.status === 'existing_contact') existingContactCount += 1;
      else if (r.status === 'existing_party') existingPartyCount += 1;
      else if (r.status === 'duplicate_in_file') duplicateInFileCount += 1;
      else if (r.status === 'suppressed') suppressedCount += 1;
      else if (r.status === 'invalid') invalidCount += 1;
    }

    return {
      total: classified.length,
      newCount,
      existingContactCount,
      existingPartyCount,
      duplicateInFileCount,
      suppressedCount,
      invalidCount,
      rows: classified.map((r) => ({
        rowNumber: r.rowNumber,
        email: r.rawEmail,
        normalizedEmail: r.normalizedEmail,
        name: r.name,
        basis: r.basis,
        status: r.status,
        partyId: r.partyId,
        contactPointId: r.contactPointId,
        alreadySubscribed: r.alreadySubscribed,
      })),
    };
  },
});

const IMPORT_CHUNK_SIZE = 200;

export const emailImportCommit = defineCommand({
  name: 'email.import.commit',
  input: zEmailImportCommitCall.omit({ idempotencyKey: true }),
  risk: 'R2',
  sideEffect: 'external',
  access: MEMBERS,
  writes: [
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'party', ['org_id', 'id', 'kind', 'name', 'email', 'source_trust', 'created_at', 'updated_at']),
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'contact_point', ['org_id', 'id', 'party_id', 'kind', 'value_norm', 'source_trust', 'created_by', 'created_at', 'updated_at']),
    tableWrite(emailManifest.tables, 'ludy_email', 'consent_event', ['org_id', 'contact_point_id', 'topic_id', 'action', 'basis', 'source', 'evidence', 'occurred_at']),
    tableWrite(emailManifest.tables, 'ludy_email', 'subscription', ['org_id', 'id', 'contact_point_id', 'topic_id', 'status', 'latest_event_id', 'created_at', 'updated_at']),
    tableWrite(emailManifest.tables, 'ludy_email', 'opt_in_token', ['consumed_at']),
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'mail_message', [
      'org_id',
      'id',
      'stream',
      'source',
      'source_id',
      'template_key',
      'to_address',
      'to_hash',
      'subject',
      'payload',
      'message_id_header',
      'status',
      'error_code',
      'created_by',
    ]),
  ],
  handler: async (ctx, input): Promise<EmailImportCommitResult> => {
    const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    if (input.consentMode === 'import_attested' && !input.attestation) {
      throw new DomainError(
        'ATTESTATION_REQUIRED',
        422,
        'Cần xác nhận nguồn đồng ý và tuân thủ Nghị định 91/2020 + Luật BVDLCN khi nhập danh sách đã đồng ý sẵn',
      );
    }

    let topic: { id: string; name: string; preference_text: string } | undefined;
    if (input.topicId) {
      topic = await ctx.trx
        .selectFrom('ludy_email.topic')
        .select(['id', 'name', 'preference_text'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.topicId)
        .where('archived_at', 'is', null)
        .executeTakeFirst();
      if (!topic) throw new DomainError('TOPIC_NOT_FOUND', 404, 'Chủ đề email không tồn tại hoặc đã lưu trữ');
    }

    const { rows: classified, hashMap: allHashMap } = await classifyImportRows(ctx, topic?.id ?? null, input.rows);
    let createdContacts = 0;
    let updatedContacts = 0;
    let contactOnlyCount = 0;
    let subscribedCount = 0;
    let pendingConfirmCount = 0;
    let skippedSuppressed = 0;
    let skippedInvalid = 0;
    let skippedDuplicate = 0;
    let skippedExistingParty = 0;

    interface ImportWorkItem {
      emailNorm: string;
      contactOnly: boolean;
      rowBasis: 'form' | 'in_person' | 'api' | null;
      newPartyId: string | null;
      existingPartyId: string | null;
      partyName: string | null;
      newCpId: string | null;
      existingCpId: string | null;
      cpId: string;
    }

    const workItems: ImportWorkItem[] = [];
    for (const r of classified) {
      if (r.status === 'invalid') {
        skippedInvalid += 1;
        continue;
      }
      if (r.status === 'duplicate_in_file') {
        skippedDuplicate += 1;
        continue;
      }
      if (r.status === 'suppressed') {
        skippedSuppressed += 1;
        continue;
      }
      if (r.status === 'existing_party' && !input.reviewExistingChanges) {
        skippedExistingParty += 1;
        continue;
      }

      const contactOnly = input.consentMode === 'none' || r.basis === 'none';
      if (!contactOnly && r.alreadySubscribed) continue;

      const emailNorm = r.normalizedEmail!;
      if (!r.contactPointId) {
        const cpId = randomUUID();
        const newPartyId = r.partyId ? null : randomUUID();
        const partyName = newPartyId
          ? (r.name ?? sanitizeContactText(emailNorm.split('@')[0], 200) ?? emailNorm.slice(0, 200))
          : null;
        workItems.push({
          emailNorm,
          contactOnly,
          rowBasis: r.basis && r.basis !== 'none' ? r.basis : null,
          newPartyId,
          existingPartyId: r.partyId,
          partyName,
          newCpId: cpId,
          existingCpId: null,
          cpId,
        });
      } else {
        if (contactOnly) continue;
        workItems.push({
          emailNorm,
          contactOnly: false,
          rowBasis: r.basis && r.basis !== 'none' ? r.basis : null,
          newPartyId: null,
          existingPartyId: r.partyId,
          partyName: null,
          newCpId: null,
          existingCpId: r.contactPointId,
          cpId: r.contactPointId,
        });
      }
    }

    const needsTopic = workItems.some((item) => !item.contactOnly);
    if (needsTopic && !topic) {
      throw new DomainError('VALIDATION', 422, 'Hãy chọn chủ đề email khi ghi nhận đồng ý hoặc gửi xác nhận');
    }

    const tenant = needsTopic
      ? await ctx.trx
          .selectFrom('ludy_kernel.tenant')
          .select('name')
          .where('org_id', '=', ctx.orgId)
          .executeTakeFirstOrThrow()
      : undefined;

    const sourceTag = actorUserId ? `import:${actorUserId}` : 'import:system';
    const att = input.consentMode === 'import_attested' ? input.attestation! : undefined;
    const attConsentVersion = att?.consentTextVersion ?? 'import-attestation-v1';
    if (att) {
      const attMs = new Date(att.consentedAt).getTime();
      if (!Number.isFinite(attMs) || attMs > ctx.now.getTime()) {
        throw new DomainError('VALIDATION', 422, 'Thời điểm đồng ý không thể ở tương lai');
      }
    }

    const attestedAtMs = att ? new Date(att.consentedAt).getTime() : Number.NaN;
    // Only lock existing parties when inserting a new contact_point referencing party_id; existing contact_point rows
    // never write party and instead lock contact_point -> bucket to match personalDataErase's party -> cp -> bucket order.
    const allNewCpPartyIds = [
      ...new Set(workItems.filter((item) => item.existingPartyId !== null && item.newCpId !== null).map((item) => item.existingPartyId!)),
    ].sort();
    for (let i = 0; i < allNewCpPartyIds.length; i += IMPORT_CHUNK_SIZE) {
      const partyChunk = allNewCpPartyIds.slice(i, i + IMPORT_CHUNK_SIZE);
      await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', partyChunk)
        .orderBy('id', 'asc')
        .forNoKeyUpdate()
        .execute();
    }
    const allExistingCpIds = [...new Set(workItems.filter((item) => item.existingCpId !== null).map((item) => item.existingCpId!))].sort();
    const aliveExistingCpIds = new Set<string>();
    for (let i = 0; i < allExistingCpIds.length; i += IMPORT_CHUNK_SIZE) {
      const cpChunk = allExistingCpIds.slice(i, i + IMPORT_CHUNK_SIZE);
      const lockedCps = await ctx.trx
        .selectFrom('ludy_kernel.contact_point')
        .select(['id', 'erased_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', cpChunk)
        .orderBy('id', 'asc')
        .forNoKeyUpdate()
        .execute();
      for (const row of lockedCps) {
        if (row.erased_at === null) aliveExistingCpIds.add(row.id);
      }
    }
    const allLockBuckets = [...new Set([...allHashMap.values()].map((h) => Number.parseInt(h.slice(0, 2), 16) & 31))].sort((a, b) => a - b);
    if (allLockBuckets.length > 0) {
      // Acquire contact_point -> fixed 32-bucket mail_suppression advisory locks in ascending order
      // so large imports never exhaust shared PostgreSQL lock slots while serializing against suppression writers.
      await sql`
        SELECT pg_catalog.pg_advisory_xact_lock(
          pg_catalog.hashtextextended('ludy_kernel.mail_suppression:' || ${ctx.orgId} || ':b' || u.b::text, 0)
        )
        FROM pg_catalog.unnest(${allLockBuckets}::int[]) WITH ORDINALITY AS u(b, ord)
        ORDER BY u.ord ASC
      `.execute(ctx.trx);
    }

    for (let offset = 0; offset < workItems.length; offset += IMPORT_CHUNK_SIZE) {
      const chunk = workItems.slice(offset, offset + IMPORT_CHUNK_SIZE);
      const existingCpIds = chunk
        .filter((item) => item.existingCpId !== null && !item.contactOnly)
        .map((item) => item.existingCpId!)
        .sort();
      const chunkUniqueHashes = [...new Set(chunk.map((item) => allHashMap.get(item.emailNorm)!).filter(Boolean))].sort();
      const existingSubStatusByCp = new Map<string, EmailSubscriptionStatus>();
      const lastOptOutMsByCp = new Map<string, number>();
      const liveSuppressedHashes = new Set<string>();
      const lastGlobalBlockMsByHash = new Map<string, number>();

      if (chunkUniqueHashes.length > 0) {
        const liveSups = await ctx.trx
          .selectFrom('ludy_kernel.mail_suppression')
          .select(['to_hash'])
          .where('org_id', '=', ctx.orgId)
          .where('to_hash', 'in', chunkUniqueHashes)
          // A follow-up email stop (scope `followup`, #12178) is no bar to a marketing import (#12195).
          .where('scope', '<>', 'followup')
          .where('lifted_at', 'is', null)
          .execute();
        for (const s of liveSups) liveSuppressedHashes.add(s.to_hash);

        if (input.consentMode === 'import_attested' && att) {
          // Query mail_suppression directly (synced by mail_event_sync_suppression trigger and unsubscribe_apply)
          // so member CSV imports stay independent of mail_message_conversation_reply RLS.
          const globalBlockRows = await ctx.trx
            .selectFrom('ludy_kernel.mail_suppression')
            .select([
              'to_hash',
              sql<Date | string | null>`max(GREATEST(CASE WHEN reason IN ('unsubscribe_all', 'complaint', 'hard_bounce') THEN created_at ELSE NULL END, last_unsubscribed_at, last_blocked_at))`.as(
                'last_global_block_at',
              ),
            ])
            .where('org_id', '=', ctx.orgId)
            .where('to_hash', 'in', chunkUniqueHashes)
            // The blocks a follow-up email stop made (last_blocked_at) are not a global block for the attestation (#12195).
            .where('scope', '<>', 'followup')
            .where((eb) =>
              eb.or([
                eb('reason', 'in', ['unsubscribe_all', 'complaint', 'hard_bounce']),
                eb('last_unsubscribed_at', 'is not', null),
                eb('last_blocked_at', 'is not', null),
              ]),
            )
            .groupBy('to_hash')
            .execute();
          for (const row of globalBlockRows) {
            if (!row.last_global_block_at) continue;
            const ms = row.last_global_block_at instanceof Date ? row.last_global_block_at.getTime() : Date.parse(String(row.last_global_block_at));
            if (Number.isFinite(ms)) lastGlobalBlockMsByHash.set(row.to_hash, ms);
          }
        }
      }

      if (existingCpIds.length > 0 && topic) {
        const existingSubs = await ctx.trx
          .selectFrom('ludy_email.subscription')
          .select(['contact_point_id', 'status'])
          .where('org_id', '=', ctx.orgId)
          .where('topic_id', '=', topic.id)
          .where('contact_point_id', 'in', existingCpIds)
          .orderBy('contact_point_id', 'asc')
          .forUpdate()
          .execute();
        for (const sub of existingSubs) {
          existingSubStatusByCp.set(sub.contact_point_id, sub.status);
        }
        if (input.consentMode === 'import_attested' && att) {
          const optOutRows = await ctx.trx
            .selectFrom('ludy_email.consent_event')
            .select(['contact_point_id', sql<Date | string>`max(occurred_at)`.as('last_opt_out_at')])
            .where('org_id', '=', ctx.orgId)
            .where('topic_id', '=', topic.id)
            .where('contact_point_id', 'in', existingCpIds)
            .where('action', '=', 'opt_out')
            .groupBy('contact_point_id')
            .execute();
          for (const row of optOutRows) {
            const ms = row.last_opt_out_at instanceof Date ? row.last_opt_out_at.getTime() : Date.parse(String(row.last_opt_out_at));
            if (Number.isFinite(ms)) lastOptOutMsByCp.set(row.contact_point_id, ms);
          }
        }
      }

      const partyValues: Array<{
        org_id: string;
        id: string;
        kind: 'person';
        name: string;
        email: string;
        source_trust: 'user';
        created_at: Date;
        updated_at: Date;
      }> = [];
      const cpValues: Array<{
        org_id: string;
        id: string;
        party_id: string;
        kind: 'email';
        value_norm: string;
        source_trust: 'user';
        created_by: string | null;
        created_at: Date;
        updated_at: Date;
      }> = [];
      const eventValues: Array<{
        org_id: string;
        contact_point_id: string;
        topic_id: string;
        action: EmailConsentAction;
        basis: EmailConsentBasis;
        source: string;
        evidence: string;
        occurred_at: Date;
      }> = [];
      const pendingSubs: Array<{
        contactPointId: string;
        topicId: string;
        status: EmailSubscriptionStatus;
      }> = [];
      const mailBatch: Parameters<typeof batchCreateMailMessages>[1][number][] = [];

      for (const item of chunk) {
        if (item.existingCpId) {
          if (!aliveExistingCpIds.has(item.existingCpId)) {
            throw new DomainError('CONTACT_POINT_NOT_FOUND', 404, 'Không tìm thấy điểm liên hệ hoặc đã bị xóa theo PDPL');
          }
        }
        const itemHash = allHashMap.get(item.emailNorm);
        // A live suppression is counted before the idempotent "already subscribed" skip, so a subscribed contact whose address is
        // suppressed shows up in skippedSuppressed instead of vanishing from the summary (#6399).
        if (itemHash && liveSuppressedHashes.has(itemHash)) {
          skippedSuppressed += 1;
          continue;
        }
        if (item.existingCpId && !item.contactOnly && existingSubStatusByCp.get(item.existingCpId) === 'subscribed') {
          continue;
        }
        if (!item.contactOnly && input.consentMode === 'import_attested' && att) {
          const lastOptOutMs = item.existingCpId ? lastOptOutMsByCp.get(item.existingCpId) : undefined;
          const lastGlobalBlockMs = itemHash ? lastGlobalBlockMsByHash.get(itemHash) : undefined;
          if (
            (lastOptOutMs !== undefined && attestedAtMs <= lastOptOutMs) ||
            (lastGlobalBlockMs !== undefined && attestedAtMs <= lastGlobalBlockMs)
          ) {
            skippedSuppressed += 1;
            continue;
          }
        }

        if (item.newPartyId !== null) {
          partyValues.push({
            org_id: ctx.orgId,
            id: item.newPartyId,
            kind: 'person',
            name: item.partyName!,
            email: item.emailNorm,
            source_trust: 'user',
            created_at: ctx.now,
            updated_at: ctx.now,
          });
        }
        if (item.newCpId !== null) {
          cpValues.push({
            org_id: ctx.orgId,
            id: item.newCpId,
            party_id: item.newPartyId ?? item.existingPartyId!,
            kind: 'email',
            value_norm: item.emailNorm,
            source_trust: 'user',
            created_by: actorUserId,
            created_at: ctx.now,
            updated_at: ctx.now,
          });
          createdContacts += 1;
          if (item.contactOnly) contactOnlyCount += 1;
        } else if (!item.contactOnly && item.existingCpId !== null) {
          updatedContacts += 1;
        }

        if (item.contactOnly || !topic) continue;
        if (input.consentMode === 'import_attested' && att) {
          eventValues.push({
            org_id: ctx.orgId,
            contact_point_id: item.cpId,
            topic_id: topic.id,
            action: 'opt_in',
            basis: 'import_attested',
            source: sourceTag,
            evidence: JSON.stringify({
              channel: 'csv_import',
              attestedBasis: item.rowBasis ?? att.basis,
              attestedOrigin: att.source,
              consentedAt: new Date(att.consentedAt).toISOString(),
              consentTextVersion: attConsentVersion,
              legalConfirmed: true,
              importedBy: actorUserId,
            }),
            occurred_at: ctx.now,
          });
          pendingSubs.push({
            contactPointId: item.cpId,
            topicId: topic.id,
            status: 'subscribed',
          });
          subscribedCount += 1;
        } else {
          eventValues.push({
            org_id: ctx.orgId,
            contact_point_id: item.cpId,
            topic_id: topic.id,
            action: 'opt_in',
            basis: 'double_opt_in',
            source: sourceTag,
            evidence: JSON.stringify({
              consentTextVersion: 'v1',
              channel: 'import_double_opt_in',
              ...(item.rowBasis ? { declaredBasis: item.rowBasis } : {}),
              importedBy: actorUserId,
            }),
            occurred_at: ctx.now,
          });
          pendingSubs.push({
            contactPointId: item.cpId,
            topicId: topic.id,
            status: 'pending',
          });
          mailBatch.push({
            stream: 'transactional',
            source: 'email.import.commit',
            sourceId: topic.id,
            templateKey: 'email.signup_confirm',
            to: item.emailNorm,
            subject: `[${tenant!.name}] Xác nhận đăng ký nhận email: ${topic.name}`,
            payload: {
              contactPointId: item.cpId,
              topicId: topic.id,
              orgName: tenant!.name,
              topicName: topic.name,
              preferenceText: topic.preference_text,
              source: sourceTag,
              consentTextVersion: 'v1',
            },
            status: 'queued',
          });
          pendingConfirmCount += 1;
        }
      }

      if (partyValues.length > 0) {
        // Pre-generated party.id avoids RETURNING under #1280 party_link_new RLS.
        await ctx.trx.insertInto('ludy_kernel.party').values(partyValues).execute();
      }
      if (cpValues.length > 0) {
        await ctx.trx.insertInto('ludy_kernel.contact_point').values(cpValues).execute();
      }

      let eventIdByCp: Map<string, string> | null = null;
      if (eventValues.length > 0) {
        const insertedEvents = await ctx.trx
          .insertInto('ludy_email.consent_event')
          .values(eventValues)
          .returning(['id', 'contact_point_id'])
          .execute();
        eventIdByCp = new Map(insertedEvents.map((ev) => [ev.contact_point_id, ev.id]));
        const subValues = pendingSubs.map((sub) => ({
          org_id: ctx.orgId,
          id: randomUUID(),
          contact_point_id: sub.contactPointId,
          topic_id: sub.topicId,
          status: sub.status,
          latest_event_id: eventIdByCp!.get(sub.contactPointId)!,
          created_at: ctx.now,
          updated_at: ctx.now,
        }));
        await ctx.trx
          .insertInto('ludy_email.subscription')
          .values(subValues)
          .onConflict((oc) =>
            oc.columns(['org_id', 'contact_point_id', 'topic_id']).doUpdateSet((eb) => ({
              status: eb.ref('excluded.status'),
              latest_event_id: eb.ref('excluded.latest_event_id'),
              updated_at: eb.ref('excluded.updated_at'),
            })),
          )
          .execute();
      }
      if (mailBatch.length > 0) {
        if (eventIdByCp) {
          for (const msg of mailBatch) {
            const payload = msg.payload as Record<string, unknown>;
            const cpId = typeof payload.contactPointId === 'string' ? payload.contactPointId : '';
            const consentEventId = eventIdByCp.get(cpId);
            if (consentEventId) msg.sourceId = consentEventId;
          }
        }
        await batchCreateMailMessages(ctx, mailBatch);
      }
    }

    ctx.audit({
      topicId: topic?.id ?? null,
      consentMode: input.consentMode,
      createdContacts,
      updatedContacts,
      contactOnlyCount,
      subscribedCount,
      pendingConfirmCount,
      skippedSuppressed,
    });
    return {
      createdContacts,
      updatedContacts,
      contactOnlyCount,
      subscribedCount,
      pendingConfirmCount,
      skippedSuppressed,
      skippedInvalid,
      skippedDuplicate,
      skippedExistingParty,
    };
  },
});

// ---------------------------------------------------------------------------
// 5. Internal system commands for double opt-in tokens & direct signup mail
// ---------------------------------------------------------------------------
export const emailOptInTokenIssue = defineCommand({
  name: 'email.opt_in_token.issue',
  input: z.strictObject({
    contactPointId: zId,
    topicId: zId,
    messageId: zId.optional(),
    expectedEventId: zId.optional(),
    wrapKey: z.string().regex(/^[a-p]{64}$/),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  sealedInput: ['wrapKey'],
  writes: [tableWrite(emailManifest.tables, 'ludy_email', 'opt_in_token', ['org_id', 'contact_point_id', 'topic_id', 'consent_event_id', 'mail_id', 'to_hash', 'token_sha256', 'source', 'consent_text_version', 'expires_at'])],
  handler: async (ctx, input): Promise<{ sealedToken: string }> => {
    const lockedCp = await ctx.trx
      .selectFrom('ludy_kernel.contact_point')
      .select(['id', 'value_norm'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.contactPointId)
      .where('erased_at', 'is', null)
      .forUpdate()
      .executeTakeFirst();
    if (!lockedCp || !lockedCp.value_norm) {
      throw new DomainError('CONTACT_POINT_NOT_FOUND', 404, 'Không tìm thấy điểm liên hệ hoặc đã bị xóa theo PDPL');
    }
    const emailHash = await mailAddressHash(ctx, lockedCp.value_norm);
    const latestEvent = await ctx.trx
      .selectFrom('ludy_email.consent_event')
      .select(['id', 'action', 'basis', 'source'])
      .where('org_id', '=', ctx.orgId)
      .where('contact_point_id', '=', input.contactPointId)
      .where('topic_id', '=', input.topicId)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst();
    let expectedEventId = input.expectedEventId ?? null;
    if (input.messageId) {
      const mailRow = await ctx.trx
        .selectFrom('ludy_kernel.mail_message as m1')
        .select([
          'm1.id',
          'm1.source',
          'm1.source_id',
          'm1.template_key',
          'm1.to_address',
          'm1.to_hash',
          sql<string | null>`m1.payload->>'contactPointId'`.as('payload_cp_id'),
          sql<string | null>`m1.payload->>'topicId'`.as('payload_topic_id'),
          sql<string | null>`(
            SELECT ce.id::text
              FROM ludy_email.consent_event ce
             WHERE ce.org_id = m1.org_id
               AND ce.contact_point_id = ${input.contactPointId}::uuid
               AND ce.topic_id = ${input.topicId}::uuid
               AND ce.id = m1.source_id
             LIMIT 1
          )`.as('source_consent_event_id'),
        ])
        .where('m1.org_id', '=', ctx.orgId)
        .where('m1.id', '=', input.messageId)
        .executeTakeFirst();
      const normalizedMailTo = mailRow?.to_address?.trim().toLowerCase() ?? null;
      const normalizedCpEmail = lockedCp.value_norm.trim().toLowerCase();
      if (
        !mailRow ||
        (mailRow.source !== 'email.import.commit' &&
          mailRow.source !== 'email.contact.invite' &&
          mailRow.source !== 'email.api_v1.doi' &&
          mailRow.source !== 'email.landing_page.doi') ||
        mailRow.template_key !== 'email.signup_confirm' ||
        mailRow.to_hash !== emailHash ||
        normalizedMailTo !== normalizedCpEmail ||
        mailRow.payload_cp_id !== input.contactPointId ||
        mailRow.payload_topic_id !== input.topicId
      ) {
        throw new DomainError('OPT_IN_SUPERSEDED', 409, 'Yêu cầu xác nhận đã hết hiệu lực hoặc bị thay thế');
      }
      if (mailRow.source_consent_event_id) {
        if (expectedEventId && expectedEventId !== mailRow.source_consent_event_id) {
          throw new DomainError('OPT_IN_SUPERSEDED', 409, 'Yêu cầu xác nhận đã hết hiệu lực hoặc bị thay thế');
        }
        expectedEventId = mailRow.source_consent_event_id;
      } else {
        const legacyCheck = await ctx.trx
          .selectFrom('ludy_kernel.mail_message as m1')
          .select([
            sql<number>`(
              SELECT pg_catalog.count(*)::int
                FROM ludy_email.consent_event ce
               WHERE ce.org_id = ${ctx.orgId}::uuid
                 AND ce.contact_point_id = ${input.contactPointId}::uuid
                 AND ce.topic_id = ${input.topicId}::uuid
                 AND ce.action = 'opt_in'
                 AND ce.basis = 'double_opt_in'
            )`.as('total_doi_count'),
            sql<number>`(
              SELECT pg_catalog.count(*)::int
                FROM ludy_email.consent_event ce
               WHERE ce.org_id = ${ctx.orgId}::uuid
                 AND ce.contact_point_id = ${input.contactPointId}::uuid
                 AND ce.topic_id = ${input.topicId}::uuid
                 AND ce.action = 'opt_in'
                 AND ce.basis = 'double_opt_in'
                 AND NOT EXISTS (
                   SELECT 1
                     FROM ludy_email.consent_event stop_ce
                    WHERE stop_ce.org_id = ce.org_id
                      AND stop_ce.contact_point_id = ce.contact_point_id
                      AND stop_ce.topic_id = ce.topic_id
                      AND (
                        stop_ce.action IN ('opt_out', 'confirm')
                        OR (stop_ce.action = 'opt_in' AND stop_ce.basis <> 'double_opt_in')
                      )
                      AND (stop_ce.created_at, stop_ce.id) > (ce.created_at, ce.id)
                 )
            )`.as('unambiguous_doi_count'),
            sql<boolean>`EXISTS (
              SELECT 1
                FROM ludy_kernel.mail_message m2
               WHERE m2.org_id = m1.org_id
                 AND m2.to_hash = m1.to_hash
                 AND m2.source = 'email.import.commit'
                 AND m2.template_key = 'email.signup_confirm'
                 AND m2.payload->>'contactPointId' = ${input.contactPointId}
                 AND m2.payload->>'topicId' = ${input.topicId}
                 AND (m2.created_at, m2.id) > (m1.created_at, m1.id)
            )`.as('has_newer'),
          ])
          .where('m1.org_id', '=', ctx.orgId)
          .where('m1.id', '=', mailRow.id)
          .executeTakeFirst();
        if (
          !legacyCheck ||
          mailRow.source_id !== input.topicId ||
          Number(legacyCheck.total_doi_count) !== 1 ||
          Number(legacyCheck.unambiguous_doi_count) !== 1 ||
          legacyCheck.has_newer ||
          !latestEvent?.source.startsWith('import:')
        ) {
          throw new DomainError('OPT_IN_SUPERSEDED', 409, 'Yêu cầu xác nhận đã hết hiệu lực hoặc bị thay thế');
        }
      }
    }
    if (
      !latestEvent ||
      latestEvent.action !== 'opt_in' ||
      latestEvent.basis !== 'double_opt_in' ||
      (expectedEventId && latestEvent.id !== expectedEventId)
    ) {
      throw new DomainError('OPT_IN_SUPERSEDED', 409, 'Yêu cầu xác nhận đã hết hiệu lực hoặc bị thay thế');
    }
    const rawToken = randomBytes(32).toString('base64url');
    const tokenHash = createHash('sha256').update(rawToken).digest('hex');
    const expiresAt = new Date(ctx.now.getTime() + EMAIL_OPT_IN_TOKEN_TTL_DAYS * 86_400_000);
    await sql`
      SELECT pg_catalog.set_config('ludy_email.opt_in_mail_id', ${input.messageId ?? ''}, true)
    `.execute(ctx.trx);
    try {
      await sql`
        SELECT ludy_email.opt_in_token_put(${input.contactPointId}::uuid, ${input.topicId}::uuid, ${tokenHash}, ${expiresAt})
      `.execute(ctx.trx);
    } catch (error: unknown) {
      const err = error as { message?: string };
      if (err.message?.includes('OPT_IN_SUPERSEDED')) {
        throw new DomainError('OPT_IN_SUPERSEDED', 409, 'Yêu cầu xác nhận đã hết hiệu lực hoặc bị thay thế');
      }
      throw error;
    }
    const aad = `email.opt_in_token:${input.contactPointId}:${input.topicId}`;
    ctx.audit({ contactPointId: input.contactPointId, topicId: input.topicId });
    return { sealedToken: sealEphemeralOptInToken(rawToken, input.wrapKey, aad) };
  },
});

// Records HTTP delivery outcome for synchronous hosted-form confirmation mails inserted with status = 'sending'
// (source = 'email.signup.confirm', template_key = 'email.signup_direct_confirm'). Queued CSV import mails use
// source = 'email.import.commit', status = 'queued', and template_key = 'email.signup_confirm' via kernel.mail.queue.record.
export const emailSignupRecordConfirmMail = defineCommand({
  name: 'email.signup.record_confirm_mail',
  input: z.strictObject({
    messageId: zId,
    outcome: z.enum(['sent', 'failed']),
    errorCode: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{0,63}$/)
      .optional(),
    provider: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,31}$/)
      .optional(),
    providerMessageId: z.string().min(1).max(255).optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  writes: [tableWrite(kernelManifest.tables, 'ludy_kernel', 'mail_message', ['status', 'attempts', 'error_code', 'sent_at', 'provider', 'provider_message_id', 'updated_at'])],
  handler: async (ctx, input) => {
    const row = await ctx.trx
      .selectFrom('ludy_kernel.mail_message')
      .select(['id', 'attempts'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.messageId)
      .where('source', '=', 'email.signup.confirm')
      .where('status', '=', 'sending')
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy thư xác nhận đang gửi');
    await ctx.trx
      .updateTable('ludy_kernel.mail_message')
      .set({
        status: input.outcome,
        attempts: row.attempts + 1,
        error_code: input.outcome === 'failed' ? (input.errorCode ?? 'SEND_FAILED') : null,
        sent_at: input.outcome === 'sent' ? ctx.now : null,
        ...(input.provider ? { provider: input.provider } : {}),
        ...(input.outcome === 'sent' && input.providerMessageId ? { provider_message_id: input.providerMessageId } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();
    ctx.audit({ messageId: row.id, outcome: input.outcome });
    return { messageId: row.id, status: input.outcome };
  },
});

export const emailSubscriptionOptOut = defineCommand({
  name: 'email.subscription.opt_out',
  input: z.strictObject({
    contactPointId: zId,
    topicId: zId,
    mailId: zId,
    source: z.enum(['unsubscribe:mailto', 'unsubscribe:one_click', 'unsubscribe:all', 'unsubscribe:preferences']).default('unsubscribe:mailto'),
    unsubscribeAll: z.boolean().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'consent_event', ['org_id', 'contact_point_id', 'topic_id', 'action', 'basis', 'source', 'evidence', 'occurred_at']),
    tableWrite(emailManifest.tables, 'ludy_email', 'subscription', ['org_id', 'contact_point_id', 'topic_id', 'status', 'latest_event_id', 'created_at', 'updated_at']),
    tableWrite(emailManifest.tables, 'ludy_email', 'opt_in_token', ['consumed_at']),
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'mail_suppression', ['org_id', 'to_hash', 'scope', 'reason', 'source_message_id']),
    EMAIL_WEBHOOK_DELIVERY_ENQUEUE_WRITE,
  ],
  handler: async (ctx, input): Promise<{ topicId: string; status: EmailSubscriptionStatus; changed: boolean }> => {
    const cp = await ctx.trx
      .selectFrom('ludy_kernel.contact_point')
      .select(['id', 'kind', 'value_norm', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.contactPointId)
      .forUpdate()
      .executeTakeFirst();
    if (!cp || cp.erased_at !== null || cp.kind !== 'email' || !cp.value_norm) {
      throw new DomainError('CONTACT_POINT_NOT_FOUND', 404, 'Không tìm thấy điểm liên hệ hoặc đã bị xóa theo PDPL');
    }
    const topic = await ctx.trx
      .selectFrom('ludy_email.topic')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.topicId)
      .executeTakeFirst();
    if (!topic) throw new DomainError('TOPIC_NOT_FOUND', 404, 'Không tìm thấy chủ đề email');

    const toHash = await mailAddressHash(ctx, cp.value_norm);
    const mailMsg = await ctx.trx
      .selectFrom('ludy_kernel.mail_message')
      .select(['id', 'stream', 'to_hash', 'payload'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.mailId)
      .executeTakeFirst();
    const mailPayload =
      mailMsg?.payload && typeof mailMsg.payload === 'object' && !Array.isArray(mailMsg.payload)
        ? (mailMsg.payload as Record<string, unknown>)
        : null;
    if (
      !mailMsg ||
      mailMsg.stream !== 'marketing' ||
      mailMsg.to_hash !== toHash ||
      typeof mailPayload?.contactPointId !== 'string' ||
      mailPayload.contactPointId !== cp.id ||
      typeof mailPayload?.topicId !== 'string' ||
      mailPayload.topicId !== topic.id
    ) {
      throw new DomainError('MAIL_NOT_FOUND', 404, 'Không tìm thấy thư tiếp thị hợp lệ cho điểm liên hệ này');
    }

    const basis: EmailConsentBasis = input.source === 'unsubscribe:all' || input.source === 'unsubscribe:preferences' ? 'form' : 'api';
    let changed = false;
    const currentSub = await ctx.trx
      .selectFrom('ludy_email.subscription')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('contact_point_id', '=', cp.id)
      .where('topic_id', '=', topic.id)
      .forUpdate()
      .executeTakeFirst();
    if (!currentSub || currentSub.status !== 'unsubscribed') {
      await appendConsentAndSyncSubscription(ctx, {
        contactPointId: cp.id,
        topicId: topic.id,
        action: 'opt_out',
        basis,
        source: input.source,
        evidence: { mailId: input.mailId },
      });
      changed = true;
    }

    if (input.unsubscribeAll) {
      const otherSubs = await ctx.trx
        .selectFrom('ludy_email.subscription')
        .select(['topic_id'])
        .where('org_id', '=', ctx.orgId)
        .where('contact_point_id', '=', cp.id)
        .where('topic_id', '!=', topic.id)
        .where('status', '!=', 'unsubscribed')
        .orderBy('topic_id')
        .forUpdate()
        .execute();
      for (const other of otherSubs) {
        await appendConsentAndSyncSubscription(ctx, {
          contactPointId: cp.id,
          topicId: other.topic_id,
          action: 'opt_out',
          basis,
          source: input.source,
          evidence: { mailId: input.mailId },
        });
        changed = true;
      }
      await ctx.trx
        .insertInto('ludy_kernel.mail_suppression')
        .values({
          org_id: ctx.orgId,
          to_hash: toHash,
          scope: 'marketing',
          reason: 'unsubscribe_all',
          source_message_id: input.mailId,
        })
        .onConflict((oc) => oc.columns(['org_id', 'to_hash', 'scope']).where('lifted_at', 'is', null).doNothing())
        .execute();
    }

    const unsubscribeAll = Boolean(input.unsubscribeAll);
    ctx.audit({ contactPointId: cp.id, topicId: topic.id, source: input.source, changed, unsubscribeAll });
    return { topicId: topic.id, status: 'unsubscribed', changed };
  },
});

export const emailUnsubscribeTokenRevoke = defineCommand({
  name: 'email.unsubscribe_token.revoke',
  input: z.strictObject({
    tokenSha256: z.string().regex(/^[0-9a-f]{64}$/),
    contactPointId: zId.optional(),
    mailId: zId.optional(),
    reason: z.string().trim().min(1).max(200).optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'unsubscribe_revocation', [
      'org_id',
      'token_sha256',
      'contact_point_id',
      'mail_id',
      'reason',
      'revoked_by',
    ]),
  ],
  handler: async (ctx, input): Promise<{ revoked: true }> => {
    const reason = sanitizeContactText(input.reason, 200) || 'manual';
    try {
      await sql`
        SELECT ludy_email.unsubscribe_token_revoke(
          ${input.tokenSha256},
          ${input.contactPointId ?? null}::uuid,
          ${input.mailId ?? null}::uuid,
          ${reason}
        )
      `.execute(ctx.trx);
    } catch (error) {
      const code = (error as { code?: string; message?: string })?.message;
      if (code === 'CONTACT_POINT_NOT_FOUND') throw new DomainError('CONTACT_POINT_NOT_FOUND', 404, 'Không tìm thấy điểm liên hệ');
      if (code === 'MAIL_NOT_FOUND') throw new DomainError('MAIL_NOT_FOUND', 404, 'Không tìm thấy thư');
      throw error;
    }
    const contactPointId = input.contactPointId ?? null;
    const mailId = input.mailId ?? null;
    ctx.audit({ contactPointId, mailId });
    return { revoked: true };
  },
});

// ---------------------------------------------------------------------------
// 7. Chat opt-out & double opt-in invite from Hộp thư / Dy (#8187)
// ---------------------------------------------------------------------------
async function assertPartyChatMessage(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  partyId: string,
  messageId: string,
): Promise<void> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.conversation_message as m')
    .innerJoin('ludy_kernel.conversation as c', (j) =>
      j.onRef('c.org_id', '=', 'm.org_id').onRef('c.id', '=', 'm.conversation_id'),
    )
    .select(['m.id'])
    .where('m.org_id', '=', ctx.orgId)
    .where('m.id', '=', messageId)
    .where('m.direction', '=', 'in')
    .where('m.author_kind', '=', 'contact')
    .where('m.platform_removed_at', 'is', null)
    .where('c.party_id', '=', partyId)
    .executeTakeFirst();
  if (!row) {
    throw new DomainError('MESSAGE_NOT_FOUND', 404, 'Không tìm thấy tin nhắn đến hợp lệ của liên hệ này');
  }
}

export async function performChatOptOut(
  ctx: CommandContext,
  input: { partyId: string; topicId?: string | undefined; messageId?: string | undefined; mcpMode: boolean },
): Promise<EmailContactOptOutResult> {
  const party = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', 'email', 'duplicate_of', 'erased_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', input.partyId)
    .forShare()
    .executeTakeFirst();
  if (!party || party.duplicate_of !== null || party.erased_at !== null) {
    throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ này');
  }

  if (input.mcpMode && !input.messageId) {
    throw new DomainError('MESSAGE_REQUIRED', 422, 'Cần trích dẫn mã tin nhắn đến của khách khi ghi nhận ngừng gửi email');
  }
  if (input.messageId) {
    await assertPartyChatMessage(ctx, party.id, input.messageId);
  }

  if (input.topicId) {
    const topic = await ctx.trx
      .selectFrom('ludy_email.topic')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.topicId)
      .executeTakeFirst();
    if (!topic) {
      throw new DomainError('TOPIC_NOT_FOUND', 404, 'Không tìm thấy chủ đề email');
    }
  }

  const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
  const partyEmailNorm = party.email ? normalizeContactEmail(party.email) : null;

  const cps = await ctx.trx
    .selectFrom('ludy_kernel.contact_point')
    .select(['id', 'value_norm'])
    .where('org_id', '=', ctx.orgId)
    .where('party_id', '=', party.id)
    .where('kind', '=', 'email')
    .where('erased_at', 'is', null)
    .where('value_norm', 'is not', null)
    .orderBy('id', 'asc')
    .forUpdate()
    .execute();

  const cpIds = cps.map((c) => c.id);
  if (cpIds.length === 0 && !partyEmailNorm) {
    throw new DomainError('EMAIL_CONTACT_NO_ADDRESS', 422, 'Liên hệ này chưa có địa chỉ email');
  }

  // In MCP mode, mcp_engage_write cannot INSERT into ludy_kernel.contact_point; for an all-topics chat opt-out,
  // chat_opt_out_suppress below still hashes party.email into mail_suppression so the customer's refusal is honored.
  if (!input.mcpMode && cpIds.length === 0 && partyEmailNorm) {
    const createdCp = await ctx.trx
      .insertInto('ludy_kernel.contact_point')
      .values({
        org_id: ctx.orgId,
        party_id: party.id,
        kind: 'email',
        value_norm: partyEmailNorm,
        source_trust: 'user',
        created_by: actorUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    cpIds.push(createdCp.id);
  }

  let fallbackTopicId: string | null = null;
  if (!input.topicId) {
    const defTopic = await ctx.trx
      .selectFrom('ludy_email.topic')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('archived_at', 'is', null)
      .orderBy('is_default', 'desc')
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(1)
      .executeTakeFirst();
    fallbackTopicId = defTopic?.id ?? null;
  }

  const evidence: Record<string, unknown> = {
    channel: 'chat',
    ...(input.messageId ? { messageId: input.messageId } : {}),
    recordedBy: actorUserId,
  };

  let unsubscribedCount = 0;
  for (const cpId of cpIds) {
    let targetTopicIds: string[];
    if (input.topicId) {
      targetTopicIds = [input.topicId];
    } else {
      const existingSubs = await ctx.trx
        .selectFrom('ludy_email.subscription')
        .select(['topic_id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('contact_point_id', '=', cpId)
        .orderBy('topic_id', 'asc')
        .forUpdate()
        .execute();
      const activeIds = existingSubs.filter((s) => s.status !== 'unsubscribed').map((s) => s.topic_id);
      if (activeIds.length > 0) {
        targetTopicIds = activeIds;
      } else if (fallbackTopicId) {
        targetTopicIds = [fallbackTopicId];
      } else {
        targetTopicIds = [];
      }
    }

    for (const tid of targetTopicIds) {
      await appendConsentAndSyncSubscription(ctx, {
        contactPointId: cpId,
        topicId: tid,
        action: 'opt_out',
        basis: 'api',
        source: 'chat:opt_out',
        evidence,
      });
      unsubscribedCount += 1;
    }
  }

  let suppressedCount = 0;
  if (!input.topicId) {
    // Durable org-wide marketing opt-out: `mail_suppression (scope = 'marketing', reason = 'unsubscribe_all')`
    // blocks future marketing sends, `email.contact.create`, `email.contact.invite`, `email.welcome.enqueue`,
    // and single-opt-in `signup_form_submit` (20270524040000); only recipient double opt-in confirmation self-lifts it.
    const { rows } = await sql<{ n: number }>`
      SELECT ludy_email.chat_opt_out_suppress(${party.id}::uuid, ${input.messageId ?? null}::uuid) AS n
    `.execute(ctx.trx);
    suppressedCount = Number(rows[0]?.n ?? 0);
  }

  const scope = input.topicId ? ('topic' as const) : ('all' as const);
  ctx.audit({
    partyId: party.id,
    scope,
    topicId: input.topicId ?? null,
    ...(input.messageId ? { messageId: input.messageId } : {}),
    unsubscribedCount,
    suppressedCount,
  });

  return {
    partyId: party.id,
    scope,
    topicId: input.topicId ?? null,
    unsubscribedCount,
    suppressedCount,
  };
}

export const emailContactOptOut = defineCommand({
  name: 'email.contact.opt_out',
  input: zEmailContactOptOutCall.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  writes: [
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'contact_point', ['org_id', 'party_id', 'kind', 'value_norm', 'source_trust', 'created_by', 'created_at', 'updated_at']),
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'mail_suppression', ['org_id', 'to_hash', 'scope', 'reason', 'last_unsubscribed_at']),
    tableWrite(emailManifest.tables, 'ludy_email', 'consent_event', ['org_id', 'contact_point_id', 'topic_id', 'action', 'basis', 'source', 'evidence', 'occurred_at']),
    tableWrite(emailManifest.tables, 'ludy_email', 'subscription', ['org_id', 'contact_point_id', 'topic_id', 'status', 'latest_event_id', 'created_at', 'updated_at']),
    tableWrite(emailManifest.tables, 'ludy_email', 'opt_in_token', ['consumed_at']),
    EMAIL_WEBHOOK_DELIVERY_ENQUEUE_WRITE,
  ],
  target: (input) => ({ type: 'kernel.party', id: input.partyId }),
  handler: (ctx, input): Promise<EmailContactOptOutResult> =>
    performChatOptOut(ctx, { partyId: input.partyId, topicId: input.topicId, messageId: input.messageId, mcpMode: false }),
});

export const emailContactInvite = defineCommand({
  name: 'email.contact.invite',
  input: zEmailContactInviteCall.omit({ idempotencyKey: true }),
  risk: 'R2',
  sideEffect: 'external',
  access: MEMBERS,
  writes: [
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'contact_point', ['org_id', 'party_id', 'kind', 'value_norm', 'source_trust', 'created_by', 'created_at', 'updated_at']),
    tableWrite(emailManifest.tables, 'ludy_email', 'consent_event', ['org_id', 'contact_point_id', 'topic_id', 'action', 'basis', 'source', 'evidence', 'occurred_at']),
    tableWrite(emailManifest.tables, 'ludy_email', 'subscription', ['org_id', 'contact_point_id', 'topic_id', 'status', 'latest_event_id', 'created_at', 'updated_at']),
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'mail_message', [
      'org_id',
      'id',
      'stream',
      'source',
      'source_id',
      'template_key',
      'to_address',
      'to_hash',
      'subject',
      'payload',
      'message_id_header',
      'status',
      'error_code',
      'created_by',
    ]),
  ],
  target: (input) => ({ type: 'kernel.party', id: input.partyId }),
  handler: async (ctx, input): Promise<EmailContactInviteResult> => {
    const party = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'email', 'duplicate_of', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.partyId)
      .executeTakeFirst();
    if (!party || party.duplicate_of !== null || party.erased_at !== null) {
      throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ này');
    }

    if (input.messageId) {
      await assertPartyChatMessage(ctx, party.id, input.messageId);
    }

    const topic = await ctx.trx
      .selectFrom('ludy_email.topic')
      .select(['id', 'name', 'preference_text', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.topicId)
      .executeTakeFirst();
    if (!topic || topic.archived_at !== null) {
      throw new DomainError('TOPIC_NOT_FOUND', 404, 'Không tìm thấy chủ đề email đang hoạt động');
    }

    const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
    let cp = await ctx.trx
      .selectFrom('ludy_kernel.contact_point')
      .select(['id', 'value_norm'])
      .where('org_id', '=', ctx.orgId)
      .where('party_id', '=', party.id)
      .where('kind', '=', 'email')
      .where('erased_at', 'is', null)
      .where('value_norm', 'is not', null)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(1)
      .forUpdate()
      .executeTakeFirst();

    if (!cp) {
      const partyEmailNorm = party.email ? normalizeContactEmail(party.email) : null;
      if (!partyEmailNorm) {
        throw new DomainError('EMAIL_CONTACT_NO_ADDRESS', 422, 'Liên hệ này chưa có địa chỉ email để gửi lời mời xác nhận');
      }
      cp = await ctx.trx
        .insertInto('ludy_kernel.contact_point')
        .values({
          org_id: ctx.orgId,
          party_id: party.id,
          kind: 'email',
          value_norm: partyEmailNorm,
          source_trust: 'user',
          created_by: actorUserId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning(['id', 'value_norm'])
        .executeTakeFirstOrThrow();
    }

    const email = cp.value_norm!;
    const toHash = await mailAddressHash(ctx, email);
    const bucket = parseInt(toHash.slice(0, 2), 16) & 31;
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_kernel.mail_suppression:${ctx.orgId}:b${bucket}`}, 0))`.execute(ctx.trx);

    const activeSup = await ctx.trx
      .selectFrom('ludy_kernel.mail_suppression')
      .select(['scope', 'reason'])
      .where('org_id', '=', ctx.orgId)
      .where('to_hash', '=', toHash)
      // A follow-up email stop (scope `followup`, #12178) is no bar to a marketing invitation (#12195).
      .where('scope', '<>', 'followup')
      .where('lifted_at', 'is', null)
      .execute();

    if (activeSup.length > 0) {
      ctx.audit({
        partyId: party.id,
        contactPointId: cp.id,
        topicId: topic.id,
        ...(input.messageId ? { messageId: input.messageId } : {}),
        status: 'suppressed',
        queued: false,
      });
      return { partyId: party.id, contactPointId: cp.id, topicId: topic.id, status: 'suppressed', queued: false };
    }

    const currentSub = await ctx.trx
      .selectFrom('ludy_email.subscription')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('contact_point_id', '=', cp.id)
      .where('topic_id', '=', topic.id)
      .forUpdate()
      .executeTakeFirst();

    if (currentSub?.status === 'subscribed') {
      ctx.audit({
        partyId: party.id,
        contactPointId: cp.id,
        topicId: topic.id,
        ...(input.messageId ? { messageId: input.messageId } : {}),
        status: 'already_subscribed',
        queued: false,
      });
      return { partyId: party.id, contactPointId: cp.id, topicId: topic.id, status: 'already_subscribed', queued: false };
    }

    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select('name')
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    const orgName = tenant?.name ?? 'Ludy';

    const evidence: Record<string, unknown> = {
      channel: 'chat',
      consentTextVersion: 'v1',
      ...(input.messageId ? { messageId: input.messageId } : {}),
      recordedBy: actorUserId,
    };

    const { eventId } = await appendConsentAndSyncSubscription(ctx, {
      contactPointId: cp.id,
      topicId: topic.id,
      action: 'opt_in',
      basis: 'double_opt_in',
      source: 'chat:invite',
      evidence,
    });

    const subject = `[${oneLine(orgName, 200)}] Xác nhận đăng ký nhận email: ${oneLine(topic.name, 120)}`;
    const mailRecords = await batchCreateMailMessages(ctx, [
      {
        stream: 'transactional',
        source: 'email.contact.invite',
        sourceId: eventId,
        templateKey: 'email.signup_confirm',
        to: email,
        subject,
        status: 'queued',
        payload: {
          contactPointId: cp.id,
          topicId: topic.id,
          orgName,
          topicName: topic.name,
          preferenceText: topic.preference_text,
          source: 'chat:invite',
          consentTextVersion: 'v1',
        },
      },
    ]);

    const queued = mailRecords[0]?.status === 'queued';
    const status = queued ? ('pending' as const) : ('suppressed' as const);
    ctx.audit({
      partyId: party.id,
      contactPointId: cp.id,
      topicId: topic.id,
      ...(input.messageId ? { messageId: input.messageId } : {}),
      status,
      queued,
    });

    return { partyId: party.id, contactPointId: cp.id, topicId: topic.id, status, queued };
  },
});

function isHumanSuppressionActor<T extends Pick<QueryContext, 'actor' | 'agent' | 'memberVy'>>(
  ctx: T,
): ctx is T & { actor: { type: 'user'; userId: string } } {
  return ctx.actor.type === 'user' && !ctx.actor.mcp && !ctx.actor.extension && !ctx.agent && !ctx.memberVy;
}

// ---------------------------------------------------------------------------
// 8. Org Suppression List Manager (#11818): paginated list, manual add, safe R2 removal
// ---------------------------------------------------------------------------
export const emailSuppressionList = defineQuery({
  name: 'email.suppression.list',
  input: zEmailSuppressionListInput,
  access: MANAGERS,
  handler: async (ctx, input): Promise<EmailSuppressionListResult> => {
    if (!isHumanSuppressionActor(ctx)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới xem được danh sách chặn email');
    }
    const { limit, offset } = input;
    let emailHashFilter: string | null = null;
    if (input.email && input.email.trim().length > 0) {
      const normalized = normalizeContactEmail(input.email);
      if (!normalized) {
        return { suppressions: [], total: 0, limit, offset };
      }
      emailHashFilter = await mailAddressHash(ctx, normalized);
    }

    let base = ctx.trx
      .selectFrom('ludy_kernel.mail_suppression as ms')
      .where('ms.org_id', '=', ctx.orgId)
      .where('ms.lifted_at', 'is', null);

    if (input.scope) {
      base = base.where('ms.scope', '=', input.scope);
    }
    if (input.reason) {
      base = base.where('ms.reason', '=', input.reason);
    }
    if (emailHashFilter) {
      base = base.where('ms.to_hash', '=', emailHashFilter);
    }

    const totalRow = await base
      .select(sql<string>`pg_catalog.count(*)::text`.as('total'))
      .executeTakeFirst();
    const total = Number(totalRow?.total ?? '0');

    const rows = await base
      .leftJoin('ludy_kernel.mail_message as m', (j) =>
        j.onRef('m.org_id', '=', 'ms.org_id').onRef('m.id', '=', 'ms.source_message_id'),
      )
      .select([
        'ms.id',
        'ms.to_hash',
        'ms.scope',
        'ms.reason',
        'ms.created_at',
        'ms.last_blocked_at',
        'ms.last_unsubscribed_at',
        'm.to_address',
      ])
      .orderBy('ms.created_at', 'desc')
      .orderBy('ms.id', 'desc')
      .limit(limit)
      .offset(offset)
      .execute();

    const suppressions: EmailSuppressionItem[] = rows.map((row) => {
      const reason = row.reason as EmailSuppressionReason;
      const scope = row.scope as EmailSuppressionScope;
      return {
        id: row.id,
        toHashPrefix: row.to_hash.slice(0, 12),
        maskedEmail: reason === 'erasure' ? null : maskApiRecipientEmail(row.to_address ?? null),
        scope,
        reason,
        createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString(),
        canLift:
          canLiftEmailSuppressionReason(reason) &&
          row.last_blocked_at === null &&
          row.last_unsubscribed_at === null,
      };
    });

    return { suppressions, total, limit, offset };
  },
});

export const emailSuppressionAdd = defineCommand({
  name: 'email.suppression.add',
  input: zEmailSuppressionAddCall.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input): Promise<EmailSuppressionAddResult> => {
    if (!isHumanSuppressionActor(ctx)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới thêm địa chỉ vào danh sách chặn được');
    }
    const emailNorm = normalizeContactEmail(input.email);
    if (!emailNorm || !z.email().max(320).safeParse(emailNorm).success) {
      throw new DomainError('INVALID_EMAIL', 422, 'Địa chỉ email không hợp lệ');
    }
    const res = await ctx.run<{ added: boolean }>('kernel.mail.suppression.add', {
      email: emailNorm,
      scope: input.scope,
    });
    return { added: res.added, scope: input.scope };
  },
});

export const emailSuppressionRemove = defineCommand({
  name: 'email.suppression.remove',
  input: zEmailSuppressionRemoveCall.omit({ idempotencyKey: true }),
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [tableWrite(kernelManifest.tables, 'ludy_kernel', 'mail_suppression', ['lifted_at', 'lifted_by', 'lift_reason'])],
  handler: async (ctx, input): Promise<EmailSuppressionRemoveResult> => {
    if (!isHumanSuppressionActor(ctx)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới bỏ chặn địa chỉ email được');
    }
    const row = await ctx.trx
      .selectFrom('ludy_kernel.mail_suppression')
      .select(['id', 'scope', 'reason', 'lifted_at', 'last_blocked_at', 'last_unsubscribed_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!row || row.lifted_at !== null) {
      throw new DomainError('SUPPRESSION_NOT_FOUND', 404, 'Không tìm thấy mục chặn gửi email đang hoạt động');
    }
    const reason = row.reason as EmailSuppressionReason;
    if (reason === 'complaint') {
      throw new DomainError(
        'MAIL_COMPLAINT_LIFT',
        409,
        'Người nhận đã báo thư là spam; chỉ chính họ xác nhận đăng ký hai bước mới bỏ chặn được',
      );
    }
    if (reason === 'hard_bounce') {
      throw new DomainError(
        'MAIL_HARD_BOUNCE_LIFT',
        409,
        'Địa chỉ bị trả lại vĩnh viễn (hard bounce) không thể bỏ chặn thủ công để bảo vệ uy tín gửi thư',
      );
    }
    if (reason === 'erasure') {
      throw new DomainError(
        'MAIL_ERASURE_LIFT',
        409,
        'Địa chỉ này đã bị xóa theo yêu cầu bảo vệ dữ liệu cá nhân (PDPL) và không thể bỏ chặn',
      );
    }
    // A live manual row can later absorb a spam complaint, hard bounce (last_blocked_at),
    // or unsubscribe_all / chat opt-out (last_unsubscribed_at) via ON CONFLICT DO NOTHING.
    if (row.last_blocked_at !== null) {
      if (row.scope === 'marketing') {
        throw new DomainError(
          'MAIL_COMPLAINT_LIFT',
          409,
          'Người nhận đã báo thư là spam; chỉ chính họ xác nhận đăng ký hai bước mới bỏ chặn được',
        );
      }
      throw new DomainError(
        'MAIL_HARD_BOUNCE_LIFT',
        409,
        'Địa chỉ bị trả lại vĩnh viễn (hard bounce) không thể bỏ chặn thủ công để bảo vệ uy tín gửi thư',
      );
    }
    if (row.last_unsubscribed_at !== null) {
      throw new DomainError(
        'SUPPRESSION_LIFT_FORBIDDEN',
        409,
        'Người nhận đã hủy đăng ký toàn bộ; không thể bỏ chặn thủ công',
      );
    }
    if (!canLiftEmailSuppressionReason(reason)) {
      throw new DomainError(
        'SUPPRESSION_LIFT_FORBIDDEN',
        409,
        'Chỉ được bỏ chặn thủ công với địa chỉ do quản trị viên thêm vào danh sách chặn',
      );
    }
    const liftReason = input.reason.trim();
    await ctx.trx
      .updateTable('ludy_kernel.mail_suppression')
      .set({
        lifted_at: ctx.now,
        lifted_by: ctx.actor.userId,
        lift_reason: liftReason,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .where('lifted_at', 'is', null)
      .execute();
    // Only pure 'manual' suppressions pass canLiftEmailSuppressionReason above.
    ctx.audit({ suppressionId: row.id, scope: row.scope, suppressionReason: 'manual' });
    return {
      id: row.id,
      lifted: true,
      liftedAt: ctx.now.toISOString(),
    };
  },
});

export const consentCommands = [
  emailTopicCreate,
  emailTopicUpdate,
  emailContactCreate,
  emailContactOptOut,
  emailContactInvite,
  emailSubscriptionChange,
  emailSubscriptionOptOut,
  emailUnsubscribeTokenRevoke,
  emailSignupFormCreate,
  emailSignupFormUpdate,
  emailImportCommit,
  emailOptInTokenIssue,
  emailSignupRecordConfirmMail,
  emailSuppressionAdd,
  emailSuppressionRemove,
];

export const consentQueries = [
  emailTopicList,
  emailContactList,
  emailConsentHistory,
  emailSignupFormList,
  emailImportPreview,
  emailSuppressionList,
];
