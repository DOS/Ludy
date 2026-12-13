// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 26 (S26-2, #8609): 1-Click BHXH Dossier Pack (.xlsx):
// 338x-C12 Tie-Out + D02-LT + TK1-TS Readiness + C12 Variance.
// Zero new DB tables, zero cross-module SQL, zero AI calls. Reads frozen approved payroll runs and saved C12
// reconciliation records, queries Finance via finance.payroll_posting.regime (in CommandContext) /
// finance.books.regime_state + finance.ledger.period with clean Finance-off fallback, never opens sealed
// CCCD/MST/BHXH tokens, enforces MANAGERS + ctx_le_scope() + HR_DECLARATION_MAX_PEOPLE, and writes zero-PII audit.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  HR_DECLARATION_MAX_PEOPLE,
  HR_ERASED_NAME,
  zHrBhxhPackAsk,
  type BooksRegimeState,
  type HrBhxhPackAsk,
  type HrBhxhPackC12Status,
  type HrBhxhPackExportResult,
  type HrBhxhPackFundRow,
  type HrBhxhPackRegime,
  type HrBhxhPackSummary,
  type HrC12DiscrepancyStatus,
  type HrC12MatchedBy,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';
import { Decimal, money, toMoney, type DecimalValue } from '@ludy/l10n-vn';
import {
  buildBhxhFundPackWorkbook,
  type BhxhC12ExportMeta,
  type BhxhC12ExportRow,
  type Tk1TsReadinessRow,
} from './bhxh-fund-xlsx.ts';
import {
  buildD02LtListing,
  type DeclarationBreakdown,
  type DeclarationContractTerm,
  type DeclarationContractType,
  type DeclarationEmployer,
  type DeclarationLine,
  type DeclarationPerson,
} from './declarations.ts';
import { assertLegalEntityAllowed, legalEntityScopeSql } from './employees.ts';
import { resolveScopedEntity } from './executive-dashboard.ts';
import { isoDate as iso, monthEnd, previousMonth } from './payroll-dates.ts';

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const APPROVED_STATUSES = ['approved', 'paid', 'closed'] as const;
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' as const;

const SEALED_BHXH_NOTICE =
  'Gói hồ sơ BHXH 1-click giữ nguyên trạng thái niêm phong cho số CCCD, MST và số sổ BHXH; tải tờ khai D02-LT riêng trên Bảng kê khai báo (kèm MFA) khi cần mở số định danh.';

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

interface StoredDiscrepancyRaw {
  rowNumber: number | null;
  alias: string;
  employeeId: string | null;
  status: HrC12DiscrepancyStatus;
  matchedBy: HrC12MatchedBy;
  c12Wage: string;
  ludyWage: string;
  wageDiff: string;
  c12EmployeeContrib: string;
  ludyEmployeeContrib: string;
  employeeContribDiff: string;
  c12EmployerContrib: string;
  ludyEmployerContrib: string;
  employerContribDiff: string;
  note: string | null;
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

interface StoredFundEntry {
  fund: string;
  employee: string;
  employer: string;
}

function extractFundEntries(raw: unknown): StoredFundEntry[] {
  const obj = parseJsonObject(raw);
  const insurance = parseJsonObject(obj?.insurance);
  if (!Array.isArray(insurance?.funds)) return [];
  const out: StoredFundEntry[] = [];
  for (const item of insurance.funds) {
    const f = parseJsonObject(item);
    if (
      f &&
      typeof f.fund === 'string' &&
      typeof f.employee === 'string' &&
      typeof f.employer === 'string'
    ) {
      out.push({ fund: f.fund, employee: f.employee, employer: f.employer });
    }
  }
  return out;
}

function safeMoney(raw: unknown): DecimalValue {
  if (raw === null || raw === undefined) return money(0);
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return money(0);
    try {
      return money(String(raw));
    } catch {
      return money(0);
    }
  }
  if (typeof raw === 'string') {
    if (raw.trim() === '') return money(0);
    try {
      return money(raw);
    } catch {
      return money(0);
    }
  }
  return money(0);
}

