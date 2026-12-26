// SPDX-License-Identifier: AGPL-3.0-only
// Exact decimal-string math, validation, catalog normalization, and VietQR summary formatting for mobile Quick Order-in-Chat (issue #13112, Wave J5).

import type { LudyClient } from '@ludy/client';
import { resolveWebAppOrigin } from '../../config.ts';
import type { Translate } from '../../i18n.ts';
import { formatMoney, type Locale } from '../approvals/format.ts';

export type QuickOrderCreatedOrder = Awaited<ReturnType<LudyClient['crm']['salesOrders']['createDirect']>>;
export type QuickOrderPaymentInfo = Awaited<ReturnType<LudyClient['crm']['salesOrders']['paymentInfo']>>;
export type QuickOrderLink = Awaited<ReturnType<LudyClient['crm']['salesOrders']['createLink']>>;
export type QuickOrderPreset = Awaited<ReturnType<LudyClient['crm']['quotes']['presets']['list']>>[number];
export type QuickOrderStockItem = Awaited<ReturnType<LudyClient['crm']['quotes']['stockCatalog']>>['items'][number];

export const QUICK_ORDER_VAT_RATES = ['KCT', '0%', '5%', '8%', '10%'] as const;
export type QuickOrderVatRate = (typeof QUICK_ORDER_VAT_RATES)[number];

export interface QuickOrderCatalogEntry {
  id: string;
  source: 'preset' | 'stock';
  sku: string | null;
  name: string;
  description: string;
  unit: string | null;
  unitPrice: string | null;
  vatRate: string;
  onHand: string | null;
  currency: string | null;
  stockItemId: string | null;
  quotePresetId: string | null;
}

export interface QuickOrderDraftLine {
  localId: string;
  description: string;
  unit: string | null;
  quantity: string;
  unitPrice: string;
  discountPercent?: string;
  vatRate: string;
  stockItemId?: string | null;
  quotePresetId?: string | null;
}

export interface QuickOrderLineAmounts {
  amount: string;
  vatAmount: string;
}

export interface QuickOrderTotals {
  subtotal: string;
  vatAmount: string;
  total: string;
}

export interface QuickOrderCreatedSummary {
  order: QuickOrderCreatedOrder;
  paymentInfo: QuickOrderPaymentInfo | null;
  orderLink: QuickOrderLink | null;
}

export type QuickOrderValidationResult =
  | { ok: true }
  | { ok: false; code: 'no-lines' | 'invalid-line' | 'invalid-char' };

const QTY_RE = /^\d{1,14}(?:\.\d{1,6})?$/;
const PRICE_RE = /^\d{1,16}(?:\.\d{1,8})?$/;
const DISCOUNT_RE = /^(?:100(?:\.0{1,2})?|\d{1,2}(?:\.\d{1,2})?)$/;
const POSITIVE_DECIMAL_RE = /^(?:0*[1-9]\d*(?:\.\d+)?|0+\.0*[1-9]\d*)$/;
const NON_NEG_DECIMAL_RE = /^\d+(?:\.\d+)?$/;
const SAFE_ORDER_TOKEN_RE = /^[A-Za-z0-9_-]{8,128}$/;

const QTY_SCALE = 6;
const PRICE_SCALE = 8;
const PCT_SCALE = 2;

function pow10(exp: number): bigint {
  let out = 1n;
  for (let i = 0; i < exp; i += 1) {
    out *= 10n;
  }
  return out;
}

function parseDecimalToScaled(raw: string, scale: number): bigint | null {
  const trimmed = raw.trim();
  if (!NON_NEG_DECIMAL_RE.test(trimmed)) return null;
  const dot = trimmed.indexOf('.');
  const intPart = dot === -1 ? trimmed : trimmed.slice(0, dot);
  const rawFrac = dot === -1 ? '' : trimmed.slice(dot + 1);
  if (rawFrac.length > scale) {
    return null;
  }
  const paddedFrac = rawFrac.padEnd(scale, '0');
  const digits = `${intPart}${paddedFrac}`.replace(/^0+(?=\d)/, '') || '0';
  return BigInt(digits);
}

function roundDivHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new Error('denominator must be positive');
  if (numerator < 0n) {
    return -((-numerator + denominator / 2n) / denominator);
  }
  return (numerator + denominator / 2n) / denominator;
}

