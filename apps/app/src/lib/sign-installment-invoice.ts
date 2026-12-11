// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for quote-to-installment schedule handoff presets and 1-click draft Finance
// e-invoice payloads per installment (Slice 41, #7964).
// Strict ADR-0050: eSign never writes ludy_finance tables directly; the UI calls
// client.einvoice.drafts.save (draft only, never auto-posted or issued) on explicit user click.
import { vietnamToday, type EInvoiceDraftSave } from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import type { SignInstallmentPreset } from './sign-api.ts';

const POSITIVE_WHOLE_VND_RE = /^[1-9][0-9]*$/;
const EINVOICE_DECIMAL_RE = /^\d{1,12}(\.\d{1,6})?$/;

type DecimalValue = InstanceType<typeof Decimal>;

function formatDecimalString(value: DecimalValue): string {
  const rounded = value.toDecimalPlaces(6, Decimal.ROUND_HALF_UP);
  const fixed = rounded.toFixed(6);
  const normalized = fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
  return normalized.length > 0 ? normalized : '0';
}

export function isSignInstallmentPreset(value: unknown): value is SignInstallmentPreset {
  return value === '50_50' || value === '30_40_30' || value === '30_70';
}

/**
 * Normalizes a positive monetary decimal string via decimal.js to a whole VND integer string
 * suitable for InstallmentScheduleCard totalInput and URL handoff params.
 * Returns null when missing, non-numeric, zero, or negative.
 */
export function normalizePositiveWholeVnd(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().replace(/[\s,_]/g, '');
  if (!cleaned) return null;
  let dec: InstanceType<typeof Decimal>;
  try {
    dec = new Decimal(cleaned);
  } catch {
    return null;
  }
  if (!dec.isFinite() || dec.lte(0)) return null;
  const whole = dec.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0);
  return POSITIVE_WHOLE_VND_RE.test(whole) ? whole : null;
}

/**
 * Formats a non-negative monetary decimal string via decimal.js into a strict
 * zEInvoiceLineInput unitPrice string (`^\d{1,12}(\.\d{1,6})?$`).
 */
export function formatInstallmentEInvoiceDecimal(raw: string): string {
  const cleaned = raw.trim().replace(/[\s,_]/g, '');
  if (!cleaned) return '0';
  let dec: InstanceType<typeof Decimal>;
  try {
    dec = new Decimal(cleaned);
  } catch {
    return '0';
  }
  if (!dec.isFinite() || dec.isNegative()) return '0';
  const rounded = dec.toDecimalPlaces(6, Decimal.ROUND_HALF_UP);
  const fixed = rounded.toFixed(6);
  const normalized = fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
  const result = normalized.length > 0 ? normalized : '0';
  return EINVOICE_DECIMAL_RE.test(result) ? result : '0';
}

/**
 * Builds URL search params for carrying an optional installment preset (and quote total)
 * from QuoteSignHandoff to /o/$slug/sign/envelopes/$id.
 * Returns undefined when no preset is selected so callers without a preset keep identical URLs.
 */
export function buildInstallmentHandoffSearch(input: {
  preset?: SignInstallmentPreset | null | undefined;
  totalAmount?: string | null | undefined;
}): Record<string, string> | undefined {
  if (!isSignInstallmentPreset(input.preset)) return undefined;
  const search: Record<string, string> = {
    installmentPreset: input.preset,
  };
  const total = normalizePositiveWholeVnd(input.totalAmount);
  if (total) {
    search.installmentTotal = total;
  }
  return search;
}

/**
 * Parses optional installment preset and total amount from a URL search string.
 */
export function parseInstallmentHandoffSearch(search: string | null | undefined): {
  preset: SignInstallmentPreset | null;
  totalAmount: string | null;
} {
  if (!search) return { preset: null, totalAmount: null };
  const params = new URLSearchParams(search);
  const rawPreset = params.get('installmentPreset');
  const rawTotal = params.get('installmentTotal');
  return {
    preset: isSignInstallmentPreset(rawPreset) ? rawPreset : null,
    totalAmount: normalizePositiveWholeVnd(rawTotal),
  };
}

export interface InstallmentEInvoiceSource {
  seq: number;
  label: string;
  amount: string;
  percent?: string | null | undefined;
  paymentCode?: string | null | undefined;
}

export interface BuildInstallmentEInvoiceDraftInput {
  installment: InstallmentEInvoiceSource;
  envelopeTitle?: string | null | undefined;
  seriesId: string | null;
  legalEntityId: string | null;
  buyerName: string | null;
  buyerTaxCode?: string | null | undefined;
  buyerEmail?: string | null | undefined;
  buyerAddress?: string | null | undefined;
  buyerPartyId?: string | null | undefined;
  vatRate?: string | undefined;
  unit?: string | null | undefined;
  date?: string | undefined;
  draftId?: string | null | undefined;
}

function buildInstallmentLineDescription(item: InstallmentEInvoiceSource, cleanTitle: string): string {
  const cleanLabel = item.label.trim() || `Dot ${String(item.seq)}`;
  const pctPart = item.percent?.trim() ? ` (${item.percent.trim()}%)` : '';
  const codePart = item.paymentCode?.trim() ? ` [${item.paymentCode.trim()}]` : '';
  const baseDesc = cleanTitle
    ? `${cleanTitle} - #${String(item.seq)} ${cleanLabel}${pctPart}${codePart}`
    : `#${String(item.seq)} ${cleanLabel}${pctPart}${codePart}`;
  return baseDesc.trim().slice(0, 500);
}

