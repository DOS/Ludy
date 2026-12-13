// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 24 (S24-2, #8528): 1-Click Monthly Filing Pack Export (GL Tie-Out 334/338/3335 + D02-LT + 05/KK-TNCN .xlsx).
// Zero new DB tables, zero edits to modules/finance, zero AI calls. Reads frozen approved payroll runs and queries
// finance.ledger.period in caller context; enforces MANAGERS + ctx_le_scope() + HR_DECLARATION_MAX_PEOPLE; writes
// zero-PII audit row before returning exported bytes.
import { createHash } from 'node:crypto';
import type { MemberRole } from '@ludy/db';
import {
  HR_DECLARATION_MAX_PEOPLE,
  HR_ERASED_NAME,
  zHrFilingPackAsk,
  type BooksRegimeState,
  type HrFilingPackAsk,
  type HrFilingPackExportResult,
  type HrFilingPackGlRow,
  type HrFilingPackRegime,
  type HrFilingPackSummary,
  type LedgerReport,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { money, toMoney, type DecimalValue, type PayrollRegime } from '@ludy/l10n-vn';
import {
  buildD02Lt,
  buildQuarterly,
  quarterMonths,
  type DeclarationBreakdown,
  type DeclarationContractTerm,
  type DeclarationContractType,
  type DeclarationEmployer,
  type DeclarationLine,
  type DeclarationPerson,
} from './declarations.ts';
import { assertLegalEntityAllowed, legalEntityScopeSql } from './employees.ts';
import { resolveScopedEntity } from './executive-dashboard.ts';
import { buildFilingPackWorkbook } from './filing-pack-xlsx.ts';
import { isoDate as iso, monthEnd, previousMonth } from './payroll-dates.ts';

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const APPROVED_STATUSES = ['approved', 'paid', 'closed'] as const;
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' as const;

export function quarterOfMonth(month: string): string {
  const year = month.slice(0, 4);
  const m = Number(month.slice(5, 7));
  const q = Math.ceil(m / 3);
  return `${year}-Q${q}`;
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

function extractAdvanceDeduction(raw: unknown): DecimalValue {
  const obj = parseJsonObject(raw);
  const deductions = parseJsonObject(obj?.deductions);
  if (typeof deductions?.advance !== 'string') return money(0);
  try {
    return money(deductions.advance);
  } catch {
    return money(0);
  }
}

function accountMetaList(regime: HrFilingPackRegime): ReadonlyArray<{ code: string; label: string }> {
  return [
    { code: '334', label: 'Phải trả người lao động' },
    { code: '3383', label: 'Bảo hiểm xã hội (BHXH)' },
    { code: '3384', label: 'Bảo hiểm y tế (BHYT)' },
    {
      code: regime === 'tt99' ? '3386' : '3385',
      label: 'Bảo hiểm thất nghiệp (BHTN)',
    },
    { code: '3382', label: 'Kinh phí công đoàn (KPCĐ)' },
    { code: '3335', label: 'Thuế thu nhập cá nhân (TNCN)' },
    { code: '141', label: 'Tạm ứng (thu hồi qua lương)' },
  ];
}

function isCommandContext(ctx: QueryContext): ctx is CommandContext {
  return 'tryRun' in ctx && typeof (ctx as Partial<CommandContext>).tryRun === 'function';
}

async function resolveAccountingRegime(
  ctx: QueryContext,
  legalEntityId: string,
  month: string,
  monthLedger: LedgerReport | null,
): Promise<HrFilingPackRegime> {
  const date = monthEnd(month);
  if (isCommandContext(ctx) && ctx.installed('finance')) {
    try {
      const res = await ctx.tryRun<{ regime: PayrollRegime; chartVersion: string }>(
        'finance.payroll_posting.regime',
        { legalEntityId, date },
        {
          recover: (refusal) =>
            refusal.code === 'MODULE_OFF' ||
            refusal.code === 'NOT_FOUND' ||
            refusal.code === 'FINANCE_LEDGER_UNCONFIGURED',
        },
      );
      if (res.status === 'ok' && res.value.regime === 'tt99') {
        return 'tt99';
      }
      if (res.status === 'ok' && res.value.regime === 'tt133') {
        return 'tt133';
      }
    } catch (error) {
      if (!(error instanceof DomainError && error.code === 'COMMAND_NOT_FOUND')) {
        throw error;
      }
    }
  }

  if (ctx.installed('finance')) {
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
): Promise<{ report: LedgerReport | null; warning: string | null }> {
  if (!ctx.installed('finance')) {
    return { report: null, warning: 'Mô-đun Kế toán chưa được cài đặt; không thể đối chiếu Sổ cái.' };
  }
  try {
    const lookup = await ctx.query<LedgerReport>('finance.ledger.period', { period, legalEntityId });
    if (lookup.status === 'not_installed') {
      return { report: null, warning: 'Mô-đun Kế toán chưa được bật cho tổ chức; không thể đối chiếu Sổ cái.' };
    }
    return { report: lookup.value, warning: null };
  } catch (error) {
    if (error instanceof DomainError && (error.code === 'PERIOD_TOO_LARGE' || error.code === 'MODULE_OFF')) {
      return { report: null, warning: error.message };
    }
    throw error;
  }
}

interface ComputedFilingPackContext {
  summary: HrFilingPackSummary;
  employer: DeclarationEmployer;
  monthEmployeeIds: string[];
  d02Doc: ReturnType<typeof buildD02Lt>;
  kkDoc: ReturnType<typeof buildQuarterly>;
}

async function computeFilingPack(
  ctx: QueryContext,
  rawInput: HrFilingPackAsk,
  options: { requireApprovedMonth: boolean },
): Promise<ComputedFilingPackContext> {
  const { month, legalEntityId: requestedEntityId } = zHrFilingPackAsk.parse(rawInput);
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

  const quarter = quarterOfMonth(month);
  const qMonths = quarterMonths(quarter);
  const prevMonth = previousMonth(month);
  const monthsToLoad = [...new Set([...qMonths, prevMonth])];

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
  if (options.requireApprovedMonth && runsForMonth.length === 0) {
    throw new DomainError(
      'HR_FILING_PACK_NOT_APPROVED',
      409,
      `Chưa có bảng lương đã duyệt cho tháng ${month} nên chưa xuất được gói khai báo`,
    );
  }

  const monthOfRun = new Map(runs.map((r) => [r.id, r.month]));
  const approvedMonthsSet = new Set(runs.map((r) => r.month));
  const kkQuarterMonths = qMonths.filter((m) => approvedMonthsSet.has(m));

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
            'net',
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
  const d02Doc = buildD02Lt({
    month,
    employer,
    persons,
    lines: lines.filter((l) => l.month === month),
    previousLines: approvedMonthsSet.has(prevMonth)
      ? lines.filter((l) => l.month === prevMonth && l.kind === 'pay')
      : null,
    approvedMonths: d02ApprovedMonths,
  });

  const qMonthsSet = new Set(qMonths);
  const kkDoc = buildQuarterly({
    quarter,
    employer,
    persons,
    lines: lines.filter((l) => qMonthsSet.has(l.month)),
    approvedMonths: kkQuarterMonths,
  });

  // Query GL reports for month and quarter
  const [monthLedgerRes, quarterLedgerRes] = await Promise.all([
    queryLedgerSafely(ctx, month, entityRow.id),
    queryLedgerSafely(ctx, quarter, entityRow.id),
  ]);
  const regime = await resolveAccountingRegime(ctx, entityRow.id, month, monthLedgerRes.report);

  const expectedMap = new Map<string, DecimalValue>();
  const addExpected = (code: string, val: DecimalValue) => {
    expectedMap.set(code, (expectedMap.get(code) ?? money(0)).plus(val));
  };

  let monthPit = money(0);
  const monthEmployeeSet = new Set<string>();
  const unempAccount = regime === 'tt99' ? '3386' : '3385';

  for (const r of rawLines) {
    if (monthOfRun.get(r.run_id) !== month) continue;
    monthEmployeeSet.add(r.employee_id);
    const net = money(String(r.net ?? '0'));
    const unionFee = money(String(r.union_fee ?? '0'));
    const pit = money(String(r.pit ?? '0'));
    monthPit = monthPit.plus(pit);
    addExpected('334', net);
    addExpected('3382', unionFee);
    addExpected('3335', pit);
    addExpected('141', extractAdvanceDeduction(r.breakdown));

    for (const f of extractFundEntries(r.breakdown)) {
      const totalFund = money(f.employee).plus(money(f.employer));
      if (f.fund === 'retirement_death' || f.fund === 'sickness_maternity' || f.fund === 'work_accident') {
        addExpected('3383', totalFund);
      } else if (f.fund === 'health') {
        addExpected('3384', totalFund);
      } else if (f.fund === 'unemployment') {
        addExpected(unempAccount, totalFund);
      }
    }
  }

  let kkTaxable = money(0);
  let kkPit = money(0);
  for (const l of lines) {
    if (!qMonthsSet.has(l.month)) continue;
    kkTaxable = kkTaxable.plus(money(l.taxableIncome));
    kkPit = kkPit.plus(money(l.pit));
  }

  const monthTbByCode = new Map(
    (monthLedgerRes.report?.trialBalance.rows ?? []).map((row) => [row.accountCode, row]),
  );
  const quarterTbByCode = new Map(
    (quarterLedgerRes.report?.trialBalance.rows ?? []).map((row) => [row.accountCode, row]),
  );
  const glAvailable = monthLedgerRes.report !== null && quarterLedgerRes.report !== null;

  const glTieOut: HrFilingPackGlRow[] = accountMetaList(regime).map(({ code, label }) => {
    const exp = expectedMap.get(code) ?? money(0);
    const tb = monthTbByCode.get(code);
    const glCredit = tb ? money(tb.credit) : money(0);
    const glDebit = tb ? money(tb.debit) : money(0);
    const variance = exp.minus(glCredit);
    return {
      accountCode: code,
      accountLabel: label,
      expectedAccrued: toMoney(exp),
      glCredit: toMoney(glCredit),
      glDebit: toMoney(glDebit),
      variance: toMoney(variance),
      matched: glAvailable && variance.isZero(),
    };
  });

  const gl3335Credit = toMoney(money(monthTbByCode.get('3335')?.credit ?? 0));
  const glQuarter3335Credit = toMoney(money(quarterTbByCode.get('3335')?.credit ?? 0));
  const monthPitWithheldTotal = toMoney(monthPit);
  const kkTaxableTotal = toMoney(kkTaxable);
  const kkPitWithheldTotal = toMoney(kkPit);

  const glAllMatched = glAvailable && runsForMonth.length > 0 && glTieOut.every((r) => r.matched);
  const pitMatchesGl =
    glAvailable &&
    kkQuarterMonths.length > 0 &&
    money(kkPitWithheldTotal).equals(money(glQuarter3335Credit)) &&
    money(monthPitWithheldTotal).equals(money(gl3335Credit));

  const warnings: string[] = [];
  if (runsForMonth.length === 0) {
    warnings.push(`Chưa có bảng lương đã duyệt cho tháng ${month}.`);
  }
  if (monthLedgerRes.warning) warnings.push(monthLedgerRes.warning);
  if (quarterLedgerRes.warning && quarterLedgerRes.warning !== monthLedgerRes.warning) {
    warnings.push(quarterLedgerRes.warning);
  }
  if (glAvailable && runsForMonth.length > 0 && !glAllMatched) {
    warnings.push('Một số tài khoản lương trên Sổ cái chưa khớp với bảng lương đã duyệt.');
  }
  if (glAvailable && kkQuarterMonths.length > 0 && !pitMatchesGl) {
    warnings.push('Số thuế TNCN khấu trừ trên 05/KK-TNCN chưa khớp với phát sinh Có TK 3335 trên Sổ cái.');
  }

  const d02ChangeCount = runsForMonth.length === 0 ? 0 : (d02Doc.sheets[0]?.rows.length ?? 0);

  const summary: HrFilingPackSummary = {
    legalEntityId: entityRow.id,
    legalEntityName: entityRow.name,
    month,
    quarter,
    regime,
    runCount: runsForMonth.length,
    approvedMonth: runsForMonth.length > 0,
    d02EmployeeCount: monthEmployeeSet.size,
    d02ChangeCount,
    kkQuarterMonths,
    kkTaxableTotal,
    kkPitWithheldTotal,
    monthPitWithheldTotal,
    gl3335Credit,
    glQuarter3335Credit,
    glAvailable,
    pitMatchesGl,
    glAllMatched,
    glTieOut,
    ready: runsForMonth.length > 0,
    warnings,
  };

  return {
    summary,
    employer,
    monthEmployeeIds: [...monthEmployeeSet],
    d02Doc,
    kkDoc,
  };
}

const entityTargetOf = (input: { legalEntityId?: string | undefined }) =>
  input.legalEntityId ? { type: 'kernel.legal_entity', id: input.legalEntityId } : null;

export const filingPackSummaryQuery = defineQuery({
  name: 'hr.payroll.filing_pack.summary',
  input: zHrFilingPackAsk,
  access: MANAGERS,
  sensitive: true,
  target: entityTargetOf,
  auditDetail: () => ({ scope: 'hr.payroll_filing_pack' }),
  handler: async (ctx, input: HrFilingPackAsk): Promise<HrFilingPackSummary> => {
    const { summary } = await computeFilingPack(ctx, input, { requireApprovedMonth: false });
    return summary;
  },
});

export const filingPackExportCommand = defineCommand({
  name: 'hr.payroll.filing_pack.export',
  input: zHrFilingPackAsk,
  risk: 'R2',
  sideEffect: 'external',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: entityTargetOf,
  writes: [],
  handler: async (ctx, input: HrFilingPackAsk): Promise<HrFilingPackExportResult> => {
    const { summary, employer, monthEmployeeIds, d02Doc, kkDoc } = await computeFilingPack(ctx, input, {
      requireApprovedMonth: true,
    });
    const sealedNotice =
      'Gói khai báo 1-click giữ nguyên trạng thái niêm phong cho số CCCD, MST và số sổ BHXH; tải từng tờ khai riêng trên Bảng kê khai báo (kèm MFA) khi cần mở số định danh.';
    d02Doc.notes.push(sealedNotice);
    kkDoc.notes.push(sealedNotice);

    const bytes = await buildFilingPackWorkbook({
      summary,
      employer,
      d02Doc,
      kkDoc,
    });
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const d02Rows = d02Doc.sheets.reduce((n, s) => n + s.rows.length, 0);
    const kkRows = kkDoc.sheets.reduce((n, s) => n + s.rows.length, 0);
    const filename = `ludy-ho-so-khai-thang-${summary.month}.xlsx`;

    ctx.audit({
      month: summary.month,
      quarter: summary.quarter,
      legalEntityId: summary.legalEntityId,
      d02Rows,
      kkRows,
      employeeCount: monthEmployeeIds.length,
      sha256,
    });

    return {
      filename,
      mimeType: XLSX_MIME,
      sha256,
      xlsxBase64: Buffer.from(bytes).toString('base64'),
      month: summary.month,
      quarter: summary.quarter,
      d02Rows,
      kkRows,
    };
  },
});

export const hrFilingPackQueries = [filingPackSummaryQuery];
export const hrFilingPackCommands = [filingPackExportCommand];