function formatScaledBigInt(value: bigint, scale: number, stripTrailingZeros: boolean): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const sign = negative && abs !== 0n ? '-' : '';
  if (scale <= 0) {
    return `${sign}${abs.toString()}`;
  }
  const raw = abs.toString().padStart(scale + 1, '0');
  const intPart = raw.slice(0, raw.length - scale);
  let fracPart = raw.slice(raw.length - scale);
  if (stripTrailingZeros) {
    fracPart = fracPart.replace(/0+$/, '');
  }
  return fracPart.length > 0 ? `${sign}${intPart}.${fracPart}` : `${sign}${intPart}`;
}

const ZERO_DECIMAL_CURRENCIES = new Set([
  'VND',
  'JPY',
  'KRW',
  'CLP',
  'PYG',
  'UGX',
  'RWF',
  'GNF',
  'BIF',
  'DJF',
  'KMF',
  'VUV',
  'XAF',
  'XOF',
  'XPF',
]);
const THREE_DECIMAL_CURRENCIES = new Set(['KWD', 'BHD', 'OMR', 'JOD', 'TND']);

export function currencyMinorDecimals(currency: string | null | undefined): number {
  const normalized = (currency ?? 'VND').trim().toUpperCase();
  if (ZERO_DECIMAL_CURRENCIES.has(normalized)) return 0;
  if (THREE_DECIMAL_CURRENCIES.has(normalized)) return 3;
  if (normalized === 'CLF') return 4;
  return 2;
}

/**
 * Parses a VAT rate string (e.g. '10%', '8%', '5%', '0%', 'KCT', 'KKKNT') into an exact scaled BigInt (scale 2, e.g. '10%' -> 1000n).
 */
export function parseVatRateScaled(raw: string | null | undefined): bigint {
  if (!raw) return 0n;
  const trimmed = raw.trim().toUpperCase();
  if (!trimmed || trimmed === 'KCT' || trimmed === 'KKKNT' || trimmed === 'EXEMPT' || trimmed === 'NONE') {
    return 0n;
  }
  const withoutPct = trimmed.endsWith('%') ? trimmed.slice(0, -1).trim() : trimmed;
  if (!DISCOUNT_RE.test(withoutPct)) return 0n;
  return parseDecimalToScaled(withoutPct, PCT_SCALE) ?? 0n;
}

/**
 * Computes exact net line amount and VAT amount using pure BigInt decimal arithmetic (never JS floating point).
 */
export function computeQuickOrderLineAmounts(
  line: Pick<QuickOrderDraftLine, 'quantity' | 'unitPrice' | 'discountPercent' | 'vatRate'>,
  currency = 'VND',
): QuickOrderLineAmounts {
  const targetDecimals = currencyMinorDecimals(currency);
  const qtyScaled = parseDecimalToScaled(line.quantity, QTY_SCALE);
  const priceScaled = parseDecimalToScaled(line.unitPrice, PRICE_SCALE);
  if (qtyScaled === null || priceScaled === null) {
    const zero = formatScaledBigInt(0n, targetDecimals, targetDecimals === 0);
    return { amount: zero, vatAmount: zero };
  }

  const rawDiscount = line.discountPercent?.trim() ?? '';
  const discScaled = rawDiscount ? (parseDecimalToScaled(rawDiscount, PCT_SCALE) ?? 0n) : 0n;
  const clampedDisc = discScaled > 10_000n ? 10_000n : discScaled;

  // grossScaled has scale QTY_SCALE + PRICE_SCALE = 14.
  // Multiplying by (10000n - clampedDisc) adds 4 implied decimal places (100.00% = 10000n) -> scale 18.
  const netScaled18 = qtyScaled * priceScaled * (10_000n - clampedDisc);
  const sourceScale = QTY_SCALE + PRICE_SCALE + 4;
  const amountMinor = roundDivHalfUp(netScaled18, pow10(sourceScale - targetDecimals));

  const vatScaled = parseVatRateScaled(line.vatRate);
  const vatMinor = vatScaled > 0n ? roundDivHalfUp(amountMinor * vatScaled, 10_000n) : 0n;

  return {
    amount: formatScaledBigInt(amountMinor, targetDecimals, targetDecimals === 0),
    vatAmount: formatScaledBigInt(vatMinor, targetDecimals, targetDecimals === 0),
  };
}

