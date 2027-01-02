// SPDX-License-Identifier: AGPL-3.0-only
// Reconciliation summary and formula-safe UTF-8 BOM RFC 4180 CRLF statement CSV for the party balance confirmation
// letter (#12789). Every amount goes through decimal.js; the letter the server returned is the only source.
import { CURRENCY_MINOR_UNITS, type PartyBalanceConfirmation } from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import {
  FIXED_ASSETS_CSV_UTF8_BOM,
  downloadFixedAssetsCsv,
  escapeFixedAssetsCsvCell,
  sanitizeFixedAssetsCsvFilename,
  sanitizeFixedAssetsCsvSegment,
} from './fixed-assets-csv.ts';

type DecimalValue = InstanceType<typeof Decimal>;

// Plain signed base-10 syntax only: no exponent, hex or leading plus.
const PLAIN_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const STATEMENT_ACCOUNT_RE = /\((?:Account|Tài khoản)\s+(\d{1,12})\)/;
const MS_PER_DAY = 86_400_000;
const CSV_COLUMNS = 9;

export const STATEMENT_AGING_BUCKETS = ['not_due', 'd1_30', 'd31_60', 'd61_90', 'd90_plus'] as const;
export type StatementAgingBucket = (typeof STATEMENT_AGING_BUCKETS)[number];

export interface StatementAgingTotal {
  bucket: StatementAgingBucket;
  count: number;
  remaining: string;
}

export interface PartyStatementSummary {
  openingBalance: string;
  periodDebit: string;
  periodCredit: string;
  netMovement: string;
  closingBalance: string;
  openInvoiceCount: number;
  openInvoiceRemaining: string;
  overdueCount: number;
  overdueRemaining: string;
  unlinkedBalance: string;
  aging: StatementAgingTotal[];
}

export interface PartyStatementCsvLabels {
  title: string;
  entity: string;
  counterparty: string;
  taxCode: string;
  address: string;
  account: string;
  fromDate: string;
  asOfDate: string;
  currency: string;
  item: string;
  amount: string;
  side: string;
  debit: string;
  credit: string;
  openingBalance: string;
  periodDebit: string;
  periodCredit: string;
  netMovement: string;
  closingBalance: string;
  openInvoices: string;
  overdue: string;
  unlinked: string;
  aging: string;
  invoiceCount: string;
  invoice: string;
  invoiceDate: string;
  dueDate: string;
  dueDateEstimated: string;
  total: string;
  settled: string;
  remaining: string;
  daysOverdue: string;
  yes: string;
  no: string;
  noOpenInvoices: string;
  buckets: Readonly<Record<StatementAgingBucket, string>>;
}

function parseAmount(raw: string): DecimalValue | null {
  const trimmed = raw.trim();
  return PLAIN_DECIMAL_RE.test(trimmed) ? new Decimal(trimmed) : null;
}

function plain(value: DecimalValue): string {
  return value.isZero() ? '0' : value.toFixed();
}

function isoDayNumber(iso: string): number | null {
  const match = ISO_DATE_RE.exec(iso);
  if (!match) return null;
  const time = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return new Date(time).toISOString().slice(0, 10) === iso ? time / MS_PER_DAY : null;
}

/** Whole calendar days past due on `asOfDate`; 0 when not yet due, null when either date is unreadable. */
export function statementDaysOverdue(dueDate: string, asOfDate: string): number | null {
  const due = isoDayNumber(dueDate);
  const asOf = isoDayNumber(asOfDate);
  if (due === null || asOf === null) return null;
  return Math.max(asOf - due, 0);
}

export function statementAgingBucket(daysOverdue: number): StatementAgingBucket {
  if (daysOverdue <= 0) return 'not_due';
  if (daysOverdue <= 30) return 'd1_30';
  if (daysOverdue <= 60) return 'd31_60';
  if (daysOverdue <= 90) return 'd61_90';
  return 'd90_plus';
}

