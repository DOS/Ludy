// SPDX-License-Identifier: AGPL-3.0-only
// Stage 10D (#6408, S10-4): Employee training courses and mandatory certificate/license expiry tracking.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import {
  HR_CERTIFICATE_CATEGORIES,
  HR_CERTIFICATE_LIST_LIMIT_MAX,
  tableWrite,
  vietnamToday,
  zHrCertificateComplianceAuditInput,
  zHrCertificateComplianceSummaryAsk,
  zHrCertificateCreate,
  zHrCertificateList,
  zHrCertificateRenew,
  zHrCertificateRevoke,
  zHrCertificateUpdate,
  zHrSelfCertificateListAsk,
  type HrCertificateCategory,
  type HrCertificateComplianceAuditInput,
  type HrCertificateExpiryState,
  type HrCertificateListResult,
  type HrCertificateStatus,
  type HrCertificateView,
  type HrCertificateWriteResult,
  type HrSelfCertificateListResult,
  type HrSelfCertificateView,
} from '@ludy/kernel-contract';
import { diffCalendarDays, parseIsoCalendarDate } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  MANAGERS,
  legalEntityScopeSql,
  loadEmployee,
  lockEmployeeErasure,
  requireActive,
  userOf,
} from './employees.ts';
import { STAFF_ROLES, resolveSelfEmployee, selfNotLinked } from './leave-requests.ts';
import { hrManifest } from './manifest.ts';
import { isoDate as iso } from './payroll-dates.ts';

const sanitizeNoEmDash = (value: string): string => value.replace(/[\u2013\u2014]/gu, '-');

const isoTimestamp = (v: Date | string | null): string | null =>
  v === null ? null : v instanceof Date ? v.toISOString() : String(v);

const empTarget = (input: { employeeId: string }) => ({ type: 'hr.payroll_employee', id: input.employeeId });
const certTarget = (input: { certificateId: string }) => ({ type: 'hr.employee_certificate', id: input.certificateId });

