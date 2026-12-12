// SPDX-License-Identifier: AGPL-3.0-only
// eSign Wave 15 Package BD / Slice 68: Pure overdue VietQR deposit & installment follow-up queue,
// deterministic aging buckets, multi-currency Decimal counterparty rollups, Zalo/SMS copy builders,
// and formula-safe accountant CSV export. Works 100% deterministically with AI off.
import type {
  SignInstallmentPortfolioItem,
  SignRadarDepositItem,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';

type DecimalValue = InstanceType<typeof Decimal>;

export type OverdueAgingBucket = 'overdue_gt_7' | 'overdue_1_7' | 'due_soon_3';
type OverdueFollowupItemKind = 'installment' | 'deposit';
export type OverdueLocale = 'vi' | 'en';

export interface OverdueBankProfile {
  bankName: string;
  bankCode?: string | null | undefined;
  accountNumber: string;
  accountHolder: string;
}

export interface OverdueFollowupItem {
  id: string;
  kind: OverdueFollowupItemKind;
  envelopeId: string;
  envelopeTitle: string;
  label: string;
  counterpartyKey: string;
  counterpartyName: string;
  signerName: string | null;
  signerEmail: string | null;
  amount: string;
  currency: string;
  dueDate: string;
  daysDiff: number;
  daysOverdue: number;
  daysUntilDue: number;
  bucket: OverdueAgingBucket;
  paymentCode: string;
  reminderCount: number;
}

export interface OverdueCurrencyTotal {
  currency: string;
  total: string;
  decimal: DecimalValue;
}

interface OverdueBucketSummary {
  bucket: OverdueAgingBucket;
  count: number;
  totalsByCurrency: readonly OverdueCurrencyTotal[];
}

export interface OverdueCounterpartyGroup {
  key: string;
  name: string;
  signerName: string | null;
  signerEmail: string | null;
  items: readonly OverdueFollowupItem[];
  count: number;
  maxDaysOverdue: number;
  worstBucket: OverdueAgingBucket;
  totalsByCurrency: readonly OverdueCurrencyTotal[];
}

interface OverdueFollowupQueue {
  todayYmd: string;
  items: readonly OverdueFollowupItem[];
  totalsByCurrency: readonly OverdueCurrencyTotal[];
  buckets: Readonly<Record<OverdueAgingBucket, OverdueBucketSummary>>;
  counterparties: readonly OverdueCounterpartyGroup[];
}

interface BuildOverdueFollowupQueueInput {
  installments?: readonly SignInstallmentPortfolioItem[] | null | undefined;
  deposits?: readonly SignRadarDepositItem[] | null | undefined;
  todayYmd: string;
}

export const OVERDUE_CSV_UTF8_BOM = '\uFEFF';

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const FORMULA_INJECTION_PREFIX = /^[=+\-@\t\r\n]/;
const MS_PER_DAY = 86_400_000;

const BUCKET_SEVERITY: Readonly<Record<OverdueAgingBucket, number>> = {
  overdue_gt_7: 3,
  overdue_1_7: 2,
  due_soon_3: 1,
};

function parseYmdUtcMs(ymd: string): number | null {
  const match = YMD_RE.exec(ymd.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  const utcMs = Date.UTC(year, month - 1, day);
  const check = new Date(utcMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return utcMs;
}

/**
 * Exact UTC calendar day difference (`dueDateYmd - todayYmd`).
 * Negative values mean overdue, `0` means due today, positive values mean days remaining.
 */
export function diffYmdDays(dueDateYmd: string, todayYmd: string): number | null {
  const dueMs = parseYmdUtcMs(dueDateYmd);
  const todayMs = parseYmdUtcMs(todayYmd);
  if (dueMs === null || todayMs === null) return null;
  return Math.round((dueMs - todayMs) / MS_PER_DAY);
}

function classifyAgingBucket(daysDiff: number): OverdueAgingBucket | null {
  if (daysDiff <= -8) return 'overdue_gt_7';
  if (daysDiff <= -1) return 'overdue_1_7';
  if (daysDiff <= 3) return 'due_soon_3';
  return null;
}

function parseDecimalSafe(raw: string | null | undefined): DecimalValue | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const dec = new Decimal(trimmed);
    if (!dec.isFinite()) return null;
    return dec;
  } catch {
    return null;
  }
}

function normalizeCurrency(raw: string | null | undefined): string {
  const cleaned = raw?.trim().toUpperCase();
  return cleaned && cleaned.length > 0 ? cleaned : 'VND';
}

function canonicalAmountString(dec: DecimalValue, currency: string): string {
  if (currency === 'VND' && dec.isInteger()) {
    return dec.toFixed(0);
  }
  if (dec.decimalPlaces() <= 2 && currency !== 'VND') {
    return dec.toFixed(2);
  }
  return dec.toFixed();
}

export function formatOverdueMoney(
  rawAmount: string | DecimalValue,
  currency: string,
  locale: OverdueLocale,
): string {
  const normCurrency = normalizeCurrency(currency);
  const dec = typeof rawAmount === 'string' ? parseDecimalSafe(rawAmount) : rawAmount;
  if (!dec) {
    return `${String(rawAmount)} ${normCurrency}`;
  }
  const fixed = canonicalAmountString(dec, normCurrency);
  const sign = fixed.startsWith('-') ? '-' : '';
  const unsigned = sign ? fixed.slice(1) : fixed;
  const [intPart = '0', fracPart] = unsigned.split('.');
  const groupSep = locale === 'en' ? ',' : '.';
  const decSep = locale === 'en' ? '.' : ',';
  const groupedInt = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, groupSep);
  const formatted =
    fracPart !== undefined ? `${sign}${groupedInt}${decSep}${fracPart}` : `${sign}${groupedInt}`;
  return `${formatted} ${normCurrency}`;
}

