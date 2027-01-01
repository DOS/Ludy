// SPDX-License-Identifier: AGPL-3.0-only
// finance.tax_calendar.hub (Wave 5A-1, #9886; Refs #9885):
// Read-only Unified Tax Compliance Calendar & Filing Readiness Hub for ONE legal entity under caller RLS.
// Zero N+1: batch-reads tax_profile, tax_obligation_done, tax_filing_receipt, active fct_assessment rows
// (with supplier_payment / journal_entry / purchase_document anchor dates), grouped TK 3335 PIT balance,
// and bounded open VAT (loadVatReport + vatLedgerTie) and CIT (financeCitEstimate) within 90 days.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  CIT_RATE_FIRST_YEAR,
  TAX_OBLIGATIONS,
  VIETNAM_TIME_ZONE,
  addCalendarDays,
  taxDues,
  zTaxCalendarHubInput,
  type FctCadence,
  type PitFilingPeriod,
  type TaxCalendarHorizon,
  type TaxCalendarHubInput,
  type TaxCalendarHubOut,
  type TaxCalendarObligation,
  type TaxCalendarReceiptRef,
  type TaxCalendarReturnKind,
  type TaxObligation,
  type TaxProfileSettings,
  type VatFilingPeriod,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { financeCitEstimate } from './cit-estimate.ts';
import { canonical } from './domain/money.ts';
import {
  TAX_CALENDAR_HORIZON_90D,
  buildTaxCalendarHub,
  obligationKey,
  receiptKey,
  taxCalendarBounds,
  type FctAssessmentCalendarInput,
  type TaxCalendarReadinessSupplement,
} from './domain/tax-calendar-hub.ts';
import { computeSupersededReceiptMap } from './domain/tax-filing-receipt.ts';
import { HtkkAmountError, form01XmlValues } from './domain/vat-01gtgt-xml.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';
import { latestRevision } from './source-entry.ts';
import { vatLedgerTie } from './vat-ledger-tie.ts';
import { isVatPeriodTooLarge, loadVatReport } from './vat.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const ADMINS: readonly MemberRole[] = ['owner', 'admin'];
const MARKERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const VAT_FILE_PERMISSION = 'finance.vat.file';
const FCT_BATCH_LIMIT = 500;
const RECEIPT_BATCH_LIMIT = 500;
const MAX_OPEN_VAT_ENRICH = 3;
const MAX_OPEN_CIT_ENRICH = 2;

const vietnamDay = (at: Date | string): string =>
  new Date(new Date(at).getTime() + 7 * 3_600_000).toISOString().slice(0, 10);

const dateOnly = (value: Date | string | null | undefined): string | null => {
  if (value === null || value === undefined) return null;
  return (value instanceof Date ? value.toISOString() : String(value)).slice(0, 10);
};

async function buildMarkChecker(
  ctx: Pick<QueryContext, 'trx' | 'actor' | 'role'>,
  legalEntityId: string,
): Promise<(obligation: TaxCalendarObligation) => boolean> {
  const user = ctx.actor.type === 'user';
  const marker = user && ctx.role !== null && MARKERS.includes(ctx.role);
  const filer = user && ctx.role !== null && ADMINS.includes(ctx.role);
  let vatAllowed = filer;
  if (user && !filer) {
    const { rows } = await sql<{ entities: string[] | null }>`
      SELECT ludy_kernel.ctx_permission_entities(${VAT_FILE_PERMISSION}) AS entities
    `.execute(ctx.trx);
    const entities = rows[0]?.entities ?? [];
    vatAllowed = entities.includes('*') || entities.includes(legalEntityId);
  }
  return (obligation: TaxCalendarObligation): boolean => {
    if (obligation === 'fct_withholding') return false;
    if (obligation === 'vat_return') return vatAllowed;
    return marker;
  };
}

/**
 * Batch-loads active FCT assessments (status != 'voided') for one legal entity with anchor dates
 * from supplier_payment, journal_entry, purchase_document, and created_at in a single SQL query (zero N+1).
 */
