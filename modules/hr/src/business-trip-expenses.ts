// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 8A (#5420, B1): post-trip business expense reimbursement (`ludy_hr.business_trip_expense`)
// extending Stage 6B `ludy_hr.business_trip_request`, with receipt OCR authorization/audit hooks and
// decimal-exact settlement via draft payroll (`expenseReimbursement`, non-taxable) or finance cash/bank voucher proposal.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  HR_ERASED_NAME,
  HR_TRIP_EXPENSE_DUPLICATE_REASONS,
  VOUCHER_COMMAND,
  tableWrite,
  zHrReceiptOcrAuditInput,
  zHrReceiptOcrAuthorizeInput,
  zHrSelfTripExpenseDuplicateCheck,
  zHrSelfTripExpenseList,
  zHrSelfTripExpenseSubmit,
  zHrTripExpenseApprove,
  zHrTripExpenseList,
  zHrTripExpenseRef,
  zHrTripExpenseReject,
  type HrApprovedTripOption,
  type HrReceiptAttachmentMeta,
  type HrReceiptOcrAllowedMime,
  type HrReceiptOcrAuthorizeResult,
  type HrSelfTripExpenseDuplicateCheckResult,
  type HrSelfTripExpenseListResult,
  type HrTripExpenseActionResult,
  type HrTripExpenseCategory,
  type HrTripExpenseDuplicateReason,
  type HrTripExpenseListResult,
  type HrTripExpenseSettlementMode,
  type HrTripExpenseStatus,
  type HrTripExpenseTotals,
  type HrTripExpenseView,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { MANAGERS, lockEmployeeErasure, userOf } from './employees.ts';
import { STAFF_ROLES, resolveSelfEmployee, selfNotLinked } from './leave-requests.ts';
import { hrManifest } from './manifest.ts';
import { isoDate as iso } from './payroll-dates.ts';
import { lockOvertimeRun, syncEmployeeDraftPayrollStage6b } from './payroll-run.ts';
import {
  assertDraftOrNoPayrollRun,
  assertStage6bNotSelfApprover,
  isSoleOwnerOrg,
  isoTimestamp,
  loadActiveEmployeeStatus,
  loadLockedPayrollMonths,
  normalizeStage6bMoney,
  requireStage6bRole,
} from './stage6b-shared.ts';

const expenseNotFound = () =>
  new DomainError('HR_TRIP_EXPENSE_NOT_FOUND', 404, 'Không tìm thấy khoản hoàn ứng công tác này');

const invalidExpenseState = (msg: string) =>
  new DomainError('HR_TRIP_EXPENSE_INVALID_STATE', 409, msg);

const tripNotFound = () =>
  new DomainError('HR_BUSINESS_TRIP_NOT_FOUND', 404, 'Không tìm thấy đơn công tác liên kết');

const tripNotApproved = () =>
  new DomainError(
    'HR_BUSINESS_TRIP_NOT_APPROVED',
    409,
    'Chỉ được lập chứng từ hoàn ứng cho đơn công tác đã được duyệt cuối',
  );

const CATEGORY_VI_LABELS: Record<HrTripExpenseCategory, string> = {
  transport: 'Đi lại',
  lodging: 'Lưu trú',
  meal: 'Ăn uống',
  client_hospitality: 'Tiếp khách',
  other: 'Chi phí khác',
};

