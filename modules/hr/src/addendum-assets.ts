// SPDX-License-Identifier: AGPL-3.0-only
// Stage 6C (#4528): Contract addendums -> PDF/eSign handoff, career timeline, and asset handover checklist.
import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import {
  HR_TIMELINE_EVENT_KINDS,
  tableWrite,
  vietnamToday,
  zHrAddendumAiStatusAsk,
  zHrAddendumCheckAsk,
  zHrAddendumCheckAudit,
  zHrAddendumCreate,
  zHrAddendumIssue,
  zHrAddendumList,
  zHrAddendumPdfAsk,
  zHrAddendumUpdate,
  zHrAddendumVoid,
  zHrAssetAssign,
  zHrAssetClearanceAudit,
  zHrAssetClearanceSummaryAsk,
  zHrAssetLedgerAsk,
  zHrAssetList,
  zHrAssetUpdateStatus,
  zHrSelfAssetAcknowledge,
  zHrSelfAssetsAsk,
  zHrTimelineAsk,
  type HrAddendumEsignStatus,
  type HrAddendumStatus,
  type HrAddendumView,
  type HrAddendumWriteResult,
  type HrAssetLedgerResult,
  type HrAssetLedgerRow,
  type HrAssetStatus,
  type HrAssetView,
  type HrAssetWriteResult,
  type HrAddendumPdfResult,
  type HrJobPayChangeStatus,
  type HrSelfAssetAcknowledgeResult,
  type HrSelfAssetView,
  type HrTimelineEvent,
  type HrTimelineResult,
} from '@ludy/kernel-contract';
import { formatPayrollAmount, money, payrollCurrencyMinorUnits } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  addendumPdfFilename,
  renderContractAddendumPdf,
} from './addendum-pdf.ts';
import {
  defaultContractNumber,
  defaultEmployeeCode,
  sanitizeNoEmDash as sanitizeBaseNoEmDash,
} from './contract-pdf.ts';

const sanitizeNoEmDash = (value: string): string =>
  sanitizeBaseNoEmDash(value).replace(/[\u2013\u2014]/gu, '-');
import {
  MANAGERS,
  legalEntityScopeSql,
  loadEmployee,
  lockEmployeeErasure,
  requireActive,
  userOf,
} from './employees.ts';
import { rowHasPayChange } from './job-pay-changes.ts';
import { STAFF_ROLES, resolveSelfEmployee, selfNotLinked } from './leave-requests.ts';
import { hrManifest } from './manifest.ts';
import { isoDate as iso } from './payroll-dates.ts';

const isoTimestamp = (v: Date | string | null): string | null =>
  v === null ? null : v instanceof Date ? v.toISOString() : String(v);

const formatDecimalRate = (raw: string | null): string | null => {
  if (raw === null) return null;
  const parsed = money(raw);
  return parsed.isInteger() ? parsed.toFixed(0) : parsed.toFixed(2);
};

const parseNonNegativeRate = (raw: string | null | undefined): string | null => {
  if (raw === undefined || raw === null) return null;
  const parsed = money(raw);
  if (!parsed.isFinite() || parsed.isNegative()) {
    throw new DomainError('HR_ADDENDUM_INVALID_PAY_RATE', 422, 'Mức lương trong phụ lục phải lớn hơn hoặc bằng 0');
  }
  return parsed.toFixed(2);
};

const empTarget = (input: { employeeId: string }) => ({ type: 'hr.payroll_employee', id: input.employeeId });
const addendumTarget = (input: { addendumId: string }) => ({ type: 'hr.contract_addendum', id: input.addendumId });
const assetTarget = (input: { assetId: string }) => ({ type: 'hr.employee_asset_handover', id: input.assetId });

export interface HrAddendumCheckSource {
  employeeId: string;
  employmentId: string;
  contractType: string;
  employmentEffectiveFrom: string;
  currentTitle: string | null;
  currentBaseWage: string;
  addendumNumber: string;
  effectiveOn: string;
  changeSummary: string;
  previousPayRate: string | null;
  newPayRate: string | null;
  previousTitle: string | null;
  newTitle: string | null;
  forbiddenTerms: string[];
}

export function mapAddendumView(
  row: {
    id: string;
    employee_id: string;
    employment_id: string | null;
    legal_entity_id: string;
    addendum_number: string;
    effective_on: Date | string;
    change_summary: string;
    previous_pay_rate: string | null;
    new_pay_rate: string | null;
    previous_title: string | null;
    new_title: string | null;
    status: HrAddendumStatus;
    issued_at: Date | string | null;
    voided_at: Date | string | null;
    void_reason: string | null;
    sign_envelope_id: string | null;
    signed_pdf_file_id: string | null;
    esign_status: HrAddendumEsignStatus | null;
    synced_employment_id: string | null;
    synced_at: Date | string | null;
    created_by: string | null;
    created_at: Date | string;
    updated_at: Date | string;
  },
  linked?: { status: HrJobPayChangeStatus; hasPay: boolean } | null,
): HrAddendumView {
  return {
    id: row.id,
    employeeId: row.employee_id,
    employmentId: row.employment_id,
    legalEntityId: row.legal_entity_id,
    addendumNumber: row.addendum_number,
    effectiveOn: iso(row.effective_on),
    changeSummary: row.change_summary,
    previousPayRate: formatDecimalRate(row.previous_pay_rate),
    newPayRate: formatDecimalRate(row.new_pay_rate),
    previousTitle: row.previous_title,
    newTitle: row.new_title,
    status: row.status,
    issuedAt: isoTimestamp(row.issued_at),
    voidedAt: isoTimestamp(row.voided_at),
    voidReason: row.void_reason,
    signEnvelopeId: row.sign_envelope_id,
    signedPdfFileId: row.signed_pdf_file_id,
    esignStatus: row.esign_status,
    syncedEmploymentId: row.synced_employment_id,
    syncedAt: isoTimestamp(row.synced_at),
    linkedChangeStatus: linked?.status ?? null,
    linkedChangeHasPay: linked?.hasPay ?? null,
    createdBy: row.created_by,
    createdAt: isoTimestamp(row.created_at) ?? '',
    updatedAt: isoTimestamp(row.updated_at) ?? '',
  };
}

function isAssetOverdue(status: HrAssetStatus, returnDueOn: Date | string | null, todayVn: string): boolean {
  if (status !== 'assigned' || returnDueOn === null) return false;
  return iso(returnDueOn) < todayVn;
}

