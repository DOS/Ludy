// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 25 (S25-2, #8576): 1-Click Annual PIT Finalization Pack (.xlsx) & Batch 03/TNCN Certificate Issuance.
// Zero new DB tables, zero edits to modules/finance, zero AI calls. Reads frozen approved payroll runs and
// contractor payouts, queries finance.ledger.period in caller context, never opens sealed CCCD/MST tokens,
// enforces MANAGERS + ctx_le_scope() + HR_DECLARATION_MAX_PEOPLE, and writes zero-PII audit rows.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  HR_DECLARATION_MAX_PEOPLE,
  HR_ERASED_NAME,
  tableWrite,
  zHrPitAnnualPackAsk,
  zHrPitFinalizationBatchIssue03Ask,
  type HrDeclarationDocument,
  type HrPitAnnualPackAsk,
  type HrPitAnnualPackExportResult,
  type HrPitAnnualPackSummary,
  type HrPitAuthorizationStatus,
  type HrPitEligibilityStatus,
  type HrPitFinalizationBatchIssue03Ask,
  type HrPitFinalizationBatchIssue03Result,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { money, toMoney, type DecimalValue } from '@ludy/l10n-vn';
import { loadQtt052Document } from './contractor-declarations.ts';
import {
  buildAnnual,
  type DeclarationBreakdown,
  type DeclarationContractTerm,
  type DeclarationContractType,
  type DeclarationDocument,
  type DeclarationEmployer,
  type DeclarationLine,
  type DeclarationPerson,
} from './declarations.ts';
import {
  assertLegalEntityAllowed,
  legalEntityScopeSql,
  lockEmployeeErasure,
  userOf,
} from './employees.ts';
import { resolveScopedEntity } from './executive-dashboard.ts';
import { hrManifest } from './manifest.ts';
import { isoDate as iso } from './payroll-dates.ts';
import {
  buildPitAnnualPackWorkbook,
  type PitAnnualChecklistExportRow,
} from './pit-annual-xlsx.ts';

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const APPROVED_STATUSES = ['approved', 'paid', 'closed'] as const;
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' as const;

const SEALED_ANNUAL_NOTICE =
  'Gói quyết toán năm 1-click giữ nguyên trạng thái niêm phong cho số CCCD và MST; tải từng tờ khai riêng trên Bảng kê khai báo (kèm MFA) khi cần mở số định danh.';

interface TrialBalanceRow {
  accountCode: string;
  accountName: string;
  parentCode: string | null;
  level: number;
  openingDebit: string;
  openingCredit: string;
  debit: string;
  credit: string;
  closingDebit: string;
  closingCredit: string;
}

interface LedgerPeriodReport {
  trialBalance: {
    rows: TrialBalanceRow[];
  };
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
}

function declarationBreakdownOf(raw: unknown, kind: string): DeclarationBreakdown | null {
  if (raw === null || raw === undefined || kind === 'adjustment') return null;
  const parsed = parseJsonObject(raw) as DeclarationBreakdown | null;
  if (!parsed?.insurance?.funds || !parsed?.tax) return null;
  return {
    insurance: {
      suspended: parsed.insurance.suspended,
      funds: parsed.insurance.funds.map((f) => ({
        fund: f.fund,
        wage: f.wage,
        employee: f.employee,
        employer: f.employer,
      })),
    },
    tax: parsed.tax,
  };
}

