// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for the Global compliance planning milestones (/$slug/accounting/tax-calendar) and the formula-safe CSV
// exports of the Tax Compliance Calendar and Periodic Operations (#12743). Cell escaping and the download itself are the
// shared RFC 4180 helpers in recurring-sales-invoices-csv.ts.
import type { PeriodicOpsStep, TaxCalendarHubItem } from '@ludy/kernel-contract';
import {
  RECURRING_SALES_INVOICES_CSV_UTF8_BOM as CSV_UTF8_BOM,
  escapeRecurringCsvTextCell as textCell,
  formatRecurringCsvDecimalCell as decimalCell,
  sanitizeRecurringCsvFilename,
  sanitizeRecurringCsvSegment,
} from './recurring-sales-invoices-csv.ts';

export type GlobalMilestoneId =
  | 'quarter_close'
  | 'year_end_cutoff'
  | 'statements_draft'
  | 'adviser_handoff'
  | 'us_estimated_tax'
  | 'us_form_1120'
  | 'gb_corporation_tax_payment'
  | 'gb_companies_house_accounts'
  | 'gb_ct600'
  | 'sg_eci'
  | 'sg_annual_return'
  | 'sg_form_c'
  | 'au_bas';

// `internal` is the books' own planning target. `typical` is the general date a jurisdiction publishes for a company:
// still a reminder to confirm (weekends, extensions and the entity type move it), never a filing obligation Ludy asserts.
export type GlobalMilestoneBasis = 'internal' | 'typical';

export interface GlobalComplianceMilestone {
  id: GlobalMilestoneId;
  basis: GlobalMilestoneBasis;
  date: string;
  /** The fiscal year end the date is counted from; null for a calendar-quarter reminder. */
  fiscalYearEnd: string | null;
}

interface MilestoneRule {
  id: GlobalMilestoneId;
  basis: GlobalMilestoneBasis;
  fiscal: boolean;
  /** Dates belonging to the fiscal year that ends in `month` of `year`. */
  dates: (year: number, month: number) => string[];
}