export interface HrAssetClearanceAiSource {
  employeeId: string;
  departmentName: string | null;
  jobTitle: string | null;
  employeeStatus: 'active' | 'ended';
  asOfDate: string;
  unreturnedCount: number;
  overdueCount: number;
  unacknowledgedCount: number;
  returnedCount: number;
  lostWaivedCount: number;
  unreturnedItems: ReadonlyArray<{
    assetCode: string;
    assetName: string;
    handedOverOn: string;
    returnDueOn: string | null;
    overdue: boolean;
    acknowledged: boolean;
    conditionOnIssue: string | null;
  }>;
  forbiddenNames: readonly string[];
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

function mapAssetView(
  row: {
    id: string;
    employee_id: string;
    legal_entity_id: string;
    asset_code: string;
    asset_name: string;
    serial_number: string | null;
    condition_on_issue: string | null;
    condition_on_return: string | null;
    warranty_expires_on: Date | string | null;
    return_due_on: Date | string | null;
    acknowledged_by_employee_at: Date | string | null;
    acknowledged_note: string | null;
    onboarding_submission_id: string | null;
    handed_over_on: Date | string;
    returned_on: Date | string | null;
    status: HrAssetStatus;
    notes: string | null;
    cleared_by: string | null;
    created_by: string | null;
    created_at: Date | string;
    updated_at: Date | string;
  },
  todayVn: string = vietnamToday(),
): HrAssetView {
  const returnDueOn = row.return_due_on === null ? null : iso(row.return_due_on);
  return {
    id: row.id,
    employeeId: row.employee_id,
    legalEntityId: row.legal_entity_id,
    assetCode: row.asset_code,
    assetName: row.asset_name,
    serialNumber: row.serial_number,
    conditionOnIssue: row.condition_on_issue,
    conditionOnReturn: row.condition_on_return,
    warrantyExpiresOn: row.warranty_expires_on === null ? null : iso(row.warranty_expires_on),
    returnDueOn,
    acknowledgedByEmployeeAt: isoTimestamp(row.acknowledged_by_employee_at),
    acknowledgedNote: row.acknowledged_note,
    onboardingSubmissionId: row.onboarding_submission_id,
    overdue: isAssetOverdue(row.status, returnDueOn, todayVn),
    handedOverOn: iso(row.handed_over_on),
    returnedOn: row.returned_on === null ? null : iso(row.returned_on),
    status: row.status,
    notes: row.notes,
    clearedBy: row.cleared_by,
    createdBy: row.created_by,
    createdAt: isoTimestamp(row.created_at) ?? '',
    updatedAt: isoTimestamp(row.updated_at) ?? '',
  };
}

async function assertEmployeeExists(ctx: QueryContext, employeeId: string) {
  const row = await ctx.trx
    .selectFrom('ludy_hr.payroll_employee')
    .select(['id', 'legal_entity_id', 'display_name', 'birth_date', 'job_title', 'status', 'ended_on', 'erased_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', employeeId)
    .executeTakeFirst();
  if (!row) throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy nhân viên này');
  return row;
}

export const addendumNotFound = () =>
  new DomainError('HR_ADDENDUM_NOT_FOUND', 404, 'Không tìm thấy phụ lục hợp đồng này');
const assetNotFound = () =>
  new DomainError('HR_ASSET_NOT_FOUND', 404, 'Không tìm thấy bản ghi bàn giao tài sản này');

async function preReadAndLockAddendum(ctx: CommandContext, addendumId: string) {
  const preRead = await ctx.trx
    .selectFrom('ludy_hr.contract_addendum')
    .select(['id', 'employee_id'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', addendumId)
    .executeTakeFirst();
  if (!preRead) throw addendumNotFound();
  await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);
  await loadEmployee(ctx, preRead.employee_id);
  // Canonical lock order matching job-pay-changes.ts and addendum-esign.ts:
  // lockEmployeeErasure -> employee_lifecycle_change FOR UPDATE -> contract_addendum FOR UPDATE.
  const linkedChange = await ctx.trx
    .selectFrom('ludy_hr.employee_lifecycle_change')
    .select(['id', 'status'])
    .where('org_id', '=', ctx.orgId)
    .where('contract_addendum_id', '=', addendumId)
    .forUpdate()
    .executeTakeFirst();
  const existing = await ctx.trx
    .selectFrom('ludy_hr.contract_addendum')
    .select(['id', 'employee_id', 'addendum_number', 'status', 'esign_status', 'synced_employment_id'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', addendumId)
    .forUpdate()
    .executeTakeFirst();
  if (!existing) throw addendumNotFound();
  return { ...existing, linkedChangeStatus: linkedChange?.status ?? null };
}

async function preReadAndLockAsset(ctx: CommandContext, assetId: string) {
  const preRead = await ctx.trx
    .selectFrom('ludy_hr.employee_asset_handover')
    .select(['id', 'employee_id'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', assetId)
    .executeTakeFirst();
  if (!preRead) throw assetNotFound();
  await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);
  await loadEmployee(ctx, preRead.employee_id);
  const existing = await ctx.trx
    .selectFrom('ludy_hr.employee_asset_handover')
    .select(['id', 'employee_id', 'asset_code', 'handed_over_on', 'status', 'notes'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', assetId)
    .forUpdate()
    .executeTakeFirst();
  if (!existing) throw assetNotFound();
  return existing;
}

export const addendumList = defineQuery({
  name: 'hr.addendum.list',
  input: zHrAddendumList,
  access: MANAGERS,
  sensitive: true,
  target: empTarget,
  handler: async (ctx, input): Promise<HrAddendumView[]> => {
    await assertEmployeeExists(ctx, input.employeeId);
    const rows = await ctx.trx
      .selectFrom('ludy_hr.contract_addendum')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .orderBy('effective_on', 'desc')
      .orderBy('created_at', 'desc')
      .limit(200)
      .execute();
    const linkedByAddendumId = new Map<string, { status: HrJobPayChangeStatus; hasPay: boolean }>();
    if (rows.length > 0) {
      const linkedRows = await ctx.trx
        .selectFrom('ludy_hr.employee_lifecycle_change')
        .select([
          'contract_addendum_id',
          'status',
          'previous_pay_basis',
          'new_pay_basis',
          'previous_base_wage',
          'new_base_wage',
          'previous_hourly_rate',
          'new_hourly_rate',
          'previous_piece_rate',
          'new_piece_rate',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('contract_addendum_id', 'in', rows.map((r) => r.id))
        .execute();
      for (const lc of linkedRows) {
        if (lc.contract_addendum_id !== null) {
          linkedByAddendumId.set(lc.contract_addendum_id, {
            status: lc.status as HrJobPayChangeStatus,
            hasPay: rowHasPayChange(lc),
          });
        }
      }
    }
    return rows.map((row) => mapAddendumView(row, linkedByAddendumId.get(row.id) ?? null));
  },
});

export const addendumCreate = defineCommand({
  name: 'hr.addendum.create',
  input: zHrAddendumCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: empTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'contract_addendum', [
      'id',
      'legal_entity_id',
      'employee_id',
      'employment_id',
      'addendum_number',
      'effective_on',
      'change_summary',
      'previous_pay_rate',
      'new_pay_rate',
      'previous_title',
      'new_title',
      'status',
      'issued_at',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrAddendumWriteResult> => {
    const actorUserId = userOf(ctx.actor);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, input.employeeId);
    const employee = await loadEmployee(ctx, input.employeeId);
    requireActive(employee);

    const employment = await ctx.trx
      .selectFrom('ludy_hr.payroll_employment')
      .select(['id', 'legal_entity_id', 'effective_from'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.employmentId)
      .where('employee_id', '=', input.employeeId)
      .executeTakeFirst();
    if (!employment || employment.legal_entity_id !== employee.legal_entity_id) {
      throw new DomainError(
        'HR_EMPLOYMENT_NOT_FOUND',
        404,
        'Không tìm thấy hợp đồng lao động tương ứng của nhân viên này',
      );
    }

    const prevPay = parseNonNegativeRate(input.previousPayRate);
    const nextPay = parseNonNegativeRate(input.newPayRate);
    const id = randomUUID();
    const status: HrAddendumStatus = input.issueImmediately ? 'issued' : 'draft';
    const issuedAt = input.issueImmediately ? ctx.now : null;

    try {
      await ctx.trx
        .insertInto('ludy_hr.contract_addendum')
        .values({
          org_id: ctx.orgId,
          id,
          legal_entity_id: employee.legal_entity_id,
          employee_id: input.employeeId,
          employment_id: employment.id,
          addendum_number: sanitizeNoEmDash(input.addendumNumber),
          effective_on: input.effectiveOn,
          change_summary: sanitizeNoEmDash(input.changeSummary),
          previous_pay_rate: prevPay,
          new_pay_rate: nextPay,
          previous_title: input.previousTitle ? sanitizeNoEmDash(input.previousTitle) : null,
          new_title: input.newTitle ? sanitizeNoEmDash(input.newTitle) : null,
          status,
          issued_at: issuedAt,
          voided_at: null,
          void_reason: null,
          created_by: actorUserId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .execute();
    } catch (error) {
      const pg = error as { code?: string; constraint?: string };
      if (pg.code === '23505') {
        throw new DomainError(
          'HR_ADDENDUM_NUMBER_TAKEN',
          409,
          'Số phụ lục hợp đồng này đã tồn tại trong pháp nhân',
        );
      }
      throw error;
    }

    ctx.audit({
      employeeId: input.employeeId,
      addendumId: id,
      employmentId: employment.id,
      addendumNumber: input.addendumNumber,
      effectiveOn: input.effectiveOn,
      status,
    });
    return { addendumId: id, status };
  },
});

export const addendumUpdate = defineCommand({
  name: 'hr.addendum.update',
  input: zHrAddendumUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: addendumTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'contract_addendum', [
      'effective_on',
      'change_summary',
      'previous_pay_rate',
      'new_pay_rate',
      'previous_title',
      'new_title',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrAddendumWriteResult> => {
    userOf(ctx.actor);
    const existing = await preReadAndLockAddendum(ctx, input.addendumId);

    if (existing.status !== 'draft') {
      throw new DomainError(
        'HR_ADDENDUM_NOT_DRAFT',
        409,
        'Chỉ chỉnh sửa được phụ lục đang ở trạng thái nháp',
      );
    }

    const mutatesLockedTerms =
      input.effectiveOn !== undefined ||
      input.previousPayRate !== undefined ||
      input.newPayRate !== undefined ||
      input.previousTitle !== undefined ||
      input.newTitle !== undefined;
    if (mutatesLockedTerms) {
      const linkedChange = await ctx.trx
        .selectFrom('ludy_hr.employee_lifecycle_change')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('contract_addendum_id', '=', existing.id)
        .executeTakeFirst();
      if (linkedChange) {
        throw new DomainError(
          'HR_ADDENDUM_LINKED_TERMS_LOCKED',
          409,
          'Phụ lục gắn với yêu cầu thay đổi công việc hoặc lương không được sửa ngày hiệu lực, mức lương hoặc chức danh',
        );
      }
    }

    const patch: {
      effective_on?: string;
      change_summary?: string;
      previous_pay_rate?: string | null;
      new_pay_rate?: string | null;
      previous_title?: string | null;
      new_title?: string | null;
      updated_at: Date;
    } = { updated_at: ctx.now };

    if (input.effectiveOn !== undefined) patch.effective_on = input.effectiveOn;
    if (input.changeSummary !== undefined) patch.change_summary = sanitizeNoEmDash(input.changeSummary);
    if (input.previousPayRate !== undefined) patch.previous_pay_rate = parseNonNegativeRate(input.previousPayRate);
    if (input.newPayRate !== undefined) patch.new_pay_rate = parseNonNegativeRate(input.newPayRate);
    if (input.previousTitle !== undefined) {
      patch.previous_title = input.previousTitle ? sanitizeNoEmDash(input.previousTitle) : null;
    }
    if (input.newTitle !== undefined) {
      patch.new_title = input.newTitle ? sanitizeNoEmDash(input.newTitle) : null;
    }

    await ctx.trx
      .updateTable('ludy_hr.contract_addendum')
      .set(patch)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.addendumId)
      .execute();

    ctx.audit({ addendumId: input.addendumId, employeeId: existing.employee_id, status: existing.status });
    return { addendumId: input.addendumId, status: existing.status };
  },
});

export const addendumIssue = defineCommand({
  name: 'hr.addendum.issue',
  input: zHrAddendumIssue,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: addendumTarget,
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'contract_addendum', ['status', 'issued_at', 'updated_at'])],
  handler: async (ctx, input): Promise<HrAddendumWriteResult> => {
    userOf(ctx.actor);
    const existing = await preReadAndLockAddendum(ctx, input.addendumId);

    if (existing.status !== 'draft') {
      throw new DomainError(
        'HR_ADDENDUM_NOT_DRAFT',
        409,
        'Phụ lục này đã được phát hành hoặc đã hủy, không thể phát hành lại',
      );
    }

    await ctx.trx
      .updateTable('ludy_hr.contract_addendum')
      .set({ status: 'issued', issued_at: ctx.now, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.addendumId)
      .execute();

    ctx.audit({
      addendumId: input.addendumId,
      employeeId: existing.employee_id,
      addendumNumber: existing.addendum_number,
      status: 'issued',
    });
    return { addendumId: input.addendumId, status: 'issued' };
  },
});

export const addendumVoid = defineCommand({
  name: 'hr.addendum.void',
  input: zHrAddendumVoid,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: addendumTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'contract_addendum', ['status', 'voided_at', 'void_reason', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<HrAddendumWriteResult> => {
    userOf(ctx.actor);
    const existing = await preReadAndLockAddendum(ctx, input.addendumId);

    if (existing.status === 'voided') {
      throw new DomainError('HR_ADDENDUM_ALREADY_VOIDED', 409, 'Phụ lục này đã bị hủy trước đó');
    }
    if (
      existing.synced_employment_id !== null ||
      (existing.esign_status === 'completed' &&
        (existing.linkedChangeStatus === 'scheduled' || existing.linkedChangeStatus === 'applied'))
    ) {
      throw new DomainError(
        'HR_ADDENDUM_SYNCED_IMMUTABLE',
        409,
        'Phụ lục này đã ký hoàn tất hoặc đã đồng bộ vào hợp đồng lương, không thể hủy',
      );
    }

    await ctx.trx
      .updateTable('ludy_hr.contract_addendum')
      .set({
        status: 'voided',
        voided_at: ctx.now,
        void_reason: sanitizeNoEmDash(input.reason),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.addendumId)
      .execute();

    ctx.audit({
      addendumId: input.addendumId,
      employeeId: existing.employee_id,
      addendumNumber: existing.addendum_number,
      status: 'voided',
    });
    return { addendumId: input.addendumId, status: 'voided' };
  },
});

export const addendumPdf = defineQuery({
  name: 'hr.addendum.pdf',
  input: zHrAddendumPdfAsk,
  access: MANAGERS,
  sensitive: true,
  target: addendumTarget,
  handler: async (ctx, input): Promise<HrAddendumPdfResult> => {
    const addendum = await ctx.trx
      .selectFrom('ludy_hr.contract_addendum')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.addendumId)
      .executeTakeFirst();
    if (!addendum) throw new DomainError('HR_ADDENDUM_NOT_FOUND', 404, 'Không tìm thấy phụ lục hợp đồng này');

    const employee = await assertEmployeeExists(ctx, addendum.employee_id);
    if (employee.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên này đã được xóa theo yêu cầu, không xuất lại PDF được');
    }

    const employment = addendum.employment_id
      ? await ctx.trx
          .selectFrom('ludy_hr.payroll_employment')
          .select(['id', 'effective_from'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', addendum.employment_id)
          .executeTakeFirst()
      : await ctx.trx
          .selectFrom('ludy_hr.payroll_employment')
          .select(['id', 'effective_from'])
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', '=', employee.id)
          .orderBy('effective_from', 'desc')
          .limit(1)
          .executeTakeFirst();

    const entity = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['name', 'tax_code'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', addendum.legal_entity_id)
      .executeTakeFirst();

    const employmentFrom = employment ? iso(employment.effective_from) : null;
    const contractNumber = employment && employmentFrom ? defaultContractNumber(employmentFrom, employment.id) : null;
    const bytes = renderContractAddendumPdf({
      addendumNumber: addendum.addendum_number,
      effectiveOn: iso(addendum.effective_on),
      changeSummary: addendum.change_summary,
      previousPayRate: formatDecimalRate(addendum.previous_pay_rate),
      newPayRate: formatDecimalRate(addendum.new_pay_rate),
      previousTitle: addendum.previous_title,
      newTitle: addendum.new_title,
      contractNumber,
      contractEffectiveFrom: employmentFrom,
      legalEntityName: entity?.name ?? 'Doanh nghiệp',
      legalEntityTaxCode: entity?.tax_code ?? null,
      employeeName: employee.display_name,
      employeeBirthDate: employee.birth_date ? iso(employee.birth_date) : null,
      employeeCode: defaultEmployeeCode(employee.id),
      includeSignTags: input.includeSignTags ?? false,
    });

    const sha256 = createHash('sha256').update(bytes).digest('hex');
    return {
      addendumId: addendum.id,
      filename: addendumPdfFilename(employee.display_name, addendum.addendum_number),
      contentType: 'application/pdf',
      sha256,
      pdfBase64: Buffer.from(bytes).toString('base64'),
    };
  },
});

export const addendumCheckRead = defineQuery({
  name: 'hr.addendum.check.read',
  input: zHrAddendumCheckAsk,
  access: MANAGERS,
  sensitive: true,
  target: empTarget,
  handler: async (ctx, input): Promise<HrAddendumCheckSource> => {
    userOf(ctx.actor);
    const employee = await assertEmployeeExists(ctx, input.employeeId);
    if (employee.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên này đã được xóa theo yêu cầu');
    }

    const employment = await ctx.trx
      .selectFrom('ludy_hr.payroll_employment')
      .select(['id', 'legal_entity_id', 'effective_from', 'contract_type', 'base_wage'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.employmentId)
      .where('employee_id', '=', input.employeeId)
      .executeTakeFirst();
    if (!employment || employment.legal_entity_id !== employee.legal_entity_id) {
      throw new DomainError('HR_EMPLOYMENT_NOT_FOUND', 404, 'Không tìm thấy hợp đồng lao động tương ứng của nhân viên này');
    }

    const forbiddenTerms: string[] = [];
    if (employee.display_name && employee.display_name.trim().length > 1) {
      forbiddenTerms.push(employee.display_name.trim());
    }

    return {
      employeeId: employee.id,
      employmentId: employment.id,
      contractType: employment.contract_type,
      employmentEffectiveFrom: iso(employment.effective_from),
      currentTitle: employee.job_title,
      currentBaseWage: formatDecimalRate(employment.base_wage) ?? '0',
      addendumNumber: input.addendumNumber ?? '',
      effectiveOn: input.effectiveOn ?? '',
      changeSummary: input.changeSummary ?? '',
      previousPayRate:
        input.previousPayRate !== undefined ? input.previousPayRate : formatDecimalRate(employment.base_wage),
      newPayRate: input.newPayRate ?? null,
      previousTitle: input.previousTitle !== undefined ? input.previousTitle : employee.job_title,
      newTitle: input.newTitle ?? null,
      forbiddenTerms,
    };
  },
});

export const addendumAiStatus = defineQuery({
  name: 'hr.addendum.ai_status',
  input: zHrAddendumAiStatusAsk,
  access: MANAGERS,
  handler: async (ctx): Promise<{ aiStopped: boolean }> => {
    userOf(ctx.actor);
    const { rows } = await sql<{ ai_stopped: boolean }>`
      SELECT
        (
          ludy_kernel.global_kill_switch_on('ai')
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.kill_switch k
             WHERE k.org_id = ${ctx.orgId}::uuid
               AND k.released_at IS NULL
               AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'hr'))
          )
        ) AS ai_stopped
    `.execute(ctx.trx);
    return { aiStopped: rows[0]?.ai_stopped === true };
  },
});

export const addendumCheckAudit = defineCommand({
  name: 'hr.addendum.check.audit',
  input: zHrAddendumCheckAudit,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  target: empTarget,
  handler: async (ctx, input): Promise<{ ok: true }> => {
    ctx.audit({
      employeeId: input.employeeId,
      employmentId: input.employmentId,
      readyToIssue: input.readyToIssue,
      findingsCount: input.findingsCount,
      aiReason: input.aiReason,
    });
    return { ok: true };
  },
});

export const timelineGet = defineQuery({
  name: 'hr.timeline.get',
  input: zHrTimelineAsk,
  access: MANAGERS,
  sensitive: true,
  target: empTarget,
  handler: async (ctx, input): Promise<HrTimelineResult> => {
    const [employee, tenant] = await Promise.all([
      assertEmployeeExists(ctx, input.employeeId),
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select('base_currency')
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirstOrThrow(),
    ]);
    const erased = employee.erased_at !== null;
    const orgCurrency = tenant.base_currency;
    const canViewPayroll = ctx.role === 'owner' || ctx.role === 'admin';
    const salaryVisible = canViewPayroll && input.includeSalary !== false;

    const [employments, probations, addendums, lifecycleChanges, recognitions, offboardingTasks] =
      await Promise.all([
        ctx.trx
          .selectFrom('ludy_hr.payroll_employment')
          .select(['id', 'effective_from', 'contract_type', 'base_wage', 'created_at'])
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', '=', input.employeeId)
          .orderBy('effective_from', 'asc')
          .orderBy('created_at', 'asc')
          .limit(200)
          .execute(),
        ctx.trx
          .selectFrom('ludy_hr.probation_review')
          .select(['id', 'probation_end_on', 'period_end', 'decision', 'extended_until', 'created_at'])
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', '=', input.employeeId)
          .orderBy('period_end', 'asc')
          .orderBy('created_at', 'asc')
          .limit(200)
          .execute(),
        ctx.trx
          .selectFrom('ludy_hr.contract_addendum')
          .select([
            'id',
            'addendum_number',
            'effective_on',
            'change_summary',
            'previous_pay_rate',
            'new_pay_rate',
            'previous_title',
            'new_title',
            'status',
            'esign_status',
            'synced_employment_id',
            'created_at',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', '=', input.employeeId)
          .where('status', '=', 'issued')
          .orderBy('effective_on', 'asc')
          .orderBy('created_at', 'asc')
          .limit(200)
          .execute(),
        ctx.trx
          .selectFrom('ludy_hr.employee_lifecycle_change')
          .select([
            'id',
            'change_kind',
            'effective_on',
            'status',
            'currency',
            'previous_job_title',
            'new_job_title',
            'previous_pay_basis',
            'new_pay_basis',
            'previous_base_wage',
            'new_base_wage',
            'previous_hourly_rate',
            'new_hourly_rate',
            'previous_piece_rate',
            'new_piece_rate',
            'reason_code',
            'contract_addendum_id',
            'applied_employment_id',
            'created_at',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', '=', input.employeeId)
          .orderBy('effective_on', 'asc')
          .orderBy('created_at', 'asc')
          .limit(200)
          .execute(),
        ctx.trx
          .selectFrom('ludy_hr.employee_recognition_discipline')
          .select(['id', 'entry_kind', 'discipline_form', 'title', 'issued_on', 'status', 'created_at'])
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', '=', input.employeeId)
          .where('status', '!=', 'revoked')
          .orderBy('issued_on', 'asc')
          .orderBy('created_at', 'asc')
          .limit(200)
          .execute(),
        ctx.trx
          .selectFrom('ludy_hr.offboarding_task')
          .select(['id', 'title', 'category', 'status', 'due_on', 'completed_at', 'created_at'])
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', '=', input.employeeId)
          .where('status', '!=', 'cancelled')
          .orderBy('created_at', 'asc')
          .limit(200)
          .execute(),
      ]);

    const events: Array<{ event: HrTimelineEvent; rank: number; sortAt: string }> = [];

    for (const empRow of employments) {
      const occurredOn = iso(empRow.effective_from);
      const wageFormatted = formatDecimalRate(empRow.base_wage);
      events.push({
        rank: 0,
        sortAt: isoTimestamp(empRow.created_at) ?? '',
        event: {
          id: `employment:${empRow.id}`,
          kind: HR_TIMELINE_EVENT_KINDS[0],
          occurredOn,
          title: empRow.contract_type,
          subtitle: salaryVisible ? `${wageFormatted ?? '0'} ${orgCurrency}` : null,
          status: 'recorded',
          refId: empRow.id,
          metadata: {
            contractType: empRow.contract_type,
            baseWage: salaryVisible ? wageFormatted : null,
            currency: orgCurrency,
          },
        },
      });
    }

    for (const rev of probations) {
      const occurredOn = iso(rev.probation_end_on ?? rev.period_end);
      events.push({
        rank: 1,
        sortAt: isoTimestamp(rev.created_at) ?? '',
        event: {
          id: `probation:${rev.id}`,
          kind: HR_TIMELINE_EVENT_KINDS[1],
          occurredOn,
          title: rev.decision,
          subtitle: rev.extended_until ? iso(rev.extended_until) : null,
          status: rev.decision,
          refId: rev.id,
          metadata: {
            decision: rev.decision,
            extendedUntil: rev.extended_until ? iso(rev.extended_until) : null,
          },
        },
      });
    }

    for (const add of addendums) {
      const occurredOn = iso(add.effective_on);
      events.push({
        rank: 2,
        sortAt: isoTimestamp(add.created_at) ?? '',
        event: {
          id: `addendum:${add.id}`,
          kind: HR_TIMELINE_EVENT_KINDS[2],
          occurredOn,
          title: add.addendum_number,
          subtitle: erased || !salaryVisible ? null : add.change_summary,
          status: add.esign_status ?? add.status,
          refId: add.id,
          metadata: {
            addendumNumber: add.addendum_number,
            currency: orgCurrency,
            previousPayRate: salaryVisible ? formatDecimalRate(add.previous_pay_rate) : null,
            newPayRate: salaryVisible ? formatDecimalRate(add.new_pay_rate) : null,
            previousTitle: erased ? null : add.previous_title,
            newTitle: erased ? null : add.new_title,
            esignStatus: add.esign_status,
            syncedEmploymentId: add.synced_employment_id,
          },
        },
      });
    }

    for (const chg of lifecycleChanges) {
      const occurredOn = iso(chg.effective_on);
      const prevPayBasis = chg.previous_pay_basis ?? chg.new_pay_basis ?? 'monthly';
      const newPayBasis = chg.new_pay_basis ?? chg.previous_pay_basis ?? 'monthly';
      const prevPayRaw =
        prevPayBasis === 'monthly'
          ? chg.previous_base_wage
          : prevPayBasis === 'hourly'
            ? chg.previous_hourly_rate
            : chg.previous_piece_rate;
      const newPayRaw =
        newPayBasis === 'monthly'
          ? chg.new_base_wage
          : newPayBasis === 'hourly'
            ? chg.new_hourly_rate
            : chg.new_piece_rate;
      const chgMinorUnits = payrollCurrencyMinorUnits(chg.currency);
      const prevPay =
        salaryVisible && prevPayRaw !== null ? formatPayrollAmount(money(prevPayRaw), chgMinorUnits) : null;
      const newPay =
        salaryVisible && newPayRaw !== null ? formatPayrollAmount(money(newPayRaw), chgMinorUnits) : null;

      let subtitle: string | null = null;
      if (!erased && chg.new_job_title) {
        subtitle = chg.previous_job_title
          ? `${chg.previous_job_title} -> ${chg.new_job_title}`
          : chg.new_job_title;
      } else if (salaryVisible && newPay !== null) {
        subtitle = prevPay !== null ? `${prevPay} -> ${newPay} ${chg.currency}` : `${newPay} ${chg.currency}`;
      }

      events.push({
        rank: 3,
        sortAt: isoTimestamp(chg.created_at) ?? '',
        event: {
          id: `lifecycle:${chg.id}`,
          kind: HR_TIMELINE_EVENT_KINDS[3],
          occurredOn,
          title: chg.change_kind,
          subtitle,
          status: chg.status,
          refId: chg.id,
          metadata: {
            changeKind: chg.change_kind,
            reasonCode: chg.reason_code,
            currency: chg.currency,
            previousTitle: erased ? null : chg.previous_job_title,
            newTitle: erased ? null : chg.new_job_title,
            previousPayRate: prevPay,
            newPayRate: newPay,
            contractAddendumId: chg.contract_addendum_id,
            appliedEmploymentId: chg.applied_employment_id,
          },
        },
      });
    }

    for (const rec of recognitions) {
      const occurredOn = iso(rec.issued_on);
      events.push({
        rank: 4,
        sortAt: isoTimestamp(rec.created_at) ?? '',
        event: {
          id: `recognition:${rec.id}`,
          kind: HR_TIMELINE_EVENT_KINDS[4],
          occurredOn,
          title: erased ? '[erased]' : rec.title,
          subtitle: rec.discipline_form ?? rec.entry_kind,
          status: rec.status,
          refId: rec.id,
          metadata: {
            entryKind: rec.entry_kind,
            disciplineForm: rec.discipline_form,
          },
        },
      });
    }

    if (employee.ended_on !== null) {
      events.push({
        rank: 5,
        sortAt: `${iso(employee.ended_on)}T00:00:00.000Z`,
        event: {
          id: `offboarding:employee:${employee.id}`,
          kind: HR_TIMELINE_EVENT_KINDS[5],
          occurredOn: iso(employee.ended_on),
          title: 'offboarding',
          subtitle: null,
          status: employee.status,
          refId: employee.id,
          metadata: {},
        },
      });
    }

    for (const task of offboardingTasks) {
      const occurredOn = task.due_on
        ? iso(task.due_on)
        : task.completed_at
          ? iso(task.completed_at)
          : iso(task.created_at);
      events.push({
        rank: 6,
        sortAt: isoTimestamp(task.created_at) ?? '',
        event: {
          id: `offboarding:task:${task.id}`,
          kind: HR_TIMELINE_EVENT_KINDS[5],
          occurredOn,
          title: erased ? '[erased]' : task.title,
          subtitle: task.category,
          status: task.status,
          refId: task.id,
          metadata: {},
        },
      });
    }

    events.sort((a, b) => {
      if (a.event.occurredOn !== b.event.occurredOn) {
        return a.event.occurredOn.localeCompare(b.event.occurredOn);
      }
      if (a.rank !== b.rank) return a.rank - b.rank;
      if (a.sortAt !== b.sortAt) return a.sortAt.localeCompare(b.sortAt);
      return a.event.id.localeCompare(b.event.id);
    });

    return {
      employeeId: input.employeeId,
      currency: orgCurrency,
      salaryVisible,
      events: events.map((item) => item.event),
    };
  },
});

export const assetList = defineQuery({
  name: 'hr.assets.list',
  input: zHrAssetList,
  access: MANAGERS,
  sensitive: true,
  target: empTarget,
  handler: async (ctx, input): Promise<HrAssetView[]> => {
    await assertEmployeeExists(ctx, input.employeeId);
    const todayVn = vietnamToday();
    const rows = await ctx.trx
      .selectFrom('ludy_hr.employee_asset_handover')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', input.employeeId)
      .orderBy('handed_over_on', 'desc')
      .orderBy('created_at', 'desc')
      .limit(200)
      .execute();
    return rows.map((r) => mapAssetView(r, todayVn));
  },
});

export const assetLedger = defineQuery({
  name: 'hr.assets.ledger',
  input: zHrAssetLedgerAsk,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrAssetLedgerResult> => {
    const todayVn = vietnamToday();
    const aggRow = await ctx.trx
      .selectFrom('ludy_hr.employee_asset_handover as a')
      .select([
        sql<number>`pg_catalog.count(*) FILTER (WHERE a.status = 'assigned')::int`.as('assigned_count'),
        sql<number>`pg_catalog.count(*) FILTER (WHERE a.status = 'assigned' AND a.return_due_on IS NOT NULL AND a.return_due_on < ${todayVn}::date)::int`.as('overdue_count'),
        sql<number>`pg_catalog.count(*) FILTER (WHERE a.status = 'assigned' AND a.acknowledged_by_employee_at IS NULL)::int`.as('unacknowledged_count'),
        sql<number>`pg_catalog.count(*) FILTER (WHERE a.status = 'returned')::int`.as('returned_count'),
        sql<number>`pg_catalog.count(*) FILTER (WHERE a.status = 'lost_waived')::int`.as('lost_waived_count'),
      ])
      .where('a.org_id', '=', ctx.orgId)
      .where(legalEntityScopeSql('a.legal_entity_id'))
      .executeTakeFirst();

    let q = ctx.trx
      .selectFrom('ludy_hr.employee_asset_handover as a')
      .innerJoin('ludy_hr.payroll_employee as e', (join) =>
        join.onRef('e.org_id', '=', 'a.org_id').onRef('e.id', '=', 'a.employee_id'),
      )
      .leftJoin('ludy_hr.department as d', (join) =>
        join.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'),
      )
      .leftJoin('ludy_hr.onboarding_submission as ob', (join) =>
        join.onRef('ob.org_id', '=', 'a.org_id').onRef('ob.id', '=', 'a.onboarding_submission_id'),
      )
      .select([
        'a.id',
        'a.employee_id',
        'a.legal_entity_id',
        'a.asset_code',
        'a.asset_name',
        'a.serial_number',
        'a.condition_on_issue',
        'a.condition_on_return',
        'a.warranty_expires_on',
        'a.return_due_on',
        'a.acknowledged_by_employee_at',
        'a.acknowledged_note',
        'a.onboarding_submission_id',
        'a.handed_over_on',
        'a.returned_on',
        'a.status',
        'a.notes',
        'a.cleared_by',
        'a.created_by',
        'a.created_at',
        'a.updated_at',
        'e.display_name as employee_name',
        'e.status as employee_status',
        'e.erased_at as employee_erased_at',
        'd.name as department_name',
        'ob.status as onboarding_submission_status',
      ])
      .where('a.org_id', '=', ctx.orgId)
      .where(legalEntityScopeSql('a.legal_entity_id'));

    if (input.employeeId !== undefined) {
      q = q.where('a.employee_id', '=', input.employeeId);
    }
    if (input.status !== undefined) {
      q = q.where('a.status', '=', input.status);
    }
    if (input.overdueOnly) {
      q = q
        .where('a.status', '=', 'assigned')
        .where('a.return_due_on', 'is not', null)
        .where('a.return_due_on', '<', todayVn);
    }
    if (input.unacknowledgedOnly) {
      q = q
        .where('a.status', '=', 'assigned')
        .where('a.acknowledged_by_employee_at', 'is', null);
    }

    const rawRows = await q
      .orderBy(sql`CASE WHEN a.status = 'assigned' THEN 0 ELSE 1 END`, 'asc')
      .orderBy(sql`a.return_due_on ASC NULLS LAST`)
      .orderBy('a.handed_over_on', 'desc')
      .orderBy('a.created_at', 'desc')
      .limit(input.limit ?? 200)
      .execute();

    const rows: HrAssetLedgerRow[] = rawRows.map((row) => {
      const erased = row.employee_erased_at !== null;
      const base = mapAssetView(
        {
          ...row,
          serial_number: erased ? null : row.serial_number,
          notes: erased ? null : row.notes,
          acknowledged_note: erased ? null : row.acknowledged_note,
        },
        todayVn,
      );
      return {
        ...base,
        employeeName: row.employee_name,
        employeeStatus: row.employee_status,
        departmentName: erased ? null : row.department_name,
        onboardingSubmissionStatus: row.onboarding_submission_status,
      };
    });

    return {
      asOfDate: todayVn,
      counts: {
        assigned: Number(aggRow?.assigned_count ?? 0),
        overdue: Number(aggRow?.overdue_count ?? 0),
        unacknowledged: Number(aggRow?.unacknowledged_count ?? 0),
        returned: Number(aggRow?.returned_count ?? 0),
        lostWaived: Number(aggRow?.lost_waived_count ?? 0),
      },
      rows,
    };
  },
});

export const assetAssign = defineCommand({
  name: 'hr.assets.assign',
  input: zHrAssetAssign,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: empTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_asset_handover', [
      'id',
      'legal_entity_id',
      'employee_id',
      'asset_code',
      'asset_name',
      'serial_number',
      'condition_on_issue',
      'condition_on_return',
      'warranty_expires_on',
      'return_due_on',
      'acknowledged_by_employee_at',
      'acknowledged_note',
      'onboarding_submission_id',
      'handed_over_on',
      'returned_on',
      'status',
      'notes',
      'cleared_by',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrAssetWriteResult> => {
    const actorUserId = userOf(ctx.actor);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, input.employeeId);
    const employee = await loadEmployee(ctx, input.employeeId);
    requireActive(employee);

    if (input.returnDueOn && input.returnDueOn < input.handedOverOn) {
      throw new DomainError(
        'HR_ASSET_RETURN_DUE_BEFORE_HANDOVER',
        422,
        'Hạn thu hồi tài sản dự kiến không thể trước ngày bàn giao',
      );
    }

    let onboardingSubmissionId: string | null = null;
    if (input.onboardingSubmissionId) {
      const ob = await ctx.trx
        .selectFrom('ludy_hr.onboarding_submission')
        .select(['id', 'employee_id', 'legal_entity_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.onboardingSubmissionId)
        .executeTakeFirst();
      if (!ob || ob.employee_id !== employee.id || ob.legal_entity_id !== employee.legal_entity_id) {
        throw new DomainError(
          'HR_ONBOARDING_NOT_FOUND',
          404,
          'Không tìm thấy phiếu xác nhận nhận việc tương ứng của nhân viên này',
        );
      }
      onboardingSubmissionId = ob.id;
    }

    const id = randomUUID();
    await ctx.trx
      .insertInto('ludy_hr.employee_asset_handover')
      .values({
        org_id: ctx.orgId,
        id,
        legal_entity_id: employee.legal_entity_id,
        employee_id: input.employeeId,
        asset_code: sanitizeNoEmDash(input.assetCode),
        asset_name: sanitizeNoEmDash(input.assetName),
        serial_number: input.serialNumber ? sanitizeNoEmDash(input.serialNumber) : null,
        condition_on_issue: input.conditionOnIssue ? sanitizeNoEmDash(input.conditionOnIssue) : null,
        condition_on_return: null,
        warranty_expires_on: input.warrantyExpiresOn ?? null,
        return_due_on: input.returnDueOn ?? null,
        acknowledged_by_employee_at: null,
        acknowledged_note: null,
        onboarding_submission_id: onboardingSubmissionId,
        handed_over_on: input.handedOverOn,
        returned_on: null,
        status: 'assigned',
        notes: input.notes ? sanitizeNoEmDash(input.notes) : null,
        cleared_by: null,
        created_by: actorUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .execute();

    ctx.audit({
      employeeId: input.employeeId,
      assetId: id,
      assetCode: input.assetCode,
      handedOverOn: input.handedOverOn,
      returnDueOn: input.returnDueOn ?? null,
      hasOnboardingLink: onboardingSubmissionId !== null,
      status: 'assigned',
    });
    return { assetId: id, status: 'assigned' };
  },
});

export const assetUpdateStatus = defineCommand({
  name: 'hr.assets.update_status',
  input: zHrAssetUpdateStatus,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: assetTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_asset_handover', [
      'status',
      'returned_on',
      'condition_on_return',
      'notes',
      'cleared_by',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrAssetWriteResult> => {
    const actorUserId = userOf(ctx.actor);
    const existing = await preReadAndLockAsset(ctx, input.assetId);

    if (existing.status !== 'assigned') {
      throw new DomainError('HR_ASSET_ALREADY_CLEARED', 409, 'Tài sản này đã được xác nhận thu hồi hoặc thanh lý trước đó');
    }

    const handedOverOn = iso(existing.handed_over_on);
    const returnedOn =
      input.status === 'returned'
        ? input.returnedOn ?? vietnamToday()
        : input.returnedOn ?? null;

    if (returnedOn !== null && returnedOn < handedOverOn) {
      throw new DomainError(
        'HR_ASSET_RETURN_BEFORE_HANDOVER',
        422,
        'Ngày thu hồi tài sản không thể trước ngày bàn giao',
      );
    }

    const nextNotes =
      input.notes !== undefined
        ? input.notes
          ? sanitizeNoEmDash(input.notes)
          : null
        : existing.notes;
    const conditionOnReturn =
      input.conditionOnReturn !== undefined
        ? input.conditionOnReturn
          ? sanitizeNoEmDash(input.conditionOnReturn)
          : null
        : null;

    await ctx.trx
      .updateTable('ludy_hr.employee_asset_handover')
      .set({
        status: input.status,
        returned_on: returnedOn,
        ...(input.conditionOnReturn !== undefined ? { condition_on_return: conditionOnReturn } : {}),
        notes: nextNotes,
        cleared_by: actorUserId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.assetId)
      .execute();

    ctx.audit({
      assetId: input.assetId,
      employeeId: existing.employee_id,
      assetCode: existing.asset_code,
      status: input.status,
      returnedOn,
    });
    return { assetId: input.assetId, status: input.status };
  },
});

export const selfAssetList = defineQuery({
  name: 'hr.self.assets.list',
  input: zHrSelfAssetsAsk,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx): Promise<HrSelfAssetView[]> => {
    const callerUserId = userOf(ctx.actor);
    const selfEmp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!selfEmp) throw selfNotLinked();
    const todayVn = vietnamToday();

    const rows = await ctx.trx
      .selectFrom('ludy_hr.employee_asset_handover')
      .select([
        'id',
        'asset_code',
        'asset_name',
        'serial_number',
        'condition_on_issue',
        'condition_on_return',
        'warranty_expires_on',
        'return_due_on',
        'acknowledged_by_employee_at',
        'acknowledged_note',
        'onboarding_submission_id',
        'handed_over_on',
        'returned_on',
        'status',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', selfEmp.id)
      .orderBy('handed_over_on', 'desc')
      .orderBy('created_at', 'desc')
      .limit(200)
      .execute();

    return rows.map((row) => {
      const returnDueOn = row.return_due_on === null ? null : iso(row.return_due_on);
      return {
        id: row.id,
        assetCode: row.asset_code,
        assetName: row.asset_name,
        serialNumber: row.serial_number,
        conditionOnIssue: row.condition_on_issue,
        conditionOnReturn: row.condition_on_return,
        warrantyExpiresOn: row.warranty_expires_on === null ? null : iso(row.warranty_expires_on),
        returnDueOn,
        acknowledgedByEmployeeAt: isoTimestamp(row.acknowledged_by_employee_at),
        acknowledgedNote: row.acknowledged_note,
        onboardingSubmissionId: row.onboarding_submission_id,
        overdue: isAssetOverdue(row.status, returnDueOn, todayVn),
        handedOverOn: iso(row.handed_over_on),
        returnedOn: row.returned_on === null ? null : iso(row.returned_on),
        status: row.status,
      };
    });
  },
});

export const selfAssetAcknowledge = defineCommand({
  name: 'hr.self.assets.acknowledge',
  input: zHrSelfAssetAcknowledge,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: assetTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_asset_handover', [
      'acknowledged_by_employee_at',
      'acknowledged_note',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrSelfAssetAcknowledgeResult> => {
    const callerUserId = userOf(ctx.actor);
    const selfEmp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!selfEmp) throw selfNotLinked();

    await lockEmployeeErasure(ctx.trx, ctx.orgId, selfEmp.id);
    const empRecord = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', selfEmp.id)
      .executeTakeFirst();
    if (!empRecord) {
      throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy nhân viên này');
    }
    if (empRecord.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên này đã được xóa theo yêu cầu');
    }

    const existing = await ctx.trx
      .selectFrom('ludy_hr.employee_asset_handover')
      .select([
        'id',
        'employee_id',
        'asset_code',
        'status',
        'acknowledged_by_employee_at',
        'acknowledged_note',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.assetId)
      .forUpdate()
      .executeTakeFirst();

    if (!existing || existing.employee_id !== selfEmp.id) {
      throw assetNotFound();
    }

    if (existing.acknowledged_by_employee_at !== null) {
      return {
        assetId: existing.id,
        status: existing.status,
        acknowledgedAt: isoTimestamp(existing.acknowledged_by_employee_at) ?? '',
        acknowledgedNote: existing.acknowledged_note,
      };
    }

    if (existing.status !== 'assigned') {
      throw new DomainError(
        'HR_ASSET_ALREADY_CLEARED',
        409,
        'Tài sản này đã được xác nhận thu hồi hoặc xử lý trước đó',
      );
    }

    const acknowledgedNote = input.note ? sanitizeNoEmDash(input.note) : null;
    await ctx.trx
      .updateTable('ludy_hr.employee_asset_handover')
      .set({
        acknowledged_by_employee_at: ctx.now,
        acknowledged_note: acknowledgedNote,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      assetId: existing.id,
      employeeId: selfEmp.id,
      assetCode: existing.asset_code,
    });
    return {
      assetId: existing.id,
      status: existing.status,
      acknowledgedAt: ctx.now.toISOString(),
      acknowledgedNote,
    };
  },
});

export const assetClearanceAiSource = defineQuery({
  name: 'hr.assets.clearance_ai_source',
  input: zHrAssetClearanceSummaryAsk,
  access: MANAGERS,
  sensitive: true,
  target: empTarget,
  handler: async (ctx, input): Promise<HrAssetClearanceAiSource> => {
    userOf(ctx.actor);
    const emp = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee as e')
      .leftJoin('ludy_hr.department as d', (join) =>
        join.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'),
      )
      .select([
        'e.id',
        'e.display_name',
        'e.job_title',
        'e.status',
        'e.erased_at',
        'd.name as department_name',
      ])
      .where('e.org_id', '=', ctx.orgId)
      .where('e.id', '=', input.employeeId)
      .executeTakeFirst();
    if (!emp) throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy nhân viên này');
    if (emp.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên này đã được xóa theo yêu cầu');
    }

    const todayVn = vietnamToday();
    const [{ rows: aiRows }, assetRows] = await Promise.all([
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
        .selectFrom('ludy_hr.employee_asset_handover')
        .select([
          'asset_code',
          'asset_name',
          'serial_number',
          'condition_on_issue',
          'return_due_on',
          'acknowledged_by_employee_at',
          'handed_over_on',
          'status',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', emp.id)
        .orderBy('handed_over_on', 'asc')
        .limit(200)
        .execute(),
    ]);

    const assignedRows = assetRows.filter((r) => r.status === 'assigned');
    const returnedCount = assetRows.filter((r) => r.status === 'returned').length;
    const lostWaivedCount = assetRows.filter((r) => r.status === 'lost_waived').length;
    const unreturnedItems = assignedRows.map((r) => {
      const due = r.return_due_on === null ? null : iso(r.return_due_on);
      return {
        assetCode: r.asset_code,
        assetName: r.asset_name,
        handedOverOn: iso(r.handed_over_on),
        returnDueOn: due,
        overdue: due !== null && due < todayVn,
        acknowledged: r.acknowledged_by_employee_at !== null,
        conditionOnIssue: r.condition_on_issue,
      };
    });

    const forbiddenSet = new Set<string>([emp.display_name]);
    for (const r of assetRows) {
      if (r.serial_number && r.serial_number.trim().length >= 3) {
        forbiddenSet.add(r.serial_number.trim());
      }
    }

    return {
      employeeId: emp.id,
      departmentName: emp.department_name ?? null,
      jobTitle: emp.job_title,
      employeeStatus: emp.status,
      asOfDate: todayVn,
      unreturnedCount: assignedRows.length,
      overdueCount: unreturnedItems.filter((i) => i.overdue).length,
      unacknowledgedCount: unreturnedItems.filter((i) => !i.acknowledged).length,
      returnedCount,
      lostWaivedCount,
      unreturnedItems,
      forbiddenNames: Array.from(forbiddenSet),
      aiStopped: aiRows[0]?.ai_stopped === true,
      aiBudgetSpent: aiRows[0]?.budget_spent === true,
    };
  },
});

export const assetClearanceAiAudit = defineCommand({
  name: 'hr.assets.clearance_audit',
  input: zHrAssetClearanceAudit,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  target: empTarget,
  handler: async (ctx, input): Promise<{ ok: true }> => {
    ctx.audit({
      employeeId: input.employeeId,
      aiStatus: input.aiStatus,
      unreturnedCount: input.unreturnedCount,
      overdueCount: input.overdueCount,
    });
    return { ok: true };
  },
});

export const hrAddendumAssetsCommands = [
  addendumCreate,
  addendumUpdate,
  addendumIssue,
  addendumVoid,
  addendumCheckAudit,
  assetAssign,
  assetUpdateStatus,
  selfAssetAcknowledge,
  assetClearanceAiAudit,
];

export const hrAddendumAssetsQueries = [
  addendumList,
  addendumPdf,
  addendumCheckRead,
  addendumAiStatus,
  timelineGet,
  assetList,
  assetLedger,
  selfAssetList,
  assetClearanceAiSource,
];
