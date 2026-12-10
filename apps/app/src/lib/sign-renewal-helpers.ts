// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for eSign Slice 32 (#7853): smart renewal dates (+1d effective, +6m/+12m/+24m),
// installment schedule date shifting with decimal.js arithmetic, and deterministic 3-point change summary.
import { Decimal } from '@ludy/l10n-vn';
import type {
  SignEnvelopeInstallmentRecordContract,
  SignFollowupChangeSummaryItem,
  SignFollowupRelationshipKind,
  SignInstallmentDraftItemInput,
} from '@ludy/kernel-contract';

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MS_PER_DAY = 86_400_000;

export const RENEWAL_DURATION_MONTHS = [6, 12, 24] as const;
export type RenewalDurationMonths = (typeof RENEWAL_DURATION_MONTHS)[number];

export function isIsoDateString(value: string | null | undefined): value is string {
  if (!value) return false;
  const m = ISO_DATE_RE.exec(value.trim());
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

function parseUtcDate(iso: string): Date {
  const m = ISO_DATE_RE.exec(iso.trim());
  if (!m) {
    throw new Error(`Invalid ISO date: ${iso}`);
  }
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
}

function formatUtcDate(date: Date): string {
  const y = String(date.getUTCFullYear()).padStart(4, '0');
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function addDaysIso(isoDate: string, days: number): string {
  if (!isIsoDateString(isoDate)) return isoDate;
  const dt = parseUtcDate(isoDate);
  dt.setUTCDate(dt.getUTCDate() + Math.trunc(days));
  return formatUtcDate(dt);
}

export function addMonthsIso(isoDate: string, months: number): string {
  if (!isIsoDateString(isoDate)) return isoDate;
  const m = ISO_DATE_RE.exec(isoDate.trim())!;
  const year = Number(m[1]);
  const monthIdx = Number(m[2]) - 1 + Math.trunc(months);
  const day = Number(m[3]);
  const targetFirst = new Date(Date.UTC(year, monthIdx, 1));
  const targetYear = targetFirst.getUTCFullYear();
  const targetMonth = targetFirst.getUTCMonth();
  const daysInMonth = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const clampedDay = Math.min(day, daysInMonth);
  return formatUtcDate(new Date(Date.UTC(targetYear, targetMonth, clampedDay)));
}

function diffDaysIso(fromIso: string, toIso: string): number {
  if (!isIsoDateString(fromIso) || !isIsoDateString(toIso)) return 0;
  return Math.round((parseUtcDate(toIso).getTime() - parseUtcDate(fromIso).getTime()) / MS_PER_DAY);
}

export function computeSmartRenewalDates(params: {
  parentExpiryDate?: string | null | undefined;
  todayIso: string;
  relationshipKind: SignFollowupRelationshipKind;
  durationMonths?: RenewalDurationMonths;
}): { effectiveDate: string; newExpiryDate: string } {
  const { parentExpiryDate, todayIso, relationshipKind, durationMonths = 12 } = params;
  if (relationshipKind === 'termination') {
    return {
      effectiveDate: isIsoDateString(todayIso) ? todayIso : '',
      newExpiryDate: '',
    };
  }
  const effectiveDate = isIsoDateString(parentExpiryDate)
    ? addDaysIso(parentExpiryDate, 1)
    : todayIso;
  const newExpiryDate = isIsoDateString(effectiveDate)
    ? addMonthsIso(effectiveDate, durationMonths)
    : '';
  return { effectiveDate, newExpiryDate };
}

export function formatDecimalMoneyDisplay(
  value: string | null | undefined,
  currency: string | null | undefined = 'VND',
): string | null {
  const raw = (value ?? '').trim();
  if (!raw) return null;
  let dec: InstanceType<typeof Decimal>;
  try {
    dec = new Decimal(raw);
  } catch {
    return null;
  }
  if (!dec.isFinite() || dec.isNegative()) return null;
  const cur = (currency ?? 'VND').trim().toUpperCase() === 'USD' ? 'USD' : 'VND';
  const fixed = cur === 'VND' ? dec.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0) : dec.toFixed();
  const [intPart, decPart] = fixed.split('.');
  const sep = cur === 'USD' ? ',' : '.';
  const grouped = (intPart ?? '0').replace(/\B(?=(\d{3})+(?!\d))/g, sep);
  if (decPart && cur === 'USD') {
    return `${grouped}.${decPart} ${cur}`;
  }
  return `${grouped} ${cur}`;
}

export function sumInstallmentAmountsDecimal(items: ReadonlyArray<{ amount: string }>): string {
  let total = new Decimal(0);
  for (const item of items) {
    try {
      const dec = new Decimal(item.amount);
      if (dec.isFinite() && dec.isPositive()) {
        total = total.plus(dec);
      }
    } catch {
      // Skip malformed amount defensively.
    }
  }
  return total.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0);
}

