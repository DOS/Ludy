// SPDX-License-Identifier: AGPL-3.0-only
// Stage 10D (#6408, S10-4) & Stage 47 S47-1 (#13210): Employee training courses, skills matrix,
// mandatory certificate/license expiry tracking, org-scoped evidence files, and Global parity.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { readAccessibleOrgFile } from '@ludy/kernel';
import {
  HR_CERTIFICATE_CATEGORIES,
  HR_CERTIFICATE_LIST_LIMIT_MAX,
  localDateInTimeZone,
  resolveOrgTimezone,
  tableWrite,
  zHrCertificateComplianceAuditInput,
  zHrCertificateComplianceSummaryAsk,
  zHrCertificateCreate,
  zHrCertificateList,
  zHrCertificateRenew,
  zHrCertificateRevoke,
  zHrCertificateUpdate,
  zHrSelfCertificateListAsk,
  zHrSkillsMatrixAsk,
  type HrCertificateCategory,
  type HrCertificateCompletionStatus,
  type HrCertificateComplianceAuditInput,
  type HrCertificateDeterministicCheck,
  type HrCertificateExpiryState,
  type HrCertificateListResult,
  type HrCertificateProficiencyLevel,
  type HrCertificateRecordKind,
  type HrCertificateStatus,
  type HrCertificateView,
  type HrCertificateWriteResult,
  type HrSelfCertificateListResult,
  type HrSelfCertificateView,
  type HrSkillsMatrixCell,
  type HrSkillsMatrixCellStatus,
  type HrSkillsMatrixColumn,
  type HrSkillsMatrixEmployeeRow,
  type HrSkillsMatrixResult,
} from '@ludy/kernel-contract';
import { Decimal, diffCalendarDays, parseIsoCalendarDate, type DecimalValue } from '@ludy/l10n-vn';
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

const CATEGORY_LABEL_VI: Record<HrCertificateCategory, string> = {
  safety_atld: 'An toàn lao động (ATLD-VSLD)',
  fire_pccc: 'Phòng cháy chữa cháy (PCCC)',
  driver_forklift: 'Lái xe / Xe nâng',
  practicing_cpa: 'Chứng chỉ hành nghề / CPA',
  food_hygiene: 'Vệ sinh an toàn thực phẩm (VSATTP)',
  training_course: 'Khóa đào tạo bắt buộc',
  ehs_safety: 'An toàn & sức khỏe nghề nghiệp (EHS)',
  data_privacy: 'Bảo mật & quyền riêng tư dữ liệu',
  anti_harassment: 'Tuân thủ nơi làm việc',
  professional_license: 'Giấy phép hành nghề quốc tế',
  other: 'Chứng chỉ khác',
};

const CATEGORY_LABEL_EN: Record<HrCertificateCategory, string> = {
  safety_atld: 'Occupational safety (ATLD-VSLD)',
  fire_pccc: 'Fire safety (PCCC)',
  driver_forklift: 'Driver / Forklift license',
  practicing_cpa: 'Practicing / CPA certificate',
  food_hygiene: 'Food hygiene (VSATTP)',
  training_course: 'Mandatory training course',
  ehs_safety: 'Environmental health & safety (EHS)',
  data_privacy: 'Data privacy & security awareness',
  anti_harassment: 'Workplace compliance & anti-harassment',
  professional_license: 'Professional license',
  other: 'Other certificate',
};

const PROFICIENCY_RANK: Record<HrCertificateProficiencyLevel, number> = {
  beginner: 1,
  intermediate: 2,
  proficient: 3,
  expert: 4,
};

const CELL_STATUS_RANK: Record<HrSkillsMatrixCellStatus, number> = {
  valid: 5,
  expiring_soon: 4,
  in_progress: 3,
  enrolled: 2,
  expired: 1,
  missing: 0,
};

function formatDecimalHours(value: string | null | undefined): string | null {
  if (value === null || value === undefined || value.trim() === '') return null;
  return new Decimal(value).toDecimalPlaces(2).toFixed(2);
}

function formatPct(numerator: number, denominator: number): string {
  if (denominator <= 0 || numerator <= 0) return '0.0';
  return new Decimal(numerator).div(denominator).mul(100).toDecimalPlaces(1).toFixed(1);
}

function skillColumnKey(value: string): string {
  const normalized = value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
  return `skill:${normalized || 'custom'}`;
}

function categoryLabel(category: HrCertificateCategory, language: 'vi' | 'en'): string {
  return language === 'en' ? CATEGORY_LABEL_EN[category] : CATEGORY_LABEL_VI[category];
}

