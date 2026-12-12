// The VAT working screen's period picker (issue #316): a month ("2026-09") or a quarter ("2026-Q3"). The server checks
// the period again (zVatPeriod); these helpers only build it and pick a sensible default.
import { z } from 'zod';
import { vietnamToday } from '@ludy/kernel-contract';
import { fromUnits, isZeroAmount, toUnits } from './decimal.ts';
import { readSearch, type Defined } from './search.ts';
import { normalizeAmount } from './vouchers.ts';

export type PeriodKind = 'month' | 'quarter';

export interface PeriodChoice {
  kind: PeriodKind;
  year: number;
  // 1-12 for a month, 1-4 for a quarter.
  index: number;
}

export function periodKey(choice: PeriodChoice): string {
  return choice.kind === 'month' ? `${choice.year}-${String(choice.index).padStart(2, '0')}` : `${choice.year}-Q${choice.index}`;
}

function vietnamYearMonth(today: Date): { year: number; month: number } {
  const day = vietnamToday(today);
  return { year: Number(day.slice(0, 4)), month: Number(day.slice(5, 7)) };
}

// A return is filed after its period ends, so the default is the month (or quarter) before the one containing today in Vietnam time (#6879).
export function defaultPeriod(kind: PeriodKind, today: Date = new Date()): PeriodChoice {
  const { year, month } = vietnamYearMonth(today);
  if (kind === 'month') return month === 1 ? { kind, year: year - 1, index: 12 } : { kind, year, index: month - 1 };
  const quarter = Math.ceil(month / 3);
  return quarter === 1 ? { kind, year: year - 1, index: 4 } : { kind, year, index: quarter - 1 };
}

// The same period seen as the other kind: a month becomes its quarter, a quarter its first month.
export function switchKind(choice: PeriodChoice, kind: PeriodKind): PeriodChoice {
  if (kind === choice.kind) return choice;
  return kind === 'quarter' ? { kind, year: choice.year, index: Math.ceil(choice.index / 3) } : { kind, year: choice.year, index: (choice.index - 1) * 3 + 1 };
}

// The years offered: this year in Vietnam time and the five before it (a return may be amended for earlier periods).
export function yearOptions(today: Date = new Date()): number[] {
  const { year } = vietnamYearMonth(today);
  return Array.from({ length: 6 }, (_, i) => year - i);
}

// A month or quarter key as the address carries it, read back into a choice (#1513); null for anything else and for a
// year the picker does not offer.
export function periodChoiceOf(key: string, today: Date = new Date()): PeriodChoice | null {
  const match = /^(\d{4})-(?:(\d{2})|Q([1-4]))$/.exec(key);
  if (!match) return null;
  const year = Number(match[1]);
  if (!yearOptions(today).includes(year)) return null;
  if (match[3]) return { kind: 'quarter', year, index: Number(match[3]) };
  const index = Number(match[2]);
  return index >= 1 && index <= 12 ? { kind: 'month', year, index } : null;
}

// ?period= of the VAT and portal list screens (#1513): a month or a quarter, left out for the default one.
const zPeriodSearch = z.object({ period: z.string().refine((key) => periodChoiceOf(key) !== null).optional().catch(undefined) });
export type PeriodSearch = Defined<z.output<typeof zPeriodSearch>>;
export const parsePeriodSearch = (search: Record<string, unknown>): PeriodSearch => readSearch(zPeriodSearch, search);

// The search to write for a picked period: none when it is the default, so the address shows only a choice.
export function periodSearch(key: string, defaultKey: string): PeriodSearch {
  return key === defaultKey ? {} : { period: key };
}

// What the HTKK XML puts in [25] (#692, #917): 0 for the accountant to fill in HTKK, all of [24], or the working's
// suggestion, [24] minus the VAT marked not deductible for want of a non-cash payment.
export const DEDUCT_CHOICES = ['none', 'all', 'suggested'] as const;
export type DeductChoice = (typeof DEDUCT_CHOICES)[number];

export function deductParams(choice: DeductChoice): Record<string, string> {
  if (choice === 'all') return { deductInput: '1' };
  if (choice === 'suggested') return { deduct: 'suggested' };
  return {};
}