function fixed2(val: DecimalValue): string {
  return val.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

function bhxhAccountMetaList(regime: HrBhxhPackRegime): ReadonlyArray<{ code: string; label: string }> {
  return [
    { code: '3383', label: 'Bảo hiểm xã hội (BHXH)' },
    { code: '3384', label: 'Bảo hiểm y tế (BHYT)' },
    {
      code: regime === 'tt99' ? '3386' : '3385',
      label: 'Bảo hiểm thất nghiệp (BHTN)',
    },
    { code: '3382', label: 'Kinh phí công đoàn (KPCĐ)' },
  ];
}

function hasTryRun(ctx: QueryContext): ctx is CommandContext {
  return typeof (ctx as Partial<CommandContext>).tryRun === 'function';
}

async function resolveAccountingRegime(
  ctx: QueryContext,
  legalEntityId: string,
  month: string,
  monthLedger: LedgerPeriodReport | null,
): Promise<HrBhxhPackRegime> {
  const date = monthEnd(month);

  if (ctx.installed('finance')) {
    if (hasTryRun(ctx)) {
      try {
        const res = await ctx.tryRun<{ regime: string; chartVersion: string }>(
          'finance.payroll_posting.regime',
          { legalEntityId, date },
          {
            recover: (refusal) =>
              refusal.code === 'MODULE_OFF' ||
              refusal.code === 'NOT_FOUND' ||
              refusal.code === 'FINANCE_LEDGER_UNCONFIGURED' ||
              refusal.code === 'FORBIDDEN',
          },
        );
        if (res.status === 'ok' && (res.value.regime === 'tt99' || res.value.regime === 'tt133')) {
          return res.value.regime;
        }
      } catch (error) {
        if (!(error instanceof DomainError && error.code === 'COMMAND_NOT_FOUND')) {
          throw error;
        }
      }
    }

    const booksRes = await ctx.query<BooksRegimeState>('finance.books.regime_state', {});
    if (booksRes.status === 'ok') {
      const ent = booksRes.value.entities.find((e) => e.legalEntityId === legalEntityId);
      if (ent) {
        if (ent.scheduled && ent.scheduled.effectiveFrom <= date) {
          return ent.scheduled.regime === 'tt99' ? 'tt99' : 'tt133';
        }
        if (ent.since === null || date >= ent.since) {
          return ent.regime === 'tt99' ? 'tt99' : 'tt133';
        }
      }
    }
  }

  if (monthLedger) {
    const has3386 = monthLedger.trialBalance.rows.some((r) => r.accountCode === '3386');
    const has3385 = monthLedger.trialBalance.rows.some((r) => r.accountCode === '3385');
    if (has3386 && !has3385) return 'tt99';
  }
  return 'tt133';
}

async function queryLedgerSafely(
  ctx: QueryContext,
  period: string,
  legalEntityId: string,
): Promise<{ report: LedgerPeriodReport | null; warning: string | null }> {
  if (!ctx.installed('finance')) {
    return { report: null, warning: 'Mô-đun Kế toán chưa được cài đặt; không thể đối chiếu Sổ cái TK 338x.' };
  }
  try {
    const lookup = await ctx.query<LedgerPeriodReport>('finance.ledger.period', { period, legalEntityId });
    if (lookup.status === 'not_installed') {
      return { report: null, warning: 'Mô-đun Kế toán chưa được bật cho tổ chức; không thể đối chiếu Sổ cái TK 338x.' };
    }
    return { report: lookup.value, warning: null };
  } catch (error) {
    if (error instanceof DomainError && (error.code === 'PERIOD_TOO_LARGE' || error.code === 'MODULE_OFF')) {
      return { report: null, warning: error.message };
    }
    throw error;
  }
}

function parseStoredDiscrepancies(raw: unknown): StoredDiscrepancyRaw[] {
  const arr = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return Array.isArray(arr) ? (arr as StoredDiscrepancyRaw[]) : [];
}

interface ComputedBhxhPackContext {
  summary: HrBhxhPackSummary;
  employer: DeclarationEmployer;
  d02Doc: ReturnType<typeof buildD02LtListing>['document'];
  tk1tsRows: Tk1TsReadinessRow[];
  c12Meta: BhxhC12ExportMeta | null;
}

async function computeBhxhPack(
  ctx: QueryContext,
  rawInput: HrBhxhPackAsk,
  options: { requireReady: boolean },
): Promise<ComputedBhxhPackContext> {
  const { month, legalEntityId: requestedEntityId } = zHrBhxhPackAsk.parse(rawInput);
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

  const prevMonth = previousMonth(month);
  const monthsToLoad = [month, prevMonth];

  const runs = await ctx.trx
    .selectFrom('ludy_hr.payroll_run')
    .select(['id', 'month', 'status'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entityRow.id)
    .where('status', 'in', [...APPROVED_STATUSES])
    .where('month', 'in', monthsToLoad)
    .where(legalEntityScopeSql('legal_entity_id'))
    .execute();

  const runsForMonth = runs.filter((r) => r.month === month);
  const monthOfRun = new Map(runs.map((r) => [r.id, r.month]));
  const approvedMonthsSet = new Set(runs.map((r) => r.month));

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
            'breakdown',
          ])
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

  const lines: DeclarationLine[] = rawLines.map((r) => ({
    month: monthOfRun.get(r.run_id) as string,
    employeeId: r.employee_id,
    kind: r.kind as 'pay' | 'adjustment',
    gross: String(r.gross ?? '0'),
    employeeInsurance: String(r.employee_insurance ?? '0'),
    employerInsurance: String(r.employer_insurance ?? '0'),
    unionFee: String(r.union_fee ?? '0'),
    taxableIncome: String(r.taxable_income ?? '0'),
    pit: String(r.pit ?? '0'),
    breakdown: declarationBreakdownOf(r.breakdown, r.kind),
    adjustsMonth: r.adjusts_run_id ? (adjustedMonths.get(r.adjusts_run_id) ?? null) : null,
  }));

  const allEmployeeIds = [...new Set(lines.map((l) => l.employeeId))];
  if (allEmployeeIds.length > HR_DECLARATION_MAX_PEOPLE) {
    throw new DomainError(
      'EXPORT_TOO_LARGE',
      422,
      `Có hơn ${HR_DECLARATION_MAX_PEOPLE} người trong bảng kê này; không xuất được một lần`,
    );
  }

  // Never select or open sealed columns (insurance_number_sealed, national_id_sealed, tax_code_sealed);
  // only check boolean presence via SQL IS NOT NULL.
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
            'e.address',
            'e.job_title',
            'd.name as department_name',
            'e.ended_on',
            'e.erased_at',
            'e.finalization_authorized_years',
            sql<boolean>`e.insurance_number_sealed IS NOT NULL`.as('has_insurance_number'),
            sql<boolean>`e.national_id_sealed IS NOT NULL`.as('has_national_id'),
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

  const d02ApprovedMonths = [...new Set([month, prevMonth].filter((m) => approvedMonthsSet.has(m)))].sort();
  const d02Result = buildD02LtListing({
    month,
    employer,
    persons,
    lines: lines.filter((l) => l.month === month),
    previousLines: approvedMonthsSet.has(prevMonth)
      ? lines.filter((l) => l.month === prevMonth && l.kind === 'pay')
      : null,
    approvedMonths: d02ApprovedMonths,
  });
  const d02Doc = d02Result.document;
  const d02MovementCount = d02Doc.sheets[0]?.rows.length ?? 0;

  const ready = runsForMonth.length > 0 || d02MovementCount > 0;
  if (options.requireReady && !ready) {
    throw new DomainError(
      'HR_BHXH_PACK_NOT_READY',
      409,
      `Chưa có bảng lương đã duyệt hoặc biến động D02-LT cho tháng ${month} nên chưa xuất được gói hồ sơ BHXH`,
    );
  }

  // TK1-TS readiness for employees in the month's payroll runs plus any D02-LT listed employees
  const monthEmployeeSet = new Set<string>();
  for (const r of rawLines) {
    if (monthOfRun.get(r.run_id) === month) monthEmployeeSet.add(r.employee_id);
  }
  const tk1tsIdSet = new Set<string>([...monthEmployeeSet, ...d02Result.listed]);
  const employeeById = new Map(employees.map((e) => [e.id, e]));

  const tk1tsRows: Tk1TsReadinessRow[] = [...tk1tsIdSet]
    .map((empId) => {
      const e = employeeById.get(empId)!;
      const erased = e.erased_at !== null;
      return {
        employeeId: e.id,
        name: erased ? HR_ERASED_NAME : e.display_name,
        departmentName: erased ? null : (e.department_name ?? null),
        jobTitle: erased ? null : (e.job_title ?? null),
        hasInsuranceNumber: !erased && e.has_insurance_number === true,
        hasIdentityNumber: !erased && e.has_national_id === true,
        hasBirthDate: !erased && e.birth_date !== null,
        hasAddress: !erased && typeof e.address === 'string' && e.address.trim() !== '',
        erased,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'vi') || a.employeeId.localeCompare(b.employeeId));

  const tk1tsTotalCount = tk1tsRows.length;
  const tk1tsReadyCount = tk1tsRows.filter((r) => !r.erased && r.hasInsuranceNumber).length;
  const tk1tsMissingCount = tk1tsRows.filter((r) => !r.erased && !r.hasInsuranceNumber).length;

  // Query GL 338x and accounting regime via Finance queries/commands (zero cross-module SQL)
  const monthLedgerRes = await queryLedgerSafely(ctx, month, entityRow.id);
  const regime = await resolveAccountingRegime(ctx, entityRow.id, month, monthLedgerRes.report);
  const unempAccount = regime === 'tt99' ? '3386' : '3385';

  const empShareByCode = new Map<string, DecimalValue>();
  const erShareByCode = new Map<string, DecimalValue>();
  const addFundShare = (code: string, employeeDelta: DecimalValue, employerDelta: DecimalValue) => {
    empShareByCode.set(code, (empShareByCode.get(code) ?? money(0)).plus(employeeDelta));
    erShareByCode.set(code, (erShareByCode.get(code) ?? money(0)).plus(employerDelta));
  };

  for (const r of rawLines) {
    if (monthOfRun.get(r.run_id) !== month) continue;
    addFundShare('3382', money(0), safeMoney(r.union_fee));
    const funds = extractFundEntries(r.breakdown);
    if (funds.length > 0) {
      for (const f of funds) {
        const fe = safeMoney(f.employee);
        const fr = safeMoney(f.employer);
        if (f.fund === 'retirement_death' || f.fund === 'sickness_maternity' || f.fund === 'work_accident') {
          addFundShare('3383', fe, fr);
        } else if (f.fund === 'health') {
          addFundShare('3384', fe, fr);
        } else if (f.fund === 'unemployment') {
          addFundShare(unempAccount, fe, fr);
        }
      }
    } else {
      const empIns = safeMoney(r.employee_insurance);
      const erIns = safeMoney(r.employer_insurance);
      if (!empIns.isZero() || !erIns.isZero()) {
        addFundShare('3383', empIns, erIns);
      }
    }
  }

  const monthTbByCode = new Map(
    (monthLedgerRes.report?.trialBalance.rows ?? []).map((row) => [row.accountCode, row]),
  );
  const glAvailable = monthLedgerRes.report !== null;

  let expected338xTotalDec = money(0);
  let expectedBhxhC12TotalDec = money(0);
  let gl338xCreditTotalDec = money(0);
  let gl338xDebitTotalDec = money(0);

  const fundRows: HrBhxhPackFundRow[] = bhxhAccountMetaList(regime).map(({ code, label }) => {
    const empAmt = empShareByCode.get(code) ?? money(0);
    const erAmt = erShareByCode.get(code) ?? money(0);
    const expected = empAmt.plus(erAmt);
    const tb = monthTbByCode.get(code);
    const glCredit = tb ? safeMoney(tb.credit) : money(0);
    const glDebit = tb ? safeMoney(tb.debit) : money(0);
    const variance = expected.minus(glCredit);
    expected338xTotalDec = expected338xTotalDec.plus(expected);
    if (code !== '3382') {
      expectedBhxhC12TotalDec = expectedBhxhC12TotalDec.plus(expected);
    }
    gl338xCreditTotalDec = gl338xCreditTotalDec.plus(glCredit);
    gl338xDebitTotalDec = gl338xDebitTotalDec.plus(glDebit);
    return {
      accountCode: code,
      accountLabel: label,
      employeeAmount: toMoney(empAmt),
      employerAmount: toMoney(erAmt),
      expectedTotal: toMoney(expected),
      glCredit: toMoney(glCredit),
      glDebit: toMoney(glDebit),
      variance: toMoney(variance),
      matched: glAvailable && variance.isZero(),
    };
  });

  const glAllMatched = glAvailable && runsForMonth.length > 0 && fundRows.every((r) => r.matched);
  const glVarianceTotalDec = expected338xTotalDec.minus(gl338xCreditTotalDec);

  // Load latest non-archived C12 reconciliation record for (legalEntityId, month)
  const c12Row = await ctx.trx
    .selectFrom('ludy_hr.bhxh_c12_reconcile')
    .select([
      'id',
      'status',
      'file_sha256',
      'total_c12_rows',
      'matched_count',
      'base_mismatch_count',
      'missing_on_ludy_count',
      'missing_on_c12_count',
      'c12_total_wage',
      'c12_total_employee_contrib',
      'c12_total_employer_contrib',
      'ludy_total_wage',
      'ludy_total_employee_contrib',
      'ludy_total_employer_contrib',
      'discrepancies_json',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entityRow.id)
    .where('period_month', '=', month)
    .where('status', 'in', ['confirmed', 'previewed'])
    .where(legalEntityScopeSql('legal_entity_id'))
    .orderBy(sql`CASE WHEN status = 'confirmed' THEN 0 ELSE 1 END`, 'asc')
    .orderBy('confirmed_at', 'desc')
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();

  let c12Status: HrBhxhPackC12Status = 'none';
  let c12RecordId: string | null = null;
  let c12MatchedCount = 0;
  let c12DiffCount = 0;
  let c12TotalWageDec = money(0);
  let c12TotalEmpDec = money(0);
  let c12TotalErDec = money(0);
  let ludyC12TotalWageDec = money(0);
  let ludyC12TotalEmpDec = money(0);
  let ludyC12TotalErDec = money(0);
  let c12Meta: BhxhC12ExportMeta | null = null;

  if (c12Row) {
    c12Status = c12Row.status === 'confirmed' ? 'confirmed' : 'previewed';
    c12RecordId = c12Row.id;
    c12MatchedCount = c12Row.matched_count;
    c12DiffCount = c12Row.base_mismatch_count + c12Row.missing_on_ludy_count + c12Row.missing_on_c12_count;
    c12TotalWageDec = safeMoney(c12Row.c12_total_wage);
    c12TotalEmpDec = safeMoney(c12Row.c12_total_employee_contrib);
    c12TotalErDec = safeMoney(c12Row.c12_total_employer_contrib);
    ludyC12TotalWageDec = safeMoney(c12Row.ludy_total_wage);
    ludyC12TotalEmpDec = safeMoney(c12Row.ludy_total_employee_contrib);
    ludyC12TotalErDec = safeMoney(c12Row.ludy_total_employer_contrib);

    const storedItems = parseStoredDiscrepancies(c12Row.discrepancies_json);
    const missingEmpIds = [
      ...new Set(
        storedItems
          .map((d) => d.employeeId)
          .filter((id): id is string => id !== null && !employeeById.has(id)),
      ),
    ];
    if (missingEmpIds.length + allEmployeeIds.length > HR_DECLARATION_MAX_PEOPLE) {
      throw new DomainError(
        'EXPORT_TOO_LARGE',
        422,
        `Có hơn ${HR_DECLARATION_MAX_PEOPLE} người trong bảng kê này; không xuất được một lần`,
      );
    }

    const extraEmpMap = new Map<string, { displayName: string; erased: boolean }>();
    if (missingEmpIds.length > 0) {
      const extraRows = await ctx.trx
        .selectFrom('ludy_hr.payroll_employee')
        .select(['id', 'display_name', 'erased_at'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entityRow.id)
        .where('id', 'in', missingEmpIds)
        .where(legalEntityScopeSql('legal_entity_id'))
        .execute();
      for (const r of extraRows) {
        extraEmpMap.set(r.id, { displayName: r.display_name, erased: r.erased_at !== null });
      }
    }

    const mappedRows: BhxhC12ExportRow[] = storedItems.map((d) => {
      let employeeName: string | null = null;
      let erased = false;
      if (d.employeeId) {
        const mainEmp = employeeById.get(d.employeeId);
        if (mainEmp) {
          erased = mainEmp.erased_at !== null;
          employeeName = erased ? HR_ERASED_NAME : mainEmp.display_name;
        } else {
          const extra = extraEmpMap.get(d.employeeId);
          if (extra) {
            erased = extra.erased;
            employeeName = extra.erased ? HR_ERASED_NAME : extra.displayName;
          }
        }
      }
      return {
        rowNumber: d.rowNumber,
        alias: d.alias,
        employeeName,
        erased,
        status: d.status,
        matchedBy: d.matchedBy,
        c12Wage: d.c12Wage,
        ludyWage: d.ludyWage,
        wageDiff: d.wageDiff,
        c12EmployeeContrib: d.c12EmployeeContrib,
        ludyEmployeeContrib: d.ludyEmployeeContrib,
        employeeContribDiff: d.employeeContribDiff,
        c12EmployerContrib: d.c12EmployerContrib,
        ludyEmployerContrib: d.ludyEmployerContrib,
        employerContribDiff: d.employerContribDiff,
        note: d.note,
      };
    });

    const sortedC12Rows = [
      ...mappedRows.filter((r) => r.status !== 'matched'),
      ...mappedRows.filter((r) => r.status === 'matched'),
    ];

    c12Meta = {
      id: c12Row.id,
      status: c12Row.status === 'confirmed' ? 'confirmed' : 'previewed',
      fileSha256: c12Row.file_sha256,
      totalC12Rows: c12Row.total_c12_rows,
      matchedCount: c12Row.matched_count,
      baseMismatchCount: c12Row.base_mismatch_count,
      missingOnLudyCount: c12Row.missing_on_ludy_count,
      missingOnC12Count: c12Row.missing_on_c12_count,
      rows: sortedC12Rows,
    };
  }

  const warnings: string[] = [];
  if (!ready) {
    warnings.push(`Chưa có bảng lương đã duyệt hoặc biến động D02-LT cho tháng ${month}.`);
  }
  if (monthLedgerRes.warning) {
    warnings.push(monthLedgerRes.warning);
  }
  if (glAvailable && runsForMonth.length > 0 && !glAllMatched) {
    warnings.push('Một số tài khoản quỹ 338x trên Sổ cái chưa khớp với bảng lương đã duyệt.');
  }
  if (!c12Row) {
    warnings.push(`Chưa có bản đối chiếu thông báo BHXH C12 cho tháng ${month}.`);
  } else if (c12DiffCount > 0) {
    warnings.push(`Có ${c12DiffCount} dòng chênh lệch trên bản đối chiếu C12 cần kiểm tra.`);
  }
  if (tk1tsMissingCount > 0) {
    warnings.push(`Còn ${tk1tsMissingCount} nhân viên chưa có số sổ BHXH (cần lập TK1-TS hoặc bổ sung).`);
  }

  const summary: HrBhxhPackSummary = {
    legalEntityId: entityRow.id,
    legalEntityName: entityRow.name,
    month,
    regime,
    ready,
    approvedRunCount: runsForMonth.length,
    glAvailable,
    glAllMatched,
    fundRows,
    expectedSocialTotal: toMoney(
      (empShareByCode.get('3383') ?? money(0)).plus(erShareByCode.get('3383') ?? money(0)),
    ),
    expectedHealthTotal: toMoney(
      (empShareByCode.get('3384') ?? money(0)).plus(erShareByCode.get('3384') ?? money(0)),
    ),
    expectedUnemploymentTotal: toMoney(
      (empShareByCode.get(unempAccount) ?? money(0)).plus(erShareByCode.get(unempAccount) ?? money(0)),
    ),
    expectedUnionTotal: toMoney(
      (empShareByCode.get('3382') ?? money(0)).plus(erShareByCode.get('3382') ?? money(0)),
    ),
    expected338xTotal: toMoney(expected338xTotalDec),
    expectedBhxhC12Total: toMoney(expectedBhxhC12TotalDec),
    gl338xCreditTotal: toMoney(gl338xCreditTotalDec),
    gl338xDebitTotal: toMoney(gl338xDebitTotalDec),
    glVarianceTotal: toMoney(glVarianceTotalDec),
    c12Imported: c12Row !== undefined,
    c12Status,
    c12RecordId,
    c12MatchedCount,
    c12DiffCount,
    c12TotalWage: fixed2(c12TotalWageDec),
    c12TotalEmployeeContrib: fixed2(c12TotalEmpDec),
    c12TotalEmployerContrib: fixed2(c12TotalErDec),
    ludyC12TotalWage: fixed2(ludyC12TotalWageDec),
    ludyC12TotalEmployeeContrib: fixed2(ludyC12TotalEmpDec),
    ludyC12TotalEmployerContrib: fixed2(ludyC12TotalErDec),
    c12WageDiff: fixed2(c12TotalWageDec.minus(ludyC12TotalWageDec)),
    c12EmployeeContribDiff: fixed2(c12TotalEmpDec.minus(ludyC12TotalEmpDec)),
    c12EmployerContribDiff: fixed2(c12TotalErDec.minus(ludyC12TotalErDec)),
    d02EmployeeCount: monthEmployeeSet.size,
    d02MovementCount,
    tk1tsTotalCount,
    tk1tsReadyCount,
    tk1tsMissingCount,
    warnings,
  };

  return {
    summary,
    employer,
    d02Doc,
    tk1tsRows,
    c12Meta,
  };
}

const entityTargetOf = (input: { legalEntityId?: string | undefined }) =>
  input.legalEntityId ? { type: 'kernel.legal_entity', id: input.legalEntityId } : null;

export const bhxhPackSummaryQuery = defineQuery({
  name: 'hr.payroll.bhxh_pack.summary',
  input: zHrBhxhPackAsk,
  access: MANAGERS,
  sensitive: true,
  target: entityTargetOf,
  auditDetail: () => ({ scope: 'hr.payroll_bhxh_pack' }),
  handler: async (ctx, input: HrBhxhPackAsk): Promise<HrBhxhPackSummary> => {
    const { summary } = await computeBhxhPack(ctx, input, { requireReady: false });
    return summary;
  },
});

export const bhxhPackExportCommand = defineCommand({
  name: 'hr.payroll.bhxh_pack.export',
  input: zHrBhxhPackAsk,
  risk: 'R2',
  sideEffect: 'external',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: entityTargetOf,
  writes: [],
  handler: async (ctx, input: HrBhxhPackAsk): Promise<HrBhxhPackExportResult> => {
    const { summary, employer, d02Doc, tk1tsRows, c12Meta } = await computeBhxhPack(ctx, input, {
      requireReady: true,
    });
    const d02Copy = {
      ...d02Doc,
      notes: d02Doc.notes.includes(SEALED_BHXH_NOTICE) ? [...d02Doc.notes] : [...d02Doc.notes, SEALED_BHXH_NOTICE],
    };

    const bytes = await buildBhxhFundPackWorkbook({
      summary,
      employer,
      d02Doc: d02Copy,
      tk1tsRows,
      c12Meta,
      sealedNotice: SEALED_BHXH_NOTICE,
    });
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const filename = `ludy-ho-so-bhxh-${summary.month}.xlsx`;

    // Zero-PII audit row before returning exported bytes
    ctx.audit({
      month: summary.month,
      legalEntityId: summary.legalEntityId,
      regime: summary.regime,
      d02Count: summary.d02MovementCount,
      tk1tsCount: summary.tk1tsTotalCount,
      c12DiffCount: summary.c12DiffCount,
      sha256,
    });

    return {
      filename,
      mimeType: XLSX_MIME,
      sha256,
      xlsxBase64: Buffer.from(bytes).toString('base64'),
      month: summary.month,
      legalEntityId: summary.legalEntityId,
      regime: summary.regime,
      d02Count: summary.d02MovementCount,
      tk1tsCount: summary.tk1tsTotalCount,
      c12DiffCount: summary.c12DiffCount,
    };
  },
});

export const hrBhxhPackQueries = [bhxhPackSummaryQuery];
export const hrBhxhPackCommands = [bhxhPackExportCommand];
