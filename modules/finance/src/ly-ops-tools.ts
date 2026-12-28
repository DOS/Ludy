// SPDX-License-Identifier: AGPL-3.0-only
// Tenant-scoped, read-only Ly Finance tool registry (Wave 67a, #7913).
// Exposes a closed catalog of 11 read-only Finance queries executed strictly through
// Runtime.query() as the caller's UserActor + orgId (never Runtime.execute(), zero write tools).
// Every tool output is bounded and passed through PiiShield before leaving this boundary.
import { sql } from 'kysely';
import { z } from 'zod';
import { createPiiShield, type PiiShield } from '@ludy/agent';
import {
  zBudgetRollupPeriod,
  zCloseMonth,
  zCostObjectCode,
  zCostObjectKind,
  zCostingProjectPnlPeriodKind,
  zExpenseVarianceMonth,
  zId,
  zLedgerPeriod,
  zLocalDate,
  zOverviewRange,
  zVatPeriod,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { DomainError, defineQuery, type QueryContext, type UserActor } from '@ludy/kernel-runtime';

export const LY_FINANCE_TOOL_NAMES = [
  'ly_finance_overview',
  'ly_receivables_aging',
  'ly_payables_open',
  'ly_cash_forecast',
  'ly_vat_position',
  'ly_month_close',
  'ly_expense_variance',
  'ly_budget_variance',
  'ly_project_pnl',
  'ly_unusual_entries',
  'ly_employee_advances',
] as const;

export type LyFinanceToolName = (typeof LY_FINANCE_TOOL_NAMES)[number];
export const zLyFinanceToolName = z.enum(LY_FINANCE_TOOL_NAMES);

export const LY_AGING_LIMIT_MAX = 25;
export const LY_CASH_FORECAST_ITEMS_MAX = 10;
export const LY_EXPENSE_VARIANCE_LIMIT_MAX = 8;
export const LY_BUDGET_VARIANCE_LIMIT_MAX = 10;
export const LY_PROJECT_PNL_LIMIT_MAX = 20;
export const LY_UNUSUAL_ENTRIES_LIMIT_MAX = 12;
export const LY_EMPLOYEE_ADVANCES_LIMIT_MAX = 25;

export const zLyFinanceOverviewInput = z.strictObject({
  range: zOverviewRange.default('last_30_days'),
  asOf: zLocalDate.optional(),
  legalEntityId: zId.optional(),
});

export const zLyReceivablesAgingInput = z.strictObject({
  asOf: zLocalDate.optional(),
  legalEntityId: zId.optional(),
  limit: z.number().int().min(1).max(LY_AGING_LIMIT_MAX).default(LY_AGING_LIMIT_MAX),
});

export const zLyPayablesOpenInput = z.strictObject({
  asOf: zLocalDate.optional(),
  legalEntityId: zId.optional(),
  limit: z.number().int().min(1).max(LY_AGING_LIMIT_MAX).default(LY_AGING_LIMIT_MAX),
});

export const zLyCashForecastInput = z.strictObject({
  asOf: zLocalDate.optional(),
  legalEntityId: zId.optional(),
  includeTaxEstimates: z.boolean().optional(),
});

export const zLyVatPositionInput = z.strictObject({
  period: zVatPeriod,
  legalEntityId: zId.optional(),
});

export const zLyMonthCloseInput = z.strictObject({
  month: zCloseMonth,
  legalEntityId: zId.optional(),
});

export const zLyExpenseVarianceInput = z.strictObject({
  month: zExpenseVarianceMonth,
  legalEntityId: zId.optional(),
  limit: z.number().int().min(1).max(LY_EXPENSE_VARIANCE_LIMIT_MAX).default(LY_EXPENSE_VARIANCE_LIMIT_MAX),
});

export const zLyBudgetVarianceInput = z.strictObject({
  period: zBudgetRollupPeriod,
  legalEntityId: zId.optional(),
  limit: z.number().int().min(1).max(LY_BUDGET_VARIANCE_LIMIT_MAX).default(LY_BUDGET_VARIANCE_LIMIT_MAX),
});

export const zLyProjectPnlInput = z.strictObject({
  periodKind: zCostingProjectPnlPeriodKind.optional(),
  period: zLedgerPeriod,
  legalEntityId: zId.optional(),
  kind: zCostObjectKind.optional(),
  code: zCostObjectCode.optional(),
  limit: z.number().int().min(1).max(LY_PROJECT_PNL_LIMIT_MAX).default(LY_PROJECT_PNL_LIMIT_MAX),
});

export const zLyUnusualEntriesInput = z.strictObject({
  month: zExpenseVarianceMonth,
  legalEntityId: zId.optional(),
  limit: z.number().int().min(1).max(LY_UNUSUAL_ENTRIES_LIMIT_MAX).default(LY_UNUSUAL_ENTRIES_LIMIT_MAX),
});

export const zLyEmployeeAdvancesInput = z.strictObject({
  legalEntityId: zId.optional(),
  limit: z.number().int().min(1).max(LY_EMPLOYEE_ADVANCES_LIMIT_MAX).default(LY_EMPLOYEE_ADVANCES_LIMIT_MAX),
});

export interface LyFinanceToolLabel {
  readonly vi: string;
  readonly en: string;
}

export interface LyFinanceToolDefinition<TInput extends z.ZodType = z.ZodType> {
  readonly name: LyFinanceToolName;
  readonly description: string;
  readonly queries: readonly string[];
  readonly traceLabel: LyFinanceToolLabel;
  readonly inputSchema: TInput;
}

export const LY_FINANCE_TOOLS: Readonly<Record<LyFinanceToolName, LyFinanceToolDefinition>> = Object.freeze({
  ly_finance_overview: Object.freeze({
    name: 'ly_finance_overview',
    description: 'Read period finance overview summary (cash, receivables, payables, profit, expense mix).',
    queries: ['finance.overview'],
    traceLabel: { vi: 'Đọc tổng quan tài chính', en: 'Read finance overview' },
    inputSchema: zLyFinanceOverviewInput,
  }),
  ly_receivables_aging: Object.freeze({
    name: 'ly_receivables_aging',
    description: 'Read 131 receivables aging buckets and overdue customer reminders (bounded to top 25).',
    queries: ['finance.aging', 'finance.payment_reminders.list'],
    traceLabel: { vi: 'Đọc công nợ 131', en: 'Read receivables (131)' },
    inputSchema: zLyReceivablesAgingInput,
  }),
  ly_payables_open: Object.freeze({
    name: 'ly_payables_open',
    description: 'Read 331 payables aging buckets and askable open supplier invoices (bounded to top 25).',
    queries: ['finance.aging', 'finance.supplier_payment.payable'],
    traceLabel: { vi: 'Đọc công nợ 331', en: 'Read payables (331)' },
    inputSchema: zLyPayablesOpenInput,
  }),
  ly_cash_forecast: Object.freeze({
    name: 'ly_cash_forecast',
    description: 'Read 30/60/90-day cash forecast checkpoints, low point, top 10 items, and tax markers.',
    queries: ['finance.cash_forecast'],
    traceLabel: { vi: 'Dự báo dòng tiền 30/60/90 ngày', en: '30/60/90-day cash forecast' },
    inputSchema: zLyCashForecastInput,
  }),
  ly_vat_position: Object.freeze({
    name: 'ly_vat_position',
    description: 'Read period VAT totals, indicators, flagged invoice counts, and ledger tie-out.',
    queries: ['finance.vat.period', 'finance.vat.ledger_tie'],
    traceLabel: { vi: 'Kiểm tra đối chiếu VAT', en: 'Check VAT reconciliation' },
    inputSchema: zLyVatPositionInput,
  }),
  ly_month_close: Object.freeze({
    name: 'ly_month_close',
    description: 'Read month-close checklist open counts and lock status for a YYYY-MM month.',
    queries: ['finance.month_close'],
    traceLabel: { vi: 'Kiểm tra khóa sổ tháng', en: 'Check month-close checklist' },
    inputSchema: zLyMonthCloseInput,
  }),
  ly_expense_variance: Object.freeze({
    name: 'ly_expense_variance',
    description: 'Read top flagged expense variance lines and decimal deltas for an ended YYYY-MM month.',
    queries: ['finance.expense_variance'],
    traceLabel: { vi: 'Kiểm tra biến động chi phí', en: 'Check expense variance' },
    inputSchema: zLyExpenseVarianceInput,
  }),
  ly_budget_variance: Object.freeze({
    name: 'ly_budget_variance',
    description: 'Read Monthly, Quarterly, or YTD Budget vs Actual summary (Revenue, COGS, OpEx, Operating profit before finance/other items & CIT) and deterministic alerts.',
    queries: ['finance.expense_budgets.rollup'],
    traceLabel: { vi: 'Kiểm tra chênh lệch ngân sách', en: 'Check budget variance' },
    inputSchema: zLyBudgetVarianceInput,
  }),
  ly_project_pnl: Object.freeze({
    name: 'ly_project_pnl',
    description: 'Read GL-reconciled Monthly, Quarterly, or YTD Project/Contract/Department P&L totals, target budget/gross-margin alerts, and tie-out status (bounded to top 20).',
    queries: ['finance.costing.project_pnl'],
    traceLabel: { vi: 'Đọc lãi/lỗ dự án & hợp đồng', en: 'Read project & contract P&L' },
    inputSchema: zLyProjectPnlInput,
  }),
  ly_unusual_entries: Object.freeze({
    name: 'ly_unusual_entries',
    description: 'Read unreviewed unusual posted journal entries for an ended YYYY-MM month.',
    queries: ['finance.unusual_entries.list'],
    traceLabel: { vi: 'Rà soát bút toán bất thường', en: 'Review unusual entries' },
    inputSchema: zLyUnusualEntriesInput,
  }),
  ly_employee_advances: Object.freeze({
    name: 'ly_employee_advances',
    description: 'Read PII-safe open and overdue employee advances (TK 141 / 1130) and flagged pending expense claims.',
    queries: ['finance.advance_request.list', 'finance.expense_claim.list'],
    traceLabel: { vi: 'Đọc tạm ứng 141 & quyết toán', en: 'Read advances (141) & claims' },
    inputSchema: zLyEmployeeAdvancesInput,
  }),
});

/** Minimal read-only runner interface matching Runtime.query() without exposing Runtime.execute(). */
export interface LyFinanceQueryRunner {
  query<O = unknown>(name: string, rawInput: unknown, options: { actor: UserActor; orgId: string }): Promise<O>;
}

export interface LyFinanceToolActorContext {
  readonly actor: UserActor;
  readonly orgId: string;
  readonly legalEntityId?: string | undefined;
  readonly currency?: string | undefined;
  readonly shield?: PiiShield | undefined;
  readonly step?: number | undefined;
}

export type LyFinanceToolTraceStatus = 'done' | 'denied' | 'truncated' | 'error';

export interface LyFinanceToolTraceChip {
  readonly tool: LyFinanceToolName;
  readonly label: LyFinanceToolLabel;
  readonly status: LyFinanceToolTraceStatus;
  readonly periodLabel?: string | undefined;
  readonly rowCount: number;
  readonly durationMs: number;
  readonly step?: number | undefined;
}

export interface LyFinanceToolExecutionResult {
  readonly traceChip: LyFinanceToolTraceChip;
  readonly maskedPayload: unknown;
  readonly rawFactsCount: number;
}

export function isLyFinanceToolName(value: string): value is LyFinanceToolName {
  return Object.hasOwn(LY_FINANCE_TOOLS, value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function isForbiddenError(err: unknown): err is DomainError {
  return err instanceof DomainError && err.status === 403;
}

function optionalField<K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> {
  return value === undefined ? {} : ({ [key]: value } as Partial<Record<K, V>>);
}

function normalizeToolCurrency(currency: string | undefined): string {
  const trimmed = currency?.trim().toUpperCase();
  return trimmed && /^[A-Z]{3}$/.test(trimmed) ? trimmed : 'VND';
}

interface RawToolOutput {
  readonly payload: unknown;
  readonly rawFactsCount: number;
  readonly truncated: boolean;
  readonly periodLabel?: string | undefined;
}

async function runOverview(
  runner: LyFinanceQueryRunner,
  input: z.infer<typeof zLyFinanceOverviewInput>,
  opts: { actor: UserActor; orgId: string },
  defaultEntityId: string | undefined,
): Promise<RawToolOutput> {
  const legalEntityId = input.legalEntityId ?? defaultEntityId;
  const result = await runner.query<unknown>(
    'finance.overview',
    {
      range: input.range,
      ...optionalField('asOf', input.asOf),
      ...optionalField('legalEntityId', legalEntityId),
    },
    opts,
  );
  const rec = asRecord(result);
  const monthsCount = asArray(rec['months']).length;
  const expensesCount = asArray(rec['expenses']).length;
  const rawFactsCount = Math.max(1, monthsCount + expensesCount);
  return { payload: result, rawFactsCount, truncated: false, periodLabel: input.range };
}

async function runReceivablesAging(
  runner: LyFinanceQueryRunner,
  input: z.infer<typeof zLyReceivablesAgingInput>,
  opts: { actor: UserActor; orgId: string },
  defaultEntityId: string | undefined,
): Promise<RawToolOutput> {
  const legalEntityId = input.legalEntityId ?? defaultEntityId;
  const [agingRaw, remindersRaw] = await Promise.all([
    runner.query<unknown>(
      'finance.aging',
      {
        side: 'receivable',
        ...optionalField('asOf', input.asOf),
        ...optionalField('legalEntityId', legalEntityId),
      },
      opts,
    ),
    runner.query<unknown>('finance.payment_reminders.list', { ...optionalField('legalEntityId', legalEntityId) }, opts),
  ]);

  const aging = asRecord(agingRaw);
  const overdue = asRecord(aging['overdue']);
  const allParties = asArray(overdue['parties']);
  const slicedParties = allParties.slice(0, input.limit);

  const reminders = asRecord(remindersRaw);
  const allCustomers = asArray(reminders['customers']);
  const slicedCustomers = allCustomers.slice(0, input.limit);
  const allPaused = asArray(reminders['paused']);
  const slicedPaused = allPaused.slice(0, input.limit);

  const truncated =
    aging['truncated'] === true ||
    reminders['more'] === true ||
    allParties.length > input.limit ||
    allCustomers.length > input.limit;

  const payload = {
    ...aging,
    overdue: {
      ...overdue,
      parties: slicedParties,
    },
    reminders: {
      currency: reminders['currency'] ?? null,
      termsDays: reminders['termsDays'] ?? null,
      customers: slicedCustomers,
      paused: slicedPaused,
      more: reminders['more'] === true || allCustomers.length > input.limit,
    },
  };

  return {
    payload,
    rawFactsCount: Math.max(slicedParties.length, slicedCustomers.length),
    truncated,
    periodLabel: input.asOf ?? (typeof aging['asOf'] === 'string' ? aging['asOf'] : 'today'),
  };
}

async function runPayablesOpen(
  runner: LyFinanceQueryRunner,
  input: z.infer<typeof zLyPayablesOpenInput>,
  opts: { actor: UserActor; orgId: string },
  defaultEntityId: string | undefined,
): Promise<RawToolOutput> {
  const legalEntityId = input.legalEntityId ?? defaultEntityId;
  const agingRaw = await runner.query<unknown>(
    'finance.aging',
    {
      side: 'payable',
      ...optionalField('asOf', input.asOf),
      ...optionalField('legalEntityId', legalEntityId),
    },
    opts,
  );

  // Note: finance.supplier_payment.payable (`openInvoices`) is org-wide (no legalEntityId filter).
  let askableItems: unknown[] = [];
  let askableMore = false;
  let askableRestricted = false;
  try {
    const payableRaw = await runner.query<unknown>('finance.supplier_payment.payable', {}, opts);
    const payable = asRecord(payableRaw);
    const allItems = asArray(payable['items']);
    askableItems = allItems.slice(0, input.limit);
    askableMore = payable['more'] === true || allItems.length > input.limit;
  } catch (err: unknown) {
    if (isForbiddenError(err)) {
      askableRestricted = true;
    } else {
      throw err;
    }
  }

  const aging = asRecord(agingRaw);
  const overdue = asRecord(aging['overdue']);
  const allParties = asArray(overdue['parties']);
  const slicedParties = allParties.slice(0, input.limit);

  const truncated = aging['truncated'] === true || askableMore || allParties.length > input.limit;

  const payload = {
    ...aging,
    overdue: {
      ...overdue,
      parties: slicedParties,
    },
    openInvoices: askableItems,
    openInvoicesMore: askableMore,
    openInvoicesRestricted: askableRestricted,
  };

  return {
    payload,
    rawFactsCount: slicedParties.length + askableItems.length,
    truncated,
    periodLabel: input.asOf ?? (typeof aging['asOf'] === 'string' ? aging['asOf'] : 'today'),
  };
}

async function runCashForecast(
  runner: LyFinanceQueryRunner,
  input: z.infer<typeof zLyCashForecastInput>,
  opts: { actor: UserActor; orgId: string },
  defaultEntityId: string | undefined,
): Promise<RawToolOutput> {
  const legalEntityId = input.legalEntityId ?? defaultEntityId;
  const raw = await runner.query<unknown>(
    'finance.cash_forecast',
    {
      ...optionalField('asOf', input.asOf),
      ...optionalField('legalEntityId', legalEntityId),
      ...optionalField('includeTaxEstimates', input.includeTaxEstimates),
    },
    opts,
  );

  const rec = asRecord(raw);
  const allTopItems = asArray(rec['topItems']);
  // Strip any free-text owner label from forecast items before reaching the shield/LLM.
  const projectedTopItems = allTopItems.slice(0, LY_CASH_FORECAST_ITEMS_MAX).map((item) => {
    const itemRec = asRecord(item);
    const rest: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(itemRec)) {
      if (k !== 'label' && k !== 'memo' && k !== 'note') {
        rest[k] = v;
      }
    }
    return rest;
  });

  const checkpoints = asArray(rec['checkpoints']);
  const truncated = rec['truncated'] === true || allTopItems.length > LY_CASH_FORECAST_ITEMS_MAX;

  return {
    payload: {
      ...rec,
      topItems: projectedTopItems,
    },
    rawFactsCount: projectedTopItems.length + checkpoints.length,
    truncated,
    periodLabel: '30/60/90d',
  };
}

async function runVatPosition(
  runner: LyFinanceQueryRunner,
  input: z.infer<typeof zLyVatPositionInput>,
  opts: { actor: UserActor; orgId: string },
  defaultEntityId: string | undefined,
): Promise<RawToolOutput> {
  const legalEntityId = input.legalEntityId ?? defaultEntityId;
  const queryInput = {
    period: input.period,
    ...optionalField('legalEntityId', legalEntityId),
  };
  const [periodRaw, tieRaw] = await Promise.all([
    runner.query<unknown>('finance.vat.period', queryInput, opts),
    runner.query<unknown>('finance.vat.ledger_tie', queryInput, opts),
  ]);

  const periodRec = asRecord(periodRaw);
  const inputSide = asRecord(periodRec['input']);
  const outputSide = asRecord(periodRec['output']);
  const inputDocs = asArray(inputSide['documents']);
  const outputDocs = asArray(outputSide['documents']);
  const lateSales = asArray(periodRec['lateSales']);

  const countFlagged = (docs: unknown[]): number =>
    docs.filter((doc) => asArray(asRecord(doc)['warnings']).length > 0).length;

  const payload = {
    period: periodRec['period'] ?? input.period,
    legalEntityId: periodRec['legalEntityId'] ?? legalEntityId ?? null,
    inputTotals: inputSide['totals'] ?? null,
    outputTotals: outputSide['totals'] ?? null,
    inputInvoiceCount: inputDocs.length,
    outputInvoiceCount: outputDocs.length,
    inputFlaggedCount: countFlagged(inputDocs),
    outputFlaggedCount: countFlagged(outputDocs),
    lateSalesCount: lateSales.length,
    indicators: periodRec['indicators'] ?? null,
    carryForward: periodRec['carryForward'] ?? null,
    filed: periodRec['filed'] ?? null,
    filable: periodRec['filable'] ?? null,
    ledgerTie: tieRaw,
  };

  return {
    payload,
    rawFactsCount: Math.max(1, inputDocs.length + outputDocs.length),
    truncated: false,
    periodLabel: input.period,
  };
}

async function runMonthClose(
  runner: LyFinanceQueryRunner,
  input: z.infer<typeof zLyMonthCloseInput>,
  opts: { actor: UserActor; orgId: string },
  defaultEntityId: string | undefined,
): Promise<RawToolOutput> {
  const legalEntityId = input.legalEntityId ?? defaultEntityId;
  const raw = await runner.query<unknown>(
    'finance.month_close',
    {
      month: input.month,
      ...optionalField('legalEntityId', legalEntityId),
    },
    opts,
  );
  const rec = asRecord(raw);
  const items = asArray(rec['items']);
  return {
    payload: raw,
    rawFactsCount: items.length,
    truncated: false,
    periodLabel: input.month,
  };
}

async function runExpenseVariance(
  runner: LyFinanceQueryRunner,
  input: z.infer<typeof zLyExpenseVarianceInput>,
  opts: { actor: UserActor; orgId: string },
  defaultEntityId: string | undefined,
): Promise<RawToolOutput> {
  const legalEntityId = input.legalEntityId ?? defaultEntityId;
  const raw = await runner.query<unknown>(
    'finance.expense_variance',
    {
      month: input.month,
      ...optionalField('legalEntityId', legalEntityId),
    },
    opts,
  );
  const rec = asRecord(raw);
  const allLines = asArray(rec['lines']);
  const slicedLines = allLines.slice(0, input.limit).map((line) => {
    const lineRec = asRecord(line);
    if (!Array.isArray(lineRec['contributors'])) return lineRec;
    // Strip raw ledger description from contributors before reaching the shield/LLM.
    const contributors = lineRec['contributors'].map((c) => {
      const cRec = asRecord(c);
      const rest: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(cRec)) {
        if (k !== 'description') rest[k] = v;
      }
      return rest;
    });
    return { ...lineRec, contributors };
  });
  const moreFlagged = typeof rec['moreFlagged'] === 'number' ? rec['moreFlagged'] : 0;
  const truncated = moreFlagged > 0 || allLines.length > input.limit;

  return {
    payload: {
      ...rec,
      lines: slicedLines,
    },
    rawFactsCount: slicedLines.length,
    truncated,
    periodLabel: input.month,
  };
}

async function runBudgetVariance(
  runner: LyFinanceQueryRunner,
  input: z.infer<typeof zLyBudgetVarianceInput>,
  opts: { actor: UserActor; orgId: string },
  defaultEntityId: string | undefined,
): Promise<RawToolOutput> {
  const legalEntityId = input.legalEntityId ?? defaultEntityId;
  const raw = await runner.query<unknown>(
    'finance.expense_budgets.rollup',
    {
      period: input.period,
      ...optionalField('legalEntityId', legalEntityId),
    },
    opts,
  );
  const rec = asRecord(raw);
  const allAlerts = asArray(rec['alerts']);
  const slicedAlerts = allAlerts.slice(0, input.limit);
  const opexRows = asArray(rec['opexCategories']);
  const opexCoverageComplete =
    opexRows.length === 0
      ? true
      : opexRows.every((row) => {
          const r = asRecord(row);
          const inPeriod = typeof r['monthsInPeriod'] === 'number' ? r['monthsInPeriod'] : 1;
          const covered = typeof r['coveredMonths'] === 'number' ? r['coveredMonths'] : inPeriod;
          return covered >= inPeriod;
        });

  const isTargetIncomplete = (line: Record<string, unknown>): boolean => {
    if (Object.keys(line).length === 0) return false;
    const inPeriod = typeof line['monthsInPeriod'] === 'number' ? line['monthsInPeriod'] : 1;
    const withManual = typeof line['monthsWithManual'] === 'number' ? line['monthsWithManual'] : inPeriod;
    return withManual < inPeriod;
  };

  const rawSummary = asRecord(rec['summary']);
  const rawRevenue = asRecord(rawSummary['revenue']);
  const rawCogs = asRecord(rawSummary['cogs']);
  const rawOpexTotal = asRecord(rawSummary['opexTotal']);
  const revenueIncomplete = isTargetIncomplete(rawRevenue);
  const cogsIncomplete = isTargetIncomplete(rawCogs);
  const opexTotalIncomplete = !opexCoverageComplete && Object.keys(rawOpexTotal).length > 0;
  const summary =
    Object.keys(rawSummary).length > 0 && (revenueIncomplete || cogsIncomplete || opexTotalIncomplete)
      ? {
          ...rawSummary,
          ...(revenueIncomplete ? { revenue: { ...rawRevenue, status: null } } : {}),
          ...(cogsIncomplete ? { cogs: { ...rawCogs, status: null } } : {}),
          ...(opexTotalIncomplete ? { opexTotal: { ...rawOpexTotal, status: null } } : {}),
        }
      : (rec['summary'] ?? null);

  const payload = {
    legalEntityId: rec['legalEntityId'] ?? legalEntityId ?? null,
    period: rec['period'] ?? input.period,
    granularity: rec['granularity'] ?? null,
    periodState: rec['periodState'] ?? null,
    fromDate: rec['fromDate'] ?? null,
    toDate: rec['toDate'] ?? null,
    regime: rec['regime'] ?? null,
    currency: rec['currency'] ?? null,
    opexCoverageComplete,
    summary,
    alerts: slicedAlerts,
    totalAlerts: allAlerts.length,
  };

  return {
    payload,
    rawFactsCount: slicedAlerts.length,
    truncated: allAlerts.length > input.limit,
    periodLabel: input.period,
  };
}

const PROJECT_PNL_SENTINEL_CODES = new Set(['UNASSIGNED', 'OTHER_ASSIGNED']);

function projectPnlBucketSafe(raw: unknown, codeAliases: Map<string, string>): Record<string, unknown> {
  const b = asRecord(raw);
  const rawCode = typeof b['costObjectCode'] === 'string' ? b['costObjectCode'] : null;
  let safeCode: string | null = null;
  if (rawCode !== null) {
    if (PROJECT_PNL_SENTINEL_CODES.has(rawCode)) {
      safeCode = rawCode;
    } else {
      // User-entered costObjectCode may contain PII (e.g. customer name or HD-0901234567);
      // replace with a deterministic per-call placeholder before leaving the boundary.
      const existing = codeAliases.get(rawCode);
      if (existing !== undefined) {
        safeCode = existing;
      } else {
        safeCode = `[COST_OBJECT_${codeAliases.size + 1}]`;
        codeAliases.set(rawCode, safeCode);
      }
    }
  }
  // Strictly PII-safe projection: omit free-text label (which may come from project names) and internal costObjectId.
  return {
    costObjectKind: b['costObjectKind'] ?? null,
    costObjectCode: safeCode,
    revenue: b['revenue'] ?? '0',
    directCost: b['directCost'] ?? '0',
    grossProfit: b['grossProfit'] ?? '0',
    grossMarginPct: b['grossMarginPct'] ?? null,
    opex: b['opex'] ?? '0',
    netProfit: b['netProfit'] ?? '0',
    netMarginPct: b['netMarginPct'] ?? null,
    status: b['status'] ?? 'no_revenue',
    entryCount: typeof b['entryCount'] === 'number' ? b['entryCount'] : 0,
    targetBudget: b['targetBudget'] ?? null,
    minGrossMarginPct: b['minGrossMarginPct'] ?? null,
    budgetVariance: b['budgetVariance'] ?? null,
    budgetUsedPct: b['budgetUsedPct'] ?? null,
    marginVariancePct: b['marginVariancePct'] ?? null,
    overBudget: b['overBudget'] === true,
    lowMargin: b['lowMargin'] === true,
    targetFlags: asArray(b['targetFlags']).filter((f) => typeof f === 'string'),
    targetStatus: b['targetStatus'] ?? 'unconfigured',
  };
}

async function runProjectPnl(
  runner: LyFinanceQueryRunner,
  input: z.infer<typeof zLyProjectPnlInput>,
  opts: { actor: UserActor; orgId: string },
  defaultEntityId: string | undefined,
): Promise<RawToolOutput> {
  const legalEntityId = input.legalEntityId ?? defaultEntityId;
  const raw = await runner.query<unknown>(
    'finance.costing.project_pnl',
    {
      period: input.period,
      ...optionalField('periodKind', input.periodKind),
      ...optionalField('legalEntityId', legalEntityId),
      ...optionalField('kind', input.kind),
      ...optionalField('code', input.code),
      limit: input.limit,
    },
    opts,
  );
  const rec = asRecord(raw);
  const codeAliases = new Map<string, string>();
  const allProjects = asArray(rec['projects']);
  const slicedProjects = allProjects.slice(0, input.limit).map((row) => projectPnlBucketSafe(row, codeAliases));
  const otherAssignedRaw = rec['otherAssigned'];
  const otherAssigned =
    otherAssignedRaw !== null && otherAssignedRaw !== undefined ? projectPnlBucketSafe(otherAssignedRaw, codeAliases) : null;
  const unassignedRaw = rec['unassigned'];
  const unassigned =
    unassignedRaw !== null && unassignedRaw !== undefined ? projectPnlBucketSafe(unassignedRaw, codeAliases) : null;
  const totalAssignedCount =
    typeof rec['totalAssignedCount'] === 'number' ? rec['totalAssignedCount'] : slicedProjects.length;
  const truncated = rec['truncated'] === true || allProjects.length > input.limit;

  const payload = {
    legalEntityId: rec['legalEntityId'] ?? legalEntityId ?? null,
    periodKind: rec['periodKind'] ?? input.periodKind ?? null,
    period: rec['period'] ?? input.period,
    from: rec['from'] ?? null,
    to: rec['to'] ?? null,
    regime: rec['regime'] ?? null,
    ...(typeof rec['currency'] === 'string' ? { currency: normalizeToolCurrency(rec['currency']) } : {}),
    projects: slicedProjects,
    otherAssigned,
    unassigned,
    totals: rec['totals'] ?? null,
    tieOut: rec['tieOut'] ?? null,
    targetAlertCounts: rec['targetAlertCounts'] ?? null,
    totalAssignedCount,
    truncated,
  };

  return {
    payload,
    rawFactsCount: slicedProjects.length,
    truncated,
    periodLabel: input.period,
  };
}

async function runUnusualEntries(
  runner: LyFinanceQueryRunner,
  input: z.infer<typeof zLyUnusualEntriesInput>,
  opts: { actor: UserActor; orgId: string },
  defaultEntityId: string | undefined,
): Promise<RawToolOutput> {
  const legalEntityId = input.legalEntityId ?? defaultEntityId;
  const raw = await runner.query<unknown>(
    'finance.unusual_entries.list',
    {
      month: input.month,
      ...optionalField('legalEntityId', legalEntityId),
    },
    opts,
  );
  const rec = asRecord(raw);
  const allHits = asArray(rec['hits']);
  // Strip raw ledger description from hits and omit reviewedHits (which hold reviewedByName and hit descriptions).
  const slicedHits = allHits.slice(0, input.limit).map((hit) => {
    const hitRec = asRecord(hit);
    const rest: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(hitRec)) {
      if (k !== 'description') rest[k] = v;
    }
    return rest;
  });
  const moreHits = typeof rec['moreHits'] === 'number' ? rec['moreHits'] : 0;
  const truncated = moreHits > 0 || allHits.length > input.limit;

  const restPayload: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (k !== 'reviewedHits') restPayload[k] = v;
  }

  return {
    payload: {
      ...restPayload,
      hits: slicedHits,
    },
    rawFactsCount: slicedHits.length,
    truncated,
    periodLabel: input.month,
  };
}

