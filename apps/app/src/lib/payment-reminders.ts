// SPDX-License-Identifier: AGPL-3.0-only
// Display normalization and pure workbench helpers for payment reminders UI (#7014, #7890 Wave 63c, #12110):
// matches the oneLine sanitizer used by modules/finance/src/payment-reminder-mail.ts and keeps stage,
// aging bucket, channel, repeat-guard, transfer-tag, formula-safe CSV export, and decimal total logic
// deterministic and unit-testable.
import { Decimal } from '@ludy/l10n-vn';
import {
  vietnamDate,
  type PaymentReminderCustomer,
  type PaymentReminderDraft,
  type ReminderChannel,
  type ReminderStage,
} from '@ludy/kernel-contract';
import { sanitizeDownloadFilename } from './save-file.ts';

export type ReminderStageFilter = 'all' | ReminderStage;
export type ReminderChannelFilter = 'all' | ReminderChannel;
export type ReminderAgingBucket = '1_30d' | '31_60d' | '61_90d' | 'over_90d';
export type ReminderAgingBucketFilter = 'all' | ReminderAgingBucket;

export const REMINDER_AGING_BUCKETS = ['1_30d', '31_60d', '61_90d', 'over_90d'] as const;
export const REMINDER_REPEAT_GUARD_DAYS = 3;
export const REMINDER_WEEK_DAYS = 7;

export function oneLine(value: string, max = 200): string {
  const flat = value
    .replace(/\p{Cf}+/gu, '')
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function resolveCustomerStage(customer: Pick<PaymentReminderCustomer, 'stage' | 'daysOverdue'>): ReminderStage {
  if (customer.stage) return customer.stage;
  if (customer.daysOverdue < 0) return 'pre_due_3d';
  if (customer.daysOverdue === 0) return 'due';
  return 'overdue';
}

export function resolveDraftStage(draft: Pick<PaymentReminderDraft, 'stage' | 'invoices'>): ReminderStage {
  if (draft.stage) return draft.stage;
  if (draft.invoices.some((inv) => inv.daysOverdue >= 1)) return 'overdue';
  if (draft.invoices.some((inv) => inv.daysOverdue === 0)) return 'due';
  if (draft.invoices.some((inv) => inv.daysOverdue < 0)) return 'pre_due_3d';
  return 'overdue';
}

export function resolveEffectiveChannel(
  draft: Pick<PaymentReminderDraft, 'defaultChannel' | 'zaloAvailable'>,
  chosen: ReminderChannel | undefined,
  isGlobal: boolean = false,
): ReminderChannel {
  if (isGlobal) return 'email';
  const candidate = chosen ?? draft.defaultChannel ?? 'email';
  if (candidate === 'zalo_oa' && draft.zaloAvailable !== true) return 'email';
  return candidate;
}

function parseIsoDayUtc(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  return Date.UTC(year, month - 1, day);
}

export function isRemindedWithinDays(lastReminderAt: string | null | undefined, today: string, windowDays: number): boolean {
  if (!lastReminderAt) return false;
  const sentMs = parseIsoDayUtc(lastReminderAt);
  const todayMs = parseIsoDayUtc(today);
  if (sentMs === null || todayMs === null) return false;
  const diffDays = Math.floor((todayMs - sentMs) / 86_400_000);
  return diffDays >= 0 && diffDays <= windowDays;
}

export function isWithinRepeatGuard(
  lastReminderAt: string | null | undefined,
  today: string,
  guardDays = REMINDER_REPEAT_GUARD_DAYS,
): boolean {
  return isRemindedWithinDays(lastReminderAt, today, guardDays);
}

// Single-invoice drafts with a Wave 63a deterministic `LDY <series>-<number>` transfer tag surface that tag;
// multi-invoice aggregate reminders or drafts without `transferTag` keep the customer-level `LN...` memo.
export function resolveDisplayTransferTag(draft: Pick<PaymentReminderDraft, 'memo' | 'invoices'>): string {
  if (draft.invoices.length === 1) {
    const tag = draft.invoices[0]?.transferTag?.trim();
    if (tag) return tag;
  }
  return draft.memo;
}

export interface ReminderAgingBucketSummary {
  bucket: ReminderAgingBucket;
  count: number;
  total: string;
}

export interface ReminderAgingSummary {
  allOverdueCount: number;
  allOverdueTotal: string;
  buckets: Record<ReminderAgingBucket, ReminderAgingBucketSummary>;
}

export function classifyReminderAgingBucket(
  daysOverdueOrCustomer: number | Pick<PaymentReminderCustomer, 'stage' | 'daysOverdue'> | null | undefined,
): ReminderAgingBucket | null {
  if (daysOverdueOrCustomer === null || daysOverdueOrCustomer === undefined) return null;
  let days: number;
  if (typeof daysOverdueOrCustomer === 'number') {
    days = daysOverdueOrCustomer;
  } else {
    if (resolveCustomerStage(daysOverdueOrCustomer) !== 'overdue') return null;
    days = daysOverdueOrCustomer.daysOverdue;
  }
  if (!Number.isFinite(days) || days <= 0) return null;
  if (days <= 30) return '1_30d';
  if (days <= 60) return '31_60d';
  if (days <= 90) return '61_90d';
  return 'over_90d';
}

export function filterRemindersByAgingBucket(
  customers: readonly PaymentReminderCustomer[],
  bucket: ReminderAgingBucketFilter,
): PaymentReminderCustomer[] {
  if (bucket === 'all') return [...customers];
  return customers.filter((customer) => classifyReminderAgingBucket(customer) === bucket);
}

export function filterReminderCustomers(
  customers: readonly PaymentReminderCustomer[],
  filters: {
    stage: ReminderStageFilter;
    channel: ReminderChannelFilter;
    agingBucket?: ReminderAgingBucketFilter | undefined;
    search: string;
  },
): PaymentReminderCustomer[] {
  const needle = filters.search.trim().toLocaleLowerCase('vi');
  const agingBucket = filters.agingBucket ?? 'all';
  return customers.filter((customer) => {
    if (filters.stage !== 'all' && resolveCustomerStage(customer) !== filters.stage) return false;
    if (agingBucket !== 'all' && classifyReminderAgingBucket(customer) !== agingBucket) return false;
    if (filters.channel === 'email' && customer.email === null) return false;
    if (filters.channel === 'zalo_oa' && customer.zaloAvailable !== true) return false;
    if (needle && !customer.name.toLocaleLowerCase('vi').includes(needle) && !(customer.email ?? '').toLocaleLowerCase('vi').includes(needle)) {
      return false;
    }
    return true;
  });
}

type DecimalInstance = InstanceType<typeof Decimal>;

function parseFiniteDecimal(value: string | null | undefined): DecimalInstance | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = new Decimal(trimmed);
    return parsed.isFinite() ? parsed : null;
  } catch {
    return null;
  }
}

