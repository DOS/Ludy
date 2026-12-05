// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 12C (#6672, S12-3): 1-click candidate recruiting email delivery via Email E1-E4 & Ly draft hooks.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { createMailMessage, kernelManifest } from '@ludy/kernel';
import {
  HR_CANDIDATE_EMAIL_SOURCE,
  HR_CANDIDATE_EMAIL_TEMPLATE,
  HR_INTERVIEW_BOOKING_TOKEN_PATTERN,
  auditValue,
  isMailAddress,
  tableWrite,
  zHrCandidateEmailDraftAudit,
  zHrCandidateEmailDraftReadAsk,
  zHrCandidateEmailList,
  zHrCandidateEmailPayload,
  zHrCandidateEmailSend,
  zHrCandidateEmailSettle,
  type HrCandidateEmailDeliveryView,
  type HrCandidateEmailSendResult,
  type HrCandidateEmailStatus,
  type HrCandidateEmailTemplateKind,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  sha256Hex,
  type QueryContext,
} from '@ludy/kernel-runtime';
import { normalizeCandidateEmail } from '@ludy/l10n-vn';
import { MANAGERS, userOf } from './employees.ts';
import { hrManifest } from './manifest.ts';
import {
  CANDIDATE,
  candidateErased,
  candidateNotFound,
  lockCandidate,
} from './recruiting.ts';
import { extractVerifiedBookingPath } from './recruiting-email-mail.ts';

export const CANDIDATE_EMAIL_DELIVERY = hrManifest.tables.ludy_hr.candidate_email_delivery;

const isoTs = (v: Date | string): string => (typeof v === 'string' ? v : v.toISOString());
const isoTsNullable = (v: Date | string | null): string | null => (v === null ? null : isoTs(v));
const sanitizeNoEmDash = (text: string): string => text.replace(/[\u2013\u2014]/gu, '-');