// An amount of the return as typed (#1400): whole dong, at most 14 digits, grouped or not; null otherwise. The server
// checks again.
export function wholeDong(text: string): string | null {
  const value = normalizeAmount(text);
  return /^\d{1,14}$/.test(value) ? value.replace(/^0+(?=\d)/, '') : null;
}

// [43] as the form works it out (#1400) when [37], [38], [39a] and [42] are 0, as in the HTKK file: with
// x = [35] - [25] - [22] ([35] rounded half up to the dong), [43] = -x when x < 0, else 0. A prefill the accountant
// corrects to the return as filed.
export function carriedOutOf(v35: string, v25: string, v22: string): string {
  const x = BigInt(roundDong(v35)) - BigInt(v25) - BigInt(v22);
  return x < 0n ? (-x).toString() : '0';
}

// What the strip on top of the screen shows (#3600): the VAT the form works out for the period from [35], [25] and [22] when [37], [38],
// [39a] and [42] are 0 (the same x as carriedOutOf): payable ([40]) when x > 0, else carried forward ([43]) as -x. Whole dong, from decimal strings.
export function vatResultOf(v35: string, v25: string, v22: string): { kind: 'payable' | 'carried'; amount: string } {
  const x = BigInt(roundDong(v35)) - BigInt(v25) - BigInt(v22);
  return x > 0n ? { kind: 'payable', amount: x.toString() } : { kind: 'carried', amount: (-x).toString() };
}

// A decimal amount rounded half up (away from zero) to whole dong, as the HTKK file writes it.
export function roundDong(value: string): string {
  const units = toUnits(value);
  return (units < 0n ? -((-units + 5000n) / 10000n) : (units + 5000n) / 10000n).toString();
}

// The [25] the HTKK file would hold for this choice (#692, #917), to prefill the return as filed (#1400).
export function deductAmount(choice: DeductChoice, vat24: string, suggested25: string): string {
  return choice === 'all' ? roundDong(vat24) : choice === 'suggested' ? roundDong(suggested25) : '0';
}

// Owners and admins mark a VAT return filed or take the mark back (finance.vat.return_mark, #1400); so does a chief
// accountant for the entity, which the report says (filable, #1508). This is the fallback without it.
export function canMarkFiled(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

// Only owners, admins and members mark invoices (finance.vat.payment_mark); viewers only read.
export function canMarkPayment(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin' || role === 'member';
}

// English gloss of the form lines for the English UI (#3600): the official Vietnamese text stays, the gloss goes under it.
export const INDICATOR_GLOSS: Record<string, string> = {
  '23': 'Value of goods and services purchased',
  '24': 'VAT on goods and services purchased',
  '26': 'Sales not subject to VAT',
  '27': 'Sales subject to VAT',
  '28': 'VAT on sales',
  '29': 'Sales at 0%',
  '30': 'Sales at 5%',
  '31': 'VAT on sales at 5%',
  '32': 'Sales at 10% (including 8% reduced)',
  '33': 'VAT on sales at 10% (including 8% reduced)',
  '32a': 'Sales that need no VAT declared or paid',
  '34': 'Total sales',
  '35': 'Total VAT on sales',
};

// Output invoices (main and supplementary) with VAT in the 'other' rate bucket (#8166): no form indicator includes that VAT,
// so the return would under-declare it and the XML export is refused. Keyed on VAT, not on taxable value.
export interface OtherRateInvoice {
  id: string;
  issueDate: string;
  series: string;
  number: string;
  partyName: string;
  rates: Array<{ rate: string; taxable: string; vat: string }>;
  otherRate?: 'khac' | 'unreadable' | undefined;
}

export function otherRateVatInvoices<T extends OtherRateInvoice>(report: { output: { documents: T[] }; supplementary: { documents: T[] } }): T[] {
  return [...report.output.documents, ...report.supplementary.documents].filter((d) => d.rates.some((r) => r.rate === 'other' && !isZeroAmount(r.vat)));
}

export function otherRateVatOf(invoice: OtherRateInvoice): string {
  return fromUnits(invoice.rates.filter((r) => r.rate === 'other').reduce((sum, r) => sum + toUnits(r.vat), 0n));
}