export function sumMoneyStrings(values: readonly string[]): string {
  let total = new Decimal(0);
  for (const value of values) {
    const parsed = parseFiniteDecimal(value);
    if (parsed !== null) total = total.plus(parsed);
  }
  return total.toFixed();
}

export function summarizeReminderAgingBuckets(customers: readonly PaymentReminderCustomer[]): ReminderAgingSummary {
  const counts: Record<ReminderAgingBucket, number> = {
    '1_30d': 0,
    '31_60d': 0,
    '61_90d': 0,
    over_90d: 0,
  };
  const totals: Record<ReminderAgingBucket, DecimalInstance> = {
    '1_30d': new Decimal(0),
    '31_60d': new Decimal(0),
    '61_90d': new Decimal(0),
    over_90d: new Decimal(0),
  };
  let allOverdueCount = 0;
  let allOverdueTotal = new Decimal(0);

  for (const customer of customers) {
    const bucket = classifyReminderAgingBucket(customer);
    if (!bucket) continue;
    counts[bucket] += 1;
    allOverdueCount += 1;
    const amount = parseFiniteDecimal(customer.total);
    if (amount !== null) {
      totals[bucket] = totals[bucket].plus(amount);
      allOverdueTotal = allOverdueTotal.plus(amount);
    }
  }

  return {
    allOverdueCount,
    allOverdueTotal: allOverdueTotal.toFixed(),
    buckets: {
      '1_30d': { bucket: '1_30d', count: counts['1_30d'], total: totals['1_30d'].toFixed() },
      '31_60d': { bucket: '31_60d', count: counts['31_60d'], total: totals['31_60d'].toFixed() },
      '61_90d': { bucket: '61_90d', count: counts['61_90d'], total: totals['61_90d'].toFixed() },
      over_90d: { bucket: 'over_90d', count: counts.over_90d, total: totals.over_90d.toFixed() },
    },
  };
}