export async function loadActiveFctAssessments(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  legalEntityId: string,
): Promise<{ assessments: FctAssessmentCalendarInput[]; truncated: boolean }> {
  const rows = await ctx.trx
    .selectFrom('ludy_finance.fct_assessment as a')
    .leftJoin('ludy_finance.journal_entry as j', (join) =>
      join.onRef('j.org_id', '=', 'a.org_id').onRef('j.id', '=', 'a.journal_entry_id'),
    )
    .leftJoin('ludy_finance.purchase_document as d', (join) =>
      join.onRef('d.org_id', '=', 'a.org_id').onRef('d.id', '=', 'a.purchase_document_id'),
    )
    .select([
      'a.id',
      'a.period',
      'a.status',
      'a.contract_mode',
      'a.cit_amount_vnd',
      'a.vat_amount_vnd',
      'a.created_at',
      'j.entry_date as journal_entry_date',
      'd.invoice_date as invoice_date',
      sql<string | null>`(
        SELECT pg_catalog.to_char(
          coalesce(sp.paid_at, sp.confirmed_at, sp.approved_at) AT TIME ZONE ${VIETNAM_TIME_ZONE}::text,
          'YYYY-MM-DD'
        )
        FROM ludy_finance.supplier_payment sp
        WHERE sp.org_id = a.org_id
          AND sp.legal_entity_id = a.legal_entity_id
          AND sp.purchase_document_id = a.purchase_document_id
          AND sp.status IN ('approved', 'paid')
        ORDER BY coalesce(sp.paid_at, sp.confirmed_at, sp.approved_at) ASC NULLS LAST, sp.id ASC
        LIMIT 1
      )`.as('supplier_payment_date'),
    ])
    .where('a.org_id', '=', ctx.orgId)
    .where('a.legal_entity_id', '=', legalEntityId)
    .where('a.status', '!=', 'voided')
    .orderBy('a.created_at', 'desc')
    .orderBy('a.id', 'desc')
    .limit(FCT_BATCH_LIMIT + 1)
    .execute();

  const truncated = rows.length > FCT_BATCH_LIMIT;
  const page = truncated ? rows.slice(0, FCT_BATCH_LIMIT) : rows;
  const assessments: FctAssessmentCalendarInput[] = page.map((r) => ({
    id: r.id,
    period: r.period,
    status: r.status === 'posted' ? 'posted' : 'draft',
    contractMode: r.contract_mode === 'gross' ? 'gross' : 'net',
    citAmountVnd: r.cit_amount_vnd,
    vatAmountVnd: r.vat_amount_vnd,
    supplierPaymentDate: r.supplier_payment_date,
    journalEntryDate: dateOnly(r.journal_entry_date),
    invoiceDate: dateOnly(r.invoice_date),
    createdAtVnDate: vietnamDay(r.created_at),
  }));

  return { assessments, truncated };
}

/**
 * Batch-loads the latest non-superseded tax filing receipt per (return_kind, period) for one legal entity.
 */
export async function loadLatestTaxReceipts(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  legalEntityId: string,
  returnKind?: TaxCalendarReturnKind,
): Promise<{ byKey: Map<string, TaxCalendarReceiptRef>; periods: Set<string>; truncated: boolean }> {
  let q = ctx.trx
    .selectFrom('ludy_finance.tax_filing_receipt as r')
    .select([
      'r.id',
      'r.period',
      'r.return_kind',
      'r.file_id',
      'r.receipt_number',
      'r.submitted_on',
      'r.supersedes_receipt_id',
      'r.created_at',
    ])
    .where('r.org_id', '=', ctx.orgId)
    .where('r.legal_entity_id', '=', legalEntityId)
    .orderBy('r.submitted_on', 'desc')
    .orderBy('r.created_at', 'desc')
    .orderBy('r.id', 'desc')
    .limit(RECEIPT_BATCH_LIMIT + 1);

  if (returnKind !== undefined) {
    q = q.where('r.return_kind', '=', returnKind);
  }

  const rows = await q.execute();
  const truncated = rows.length > RECEIPT_BATCH_LIMIT;
  const page = truncated ? rows.slice(0, RECEIPT_BATCH_LIMIT) : rows;
  const superseded = computeSupersededReceiptMap(
    page.map((r) => ({ id: r.id, supersedesReceiptId: r.supersedes_receipt_id })),
  );

  const byKey = new Map<string, TaxCalendarReceiptRef>();
  const periods = new Set<string>();
  for (const r of page) {
    if (superseded.has(r.id)) continue;
    const key = receiptKey(r.return_kind as TaxCalendarReturnKind, r.period);
    if (!byKey.has(key)) {
      byKey.set(key, {
        id: r.id,
        fileId: r.file_id,
        receiptNumber: r.receipt_number,
        submittedOn: dateOnly(r.submitted_on) ?? String(r.submitted_on),
      });
    }
    periods.add(r.period);
  }

  return { byKey, periods, truncated };
}