/** The date on the user's own calendar: a reminder due today must not drop off because UTC is already tomorrow. */
export function localCalendarDate(now: Date): string {
  const month = String(now.getMonth() + 1).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${String(now.getDate()).padStart(2, '0')}`;
}

// Day `day` of the month `offset` months after `month` of `year`.
function dayOf(year: number, month: number, offset: number, day: number): string {
  return new Date(Date.UTC(year, month - 1 + offset, day)).toISOString().slice(0, 10);
}

// The last day of the month `offset` months after `month` of `year`.
function endOf(year: number, month: number, offset: number): string {
  return dayOf(year, month, offset + 1, 0);
}

const INTERNAL_RULES: readonly MilestoneRule[] = [
  // The fourth quarter closes with the year itself.
  { id: 'quarter_close', basis: 'internal', fiscal: true, dates: (y, m) => [-9, -6, -3].map((o) => endOf(y, m, o)) },
  { id: 'year_end_cutoff', basis: 'internal', fiscal: true, dates: (y, m) => [endOf(y, m, 0)] },
  { id: 'statements_draft', basis: 'internal', fiscal: true, dates: (y, m) => [endOf(y, m, 1)] },
  { id: 'adviser_handoff', basis: 'internal', fiscal: true, dates: (y, m) => [endOf(y, m, 2)] },
];

const COUNTRY_RULES: Readonly<Record<string, readonly MilestoneRule[]>> = {
  US: [
    // The 15th of the 4th, 6th, 9th and 12th month of the tax year.
    { id: 'us_estimated_tax', basis: 'typical', fiscal: true, dates: (y, m) => [-8, -6, -3, 0].map((o) => dayOf(y, m, o, 15)) },
    // The 15th of the 4th month after year end; the 3rd for a June year that began before 2026 (Pub. L. 114-41, s. 2006).
    { id: 'us_form_1120', basis: 'typical', fiscal: true, dates: (y, m) => [dayOf(y, m, m === 6 && y <= 2026 ? 3 : 4, 15)] },
  ],
  GB: [
    // Nine months and one day after year end.
    { id: 'gb_corporation_tax_payment', basis: 'typical', fiscal: true, dates: (y, m) => [dayOf(y, m, 10, 1)] },
    { id: 'gb_companies_house_accounts', basis: 'typical', fiscal: true, dates: (y, m) => [endOf(y, m, 9)] },
    { id: 'gb_ct600', basis: 'typical', fiscal: true, dates: (y, m) => [endOf(y, m, 12)] },
  ],
  SG: [
    { id: 'sg_eci', basis: 'typical', fiscal: true, dates: (y, m) => [endOf(y, m, 3)] },
    { id: 'sg_annual_return', basis: 'typical', fiscal: true, dates: (y, m) => [endOf(y, m, 7)] },
    // 30 November of the Year of Assessment, the calendar year after the one the fiscal year ends in.
    { id: 'sg_form_c', basis: 'typical', fiscal: true, dates: (y) => [`${y + 1}-11-30`] },
  ],
  AU: [
    {
      id: 'au_bas',
      basis: 'typical',
      fiscal: false,
      dates: (y) => [`${y}-02-28`, `${y}-04-28`, `${y}-07-28`, `${y}-10-28`],
    },
  ],
};

/**
 * The next occurrence, on or after `todayIso`, of every planning milestone for the country, earliest first. A country
 * without its own rules (the EU included) gets the internal targets only: no local filing date is made up for it.
 */
export function computeGlobalComplianceMilestones(input: {
  countryCode?: string | null | undefined;
  fiscalYearEndMonth: number;
  todayIso: string;
}): GlobalComplianceMilestone[] {
  const country = (input.countryCode ?? '').trim().toUpperCase();
  const rules = [...INTERNAL_RULES, ...(COUNTRY_RULES[country === 'UK' ? 'GB' : country] ?? [])];
  const rawMonth = Math.trunc(input.fiscalYearEndMonth);
  const month = rawMonth >= 1 && rawMonth <= 12 ? rawMonth : 12;
  const thisYear = Number(input.todayIso.slice(0, 4));

  const milestones: GlobalComplianceMilestone[] = [];
  for (const rule of rules) {
    let next: GlobalComplianceMilestone | null = null;
    // A date can fall up to 23 months after its year end (Form C), so look back two years.
    for (let year = thisYear - 2; year <= thisYear + 2; year += 1) {
      for (const date of rule.dates(year, month)) {
        if (date >= input.todayIso && (next === null || date < next.date)) {
          next = { id: rule.id, basis: rule.basis, date, fiscalYearEnd: rule.fiscal ? endOf(year, month, 0) : null };
        }
      }
    }
    if (next) milestones.push(next);
  }
  return milestones.toSorted((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
}

function toCsv(headers: readonly string[], rows: ReadonlyArray<readonly string[]>): string {
  return `${CSV_UTF8_BOM}${[headers.map(textCell), ...rows].map((cells) => cells.join(',')).join('\r\n')}\r\n`;
}

export interface TaxCalendarCsvLabels {
  headers: Readonly<
    Record<
      | 'dueDate'
      | 'daysLeft'
      | 'obligation'
      | 'period'
      | 'legalBasis'
      | 'deadlineCheck'
      | 'estimatedPayable'
      | 'currency'
      | 'readiness'
      | 'filingStatus'
      | 'blockers'
      | 'warnings'
      | 'receiptNumber'
      | 'notes',
      string
    >
  >;
  obligation: (item: TaxCalendarHubItem) => string;
  period: (item: TaxCalendarHubItem) => string;
  readiness: (item: TaxCalendarHubItem) => string;
  filingStatus: (item: TaxCalendarHubItem) => string;
  /** The caveat for a deadline no accountant has confirmed yet. */
  unconfirmed: string;
}

/** The Vietnamese tax calendar rows on screen, in the order they are shown. */
export function buildTaxCalendarCsv(input: {
  items: readonly TaxCalendarHubItem[];
  bookCurrency: string;
  labels: TaxCalendarCsvLabels;
}): string {
  const { headers: h } = input.labels;
  return toCsv(
    [
      h.dueDate,
      h.daysLeft,
      h.obligation,
      h.period,
      h.legalBasis,
      h.deadlineCheck,
      h.estimatedPayable,
      h.currency,
      h.readiness,
      h.filingStatus,
      h.blockers,
      h.warnings,
      h.receiptNumber,
      h.notes,
    ],
    input.items.map((item) => [
      textCell(item.dueDate),
      decimalCell(String(item.daysLeft)),
      textCell(input.labels.obligation(item)),
      textCell(input.labels.period(item)),
      textCell(item.legalBasis),
      textCell(item.confirmed ? '' : input.labels.unconfirmed),
      decimalCell(item.estimatedAmountVnd),
      textCell(item.estimatedAmountVnd === null ? '' : input.bookCurrency),
      textCell(input.labels.readiness(item)),
      textCell(input.labels.filingStatus(item)),
      decimalCell(String(item.blockerCount)),
      decimalCell(String(item.attentionCount)),
      textCell(item.receipt?.receiptNumber),
      textCell(item.readinessNotes.join('; ')),
    ]),
  );
}

export interface GlobalMilestonesCsvLabels {
  headers: Readonly<Record<'date' | 'milestone' | 'basis' | 'fiscalYearEnd' | 'country' | 'note', string>>;
  title: (id: GlobalMilestoneId) => string;
  note: (id: GlobalMilestoneId) => string;
  basis: (basis: GlobalMilestoneBasis) => string;
}

export function buildGlobalMilestonesCsv(input: {
  milestones: readonly GlobalComplianceMilestone[];
  countryCode: string;
  labels: GlobalMilestonesCsvLabels;
}): string {
  const { headers: h } = input.labels;
  return toCsv(
    [h.date, h.milestone, h.basis, h.fiscalYearEnd, h.country, h.note],
    input.milestones.map((m) => [
      textCell(m.date),
      textCell(input.labels.title(m.id)),
      textCell(input.labels.basis(m.basis)),
      textCell(m.fiscalYearEnd),
      textCell(input.countryCode),
      textCell(input.labels.note(m.id)),
    ]),
  );
}

export interface PeriodicOpsCsvLabels {
  headers: Readonly<Record<'month' | 'operation' | 'status' | 'items' | 'estimatedAmount' | 'currency', string>>;
  title: (step: PeriodicOpsStep) => string;
  status: (step: PeriodicOpsStep) => string;
}

export function buildPeriodicOpsCsv(input: {
  month: string;
  steps: readonly PeriodicOpsStep[];
  bookCurrency: string;
  labels: PeriodicOpsCsvLabels;
}): string {
  const { headers: h } = input.labels;
  return toCsv(
    [h.month, h.operation, h.status, h.items, h.estimatedAmount, h.currency],
    input.steps.map((step) => [
      textCell(input.month),
      textCell(input.labels.title(step)),
      textCell(input.labels.status(step)),
      decimalCell(String(step.count)),
      decimalCell(step.estimatedAmount),
      textCell(step.estimatedAmount === null ? '' : input.bookCurrency),
    ]),
  );
}

/** `<slug>-<base>-<suffix>.csv`, reduced to safe ASCII. */
export function complianceCsvFilename(slug: string, base: string, suffix: string): string {
  const org = sanitizeRecurringCsvSegment(slug, '');
  return sanitizeRecurringCsvFilename(`${org ? `${org}-` : ''}${base}-${suffix}.csv`, base);
}