/**
 * The ledger account the letter was computed on. The server names it in the subtitle, so a Global org still on
 * TT133/TT99 books reads 131/331; the pack decides only when the subtitle does not name one.
 */
export function statementAccountCode(
  data: Pick<PartyBalanceConfirmation, 'accountCode' | 'wording'>,
  isGlobal: boolean,
): string {
  const named = STATEMENT_ACCOUNT_RE.exec(data.wording.subtitle)?.[1];
  if (named) return named;
  if (!isGlobal) return data.accountCode;
  return data.accountCode === '131' ? '1100' : '2000';
}

/** Null when any amount or due date cannot be read: a wrong total must never look like a real one. */
export function summarizePartyStatement(
  data: Pick<PartyBalanceConfirmation, 'summary' | 'openInvoices' | 'asOfDate'>,
): PartyStatementSummary | null {
  const opening = parseAmount(data.summary.openingBalance);
  const debit = parseAmount(data.summary.periodDebit);
  const credit = parseAmount(data.summary.periodCredit);
  const closing = parseAmount(data.summary.closingBalance);
  const unlinked = parseAmount(data.summary.unlinkedBalance);
  if (!opening || !debit || !credit || !closing || !unlinked) return null;

  const buckets = new Map<StatementAgingBucket, { count: number; remaining: DecimalValue }>(
    STATEMENT_AGING_BUCKETS.map((bucket) => [bucket, { count: 0, remaining: new Decimal(0) }]),
  );
  let open = new Decimal(0);
  let overdue = new Decimal(0);
  let overdueCount = 0;
  for (const invoice of data.openInvoices) {
    const remaining = parseAmount(invoice.remaining);
    const days = statementDaysOverdue(invoice.dueDate, data.asOfDate);
    if (!remaining || days === null) return null;
    open = open.plus(remaining);
    if (days > 0) {
      overdue = overdue.plus(remaining);
      overdueCount += 1;
    }
    const total = buckets.get(statementAgingBucket(days))!;
    total.count += 1;
    total.remaining = total.remaining.plus(remaining);
  }

  return {
    openingBalance: plain(opening),
    periodDebit: plain(debit),
    periodCredit: plain(credit),
    netMovement: plain(debit.minus(credit)),
    closingBalance: plain(closing),
    openInvoiceCount: data.openInvoices.length,
    openInvoiceRemaining: plain(open),
    overdueCount,
    overdueRemaining: plain(overdue),
    unlinkedBalance: plain(unlinked),
    aging: STATEMENT_AGING_BUCKETS.map((bucket) => {
      const total = buckets.get(bucket)!;
      return { bucket, count: total.count, remaining: plain(total.remaining) };
    }),
  };
}

export function escapeStatementCsvText(raw: string | null | undefined): string {
  const value = raw ?? '';
  // The shared escape covers = + - @ tab and CR, also behind whitespace and invisible characters; a leading LF is added here.
  return escapeFixedAssetsCsvCell(value.startsWith('\n') ? `'${value}` : value);
}

/** Pads to the currency's minor units and never rounds away a digit the books hold. */
export function formatStatementCsvAmount(raw: string, currency: string): string {
  const value = parseAmount(raw);
  if (!value) return escapeStatementCsvText(raw);
  const units = CURRENCY_MINOR_UNITS[currency] ?? 2;
  return (value.isZero() ? new Decimal(0) : value).toFixed(Math.max(units, value.decimalPlaces()));
}

