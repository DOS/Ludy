// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 10A (#2539 S10-1): link-only PDPL-safe payslip email notification commands, queries, and Ly AI source.
import { sql } from 'kysely';
import { createMailMessage, kernelManifest, memberProfiles } from '@ludy/kernel';
import {
  HR_PAYSLIP_EMAIL_SOURCE,
  HR_PAYSLIP_EMAIL_TEMPLATE,
  isMailAddress,
  tableWrite,
  zHrPayslipDeliveryAiAudit,
  zHrPayslipDeliveryAiSourceAsk,
  zHrPayslipEmailList,
  zHrPayslipEmailPayload,
  zHrPayslipEmailSend,
  zHrPayslipEmailSettle,
  type HrPayslipEmailDeliveryStatus,
  type HrPayslipEmailDeliverySummary,
  type HrPayslipEmailDeliveryView,
  type HrPayslipEmailListResult,
  type HrPayslipEmailNoticeKind,
  type HrPayslipEmailSendResult,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { MANAGERS, userOf } from './employees.ts';
import { hrManifest } from './manifest.ts';
import { runNotFound } from './payroll-run.ts';
import {
  maskRecipientEmail,
  payslipNotificationSubject,
} from './payslip-email-mail.ts';

const isoTs = (v: Date | string | null): string | null => (v === null ? null : new Date(v).toISOString());

export interface HrPayslipDeliveryAiSource {
  runId: string;
  month: string;
  runStatus: string;
  summary: HrPayslipEmailDeliverySummary;
  rows: Array<{
    alias: string;
    status: 'ready' | HrPayslipEmailDeliveryStatus;
    errorCode: string | null;
  }>;
  forbiddenNames: string[];
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

function summarizeRows(rows: ReadonlyArray<{ status: 'ready' | HrPayslipEmailDeliveryStatus }>): HrPayslipEmailDeliverySummary {
  let readyToSend = 0;
  let queued = 0;
  let sent = 0;
  let failed = 0;
  let skippedNoEmail = 0;
  for (const r of rows) {
    if (r.status === 'ready') readyToSend += 1;
    else if (r.status === 'queued') queued += 1;
    else if (r.status === 'sent') sent += 1;
    else if (r.status === 'failed') failed += 1;
    else if (r.status === 'skipped_no_email') skippedNoEmail += 1;
  }
  return {
    totalEligible: rows.length,
    readyToSend,
    queued,
    sent,
    failed,
    skippedNoEmail,
  };
}

function syncDeliveryStatusFromMail(
  deliveryStatus: HrPayslipEmailDeliveryStatus,
  mail: { status: string; error_code: string | null; sent_at: Date | null; provider_message_id: string | null } | undefined,
): {
  status: HrPayslipEmailDeliveryStatus;
  errorCode: string | null;
  sentAt: Date | null;
  providerMessageId: string | null;
} {
  if (!mail) {
    return { status: deliveryStatus, errorCode: null, sentAt: null, providerMessageId: null };
  }
  if (mail.status === 'sent' || mail.status === 'delivered') {
    return {
      status: 'sent',
      errorCode: null,
      sentAt: mail.sent_at,
      providerMessageId: mail.provider_message_id,
    };
  }
  if (
    mail.status === 'failed' ||
    mail.status === 'bounced' ||
    mail.status === 'complained' ||
    mail.status === 'suppressed' ||
    mail.status === 'ambiguous'
  ) {
    return {
      status: 'failed',
      errorCode:
        mail.error_code ??
        (mail.status === 'suppressed' ? 'MAIL_SUPPRESSED' : mail.status.toUpperCase()),
      sentAt: null,
      providerMessageId: mail.provider_message_id,
    };
  }
  return {
    status: deliveryStatus,
    errorCode: null,
    sentAt: null,
    providerMessageId: mail.provider_message_id,
  };
}

export async function loadPayslipEmailRunState(ctx: QueryContext, runId: string) {
  const payrollRun = await ctx.trx
    .selectFrom('ludy_hr.payroll_run')
    .select(['id', 'legal_entity_id', 'month', 'status'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', runId)
    .executeTakeFirst();
  if (!payrollRun) throw runNotFound();

  const eligibleLines = await ctx.trx
    .selectFrom('ludy_hr.payroll_line as l')
    .innerJoin('ludy_hr.payroll_employee as e', (j) =>
      j.onRef('e.org_id', '=', 'l.org_id').onRef('e.id', '=', 'l.employee_id'),
    )
    .select(['l.employee_id', 'e.display_name', 'e.user_id', 'e.legal_entity_id'])
    .where('l.org_id', '=', ctx.orgId)
    .where('l.run_id', '=', payrollRun.id)
    .where('l.kind', '=', 'pay')
    .where('l.status', '=', 'calculated')
    .where('e.erased_at', 'is', null)
    .orderBy('e.display_name', 'asc')
    .orderBy('e.id', 'asc')
    .execute();

  const deliveries = await ctx.trx
    .selectFrom('ludy_hr.payslip_email_delivery')
    .select([
      'id',
      'legal_entity_id',
      'run_id',
      'employee_id',
      'notice_kind',
      'status',
      'mail_message_id',
      'recipient_hint',
      'provider_message_id',
      'error_code',
      'queued_at',
      'sent_at',
      'failed_at',
      'updated_at',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('run_id', '=', payrollRun.id)
    .execute();

  const mailIds = deliveries.map((d) => d.mail_message_id).filter((id): id is string => id !== null);
  const mailRows =
    mailIds.length > 0
      ? await ctx.trx
          .selectFrom('ludy_kernel.mail_message')
          .select(['id', 'status', 'error_code', 'provider_message_id', 'sent_at'])
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', mailIds)
          .execute()
      : [];
  const mailById = new Map(mailRows.map((m) => [m.id, m]));

  const userIds = [...new Set(eligibleLines.map((l) => l.user_id).filter((id): id is string => id !== null))];
  const [profiles, activeMembers] = await Promise.all([
    userIds.length > 0 ? memberProfiles(ctx.trx, userIds) : Promise.resolve(new Map()),
    userIds.length > 0
      ? ctx.trx
          .selectFrom('ludy_kernel.tenant_member')
          .select(['user_id', 'role'])
          .where('org_id', '=', ctx.orgId)
          .where('user_id', 'in', userIds)
          .execute()
      : Promise.resolve([]),
  ]);
  const memberSet = new Set(activeMembers.filter((m) => m.role !== 'viewer').map((m) => m.user_id));

  const deliveryByEmp = new Map(deliveries.map((d) => [d.employee_id, d]));
  const rows: HrPayslipEmailDeliveryView[] = eligibleLines.map((line) => {
    const existing = deliveryByEmp.get(line.employee_id);
    const linkedEmail =
      line.user_id && memberSet.has(line.user_id) ? (profiles.get(line.user_id)?.email?.trim() ?? '') : '';
    const hasEmail = linkedEmail.length > 0 && isMailAddress(linkedEmail.toLowerCase());

    if (!existing) {
      return {
        id: null,
        legalEntityId: line.legal_entity_id,
        runId: payrollRun.id,
        employeeId: line.employee_id,
        employeeName: line.display_name,
        noticeKind: 'payslip',
        status: hasEmail ? 'ready' : 'skipped_no_email',
        mailMessageId: null,
        recipientHint: hasEmail ? maskRecipientEmail(linkedEmail) : null,
        providerMessageId: null,
        errorCode: hasEmail ? null : 'MISSING_EMAIL',
        queuedAt: null,
        sentAt: null,
        failedAt: null,
        updatedAt: null,
      };
    }

    const synced = syncDeliveryStatusFromMail(
      existing.status as HrPayslipEmailDeliveryStatus,
      existing.mail_message_id ? mailById.get(existing.mail_message_id) : undefined,
    );

    const effectiveStatus =
      existing.status === 'skipped_no_email' && hasEmail
        ? 'ready'
        : synced.status;

    return {
      id: existing.id,
      legalEntityId: existing.legal_entity_id,
      runId: existing.run_id,
      employeeId: existing.employee_id,
      employeeName: line.display_name,
      noticeKind: existing.notice_kind as HrPayslipEmailNoticeKind,
      status: effectiveStatus,
      mailMessageId: existing.mail_message_id,
      recipientHint: existing.recipient_hint ?? (hasEmail ? maskRecipientEmail(linkedEmail) : null),
      providerMessageId: synced.providerMessageId ?? existing.provider_message_id,
      errorCode:
        effectiveStatus === 'sent' || effectiveStatus === 'ready'
          ? null
          : synced.errorCode ?? existing.error_code ?? (effectiveStatus === 'skipped_no_email' ? 'MISSING_EMAIL' : null),
      queuedAt: isoTs(existing.queued_at),
      sentAt: isoTs(synced.sentAt ?? existing.sent_at),
      failedAt: isoTs(existing.failed_at),
      updatedAt: isoTs(existing.updated_at),
    };
  });

  return {
    payrollRun,
    eligibleLines,
    profiles,
    memberSet,
    rows,
    summary: summarizeRows(rows),
  };
}

export const payslipEmailList = defineQuery({
  name: 'hr.payslip.email.list',
  input: zHrPayslipEmailList,
  access: MANAGERS,
  sensitive: true,
  target: (input) => ({ type: 'hr.payroll_run', id: input.runId }),
  handler: async (ctx, input): Promise<HrPayslipEmailListResult> => {
    const runState = await loadPayslipEmailRunState(ctx, input.runId);
    return {
      runId: runState.payrollRun.id,
      month: runState.payrollRun.month,
      runStatus: runState.payrollRun.status,
      summary: runState.summary,
      rows: runState.rows,
    };
  },
});

export async function sendPayslipEmailsCore(
  ctx: CommandContext,
  input: {
    runId: string;
    noticeKind: HrPayslipEmailNoticeKind;
    employeeIds?: readonly string[] | undefined;
    resendFailed?: boolean | undefined;
  },
): Promise<HrPayslipEmailSendResult & { legalEntityId: string; month: string }> {
  const callerUserId = userOf(ctx.actor);
  const run = await ctx.trx
    .selectFrom('ludy_hr.payroll_run')
    .select(['id', 'legal_entity_id', 'month', 'status'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', input.runId)
    .forShare()
    .executeTakeFirst();
  if (!run) throw runNotFound();
  if (run.status === 'draft') {
    throw new DomainError('HR_RUN_NOT_APPROVED', 409, 'Chỉ gửi thông báo phiếu lương cho bảng lương đã duyệt');
  }
  await sql`
    SELECT pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtext(${ctx.orgId} || ':' || ${run.id} || ':payslip_email')
    )
  `.execute(ctx.trx);

  const [tenant, legalEntity] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['slug', 'name'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['name'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', run.legal_entity_id)
      .executeTakeFirst(),
  ]);
  const orgSlug = tenant?.slug;
  if (!orgSlug) {
    throw new DomainError('HR_ORG_SLUG_REQUIRED', 422, 'Tổ chức chưa có đường dẫn hợp lệ để tạo liên kết phiếu lương');
  }
  const orgName = (legalEntity?.name || tenant?.name || 'Doanh nghiệp').trim();

  let linesQuery = ctx.trx
    .selectFrom('ludy_hr.payroll_line as l')
    .innerJoin('ludy_hr.payroll_employee as e', (j) =>
      j.onRef('e.org_id', '=', 'l.org_id').onRef('e.id', '=', 'l.employee_id'),
    )
    .select(['l.employee_id', 'e.legal_entity_id', 'e.user_id'])
    .where('l.org_id', '=', ctx.orgId)
    .where('l.run_id', '=', run.id)
    .where('l.kind', '=', 'pay')
    .where('l.status', '=', 'calculated')
    .where('e.erased_at', 'is', null);

  const filterIds = input.employeeIds?.length ? [...new Set(input.employeeIds)] : null;
  if (filterIds) {
    linesQuery = linesQuery.where('l.employee_id', 'in', filterIds);
  }
  const eligibleLines = await linesQuery.execute();

  const existingRows = await ctx.trx
    .selectFrom('ludy_hr.payslip_email_delivery')
    .select(['id', 'employee_id', 'status', 'mail_message_id'])
    .where('org_id', '=', ctx.orgId)
    .where('run_id', '=', run.id)
    .forUpdate()
    .execute();
  const existingByEmp = new Map(existingRows.map((r) => [r.employee_id, r]));

  const existingMailIds = existingRows.map((r) => r.mail_message_id).filter((id): id is string => id !== null);
  const mailRows =
    existingMailIds.length > 0
      ? await ctx.trx
          .selectFrom('ludy_kernel.mail_message')
          .select(['id', 'status'])
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', existingMailIds)
          .execute()
      : [];
  const mailStatusById = new Map(mailRows.map((m) => [m.id, m.status]));

  const userIds = [...new Set(eligibleLines.map((l) => l.user_id).filter((id): id is string => id !== null))];
  const [profiles, members] = await Promise.all([
    userIds.length > 0 ? memberProfiles(ctx.trx, userIds) : Promise.resolve(new Map()),
    userIds.length > 0
      ? ctx.trx
          .selectFrom('ludy_kernel.tenant_member')
          .select(['user_id', 'role'])
          .where('org_id', '=', ctx.orgId)
          .where('user_id', 'in', userIds)
          .execute()
      : Promise.resolve([]),
  ]);
  const activeMemberSet = new Set(members.filter((m) => m.role !== 'viewer').map((m) => m.user_id));

  let queuedCount = 0;
  let skippedAlreadySentCount = 0;
  let skippedInFlightCount = 0;
  let skippedFailedCount = 0;
  let skippedNoEmailCount = 0;
  let suppressedCount = 0;

  const payload = zHrPayslipEmailPayload.parse({
    orgSlug,
    orgName,
    month: run.month,
    runId: run.id,
    noticeKind: input.noticeKind,
  });
  const subject = payslipNotificationSubject({
    orgName: payload.orgName,
    month: payload.month,
    noticeKind: payload.noticeKind,
  });

  for (const line of eligibleLines) {
    const existing = existingByEmp.get(line.employee_id);
    const liveMailStatus = existing?.mail_message_id ? mailStatusById.get(existing.mail_message_id) : undefined;
    const isAlreadySent =
      existing?.status === 'sent' || liveMailStatus === 'sent' || liveMailStatus === 'delivered';
    if (isAlreadySent) {
      skippedAlreadySentCount += 1;
      continue;
    }
    const isInFlight =
      existing?.status === 'queued' && (liveMailStatus === 'queued' || liveMailStatus === 'sending');
    if (isInFlight) {
      skippedInFlightCount += 1;
      continue;
    }
    const isFailed =
      existing?.status === 'failed' ||
      liveMailStatus === 'failed' ||
      liveMailStatus === 'bounced' ||
      liveMailStatus === 'complained' ||
      liveMailStatus === 'suppressed' ||
      liveMailStatus === 'ambiguous';
    if (isFailed && !input.resendFailed) {
      skippedFailedCount += 1;
      continue;
    }

    const rawEmail =
      line.user_id && activeMemberSet.has(line.user_id)
        ? (profiles.get(line.user_id)?.email?.trim().toLowerCase() ?? '')
        : '';
    const validEmail = rawEmail.length > 0 && isMailAddress(rawEmail) ? rawEmail : null;

    if (!validEmail) {
      skippedNoEmailCount += 1;
      if (!existing) {
        await ctx.trx
          .insertInto('ludy_hr.payslip_email_delivery')
          .values({
            org_id: ctx.orgId,
            legal_entity_id: line.legal_entity_id,
            run_id: run.id,
            employee_id: line.employee_id,
            notice_kind: input.noticeKind,
            status: 'skipped_no_email',
            mail_message_id: null,
            recipient_hint: null,
            provider_message_id: null,
            error_code: 'MISSING_EMAIL',
            queued_at: null,
            sent_at: null,
            failed_at: null,
            sent_by: callerUserId,
            created_by: callerUserId,
            updated_at: ctx.now,
          })
          .execute();
      } else if (existing.status !== 'skipped_no_email') {
        await ctx.trx
          .updateTable('ludy_hr.payslip_email_delivery')
          .set({
            notice_kind: input.noticeKind,
            status: 'skipped_no_email',
            mail_message_id: null,
            recipient_hint: null,
            provider_message_id: null,
            error_code: 'MISSING_EMAIL',
            queued_at: null,
            sent_at: null,
            failed_at: null,
            sent_by: callerUserId,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existing.id)
          .execute();
      }
      continue;
    }

    const hint = maskRecipientEmail(validEmail);
    const mail = await createMailMessage(ctx, {
      stream: 'transactional',
      source: HR_PAYSLIP_EMAIL_SOURCE,
      sourceId: run.id,
      templateKey: HR_PAYSLIP_EMAIL_TEMPLATE,
      to: validEmail,
      subject,
      payload,
      status: 'queued',
    });

    const suppressed = mail.status === 'suppressed';
    if (suppressed) {
      suppressedCount += 1;
    } else {
      queuedCount += 1;
    }

    const nextStatus: HrPayslipEmailDeliveryStatus = suppressed ? 'failed' : 'queued';
    const nextError = suppressed ? 'MAIL_SUPPRESSED' : null;
    if (!existing) {
      await ctx.trx
        .insertInto('ludy_hr.payslip_email_delivery')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: line.legal_entity_id,
          run_id: run.id,
          employee_id: line.employee_id,
          notice_kind: input.noticeKind,
          status: nextStatus,
          mail_message_id: mail.id,
          recipient_hint: hint,
          provider_message_id: null,
          error_code: nextError,
          queued_at: suppressed ? null : ctx.now,
          sent_at: null,
          failed_at: suppressed ? ctx.now : null,
          sent_by: callerUserId,
          created_by: callerUserId,
          updated_at: ctx.now,
        })
        .execute();
    } else {
      await ctx.trx
        .updateTable('ludy_hr.payslip_email_delivery')
        .set({
          notice_kind: input.noticeKind,
          status: nextStatus,
          mail_message_id: mail.id,
          recipient_hint: hint,
          provider_message_id: null,
          error_code: nextError,
          queued_at: suppressed ? null : ctx.now,
          sent_at: null,
          failed_at: suppressed ? ctx.now : null,
          sent_by: callerUserId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
    }
  }

  return {
    legalEntityId: run.legal_entity_id,
    month: run.month,
    runId: run.id,
    noticeKind: input.noticeKind,
    queuedCount,
    skippedAlreadySentCount,
    skippedInFlightCount,
    skippedFailedCount,
    skippedNoEmailCount,
    suppressedCount,
  };
}

export const payslipEmailSend = defineCommand({
  name: 'hr.payslip.email.send',
  input: zHrPayslipEmailSend,
  risk: 'R2',
  sideEffect: 'external',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input) => ({ type: 'hr.payroll_run', id: input.runId }),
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
    tableWrite(hrManifest.tables, 'ludy_hr', 'payslip_email_delivery', [
      'legal_entity_id',
      'run_id',
      'employee_id',
      'notice_kind',
      'status',
      'mail_message_id',
      'recipient_hint',
      'provider_message_id',
      'error_code',
      'queued_at',
      'sent_at',
      'failed_at',
      'sent_by',
      'created_by',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrPayslipEmailSendResult> => {
    const out = await sendPayslipEmailsCore(ctx, input);
    ctx.audit({
      runId: out.runId,
      legalEntityId: out.legalEntityId,
      noticeKind: out.noticeKind,
      queuedCount: out.queuedCount,
      skippedAlreadySentCount: out.skippedAlreadySentCount,
      skippedInFlightCount: out.skippedInFlightCount,
      skippedFailedCount: out.skippedFailedCount,
      skippedNoEmailCount: out.skippedNoEmailCount,
      suppressedCount: out.suppressedCount,
    });
    return {
      runId: out.runId,
      noticeKind: out.noticeKind,
      queuedCount: out.queuedCount,
      skippedAlreadySentCount: out.skippedAlreadySentCount,
      skippedInFlightCount: out.skippedInFlightCount,
      skippedFailedCount: out.skippedFailedCount,
      skippedNoEmailCount: out.skippedNoEmailCount,
      suppressedCount: out.suppressedCount,
    };
  },
});

export const payslipEmailSettle = defineCommand({
  name: 'hr.payslip.email_settle',
  input: zHrPayslipEmailSettle,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ settled: boolean }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ hàng đợi thư mới cập nhật được trạng thái gửi phiếu lương');
    }
    const status = input.outcome === 'sent' ? 'sent' : 'failed';
    const errorCode =
      input.outcome === 'sent'
        ? null
        : input.errorCode?.trim() ||
          (input.outcome === 'suppressed'
            ? 'MAIL_SUPPRESSED'
            : input.outcome === 'ambiguous'
              ? 'OUTCOME_UNKNOWN'
              : 'SEND_FAILED');
    const providerMessageId = input.outcome === 'sent' ? (input.providerMessageId?.trim() || null) : null;
    const { rows } = await sql<{ settled: boolean }>`
      SELECT ludy_hr.payslip_email_delivery_settle(
        ${ctx.orgId}::uuid,
        ${input.mailId}::uuid,
        ${status}::text,
        ${errorCode}::text,
        ${providerMessageId}::text,
        ${ctx.now}::timestamptz
      ) AS settled
    `.execute(ctx.trx);
    const settled = rows[0]?.settled === true;
    if (settled) {
      ctx.audit({ mailId: input.mailId, status, errorCode: errorCode ?? null });
    }
    return { settled };
  },
});

export const payslipDeliveryAiSource = defineQuery({
  name: 'hr.payslip.email.ai_source',
  input: zHrPayslipDeliveryAiSourceAsk,
  access: MANAGERS,
  sensitive: true,
  target: (input) => ({ type: 'hr.payroll_run', id: input.runId }),
  handler: async (ctx, input): Promise<HrPayslipDeliveryAiSource> => {
    const runState = await loadPayslipEmailRunState(ctx, input.runId);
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
        .select('name')
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select('name')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', runState.payrollRun.legal_entity_id)
        .executeTakeFirst(),
    ]);

    const forbiddenSet = new Set<string>();
    const addForbidden = (v: string | null | undefined) => {
      const trimmed = v?.trim();
      if (trimmed && trimmed.length >= 2) forbiddenSet.add(trimmed);
    };
    addForbidden(tenantRow?.name);
    addForbidden(leRow?.name);
    for (const line of runState.eligibleLines) {
      addForbidden(line.display_name);
      if (line.user_id) {
        const email = runState.profiles.get(line.user_id)?.email;
        addForbidden(email);
      }
    }

    return {
      runId: runState.payrollRun.id,
      month: runState.payrollRun.month,
      runStatus: runState.payrollRun.status,
      summary: runState.summary,
      rows: runState.rows.map((r, index) => ({
        alias: `P${index + 1}`,
        status: r.status,
        errorCode: r.errorCode,
      })),
      forbiddenNames: [...forbiddenSet],
      aiStopped: aiStatusRows.rows[0]?.ai_stopped === true,
      aiBudgetSpent: aiStatusRows.rows[0]?.budget_spent === true,
    };
  },
});

export const payslipDeliveryAiAudit = defineCommand({
  name: 'hr.payslip.email.ai_audit',
  input: zHrPayslipDeliveryAiAudit,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'hr.payroll_run', id: input.runId }),
  handler: async (ctx, input): Promise<{ ok: true }> => {
    ctx.audit({ runId: input.runId, aiState: input.aiState });
    return { ok: true };
  },
});

export const hrPayslipEmailCommands = [
  payslipEmailSend,
  payslipEmailSettle,
  payslipDeliveryAiAudit,
];
export const hrPayslipEmailQueries = [
  payslipEmailList,
  payslipDeliveryAiSource,
];