function canonicalDecimal(value: InstanceType<typeof Decimal>): string {
  if (value.isZero()) return '0';
  const fixed = value.toFixed();
  return fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
}

function safeMoney(raw: unknown): InstanceType<typeof Decimal> {
  if (typeof raw !== 'string') return new Decimal(0);
  try {
    return money(raw);
  } catch {
    return new Decimal(0);
  }
}

async function runEmployeeAdvances(
  runner: LyFinanceQueryRunner,
  input: z.infer<typeof zLyEmployeeAdvancesInput>,
  opts: { actor: UserActor; orgId: string },
  defaultEntityId: string | undefined,
): Promise<RawToolOutput> {
  const legalEntityId = input.legalEntityId ?? defaultEntityId;
  const listInput = {
    ...optionalField('legalEntityId', legalEntityId),
    limit: 200,
  };
  const [advancesRaw, claimsRaw] = await Promise.all([
    runner.query<unknown>('finance.advance_request.list', listInput, opts),
    runner.query<unknown>('finance.expense_claim.list', { ...listInput, status: 'pending_approval' }, opts),
  ]);

  const advancesRec = asRecord(advancesRaw);
  const claimsRec = asRecord(claimsRaw);
  const primaryAdvances = asArray(advancesRec['items']).map(asRecord);
  const allClaims = asArray(claimsRec['items']).map(asRecord);

  let allAdvances = primaryAdvances;
  let openSupplementTruncated = false;
  if (primaryAdvances.length >= 200) {
    const [disbursedRaw, partialRaw] = await Promise.all([
      runner.query<unknown>('finance.advance_request.list', { ...listInput, status: 'disbursed' }, opts),
      runner.query<unknown>('finance.advance_request.list', { ...listInput, status: 'partially_settled' }, opts),
    ]);
    const disbursedItems = asArray(asRecord(disbursedRaw)['items']).map(asRecord);
    const partialItems = asArray(asRecord(partialRaw)['items']).map(asRecord);
    openSupplementTruncated = disbursedItems.length >= 200 || partialItems.length >= 200;
    const byId = new Map<string, Record<string, unknown>>();
    for (const row of [...primaryAdvances, ...disbursedItems, ...partialItems]) {
      const id = typeof row['id'] === 'string' ? row['id'] : '';
      if (id) byId.set(id, row);
    }
    allAdvances = [...byId.values()];
  }

  // Strictly PII-safe projection: omits bank/payout accounts, raw free-text purpose/title, createdBy, and raw voucher/proposal links.
  const openTotalByCurrency = new Map<string, InstanceType<typeof Decimal>>();
  const openAdvancesProjected: Array<Record<string, unknown>> = [];
  let overdueAdvanceCount = 0;
  let maxDaysOverdue = 0;

  for (const adv of allAdvances) {
    const status = typeof adv['status'] === 'string' ? adv['status'] : '';
    if (status !== 'disbursed' && status !== 'partially_settled') continue;
    const currency = normalizeToolCurrency(typeof adv['currency'] === 'string' ? adv['currency'] : undefined);
    const remaining = safeMoney(adv['remainingAmount']);
    const prevTotal = openTotalByCurrency.get(currency) ?? new Decimal(0);
    openTotalByCurrency.set(currency, prevTotal.plus(remaining));

    const flags = asArray(adv['lyFlags']).map(asRecord);
    const overdueFlag = flags.find((f) => f['code'] === 'overdue_advance_141');
    const isOverdue = adv['isOverdue'] === true || overdueFlag !== undefined;
    const rawDaysOverdue = overdueFlag && typeof overdueFlag['daysOverdue'] === 'number' ? overdueFlag['daysOverdue'] : 0;
    const daysOverdue = Number.isFinite(rawDaysOverdue) && rawDaysOverdue > 0 ? Math.floor(rawDaysOverdue) : 0;
    if (isOverdue) {
      overdueAdvanceCount += 1;
      if (daysOverdue > maxDaysOverdue) maxDaysOverdue = daysOverdue;
    }

    openAdvancesProjected.push({
      id: adv['id'] ?? null,
      partyId: adv['partyId'] ?? null,
      partyName: typeof adv['partyName'] === 'string' ? adv['partyName'] : '',
      advanceDate: adv['advanceDate'] ?? null,
      dueDate: adv['dueDate'] ?? null,
      amount: canonicalDecimal(safeMoney(adv['amount'])),
      settledAmount: canonicalDecimal(safeMoney(adv['settledAmount'])),
      remainingAmount: canonicalDecimal(remaining),
      currency,
      status,
      isOverdue,
      daysOverdue,
    });
  }

  // Sort overdue advances first, then oldest advanceDate first so bounded slices surface urgent items first.
  openAdvancesProjected.sort((a, b) => {
    const aOver = a['isOverdue'] === true ? 1 : 0;
    const bOver = b['isOverdue'] === true ? 1 : 0;
    if (aOver !== bOver) return bOver - aOver;
    const aDays = typeof a['daysOverdue'] === 'number' ? a['daysOverdue'] : 0;
    const bDays = typeof b['daysOverdue'] === 'number' ? b['daysOverdue'] : 0;
    if (aDays !== bDays) return bDays - aDays;
    return String(a['advanceDate'] ?? '').localeCompare(String(b['advanceDate'] ?? ''));
  });

  const flaggedPendingClaimsProjected: Array<Record<string, unknown>> = [];
  let pendingClaimCount = 0;
  let nonCashVatRiskCount = 0;
  let missingInvoiceCount = 0;

  for (const claim of allClaims) {
    const status = typeof claim['status'] === 'string' ? claim['status'] : '';
    if (status !== 'pending_approval') continue;
    pendingClaimCount += 1;
    const hasVatNonCashRisk = claim['hasVatNonCashRisk'] === true;
    const hasMissingInvoice = claim['hasMissingInvoice'] === true;
    const flagCodes = asArray(claim['lyFlags'])
      .map((f) => asRecord(f)['code'])
      .filter((code): code is string => typeof code === 'string');
    if (hasVatNonCashRisk) nonCashVatRiskCount += 1;
    if (hasMissingInvoice) missingInvoiceCount += 1;
    if (!hasVatNonCashRisk && !hasMissingInvoice && flagCodes.length === 0) continue;

    flaggedPendingClaimsProjected.push({
      id: claim['id'] ?? null,
      partyId: claim['partyId'] ?? null,
      partyName: typeof claim['partyName'] === 'string' ? claim['partyName'] : '',
      kind: claim['kind'] ?? null,
      claimDate: claim['claimDate'] ?? null,
      totalNet: canonicalDecimal(safeMoney(claim['totalNet'])),
      totalVat: canonicalDecimal(safeMoney(claim['totalVat'])),
      totalAmount: canonicalDecimal(safeMoney(claim['totalAmount'])),
      deltaAmount: canonicalDecimal(safeMoney(claim['deltaAmount'])),
      deltaMode: claim['deltaMode'] ?? null,
      status,
      hasVatNonCashRisk,
      hasMissingInvoice,
      flagCodes: [...new Set(flagCodes)],
    });
  }

  const slicedAdvances = openAdvancesProjected.slice(0, input.limit);
  const slicedFlaggedClaims = flaggedPendingClaimsProjected.slice(0, input.limit);
  const truncated =
    openSupplementTruncated ||
    allClaims.length >= 200 ||
    openAdvancesProjected.length > input.limit ||
    flaggedPendingClaimsProjected.length > input.limit;

  const totalsRecord: Record<string, string> = {};
  for (const [currency, total] of openTotalByCurrency.entries()) {
    totalsRecord[currency] = canonicalDecimal(total);
  }

  return {
    payload: {
      legalEntityId: advancesRec['legalEntityId'] ?? claimsRec['legalEntityId'] ?? legalEntityId ?? null,
      openAdvanceCount: openAdvancesProjected.length,
      overdueAdvanceCount,
      maxDaysOverdue,
      openTotalByCurrency: totalsRecord,
      openAdvances: slicedAdvances,
      pendingClaimCount,
      flaggedPendingClaimCount: flaggedPendingClaimsProjected.length,
      nonCashVatRiskCount,
      missingInvoiceCount,
      flaggedPendingClaims: slicedFlaggedClaims,
      truncated,
    },
    rawFactsCount: slicedAdvances.length + slicedFlaggedClaims.length,
    truncated,
    periodLabel: 'open',
  };
}