export type PaymentReminderExportChannel = ReminderChannel | 'none';
export type PaymentReminderExportStatus = 'ready' | 'repeat_guard';

export function resolveCustomerDefaultChannel(
  customer: Pick<PaymentReminderCustomer, 'email' | 'zaloAvailable'>,
  orgDefaultChannel?: ReminderChannel | undefined,
  isGlobal: boolean = false,
): PaymentReminderExportChannel {
  if (isGlobal) return customer.email !== null ? 'email' : 'none';
  if (orgDefaultChannel === 'zalo_oa' && customer.zaloAvailable === true) return 'zalo_oa';
  if (customer.email !== null) return 'email';
  if (customer.zaloAvailable === true) return 'zalo_oa';
  return 'none';
}

export const PAYMENT_REMINDERS_CSV_UTF8_BOM = '\uFEFF';

const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r]/;
// Leading ASCII whitespace, C0/C1 controls, or Unicode format/invisible chars spreadsheets may strip before evaluating a formula.
const LEADING_FORMULA_MASK_RE = /^[\s\p{Cc}\p{Cf}\u034F\u115F\u1160\u180B-\u180E\u2800\u3164\uFFA0]+/u;
// Strict canonical decimal string (optional leading '-', no leading '+', no scientific notation or formula operators).
const CANONICAL_DECIMAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const CSV_NEEDS_QUOTING_RE = /[",;\t\r\n]/;

export function neutralizeReminderCsvText(raw: string): string {
  if (raw.length === 0) return '';
  const unmasked = raw.replace(LEADING_FORMULA_MASK_RE, '');
  if (
    FORMULA_INJECTION_PREFIX_RE.test(raw) ||
    FORMULA_INJECTION_PREFIX_RE.test(raw.trimStart()) ||
    FORMULA_INJECTION_PREFIX_RE.test(unmasked)
  ) {
    return `'${raw}`;
  }
  return raw;
}

function quoteCsvValue(value: string): string {
  if (CSV_NEEDS_QUOTING_RE.test(value)) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}

export function escapeReminderCsvTextCell(raw: string | null | undefined): string {
  return quoteCsvValue(neutralizeReminderCsvText(raw ?? ''));
}

export function escapeReminderCsvDecimalCell(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed.length === 0) return '';
  if (CANONICAL_DECIMAL_RE.test(trimmed)) {
    return trimmed;
  }
  return escapeReminderCsvTextCell(raw);
}

export interface PaymentRemindersCsvHeaders {
  customerName: string;
  customerId: string;
  email: string;
  stage: string;
  agingBucket: string;
  invoiceCount: string;
  daysOverdue: string;
  overdueAmount: string;
  reminderAndUninvoicedBalance: string;
  currency: string;
  defaultChannel: string;
  lastRemindedDate: string;
  status: string;
}

export interface PaymentRemindersCsvLabels {
  stages: Readonly<Record<ReminderStage, string>>;
  buckets: Readonly<Record<ReminderAgingBucket, string>>;
  channels: Readonly<Record<PaymentReminderExportChannel, string>>;
  statuses: Readonly<Record<PaymentReminderExportStatus, string>>;
}

export interface BuildPaymentRemindersCsvInput {
  customers: readonly PaymentReminderCustomer[];
  currency: string;
  today: string;
  defaultChannel?: ReminderChannel | undefined;
  isGlobal?: boolean | undefined;
  headers: PaymentRemindersCsvHeaders;
  labels?: PaymentRemindersCsvLabels | undefined;
}

function formatLastRemindedDate(raw: string | null | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const parsed = new Date(trimmed);
  if (!Number.isNaN(parsed.getTime())) return vietnamDate(parsed);
  return trimmed;
}

function computeReminderAndUninvoicedBalance(customer: Pick<PaymentReminderCustomer, 'total' | 'other'>): string {
  const totalRaw = typeof customer.total === 'string' ? customer.total : '';
  const totalTrimmed = totalRaw.trim();
  const otherTrimmed = typeof customer.other === 'string' ? customer.other.trim() : '';
  if (CANONICAL_DECIMAL_RE.test(totalTrimmed) && CANONICAL_DECIMAL_RE.test(otherTrimmed)) {
    return sumMoneyStrings([totalTrimmed, otherTrimmed]);
  }
  if (CANONICAL_DECIMAL_RE.test(totalTrimmed) && otherTrimmed === '') {
    return totalTrimmed;
  }
  return totalRaw;
}