/**
 * Batch-reads grouped TK 3335 (PIT withholding) credit accruals by YYYY-MM in one SQL query.
 * Sums credit lines only (excluding reversed/reversing entries) so paying a prior period's PIT
 * (Dr 3335 / Cr 112) during the current month does not reduce the current month's withholding estimate.
 */
async function loadPit3335ByMonth(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  legalEntityId: string,
  from: string,
  to: string,
): Promise<Map<string, DecimalValue>> {
  const { rows } = await sql<{ ym: string; accrued_payable: string }>`
    SELECT pg_catalog.to_char(e.entry_date, 'YYYY-MM') AS ym,
           coalesce(pg_catalog.sum(l.credit), 0)::text AS accrued_payable
      FROM ludy_finance.journal_line l
      JOIN ludy_finance.journal_entry e ON e.org_id = l.org_id AND e.id = l.entry_id
     WHERE l.org_id = ${ctx.orgId}::uuid
       AND l.legal_entity_id = ${legalEntityId}::uuid
       AND l.account_code LIKE '3335%'
       AND e.entry_date >= ${from}::date
       AND e.entry_date <= ${to}::date
       AND e.reverses_entry_id IS NULL
       AND ${latestRevision('e')}
       AND NOT EXISTS (
         SELECT 1 FROM ludy_finance.journal_entry r
          WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id
       )
     GROUP BY pg_catalog.to_char(e.entry_date, 'YYYY-MM')
  `.execute(ctx.trx);

  const map = new Map<string, DecimalValue>();
  for (const r of rows) {
    map.set(r.ym, new Decimal(r.accrued_payable));
  }
  return map;
}