/**
 * Computes exact order subtotal, VAT, and total across all lines using pure BigInt decimal arithmetic.
 */
export function computeQuickOrderTotals(
  lines: readonly Pick<QuickOrderDraftLine, 'quantity' | 'unitPrice' | 'discountPercent' | 'vatRate'>[],
  currency = 'VND',
): QuickOrderTotals {
  const targetDecimals = currencyMinorDecimals(currency);
  let subtotalMinor = 0n;
  let vatMinor = 0n;

  for (const line of lines) {
    const amounts = computeQuickOrderLineAmounts(line, currency);
    subtotalMinor += parseDecimalToScaled(amounts.amount, targetDecimals) ?? 0n;
    vatMinor += parseDecimalToScaled(amounts.vatAmount, targetDecimals) ?? 0n;
  }

  const totalMinor = subtotalMinor + vatMinor;
  const strip = targetDecimals === 0;
  return {
    subtotal: formatScaledBigInt(subtotalMinor, targetDecimals, strip),
    vatAmount: formatScaledBigInt(vatMinor, targetDecimals, strip),
    total: formatScaledBigInt(totalMinor, targetDecimals, strip),
  };
}

/**
 * Steps a decimal quantity string by +1 or -1 without floating point drift; floors at '1'.
 */
export function adjustQuickOrderQuantity(rawQuantity: string, delta: 1 | -1): string {
  const parsed = parseDecimalToScaled(rawQuantity, QTY_SCALE);
  const step = pow10(QTY_SCALE);
  if (parsed === null) {
    return '1';
  }
  const next = parsed + BigInt(delta) * step;
  if (next < step) {
    return '1';
  }
  return formatScaledBigInt(next, QTY_SCALE, true);
}

/**
 * Validates quick order lines and optional buyer fields before sending `crm.salesOrders.createDirect`.
 */
export function validateQuickOrderDraft(input: {
  lines: readonly QuickOrderDraftLine[];
  buyerName?: string | null;
  buyerPhone?: string | null;
  buyerAddress?: string | null;
}): QuickOrderValidationResult {
  const textFields = [input.buyerName, input.buyerPhone, input.buyerAddress];
  for (const field of textFields) {
    if (typeof field === 'string' && field.includes('\u0000')) {
      return { ok: false, code: 'invalid-char' };
    }
  }
  if (input.lines.length === 0) {
    return { ok: false, code: 'no-lines' };
  }
  for (const line of input.lines) {
    if (
      line.description.includes('\u0000') ||
      (line.unit && line.unit.includes('\u0000')) ||
      line.vatRate.includes('\u0000')
    ) {
      return { ok: false, code: 'invalid-char' };
    }
    const desc = line.description.trim();
    if (desc.length === 0 || desc.length > 500) {
      return { ok: false, code: 'invalid-line' };
    }
    const qty = line.quantity.trim();
    if (!QTY_RE.test(qty) || !POSITIVE_DECIMAL_RE.test(qty)) {
      return { ok: false, code: 'invalid-line' };
    }
    const price = line.unitPrice.trim();
    if (!PRICE_RE.test(price)) {
      return { ok: false, code: 'invalid-line' };
    }
    if (line.discountPercent !== undefined && line.discountPercent.trim() !== '') {
      if (!DISCOUNT_RE.test(line.discountPercent.trim())) {
        return { ok: false, code: 'invalid-line' };
      }
    }
  }
  return { ok: true };
}

/**
 * Merges CRM quote presets and Finance stock catalog items into one selectable list.
 * Never copies a foreign-currency stock `lastSoldPrice` or fabricates `'0'` when unpriced in `targetCurrency`.
 */