/** Null when the statement cannot be summarized, so no partial or wrong file is ever offered. */
export function buildPartyStatementCsv(input: {
  data: PartyBalanceConfirmation;
  accountCode: string;
  labels: PartyStatementCsvLabels;
}): string | null {
  const { data, labels } = input;
  const summary = summarizePartyStatement(data);
  if (!summary) return null;
  const currency = data.currency.trim().toUpperCase();
  const text = escapeStatementCsvText;
  const money = (raw: string) => formatStatementCsvAmount(raw, currency);
  // A ledger balance is written as its size plus a Debit/Credit side, never as a bare sign.
  const balance = (label: string, raw: string): string[] => {
    const value = new Decimal(raw);
    const side = value.isZero() ? '' : value.isNegative() ? labels.credit : labels.debit;
    return [text(label), money(value.abs().toFixed()), text(side)];
  };

  // The server matches invoices only against a balance on the account's own side (131 debit, 331 credit). For an
  // advance it answers 0 unlinked without looking, so that figure is left out rather than stated as a fact.
  const closing = new Decimal(summary.closingBalance);
  const isAdvance = data.accountCode === '131' ? closing.lessThan(0) : closing.greaterThan(0);

  const rows: string[][] = [
    [text(labels.title)],
    [text(labels.entity), text(data.entity.name)],
    [text(labels.taxCode), text(data.entity.taxCode)],
    [text(labels.address), text(data.entity.address)],
    [text(labels.counterparty), text(data.party.name)],
    [text(labels.taxCode), text(data.party.taxCode)],
    [text(labels.address), text(data.party.address)],
    [text(labels.account), text(input.accountCode)],
    [text(labels.fromDate), text(data.fromDate)],
    [text(labels.asOfDate), text(data.asOfDate)],
    [text(labels.currency), text(currency)],
    [],
    [text(labels.item), text(labels.amount), text(labels.side)],
    balance(labels.openingBalance, summary.openingBalance),
    [text(labels.periodDebit), money(summary.periodDebit), text(labels.debit)],
    [text(labels.periodCredit), money(summary.periodCredit), text(labels.credit)],
    balance(labels.netMovement, summary.netMovement),
    balance(labels.closingBalance, summary.closingBalance),
    [text(labels.openInvoices), money(summary.openInvoiceRemaining)],
    [text(labels.overdue), money(summary.overdueRemaining)],
    ...(isAdvance ? [] : [[text(labels.unlinked), money(summary.unlinkedBalance)]]),
    [],
    [text(labels.aging), text(labels.invoiceCount), text(labels.remaining)],
    ...summary.aging.map((row) => [text(labels.buckets[row.bucket]), String(row.count), money(row.remaining)]),
    [],
    [
      text(labels.invoice),
      text(labels.invoiceDate),
      text(labels.dueDate),
      text(labels.dueDateEstimated),
      text(labels.total),
      text(labels.settled),
      text(labels.remaining),
      text(labels.daysOverdue),
      text(labels.currency),
    ],
    ...(data.openInvoices.length === 0
      ? [[text(labels.noOpenInvoices)]]
      : data.openInvoices.map((invoice) => [
          text([invoice.series, invoice.number].filter(Boolean).join(' / ') || invoice.id.slice(0, 8)),
          text(invoice.date),
          text(invoice.dueDate),
          text(invoice.dueDateEstimated ? labels.yes : labels.no),
          money(invoice.total),
          money(invoice.settled),
          money(invoice.remaining),
          String(statementDaysOverdue(invoice.dueDate, data.asOfDate) ?? ''),
          text(currency),
        ])),
  ];

  // RFC 4180: every record has the same number of fields.
  const lines = rows.map((row) => [...row, ...Array<string>(CSV_COLUMNS - row.length).fill('')].join(','));
  return `${FIXED_ASSETS_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export function partyStatementCsvFilename(options: {
  orgSlug?: string | undefined;
  partyName: string;
  accountCode: string;
  asOfDate: string;
}): string {
  const segments = [
    options.orgSlug ? sanitizeFixedAssetsCsvSegment(options.orgSlug, '') : '',
    'balance-confirmation',
    sanitizeFixedAssetsCsvSegment(options.partyName, 'party', 32),
    sanitizeFixedAssetsCsvSegment(options.accountCode, ''),
    ISO_DATE_RE.test(options.asOfDate) ? options.asOfDate : 'export',
  ].filter(Boolean);
  return sanitizeFixedAssetsCsvFilename(`${segments.join('-')}.csv`);
}

export const downloadPartyStatementCsv = downloadFixedAssetsCsv;