interface RawExpenseRow {
  id: string;
  legal_entity_id: string;
  trip_request_id: string;
  trip_destination: string | null;
  trip_start_on: Date | string;
  trip_end_on: Date | string;
  trip_estimated_allowance: string;
  employee_id: string;
  employee_name: string | null;
  department_id: string | null;
  department_name: string | null;
  category: HrTripExpenseCategory;
  expense_on: Date | string;
  amount: string;
  vendor_name: string | null;
  invoice_number: string | null;
  description: string | null;
  receipt_filename: string | null;
  receipt_mime_type: HrReceiptOcrAllowedMime | null;
  receipt_size_bytes: number | null;
  receipt_sha256: string | null;
  ocr_suggested: boolean;
  status: HrTripExpenseStatus;
  settlement_mode: HrTripExpenseSettlementMode | null;
  settlement_month: string | null;
  payroll_run_id: string | null;
  finance_proposal_id: string | null;
  reviewed_by: string | null;
  reviewed_at: Date | string | null;
  decision_note: string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function buildReceiptMeta(row: RawExpenseRow): HrReceiptAttachmentMeta | null {
  if (
    row.receipt_filename === null ||
    row.receipt_mime_type === null ||
    row.receipt_size_bytes === null ||
    row.receipt_sha256 === null
  ) {
    return null;
  }
  return {
    filename: row.receipt_filename,
    mimeType: row.receipt_mime_type,
    sizeBytes: row.receipt_size_bytes,
    sha256: row.receipt_sha256,
  };
}

export function isUnrejectedExpenseStatus(status: HrTripExpenseStatus): boolean {
  return status === 'draft' || status === 'submitted' || status === 'approved';
}

export function normalizeExpenseInvoiceNumber(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

export interface DuplicateExpenseCandidate {
  id: string;
  status: HrTripExpenseStatus;
  invoiceNumber: string | null;
  amount: string;
  expenseOn: Date | string;
  receiptSha256: string | null;
}

export interface DuplicateExpenseInfo {
  duplicateWarning: boolean;
  duplicateMatchCount: number;
  duplicateReasons: HrTripExpenseDuplicateReason[];
}

const NO_DUPLICATE_INFO: DuplicateExpenseInfo = {
  duplicateWarning: false,
  duplicateMatchCount: 0,
  duplicateReasons: [],
};

export function evaluateExpenseDuplicates(
  targets: readonly DuplicateExpenseCandidate[],
  activePool: readonly DuplicateExpenseCandidate[],
): Map<string, DuplicateExpenseInfo> {
  const byTuple = new Map<string, string[]>();
  const bySha = new Map<string, string[]>();

  for (const item of activePool) {
    if (!isUnrejectedExpenseStatus(item.status)) continue;
    const normInv = normalizeExpenseInvoiceNumber(item.invoiceNumber);
    if (normInv !== null) {
      const tupleKey = `${normInv}|${iso(item.expenseOn)}|${normalizeStage6bMoney(item.amount)}`;
      const bucket = byTuple.get(tupleKey);
      if (bucket) bucket.push(item.id);
      else byTuple.set(tupleKey, [item.id]);
    }
    if (item.receiptSha256 !== null) {
      const bucket = bySha.get(item.receiptSha256);
      if (bucket) bucket.push(item.id);
      else bySha.set(item.receiptSha256, [item.id]);
    }
  }

  const result = new Map<string, DuplicateExpenseInfo>();
  for (const target of targets) {
    if (!isUnrejectedExpenseStatus(target.status)) {
      result.set(target.id, NO_DUPLICATE_INFO);
      continue;
    }
    const matchedIds = new Set<string>();
    const reasons = new Set<HrTripExpenseDuplicateReason>();
    const normInv = normalizeExpenseInvoiceNumber(target.invoiceNumber);
    if (normInv !== null) {
      const tupleKey = `${normInv}|${iso(target.expenseOn)}|${normalizeStage6bMoney(target.amount)}`;
      const peers = byTuple.get(tupleKey);
      if (peers) {
        for (const peerId of peers) {
          if (peerId !== target.id) {
            matchedIds.add(peerId);
            reasons.add('invoice_tuple');
          }
        }
      }
    }
    if (target.receiptSha256 !== null) {
      const peers = bySha.get(target.receiptSha256);
      if (peers) {
        for (const peerId of peers) {
          if (peerId !== target.id) {
            matchedIds.add(peerId);
            reasons.add('receipt_sha256');
          }
        }
      }
    }
    result.set(target.id, {
      duplicateWarning: matchedIds.size > 0,
      duplicateMatchCount: matchedIds.size,
      duplicateReasons: HR_TRIP_EXPENSE_DUPLICATE_REASONS.filter((r) => reasons.has(r)),
    });
  }
  return result;
}

const ZERO_UUID = '00000000-0000-0000-0000-000000000000';

async function loadDuplicateExpenseInfos(
  trx: QueryContext['trx'],
  orgId: string,
  targets: readonly DuplicateExpenseCandidate[],
  options: { employeeId?: string | undefined } = {},
): Promise<Map<string, DuplicateExpenseInfo>> {
  const result = new Map<string, DuplicateExpenseInfo>();
  for (const t of targets) {
    result.set(t.id, NO_DUPLICATE_INFO);
  }

  const probeRows = targets
    .filter((t) => isUnrejectedExpenseStatus(t.status))
    .map((t) => ({
      id: t.id,
      norm_inv: normalizeExpenseInvoiceNumber(t.invoiceNumber),
      expense_on: iso(t.expenseOn),
      amount: normalizeStage6bMoney(t.amount),
      sha256: t.receiptSha256,
    }))
    .filter((t) => t.norm_inv !== null || t.sha256 !== null);

  if (probeRows.length === 0) {
    return result;
  }

  const empFilter =
    options.employeeId !== undefined
      ? sql`AND x.employee_id = ${options.employeeId}::uuid`
      : sql``;

  const { rows: aggRows } = await sql<{
    target_id: string;
    match_count: number;
    invoice_count: number;
    sha_count: number;
  }>`
    WITH targets AS (
      SELECT
        t.id AS target_key,
        CASE
          WHEN t.id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            THEN t.id::uuid
          ELSE ${ZERO_UUID}::uuid
        END AS target_uuid,
        t.norm_inv,
        t.expense_on::date AS expense_on,
        t.amount::numeric(14, 2) AS amount,
        t.sha256
      FROM pg_catalog.jsonb_to_recordset(${JSON.stringify(probeRows)}::jsonb) AS t(
        id text,
        norm_inv text,
        expense_on text,
        amount text,
        sha256 text
      )
    )
    SELECT
      t.target_key AS target_id,
      pg_catalog.count(DISTINCT x.id)::int AS match_count,
      pg_catalog.count(DISTINCT x.id) FILTER (
        WHERE t.norm_inv IS NOT NULL
          AND x.invoice_number IS NOT NULL
          AND pg_catalog.lower(pg_catalog.btrim(x.invoice_number)) = t.norm_inv
          AND x.expense_on = t.expense_on
          AND x.amount = t.amount
      )::int AS invoice_count,
      pg_catalog.count(DISTINCT x.id) FILTER (
        WHERE t.sha256 IS NOT NULL
          AND x.receipt_sha256 IS NOT NULL
          AND x.receipt_sha256 = t.sha256
      )::int AS sha_count
    FROM targets t
    JOIN ludy_hr.business_trip_expense x
      ON x.org_id = ${orgId}::uuid
     AND x.id <> t.target_uuid
     ${empFilter}
     AND x.status IN ('draft', 'submitted', 'approved')
     AND (
       (
         t.norm_inv IS NOT NULL
         AND x.invoice_number IS NOT NULL
         AND pg_catalog.lower(pg_catalog.btrim(x.invoice_number)) = t.norm_inv
         AND x.expense_on = t.expense_on
         AND x.amount = t.amount
       )
       OR (
         t.sha256 IS NOT NULL
         AND x.receipt_sha256 IS NOT NULL
         AND x.receipt_sha256 = t.sha256
       )
     )
    GROUP BY t.target_key
  `.execute(trx);

  for (const row of aggRows) {
    const reasons: HrTripExpenseDuplicateReason[] = [];
    if (row.invoice_count > 0) reasons.push('invoice_tuple');
    if (row.sha_count > 0) reasons.push('receipt_sha256');
    result.set(row.target_id, {
      duplicateWarning: row.match_count > 0,
      duplicateMatchCount: row.match_count,
      duplicateReasons: reasons,
    });
  }

  return result;
}

function mapExpenseView(
  row: RawExpenseRow,
  ctx: {
    callerUserId: string;
    callerRole: MemberRole;
    callerEmployeeId: string | null;
    soleOwnerOpc: boolean;
  },
  duplicate: DuplicateExpenseInfo = NO_DUPLICATE_INFO,
): HrTripExpenseView {
  const isOwnerOrAdmin = ctx.callerRole === 'owner' || ctx.callerRole === 'admin';
  const isSelf =
    ctx.callerEmployeeId === row.employee_id ||
    (row.created_by !== null && row.created_by === ctx.callerUserId);

  return {
    id: row.id,
    legalEntityId: row.legal_entity_id,
    tripRequestId: row.trip_request_id,
    tripDestination: row.trip_destination,
    tripStartOn: iso(row.trip_start_on),
    tripEndOn: iso(row.trip_end_on),
    tripEstimatedAllowance: normalizeStage6bMoney(row.trip_estimated_allowance),
    employeeId: row.employee_id,
    employeeName: row.employee_name ?? HR_ERASED_NAME,
    departmentId: row.department_id,
    departmentName: row.department_name,
    category: row.category,
    expenseOn: iso(row.expense_on),
    amount: normalizeStage6bMoney(row.amount),
    vendorName: row.vendor_name,
    invoiceNumber: row.invoice_number,
    description: row.description,
    receipt: buildReceiptMeta(row),
    ocrSuggested: Boolean(row.ocr_suggested),
    status: row.status,
    settlementMode: row.settlement_mode,
    settlementMonth: row.settlement_month,
    payrollRunId: row.payroll_run_id,
    financeProposalId: row.finance_proposal_id,
    reviewedBy: row.reviewed_by,
    reviewedAt: isoTimestamp(row.reviewed_at),
    decisionNote: row.decision_note,
    createdAt: isoTimestamp(row.created_at) ?? new Date().toISOString(),
    updatedAt: isoTimestamp(row.updated_at) ?? new Date().toISOString(),
    canSubmitDraft: row.status === 'draft' && (ctx.callerEmployeeId === row.employee_id || isOwnerOrAdmin),
    canCancel:
      (row.status === 'draft' || row.status === 'submitted') &&
      (ctx.callerEmployeeId === row.employee_id || isOwnerOrAdmin),
    canApprove: row.status === 'submitted' && isOwnerOrAdmin && (!isSelf || ctx.soleOwnerOpc),
    canReject: row.status === 'submitted' && isOwnerOrAdmin,
    duplicateWarning: duplicate.duplicateWarning,
    duplicateMatchCount: duplicate.duplicateMatchCount,
    duplicateReasons: duplicate.duplicateReasons,
  };
}

function computeExpenseTotals(items: readonly HrTripExpenseView[]): HrTripExpenseTotals {
  let draft = money(0);
  let submitted = money(0);
  let approved = money(0);
  let rejected = money(0);

  for (const item of items) {
    const amt = money(item.amount);
    if (item.status === 'draft') draft = draft.plus(amt);
    else if (item.status === 'submitted') submitted = submitted.plus(amt);
    else if (item.status === 'approved') approved = approved.plus(amt);
    else if (item.status === 'rejected') rejected = rejected.plus(amt);
  }

  return {
    draftTotal: normalizeStage6bMoney(draft.toFixed()),
    submittedTotal: normalizeStage6bMoney(submitted.toFixed()),
    approvedTotal: normalizeStage6bMoney(approved.toFixed()),
    rejectedTotal: normalizeStage6bMoney(rejected.toFixed()),
  };
}

async function readHrReceiptAiGates(ctx: QueryContext): Promise<{
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}> {
  const { rows } = await sql<{ ai_stopped: boolean; budget_spent: boolean }>`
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
  `.execute(ctx.trx);
  return {
    aiStopped: rows[0]?.ai_stopped === true,
    aiBudgetSpent: rows[0]?.budget_spent === true,
  };
}

async function hasPayrollRunPermission(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'actor'>,
): Promise<boolean> {
  if (ctx.actor.type === 'user') {
    const member = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select('role')
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', ctx.actor.userId)
      .executeTakeFirst();
    if (member && (member.role === 'owner' || member.role === 'admin')) {
      return true;
    }
  }
  const { rows } = await sql<{ ok: boolean }>`
    SELECT ludy_kernel.ctx_has_permission('hr.payroll.run') AS ok
  `.execute(ctx.trx);
  return rows[0]?.ok === true;
}

export const selfBusinessTripExpenseSubmit = defineCommand({
  name: 'hr.self.business_trip_expense.submit',
  input: zHrSelfTripExpenseSubmit,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'business_trip_expense', [
      'id',
      'legal_entity_id',
      'trip_request_id',
      'employee_id',
      'department_id',
      'category',
      'expense_on',
      'amount',
      'vendor_name',
      'invoice_number',
      'description',
      'receipt_filename',
      'receipt_mime_type',
      'receipt_size_bytes',
      'receipt_sha256',
      'ocr_suggested',
      'status',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrTripExpenseActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();

    await lockEmployeeErasure(ctx.trx, ctx.orgId, emp.id);
    const record = await loadActiveEmployeeStatus(ctx.trx, ctx.orgId, emp.id);
    if (!record || record.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên đã được xóa theo yêu cầu');
    }
    if (record.status !== 'active') {
      throw new DomainError(
        'HR_EMPLOYEE_ENDED',
        409,
        'Nhân viên đã nghỉ việc, không thể gửi khoản hoàn ứng công tác',
      );
    }

    const trip = await ctx.trx
      .selectFrom('ludy_hr.business_trip_request')
      .select(['id', 'legal_entity_id', 'employee_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', record.legal_entity_id)
      .where('employee_id', '=', emp.id)
      .where('id', '=', input.tripRequestId)
      .executeTakeFirst();
    if (!trip) throw tripNotFound();
    if (trip.status !== 'approved') throw tripNotApproved();

    const amount = normalizeStage6bMoney(input.amount);
    const initialStatus: HrTripExpenseStatus = input.saveAsDraft ? 'draft' : 'submitted';

    const inserted = await ctx.trx
      .insertInto('ludy_hr.business_trip_expense')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: record.legal_entity_id,
        trip_request_id: trip.id,
        employee_id: emp.id,
        department_id: record.department_id,
        category: input.category,
        expense_on: input.expenseOn,
        amount,
        vendor_name: input.vendorName ?? null,
        invoice_number: input.invoiceNumber ?? null,
        description: input.description ?? null,
        receipt_filename: input.receipt?.filename ?? null,
        receipt_mime_type: input.receipt?.mimeType ?? null,
        receipt_size_bytes: input.receipt?.sizeBytes ?? null,
        receipt_sha256: input.receipt?.sha256 ?? null,
        ocr_suggested: input.ocrSuggested ?? false,
        status: initialStatus,
        created_by: callerUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'status'])
      .executeTakeFirstOrThrow();

    const isOwnerOrAdmin = ctx.role === 'owner' || ctx.role === 'admin';
    const dupMap = await loadDuplicateExpenseInfos(
      ctx.trx,
      ctx.orgId,
      [
        {
          id: inserted.id,
          status: inserted.status,
          invoiceNumber: input.invoiceNumber ?? null,
          amount,
          expenseOn: input.expenseOn,
          receiptSha256: input.receipt?.sha256 ?? null,
        },
      ],
      isOwnerOrAdmin ? {} : { employeeId: emp.id },
    );
    const dup = dupMap.get(inserted.id) ?? NO_DUPLICATE_INFO;

    ctx.audit({
      expenseId: inserted.id,
      tripRequestId: trip.id,
      employeeId: emp.id,
      category: input.category,
      expenseOn: input.expenseOn,
      status: inserted.status,
      hasReceipt: Boolean(input.receipt),
      ocrSuggested: Boolean(input.ocrSuggested),
      duplicateWarning: dup.duplicateWarning,
      duplicateMatchCount: dup.duplicateMatchCount,
    });

    return {
      expenseId: inserted.id,
      status: inserted.status,
      duplicateWarning: dup.duplicateWarning,
      duplicateMatchCount: dup.duplicateMatchCount,
      duplicateReasons: dup.duplicateReasons,
    };
  },
});

export const selfBusinessTripExpenseSubmitDraft = defineCommand({
  name: 'hr.self.business_trip_expense.submit_draft',
  input: zHrTripExpenseRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input: { expenseId: string }) => ({
    type: 'hr.business_trip_expense',
    id: input.expenseId,
  }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'business_trip_expense', ['status', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<HrTripExpenseActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();

    await lockEmployeeErasure(ctx.trx, ctx.orgId, emp.id);
    const record = await loadActiveEmployeeStatus(ctx.trx, ctx.orgId, emp.id);
    if (!record || record.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên đã được xóa theo yêu cầu');
    }
    if (record.status !== 'active') {
      throw new DomainError(
        'HR_EMPLOYEE_ENDED',
        409,
        'Nhân viên đã nghỉ việc, không thể gửi khoản hoàn ứng công tác',
      );
    }

    const existing = await ctx.trx
      .selectFrom('ludy_hr.business_trip_expense')
      .select([
        'id',
        'legal_entity_id',
        'trip_request_id',
        'employee_id',
        'status',
        'invoice_number',
        'amount',
        'expense_on',
        'receipt_sha256',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.expenseId)
      .where('employee_id', '=', emp.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw expenseNotFound();
    if (existing.status !== 'draft') {
      throw invalidExpenseState('Chỉ gửi duyệt được khoản hoàn ứng đang ở trạng thái nháp');
    }

    const trip = await ctx.trx
      .selectFrom('ludy_hr.business_trip_request')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', existing.legal_entity_id)
      .where('employee_id', '=', emp.id)
      .where('id', '=', existing.trip_request_id)
      .executeTakeFirst();
    if (!trip || trip.status !== 'approved') throw tripNotApproved();

    const updated = await ctx.trx
      .updateTable('ludy_hr.business_trip_expense')
      .set({ status: 'submitted', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.expenseId)
      .where('employee_id', '=', emp.id)
      .where('status', '=', 'draft')
      .returning('id')
      .executeTakeFirst();
    if (!updated) {
      throw invalidExpenseState('Trạng thái khoản hoàn ứng đã thay đổi, vui lòng thử lại');
    }

    const isOwnerOrAdmin = ctx.role === 'owner' || ctx.role === 'admin';
    const dupMap = await loadDuplicateExpenseInfos(
      ctx.trx,
      ctx.orgId,
      [
        {
          id: existing.id,
          status: 'submitted',
          invoiceNumber: existing.invoice_number,
          amount: existing.amount,
          expenseOn: existing.expense_on,
          receiptSha256: existing.receipt_sha256,
        },
      ],
      isOwnerOrAdmin ? {} : { employeeId: emp.id },
    );
    const dup = dupMap.get(existing.id) ?? NO_DUPLICATE_INFO;

    ctx.audit({
      expenseId: input.expenseId,
      tripRequestId: existing.trip_request_id,
      employeeId: emp.id,
      status: 'submitted',
      duplicateWarning: dup.duplicateWarning,
      duplicateMatchCount: dup.duplicateMatchCount,
    });
    return {
      expenseId: input.expenseId,
      status: 'submitted',
      duplicateWarning: dup.duplicateWarning,
      duplicateMatchCount: dup.duplicateMatchCount,
      duplicateReasons: dup.duplicateReasons,
    };
  },
});

export const selfBusinessTripExpenseCancel = defineCommand({
  name: 'hr.self.business_trip_expense.cancel',
  input: zHrTripExpenseRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input: { expenseId: string }) => ({
    type: 'hr.business_trip_expense',
    id: input.expenseId,
  }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'business_trip_expense', ['status', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<HrTripExpenseActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();

    await lockEmployeeErasure(ctx.trx, ctx.orgId, emp.id);
    const existing = await ctx.trx
      .selectFrom('ludy_hr.business_trip_expense')
      .select(['id', 'trip_request_id', 'employee_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.expenseId)
      .where('employee_id', '=', emp.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw expenseNotFound();
    if (existing.status !== 'draft' && existing.status !== 'submitted') {
      throw invalidExpenseState('Chỉ hủy được khoản hoàn ứng đang ở trạng thái nháp hoặc chờ duyệt');
    }

    const updated = await ctx.trx
      .updateTable('ludy_hr.business_trip_expense')
      .set({ status: 'cancelled', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.expenseId)
      .where('employee_id', '=', emp.id)
      .where('status', 'in', ['draft', 'submitted'])
      .returning('id')
      .executeTakeFirst();
    if (!updated) {
      throw invalidExpenseState('Trạng thái khoản hoàn ứng đã thay đổi, vui lòng thử lại');
    }

    ctx.audit({
      expenseId: input.expenseId,
      tripRequestId: existing.trip_request_id,
      employeeId: emp.id,
      status: 'cancelled',
    });
    return { expenseId: input.expenseId, status: 'cancelled' };
  },
});

export const selfBusinessTripExpenseList = defineQuery({
  name: 'hr.self.business_trip_expense.list',
  input: zHrSelfTripExpenseList,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<HrSelfTripExpenseListResult> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    const role = requireStage6bRole(ctx.role);
    const soleOwnerOpc = await isSoleOwnerOrg(ctx.trx, ctx.orgId, callerUserId, role);

    if (!emp) {
      return {
        employeeId: null,
        employeeName: null,
        approvedTrips: [],
        items: [],
        totals: {
          draftTotal: '0',
          submittedTotal: '0',
          approvedTotal: '0',
          rejectedTotal: '0',
        },
        lockedMonths: [],
      };
    }

    const [tripRows, lockedMonths] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_hr.business_trip_request')
        .select(['id', 'destination', 'start_on', 'end_on', 'estimated_allowance'])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', emp.id)
        .where('status', '=', 'approved')
        .orderBy('start_on', 'desc')
        .limit(100)
        .execute(),
      loadLockedPayrollMonths(ctx.trx, ctx.orgId, emp.legal_entity_id),
    ]);

    const approvedTripIds = tripRows.map((t) => t.id);
    const approvedSumsByTrip = new Map<string, ReturnType<typeof money>>();
    if (approvedTripIds.length > 0) {
      const approvedExpRows = await ctx.trx
        .selectFrom('ludy_hr.business_trip_expense')
        .select(['trip_request_id', 'amount'])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', emp.id)
        .where('trip_request_id', 'in', approvedTripIds)
        .where('status', '=', 'approved')
        .execute();
      for (const exp of approvedExpRows) {
        const cur = approvedSumsByTrip.get(exp.trip_request_id) ?? money(0);
        approvedSumsByTrip.set(exp.trip_request_id, cur.plus(money(exp.amount)));
      }
    }

    const approvedTrips: HrApprovedTripOption[] = tripRows.map((t) => ({
      id: t.id,
      destination: t.destination,
      startOn: iso(t.start_on),
      endOn: iso(t.end_on),
      estimatedAllowance: normalizeStage6bMoney(t.estimated_allowance),
      reimbursedApprovedTotal: normalizeStage6bMoney(
        (approvedSumsByTrip.get(t.id) ?? money(0)).toFixed(),
      ),
    }));

    let q = ctx.trx
      .selectFrom('ludy_hr.business_trip_expense as x')
      .innerJoin('ludy_hr.business_trip_request as t', (j) =>
        j
          .onRef('t.org_id', '=', 'x.org_id')
          .onRef('t.legal_entity_id', '=', 'x.legal_entity_id')
          .onRef('t.employee_id', '=', 'x.employee_id')
          .onRef('t.id', '=', 'x.trip_request_id'),
      )
      .leftJoin('ludy_hr.department as d', (j) =>
        j.onRef('d.org_id', '=', 'x.org_id').onRef('d.id', '=', 'x.department_id'),
      )
      .select([
        'x.id',
        'x.legal_entity_id',
        'x.trip_request_id',
        't.destination as trip_destination',
        't.start_on as trip_start_on',
        't.end_on as trip_end_on',
        't.estimated_allowance as trip_estimated_allowance',
        'x.employee_id',
        'x.department_id',
        'd.name as department_name',
        'x.category',
        'x.expense_on',
        'x.amount',
        'x.vendor_name',
        'x.invoice_number',
        'x.description',
        'x.receipt_filename',
        'x.receipt_mime_type',
        'x.receipt_size_bytes',
        'x.receipt_sha256',
        'x.ocr_suggested',
        'x.status',
        'x.settlement_mode',
        'x.settlement_month',
        'x.payroll_run_id',
        'x.finance_proposal_id',
        'x.reviewed_by',
        'x.reviewed_at',
        'x.decision_note',
        'x.created_by',
        'x.created_at',
        'x.updated_at',
      ])
      .where('x.org_id', '=', ctx.orgId)
      .where('x.employee_id', '=', emp.id);

    if (input.tripRequestId) q = q.where('x.trip_request_id', '=', input.tripRequestId);
    if (input.status) q = q.where('x.status', '=', input.status);

    const rows = (await q
      .orderBy('x.expense_on', 'desc')
      .orderBy('x.created_at', 'desc')
      .limit(input.limit)
      .execute()) as Array<Omit<RawExpenseRow, 'employee_name'>>;

    const isOwnerOrAdmin = role === 'owner' || role === 'admin';
    const dupMap = await loadDuplicateExpenseInfos(
      ctx.trx,
      ctx.orgId,
      rows.map((r) => ({
        id: r.id,
        status: r.status,
        invoiceNumber: r.invoice_number,
        amount: r.amount,
        expenseOn: r.expense_on,
        receiptSha256: r.receipt_sha256,
      })),
      isOwnerOrAdmin ? {} : { employeeId: emp.id },
    );

    const items = rows.map((row) =>
      mapExpenseView(
        { ...row, employee_name: emp.display_name },
        {
          callerUserId,
          callerRole: role,
          callerEmployeeId: emp.id,
          soleOwnerOpc,
        },
        dupMap.get(row.id) ?? NO_DUPLICATE_INFO,
      ),
    );

    return {
      employeeId: emp.id,
      employeeName: emp.display_name,
      approvedTrips,
      items,
      totals: computeExpenseTotals(items),
      lockedMonths,
    };
  },
});

export const businessTripExpenseList = defineQuery({
  name: 'hr.business_trip_expense.list',
  input: zHrTripExpenseList,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrTripExpenseListResult> => {
    const callerUserId = userOf(ctx.actor);
    const role = requireStage6bRole(ctx.role);
    const soleOwnerOpc = await isSoleOwnerOrg(ctx.trx, ctx.orgId, callerUserId, role);
    const selfEmp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);

    let q = ctx.trx
      .selectFrom('ludy_hr.business_trip_expense as x')
      .innerJoin('ludy_hr.business_trip_request as t', (j) =>
        j
          .onRef('t.org_id', '=', 'x.org_id')
          .onRef('t.legal_entity_id', '=', 'x.legal_entity_id')
          .onRef('t.employee_id', '=', 'x.employee_id')
          .onRef('t.id', '=', 'x.trip_request_id'),
      )
      .leftJoin('ludy_hr.payroll_employee as e', (j) =>
        j.onRef('e.org_id', '=', 'x.org_id').onRef('e.id', '=', 'x.employee_id'),
      )
      .leftJoin('ludy_hr.department as d', (j) =>
        j.onRef('d.org_id', '=', 'x.org_id').onRef('d.id', '=', 'x.department_id'),
      )
      .select([
        'x.id',
        'x.legal_entity_id',
        'x.trip_request_id',
        't.destination as trip_destination',
        't.start_on as trip_start_on',
        't.end_on as trip_end_on',
        't.estimated_allowance as trip_estimated_allowance',
        'x.employee_id',
        'e.display_name as employee_name',
        'x.department_id',
        'd.name as department_name',
        'x.category',
        'x.expense_on',
        'x.amount',
        'x.vendor_name',
        'x.invoice_number',
        'x.description',
        'x.receipt_filename',
        'x.receipt_mime_type',
        'x.receipt_size_bytes',
        'x.receipt_sha256',
        'x.ocr_suggested',
        'x.status',
        'x.settlement_mode',
        'x.settlement_month',
        'x.payroll_run_id',
        'x.finance_proposal_id',
        'x.reviewed_by',
        'x.reviewed_at',
        'x.decision_note',
        'x.created_by',
        'x.created_at',
        'x.updated_at',
      ])
      .where('x.org_id', '=', ctx.orgId);

    if (input.legalEntityId) q = q.where('x.legal_entity_id', '=', input.legalEntityId);
    if (input.tripRequestId) q = q.where('x.trip_request_id', '=', input.tripRequestId);
    if (input.status) q = q.where('x.status', '=', input.status);

    const rows = (await q
      .orderBy('x.created_at', 'desc')
      .limit(input.limit)
      .execute()) as RawExpenseRow[];

    const entityIds = new Set<string>();
    if (input.legalEntityId) entityIds.add(input.legalEntityId);
    for (const r of rows) entityIds.add(r.legal_entity_id);

    const lockedMonthSet = new Set<string>();
    for (const leId of entityIds) {
      const months = await loadLockedPayrollMonths(ctx.trx, ctx.orgId, leId);
      for (const m of months) lockedMonthSet.add(m);
    }

    const dupMap = await loadDuplicateExpenseInfos(
      ctx.trx,
      ctx.orgId,
      rows.map((r) => ({
        id: r.id,
        status: r.status,
        invoiceNumber: r.invoice_number,
        amount: r.amount,
        expenseOn: r.expense_on,
        receiptSha256: r.receipt_sha256,
      })),
    );

    const items = rows.map((row) =>
      mapExpenseView(
        row,
        {
          callerUserId,
          callerRole: role,
          callerEmployeeId: selfEmp?.id ?? null,
          soleOwnerOpc,
        },
        dupMap.get(row.id) ?? NO_DUPLICATE_INFO,
      ),
    );

    return {
      items,
      totals: computeExpenseTotals(items),
      lockedMonths: [...lockedMonthSet].sort().reverse(),
    };
  },
});

export const businessTripExpenseApprove = defineCommand({
  name: 'hr.business_trip_expense.approve',
  input: zHrTripExpenseApprove,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  // Intentionally omits `writes`: when `settlementMode === 'voucher'`, this command calls
  // `ctx.run('kernel.proposal.request', ...)`, which inserts into `ludy_kernel.proposal` without its own `writes`.
  target: (input: { expenseId: string }) => ({
    type: 'hr.business_trip_expense',
    id: input.expenseId,
  }),
  handler: async (ctx, input): Promise<HrTripExpenseActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const role = requireStage6bRole(ctx.role);

    const preRead = await ctx.trx
      .selectFrom('ludy_hr.business_trip_expense')
      .select(['id', 'legal_entity_id', 'employee_id', 'expense_on'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.expenseId)
      .executeTakeFirst();
    if (!preRead) throw expenseNotFound();

    const settlementMode: HrTripExpenseSettlementMode = input.settlementMode ?? 'payroll';
    const targetMonth =
      settlementMode === 'payroll'
        ? (input.settlementMonth ?? iso(preRead.expense_on).slice(0, 7))
        : null;

    if (settlementMode === 'payroll' && targetMonth !== null) {
      await lockOvertimeRun(ctx.trx, ctx.orgId, preRead.legal_entity_id, targetMonth);
    }
    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);

    const existing = await ctx.trx
      .selectFrom('ludy_hr.business_trip_expense')
      .select([
        'id',
        'legal_entity_id',
        'trip_request_id',
        'employee_id',
        'category',
        'expense_on',
        'amount',
        'invoice_number',
        'receipt_sha256',
        'status',
        'created_by',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.expenseId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw expenseNotFound();
    if (existing.status !== 'submitted') {
      throw invalidExpenseState('Chỉ duyệt được khoản hoàn ứng đang ở trạng thái chờ duyệt');
    }

    const empRecord = await loadActiveEmployeeStatus(ctx.trx, ctx.orgId, existing.employee_id);
    if (!empRecord || empRecord.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên đã được xóa theo yêu cầu');
    }

    const trip = await ctx.trx
      .selectFrom('ludy_hr.business_trip_request')
      .select(['id', 'destination', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', existing.legal_entity_id)
      .where('employee_id', '=', existing.employee_id)
      .where('id', '=', existing.trip_request_id)
      .executeTakeFirst();
    if (!trip || trip.status !== 'approved') throw tripNotApproved();

    const selfApproved = await assertStage6bNotSelfApprover(
      ctx.trx,
      ctx.orgId,
      callerUserId,
      role,
      existing.employee_id,
      existing.created_by,
      true,
    );

    const dupMap = await loadDuplicateExpenseInfos(ctx.trx, ctx.orgId, [
      {
        id: existing.id,
        status: 'approved',
        invoiceNumber: existing.invoice_number,
        amount: existing.amount,
        expenseOn: existing.expense_on,
        receiptSha256: existing.receipt_sha256,
      },
    ]);
    const dup = dupMap.get(existing.id) ?? NO_DUPLICATE_INFO;

    if (settlementMode === 'payroll' && targetMonth !== null) {
      await assertDraftOrNoPayrollRun(ctx.trx, ctx.orgId, existing.legal_entity_id, targetMonth);

      const updated = await ctx.trx
        .updateTable('ludy_hr.business_trip_expense')
        .set({
          status: 'approved',
          settlement_mode: 'payroll',
          settlement_month: targetMonth,
          payroll_run_id: null,
          finance_proposal_id: null,
          reviewed_by: callerUserId,
          reviewed_at: ctx.now,
          ...(input.note !== undefined ? { decision_note: input.note } : {}),
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.expenseId)
        .where('status', '=', 'submitted')
        .returning('id')
        .executeTakeFirst();
      if (!updated) {
        throw invalidExpenseState('Trạng thái khoản hoàn ứng đã thay đổi, vui lòng thử lại');
      }

      const syncRes = await syncEmployeeDraftPayrollStage6b(
        ctx,
        existing.legal_entity_id,
        targetMonth,
        existing.employee_id,
      );
      const skippedByManualOverride = syncRes.skippedFields.includes('expenseReimbursement');
      const payrollSynced = !skippedByManualOverride && syncRes.syncedFields.includes('expenseReimbursement');

      ctx.audit({
        expenseId: input.expenseId,
        tripRequestId: existing.trip_request_id,
        employeeId: existing.employee_id,
        status: 'approved',
        settlementMode: 'payroll',
        settlementMonth: targetMonth,
        selfApproved,
        payrollSynced,
        duplicateWarning: dup.duplicateWarning,
        duplicateMatchCount: dup.duplicateMatchCount,
      });

      return {
        expenseId: input.expenseId,
        status: 'approved',
        settlementMode: 'payroll',
        settlementMonth: targetMonth,
        payrollSynced,
        duplicateWarning: dup.duplicateWarning,
        duplicateMatchCount: dup.duplicateMatchCount,
        duplicateReasons: dup.duplicateReasons,
      };
    }

    // Voucher settlement mode: create a Finance cash/bank voucher proposal for accountant R3 approval.
    const empNameRow = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select('display_name')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.employee_id)
      .executeTakeFirst();

    const voucherType = input.voucherType ?? 'bank_debit';
    const voucherDate = input.voucherDate ?? iso(existing.expense_on);
    const cashAccount = input.cashAccount ?? (voucherType === 'cash_payment' ? '1111' : '1121');
    const expenseAccount = input.expenseAccount ?? '6422';
    const normalizedAmount = normalizeStage6bMoney(existing.amount);
    const categoryLabel = CATEGORY_VI_LABELS[existing.category] ?? 'Chi phí khác';
    const tripSuffix = trip.destination ? ` (${trip.destination})` : '';
    const invSuffix = existing.invoice_number ? ` - HĐ ${existing.invoice_number}` : '';
    const voucherDesc = `Hoàn ứng công tác${tripSuffix}: ${categoryLabel}${invSuffix}`.slice(0, 300);

    const proposalRes = await ctx.run<{ proposalId: string }>('kernel.proposal.request', {
      command: VOUCHER_COMMAND,
      input: {
        type: voucherType,
        date: voucherDate,
        cashAccount,
        ...(empNameRow?.display_name ? { personName: empNameRow.display_name.slice(0, 200) } : {}),
        description: voucherDesc,
        lines: [{ account: expenseAccount, amount: normalizedAmount }],
        legalEntityId: existing.legal_entity_id,
      },
    });

    const updated = await ctx.trx
      .updateTable('ludy_hr.business_trip_expense')
      .set({
        status: 'approved',
        settlement_mode: 'voucher',
        settlement_month: null,
        payroll_run_id: null,
        finance_proposal_id: proposalRes.proposalId,
        reviewed_by: callerUserId,
        reviewed_at: ctx.now,
        ...(input.note !== undefined ? { decision_note: input.note } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.expenseId)
      .where('status', '=', 'submitted')
      .returning('id')
      .executeTakeFirst();
    if (!updated) {
      throw invalidExpenseState('Trạng thái khoản hoàn ứng đã thay đổi, vui lòng thử lại');
    }

    ctx.audit({
      expenseId: input.expenseId,
      tripRequestId: existing.trip_request_id,
      employeeId: existing.employee_id,
      status: 'approved',
      settlementMode: 'voucher',
      financeProposalId: proposalRes.proposalId,
      selfApproved,
      duplicateWarning: dup.duplicateWarning,
      duplicateMatchCount: dup.duplicateMatchCount,
    });

    return {
      expenseId: input.expenseId,
      status: 'approved',
      settlementMode: 'voucher',
      settlementMonth: null,
      financeProposalId: proposalRes.proposalId,
      duplicateWarning: dup.duplicateWarning,
      duplicateMatchCount: dup.duplicateMatchCount,
      duplicateReasons: dup.duplicateReasons,
    };
  },
});

export const businessTripExpenseReject = defineCommand({
  name: 'hr.business_trip_expense.reject',
  input: zHrTripExpenseReject,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { expenseId: string }) => ({
    type: 'hr.business_trip_expense',
    id: input.expenseId,
  }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'business_trip_expense', [
      'status',
      'reviewed_by',
      'reviewed_at',
      'decision_note',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrTripExpenseActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const preRead = await ctx.trx
      .selectFrom('ludy_hr.business_trip_expense')
      .select(['id', 'employee_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.expenseId)
      .executeTakeFirst();
    if (!preRead) throw expenseNotFound();

    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);
    const existing = await ctx.trx
      .selectFrom('ludy_hr.business_trip_expense')
      .select(['id', 'trip_request_id', 'employee_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.expenseId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw expenseNotFound();
    if (existing.status !== 'submitted') {
      throw invalidExpenseState('Chỉ từ chối được khoản hoàn ứng đang ở trạng thái chờ duyệt');
    }

    const empRecord = await loadActiveEmployeeStatus(ctx.trx, ctx.orgId, existing.employee_id);
    if (!empRecord || empRecord.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên đã được xóa theo yêu cầu');
    }

    const updated = await ctx.trx
      .updateTable('ludy_hr.business_trip_expense')
      .set({
        status: 'rejected',
        reviewed_by: callerUserId,
        reviewed_at: ctx.now,
        ...(input.note !== undefined ? { decision_note: input.note } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.expenseId)
      .where('status', '=', 'submitted')
      .returning('id')
      .executeTakeFirst();
    if (!updated) {
      throw invalidExpenseState('Trạng thái khoản hoàn ứng đã thay đổi, vui lòng thử lại');
    }

    ctx.audit({
      expenseId: input.expenseId,
      tripRequestId: existing.trip_request_id,
      employeeId: existing.employee_id,
      status: 'rejected',
    });
    return { expenseId: input.expenseId, status: 'rejected' };
  },
});

export const selfReceiptOcrAuthorize = defineQuery({
  name: 'hr.self.business_trip_expense.ocr_authorize',
  input: zHrReceiptOcrAuthorizeInput,
  access: STAFF_ROLES,
  handler: async (ctx, input): Promise<HrReceiptOcrAuthorizeResult> => {
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, userOf(ctx.actor));
    if (!emp) throw selfNotLinked();
    if (input.tripRequestId) {
      const trip = await ctx.trx
        .selectFrom('ludy_hr.business_trip_request')
        .select(['id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', emp.id)
        .where('id', '=', input.tripRequestId)
        .executeTakeFirst();
      if (!trip) throw tripNotFound();
      if (trip.status !== 'approved') throw tripNotApproved();
    }
    const gates = await readHrReceiptAiGates(ctx);
    return {
      authorized: true,
      employeeName: emp.display_name,
      aiStopped: gates.aiStopped,
      aiBudgetSpent: gates.aiBudgetSpent,
    };
  },
});

export const selfReceiptOcrAudit = defineCommand({
  name: 'hr.self.business_trip_expense.ocr_audit',
  input: zHrReceiptOcrAuditInput,
  risk: 'R0',
  sideEffect: 'none',
  access: STAFF_ROLES,
  writes: [],
  handler: async (ctx, input): Promise<{ ok: true }> => {
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, userOf(ctx.actor));
    if (!emp) throw selfNotLinked();
    ctx.audit({
      ocrFormat: input.format,
      detectedFieldCount: input.detectedFieldCount,
      aiReason: input.aiReason,
      autoSaved: false,
    });
    return { ok: true };
  },
});

export const adminReceiptOcrAuthorize = defineQuery({
  name: 'hr.business_trip_expense.ocr_authorize',
  input: zHrReceiptOcrAuthorizeInput,
  access: MANAGERS,
  handler: async (ctx): Promise<HrReceiptOcrAuthorizeResult> => {
    if (!(await hasPayrollRunPermission(ctx))) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền đọc chứng từ hoàn ứng công tác');
    }
    const selfEmp = await resolveSelfEmployee(ctx.trx, ctx.orgId, userOf(ctx.actor));
    const gates = await readHrReceiptAiGates(ctx);
    return {
      authorized: true,
      employeeName: selfEmp?.display_name ?? null,
      aiStopped: gates.aiStopped,
      aiBudgetSpent: gates.aiBudgetSpent,
    };
  },
});

export const adminReceiptOcrAudit = defineCommand({
  name: 'hr.business_trip_expense.ocr_audit',
  input: zHrReceiptOcrAuditInput,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [],
  handler: async (ctx, input): Promise<{ ok: true }> => {
    ctx.audit({
      ocrFormat: input.format,
      detectedFieldCount: input.detectedFieldCount,
      aiReason: input.aiReason,
      autoSaved: false,
    });
    return { ok: true };
  },
});

export const hrBusinessTripExpenseCommands = [
  selfBusinessTripExpenseSubmit,
  selfBusinessTripExpenseSubmitDraft,
  selfBusinessTripExpenseCancel,
  businessTripExpenseApprove,
  businessTripExpenseReject,
  selfReceiptOcrAudit,
  adminReceiptOcrAudit,
];

export const selfBusinessTripExpenseCheckDuplicate = defineQuery({
  name: 'hr.self.business_trip_expense.check_duplicate',
  input: zHrSelfTripExpenseDuplicateCheck,
  access: STAFF_ROLES,
  handler: async (ctx, input): Promise<HrSelfTripExpenseDuplicateCheckResult> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) return NO_DUPLICATE_INFO;

    const role = requireStage6bRole(ctx.role);
    const isOwnerOrAdmin = role === 'owner' || role === 'admin';
    const dupMap = await loadDuplicateExpenseInfos(
      ctx.trx,
      ctx.orgId,
      [
        {
          id: '__probe__',
          status: 'submitted',
          invoiceNumber: input.invoiceNumber ?? null,
          amount: normalizeStage6bMoney(input.amount),
          expenseOn: input.expenseOn,
          receiptSha256: input.receiptSha256 ?? null,
        },
      ],
      isOwnerOrAdmin ? {} : { employeeId: emp.id },
    );
    return dupMap.get('__probe__') ?? NO_DUPLICATE_INFO;
  },
});

export const hrBusinessTripExpenseQueries = [
  selfBusinessTripExpenseList,
  selfBusinessTripExpenseCheckDuplicate,
  businessTripExpenseList,
  selfReceiptOcrAuthorize,
  adminReceiptOcrAuthorize,
];