export function mergeQuickOrderCatalog(
  presets: readonly QuickOrderPreset[],
  stockItems: readonly QuickOrderStockItem[],
  defaultVat = '10%',
  targetCurrency = 'VND',
): QuickOrderCatalogEntry[] {
  const normalizedTarget = targetCurrency.trim().toUpperCase() || 'VND';
  const out: QuickOrderCatalogEntry[] = [];
  for (const preset of presets) {
    if (!preset.active) continue;
    out.push({
      id: `preset:${preset.id}`,
      source: 'preset',
      sku: null,
      name: preset.name,
      description: preset.description,
      unit: preset.unit,
      unitPrice: preset.unitPrice,
      vatRate: preset.vatRate || defaultVat,
      onHand: null,
      currency: null,
      stockItemId: null,
      quotePresetId: preset.id,
    });
  }
  for (const item of stockItems) {
    const itemCurrency = item.currency ? item.currency.trim().toUpperCase() : null;
    const currencyMatches = itemCurrency === null || itemCurrency === normalizedTarget;
    out.push({
      id: `stock:${item.id}`,
      source: 'stock',
      sku: item.sku,
      name: item.name,
      description: item.name,
      unit: item.unit,
      unitPrice: item.lastSoldPrice !== null && currencyMatches ? item.lastSoldPrice : null,
      vatRate: defaultVat,
      onHand: item.onHand,
      currency: itemCurrency,
      stockItemId: item.id,
      quotePresetId: null,
    });
  }
  return out;
}

/**
 * Resolves the customer-facing order tracking & VietQR URL (e.g. `https://app.ludy.vn/-/order#<token>`).
 */
export function buildPublicOrderUrl(
  serverUrl: string,
  orderLink: Pick<QuickOrderLink, 'path' | 'token'> | null | undefined,
): string | null {
  if (!orderLink) return null;
  const origin = resolveWebAppOrigin(serverUrl);
  if (!origin) return null;
  const path = orderLink.path.trim();
  const token = orderLink.token.trim();
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('..') || /\s/.test(path)) {
    return null;
  }
  if (!SAFE_ORDER_TOKEN_RE.test(token)) {
    return null;
  }
  return `${origin}${path}#${token}`;
}

/**
 * Formats a concise, human-editable order confirmation and VietQR payment summary for chat reply or share sheet.
 * Works identically with AI enabled or disabled.
 */
export function formatQuickOrderVietQrSummary(
  summary: QuickOrderCreatedSummary,
  options: {
    locale: Locale;
    t: Translate;
    serverUrl: string;
  },
): string {
  const { order, paymentInfo, orderLink } = summary;
  const { locale, t, serverUrl } = options;
  const currency = paymentInfo?.currency ?? order.currency ?? 'VND';
  const amountDue = paymentInfo?.amountDue ?? paymentInfo?.total ?? order.total;
  const lines: string[] = [t('conversations.quickOrder.summaryHeader', { number: order.number })];

  for (const line of order.lines) {
    if (line.kind !== 'item') continue;
    const qtyPart = line.quantity ? `${line.quantity}${line.unit ? ` ${line.unit}` : ''}` : '';
    const amountPart = formatMoney(line.amount, currency, locale);
    const prefix = qtyPart ? `- ${qtyPart} x ${line.description}` : `- ${line.description}`;
    lines.push(amountPart ? `${prefix}: ${amountPart}` : prefix);
  }

  lines.push(
    t('conversations.quickOrder.summaryTotal', {
      total: formatMoney(amountDue, currency, locale),
    }),
  );

  const vietQr = paymentInfo?.vietQr ?? null;
  const transferCode = vietQr?.transferCode ?? paymentInfo?.paymentCode ?? order.paymentCode ?? null;
  if (vietQr?.bankCode) {
    lines.push(t('conversations.quickOrder.summaryBank', { bank: vietQr.bankCode }));
  }
  if (vietQr?.accountNumber) {
    lines.push(t('conversations.quickOrder.summaryAccount', { account: vietQr.accountNumber }));
  }
  if (transferCode) {
    lines.push(t('conversations.quickOrder.summaryTransferCode', { code: transferCode }));
  }
  if (!vietQr?.accountNumber && paymentInfo?.bankNote && paymentInfo.bankNote.trim() !== '') {
    lines.push(paymentInfo.bankNote.trim());
  }

  const publicUrl = buildPublicOrderUrl(serverUrl, orderLink);
  if (publicUrl) {
    lines.push(t('conversations.quickOrder.summaryLink', { url: publicUrl }));
  }

  return lines.join('\n');
}