export interface HrCandidateEmailDraftSource {
  candidateId: string;
  candidateName: string;
  openingTitle: string;
  companyName: string;
  orgSlug: string | null;
  templateKind: HrCandidateEmailTemplateKind;
  includeBookingLink: boolean;
  verifiedBookingPath: string | null;
  careersPath: string | null;
  forbiddenNames: string[];
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

function mapMailStatusToDelivery(
  currentStatus: HrCandidateEmailStatus,
  mail: { status: string; error_code: string | null; sent_at: Date | null; provider_message_id: string | null } | undefined,
  currentFailureReason: string | null,
  currentProviderId: string | null,
  currentSentAt: Date | string | null,
): {
  status: HrCandidateEmailStatus;
  failureReason: string | null;
  providerMessageId: string | null;
  sentAt: Date | string | null;
} {
  if (!mail) {
    return {
      status: currentStatus,
      failureReason: currentFailureReason,
      providerMessageId: currentProviderId,
      sentAt: currentSentAt,
    };
  }
  if (mail.status === 'delivered') {
    return {
      status: 'delivered',
      failureReason: null,
      providerMessageId: mail.provider_message_id ?? currentProviderId,
      sentAt: mail.sent_at ?? currentSentAt,
    };
  }
  if (mail.status === 'sent') {
    return {
      status: 'sent',
      failureReason: null,
      providerMessageId: mail.provider_message_id ?? currentProviderId,
      sentAt: mail.sent_at ?? currentSentAt,
    };
  }
  if (mail.status === 'bounced' || mail.status === 'complained') {
    return {
      status: 'bounced',
      failureReason: mail.error_code ?? currentFailureReason ?? mail.status.toUpperCase(),
      providerMessageId: mail.provider_message_id ?? currentProviderId,
      sentAt: currentSentAt,
    };
  }
  if (mail.status === 'suppressed') {
    return {
      status: 'suppressed',
      failureReason: mail.error_code ?? currentFailureReason ?? 'MAIL_SUPPRESSED',
      providerMessageId: mail.provider_message_id ?? currentProviderId,
      sentAt: currentSentAt,
    };
  }
  if (mail.status === 'failed' || mail.status === 'ambiguous') {
    return {
      status: 'failed',
      failureReason: mail.error_code ?? currentFailureReason ?? mail.status.toUpperCase(),
      providerMessageId: mail.provider_message_id ?? currentProviderId,
      sentAt: currentSentAt,
    };
  }
  return {
    status: currentStatus,
    failureReason: currentFailureReason,
    providerMessageId: mail.provider_message_id ?? currentProviderId,
    sentAt: currentSentAt,
  };
}

async function verifyCandidateBookingPath(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  candidate: { id: string; legal_entity_id: string },
  bookingUrl: string,
  now: Date = new Date(),
): Promise<string> {
  const path = extractVerifiedBookingPath(bookingUrl);
  if (!path) {
    throw new DomainError(
      'HR_CANDIDATE_EMAIL_BOOKING_LINK_INVALID',
      422,
      'Liên kết tự chọn lịch phỏng vấn không hợp lệ hoặc sai định dạng',
    );
  }
  const token = path.slice('/-/interview#'.length);
  if (!HR_INTERVIEW_BOOKING_TOKEN_PATTERN.test(token)) {
    throw new DomainError(
      'HR_CANDIDATE_EMAIL_BOOKING_LINK_INVALID',
      422,
      'Mã liên kết tự chọn lịch phỏng vấn không hợp lệ',
    );
  }
  const tokenHash = sha256Hex(token);
  const activeLink = await ctx.trx
    .selectFrom('ludy_hr.interview_booking_link')
    .select(['id'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', candidate.legal_entity_id)
    .where('candidate_id', '=', candidate.id)
    .where('token_hash', '=', tokenHash)
    .where('status', '=', 'active')
    .where('expires_at', '>', now)
    .executeTakeFirst();
  if (!activeLink) {
    throw new DomainError(
      'HR_CANDIDATE_EMAIL_BOOKING_LINK_INVALID',
      422,
      'Liên kết tự chọn lịch phỏng vấn không tồn tại, đã hết hạn hoặc đã hủy',
    );
  }
  return path;
}

function interpolateEmailText(
  raw: string,
  vars: {
    candidateName: string;
    roleTitle: string;
    companyName: string;
  },
): string {
  return sanitizeNoEmDash(raw)
    .replaceAll('{{candidate_name}}', vars.candidateName)
    .replaceAll('{{role_title}}', vars.roleTitle)
    .replaceAll('{{company_name}}', vars.companyName)
    .trim();
}

function buildBodyPreview(body: string, bookingPath: string | null): string {
  let preview = sanitizeNoEmDash(body);
  if (bookingPath?.startsWith('/-/interview#')) {
    const token = bookingPath.slice('/-/interview#'.length);
    preview = preview.replaceAll(token, '[1-time-link]');
    preview = preview.replaceAll('{{booking_link}}', '/-/interview#[1-time-link]');
  } else if (bookingPath) {
    preview = preview.replaceAll('{{booking_link}}', bookingPath);
  } else {
    preview = preview.replaceAll('{{booking_link}}', '');
  }
  preview = preview.replace(/\/-\/interview#[A-Za-z0-9_-]{32,128}/g, '/-/interview#[1-time-link]');
  return preview.replace(/\n{3,}/g, '\n\n').trim().slice(0, 8000);
}

export const candidateEmailList = defineQuery({
  name: 'hr.recruiting.email.list',
  input: zHrCandidateEmailList,
  access: MANAGERS,
  sensitive: true,
  target: (input) =>
    input.candidateId
      ? { type: 'hr.candidate', id: input.candidateId }
      : input.openingId
        ? { type: 'hr.job_opening', id: input.openingId }
        : null,
  handler: async (ctx, input): Promise<HrCandidateEmailDeliveryView[]> => {
    if (input.candidateId) {
      const candidateExists = await ctx.trx
        .selectFrom('ludy_hr.candidate')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.candidateId)
        .executeTakeFirst();
      if (!candidateExists) throw candidateNotFound();
    }
    let q = ctx.trx
      .selectFrom('ludy_hr.candidate_email_delivery')
      .select([
        'id',
        'legal_entity_id',
        'candidate_id',
        'opening_id',
        'template_kind',
        'recipient_email',
        'subject',
        'body_preview',
        'include_booking_link',
        'outbox_id',
        'provider_message_id',
        'status',
        'failure_reason',
        'sent_by',
        'sent_at',
        'erased_at',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(input.limit);

    if (input.candidateId) {
      q = q.where('candidate_id', '=', input.candidateId);
    }
    if (input.openingId) {
      q = q.where('opening_id', '=', input.openingId);
    }

    const rows = await q.execute();
    const outboxIds = rows.map((r) => r.outbox_id).filter((id): id is string => id !== null);
    const mailRows =
      outboxIds.length > 0
        ? await ctx.trx
            .selectFrom('ludy_kernel.mail_message')
            .select(['id', 'status', 'error_code', 'provider_message_id', 'sent_at'])
            .where('org_id', '=', ctx.orgId)
            .where('id', 'in', outboxIds)
            .execute()
        : [];
    const mailById = new Map(mailRows.map((m) => [m.id, m]));

    return rows.map((r) => {
      const erased = r.erased_at !== null;
      const synced = mapMailStatusToDelivery(
        r.status,
        r.outbox_id ? mailById.get(r.outbox_id) : undefined,
        r.failure_reason,
        r.provider_message_id,
        r.sent_at,
      );
      return {
        id: r.id,
        legalEntityId: r.legal_entity_id,
        candidateId: r.candidate_id,
        openingId: r.opening_id,
        templateKind: r.template_kind,
        recipientEmail: erased ? null : r.recipient_email,
        subject: erased ? null : r.subject,
        bodyPreview: erased ? null : r.body_preview,
        includeBookingLink: r.include_booking_link,
        outboxId: r.outbox_id,
        providerMessageId: erased ? null : synced.providerMessageId,
        status: synced.status,
        failureReason: erased ? null : synced.failureReason,
        sentBy: r.sent_by,
        sentAt: isoTsNullable(synced.sentAt),
        erasedAt: isoTsNullable(r.erased_at),
        createdAt: isoTs(r.created_at),
        updatedAt: isoTs(r.updated_at),
      };
    });
  },
});

export const candidateEmailSend = defineCommand({
  name: 'hr.recruiting.email.send',
  input: zHrCandidateEmailSend,
  risk: 'R2',
  sideEffect: 'external',
  access: MANAGERS,
  target: (input) => ({ type: 'hr.candidate', id: input.candidateId }),
  writes: [
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'mail_message', [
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
    tableWrite(hrManifest.tables, 'ludy_hr', 'candidate_email_delivery', [
      'org_id',
      'legal_entity_id',
      'id',
      'candidate_id',
      'opening_id',
      'template_kind',
      'recipient_email',
      'subject',
      'body_preview',
      'include_booking_link',
      'outbox_id',
      'status',
      'failure_reason',
      'sent_by',
      'sent_at',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrCandidateEmailSendResult> => {
    const actorUserId = userOf(ctx.actor);
    const candidate = await lockCandidate(ctx, input.candidateId);
    if (candidate.erased_at !== null) throw candidateErased();

    const normalizedEmail = normalizeCandidateEmail(candidate.email);
    if (!normalizedEmail || !isMailAddress(normalizedEmail)) {
      throw new DomainError(
        'HR_CANDIDATE_EMAIL_MISSING',
        422,
        'Ứng viên chưa có địa chỉ email hợp lệ để gửi thư',
      );
    }

    if ((input.bookingUrl || input.includeBookingLink) && input.templateKind !== 'interview_invite') {
      throw new DomainError(
        'HR_CANDIDATE_EMAIL_BOOKING_LINK_INVALID',
        422,
        'Chỉ đính kèm liên kết tự chọn lịch khi gửi email mời phỏng vấn',
      );
    }

    const [tenant, legalEntity, opening] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['slug', 'name'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['name'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', candidate.legal_entity_id)
        .executeTakeFirst(),
      candidate.opening_id
        ? ctx.trx
            .selectFrom('ludy_hr.job_opening')
            .select(['id', 'title', 'public_enabled'])
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', candidate.opening_id)
            .executeTakeFirst()
        : Promise.resolve(undefined),
    ]);

    const orgSlug = tenant?.slug;
    if (!orgSlug) {
      throw new DomainError(
        'HR_ORG_SLUG_REQUIRED',
        422,
        'Tổ chức chưa có đường dẫn hợp lệ để gửi email tuyển dụng',
      );
    }

    const companyName = sanitizeNoEmDash((legalEntity?.name || tenant?.name || 'Doanh nghiệp').trim()) || 'Doanh nghiệp';
    const roleTitle = sanitizeNoEmDash(
      opening?.title?.trim() || (input.lang === 'en' ? 'Open position' : 'Vị trí ứng tuyển'),
    );
    const candidateName = sanitizeNoEmDash(candidate.display_name.trim());

    let bookingPath: string | null = null;
    if (input.bookingUrl) {
      bookingPath = await verifyCandidateBookingPath(ctx, candidate, input.bookingUrl, ctx.now);
    } else if (input.includeBookingLink && opening?.public_enabled) {
      bookingPath = `/careers/${encodeURIComponent(orgSlug)}`;
    }
    const effectiveIncludeBookingLink = input.includeBookingLink || bookingPath !== null;

    const cleanSubject = interpolateEmailText(input.subject, {
      candidateName,
      roleTitle,
      companyName,
    }).slice(0, 200);
    const cleanBody = interpolateEmailText(input.body, {
      candidateName,
      roleTitle,
      companyName,
    }).slice(0, 8000);

    if (!cleanSubject || !cleanBody) {
      throw new DomainError(
        'HR_CANDIDATE_EMAIL_EMPTY',
        422,
        'Tiêu đề và nội dung email không được để trống',
      );
    }

    const deliveryId = randomUUID();
    const payload = zHrCandidateEmailPayload.parse({
      orgSlug,
      orgName: companyName,
      candidateId: candidate.id,
      deliveryId,
      templateKind: input.templateKind,
      subject: cleanSubject,
      body: cleanBody,
      bookingPath,
      lang: input.lang,
    });

    const mail = await createMailMessage(ctx, {
      stream: 'transactional',
      source: HR_CANDIDATE_EMAIL_SOURCE,
      sourceId: deliveryId,
      templateKey: HR_CANDIDATE_EMAIL_TEMPLATE,
      to: normalizedEmail,
      subject: cleanSubject,
      payload,
      status: 'queued',
    });

    const suppressed = mail.status === 'suppressed';
    const nextStatus: HrCandidateEmailStatus = suppressed ? 'suppressed' : 'queued';
    const failureReason = suppressed ? 'MAIL_SUPPRESSED' : null;
    const bodyPreview = buildBodyPreview(cleanBody, bookingPath);

    await ctx.trx
      .insertInto('ludy_hr.candidate_email_delivery')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: candidate.legal_entity_id,
        id: deliveryId,
        candidate_id: candidate.id,
        opening_id: candidate.opening_id,
        template_kind: input.templateKind,
        recipient_email: normalizedEmail,
        subject: cleanSubject,
        body_preview: bodyPreview,
        include_booking_link: effectiveIncludeBookingLink,
        outbox_id: mail.id,
        provider_message_id: null,
        status: nextStatus,
        failure_reason: failureReason,
        sent_by: actorUserId,
        sent_at: null,
        created_by: actorUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .execute();

    ctx.audit({
      deliveryId,
      candidateId: candidate.id,
      legalEntityId: candidate.legal_entity_id,
      openingId: candidate.opening_id,
      templateKind: input.templateKind,
      includeBookingLink: effectiveIncludeBookingLink,
      outboxId: mail.id,
      status: nextStatus,
      email: auditValue(CANDIDATE, 'email', candidate.email),
      subject: auditValue(CANDIDATE_EMAIL_DELIVERY, 'subject', input.subject),
    });

    return {
      deliveryId,
      candidateId: candidate.id,
      openingId: candidate.opening_id,
      templateKind: input.templateKind,
      status: nextStatus,
      outboxId: mail.id,
      includeBookingLink: effectiveIncludeBookingLink,
      failureReason,
      sentAt: null,
    };
  },
});

export const candidateEmailSettle = defineCommand({
  name: 'hr.recruiting.email_settle',
  input: zHrCandidateEmailSettle,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ settled: boolean }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ hàng đợi thư mới cập nhật được trạng thái gửi email ứng viên',
      );
    }
    const status: Exclude<HrCandidateEmailStatus, 'queued'> =
      input.outcome === 'sent'
        ? 'sent'
        : input.outcome === 'delivered'
          ? 'delivered'
          : input.outcome === 'bounced'
            ? 'bounced'
            : input.outcome === 'suppressed'
              ? 'suppressed'
              : 'failed';
    const failureReason =
      status === 'sent' || status === 'delivered'
        ? null
        : input.failureReason?.trim() ||
          (status === 'suppressed'
            ? 'MAIL_SUPPRESSED'
            : status === 'bounced'
              ? 'MAIL_BOUNCED'
              : input.outcome === 'ambiguous'
                ? 'OUTCOME_UNKNOWN'
                : 'SEND_FAILED');
    const providerMessageId =
      status === 'sent' || status === 'delivered' ? (input.providerMessageId?.trim() || null) : null;

    const { rows } = await sql<{ settled: boolean }>`
      SELECT ludy_hr.candidate_email_delivery_settle(
        ${ctx.orgId}::uuid,
        ${input.mailId}::uuid,
        ${status}::text,
        ${failureReason}::text,
        ${providerMessageId}::text,
        ${ctx.now}::timestamptz
      ) AS settled
    `.execute(ctx.trx);

    const settled = rows[0]?.settled === true;
    if (settled) {
      ctx.audit({ mailId: input.mailId, status });
    }
    return { settled };
  },
});

export const candidateEmailDraftRead = defineQuery({
  name: 'hr.recruiting.email.draft_read',
  input: zHrCandidateEmailDraftReadAsk,
  access: MANAGERS,
  sensitive: true,
  target: (input) => ({ type: 'hr.candidate', id: input.candidateId }),
  auditDetail: (input) => ({
    template_kind: input.templateKind,
    lang: input.lang,
    include_booking_link: input.includeBookingLink ? 'true' : 'false',
  }),
  handler: async (ctx, input): Promise<HrCandidateEmailDraftSource> => {
    const candidate = await ctx.trx
      .selectFrom('ludy_hr.candidate as c')
      .leftJoin('ludy_hr.job_opening as o', (join) =>
        join.onRef('o.org_id', '=', 'c.org_id').onRef('o.id', '=', 'c.opening_id'),
      )
      .select([
        'c.id',
        'c.legal_entity_id',
        'c.display_name',
        'c.email',
        'c.phone',
        'c.cv_filename',
        'c.erased_at',
        'o.title as opening_title',
        'o.public_enabled as opening_public_enabled',
      ])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.id', '=', input.candidateId)
      .executeTakeFirst();

    if (!candidate) throw candidateNotFound();
    if (candidate.erased_at !== null) throw candidateErased();

    const [aiStatusRows, tenantRow, leRow] = await Promise.all([
      sql<{ ai_stopped: boolean; budget_spent: boolean }>`
        SELECT
          (
            ludy_kernel.global_kill_switch_on('ai')
            OR EXISTS (
              SELECT 1 FROM ludy_kernel.kill_switch k
               WHERE k.org_id = ${ctx.orgId}::uuid
                 AND k.released_at IS NULL
                 AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'hr'))
            )
          ) AS ai_stopped,
          ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'hr', NULL::uuid) AS budget_spent
      `.execute(ctx.trx),
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['slug', 'name'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['name'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', candidate.legal_entity_id)
        .executeTakeFirst(),
    ]);

    const companyName = sanitizeNoEmDash((leRow?.name || tenantRow?.name || 'Doanh nghiệp').trim()) || 'Doanh nghiệp';
    const openingTitle = sanitizeNoEmDash(
      candidate.opening_title?.trim() || (input.lang === 'en' ? 'Open position' : 'Vị trí ứng tuyển'),
    );

    let verifiedBookingPath: string | null = null;
    if (input.bookingUrl && input.templateKind === 'interview_invite') {
      verifiedBookingPath = await verifyCandidateBookingPath(ctx, candidate, input.bookingUrl);
    }

    const forbiddenSet = new Set<string>();
    const addForbidden = (v: string | null | undefined) => {
      const trimmed = v?.trim();
      if (trimmed && trimmed.length >= 2) forbiddenSet.add(trimmed);
    };
    addForbidden(candidate.display_name);
    for (const part of candidate.display_name.trim().split(/\s+/)) {
      if (part.length >= 3) forbiddenSet.add(part);
    }
    addForbidden(candidate.email);
    if (candidate.email) {
      const localPart = candidate.email.split('@')[0]?.trim();
      if (localPart && localPart.length >= 3) forbiddenSet.add(localPart);
    }
    addForbidden(candidate.phone);
    addForbidden(candidate.cv_filename);
    addForbidden(tenantRow?.name);
    addForbidden(leRow?.name);
    addForbidden(candidate.opening_title);

    const careersPath =
      candidate.opening_public_enabled && tenantRow?.slug
        ? `/careers/${encodeURIComponent(tenantRow.slug)}`
        : null;

    return {
      candidateId: candidate.id,
      candidateName: sanitizeNoEmDash(candidate.display_name.trim()),
      openingTitle,
      companyName,
      orgSlug: tenantRow?.slug ?? null,
      templateKind: input.templateKind,
      includeBookingLink: input.includeBookingLink && input.templateKind === 'interview_invite',
      verifiedBookingPath,
      careersPath,
      forbiddenNames: [...forbiddenSet],
      aiStopped: aiStatusRows.rows[0]?.ai_stopped === true,
      aiBudgetSpent: aiStatusRows.rows[0]?.budget_spent === true,
    };
  },
});

export const candidateEmailDraftAudit = defineCommand({
  name: 'hr.recruiting.email.draft_audit',
  input: zHrCandidateEmailDraftAudit,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  target: (input) => ({ type: 'hr.candidate', id: input.candidateId }),
  handler: async (ctx, input): Promise<{ ok: true }> => {
    ctx.audit({
      candidateId: input.candidateId,
      templateKind: input.templateKind,
      lang: input.lang,
      includeBookingLink: input.includeBookingLink,
      aiReason: input.aiReason,
    });
    return { ok: true };
  },
});

export const hrRecruitingEmailCommands = [
  candidateEmailSend,
  candidateEmailSettle,
  candidateEmailDraftAudit,
];

export const hrRecruitingEmailQueries = [
  candidateEmailList,
  candidateEmailDraftRead,
];