async function queryAnnualLedger3335Safely(
  ctx: QueryContext,
  taxYear: number,
  legalEntityId: string,
): Promise<{
  available: boolean;
  credit: DecimalValue;
  debit: DecimalValue;
  warning: string | null;
}> {
  if (!ctx.installed('finance')) {
    return {
      available: false,
      credit: money(0),
      debit: money(0),
      warning: 'Mô-đun Kế toán chưa được cài đặt; không thể đối chiếu Sổ cái TK 3335.',
    };
  }

  const readPeriod = async (period: string): Promise<LedgerPeriodReport | null> => {
    const lookup = await ctx.query<LedgerPeriodReport>('finance.ledger.period', { period, legalEntityId });
    if (lookup.status === 'not_installed') return null;
    return lookup.value;
  };

  try {
    const annual = await readPeriod(String(taxYear));
    if (annual === null) {
      return {
        available: false,
        credit: money(0),
        debit: money(0),
        warning: 'Mô-đun Kế toán chưa được bật cho tổ chức; không thể đối chiếu Sổ cái TK 3335.',
      };
    }
    const tb = annual.trialBalance.rows.find((r) => r.accountCode === '3335');
    return {
      available: true,
      credit: money(tb?.credit ?? 0),
      debit: money(tb?.debit ?? 0),
      warning: null,
    };
  } catch (error) {
    if (error instanceof DomainError && error.code === 'MODULE_OFF') {
      return { available: false, credit: money(0), debit: money(0), warning: error.message };
    }
    if (error instanceof DomainError && error.code === 'PERIOD_TOO_LARGE') {
      try {
        let credit = money(0);
        let debit = money(0);
        for (const q of [1, 2, 3, 4] as const) {
          const qReport = await readPeriod(`${taxYear}-Q${q}`);
          if (qReport === null) {
            return {
              available: false,
              credit: money(0),
              debit: money(0),
              warning: 'Mô-đun Kế toán chưa được bật cho tổ chức; không thể đối chiếu Sổ cái TK 3335.',
            };
          }
          const tb = qReport.trialBalance.rows.find((r) => r.accountCode === '3335');
          credit = credit.plus(money(tb?.credit ?? 0));
          debit = debit.plus(money(tb?.debit ?? 0));
        }
        return { available: true, credit, debit, warning: null };
      } catch (qError) {
        if (qError instanceof DomainError && (qError.code === 'PERIOD_TOO_LARGE' || qError.code === 'MODULE_OFF')) {
          return { available: false, credit: money(0), debit: money(0), warning: qError.message };
        }
        throw qError;
      }
    }
    throw error;
  }
}

interface ComputedPitAnnualPackContext {
  summary: HrPitAnnualPackSummary;
  employer: DeclarationEmployer;
  qtt051Doc: DeclarationDocument;
  qtt052Doc: HrDeclarationDocument;
  checklistRows: PitAnnualChecklistExportRow[];
}