function isMissingEvidenceRecord(row: {
  record_kind: HrCertificateRecordKind;
  is_mandatory: boolean;
  file_id: string | null;
}): boolean {
  return row.file_id === null && (row.is_mandatory || row.record_kind === 'certificate');
}

function buildMatrixDeterministicChecks(
  counts: {
    expiredMandatoryCount: number;
    expiring30dCount: number;
    missingEvidenceCount: number;
    singlePointOfFailureCount: number;
  },
  language: 'vi' | 'en',
): HrCertificateDeterministicCheck[] {
  if (language === 'en') {
    return [
      {
        code: 'cert_expired_mandatory',
        severity: counts.expiredMandatoryCount > 0 ? 'critical' : 'info',
        count: counts.expiredMandatoryCount,
        message:
          counts.expiredMandatoryCount > 0
            ? `${counts.expiredMandatoryCount} mandatory certificate(s) or training record(s) are expired.`
            : 'No mandatory certificates are currently expired.',
      },
      {
        code: 'cert_expiring_30d_cluster',
        severity: counts.expiring30dCount >= 2 ? 'warn' : 'info',
        count: counts.expiring30dCount,
        message:
          counts.expiring30dCount >= 2
            ? `${counts.expiring30dCount} certificate(s) expire within 30 days (renewal cluster).`
            : counts.expiring30dCount === 1
              ? '1 certificate expires within 30 days.'
              : 'No certificates expire within the next 30 days.',
      },
      {
        code: 'cert_missing_evidence_file',
        severity: counts.missingEvidenceCount > 0 ? 'warn' : 'info',
        count: counts.missingEvidenceCount,
        message:
          counts.missingEvidenceCount > 0
            ? `${counts.missingEvidenceCount} mandatory or certificate record(s) have no attached evidence file.`
            : 'All active certificates and mandatory records have evidence files attached.',
      },
      {
        code: 'skill_single_point_of_failure',
        severity: counts.singlePointOfFailureCount > 0 ? 'warn' : 'info',
        count: counts.singlePointOfFailureCount,
        message:
          counts.singlePointOfFailureCount > 0
            ? `${counts.singlePointOfFailureCount} mandatory or tracked skill area(s) depend on only 1 active employee.`
            : 'No single-point-of-failure skill or mandatory certificate gaps detected.',
      },
    ];
  }

  return [
    {
      code: 'cert_expired_mandatory',
      severity: counts.expiredMandatoryCount > 0 ? 'critical' : 'info',
      count: counts.expiredMandatoryCount,
      message:
        counts.expiredMandatoryCount > 0
          ? `Có ${counts.expiredMandatoryCount} chứng chỉ/đào tạo bắt buộc đã quá hạn.`
          : 'Không có chứng chỉ bắt buộc nào quá hạn.',
    },
    {
      code: 'cert_expiring_30d_cluster',
      severity: counts.expiring30dCount >= 2 ? 'warn' : 'info',
      count: counts.expiring30dCount,
      message:
        counts.expiring30dCount >= 2
          ? `Có ${counts.expiring30dCount} chứng chỉ sẽ hết hạn trong 30 ngày tới (cụm gia hạn).`
          : counts.expiring30dCount === 1
            ? 'Có 1 chứng chỉ sẽ hết hạn trong 30 ngày tới.'
            : 'Không có chứng chỉ nào hết hạn trong 30 ngày tới.',
    },
    {
      code: 'cert_missing_evidence_file',
      severity: counts.missingEvidenceCount > 0 ? 'warn' : 'info',
      count: counts.missingEvidenceCount,
      message:
        counts.missingEvidenceCount > 0
          ? `Có ${counts.missingEvidenceCount} chứng chỉ hoặc mục bắt buộc chưa đính kèm tệp minh chứng.`
          : 'Tất cả chứng chỉ và mục bắt buộc đang hiệu lực đều đã có tệp minh chứng.',
    },
    {
      code: 'skill_single_point_of_failure',
      severity: counts.singlePointOfFailureCount > 0 ? 'warn' : 'info',
      count: counts.singlePointOfFailureCount,
      message:
        counts.singlePointOfFailureCount > 0
          ? `Có ${counts.singlePointOfFailureCount} kỹ năng hoặc chứng chỉ bắt buộc chỉ phụ thuộc vào 1 nhân sự duy nhất.`
          : 'Chưa phát hiện rủi ro phụ thuộc 1 nhân sự duy nhất trên kỹ năng/chứng chỉ bắt buộc.',
    },
  ];
}

export interface HrCertificateOrgContext {
  localizationPack: 'vn' | 'global';
  orgTimezone: string;
  asOfDate: string;
}