/**
 * Sums non-waived installment amounts strictly via decimal.js (never JS number arithmetic).
 * Waived, empty, negative, or non-numeric entries are ignored.
 */
export function sumInstallmentsDecimal(
  items: readonly { amount: string; status?: string | null | undefined }[],
): string {
  let acc: DecimalValue = new Decimal(0);
  for (const item of items) {
    if (item.status === 'waived') continue;
    const cleaned = item.amount.trim().replace(/[\s,_]/g, '');
    if (!cleaned) continue;
    let dec: DecimalValue;
    try {
      dec = new Decimal(cleaned);
    } catch {
      continue;
    }
    if (!dec.isFinite() || dec.isNegative()) continue;
    acc = acc.plus(dec);
  }
  return formatDecimalString(acc);
}

/**
 * Constructs a strict zEInvoiceDraftSave payload for a single installment milestone.
 * Never includes computed totals (subtotal, vatAmount, total, amount); Finance computes them on save.
 * Strictly draft-only: callers only invoke client.einvoice.drafts.save and never auto-issue.
 */
export function buildInstallmentEInvoiceDraftSaveInput(
  input: BuildInstallmentEInvoiceDraftInput,
): EInvoiceDraftSave {
  const cleanName = input.buyerName?.trim().slice(0, 400) || null;
  const cleanTaxCode = input.buyerTaxCode?.trim().slice(0, 20) || null;
  const cleanEmail = input.buyerEmail?.trim().slice(0, 254) || null;
  const cleanAddress = input.buyerAddress?.trim().slice(0, 500) || null;
  const cleanUnit = (input.unit ?? 'Đợt').trim().slice(0, 50) || null;
  const cleanTitle = input.envelopeTitle?.trim() || '';
  const description = buildInstallmentLineDescription(input.installment, cleanTitle);

  return {
    draftId: input.draftId ?? null,
    legalEntityId: input.legalEntityId ?? null,
    date: input.date ?? vietnamToday(),
    saleDate: null,
    lateReason: null,
    seriesId: input.seriesId,
    buyer: {
      kind: cleanTaxCode ? 'business' : 'individual',
      partyId: input.buyerPartyId ?? null,
      taxCode: cleanTaxCode,
      name: cleanName,
      address: cleanAddress,
      email: cleanEmail,
      identity: null,
    },
    lines: [
      {
        description,
        unit: cleanUnit,
        quantity: '1',
        unitPrice: formatInstallmentEInvoiceDecimal(input.installment.amount),
        vatRate: input.vatRate ?? '10%',
      },
    ],
  };
}

interface BuildCombinedInstallmentsEInvoiceDraftInput {
  installments: readonly (InstallmentEInvoiceSource & { status?: string | null | undefined })[];
  envelopeTitle?: string | null | undefined;
  seriesId: string | null;
  legalEntityId: string | null;
  buyerName: string | null;
  buyerTaxCode?: string | null | undefined;
  buyerEmail?: string | null | undefined;
  buyerAddress?: string | null | undefined;
  buyerPartyId?: string | null | undefined;
  vatRate?: string | undefined;
  unit?: string | null | undefined;
  date?: string | undefined;
  draftId?: string | null | undefined;
}

/**
 * Constructs a strict multi-line zEInvoiceDraftSave payload combining 2+ non-waived installments
 * from one contract, sorted by seq ascending and deduplicated by seq.
 * Never includes computed totals (subtotal, vatAmount, total, amount); Finance computes them on save.
 * Strictly draft-only: callers only invoke client.einvoice.drafts.save and never auto-issue.
 */
export function buildCombinedInstallmentsEInvoiceDraftSaveInput(
  input: BuildCombinedInstallmentsEInvoiceDraftInput,
): EInvoiceDraftSave {
  const dedupedBySeq = new Map<number, InstallmentEInvoiceSource & { status?: string | null | undefined }>();
  for (const item of input.installments) {
    if (item.status === 'waived') continue;
    if (!dedupedBySeq.has(item.seq)) {
      dedupedBySeq.set(item.seq, item);
    }
  }
  const ordered = [...dedupedBySeq.values()].sort((a, b) => a.seq - b.seq);
  if (ordered.length < 2) {
    throw new Error('Combined draft invoice requires at least 2 non-waived installments');
  }

  const cleanName = input.buyerName?.trim().slice(0, 400) || null;
  const cleanTaxCode = input.buyerTaxCode?.trim().slice(0, 20) || null;
  const cleanEmail = input.buyerEmail?.trim().slice(0, 254) || null;
  const cleanAddress = input.buyerAddress?.trim().slice(0, 500) || null;
  const cleanUnit = (input.unit ?? 'Đợt').trim().slice(0, 50) || null;
  const cleanTitle = input.envelopeTitle?.trim() || '';
  const vatRate = input.vatRate ?? '10%';

  return {
    draftId: input.draftId ?? null,
    legalEntityId: input.legalEntityId ?? null,
    date: input.date ?? vietnamToday(),
    saleDate: null,
    lateReason: null,
    seriesId: input.seriesId,
    buyer: {
      kind: cleanTaxCode ? 'business' : 'individual',
      partyId: input.buyerPartyId ?? null,
      taxCode: cleanTaxCode,
      name: cleanName,
      address: cleanAddress,
      email: cleanEmail,
      identity: null,
    },
    lines: ordered.map((item) => ({
      description: buildInstallmentLineDescription(item, cleanTitle),
      unit: cleanUnit,
      quantity: '1',
      unitPrice: formatInstallmentEInvoiceDecimal(item.amount),
      vatRate,
    })),
  };
}