/**
 * Pure dispatcher for the closed read-only Ly Finance tool catalog.
 * Validates tool name and Zod inputs, enforces a tenant-scoped UserActor,
 * dispatches only read-only Runtime.query() calls, and masks all PII via PiiShield.
 */
export async function executeLyFinanceTool(
  runner: LyFinanceQueryRunner,
  toolName: string,
  rawInput: unknown,
  actorCtx: LyFinanceToolActorContext,
): Promise<LyFinanceToolExecutionResult> {
  if (!isLyFinanceToolName(toolName)) {
    throw new DomainError('LY_TOOL_NOT_ALLOWED', 400, `Tool "${toolName}" is not in the read-only Ly Finance catalog`);
  }
  if (actorCtx.actor.type !== 'user' || actorCtx.orgId.trim() === '') {
    throw new DomainError('FORBIDDEN', 403, 'Ly Finance tools require a tenant-scoped user actor');
  }

  const def = LY_FINANCE_TOOLS[toolName];
  const parsed = def.inputSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ');
    throw new DomainError('LY_TOOL_INVALID_INPUT', 400, `Invalid input for ${toolName}: ${details}`);
  }

  const shield = actorCtx.shield ?? createPiiShield();
  const bookCurrency = normalizeToolCurrency(actorCtx.currency);
  const queryOpts = { actor: actorCtx.actor, orgId: actorCtx.orgId };
  const startedAt = Date.now();

  try {
    let rawOutput: RawToolOutput;
    switch (toolName) {
      case 'ly_finance_overview':
        rawOutput = await runOverview(runner, parsed.data as z.infer<typeof zLyFinanceOverviewInput>, queryOpts, actorCtx.legalEntityId);
        break;
      case 'ly_receivables_aging':
        rawOutput = await runReceivablesAging(runner, parsed.data as z.infer<typeof zLyReceivablesAgingInput>, queryOpts, actorCtx.legalEntityId);
        break;
      case 'ly_payables_open':
        rawOutput = await runPayablesOpen(runner, parsed.data as z.infer<typeof zLyPayablesOpenInput>, queryOpts, actorCtx.legalEntityId);
        break;
      case 'ly_cash_forecast':
        rawOutput = await runCashForecast(runner, parsed.data as z.infer<typeof zLyCashForecastInput>, queryOpts, actorCtx.legalEntityId);
        break;
      case 'ly_vat_position':
        rawOutput = await runVatPosition(runner, parsed.data as z.infer<typeof zLyVatPositionInput>, queryOpts, actorCtx.legalEntityId);
        break;
      case 'ly_month_close':
        rawOutput = await runMonthClose(runner, parsed.data as z.infer<typeof zLyMonthCloseInput>, queryOpts, actorCtx.legalEntityId);
        break;
      case 'ly_expense_variance':
        rawOutput = await runExpenseVariance(runner, parsed.data as z.infer<typeof zLyExpenseVarianceInput>, queryOpts, actorCtx.legalEntityId);
        break;
      case 'ly_budget_variance':
        rawOutput = await runBudgetVariance(runner, parsed.data as z.infer<typeof zLyBudgetVarianceInput>, queryOpts, actorCtx.legalEntityId);
        break;
      case 'ly_project_pnl':
        rawOutput = await runProjectPnl(runner, parsed.data as z.infer<typeof zLyProjectPnlInput>, queryOpts, actorCtx.legalEntityId);
        break;
      case 'ly_unusual_entries':
        rawOutput = await runUnusualEntries(runner, parsed.data as z.infer<typeof zLyUnusualEntriesInput>, queryOpts, actorCtx.legalEntityId);
        break;
      case 'ly_employee_advances':
        rawOutput = await runEmployeeAdvances(runner, parsed.data as z.infer<typeof zLyEmployeeAdvancesInput>, queryOpts, actorCtx.legalEntityId);
        break;
    }

    const enrichedPayload =
      typeof rawOutput.payload === 'object' &&
      rawOutput.payload !== null &&
      !Array.isArray(rawOutput.payload) &&
      !Object.hasOwn(rawOutput.payload, 'currency')
        ? { ...(rawOutput.payload as Record<string, unknown>), currency: bookCurrency }
        : rawOutput.payload;
    const maskedPayload = shield.maskValue(enrichedPayload);
    const durationMs = Math.max(0, Date.now() - startedAt);
    const traceChip: LyFinanceToolTraceChip = {
      tool: toolName,
      label: def.traceLabel,
      status: rawOutput.truncated ? 'truncated' : 'done',
      ...(rawOutput.periodLabel !== undefined ? { periodLabel: rawOutput.periodLabel } : {}),
      rowCount: rawOutput.rawFactsCount,
      durationMs,
      ...(actorCtx.step !== undefined ? { step: actorCtx.step } : {}),
    };

    return {
      traceChip,
      maskedPayload,
      rawFactsCount: rawOutput.rawFactsCount,
    };
  } catch (err: unknown) {
    if (isForbiddenError(err)) {
      const durationMs = Math.max(0, Date.now() - startedAt);
      const traceChip: LyFinanceToolTraceChip = {
        tool: toolName,
        label: def.traceLabel,
        status: 'denied',
        rowCount: 0,
        durationMs,
        ...(actorCtx.step !== undefined ? { step: actorCtx.step } : {}),
      };
      return {
        traceChip,
        maskedPayload: { denied: true, code: err.code },
        rawFactsCount: 0,
      };
    }
    throw err;
  }
}