export function shiftInstallmentsForRenewal(
  items: readonly SignEnvelopeInstallmentRecordContract[],
  options: {
    parentEffectiveDate?: string | null | undefined;
    parentExpiryDate?: string | null | undefined;
    newEffectiveDate: string;
  },
): SignInstallmentDraftItemInput[] {
  if (items.length === 0) return [];
  const firstDueDate = items.find((item) => isIsoDateString(item.dueDate))?.dueDate ?? null;
  const anchor = isIsoDateString(options.parentEffectiveDate)
    ? options.parentEffectiveDate
    : isIsoDateString(options.parentExpiryDate)
      ? options.parentExpiryDate
      : firstDueDate;

  const deltaDays =
    anchor && isIsoDateString(options.newEffectiveDate)
      ? diffDaysIso(anchor, options.newEffectiveDate)
      : 0;

  return items.map((item) => {
    let normalizedAmount = '0';
    try {
      normalizedAmount = new Decimal(item.amount).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0);
    } catch {
      normalizedAmount = '0';
    }
    const shiftedDueDate =
      item.dueDate && isIsoDateString(item.dueDate)
        ? addDaysIso(item.dueDate, deltaDays)
        : null;
    return {
      label: item.label.trim() || `Dot ${item.seq}`,
      amount: normalizedAmount,
      ...(item.percent !== null ? { percent: item.percent } : {}),
      ...(shiftedDueDate !== null ? { dueDate: shiftedDueDate } : {}),
      ...(item.dueTrigger !== null ? { dueTrigger: item.dueTrigger } : {}),
    };
  });
}

export function buildClientDeterministicChangeSummary(params: {
  locale: 'vi' | 'en';
  relationshipKind: SignFollowupRelationshipKind;
  parentExpiryDate?: string | null | undefined;
  effectiveDate: string;
  newExpiryDate: string;
  parentContractValue?: string | null | undefined;
  parentCurrency?: string | null | undefined;
  proposedContractValue?: string | null | undefined;
  proposedCurrency?: string | null | undefined;
  installmentCount: number;
  carryoverInstallments: boolean;
}): SignFollowupChangeSummaryItem[] {
  const isEn = params.locale === 'en';

  const parentTerm = isIsoDateString(params.parentExpiryDate)
    ? isEn
      ? `Expires ${params.parentExpiryDate}`
      : `Hết hạn ${params.parentExpiryDate}`
    : isEn
      ? 'Per parent contract'
      : 'Theo hợp đồng gốc';

  let proposedTerm: string;
  if (params.relationshipKind === 'termination') {
    proposedTerm = isIsoDateString(params.effectiveDate)
      ? isEn
        ? `Terminates ${params.effectiveDate}`
        : `Chấm dứt từ ${params.effectiveDate}`
      : isEn
        ? 'Contract termination'
        : 'Chấm dứt hợp đồng';
  } else if (isIsoDateString(params.effectiveDate) && isIsoDateString(params.newExpiryDate)) {
    proposedTerm = `${params.effectiveDate} -> ${params.newExpiryDate}`;
  } else if (isIsoDateString(params.newExpiryDate)) {
    proposedTerm = isEn ? `New expiry ${params.newExpiryDate}` : `Hết hạn mới ${params.newExpiryDate}`;
  } else if (isIsoDateString(params.effectiveDate)) {
    proposedTerm = isEn ? `Effective ${params.effectiveDate}` : `Hiệu lực từ ${params.effectiveDate}`;
  } else {
    proposedTerm = isEn ? 'Per addendum terms' : 'Theo nội dung phụ lục';
  }

  const parentMoney = formatDecimalMoneyDisplay(params.parentContractValue, params.parentCurrency);
  const nextMoney = formatDecimalMoneyDisplay(
    params.proposedContractValue || params.parentContractValue,
    params.proposedCurrency || params.parentCurrency,
  );
  const installmentSuffix =
    params.installmentCount > 0 && params.carryoverInstallments
      ? isEn
        ? ` (${params.installmentCount} carried-over installments)`
        : ` (${params.installmentCount} đợt thanh toán sao chép)`
      : '';

  const beforeValue = parentMoney ?? (isEn ? 'Per parent contract' : 'Theo hợp đồng gốc');
  const afterValue = nextMoney
    ? `${nextMoney}${installmentSuffix}`
    : installmentSuffix
      ? `${isEn ? 'Same value' : 'Giữ nguyên giá trị'}${installmentSuffix}`
      : isEn
        ? 'Unchanged from parent'
        : 'Giữ nguyên theo hợp đồng gốc';

  const beforeCondition = isEn ? 'Completed parent contract' : 'Hợp đồng gốc đã hoàn tất';
  const afterCondition =
    params.relationshipKind === 'renewal'
      ? isEn
        ? 'Renewed under parent terms with updated expiry'
        : 'Gia hạn theo điều khoản gốc và cập nhật mốc hết hạn mới'
      : params.relationshipKind === 'addendum'
        ? isEn
          ? 'Amended per addendum clauses'
          : 'Sửa đổi, bổ sung theo nội dung phụ lục'
        : isEn
          ? 'Obligations settled and renewal alerts cleared'
          : 'Hoàn tất nghĩa vụ và đóng nhắc hạn hợp đồng gốc';

  return [
    {
      label: isEn ? 'Effective / Expiry term' : 'Thời hạn hiệu lực',
      before: parentTerm,
      after: proposedTerm,
    },
    {
      label: isEn ? 'Value & installments' : 'Giá trị & thanh toán',
      before: beforeValue,
      after: afterValue,
    },
    {
      label: isEn ? 'Key condition' : 'Điều kiện áp dụng',
      before: beforeCondition,
      after: afterCondition,
    },
  ];
}

export function formatChangeSummaryForMessage(
  items: readonly SignFollowupChangeSummaryItem[],
  locale: 'vi' | 'en',
): string {
  if (items.length === 0) return '';
  const heading =
    locale === 'en' ? 'Summary of key changes:' : 'Tóm tắt 3 điểm thay đổi chính:';
  const lines = items
    .slice(0, 3)
    .map((item, idx) => `${idx + 1}. ${item.label}: ${item.before} -> ${item.after}`);
  return [heading, ...lines].join('\n');
}