async function computePitAnnualPack(
  ctx: QueryContext,
  rawInput: HrPitAnnualPackAsk,
  options: { requireReady: boolean },
): Promise<ComputedPitAnnualPackContext> {
  const { taxYear, legalEntityId: requestedEntityId } = zHrPitAnnualPackAsk.parse(rawInput);
  const scoped = await resolveScopedEntity(ctx, requestedEntityId);
  await assertLegalEntityAllowed(ctx, scoped.id);

  const entityRow = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select(['id', 'name', 'tax_code', 'is_default'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', scoped.id)
    .where(legalEntityScopeSql('id'))
    .executeTakeFirst();
  if (!entityRow) {
    throw new DomainError('HR_LEGAL_ENTITY_NOT_FOUND', 404, 'Không tìm thấy pháp nhân này');
  }

  const tenantAddress = entityRow.is_default
    ? ((
        await ctx.trx
          .selectFrom('ludy_kernel.tenant')
          .select('address')
          .where('org_id', '=', ctx.orgId)
          .executeTakeFirst()
      )?.address ?? null)
    : null;
  const employer: DeclarationEmployer = {
    name: entityRow.name,
    taxCode: entityRow.tax_code,
    address: tenantAddress,
  };

  const yearMonths = Array.from({ length: 12 }, (_, idx) => `${taxYear}-${String(idx + 1).padStart(2, '0')}`);

  const runs = await ctx.trx
    .selectFrom('ludy_hr.payroll_run')
    .select(['id', 'month', 'status'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entityRow.id)
    .where('status', 'in', [...APPROVED_STATUSES])
    .where('month', 'in', yearMonths)
    .where(legalEntityScopeSql('legal_entity_id'))
    .execute();

  const monthOfRun = new Map(runs.map((r) => [r.id, r.month]));
  const approvedMonths = [...new Set(runs.map((r) => r.month))].sort();

  const rawLines =
    runs.length === 0
      ? []
      : await ctx.trx
          .selectFrom('ludy_hr.payroll_line')
          .select([
            'run_id',
            'employee_id',
            'kind',
            'adjusts_run_id',
            'gross',
            'employee_insurance',
            'employer_insurance',
            'union_fee',
            'taxable_income',
            'pit',
          ])
          .addSelect('breakdown')
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', entityRow.id)
          .where('run_id', 'in', [...monthOfRun.keys()])
          .where('status', '=', 'calculated')
          .where(legalEntityScopeSql('legal_entity_id'))
          .execute();

  const adjustedRunIds = [...new Set(rawLines.flatMap((r) => (r.adjusts_run_id ? [r.adjusts_run_id] : [])))];
  const adjustedMonths = new Map<string, string>();
  if (adjustedRunIds.length > 0) {
    const adjustedRuns = await ctx.trx
      .selectFrom('ludy_hr.payroll_run')
      .select(['id', 'month'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', adjustedRunIds)
      .where(legalEntityScopeSql('legal_entity_id'))
      .execute();
    for (const r of adjustedRuns) adjustedMonths.set(r.id, r.month);
  }

  let employeePitDec = money(0);
  const lines: DeclarationLine[] = rawLines.map((r) => {
    const pitStr = String(r.pit ?? '0');
    employeePitDec = employeePitDec.plus(money(pitStr));
    return {
      month: monthOfRun.get(r.run_id) as string,
      employeeId: r.employee_id,
      kind: r.kind as 'pay' | 'adjustment',
      gross: String(r.gross ?? '0'),
      employeeInsurance: String(r.employee_insurance ?? '0'),
      employerInsurance: String(r.employer_insurance ?? '0'),
      unionFee: String(r.union_fee ?? '0'),
      taxableIncome: String(r.taxable_income ?? '0'),
      pit: pitStr,
      breakdown: declarationBreakdownOf(r.breakdown, r.kind),
      adjustsMonth: r.adjusts_run_id ? (adjustedMonths.get(r.adjusts_run_id) ?? null) : null,
    };
  });

  const allEmployeeIds = [...new Set(lines.map((l) => l.employeeId))];
  if (allEmployeeIds.length > HR_DECLARATION_MAX_PEOPLE) {
    throw new DomainError(
      'EXPORT_TOO_LARGE',
      422,
      `Có hơn ${HR_DECLARATION_MAX_PEOPLE} người trong bảng kê này; không xuất được một lần`,
    );
  }

  const employees =
    allEmployeeIds.length === 0
      ? []
      : await ctx.trx
          .selectFrom('ludy_hr.payroll_employee as e')
          .leftJoin('ludy_hr.department as d', (join) =>
            join.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'),
          )
          .select([
            'e.id',
            'e.display_name',
            'e.birth_date',
            'e.job_title',
            'd.name as department_name',
            'e.ended_on',
            'e.erased_at',
            'e.finalization_authorized_years',
          ])
          .where('e.org_id', '=', ctx.orgId)
          .where('e.legal_entity_id', '=', entityRow.id)
          .where('e.id', 'in', allEmployeeIds)
          .where(legalEntityScopeSql('e.legal_entity_id'))
          .execute();
  if (employees.length !== allEmployeeIds.length) {
    throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 409, 'Một dòng lương nêu một nhân viên không còn trong danh sách');
  }

  const employmentRows =
    allEmployeeIds.length === 0
      ? []
      : await ctx.trx
          .selectFrom('ludy_hr.payroll_employment')
          .select(['employee_id', 'effective_from', 'contract_type'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', entityRow.id)
          .where('employee_id', 'in', allEmployeeIds)
          .where(legalEntityScopeSql('legal_entity_id'))
          .orderBy('effective_from', 'asc')
          .orderBy('created_at', 'asc')
          .orderBy('id', 'asc')
          .execute();

  const startedOn = new Map<string, string>();
  const contractsByEmployee = new Map<string, DeclarationContractTerm[]>();
  for (const row of employmentRows) {
    const eff = iso(row.effective_from);
    if (!startedOn.has(row.employee_id)) startedOn.set(row.employee_id, eff);
    const list = contractsByEmployee.get(row.employee_id) ?? [];
    list.push({ effectiveFrom: eff, contractType: row.contract_type as DeclarationContractType });
    contractsByEmployee.set(row.employee_id, list);
  }

  // Never open sealed CCCD/MST in 1-click annual pack.
  const persons: DeclarationPerson[] = employees.map((e) => {
    const erased = e.erased_at !== null;
    return {
      employeeId: e.id,
      name: erased ? HR_ERASED_NAME : e.display_name,
      birthDate: !erased && e.birth_date !== null ? iso(e.birth_date) : null,
      taxCode: null,
      insuranceNumber: null,
      identityNumber: null,
      position: erased ? null : (e.job_title ?? null),
      workplace: erased ? null : (e.department_name ?? null),
      contracts: erased ? [] : (contractsByEmployee.get(e.id) ?? []),
      startedOn: startedOn.get(e.id) ?? '1900-01-01',
      endedOn: e.ended_on === null ? null : iso(e.ended_on),
      finalizationAuthorizedYears: [...e.finalization_authorized_years],
    };
  });

  const qtt051Doc = buildAnnual({
    year: taxYear,
    employer,
    persons,
    lines,
    approvedMonths,
  });
  const qtt052Doc = await loadQtt052Document(ctx, entityRow.id, employer, taxYear, { openSealed: false });

  const row051Count = qtt051Doc.sheets[1]?.rows.length ?? 0;
  const row052Rows = qtt052Doc.sheets[1]?.rows ?? [];
  const row052Count = row052Rows.length;
  const contractorPayoutCount = row052Rows.reduce((sum, r) => sum + Number(r.payoutCount || 0), 0);
  const contractorPitDec = money(qtt052Doc.sheets[1]?.totals?.pit ?? '0');

  const ready = runs.length > 0 || contractorPayoutCount > 0;
  if (options.requireReady && !ready) {
    throw new DomainError(
      'HR_PIT_ANNUAL_NOT_READY',
      409,
      `Chưa có bảng lương hoặc khoản chi trả CTV đã duyệt trong năm ${taxYear} nên chưa xuất được gói quyết toán thuế TNCN năm`,
    );
  }

  const rawChecklist = await ctx.trx
    .selectFrom('ludy_hr.pit_finalization_item as p')
    .innerJoin('ludy_hr.payroll_employee as e', (j) =>
      j.onRef('e.org_id', '=', 'p.org_id').onRef('e.id', '=', 'p.employee_id'),
    )
    .select([
      'e.display_name',
      'e.erased_at',
      'p.erased_at as item_erased_at',
      'p.eligibility_status',
      'p.authorization_status',
      'p.certificate_03_issued',
    ])
    .where('p.org_id', '=', ctx.orgId)
    .where('p.legal_entity_id', '=', entityRow.id)
    .where('p.tax_year', '=', taxYear)
    .where(legalEntityScopeSql('p.legal_entity_id'))
    .orderBy('e.display_name', 'asc')
    .orderBy('p.id', 'asc')
    .execute();

  if (rawChecklist.length > HR_DECLARATION_MAX_PEOPLE) {
    throw new DomainError(
      'EXPORT_TOO_LARGE',
      422,
      `Có hơn ${HR_DECLARATION_MAX_PEOPLE} người trong bảng kê này; không xuất được một lần`,
    );
  }

  let eligibleCount = 0;
  let authorizedCount = 0;
  let missing03TncnCount = 0;
  let issued03TncnCount = 0;

  const checklistRows: PitAnnualChecklistExportRow[] = rawChecklist.map((r) => {
    const erased = r.erased_at !== null || r.item_erased_at !== null;
    const eligibilityStatus = r.eligibility_status as HrPitEligibilityStatus;
    const authorizationStatus = r.authorization_status as HrPitAuthorizationStatus;
    if (eligibilityStatus === 'eligible') eligibleCount += 1;
    if (authorizationStatus === 'authorized') authorizedCount += 1;
    if (r.certificate_03_issued) issued03TncnCount += 1;
    else if (authorizationStatus !== 'authorized' && !erased) missing03TncnCount += 1;
    return {
      employeeName: erased ? HR_ERASED_NAME : r.display_name,
      eligibilityStatus,
      authorizationStatus,
      certificate03Issued: r.certificate_03_issued,
      erased,
    };
  });

  const gl3335 = await queryAnnualLedger3335Safely(ctx, taxYear, entityRow.id);
  const expectedTotalDec = employeePitDec.plus(contractorPitDec);
  const annualDeltaDec = expectedTotalDec.minus(gl3335.credit);
  const pitMatchesGl = gl3335.available && ready && annualDeltaDec.isZero();

  const employeePitTotal = toMoney(employeePitDec);
  const contractorPitTotal = toMoney(contractorPitDec);
  const expectedTotalPit = toMoney(expectedTotalDec);
  const gl3335AnnualCredit = toMoney(gl3335.credit);
  const gl3335AnnualDebit = toMoney(gl3335.debit);
  const annualDelta = toMoney(annualDeltaDec);

  const warnings: string[] = [];
  if (!ready) {
    warnings.push(`Chưa có bảng lương hoặc khoản chi trả CTV đã duyệt trong năm ${taxYear}.`);
  }
  if (gl3335.warning) {
    warnings.push(gl3335.warning);
  }
  if (gl3335.available && ready && !pitMatchesGl) {
    warnings.push(
      `Tổng thuế TNCN khấu trừ trong năm (${expectedTotalPit}) chưa khớp với phát sinh Có TK 3335 trên Sổ cái (${gl3335AnnualCredit}).`,
    );
  }
  if (missing03TncnCount > 0) {
    warnings.push(
      `Còn ${missing03TncnCount} nhân viên chưa ủy quyền quyết toán nhưng chưa ghi nhận cấp chứng từ 03/TNCN.`,
    );
  }
  if (approvedMonths.length > 0 && approvedMonths.length < 12) {
    warnings.push(`Mới có ${approvedMonths.length}/12 tháng có bảng lương đã duyệt trong năm ${taxYear}.`);
  }

  const summary: HrPitAnnualPackSummary = {
    legalEntityId: entityRow.id,
    legalEntityName: entityRow.name,
    taxYear,
    ready,
    approvedMonths,
    contractorPayoutCount,
    row051Count,
    row052Count,
    employeePitTotal,
    contractorPitTotal,
    expectedTotalPit,
    glAvailable: gl3335.available,
    gl3335AnnualCredit,
    gl3335AnnualDebit,
    annualDelta,
    pitMatchesGl,
    eligibleCount,
    authorizedCount,
    missing03TncnCount,
    issued03TncnCount,
    warnings,
  };

  return {
    summary,
    employer,
    qtt051Doc,
    qtt052Doc,
    checklistRows,
  };
}

const entityTargetOf = (input: { legalEntityId?: string | undefined }) =>
  input.legalEntityId ? { type: 'kernel.legal_entity', id: input.legalEntityId } : null;

export const pitAnnualSummaryQuery = defineQuery({
  name: 'hr.payroll.pit_annual.summary',
  input: zHrPitAnnualPackAsk,
  access: MANAGERS,
  sensitive: true,
  target: entityTargetOf,
  auditDetail: () => ({ scope: 'hr.payroll_pit_annual_pack' }),
  handler: async (ctx, input: HrPitAnnualPackAsk): Promise<HrPitAnnualPackSummary> => {
    const { summary } = await computePitAnnualPack(ctx, input, { requireReady: false });
    return summary;
  },
});

export const pitAnnualExportCommand = defineCommand({
  name: 'hr.payroll.pit_annual.export',
  input: zHrPitAnnualPackAsk,
  risk: 'R2',
  sideEffect: 'external',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: entityTargetOf,
  writes: [],
  handler: async (ctx, input: HrPitAnnualPackAsk): Promise<HrPitAnnualPackExportResult> => {
    const { summary, employer, qtt051Doc, qtt052Doc, checklistRows } = await computePitAnnualPack(ctx, input, {
      requireReady: true,
    });

    const qtt051Copy: DeclarationDocument = {
      ...qtt051Doc,
      notes: qtt051Doc.notes.includes(SEALED_ANNUAL_NOTICE)
        ? [...qtt051Doc.notes]
        : [...qtt051Doc.notes, SEALED_ANNUAL_NOTICE],
    };
    const qtt052Copy: HrDeclarationDocument = {
      ...qtt052Doc,
      notes: qtt052Doc.notes.includes(SEALED_ANNUAL_NOTICE)
        ? [...qtt052Doc.notes]
        : [...qtt052Doc.notes, SEALED_ANNUAL_NOTICE],
    };

    const bytes = await buildPitAnnualPackWorkbook({
      summary,
      employer,
      qtt051Doc: qtt051Copy,
      qtt052Doc: qtt052Copy,
      checklistRows,
      sealedNotice: SEALED_ANNUAL_NOTICE,
    });
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const filename = `ludy-quyet-toan-thue-tncn-${summary.taxYear}.xlsx`;

    ctx.audit({
      taxYear: summary.taxYear,
      legalEntityId: summary.legalEntityId,
      row051Count: summary.row051Count,
      row052Count: summary.row052Count,
      checklistCount: checklistRows.length,
      sha256,
    });

    return {
      filename,
      mimeType: XLSX_MIME,
      sha256,
      xlsxBase64: Buffer.from(bytes).toString('base64'),
      taxYear: summary.taxYear,
      legalEntityId: summary.legalEntityId,
      row051Count: summary.row051Count,
      row052Count: summary.row052Count,
      checklistCount: checklistRows.length,
    };
  },
});

export const pitFinalizationBatchIssue03Command = defineCommand({
  name: 'hr.payroll.pit_finalization.batch_issue_03',
  input: zHrPitFinalizationBatchIssue03Ask,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: entityTargetOf,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'pit_finalization_item', [
      'certificate_03_issued',
      'certificate_03_ref',
      'updated_at',
    ]),
  ],
  handler: async (ctx, rawInput: HrPitFinalizationBatchIssue03Ask): Promise<HrPitFinalizationBatchIssue03Result> => {
    userOf(ctx.actor);
    const input = zHrPitFinalizationBatchIssue03Ask.parse(rawInput);

    const scoped = await resolveScopedEntity(ctx, input.legalEntityId);
    await assertLegalEntityAllowed(ctx, scoped.id);

    const entityRow = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', scoped.id)
      .where(legalEntityScopeSql('id'))
      .executeTakeFirst();
    if (!entityRow) {
      throw new DomainError('HR_LEGAL_ENTITY_NOT_FOUND', 404, 'Không tìm thấy pháp nhân này');
    }

    const preRead = await ctx.trx
      .selectFrom('ludy_hr.pit_finalization_item')
      .select(['id', 'employee_id', 'certificate_03_issued', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entityRow.id)
      .where('tax_year', '=', input.taxYear)
      .where(legalEntityScopeSql('legal_entity_id'))
      .orderBy('employee_id', 'asc')
      .orderBy('id', 'asc')
      .execute();

    if (preRead.length > HR_DECLARATION_MAX_PEOPLE) {
      throw new DomainError(
        'EXPORT_TOO_LARGE',
        422,
        `Có hơn ${HR_DECLARATION_MAX_PEOPLE} người trong bảng kê này; không xử lý được một lần`,
      );
    }

    if (preRead.length === 0) {
      ctx.audit({
        taxYear: input.taxYear,
        legalEntityId: entityRow.id,
        issuedCount: 0,
        skippedCount: 0,
      });
      return {
        taxYear: input.taxYear,
        legalEntityId: entityRow.id,
        issuedCount: 0,
        skippedCount: 0,
        alreadyIssuedCount: 0,
      };
    }

    // Acquire employee erasure advisory locks in sorted employee_id order BEFORE locking pit_finalization_item
    // rows FOR UPDATE, matching hr.payroll.employee.erase and pitFinalizationUpdate lock order (preventing AB-BA deadlocks).
    const lockEmployeeIds = [
      ...new Set(
        preRead
          .filter((item) => !item.certificate_03_issued && item.erased_at === null)
          .map((item) => item.employee_id),
      ),
    ].sort();

    if (lockEmployeeIds.length > 0) {
      const lockKeys = lockEmployeeIds.map(
        (empId) => `hr_emp_erase:${ctx.orgId.toLowerCase()}:${empId.toLowerCase()}`,
      );
      await sql`
        SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(u.k, 0))
          FROM pg_catalog.unnest(${lockKeys}::text[]) WITH ORDINALITY AS u(k, ord)
         ORDER BY u.ord
      `.execute(ctx.trx);
    }

    const lockedItems = await ctx.trx
      .selectFrom('ludy_hr.pit_finalization_item')
      .select([
        'id',
        'employee_id',
        'authorization_status',
        'certificate_03_issued',
        'certificate_03_ref',
        'erased_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entityRow.id)
      .where('tax_year', '=', input.taxYear)
      .where(legalEntityScopeSql('legal_entity_id'))
      .orderBy('employee_id', 'asc')
      .orderBy('id', 'asc')
      .forUpdate()
      .execute();

    if (lockedItems.length > HR_DECLARATION_MAX_PEOPLE) {
      throw new DomainError(
        'EXPORT_TOO_LARGE',
        422,
        `Có hơn ${HR_DECLARATION_MAX_PEOPLE} người trong bảng kê này; không xử lý được một lần`,
      );
    }

    // If a concurrent sync inserted a new unissued item after preRead, lock its erasure advisory key safely too.
    const lockedSet = new Set(lockEmployeeIds);
    const extraEmpIds = [
      ...new Set(
        lockedItems
          .filter(
            (item) =>
              !item.certificate_03_issued &&
              item.authorization_status !== 'authorized' &&
              item.erased_at === null &&
              !lockedSet.has(item.employee_id),
          )
          .map((item) => item.employee_id),
      ),
    ].sort();
    for (const empId of extraEmpIds) {
      await lockEmployeeErasure(ctx.trx, ctx.orgId, empId);
    }

    const allEmployeeIds = [...new Set(lockedItems.map((i) => i.employee_id))];
    const employeeRows =
      allEmployeeIds.length === 0
        ? []
        : await ctx.trx
            .selectFrom('ludy_hr.payroll_employee')
            .select(['id', 'display_name', 'erased_at'])
            .where('org_id', '=', ctx.orgId)
            .where('legal_entity_id', '=', entityRow.id)
            .where('id', 'in', allEmployeeIds)
            .where(legalEntityScopeSql('legal_entity_id'))
            .execute();

    const employeeById = new Map(employeeRows.map((e) => [e.id, e]));

    const prefix = input.refPrefix ?? `03TNCN-${input.taxYear}`;
    const usedRefs = new Set<string>();
    let alreadyIssuedCount = 0;
    let maxMatchedSeq = 0;

    for (const item of lockedItems) {
      if (item.certificate_03_issued) {
        alreadyIssuedCount += 1;
      }
      if (item.certificate_03_ref) {
        usedRefs.add(item.certificate_03_ref);
        const expectedHead = `${prefix}-`;
        if (item.certificate_03_ref.startsWith(expectedHead)) {
          const tail = item.certificate_03_ref.slice(expectedHead.length);
          if (/^\d+$/.test(tail)) {
            const parsedSeq = Number(tail);
            if (Number.isSafeInteger(parsedSeq) && parsedSeq > maxMatchedSeq) {
              maxMatchedSeq = parsedSeq;
            }
          }
        }
      }
    }

    const candidates = lockedItems
      .filter((item) => {
        if (item.certificate_03_issued || item.authorization_status === 'authorized' || item.erased_at !== null) {
          return false;
        }
        const emp = employeeById.get(item.employee_id);
        return emp !== undefined && emp.erased_at === null;
      })
      .sort((a, b) => {
        const nameA = employeeById.get(a.employee_id)?.display_name ?? '';
        const nameB = employeeById.get(b.employee_id)?.display_name ?? '';
        return nameA.localeCompare(nameB, 'vi') || a.employee_id.localeCompare(b.employee_id) || a.id.localeCompare(b.id);
      });

    const skippedCount = lockedItems.length - alreadyIssuedCount - candidates.length;
    let seq = Math.max(alreadyIssuedCount, maxMatchedSeq) + 1;
    const assignments: { id: string; ref: string }[] = [];

    for (const candidate of candidates) {
      let ref = `${prefix}-${String(seq).padStart(4, '0')}`;
      while (usedRefs.has(ref)) {
        seq += 1;
        ref = `${prefix}-${String(seq).padStart(4, '0')}`;
      }
      usedRefs.add(ref);
      seq += 1;
      assignments.push({ id: candidate.id, ref });
    }

    if (assignments.length > 0) {
      const ids = assignments.map((a) => a.id);
      const refs = assignments.map((a) => a.ref);
      await sql`
        UPDATE ludy_hr.pit_finalization_item AS p
           SET certificate_03_issued = true,
               certificate_03_ref = v.ref,
               updated_at = ${ctx.now}
          FROM pg_catalog.unnest(${ids}::uuid[], ${refs}::text[]) AS v(id, ref)
         WHERE p.org_id = ${ctx.orgId}
           AND p.id = v.id
      `.execute(ctx.trx);
    }

    ctx.audit({
      taxYear: input.taxYear,
      legalEntityId: entityRow.id,
      issuedCount: candidates.length,
      skippedCount,
    });

    return {
      taxYear: input.taxYear,
      legalEntityId: entityRow.id,
      issuedCount: candidates.length,
      skippedCount,
      alreadyIssuedCount,
    };
  },
});

export const hrPitAnnualPackQueries = [pitAnnualSummaryQuery];
export const hrPitAnnualPackCommands = [pitAnnualExportCommand, pitFinalizationBatchIssue03Command];