export async function isFinanceAiKillSwitchStopped(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  userId: string,
): Promise<boolean> {
  const { rows } = await sql<{ stopped: boolean }>`
    SELECT (
      ludy_kernel.global_kill_switch_on('ai')
      OR EXISTS (
        SELECT 1 FROM ludy_kernel.kill_switch k
         WHERE k.org_id = ${ctx.orgId}::uuid
           AND k.released_at IS NULL
           AND (
             k.scope = 'org'
             OR (k.scope = 'module' AND k.target IN ('finance', 'kernel'))
             OR (k.scope = 'agent' AND EXISTS (
               SELECT 1 FROM ludy_kernel.agent a
                LEFT JOIN ludy_kernel.agent_template t ON t.key = a.template_key
                WHERE a.org_id = ${ctx.orgId}::uuid
                  AND (
                    (a.kind = 'member_vy' AND a.member_user_id = ${userId}::uuid)
                    OR t.module = 'finance'
                  )
                  AND k.target = a.id::text
             ))
           )
      )
    ) AS stopped
  `.execute(ctx.trx);
  return rows[0]?.stopped === true;
}

/**
 * Read-only query checking all 4 kill-switch scopes for Ly Finance Ops:
 * deployment global ('ai'), org, module ('finance' and 'kernel'), and agent
 * (caller's member_vy or any finance module agent).
 */
export const financeLyOpsKillSwitchQuery = defineQuery({
  name: 'finance.ly_ops.kill_switch.check',
  input: z.object({}),
  access: ['owner', 'admin', 'member', 'viewer'],
  handler: async (ctx): Promise<{ stopped: boolean }> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Ly Finance kill-switch check requires a user actor');
    }
    const stopped = await isFinanceAiKillSwitchStopped(ctx, ctx.actor.userId);
    return { stopped };
  },
});