export async function loadCertificateOrgContext(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  now: Date,
): Promise<HrCertificateOrgContext> {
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
  const asOfDate = localDateInTimeZone(now, orgTimezone);
  return { localizationPack, orgTimezone, asOfDate };
}

export interface HrCertificateComplianceSource {
  todayVn: string;
  asOfDate: string;
  orgTimezone: string;
  localizationPack: 'vn' | 'global';
  activeEmployees: number;
  totalValid: number;
  expiredCount: number;
  expiring30dCount: number;
  expiring60dCount: number;
  expiredMandatoryCount: number;
  missingEvidenceCount: number;
  singlePointOfFailureCount: number;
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
    recordKind: HrCertificateRecordKind;
    isMandatory: boolean;
    hasEvidenceFile: boolean;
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

const certificateFileNotFound = () =>
  new DomainError('HR_CERTIFICATE_FILE_NOT_FOUND', 404, 'Không tìm thấy tệp minh chứng này trong tổ chức');

const ALLOWED_CERTIFICATE_FILE_SOURCES = ['hr_evidence', 'upload'] as const;

const certificateFileInvalidSource = () =>
  new DomainError(
    'FILE_SOURCE_CONFLICT',
    409,
    'Tệp này thuộc mục đích khác trong tổ chức; hãy tải lên tệp minh chứng nhân sự mới',
  );

async function assertCertificateFileAllowed(
  ctx: QueryContext,
  fileId: string | null,
  employeeLegalEntityId: string,
): Promise<void> {
  if (fileId === null) return;
  let row: { id: string; source: string; upload_entity_id: string | null };
  try {
    row = await readAccessibleOrgFile(ctx, fileId);
  } catch (err) {
    if (err instanceof DomainError && err.code === 'NOT_FOUND') {
      throw certificateFileNotFound();
    }
    throw err;
  }
  if (!(ALLOWED_CERTIFICATE_FILE_SOURCES as readonly string[]).includes(row.source)) {
    throw certificateFileInvalidSource();
  }
  if (
    row.source === 'hr_evidence' &&
    row.upload_entity_id !== null &&
    row.upload_entity_id !== employeeLegalEntityId
  ) {
    throw new DomainError(
      'HR_CERTIFICATE_FILE_ENTITY_MISMATCH',
      409,
      'Tệp minh chứng này đã được gắn với pháp nhân khác trong tổ chức',
    );
  }
}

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