export interface HrCertificateComplianceSource {
  todayVn: string;
  activeEmployees: number;
  totalValid: number;
  expiredCount: number;
  expiring30dCount: number;
  expiring60dCount: number;
  categoryBreakdown: Array<{
    category: HrCertificateCategory;
    validCount: number;
    expiring30dCount: number;
    expiring60dCount: number;
    expiredCount: number;
  }>;
  dueItems: Array<{
    alias: string;
    category: HrCertificateCategory;
    title: string;
    expiresOn: string;
    daysRemaining: number;
    state: 'expired' | 'expiring_soon';
  }>;
  forbiddenNames: string[];
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

export function computeCertificateExpiryState(
  status: HrCertificateStatus,
  expiresOn: string | null,
  todayVn: string,
  windowDays: number,
): { expiryState: HrCertificateExpiryState; daysRemaining: number | null } {
  if (status === 'renewed') return { expiryState: 'renewed', daysRemaining: null };
  if (status === 'revoked') return { expiryState: 'revoked', daysRemaining: null };
  if (expiresOn === null) return { expiryState: 'no_expiry', daysRemaining: null };

  const todayCal = parseIsoCalendarDate(todayVn);
  const expCal = parseIsoCalendarDate(expiresOn);
  if (todayCal === null || expCal === null) {
    return { expiryState: 'valid', daysRemaining: null };
  }
  const daysRemaining = diffCalendarDays(todayCal, expCal);
  if (daysRemaining < 0) {
    return { expiryState: 'expired', daysRemaining };
  }
  if (daysRemaining <= windowDays) {
    return { expiryState: 'expiring_soon', daysRemaining };
  }
  return { expiryState: 'valid', daysRemaining };
}

function assertValidExpiryBounds(issuedOn: string, expiresOn: string | null): void {
  if (expiresOn !== null && expiresOn < issuedOn) {
    throw new DomainError(
      'HR_CERTIFICATE_INVALID_DATES',
      422,
      'Ngày hết hạn chứng chỉ không thể trước ngày cấp',
    );
  }
}

const certificateNotFound = () =>
  new DomainError('HR_CERTIFICATE_NOT_FOUND', 404, 'Không tìm thấy chứng chỉ hoặc khóa đào tạo này');

async function preReadAndLockCertificate(ctx: CommandContext, certificateId: string) {
  const preRead = await ctx.trx
    .selectFrom('ludy_hr.employee_certificate')
    .select(['id', 'employee_id'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', certificateId)
    .executeTakeFirst();
  if (!preRead) throw certificateNotFound();

  await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);
  const employee = await loadEmployee(ctx, preRead.employee_id);

  const existing = await ctx.trx
    .selectFrom('ludy_hr.employee_certificate')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', certificateId)
    .forUpdate()
    .executeTakeFirst();
  if (!existing) throw certificateNotFound();

  return { employee, existing };
}

async function assertNotErased(ctx: QueryContext, employeeId: string): Promise<void> {
  const row = await ctx.trx
    .selectFrom('ludy_hr.payroll_employee')
    .select(['id', 'erased_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', employeeId)
    .executeTakeFirst();
  if (!row) throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy nhân viên này');
  if (row.erased_at !== null) {
    throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên này đã được xóa theo yêu cầu');
  }
}

export const certificateList = defineQuery({
  name: 'hr.certificates.list',
  input: zHrCertificateList,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrCertificateListResult> => {
    if (input.employeeId) {
      await assertNotErased(ctx, input.employeeId).catch((err) => {
        if (err instanceof DomainError && err.code === 'HR_EMPLOYEE_ERASED') return;
        throw err;
      });
    }

    const todayVn = vietnamToday();
    let q = ctx.trx
      .selectFrom('ludy_hr.employee_certificate as c')
      .innerJoin('ludy_hr.payroll_employee as e', (join) =>
        join.onRef('e.org_id', '=', 'c.org_id').onRef('e.id', '=', 'c.employee_id'),
      )
      .leftJoin('ludy_hr.department as d', (join) =>
        join.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'),
      )
      .select([
        'c.id',
        'c.employee_id',
        'c.legal_entity_id',
        'c.category',
        'c.title',
        'c.issuer',
        'c.certificate_no',
        'c.issued_on',
        'c.expires_on',
        'c.renewal_reminder_days',
        'c.note',
        'c.status',
        'c.renewed_from_id',
        'c.revoked_at',
        'c.revoke_reason',
        'c.created_by',
        'c.created_at',
        'c.updated_at',
        'e.display_name as employee_name',
        'e.status as employee_status',
        'd.name as department_name',
      ])
      .where('c.org_id', '=', ctx.orgId)
      .where(legalEntityScopeSql('c.legal_entity_id'));

    if (input.employeeId) {
      q = q.where('c.employee_id', '=', input.employeeId);
    }
    if (input.legalEntityId) {
      q = q.where('c.legal_entity_id', '=', input.legalEntityId);
    }
    if (input.category) {
      q = q.where('c.category', '=', input.category);
    }

    const rows = await q
      .orderBy(sql`CASE WHEN c.status = 'valid' THEN 0 ELSE 1 END`, 'asc')
      .orderBy(sql`c.expires_on ASC NULLS LAST`)
      .orderBy('c.issued_on', 'desc')
      .orderBy('c.created_at', 'desc')
      .limit(500)
      .execute();

    const counts = {
      total: rows.length,
      valid: 0,
      expiring30d: 0,
      expiring60d: 0,
      expired: 0,
      renewed: 0,
      revoked: 0,
    };

    const windowDays = input.expiringWindow === '60d' ? 60 : input.expiringWindow === '30d' ? 30 : null;
    const filtered: HrCertificateView[] = [];

    for (const r of rows) {
      const issuedOn = iso(r.issued_on);
      const expiresOn = r.expires_on === null ? null : iso(r.expires_on);
      const effectiveWindow = windowDays ?? r.renewal_reminder_days;
      const { expiryState, daysRemaining } = computeCertificateExpiryState(
        r.status,
        expiresOn,
        todayVn,
        effectiveWindow,
      );

      if (r.status === 'valid') {
        counts.valid += 1;
        if (daysRemaining !== null) {
          if (daysRemaining < 0) counts.expired += 1;
          else {
            if (daysRemaining <= 30) counts.expiring30d += 1;
            if (daysRemaining <= 60) counts.expiring60d += 1;
          }
        }
      } else if (r.status === 'renewed') {
        counts.renewed += 1;
      } else if (r.status === 'revoked') {
        counts.revoked += 1;
      }

      if (input.status && input.status !== 'all' && r.status !== input.status) {
        continue;
      }
      if (input.expiredOnly) {
        if (r.status !== 'valid' || daysRemaining === null || daysRemaining >= 0) continue;
      } else if (windowDays !== null) {
        if (r.status !== 'valid' || daysRemaining === null || daysRemaining < 0 || daysRemaining > windowDays) {
          continue;
        }
      }

      filtered.push({
        id: r.id,
        employeeId: r.employee_id,
        employeeName: r.employee_name,
        employeeStatus: r.employee_status,
        legalEntityId: r.legal_entity_id,
        departmentName: r.department_name ?? null,
        category: r.category,
        title: r.title,
        issuer: r.issuer,
        certificateNo: r.certificate_no,
        issuedOn,
        expiresOn,
        renewalReminderDays: r.renewal_reminder_days,
        note: r.note,
        status: r.status,
        expiryState,
        daysRemaining,
        renewedFromId: r.renewed_from_id,
        revokedAt: isoTimestamp(r.revoked_at),
        revokeReason: r.revoke_reason,
        createdBy: r.created_by,
        createdAt: isoTimestamp(r.created_at) ?? '',
        updatedAt: isoTimestamp(r.updated_at) ?? '',
      });
    }

    const limit = input.limit ?? HR_CERTIFICATE_LIST_LIMIT_MAX;
    return {
      todayVn,
      items: filtered.slice(0, limit),
      counts,
    };
  },
});

export const certificateCreate = defineCommand({
  name: 'hr.certificates.create',
  input: zHrCertificateCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: empTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_certificate', [
      'id',
      'legal_entity_id',
      'employee_id',
      'category',
      'title',
      'issuer',
      'certificate_no',
      'issued_on',
      'expires_on',
      'renewal_reminder_days',
      'note',
      'status',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrCertificateWriteResult> => {
    const actorUserId = userOf(ctx.actor);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, input.employeeId);
    const employee = await loadEmployee(ctx, input.employeeId);
    requireActive(employee);

    const expiresOn = input.expiresOn ?? null;
    assertValidExpiryBounds(input.issuedOn, expiresOn);
    const reminderDays = input.renewalReminderDays ?? 30;
    const id = randomUUID();

    await ctx.trx
      .insertInto('ludy_hr.employee_certificate')
      .values({
        org_id: ctx.orgId,
        id,
        legal_entity_id: employee.legal_entity_id,
        employee_id: input.employeeId,
        category: input.category,
        title: sanitizeNoEmDash(input.title),
        issuer: input.issuer ? sanitizeNoEmDash(input.issuer) : null,
        certificate_no: input.certificateNo ? sanitizeNoEmDash(input.certificateNo) : null,
        issued_on: input.issuedOn,
        expires_on: expiresOn,
        renewal_reminder_days: reminderDays,
        note: input.note ? sanitizeNoEmDash(input.note) : null,
        status: 'valid',
        renewed_from_id: null,
        revoked_at: null,
        revoked_by: null,
        revoke_reason: null,
        created_by: actorUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .execute();

    ctx.audit({
      employeeId: input.employeeId,
      certificateId: id,
      category: input.category,
      issuedOn: input.issuedOn,
      expiresOn,
      renewalReminderDays: reminderDays,
      status: 'valid',
    });

    return { certificateId: id, status: 'valid', renewedFromId: null };
  },
});

export const certificateUpdate = defineCommand({
  name: 'hr.certificates.update',
  input: zHrCertificateUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: certTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_certificate', [
      'category',
      'title',
      'issuer',
      'certificate_no',
      'issued_on',
      'expires_on',
      'renewal_reminder_days',
      'note',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrCertificateWriteResult> => {
    userOf(ctx.actor);
    const { employee, existing } = await preReadAndLockCertificate(ctx, input.certificateId);
    requireActive(employee);
    if (existing.status !== 'valid') {
      throw new DomainError(
        'HR_CERTIFICATE_ALREADY_CLOSED',
        409,
        'Chỉ cập nhật được chứng chỉ đang còn hiệu lực (chưa gia hạn thay thế hoặc thu hồi)',
      );
    }

    const nextIssuedOn = input.issuedOn ?? iso(existing.issued_on);
    const nextExpiresOn =
      input.expiresOn !== undefined
        ? input.expiresOn
        : existing.expires_on === null
          ? null
          : iso(existing.expires_on);
    assertValidExpiryBounds(nextIssuedOn, nextExpiresOn);

    const nextCategory = input.category ?? existing.category;
    const nextTitle = input.title !== undefined ? sanitizeNoEmDash(input.title) : existing.title;
    const nextIssuer =
      input.issuer !== undefined ? (input.issuer ? sanitizeNoEmDash(input.issuer) : null) : existing.issuer;
    const nextCertNo =
      input.certificateNo !== undefined
        ? input.certificateNo
          ? sanitizeNoEmDash(input.certificateNo)
          : null
        : existing.certificate_no;
    const nextReminder = input.renewalReminderDays ?? existing.renewal_reminder_days;
    const nextNote =
      input.note !== undefined ? (input.note ? sanitizeNoEmDash(input.note) : null) : existing.note;

    await ctx.trx
      .updateTable('ludy_hr.employee_certificate')
      .set({
        category: nextCategory,
        title: nextTitle,
        issuer: nextIssuer,
        certificate_no: nextCertNo,
        issued_on: nextIssuedOn,
        expires_on: nextExpiresOn,
        renewal_reminder_days: nextReminder,
        note: nextNote,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.certificateId)
      .execute();

    ctx.audit({
      certificateId: input.certificateId,
      employeeId: existing.employee_id,
      category: nextCategory,
      issuedOn: nextIssuedOn,
      expiresOn: nextExpiresOn,
      renewalReminderDays: nextReminder,
      status: 'valid',
    });

    return {
      certificateId: input.certificateId,
      status: 'valid',
      renewedFromId: existing.renewed_from_id,
    };
  },
});

export const certificateRenew = defineCommand({
  name: 'hr.certificates.renew',
  input: zHrCertificateRenew,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: certTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_certificate', [
      'id',
      'legal_entity_id',
      'employee_id',
      'category',
      'title',
      'issuer',
      'certificate_no',
      'issued_on',
      'expires_on',
      'renewal_reminder_days',
      'note',
      'status',
      'renewed_from_id',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrCertificateWriteResult> => {
    const actorUserId = userOf(ctx.actor);
    const { employee, existing } = await preReadAndLockCertificate(ctx, input.certificateId);
    requireActive(employee);
    if (existing.status !== 'valid') {
      throw new DomainError(
        'HR_CERTIFICATE_ALREADY_CLOSED',
        409,
        'Chứng chỉ này đã được gia hạn hoặc thu hồi trước đó',
      );
    }

    const nextExpiresOn = input.expiresOn ?? null;
    assertValidExpiryBounds(input.issuedOn, nextExpiresOn);
    const nextReminder = input.renewalReminderDays ?? existing.renewal_reminder_days;
    const nextTitle = input.title !== undefined ? sanitizeNoEmDash(input.title) : existing.title;
    const nextIssuer =
      input.issuer !== undefined ? (input.issuer ? sanitizeNoEmDash(input.issuer) : null) : existing.issuer;
    const nextCertNo =
      input.certificateNo !== undefined
        ? input.certificateNo
          ? sanitizeNoEmDash(input.certificateNo)
          : null
        : existing.certificate_no;
    const nextNote =
      input.note !== undefined ? (input.note ? sanitizeNoEmDash(input.note) : null) : existing.note;

    await ctx.trx
      .updateTable('ludy_hr.employee_certificate')
      .set({
        status: 'renewed',
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    const newId = randomUUID();
    await ctx.trx
      .insertInto('ludy_hr.employee_certificate')
      .values({
        org_id: ctx.orgId,
        id: newId,
        legal_entity_id: employee.legal_entity_id,
        employee_id: existing.employee_id,
        category: existing.category,
        title: nextTitle,
        issuer: nextIssuer,
        certificate_no: nextCertNo,
        issued_on: input.issuedOn,
        expires_on: nextExpiresOn,
        renewal_reminder_days: nextReminder,
        note: nextNote,
        status: 'valid',
        renewed_from_id: existing.id,
        revoked_at: null,
        revoked_by: null,
        revoke_reason: null,
        created_by: actorUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .execute();

    ctx.audit({
      certificateId: newId,
      renewedFromId: existing.id,
      employeeId: existing.employee_id,
      category: existing.category,
      issuedOn: input.issuedOn,
      expiresOn: nextExpiresOn,
      renewalReminderDays: nextReminder,
      status: 'valid',
    });

    return {
      certificateId: newId,
      status: 'valid',
      renewedFromId: existing.id,
    };
  },
});

export const certificateRevoke = defineCommand({
  name: 'hr.certificates.revoke',
  input: zHrCertificateRevoke,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: certTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_certificate', [
      'status',
      'revoked_at',
      'revoked_by',
      'revoke_reason',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrCertificateWriteResult> => {
    const actorUserId = userOf(ctx.actor);
    const { existing } = await preReadAndLockCertificate(ctx, input.certificateId);
    if (existing.status !== 'valid') {
      throw new DomainError(
        'HR_CERTIFICATE_ALREADY_CLOSED',
        409,
        'Chứng chỉ này đã được gia hạn hoặc thu hồi trước đó',
      );
    }

    await ctx.trx
      .updateTable('ludy_hr.employee_certificate')
      .set({
        status: 'revoked',
        revoked_at: ctx.now,
        revoked_by: actorUserId,
        revoke_reason: input.reason ? sanitizeNoEmDash(input.reason) : null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      certificateId: existing.id,
      employeeId: existing.employee_id,
      category: existing.category,
      status: 'revoked',
    });

    return {
      certificateId: existing.id,
      status: 'revoked',
      renewedFromId: existing.renewed_from_id,
    };
  },
});

export const selfCertificateList = defineQuery({
  name: 'hr.self.certificates.list',
  input: zHrSelfCertificateListAsk,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<HrSelfCertificateListResult> => {
    const callerUserId = userOf(ctx.actor);
    const selfEmp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!selfEmp) throw selfNotLinked();

    const todayVn = vietnamToday();
    const rows = await ctx.trx
      .selectFrom('ludy_hr.employee_certificate')
      .select([
        'id',
        'category',
        'title',
        'issuer',
        'certificate_no',
        'issued_on',
        'expires_on',
        'renewal_reminder_days',
        'status',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', selfEmp.id)
      .orderBy(sql`CASE WHEN status = 'valid' THEN 0 ELSE 1 END`, 'asc')
      .orderBy(sql`expires_on ASC NULLS LAST`)
      .orderBy('issued_on', 'desc')
      .limit(HR_CERTIFICATE_LIST_LIMIT_MAX)
      .execute();

    const counts = {
      total: rows.length,
      valid: 0,
      expiringSoon: 0,
      expired: 0,
    };

    const windowDays = input.expiringWindow === '60d' ? 60 : input.expiringWindow === '30d' ? 30 : null;
    const items: HrSelfCertificateView[] = [];

    for (const r of rows) {
      const issuedOn = iso(r.issued_on);
      const expiresOn = r.expires_on === null ? null : iso(r.expires_on);
      const effectiveWindow = windowDays ?? r.renewal_reminder_days;
      const { expiryState, daysRemaining } = computeCertificateExpiryState(
        r.status,
        expiresOn,
        todayVn,
        effectiveWindow,
      );

      if (r.status === 'valid') {
        counts.valid += 1;
        if (expiryState === 'expired') counts.expired += 1;
        else if (expiryState === 'expiring_soon') counts.expiringSoon += 1;
      }

      if (input.expiredOnly) {
        if (r.status !== 'valid' || daysRemaining === null || daysRemaining >= 0) continue;
      } else if (windowDays !== null) {
        if (r.status !== 'valid' || daysRemaining === null || daysRemaining < 0 || daysRemaining > windowDays) {
          continue;
        }
      }

      items.push({
        id: r.id,
        category: r.category,
        title: r.title,
        issuer: r.issuer,
        certificateNo: r.certificate_no,
        issuedOn,
        expiresOn,
        renewalReminderDays: r.renewal_reminder_days,
        status: r.status,
        expiryState,
        daysRemaining,
      });
    }

    return { todayVn, items, counts };
  },
});

export const certificateComplianceSource = defineQuery({
  name: 'hr.certificates.compliance_source',
  input: zHrCertificateComplianceSummaryAsk,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrCertificateComplianceSource> => {
    userOf(ctx.actor);
    const todayVn = vietnamToday();

    const [aiStatusRows, activeEmps, certRows] = await Promise.all([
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
        .selectFrom('ludy_hr.payroll_employee')
        .select(['id', 'display_name'])
        .where('org_id', '=', ctx.orgId)
        .where('erased_at', 'is', null)
        .where('status', '=', 'active')
        .where(legalEntityScopeSql('legal_entity_id'))
        .where((eb) =>
          input.legalEntityId ? eb('legal_entity_id', '=', input.legalEntityId) : eb.val(true),
        )
        .orderBy('id', 'asc')
        .limit(500)
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.employee_certificate as c')
        .innerJoin('ludy_hr.payroll_employee as e', (join) =>
          join.onRef('e.org_id', '=', 'c.org_id').onRef('e.id', '=', 'c.employee_id'),
        )
        .select(['c.employee_id', 'c.category', 'c.title', 'c.expires_on'])
        .where('c.org_id', '=', ctx.orgId)
        .where('c.status', '=', 'valid')
        .where('e.erased_at', 'is', null)
        .where('e.status', '=', 'active')
        .where(legalEntityScopeSql('c.legal_entity_id'))
        .where((eb) =>
          input.legalEntityId ? eb('c.legal_entity_id', '=', input.legalEntityId) : eb.val(true),
        )
        .orderBy(sql`c.expires_on ASC NULLS LAST`)
        .limit(500)
        .execute(),
    ]);

    const aiRow = aiStatusRows.rows[0];
    const aliasMap = new Map<string, string>();
    const forbiddenNames: string[] = [];
    for (const emp of activeEmps) {
      if (emp.display_name.trim().length > 1) {
        forbiddenNames.push(emp.display_name.trim());
      }
      aliasMap.set(emp.id, `E${aliasMap.size + 1}`);
    }

    const catMap = new Map<
      HrCertificateCategory,
      { validCount: number; expiring30dCount: number; expiring60dCount: number; expiredCount: number }
    >();
    for (const cat of HR_CERTIFICATE_CATEGORIES) {
      catMap.set(cat, { validCount: 0, expiring30dCount: 0, expiring60dCount: 0, expiredCount: 0 });
    }

    let expiredCount = 0;
    let expiring30dCount = 0;
    let expiring60dCount = 0;
    const dueItems: HrCertificateComplianceSource['dueItems'] = [];

    for (const cert of certRows) {
      const bucket = catMap.get(cert.category)!;
      bucket.validCount += 1;
      if (cert.expires_on === null) continue;
      const expiresOn = iso(cert.expires_on);
      const { expiryState, daysRemaining } = computeCertificateExpiryState('valid', expiresOn, todayVn, 60);
      if (daysRemaining === null) continue;
      if (expiryState === 'expired') {
        expiredCount += 1;
        bucket.expiredCount += 1;
        if (dueItems.length < 30) {
          dueItems.push({
            alias: aliasMap.get(cert.employee_id) ?? 'E0',
            category: cert.category,
            title: cert.title,
            expiresOn,
            daysRemaining,
            state: 'expired',
          });
        }
      } else if (expiryState === 'expiring_soon') {
        if (daysRemaining <= 30) {
          expiring30dCount += 1;
          bucket.expiring30dCount += 1;
        }
        expiring60dCount += 1;
        bucket.expiring60dCount += 1;
        if (dueItems.length < 30) {
          dueItems.push({
            alias: aliasMap.get(cert.employee_id) ?? 'E0',
            category: cert.category,
            title: cert.title,
            expiresOn,
            daysRemaining,
            state: 'expiring_soon',
          });
        }
      }
    }

    return {
      todayVn,
      activeEmployees: activeEmps.length,
      totalValid: certRows.length,
      expiredCount,
      expiring30dCount,
      expiring60dCount,
      categoryBreakdown: HR_CERTIFICATE_CATEGORIES.map((category) => ({
        category,
        ...catMap.get(category)!,
      })).filter((c) => c.validCount > 0 || c.expiredCount > 0 || c.expiring60dCount > 0),
      dueItems,
      forbiddenNames,
      aiStopped: aiRow?.ai_stopped === true,
      aiBudgetSpent: aiRow?.budget_spent === true,
    };
  },
});

export const certificateComplianceAudit = defineCommand({
  name: 'hr.certificates.compliance_audit',
  input: zHrCertificateComplianceAuditInput,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  handler: async (
    ctx,
    input: HrCertificateComplianceAuditInput,
  ): Promise<{ ok: true }> => {
    ctx.audit({
      aiStatus: input.aiStatus,
      expiredCount: input.expiredCount,
      expiring60dCount: input.expiring60dCount,
    });
    return { ok: true };
  },
});

export const hrCertificateCommands = [
  certificateCreate,
  certificateUpdate,
  certificateRenew,
  certificateRevoke,
  certificateComplianceAudit,
];

export const hrCertificateQueries = [
  certificateList,
  selfCertificateList,
  certificateComplianceSource,
];