export function formatYmdDisplay(ymd: string): string {
  const match = YMD_RE.exec(ymd.trim());
  if (!match) return ymd.trim();
  const [, year, month, day] = match;
  if (!year || !month || !day) return ymd.trim();
  return `${day}/${month}/${year}`;
}

function firstNonEmpty(...candidates: ReadonlyArray<string | null | undefined>): string {
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed && trimmed.length > 0) return trimmed;
  }
  return '';
}

function normalizeCounterpartyKey(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

function sumItemsByCurrency(items: readonly OverdueFollowupItem[]): OverdueCurrencyTotal[] {
  const map = new Map<string, DecimalValue>();
  for (const item of items) {
    const dec = parseDecimalSafe(item.amount);
    if (!dec) continue;
    const prev = map.get(item.currency) ?? new Decimal(0);
    map.set(item.currency, prev.plus(dec));
  }

  return Array.from(map.entries())
    .sort(([a], [b]) => {
      if (a === b) return 0;
      if (a === 'VND') return -1;
      if (b === 'VND') return 1;
      return a.localeCompare(b);
    })
    .map(([currency, decimal]) => ({
      currency,
      decimal,
      total: canonicalAmountString(decimal, currency),
    }));
}

function addDaysToYmd(todayYmd: string, deltaDays: number): string {
  const todayMs = parseYmdUtcMs(todayYmd);
  if (todayMs === null) return '';
  const target = new Date(todayMs + deltaDays * MS_PER_DAY);
  const y = String(target.getUTCFullYear()).padStart(4, '0');
  const m = String(target.getUTCMonth() + 1).padStart(2, '0');
  const d = String(target.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function compareItemsByUrgency(a: OverdueFollowupItem, b: OverdueFollowupItem): number {
  if (a.daysDiff !== b.daysDiff) return a.daysDiff - b.daysDiff;
  const aDec = parseDecimalSafe(a.amount)?.abs() ?? new Decimal(0);
  const bDec = parseDecimalSafe(b.amount)?.abs() ?? new Decimal(0);
  const cmpAmt = bDec.comparedTo(aDec);
  if (cmpAmt !== 0) return cmpAmt;
  const cmpTitle = a.envelopeTitle.localeCompare(b.envelopeTitle);
  if (cmpTitle !== 0) return cmpTitle;
  return a.id.localeCompare(b.id);
}

export function buildOverdueFollowupQueue(
  input: BuildOverdueFollowupQueueInput,
): OverdueFollowupQueue {
  const todayYmd = input.todayYmd.trim();
  const installments = input.installments ?? [];
  const deposits = input.deposits ?? [];

  const seenIds = new Set<string>();
  const seenEnvelopeMemo = new Set<string>();
  const items: OverdueFollowupItem[] = [];

  for (const inst of installments) {
    if (
      inst.status === 'paid' ||
      inst.status === 'waived' ||
      inst.bucket === 'paid' ||
      inst.bucket === 'waived'
    ) {
      continue;
    }
    if (
      inst.envelopeStatus === 'voided' ||
      inst.envelopeStatus === 'declined' ||
      inst.envelopeStatus === 'expired'
    ) {
      continue;
    }
    if (!inst.dueDate) continue;
    const daysDiff = diffYmdDays(inst.dueDate, todayYmd);
    if (daysDiff === null) continue;
    const bucket = classifyAgingBucket(daysDiff);
    if (!bucket) continue;

    const amountDec = parseDecimalSafe(inst.amount);
    if (!amountDec) continue;

    const paymentCode = inst.paymentCode.trim();
    const memoKey = `${inst.envelopeId}::${paymentCode.toUpperCase()}`;
    if (seenIds.has(inst.id)) continue;
    if (paymentCode.length > 0 && seenEnvelopeMemo.has(memoKey)) continue;
    seenIds.add(inst.id);
    if (paymentCode.length > 0) seenEnvelopeMemo.add(memoKey);

    const currency = normalizeCurrency(inst.currency);
    const signerName = inst.signerName?.trim() || null;
    const signerEmail = inst.signerEmail?.trim() || null;
    const counterpartyName = firstNonEmpty(signerName, signerEmail, inst.envelopeTitle) || '-';
    const counterpartyKey = normalizeCounterpartyKey(counterpartyName);

    items.push({
      id: inst.id,
      kind: 'installment',
      envelopeId: inst.envelopeId,
      envelopeTitle: inst.envelopeTitle.trim(),
      label: `#${String(inst.seq)} - ${inst.label.trim()}`,
      counterpartyKey,
      counterpartyName,
      signerName,
      signerEmail,
      amount: canonicalAmountString(amountDec, currency),
      currency,
      dueDate: inst.dueDate.trim(),
      daysDiff,
      daysOverdue: daysDiff < 0 ? -daysDiff : 0,
      daysUntilDue: daysDiff > 0 ? daysDiff : 0,
      bucket,
      paymentCode,
      reminderCount: inst.reminderCount,
    });
  }

  for (const dep of deposits) {
    const dueDateRaw = dep.dueDate?.trim() || null;
    let daysDiff: number | null = dueDateRaw ? diffYmdDays(dueDateRaw, todayYmd) : null;
    if (
      daysDiff === null &&
      typeof dep.daysUntilDue === 'number' &&
      Number.isFinite(dep.daysUntilDue)
    ) {
      daysDiff = Math.trunc(dep.daysUntilDue);
    }
    if (daysDiff === null) continue;
    const bucket = classifyAgingBucket(daysDiff);
    if (!bucket) continue;

    const amountDec = parseDecimalSafe(dep.amount);
    if (!amountDec) continue;

    const memoToken = dep.memoToken.trim();
    const depositId = `deposit:${dep.envelopeId}:${memoToken || dueDateRaw || 'default'}`;
    const memoKey = `${dep.envelopeId}::${memoToken.toUpperCase()}`;
    if (seenIds.has(depositId)) continue;
    if (memoToken.length > 0 && seenEnvelopeMemo.has(memoKey)) continue;
    seenIds.add(depositId);
    if (memoToken.length > 0) seenEnvelopeMemo.add(memoKey);

    const currency = normalizeCurrency(dep.currency);
    const signerName = dep.signerName?.trim() || null;
    const title = dep.title.trim();
    const counterpartyName = firstNonEmpty(signerName, title) || '-';
    const counterpartyKey = normalizeCounterpartyKey(counterpartyName);
    const resolvedDueDate = dueDateRaw || addDaysToYmd(todayYmd, daysDiff);

    items.push({
      id: depositId,
      kind: 'deposit',
      envelopeId: dep.envelopeId,
      envelopeTitle: title,
      label: 'VietQR',
      counterpartyKey,
      counterpartyName,
      signerName,
      signerEmail: null,
      amount: canonicalAmountString(amountDec, currency),
      currency,
      dueDate: resolvedDueDate,
      daysDiff,
      daysOverdue: daysDiff < 0 ? -daysDiff : 0,
      daysUntilDue: daysDiff > 0 ? daysDiff : 0,
      bucket,
      paymentCode: memoToken,
      reminderCount: dep.signerNoticeAt ? 1 : 0,
    });
  }

  items.sort(compareItemsByUrgency);

  const bucketGroups: Record<OverdueAgingBucket, OverdueFollowupItem[]> = {
    overdue_gt_7: [],
    overdue_1_7: [],
    due_soon_3: [],
  };
  for (const item of items) {
    bucketGroups[item.bucket].push(item);
  }

  const buckets: Record<OverdueAgingBucket, OverdueBucketSummary> = {
    overdue_gt_7: {
      bucket: 'overdue_gt_7',
      count: bucketGroups.overdue_gt_7.length,
      totalsByCurrency: sumItemsByCurrency(bucketGroups.overdue_gt_7),
    },
    overdue_1_7: {
      bucket: 'overdue_1_7',
      count: bucketGroups.overdue_1_7.length,
      totalsByCurrency: sumItemsByCurrency(bucketGroups.overdue_1_7),
    },
    due_soon_3: {
      bucket: 'due_soon_3',
      count: bucketGroups.due_soon_3.length,
      totalsByCurrency: sumItemsByCurrency(bucketGroups.due_soon_3),
    },
  };

  const counterpartyMap = new Map<string, OverdueFollowupItem[]>();
  for (const item of items) {
    const existing = counterpartyMap.get(item.counterpartyKey);
    if (existing) {
      existing.push(item);
    } else {
      counterpartyMap.set(item.counterpartyKey, [item]);
    }
  }

  const counterparties: OverdueCounterpartyGroup[] = Array.from(counterpartyMap.entries())
    .map(([key, groupItems]) => {
      const first = groupItems[0];
      const maxDaysOverdue = groupItems.reduce(
        (acc, row) => (row.daysOverdue > acc ? row.daysOverdue : acc),
        0,
      );
      const worstBucket = groupItems.reduce<OverdueAgingBucket>(
        (acc, row) => (BUCKET_SEVERITY[row.bucket] > BUCKET_SEVERITY[acc] ? row.bucket : acc),
        'due_soon_3',
      );
      const signerName = groupItems.find((row) => row.signerName)?.signerName ?? null;
      const signerEmail = groupItems.find((row) => row.signerEmail)?.signerEmail ?? null;
      return {
        key,
        name: first?.counterpartyName ?? key,
        signerName,
        signerEmail,
        items: groupItems,
        count: groupItems.length,
        maxDaysOverdue,
        worstBucket,
        totalsByCurrency: sumItemsByCurrency(groupItems),
      };
    })
    .sort((a, b) => {
      if (a.maxDaysOverdue !== b.maxDaysOverdue) return b.maxDaysOverdue - a.maxDaysOverdue;
      if (a.count !== b.count) return b.count - a.count;
      return a.name.localeCompare(b.name);
    });

  return {
    todayYmd,
    items,
    totalsByCurrency: sumItemsByCurrency(items),
    buckets,
    counterparties,
  };
}

function hasBankDetails(bank: OverdueBankProfile | null | undefined): bank is OverdueBankProfile {
  return Boolean(bank && bank.bankName.trim().length > 0 && bank.accountNumber.trim().length > 0);
}

function formatItemKindPhrase(item: OverdueFollowupItem, locale: OverdueLocale): string {
  if (item.kind === 'deposit') {
    return locale === 'en' ? 'VietQR deposit' : 'khoản đặt cọc VietQR';
  }
  return locale === 'en' ? `installment ${item.label}` : `đợt thanh toán ${item.label}`;
}

function formatUrgencyPhrase(item: OverdueFollowupItem, locale: OverdueLocale): string {
  const dueDisplay = formatYmdDisplay(item.dueDate);
  const dueSuffixEn = dueDisplay ? ` (due ${dueDisplay})` : '';
  const dueParen = dueDisplay ? ` (${dueDisplay})` : '';
  const dueSuffixVi = dueDisplay ? ` (hạn ${dueDisplay})` : '';
  if (locale === 'en') {
    if (item.daysOverdue > 0) {
      return `is ${String(item.daysOverdue)} day(s) overdue${dueSuffixEn}`;
    }
    if (item.daysDiff === 0) {
      return `is due today${dueParen}`;
    }
    return `is due in ${String(item.daysUntilDue)} day(s)${dueParen}`;
  }
  if (item.daysOverdue > 0) {
    return `đã quá hạn ${String(item.daysOverdue)} ngày${dueSuffixVi}`;
  }
  if (item.daysDiff === 0) {
    return `đến hạn hôm nay${dueParen}`;
  }
  return `sắp đến hạn sau ${String(item.daysUntilDue)} ngày${dueParen}`;
}

function resolveReminderRecipient(
  signerName: string | null,
  counterpartyName: string,
  envelopeTitle?: string,
): string {
  const explicit = signerName?.trim();
  if (explicit && explicit !== '-') return explicit;
  const fallback = counterpartyName.trim();
  if (!fallback || fallback === '-') return '';
  if (envelopeTitle && fallback === envelopeTitle.trim()) return '';
  return fallback;
}

export function buildZaloPaymentReminderText(
  item: OverdueFollowupItem,
  bankProfile: OverdueBankProfile | null | undefined,
  locale: OverdueLocale,
): string {
  const recipient = resolveReminderRecipient(
    item.signerName,
    item.counterpartyName,
    item.envelopeTitle,
  );
  const amountText = formatOverdueMoney(item.amount, item.currency, locale);
  const kindPhrase = formatItemKindPhrase(item, locale);
  const urgencyPhrase = formatUrgencyPhrase(item, locale);

  if (locale === 'en') {
    const lines = [
      recipient ? `Hello ${recipient},` : 'Hello,',
      '',
      `Polite reminder: ${kindPhrase} for "${item.envelopeTitle}" ${urgencyPhrase}.`,
      `Amount: ${amountText}.`,
      ...(hasBankDetails(bankProfile)
        ? [
            `VietQR bank account: ${bankProfile.bankName.trim()} - Acc ${bankProfile.accountNumber.trim()}${
              bankProfile.accountHolder.trim() ? ` - ${bankProfile.accountHolder.trim()}` : ''
            }.`,
          ]
        : []),
      ...(item.paymentCode ? [`Transfer memo: ${item.paymentCode}.`] : []),
      '',
      'If you have already completed this transfer, please disregard this message. Thank you!',
    ];
    return lines.join('\n');
  }

  const lines = [
    recipient ? `Chào anh/chị ${recipient},` : 'Chào anh/chị,',
    '',
    `Xin phép nhắc thanh toán ${kindPhrase} theo hợp đồng "${item.envelopeTitle}" ${urgencyPhrase}.`,
    `Số tiền: ${amountText}.`,
    ...(hasBankDetails(bankProfile)
      ? [
          `Thông tin chuyển khoản VietQR: ${bankProfile.bankName.trim()} - STK ${bankProfile.accountNumber.trim()}${
            bankProfile.accountHolder.trim() ? ` - Chủ TK ${bankProfile.accountHolder.trim()}` : ''
          }.`,
        ]
      : []),
    ...(item.paymentCode ? [`Nội dung chuyển khoản: ${item.paymentCode}.`] : []),
    '',
    'Nếu anh/chị đã chuyển khoản, vui lòng bỏ qua tin nhắn này. Xin cảm ơn!',
  ];
  return lines.join('\n');
}

export function buildSmsPaymentReminderText(
  item: OverdueFollowupItem,
  bankProfile: OverdueBankProfile | null | undefined,
  locale: OverdueLocale,
): string {
  const recipient = resolveReminderRecipient(
    item.signerName,
    item.counterpartyName,
    item.envelopeTitle,
  );
  const amountText = formatOverdueMoney(item.amount, item.currency, locale);
  const dueDisplay = formatYmdDisplay(item.dueDate);

  if (locale === 'en') {
    const statusText =
      item.daysOverdue > 0
        ? `${String(item.daysOverdue)}d overdue${dueDisplay ? ` (due ${dueDisplay})` : ''}`
        : item.daysDiff === 0
          ? `due today${dueDisplay ? ` (${dueDisplay})` : ''}`
          : dueDisplay
            ? `due ${dueDisplay}`
            : `due in ${String(item.daysUntilDue)}d`;
    const parts = [
      recipient ? `Payment reminder (${recipient}):` : 'Payment reminder:',
      `"${item.envelopeTitle}" ${statusText}, amount ${amountText}.`,
    ];
    if (hasBankDetails(bankProfile)) {
      const holder = bankProfile.accountHolder.trim();
      parts.push(
        `Bank: ${bankProfile.bankName.trim()} Acc ${bankProfile.accountNumber.trim()}${holder ? ` (${holder})` : ''}.`,
      );
    }
    if (item.paymentCode) {
      parts.push(`Memo: ${item.paymentCode}.`);
    }
    parts.push('Thank you!');
    return parts.join(' ');
  }

  const statusText =
    item.daysOverdue > 0
      ? `quá hạn ${String(item.daysOverdue)} ngày${dueDisplay ? ` (hạn ${dueDisplay})` : ''}`
      : item.daysDiff === 0
        ? `hạn hôm nay${dueDisplay ? ` (${dueDisplay})` : ''}`
        : dueDisplay
          ? `hạn ${dueDisplay}`
          : `còn ${String(item.daysUntilDue)} ngày`;
  const parts = [
    recipient ? `Nhắc thanh toán (${recipient}):` : 'Nhắc thanh toán:',
    `HĐ "${item.envelopeTitle}" ${statusText}, số tiền ${amountText}.`,
  ];
  if (hasBankDetails(bankProfile)) {
    const holder = bankProfile.accountHolder.trim();
    parts.push(
      `CK: ${bankProfile.bankName.trim()} STK ${bankProfile.accountNumber.trim()}${holder ? ` (${holder})` : ''}.`,
    );
  }
  if (item.paymentCode) {
    parts.push(`ND: ${item.paymentCode}.`);
  }
  parts.push('Xin cảm ơn!');
  return parts.join(' ');
}

export function buildCounterpartyConsolidatedZaloReminder(
  group: OverdueCounterpartyGroup,
  bankProfile: OverdueBankProfile | null | undefined,
  locale: OverdueLocale,
): string {
  const firstTitle = group.items.length === 1 ? group.items[0]?.envelopeTitle : undefined;
  const recipient = resolveReminderRecipient(group.signerName, group.name, firstTitle);
  const totalSummary = group.totalsByCurrency
    .map((entry) => formatOverdueMoney(entry.decimal, entry.currency, locale))
    .join(' + ');

  if (locale === 'en') {
    const itemLines = group.items.map((item, idx) => {
      const amountText = formatOverdueMoney(item.amount, item.currency, 'en');
      const kindText = item.kind === 'deposit' ? 'VietQR deposit' : item.label;
      const urgency = formatUrgencyPhrase(item, 'en');
      const memoPart = item.paymentCode ? ` | Memo: ${item.paymentCode}` : '';
      return `${String(idx + 1)}. "${item.envelopeTitle}" (${kindText}) - ${amountText}, ${urgency}${memoPart}`;
    });
    const lines = [
      recipient ? `Hello ${recipient},` : 'Hello,',
      '',
      `Polite summary of ${String(group.items.length)} VietQR payment item(s) requiring attention:`,
      ...itemLines,
      '',
      `Total due: ${totalSummary}.`,
      ...(hasBankDetails(bankProfile)
        ? [
            `VietQR bank account: ${bankProfile.bankName.trim()} - Acc ${bankProfile.accountNumber.trim()}${
              bankProfile.accountHolder.trim() ? ` - ${bankProfile.accountHolder.trim()}` : ''
            }.`,
          ]
        : []),
      '',
      'If you have already completed these transfers, please disregard this message. Thank you!',
    ];
    return lines.join('\n');
  }

  const itemLines = group.items.map((item, idx) => {
    const amountText = formatOverdueMoney(item.amount, item.currency, 'vi');
    const kindText = item.kind === 'deposit' ? 'Đặt cọc VietQR' : item.label;
    const urgency = formatUrgencyPhrase(item, 'vi');
    const memoPart = item.paymentCode ? ` | ND: ${item.paymentCode}` : '';
    return `${String(idx + 1)}. "${item.envelopeTitle}" (${kindText}) - ${amountText}, ${urgency}${memoPart}`;
  });

  const lines = [
    recipient ? `Chào anh/chị ${recipient},` : 'Chào anh/chị,',
    '',
    `Xin phép tổng hợp ${String(group.items.length)} khoản thanh toán VietQR cần xử lý:`,
    ...itemLines,
    '',
    `Tổng cộng cần thanh toán: ${totalSummary}.`,
    ...(hasBankDetails(bankProfile)
      ? [
          `Thông tin chuyển khoản VietQR: ${bankProfile.bankName.trim()} - STK ${bankProfile.accountNumber.trim()}${
            bankProfile.accountHolder.trim() ? ` - Chủ TK ${bankProfile.accountHolder.trim()}` : ''
          }.`,
        ]
      : []),
    '',
    'Nếu anh/chị đã chuyển khoản, vui lòng bỏ qua tin nhắn này. Xin cảm ơn!',
  ];
  return lines.join('\n');
}

export function sanitizeOverdueCsvCell(raw: string): string {
  const needsNeutralize =
    FORMULA_INJECTION_PREFIX.test(raw) || FORMULA_INJECTION_PREFIX.test(raw.trimStart());
  const safe = needsNeutralize ? `'${raw}` : raw;
  if (safe.includes(',') || safe.includes('"') || safe.includes('\n') || safe.includes('\r')) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

function localizedBucketCsvLabel(bucket: OverdueAgingBucket, locale: OverdueLocale): string {
  if (locale === 'en') {
    switch (bucket) {
      case 'overdue_gt_7':
        return 'Overdue > 7d';
      case 'overdue_1_7':
        return 'Overdue 1-7d';
      case 'due_soon_3':
        return 'Due <= 3d';
    }
  }
  switch (bucket) {
    case 'overdue_gt_7':
      return 'Quá hạn > 7 ngày';
    case 'overdue_1_7':
      return 'Quá hạn 1-7 ngày';
    case 'due_soon_3':
      return 'Đến hạn <= 3 ngày';
  }
}

export function buildOverdueFollowupCsv(
  items: readonly OverdueFollowupItem[],
  locale: OverdueLocale,
): string {
  const headers =
    locale === 'en'
      ? [
          'Type',
          'Contract',
          'Counterparty',
          'Item',
          'Amount',
          'Currency',
          'Due date',
          'Aging bucket',
          'Days overdue',
          'Transfer memo',
          'Reminders',
        ]
      : [
          'Loại',
          'Hợp đồng',
          'Đối tác',
          'Đợt / Khoản',
          'Số tiền',
          'Tiền tệ',
          'Ngày đến hạn',
          'Nhóm quá hạn',
          'Số ngày quá hạn',
          'Mã chuyển khoản',
          'Số lần nhắc',
        ];

  const lines: string[] = [headers.map(sanitizeOverdueCsvCell).join(',')];

  for (const item of items) {
    const kindLabel =
      item.kind === 'deposit'
        ? locale === 'en'
          ? 'Deposit'
          : 'Đặt cọc'
        : locale === 'en'
          ? 'Installment'
          : 'Đợt thanh toán';
    const row = [
      kindLabel,
      item.envelopeTitle,
      item.counterpartyName,
      item.kind === 'deposit' ? kindLabel : item.label,
      item.amount,
      item.currency,
      item.dueDate,
      localizedBucketCsvLabel(item.bucket, locale),
      String(item.daysOverdue),
      item.paymentCode,
      String(item.reminderCount),
    ];
    lines.push(row.map(sanitizeOverdueCsvCell).join(','));
  }

  return `${OVERDUE_CSV_UTF8_BOM}${lines.join('\r\n')}`;
}

export function overdueFollowupCsvFilename(todayYmd?: string): string {
  const safeDate = todayYmd && YMD_RE.test(todayYmd.trim()) ? todayYmd.trim() : 'export';
  return `ludy-sign-overdue-followup-${safeDate}.csv`;
}

export function downloadOverdueFollowupCsv(filename: string, csvContent: string): void {
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