export function buildPaymentRemindersCsv(input: BuildPaymentRemindersCsvInput): string {
  const currency = (input.currency || 'VND').trim().toUpperCase() || 'VND';
  const headerCells = [
    input.headers.customerName,
    input.headers.customerId,
    input.headers.email,
    input.headers.stage,
    input.headers.agingBucket,
    input.headers.invoiceCount,
    input.headers.daysOverdue,
    input.headers.overdueAmount,
    input.headers.reminderAndUninvoicedBalance,
    input.headers.currency,
    input.headers.defaultChannel,
    input.headers.lastRemindedDate,
    input.headers.status,
  ];
  const lines: string[] = [headerCells.map(escapeReminderCsvTextCell).join(',')];

  for (const customer of input.customers) {
    const stage = resolveCustomerStage(customer);
    const bucket = classifyReminderAgingBucket(customer);
    const channel = resolveCustomerDefaultChannel(customer, input.defaultChannel, input.isGlobal);
    const status: PaymentReminderExportStatus = isWithinRepeatGuard(customer.lastReminder?.at, input.today)
      ? 'repeat_guard'
      : 'ready';
    const overdueAmount = stage === 'overdue' ? customer.total : '0';
    const reminderAndUninvoicedBalance = computeReminderAndUninvoicedBalance(customer);

    const rowCells = [
      escapeReminderCsvTextCell(customer.name),
      escapeReminderCsvTextCell(customer.partyId),
      escapeReminderCsvTextCell(customer.email ?? ''),
      escapeReminderCsvTextCell(input.labels?.stages[stage] ?? stage),
      escapeReminderCsvTextCell(bucket ? (input.labels?.buckets[bucket] ?? bucket) : ''),
      escapeReminderCsvDecimalCell(Number.isFinite(customer.invoiceCount) ? String(customer.invoiceCount) : ''),
      escapeReminderCsvDecimalCell(Number.isFinite(customer.daysOverdue) ? String(customer.daysOverdue) : ''),
      escapeReminderCsvDecimalCell(overdueAmount),
      escapeReminderCsvDecimalCell(reminderAndUninvoicedBalance),
      escapeReminderCsvTextCell(currency),
      escapeReminderCsvTextCell(input.labels?.channels[channel] ?? channel),
      escapeReminderCsvTextCell(formatLastRemindedDate(customer.lastReminder?.at)),
      escapeReminderCsvTextCell(input.labels?.statuses[status] ?? status),
    ];
    lines.push(rowCells.join(','));
  }

  return `${PAYMENT_REMINDERS_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

const STAGE_SLUG: Record<ReminderStage, string> = {
  pre_due_3d: 'pre-due',
  due: 'due',
  overdue: 'overdue',
};

const BUCKET_SLUG: Record<ReminderAgingBucket, string> = {
  '1_30d': '1-30d',
  '31_60d': '31-60d',
  '61_90d': '61-90d',
  over_90d: '90d-plus',
};

const CHANNEL_SLUG: Record<ReminderChannel, string> = {
  email: 'email',
  zalo_oa: 'zalo-oa',
};

export function paymentRemindersCsvFilename(
  todayIso: string,
  filters: {
    stage?: ReminderStageFilter | undefined;
    agingBucket?: ReminderAgingBucketFilter | undefined;
    channel?: ReminderChannelFilter | undefined;
  } = {},
  orgSlug?: string | undefined,
): string {
  const cleanSlug = (orgSlug ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');
  const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(todayIso) ? todayIso : 'export';
  const suffixes: string[] = [];
  if (filters.stage && filters.stage !== 'all') suffixes.push(STAGE_SLUG[filters.stage]);
  if (filters.agingBucket && filters.agingBucket !== 'all') suffixes.push(BUCKET_SLUG[filters.agingBucket]);
  if (filters.channel && filters.channel !== 'all') suffixes.push(CHANNEL_SLUG[filters.channel]);
  const filterSuffix = suffixes.length > 0 ? `-${suffixes.join('-')}` : '';
  const rawName = `${cleanSlug ? `${cleanSlug}-` : ''}payment-reminders-${safeDate}${filterSuffix}.csv`;
  return sanitizeDownloadFilename(rawName);
}

function revokeObjectUrlSafely(url: string): void {
  if (typeof URL !== 'undefined' && URL !== null && typeof URL.revokeObjectURL === 'function') {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Best-effort cleanup.
    }
  }
}

export function downloadPaymentRemindersCsv(filename: string, csvContent: string): boolean {
  if (
    typeof document === 'undefined' ||
    document === null ||
    typeof document.createElement !== 'function' ||
    !document.body ||
    typeof document.body.appendChild !== 'function' ||
    typeof URL === 'undefined' ||
    URL === null ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return false;
  }

  const safeFilename = sanitizeDownloadFilename(filename);
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  let revokeScheduled = false;
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = safeFilename;
    link.rel = 'noopener noreferrer';
    if (link.style && typeof link.style === 'object') {
      link.style.display = 'none';
    }
    document.body.appendChild(link);
    try {
      link.click();
    } finally {
      try {
        if (typeof link.remove === 'function') {
          link.remove();
        } else if (link.parentNode && typeof link.parentNode.removeChild === 'function') {
          link.parentNode.removeChild(link);
        }
      } catch {
        // Best-effort DOM cleanup.
      }
    }
    return true;
  } finally {
    try {
      if (typeof setTimeout === 'function') {
        setTimeout(() => revokeObjectUrlSafely(url), 10_000);
        revokeScheduled = true;
      }
    } catch {
      // Fall through to immediate revoke below.
    }
    if (!revokeScheduled) {
      revokeObjectUrlSafely(url);
    }
  }
}

export function mapSendStatusToOutcomeState(status: 'queued' | 'sent' | 'suppressed' | 'failed'): 'sent' | 'suppressed' | 'failed' {
  if (status === 'suppressed') return 'suppressed';
  if (status === 'failed') return 'failed';
  return 'sent';
}

export function resolveSendSubject(editedSubject: string, fallbackSubject: string, channel: ReminderChannel): string {
  if (channel === 'zalo_oa') return editedSubject.trim() || fallbackSubject;
  return editedSubject;
}

export type ReminderTextField = 'subject' | 'greeting' | 'lead' | 'closing';

const REMINDER_TEXT_FIELDS: ReadonlySet<string> = new Set<ReminderTextField>(['subject', 'greeting', 'lead', 'closing']);

// Reads the exact invalid field names from a REMINDER_AI_TEXT_INVALID refusal (`data.fields` on oRPC, `details.fields` on DomainError),
// or returns null when the error carries no explicit field list so callers can fall back gracefully (#8256).
export function reminderInvalidFields(error: unknown): ReadonlySet<ReminderTextField> | null {
  const carrier = error as { data?: { fields?: unknown }; details?: { fields?: unknown } } | null | undefined;
  const raw = carrier?.data?.fields ?? carrier?.details?.fields;
  if (!Array.isArray(raw)) return null;
  const fields = new Set<ReminderTextField>();
  for (const item of raw) {
    if (typeof item === 'string' && REMINDER_TEXT_FIELDS.has(item)) fields.add(item as ReminderTextField);
  }
  return fields.size > 0 ? fields : null;
}

// Cap concurrent payment_reminder.draft RPC fetches in the Batch Review sheet so selecting many customers
// does not fan out N simultaneous requests against the backend.
export const PAYMENT_REMINDER_DRAFT_CONCURRENCY = 4;

export function createConcurrencyLimiter(maxConcurrent: number): <T>(task: () => Promise<T>, signal?: AbortSignal) => Promise<T> {
  const limit = Math.max(1, Math.floor(maxConcurrent));
  let active = 0;
  const queue: Array<() => void> = [];

  const wakeNext = () => {
    if (active < limit) {
      const next = queue.shift();
      if (next) next();
    }
  };

  return async function run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    while (active >= limit) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const idx = queue.indexOf(wake);
          if (idx !== -1) queue.splice(idx, 1);
          wakeNext();
          reject(new DOMException('Aborted', 'AbortError'));
        };
        const wake = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        queue.push(wake);
      });
      if (signal?.aborted) {
        wakeNext();
        throw new DOMException('Aborted', 'AbortError');
      }
    }
    active += 1;
    try {
      return await task();
    } finally {
      active -= 1;
      wakeNext();
    }
  };
}