    const orgCtx = await loadCertificateOrgContext(ctx, new Date());
    const todayVn = orgCtx.asOfDate;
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
        'c.record_kind',
        'c.skill_area',
        'c.proficiency_level',
        'c.training_hours',
        'c.completion_status',
        'c.is_mandatory',
        'c.file_id',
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
    if (input.recordKind) {
      q = q.where('c.record_kind', '=', input.recordKind);
    }
    if (input.completionStatus) {
      q = q.where('c.completion_status', '=', input.completionStatus);
    }
    if (input.isMandatory !== undefined) {
      q = q.where('c.is_mandatory', '=', input.isMandatory);
    }
    if (input.skillArea) {
      q = q.where('c.skill_area', '=', input.skillArea);
    }
    if (input.missingEvidenceOnly) {
      q = q
        .where('c.file_id', 'is', null)
        .where((eb) =>
          eb.or([eb('c.is_mandatory', '=', true), eb('c.record_kind', '=', 'certificate')]),
        );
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
        if (r.completion_status === 'completed' && daysRemaining !== null) {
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
        recordKind: r.record_kind,
        skillArea: r.skill_area,
        proficiencyLevel: r.proficiency_level,
        trainingHours: formatDecimalHours(r.training_hours),
        completionStatus: r.completion_status,
        isMandatory: r.is_mandatory,
        fileId: r.file_id,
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
      orgTimezone: orgCtx.orgTimezone,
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
      'record_kind',
      'skill_area',
      'proficiency_level',
      'training_hours',
      'completion_status',
      'is_mandatory',
      'file_id',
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

    const fileId = input.fileId ?? null;
    await assertCertificateFileAllowed(ctx, fileId, employee.legal_entity_id);

    const expiresOn = input.expiresOn ?? null;
    assertValidExpiryBounds(input.issuedOn, expiresOn);
    const reminderDays = input.renewalReminderDays ?? 30;
    const recordKind: HrCertificateRecordKind = input.recordKind ?? 'certificate';
    const completionStatus: HrCertificateCompletionStatus = input.completionStatus ?? 'completed';
    const isMandatory = input.isMandatory ?? false;
    const skillArea = input.skillArea ? sanitizeNoEmDash(input.skillArea) : null;
    const proficiencyLevel = input.proficiencyLevel ?? null;
    const trainingHours = formatDecimalHours(input.trainingHours ?? null);
    const id = randomUUID();

    await ctx.trx
      .insertInto('ludy_hr.employee_certificate')
      .values({
        org_id: ctx.orgId,
        id,
        legal_entity_id: employee.legal_entity_id,
        employee_id: input.employeeId,
        category: input.category,
        record_kind: recordKind,
        skill_area: skillArea,
        proficiency_level: proficiencyLevel,
        training_hours: trainingHours,
        completion_status: completionStatus,
        is_mandatory: isMandatory,
        file_id: fileId,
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
      recordKind,
      completionStatus,
      isMandatory,
      hasEvidenceFile: fileId !== null,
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
      'record_kind',
      'skill_area',
      'proficiency_level',
      'training_hours',
      'completion_status',
      'is_mandatory',
      'file_id',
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

    const nextFileId = input.fileId !== undefined ? input.fileId : existing.file_id;
    if (input.fileId !== undefined && input.fileId !== existing.file_id) {
      await assertCertificateFileAllowed(ctx, nextFileId, employee.legal_entity_id);
    }

    const nextCategory = input.category ?? existing.category;
    const nextRecordKind = input.recordKind ?? existing.record_kind;
    const nextSkillArea =
      input.skillArea !== undefined
        ? input.skillArea
          ? sanitizeNoEmDash(input.skillArea)
          : null
        : existing.skill_area;
    const nextProficiencyLevel =
      input.proficiencyLevel !== undefined ? input.proficiencyLevel : existing.proficiency_level;
    const nextTrainingHours =
      input.trainingHours !== undefined
        ? formatDecimalHours(input.trainingHours)
        : existing.training_hours;
    const nextCompletionStatus = input.completionStatus ?? existing.completion_status;
    const nextIsMandatory = input.isMandatory ?? existing.is_mandatory;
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

    try {
      await ctx.trx
        .updateTable('ludy_hr.employee_certificate')
        .set({
          category: nextCategory,
          record_kind: nextRecordKind,
          skill_area: nextSkillArea,
          proficiency_level: nextProficiencyLevel,
          training_hours: nextTrainingHours,
          completion_status: nextCompletionStatus,
          is_mandatory: nextIsMandatory,
          file_id: nextFileId,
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
    } catch (error) {
      const pg = error as { code?: string; message?: string };
      if (pg.code === '23514' && pg.message?.includes('HR_CERTIFICATE_FILE_HISTORY_LIMIT')) {
        throw new DomainError(
          'HR_CERTIFICATE_FILE_HISTORY_LIMIT',
          409,
          'Chứng chỉ này đã đạt giới hạn 500 lần thay tệp đính kèm; hãy tạo bản ghi mới hoặc gia hạn thay thế',
        );
      }
      throw error;
    }

    ctx.audit({
      certificateId: input.certificateId,
      employeeId: existing.employee_id,
      category: nextCategory,
      recordKind: nextRecordKind,
      completionStatus: nextCompletionStatus,
      isMandatory: nextIsMandatory,
      hasEvidenceFile: nextFileId !== null,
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
      'record_kind',
      'skill_area',
      'proficiency_level',
      'training_hours',
      'completion_status',
      'is_mandatory',
      'file_id',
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

    // Require explicit evidence file on renewal instead of silently reusing a superseded file.
    const nextFileId = input.fileId !== undefined ? input.fileId : null;
    if (nextFileId !== null) {
      await assertCertificateFileAllowed(ctx, nextFileId, employee.legal_entity_id);
    }

    const nextReminder = input.renewalReminderDays ?? existing.renewal_reminder_days;
    const nextRecordKind = input.recordKind ?? existing.record_kind;
    const nextSkillArea =
      input.skillArea !== undefined
        ? input.skillArea
          ? sanitizeNoEmDash(input.skillArea)
          : null
        : existing.skill_area;
    const nextProficiencyLevel =
      input.proficiencyLevel !== undefined ? input.proficiencyLevel : existing.proficiency_level;
    const nextTrainingHours =
      input.trainingHours !== undefined
        ? formatDecimalHours(input.trainingHours)
        : existing.training_hours;
    const nextCompletionStatus = input.completionStatus ?? 'completed';
    if (nextCompletionStatus !== 'completed') {
      throw new DomainError(
        'HR_CERTIFICATE_INVALID_RENEWAL_STATUS',
        422,
        'Bản gia hạn thay thế chứng chỉ phải ở trạng thái đã hoàn thành',
      );
    }
    const nextIsMandatory = input.isMandatory ?? existing.is_mandatory;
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
        record_kind: nextRecordKind,
        skill_area: nextSkillArea,
        proficiency_level: nextProficiencyLevel,
        training_hours: nextTrainingHours,
        completion_status: nextCompletionStatus,
        is_mandatory: nextIsMandatory,
        file_id: nextFileId,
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
      recordKind: nextRecordKind,
      completionStatus: nextCompletionStatus,
      isMandatory: nextIsMandatory,
      hasEvidenceFile: nextFileId !== null,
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

    const orgCtx = await loadCertificateOrgContext(ctx, new Date());
    const todayVn = orgCtx.asOfDate;

    let q = ctx.trx
      .selectFrom('ludy_hr.employee_certificate')
      .select([
        'id',
        'category',
        'record_kind',
        'skill_area',
        'proficiency_level',
        'training_hours',
        'completion_status',
        'is_mandatory',
        'file_id',
        'title',
        'issuer',
        'certificate_no',
        'issued_on',
        'expires_on',
        'renewal_reminder_days',
        'status',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', selfEmp.id);

    if (input.recordKind) {
      q = q.where('record_kind', '=', input.recordKind);
    }

    const rows = await q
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
        if (r.completion_status === 'completed') {
          if (expiryState === 'expired') counts.expired += 1;
          else if (expiryState === 'expiring_soon') counts.expiringSoon += 1;
        }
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
        recordKind: r.record_kind,
        skillArea: r.skill_area,
        proficiencyLevel: r.proficiency_level,
        trainingHours: formatDecimalHours(r.training_hours),
        completionStatus: r.completion_status,
        isMandatory: r.is_mandatory,
        fileId: r.file_id,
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

    return { todayVn, orgTimezone: orgCtx.orgTimezone, items, counts };
  },
});

export const certificateSkillsMatrix = defineQuery({
  name: 'hr.certificates.skills_matrix',
  input: zHrSkillsMatrixAsk,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrSkillsMatrixResult> => {
    userOf(ctx.actor);
    const orgCtx = await loadCertificateOrgContext(ctx, new Date());
    const language = input.language ?? (orgCtx.localizationPack === 'global' ? 'en' : 'vi');

    let empQ = ctx.trx
      .selectFrom('ludy_hr.payroll_employee as e')
      .leftJoin('ludy_hr.department as d', (join) =>
        join.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'),
      )
      .select(['e.id', 'e.display_name', 'd.name as department_name'])
      .where('e.org_id', '=', ctx.orgId)
      .where('e.erased_at', 'is', null)
      .where('e.status', '=', 'active')
      .where(legalEntityScopeSql('e.legal_entity_id'));

    if (input.legalEntityId) {
      empQ = empQ.where('e.legal_entity_id', '=', input.legalEntityId);
    }
    if (input.departmentId) {
      empQ = empQ.where('e.department_id', '=', input.departmentId);
    }

    let certQ = ctx.trx
      .selectFrom('ludy_hr.employee_certificate as c')
      .innerJoin('ludy_hr.payroll_employee as e', (join) =>
        join.onRef('e.org_id', '=', 'c.org_id').onRef('e.id', '=', 'c.employee_id'),
      )
      .select([
        'c.id',
        'c.employee_id',
        'c.category',
        'c.record_kind',
        'c.skill_area',
        'c.proficiency_level',
        'c.training_hours',
        'c.completion_status',
        'c.is_mandatory',
        'c.file_id',
        'c.expires_on',
        'c.renewal_reminder_days',
      ])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.status', '=', 'valid')
      .where('e.erased_at', 'is', null)
      .where('e.status', '=', 'active')
      .where(legalEntityScopeSql('c.legal_entity_id'));

    if (input.legalEntityId) {
      certQ = certQ.where('c.legal_entity_id', '=', input.legalEntityId);
    }
    if (input.departmentId) {
      certQ = certQ.where('e.department_id', '=', input.departmentId);
    }
    if (input.recordKind) {
      certQ = certQ.where('c.record_kind', '=', input.recordKind);
    }
    if (input.category) {
      certQ = certQ.where('c.category', '=', input.category);
    }
    if (input.mandatoryOnly) {
      certQ = certQ.where('c.is_mandatory', '=', true);
    }

    const activeEmps = await empQ
      .orderBy('e.display_name', 'asc')
      .orderBy('e.id', 'asc')
      .limit(500)
      .execute();

    const activeEmpIds = activeEmps.map((e) => e.id);
    const certRows =
      activeEmpIds.length === 0
        ? []
        : await certQ
            .select('c.issued_on')
            .where('c.employee_id', 'in', activeEmpIds)
            .orderBy(sql`c.expires_on ASC NULLS LAST`)
            .orderBy('c.id', 'asc')
            .limit(2000)
            .execute();

    const columnDefs = new Map<
      string,
      {
        key: string;
        label: string;
        category: HrCertificateCategory | null;
        skillArea: string | null;
        isMandatory: boolean;
      }
    >();

    const bestCells = new Map<string, Map<string, HrSkillsMatrixCell>>();
    const trainingHoursByEmp = new Map<string, DecimalValue>();
    let totalTrainingHoursDec = new Decimal(0);
    let missingEvidenceCount = 0;
    let expiredMandatoryCount = 0;
    let expiring30dCount = 0;

    for (const r of certRows) {
      const skillArea = r.skill_area?.trim() || null;
      const colKey = skillArea ? skillColumnKey(skillArea) : `cat:${r.category}`;
      const existingCol = columnDefs.get(colKey);
      if (!existingCol) {
        columnDefs.set(colKey, {
          key: colKey,
          label: skillArea ?? categoryLabel(r.category, language),
          category: r.category,
          skillArea,
          isMandatory: r.is_mandatory,
        });
      } else if (r.is_mandatory) {
        existingCol.isMandatory = true;
      }

      if (r.training_hours !== null) {
        const hrs = new Decimal(r.training_hours);
        totalTrainingHoursDec = totalTrainingHoursDec.plus(hrs);
        trainingHoursByEmp.set(r.employee_id, (trainingHoursByEmp.get(r.employee_id) ?? new Decimal(0)).plus(hrs));
      }

      if (isMissingEvidenceRecord(r)) {
        missingEvidenceCount += 1;
      }

      const issuedOn = iso(r.issued_on);
      const isNotYetEffective = issuedOn > orgCtx.asOfDate;
      const expiresOn = r.expires_on === null ? null : iso(r.expires_on);
      const { expiryState, daysRemaining } = computeCertificateExpiryState(
        'valid',
        expiresOn,
        orgCtx.asOfDate,
        r.renewal_reminder_days,
      );

      if (r.completion_status === 'completed' && !isNotYetEffective) {
        if (daysRemaining !== null && daysRemaining < 0 && r.is_mandatory) {
          expiredMandatoryCount += 1;
        }
        if (daysRemaining !== null && daysRemaining >= 0 && daysRemaining <= 30) {
          expiring30dCount += 1;
        }
      }

      let status: HrSkillsMatrixCellStatus;
      if (r.completion_status === 'enrolled' || isNotYetEffective) {
        status = 'enrolled';
      } else if (r.completion_status === 'in_progress') {
        status = 'in_progress';
      } else if (expiryState === 'expired') {
        status = 'expired';
      } else if (expiryState === 'expiring_soon') {
        status = 'expiring_soon';
      } else {
        status = 'valid';
      }

      const candidate: HrSkillsMatrixCell = {
        status,
        recordId: r.id,
        recordKind: r.record_kind,
        proficiencyLevel: r.proficiency_level,
        trainingHours: formatDecimalHours(r.training_hours),
        expiresOn,
        daysRemaining,
        hasEvidenceFile: r.file_id !== null,
        isMandatory: r.is_mandatory,
      };

      let empCells = bestCells.get(r.employee_id);
      if (!empCells) {
        empCells = new Map();
        bestCells.set(r.employee_id, empCells);
      }
      const prev = empCells.get(colKey);
      if (!prev) {
        empCells.set(colKey, candidate);
      } else {
        const statusCmp = CELL_STATUS_RANK[candidate.status] - CELL_STATUS_RANK[prev.status];
        const prevProf = prev.proficiencyLevel ? PROFICIENCY_RANK[prev.proficiencyLevel] : 0;
        const candProf = candidate.proficiencyLevel ? PROFICIENCY_RANK[candidate.proficiencyLevel] : 0;
        const shouldReplace =
          statusCmp > 0 ||
          (statusCmp === 0 && candProf > prevProf) ||
          (statusCmp === 0 &&
            candProf === prevProf &&
            (candidate.expiresOn ?? '9999-12-31') > (prev.expiresOn ?? '9999-12-31'));
        if (shouldReplace) {
          empCells.set(colKey, {
            ...candidate,
            isMandatory: candidate.isMandatory || prev.isMandatory,
          });
        } else if (candidate.isMandatory && !prev.isMandatory) {
          empCells.set(colKey, { ...prev, isMandatory: true });
        }
      }
    }

    const sortedColDefs = [...columnDefs.values()].sort((a, b) => {
      if (a.isMandatory !== b.isMandatory) return a.isMandatory ? -1 : 1;
      return a.label.localeCompare(b.label);
    });

    const columns: HrSkillsMatrixColumn[] = [];
    let singlePointOfFailureCount = 0;
    let totalPossibleCells = 0;
    let totalSatisfiedCells = 0;
    let totalMandatoryPossible = 0;
    let totalMandatorySatisfied = 0;

    for (const col of sortedColDefs) {
      let validHolders = 0;
      let expiringSoonHolders = 0;
      let expiredHolders = 0;
      let missingHolders = 0;

      for (const emp of activeEmps) {
        const cell = bestCells.get(emp.id)?.get(col.key);
        if (!cell) {
          missingHolders += 1;
        } else if (cell.status === 'valid') {
          validHolders += 1;
        } else if (cell.status === 'expiring_soon') {
          expiringSoonHolders += 1;
        } else if (cell.status === 'expired') {
          expiredHolders += 1;
        } else {
          missingHolders += 1;
        }
      }

      const satisfiedHolders = validHolders + expiringSoonHolders;
      totalPossibleCells += activeEmps.length;
      totalSatisfiedCells += satisfiedHolders;
      if (col.isMandatory) {
        totalMandatoryPossible += activeEmps.length;
        totalMandatorySatisfied += satisfiedHolders;
      }

      const spof =
        activeEmps.length >= 2 &&
        satisfiedHolders === 1 &&
        (col.isMandatory || col.skillArea !== null);
      if (spof) singlePointOfFailureCount += 1;

      columns.push({
        key: col.key,
        label: col.label,
        category: col.category,
        skillArea: col.skillArea,
        isMandatory: col.isMandatory,
        validHolders,
        expiringSoonHolders,
        expiredHolders,
        missingHolders,
        coveragePct: formatPct(satisfiedHolders, activeEmps.length),
        singlePointOfFailure: spof,
      });
    }

    const mandatoryColumns = columns.filter((c) => c.isMandatory);
    const employees: HrSkillsMatrixEmployeeRow[] = activeEmps.map((emp) => {
      const empCells = bestCells.get(emp.id);
      const cells: Record<string, HrSkillsMatrixCell> = {};
      let mandatorySatisfied = 0;

      for (const col of columns) {
        const found = empCells?.get(col.key);
        if (found) {
          cells[col.key] = { ...found, isMandatory: col.isMandatory || found.isMandatory };
          if (col.isMandatory && (found.status === 'valid' || found.status === 'expiring_soon')) {
            mandatorySatisfied += 1;
          }
        } else {
          cells[col.key] = {
            status: 'missing',
            recordId: null,
            recordKind: null,
            proficiencyLevel: null,
            trainingHours: null,
            expiresOn: null,
            daysRemaining: null,
            hasEvidenceFile: false,
            isMandatory: col.isMandatory,
          };
        }
      }

      const mandatoryTotal = mandatoryColumns.length;
      const mandatoryGaps = Math.max(0, mandatoryTotal - mandatorySatisfied);
      const readinessBase = mandatoryTotal > 0 ? mandatoryTotal : columns.length;
      const readinessSat =
        mandatoryTotal > 0
          ? mandatorySatisfied
          : columns.filter((c) => {
              const st = cells[c.key]?.status;
              return st === 'valid' || st === 'expiring_soon';
            }).length;

      return {
        employeeId: emp.id,
        employeeName: emp.display_name,
        departmentName: emp.department_name ?? null,
        cells,
        mandatoryTotal,
        mandatorySatisfied,
        mandatoryGaps,
        readinessPct: readinessBase === 0 ? '100.0' : formatPct(readinessSat, readinessBase),
        totalTrainingHours: (trainingHoursByEmp.get(emp.id) ?? new Decimal(0)).toDecimalPlaces(2).toFixed(2),
      };
    });

    const mandatoryGapCount = Math.max(0, totalMandatoryPossible - totalMandatorySatisfied);
    const deterministicChecks = buildMatrixDeterministicChecks(
      {
        expiredMandatoryCount,
        expiring30dCount,
        missingEvidenceCount,
        singlePointOfFailureCount,
      },
      language,
    );

    return {
      asOfDate: orgCtx.asOfDate,
      orgTimezone: orgCtx.orgTimezone,
      localizationPack: orgCtx.localizationPack,
      columns,
      employees,
      summary: {
        activeEmployees: activeEmps.length,
        trackedColumns: columns.length,
        mandatoryColumns: mandatoryColumns.length,
        overallCoveragePct: formatPct(totalSatisfiedCells, totalPossibleCells),
        mandatoryCoveragePct: totalMandatoryPossible === 0 ? '100.0' : formatPct(totalMandatorySatisfied, totalMandatoryPossible),
        mandatoryGapCount,
        missingEvidenceCount,
        singlePointOfFailureCount,
        expiredMandatoryCount,
        expiring30dCount,
        totalTrainingHours: totalTrainingHoursDec.toDecimalPlaces(2).toFixed(2),
      },
      deterministicChecks,
    };
  },
});

export const certificateComplianceSource = defineQuery({
  name: 'hr.certificates.compliance_source',
  input: zHrCertificateComplianceSummaryAsk,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrCertificateComplianceSource> => {
    userOf(ctx.actor);
    const orgCtx = await loadCertificateOrgContext(ctx, new Date());
    const todayVn = orgCtx.asOfDate;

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
        .select([
          'c.employee_id',
          'c.category',
          'c.record_kind',
          'c.skill_area',
          'c.completion_status',
          'c.is_mandatory',
          'c.file_id',
          'c.title',
          'c.issued_on',
          'c.expires_on',
        ])
        .where('c.org_id', '=', ctx.orgId)
        .where('c.status', '=', 'valid')
        .where('e.erased_at', 'is', null)
        .where('e.status', '=', 'active')
        .where(legalEntityScopeSql('c.legal_entity_id'))
        .where((eb) =>
          input.legalEntityId ? eb('c.legal_entity_id', '=', input.legalEntityId) : eb.val(true),
        )
        .orderBy(sql`c.expires_on ASC NULLS LAST`)
        .limit(2000)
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

    const holdersByTrackedKey = new Map<string, { tracked: boolean; holders: Set<string> }>();
    let expiredCount = 0;
    let expiring30dCount = 0;
    let expiring60dCount = 0;
    let expiredMandatoryCount = 0;
    let missingEvidenceCount = 0;
    const dueItems: HrCertificateComplianceSource['dueItems'] = [];

    for (const cert of certRows) {
      const bucket = catMap.get(cert.category)!;
      bucket.validCount += 1;
      if (isMissingEvidenceRecord(cert)) {
        missingEvidenceCount += 1;
      }

      const skillArea = cert.skill_area?.trim() || null;
      const colKey = skillArea ? skillColumnKey(skillArea) : `cat:${cert.category}`;
      let entry = holdersByTrackedKey.get(colKey);
      if (!entry) {
        entry = { tracked: cert.is_mandatory || skillArea !== null, holders: new Set() };
        holdersByTrackedKey.set(colKey, entry);
      } else if (cert.is_mandatory) {
        entry.tracked = true;
      }

      const issuedOn = iso(cert.issued_on);
      const isNotYetEffective = issuedOn > todayVn;
      const expiresOn = cert.expires_on === null ? null : iso(cert.expires_on);
      const expiryInfo =
        expiresOn === null
          ? { expiryState: 'no_expiry' as const, daysRemaining: null }
          : computeCertificateExpiryState('valid', expiresOn, todayVn, 60);

      if (
        cert.completion_status === 'completed' &&
        !isNotYetEffective &&
        expiryInfo.expiryState !== 'expired'
      ) {
        entry.holders.add(cert.employee_id);
      }

      if (
        cert.completion_status !== 'completed' ||
        isNotYetEffective ||
        expiresOn === null ||
        expiryInfo.daysRemaining === null
      ) {
        continue;
      }
      const { expiryState, daysRemaining } = expiryInfo;
      if (expiryState === 'expired') {
        expiredCount += 1;
        bucket.expiredCount += 1;
        if (cert.is_mandatory) {
          expiredMandatoryCount += 1;
        }
        if (dueItems.length < 30) {
          dueItems.push({
            alias: aliasMap.get(cert.employee_id) ?? 'E0',
            category: cert.category,
            recordKind: cert.record_kind,
            isMandatory: cert.is_mandatory,
            hasEvidenceFile: cert.file_id !== null,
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
            recordKind: cert.record_kind,
            isMandatory: cert.is_mandatory,
            hasEvidenceFile: cert.file_id !== null,
            title: cert.title,
            expiresOn,
            daysRemaining,
            state: 'expiring_soon',
          });
        }
      }
    }

    let singlePointOfFailureCount = 0;
    if (activeEmps.length >= 2) {
      for (const entry of holdersByTrackedKey.values()) {
        if (entry.tracked && entry.holders.size === 1) {
          singlePointOfFailureCount += 1;
        }
      }
    }

    return {
      todayVn,
      asOfDate: orgCtx.asOfDate,
      orgTimezone: orgCtx.orgTimezone,
      localizationPack: orgCtx.localizationPack,
      activeEmployees: activeEmps.length,
      totalValid: certRows.length,
      expiredCount,
      expiring30dCount,
      expiring60dCount,
      expiredMandatoryCount,
      missingEvidenceCount,
      singlePointOfFailureCount,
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
  certificateSkillsMatrix,
  certificateComplianceSource,
];