function monthsInRange(periodStart: string, periodEnd: string): string[] {
  const out: string[] = [];
  let y = Number(periodStart.slice(0, 4));
  let m = Number(periodStart.slice(5, 7));
  const endY = Number(periodEnd.slice(0, 4));
  const endM = Number(periodEnd.slice(5, 7));
  while (y < endY || (y === endY && m <= endM)) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

export async function financeTaxCalendarHub(
  ctx: QueryContext,
  input: TaxCalendarHubInput,
): Promise<TaxCalendarHubOut> {
  const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
  const horizon: TaxCalendarHorizon = input.horizon ?? '90d';
  const fctCadence: FctCadence = input.fctCadence ?? 'per_occurrence';
  const today = await databaseToday(ctx.trx);

  const [tenantRow, profileRow, entityRow] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select('vat_filing_period')
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_kernel.tax_profile')
      .select(['obligations', 'pit_filing_period', 'fiscal_year_end_month', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .orderBy('created_at')
      .orderBy('id')
      .limit(1)
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['id', 'kind', 'is_default', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', legalEntityId)
      .executeTakeFirst(),
  ]);

  const vatFilingPeriod = (tenantRow?.vat_filing_period as VatFilingPeriod | null | undefined) ?? null;
  const pitFilingPeriod = (profileRow?.pit_filing_period as PitFilingPeriod | null | undefined) ?? null;
  const fiscalYearEndMonth = profileRow?.fiscal_year_end_month ?? 12;
  const profileObligations = (profileRow?.obligations ?? []).filter((o): o is TaxObligation =>
    (TAX_OBLIGATIONS as readonly string[]).includes(o) && o !== 'vat_return',
  );
  const profileSince = profileRow ? vietnamDay(profileRow.created_at) : null;
  const entityKind = entityRow?.kind ?? 'company';
  const entityIsDefault = entityRow?.is_default ?? true;
  const entityCreatedVnDate = entityRow ? vietnamDay(entityRow.created_at) : null;

  const profileSettings: TaxProfileSettings & { since: string | null } = {
    obligations: profileObligations,
    vatFilingPeriod,
    pitFilingPeriod,
    fiscalYearEndMonth,
    since: profileSince,
  };

  const bounds = taxCalendarBounds(today, horizon, input.year, profileSince);
  const statutoryDues = (
    bounds.recurringFrom <= bounds.to ? taxDues(profileSettings, bounds.recurringFrom, bounds.to) : []
  ).filter((d) => entityIsDefault || entityCreatedVnDate === null || d.periodEnd >= entityCreatedVnDate);
  const distinctPeriods = [...new Set(statutoryDues.map((d) => d.period))];

  const [doneRows, receiptsData, fctData, canMarkObligation] = await Promise.all([
    distinctPeriods.length > 0
      ? ctx.trx
          .selectFrom('ludy_kernel.tax_obligation_done')
          .select(['obligation', 'period'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', legalEntityId)
          .where('period', 'in', distinctPeriods)
          .execute()
      : Promise.resolve([]),
    loadLatestTaxReceipts(ctx, legalEntityId),
    loadActiveFctAssessments(ctx, legalEntityId),
    buildMarkChecker(ctx, legalEntityId),
  ]);

  let truncated = receiptsData.truncated || fctData.truncated;

  const doneKeys = new Set<string>();
  for (const row of doneRows) {
    doneKeys.add(obligationKey(row.obligation as TaxCalendarObligation, row.period));
  }

  const supplements = new Map<string, TaxCalendarReadinessSupplement>();
  const ninetyDayCutoff = addCalendarDays(today, TAX_CALENDAR_HORIZON_90D);

  // Batch-read grouped TK 3335 PIT balance for open pit_withholding obligations within 90d
  const openPitDues = statutoryDues.filter((d) => {
    if (d.obligation !== 'pit_withholding') return false;
    if (d.dueDate > ninetyDayCutoff) return false;
    if (doneKeys.has(obligationKey('pit_withholding', d.period))) return false;
    if (receiptsData.byKey.has(receiptKey('pit_05_kk', d.period))) return false;
    return true;
  });
  if (openPitDues.length > 0) {
    const minStart = openPitDues.reduce((min, d) => (d.periodStart < min ? d.periodStart : min), openPitDues[0]!.periodStart);
    const maxEnd = openPitDues.reduce((max, d) => (d.periodEnd > max ? d.periodEnd : max), openPitDues[0]!.periodEnd);
    const pitByMonth = await loadPit3335ByMonth(ctx, legalEntityId, minStart, maxEnd);
    for (const d of openPitDues) {
      let sum = new Decimal(0);
      for (const ym of monthsInRange(d.periodStart, d.periodEnd)) {
        sum = sum.plus(pitByMonth.get(ym) ?? new Decimal(0));
      }
      if (sum.greaterThan(0)) {
        supplements.set(obligationKey('pit_withholding', d.period), {
          estimatedAmountVnd: canonical(sum),
        });
      }
    }
  }

  // Bounded open VAT enrichment (loadVatReport + vatLedgerTie) within 90d for non-household entities
  const vatSupplements = await loadOpenVatReadinessSupplements(ctx, {
    legalEntityId,
    entityKind,
    today,
    statutoryDues,
    doneKeys,
    receiptsByKey: receiptsData.byKey,
    includeAmount: true,
  });
  for (const [key, value] of vatSupplements.supplements) {
    supplements.set(key, value);
  }
  if (vatSupplements.truncated) {
    truncated = true;
  }

  // Bounded open CIT provisional enrichment within 90d for non-household calendar-year entities
  if (entityKind !== 'household' && fiscalYearEndMonth === 12) {
    const openCitDues = statutoryDues
      .filter((d) => {
        if (d.obligation !== 'cit_provisional') return false;
        if (d.dueDate > ninetyDayCutoff) return false;
        if (doneKeys.has(obligationKey('cit_provisional', d.period))) return false;
        const yearNum = Number(d.period.slice(0, 4));
        return yearNum >= CIT_RATE_FIRST_YEAR;
      })
      .slice(0, MAX_OPEN_CIT_ENRICH);

    for (const d of openCitDues) {
      try {
        const cit = await financeCitEstimate(ctx, { quarter: d.period, legalEntityId }, today);
        const amount = new Decimal(cit.estimateQuarter);
        if (amount.greaterThan(0)) {
          supplements.set(obligationKey('cit_provisional', d.period), {
            estimatedAmountVnd: canonical(amount),
          });
        }
      } catch (error: unknown) {
        if (
          error instanceof DomainError &&
          (error.code === 'CIT_QUARTER_NOT_STARTED' ||
            error.code === 'CIT_TT58_PERCENTAGE_METHOD' ||
            error.code === 'CIT_NOT_FOR_COMPANY' ||
            error.code === 'CIT_YEAR_UNSUPPORTED')
        ) {
          continue;
        }
        throw error;
      }
    }
  }

  return buildTaxCalendarHub({
    legalEntityId,
    entityKind,
    entityIsDefault,
    entityCreatedVnDate,
    today,
    horizon,
    year: input.year,
    fctCadence,
    profile: profileSettings,
    doneKeys,
    receiptsByKey: receiptsData.byKey,
    canMarkObligation,
    fctAssessments: fctData.assessments,
    supplements,
    truncated,
  });
}

/**
 * Bounded open VAT ledger-tie readiness supplement loader shared by finance.tax_calendar.hub
 * and finance.flow.tax_deadline_candidates. When includeAmount is false, strictly omits
 * estimatedAmountVnd so flow triggers remain amount-free and PII-free.
 */
export async function loadOpenVatReadinessSupplements(
  ctx: QueryContext,
  input: {
    legalEntityId: string;
    entityKind: string;
    today: string;
    statutoryDues: ReadonlyArray<{ obligation: TaxObligation; period: string; dueDate: string }>;
    doneKeys: ReadonlySet<string>;
    receiptsByKey: ReadonlyMap<string, TaxCalendarReceiptRef>;
    includeAmount: boolean;
    priorityPeriod?: string | null | undefined;
    priorityPeriods?: ReadonlySet<string> | undefined;
    maxEnrich?: number | undefined;
  },
): Promise<{ supplements: Map<string, TaxCalendarReadinessSupplement>; truncated: boolean }> {
  const supplements = new Map<string, TaxCalendarReadinessSupplement>();
  let truncated = false;
  if (input.entityKind === 'household') {
    return { supplements, truncated };
  }
  const ninetyDayCutoff = addCalendarDays(input.today, TAX_CALENDAR_HORIZON_90D);
  const matchingOpenVatDues = input.statutoryDues.filter((d) => {
    if (d.obligation !== 'vat_return') return false;
    if (d.dueDate > ninetyDayCutoff) return false;
    if (input.doneKeys.has(obligationKey('vat_return', d.period))) return false;
    if (input.receiptsByKey.has(receiptKey('vat_01_gtgt', d.period))) return false;
    return true;
  });
  const rankDue = (period: string): number => {
    if (input.priorityPeriod && period === input.priorityPeriod) return 0;
    if (input.priorityPeriods?.has(period)) return 1;
    return 2;
  };
  const enrichCap = Math.max(1, Math.min(input.maxEnrich ?? MAX_OPEN_VAT_ENRICH, 4));
  const openVatDues = (
    input.priorityPeriod || input.priorityPeriods?.size
      ? [...matchingOpenVatDues].sort((a, b) => rankDue(a.period) - rankDue(b.period))
      : matchingOpenVatDues
  ).slice(0, enrichCap);

  for (const d of openVatDues) {
    try {
      const report = await loadVatReport(ctx, d.period, input.legalEntityId);
      let estimatedAmountVnd: string | null | undefined = undefined;
      if (input.includeAmount) {
        const values = form01XmlValues(report.indicators, {
          carriedForward: report.carryForward.amount,
          deductible: report.paymentChecks.suggested25,
        });
        const payable = new Decimal(values['40']);
        estimatedAmountVnd = payable.greaterThan(0) ? canonical(payable) : null;
      }
      const tie = await vatLedgerTie(ctx, input.legalEntityId, report.period, {
        input: report.input.totals.vat,
        output: report.output.totals.vat,
      });
      const inputDiff = new Decimal(tie.input.difference).abs();
      const outputDiff = new Decimal(tie.output.difference).abs();
      const hasTieMismatch = inputDiff.greaterThan(0) || outputDiff.greaterThan(0);

      supplements.set(obligationKey('vat_return', d.period), {
        ...(input.includeAmount ? { estimatedAmountVnd } : {}),
        blockerCount: hasTieMismatch ? 1 : 0,
        readinessNotes: hasTieMismatch ? ['vat_ledger_mismatch'] : [],
      });
    } catch (error: unknown) {
      if (isVatPeriodTooLarge(error) || error instanceof HtkkAmountError) {
        truncated = true;
      } else {
        throw error;
      }
    }
  }
  return { supplements, truncated };
}

export const financeTaxCalendarHubQuery = defineQuery({
  name: 'finance.tax_calendar.hub',
  input: zTaxCalendarHubInput,
  access: ALL,
  handler: (ctx, input): Promise<TaxCalendarHubOut> => financeTaxCalendarHub(ctx, input),
});
