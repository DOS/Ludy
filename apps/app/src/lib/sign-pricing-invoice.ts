// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers mapping a signed eSign Pricing Table (Slice 19, #7723) to a Finance sales e-invoice draft
// payload (Slice 25, #7787). Strict ADR-0050: eSign never writes ludy_finance tables directly; the UI shows
// a human review dialog and calls client.einvoice.drafts.save (R1 draft only, never auto-issued) on explicit click.
import type { z } from 'zod';
import {
  parseSignPricingTableComputed,
  vietnamToday,
  type EInvoiceDraftSave,
  type SignPricingTableComputed,
  type zEInvoiceLineInput,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';

type EInvoiceLineInput = z.infer<typeof zEInvoiceLineInput>;

const EINVOICE_DECIMAL_RE = /^\d{1,12}(\.\d{1,6})?$/;

export interface SignPricingFieldLike {
  id?: string | undefined;
  fieldType: string;
  fieldKey?: string | null | undefined;
  label?: string | null | undefined;
  valueText?: string | null | undefined;
}

export function extractSignedPricingTable(
  fields: ReadonlyArray<SignPricingFieldLike> | null | undefined,
): SignPricingTableComputed | null {
  if (!fields || fields.length === 0) return null;
  for (const field of fields) {
    if (field.fieldType !== 'pricing_table') continue;
    const parsed = parseSignPricingTableComputed(field.valueText);
    if (parsed) return parsed;
  }
  return null;
}

/**
 * Formats a non-negative numeric value via decimal.js into a clean decimal string
 * conforming to zEInvoiceLineInput (`^\d{1,12}(\.\d{1,6})?$`).
 */
export function formatEInvoiceDecimal(value: string | number, maxDecimals = 6): string {
  const safeDecimals = Math.min(6, Math.max(0, Math.trunc(maxDecimals)));
  let dec: InstanceType<typeof Decimal>;
  try {
    dec = new Decimal(typeof value === 'string' ? value.trim() : value);
  } catch {
    return '0';
  }
  if (!dec.isFinite() || dec.isNegative()) return '0';
  const rounded = dec.toDecimalPlaces(safeDecimals, Decimal.ROUND_HALF_UP);
  const fixed = rounded.toFixed(safeDecimals);
  const normalized = fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
  const result = normalized.length > 0 ? normalized : '0';
  return EINVOICE_DECIMAL_RE.test(result) ? result : '0';
}

/**
 * Maps a pricing table VAT rate string (e.g. '8', '10', '5', '0', '7.5') to the Finance
 * e-invoice rate string ('8%', '10%', '5%', '0%', or 'KHAC:7.5%').
 */
export function mapPricingVatRateToEInvoice(rawVatRate: string): string {
  const trimmed = rawVatRate.trim().replace(/%$/, '');
  if (!trimmed) return '10%';
  let dec: InstanceType<typeof Decimal>;
  try {
    dec = new Decimal(trimmed);
  } catch {
    return '10%';
  }
  if (!dec.isFinite() || dec.isNegative() || dec.gt(100)) return '10%';
  const normalized = formatEInvoiceDecimal(dec.toString(), 4);
  if (normalized === '0' || normalized === '5' || normalized === '8' || normalized === '10') {
    return `${normalized}%`;
  }
  return `KHAC:${normalized}%`;
}

export interface PricingTableEInvoiceLineLabels {
  packageUnit?: string;
  addonUnit?: string;
  preSlice25AddonFallback?: string;
}

/**
 * Maps a signed Pricing Table (chosen package(s) + chosen add-ons + optional discount) into strict zEInvoiceLineInput items.
 * Never includes subtotal, amount, vatAmount, or total (Finance recomputes all totals on save).
 * Pre-Slice-25 envelopes without serialized `addons` fall back gracefully to package + remaining subtotal line.
 * Discounted envelopes scale line unit prices via decimal.js and reconcile any rounding residual against
 * `computed.netSubtotal ?? computed.subtotal` so Finance computes the exact signed `grandTotal`.
 */
export function buildPricingTableEInvoiceLines(
  computed: SignPricingTableComputed,
  labels?: PricingTableEInvoiceLineLabels,
): EInvoiceLineInput[] {
  const vatRate = mapPricingVatRateToEInvoice(computed.vatRate);
  const packageUnit = (labels?.packageUnit ?? 'Gói').trim().slice(0, 50) || null;
  const addonUnit = (labels?.addonUnit ?? 'Lần').trim().slice(0, 50) || null;
  const lines: EInvoiceLineInput[] = [];
  let linesSubtotal = new Decimal(0);

  if (computed.selectionMode === 'multi') {
    if (Array.isArray(computed.packages)) {
      let packagesSubtotal = new Decimal(0);
      for (const pkg of computed.packages) {
        const pkgDesc = pkg.name.trim().slice(0, 500) || pkg.id.slice(0, 500) || 'Gói dịch vụ';
        const pkgUnit = (pkg.unitLabel ?? labels?.packageUnit ?? 'Gói').trim().slice(0, 50) || null;
        const pkgUnitPrice = formatEInvoiceDecimal(pkg.unitPrice);
        lines.push({
          description: pkgDesc,
          unit: pkgUnit,
          quantity: '1',
          unitPrice: pkgUnitPrice,
          vatRate,
        });
        packagesSubtotal = packagesSubtotal.plus(new Decimal(pkgUnitPrice));
        linesSubtotal = linesSubtotal.plus(new Decimal(pkgUnitPrice));
      }
      // If serializeSignPricingTableComputed truncated packages[] at the 1200-char cap while preserving
      // packagePrice, emit the truncated package remainder as a package line rather than an add-on line.
      try {
        const pkgTotalDec = new Decimal(computed.packagePrice.trim());
        const pkgDiff = pkgTotalDec.minus(packagesSubtotal);
        if (computed.packages.length > 0 && pkgDiff.isFinite() && pkgDiff.gt(0)) {
          const pkgDiffStr = formatEInvoiceDecimal(pkgDiff.toFixed(0), 0);
          lines.push({
            description: 'Gói dịch vụ bổ sung theo bảng giá đã ký',
            unit: packageUnit,
            quantity: '1',
            unitPrice: pkgDiffStr,
            vatRate,
          });
          linesSubtotal = linesSubtotal.plus(new Decimal(pkgDiffStr));
        }
      } catch {
        // Ignore malformed packagePrice; subtotal reconciliation below still guards against under-billing.
      }
    } else {
      const pkgUnitPrice = formatEInvoiceDecimal(computed.packagePrice);
      const hasLegacyMultiPkg = computed.packageName.trim().length > 0 || new Decimal(pkgUnitPrice).gt(0);
      if (hasLegacyMultiPkg) {
        const pkgDesc = computed.packageName.trim().slice(0, 500) || 'Gói dịch vụ';
        lines.push({
          description: pkgDesc,
          unit: packageUnit,
          quantity: '1',
          unitPrice: pkgUnitPrice,
          vatRate,
        });
        linesSubtotal = linesSubtotal.plus(new Decimal(pkgUnitPrice));
      }
    }
  } else {
    const pkgDesc = computed.packageName.trim().slice(0, 500) || 'Gói dịch vụ';
    const pkgUnit = (computed.packages?.[0]?.unitLabel ?? labels?.packageUnit ?? 'Gói').trim().slice(0, 50) || null;
    const pkgUnitPrice = formatEInvoiceDecimal(computed.packagePrice);
    lines.push({
      description: pkgDesc,
      unit: pkgUnit,
      quantity: '1',
      unitPrice: pkgUnitPrice,
      vatRate,
    });
    linesSubtotal = linesSubtotal.plus(new Decimal(pkgUnitPrice));
  }

  const validAddons = computed.addons.filter((addon) => Number.isInteger(addon.qty) && addon.qty > 0);
  for (const addon of validAddons) {
    const desc = addon.name.trim().slice(0, 500) || addon.id.slice(0, 500);
    const unit = addon.unitLabel?.trim().slice(0, 50) || addonUnit;
    const qtyStr = formatEInvoiceDecimal(addon.qty, 0);
    const unitPriceStr = formatEInvoiceDecimal(addon.unitPrice);
    lines.push({
      description: desc,
      unit,
      quantity: qtyStr,
      unitPrice: unitPriceStr,
      vatRate,
    });
    linesSubtotal = linesSubtotal.plus(new Decimal(unitPriceStr).times(qtyStr));
  }

  // Reconcile any remaining pre-discount subtotal difference via decimal.js: covers both pre-Slice-25 envelopes
  // without serialized `addons` AND 1200-char truncated add-on lists so Finance never under-bills.
  try {
    const subtotalDec = new Decimal(computed.subtotal.trim());
    const diff = subtotalDec.minus(linesSubtotal);
    if (diff.isFinite() && diff.gt(0)) {
      const diffStr = formatEInvoiceDecimal(diff.toFixed(0), 0);
      lines.push({
        description: (labels?.preSlice25AddonFallback ?? 'Tiện ích bổ sung theo bảng giá đã ký').slice(0, 500),
        unit: packageUnit,
        quantity: '1',
        unitPrice: diffStr,
        vatRate,
      });
      linesSubtotal = linesSubtotal.plus(new Decimal(diffStr));
    }
  } catch {
    // Ignore malformed legacy numbers; emitted package/add-on lines remain valid.
  }

  // Apply discount and reconcile line totals against netSubtotal (or computed discounted subtotal) via decimal.js
  // so discounted envelopes never over-bill when Finance recomputes totals from line unit prices.
  try {
    const subtotalDec = new Decimal(computed.subtotal.trim());
    let discountPercentDec: InstanceType<typeof Decimal> | null = null;
    if (typeof computed.discountPercent === 'string' && computed.discountPercent.trim().length > 0) {
      const parsedDiscount = new Decimal(computed.discountPercent.trim());
      if (parsedDiscount.isFinite() && parsedDiscount.gt(0) && parsedDiscount.lte(100)) {
        discountPercentDec = parsedDiscount;
      }
    }

    const hasExplicitNetSubtotal =
      typeof computed.netSubtotal === 'string' && computed.netSubtotal.trim().length > 0;
    const targetDec = hasExplicitNetSubtotal
      ? new Decimal(computed.netSubtotal!.trim())
      : discountPercentDec !== null && subtotalDec.isFinite()
        ? subtotalDec.minus(
            subtotalDec.times(discountPercentDec).div(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP),
          )
        : subtotalDec;

    const hasNetReduction =
      hasExplicitNetSubtotal && subtotalDec.isFinite() && targetDec.isFinite() && targetDec.lt(subtotalDec);
    const needsDiscount =
      lines.length > 0 &&
      targetDec.isFinite() &&
      !targetDec.isNegative() &&
      (discountPercentDec !== null || hasNetReduction);

    if (needsDiscount) {
      if (targetDec.eq(0)) {
        for (const line of lines) {
          line.unitPrice = '0';
        }
      } else {
        const factor =
          discountPercentDec !== null
            ? new Decimal(100).minus(discountPercentDec).div(100)
            : linesSubtotal.gt(0)
              ? targetDec.div(linesSubtotal)
              : new Decimal(0);

        // Allocate each line's discounted total in integer VND; when qty > 1 and lineTarget / qty
        // does not divide cleanly, split into (qty - rem) @ floorUnit and rem @ (floorUnit + 1)
        // so rounding error never scales with quantity.
        const discountedLines: EInvoiceLineInput[] = [];
        let discountedSubtotal = new Decimal(0);
        for (const line of lines) {
          const qtyDec = new Decimal(line.quantity);
          const lineTarget = new Decimal(line.unitPrice)
            .times(qtyDec)
            .times(factor)
            .toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
          if (qtyDec.lte(1) || lineTarget.eq(0)) {
            const unitStr = formatEInvoiceDecimal(lineTarget.toFixed(0), 0);
            discountedLines.push({ ...line, unitPrice: unitStr });
            discountedSubtotal = discountedSubtotal.plus(new Decimal(unitStr).times(qtyDec));
            continue;
          }
          const exactUnit = lineTarget.div(qtyDec).toDecimalPlaces(6, Decimal.ROUND_HALF_UP);
          if (exactUnit.times(qtyDec).eq(lineTarget)) {
            const unitStr = formatEInvoiceDecimal(exactUnit.toFixed(6), 6);
            discountedLines.push({ ...line, unitPrice: unitStr });
            discountedSubtotal = discountedSubtotal.plus(lineTarget);
            continue;
          }
          const floorUnit = lineTarget.divToInt(qtyDec);
          const rem = lineTarget.minus(floorUnit.times(qtyDec));
          const lowQty = qtyDec.minus(rem);
          if (lowQty.gt(0)) {
            discountedLines.push({
              ...line,
              quantity: formatEInvoiceDecimal(lowQty.toFixed(0), 0),
              unitPrice: formatEInvoiceDecimal(floorUnit.toFixed(0), 0),
            });
          }
          if (rem.gt(0)) {
            discountedLines.push({
              ...line,
              quantity: formatEInvoiceDecimal(rem.toFixed(0), 0),
              unitPrice: formatEInvoiceDecimal(floorUnit.plus(1).toFixed(0), 0),
            });
          }
          discountedSubtotal = discountedSubtotal.plus(lineTarget);
        }

        lines.splice(0, lines.length, ...discountedLines);

        let delta = targetDec.minus(discountedSubtotal);
        if (delta.isFinite() && !delta.eq(0)) {
          // 1. Prefer adjusting a quantity=1 line by exact integer VND.
          for (let i = lines.length - 1; i >= 0; i -= 1) {
            const line = lines[i]!;
            if (line.quantity !== '1') continue;
            const candidate = new Decimal(line.unitPrice).plus(delta);
            if (candidate.gte(0)) {
              line.unitPrice = formatEInvoiceDecimal(candidate.toFixed(0), 0);
              delta = new Decimal(0);
              break;
            }
          }
        }

        if (delta.isFinite() && !delta.eq(0)) {
          // 2. Try an exact decimal unitPrice adjustment on a multi-quantity line (within 6 decimals).
          for (let i = lines.length - 1; i >= 0; i -= 1) {
            const line = lines[i]!;
            const qtyDec = new Decimal(line.quantity);
            if (qtyDec.lte(0)) continue;
            const baseUnit = new Decimal(line.unitPrice);
            const candidate = baseUnit.plus(delta.div(qtyDec)).toDecimalPlaces(6, Decimal.ROUND_HALF_UP);
            if (candidate.gte(0) && candidate.times(qtyDec).eq(baseUnit.times(qtyDec).plus(delta))) {
              line.unitPrice = formatEInvoiceDecimal(candidate.toFixed(6), 6);
              delta = new Decimal(0);
              break;
            }
          }
        }

        if (delta.isFinite() && !delta.eq(0)) {
          // 3. Re-allocate a multi-quantity line's total by delta so sum(qty * unitPrice) === targetDec exactly.
          for (let i = lines.length - 1; i >= 0; i -= 1) {
            const line = lines[i]!;
            const qtyDec = new Decimal(line.quantity);
            if (qtyDec.lte(1)) continue;
            const lineTotal = new Decimal(line.unitPrice).times(qtyDec);
            const adjustedTotal = lineTotal.plus(delta);
            if (adjustedTotal.lt(0)) continue;
            const floorUnit = adjustedTotal.divToInt(qtyDec);
            const rem = adjustedTotal.minus(floorUnit.times(qtyDec));
            const lowQty = qtyDec.minus(rem);
            const replacement: EInvoiceLineInput[] = [];
            if (lowQty.gt(0)) {
              replacement.push({
                ...line,
                quantity: formatEInvoiceDecimal(lowQty.toFixed(0), 0),
                unitPrice: formatEInvoiceDecimal(floorUnit.toFixed(0), 0),
              });
            }
            if (rem.gt(0)) {
              replacement.push({
                ...line,
                quantity: formatEInvoiceDecimal(rem.toFixed(0), 0),
                unitPrice: formatEInvoiceDecimal(floorUnit.plus(1).toFixed(0), 0),
              });
            }
            lines.splice(i, 1, ...replacement);
            delta = new Decimal(0);
            break;
          }
        }
      }
    }
  } catch {
    // Ignore malformed discount metadata; emitted lines remain valid.
  }

  return lines;
}

/**
 * Computes remaining receivable (grandTotal - depositAmount, floored at 0) via decimal.js.
 */
export function computeRemainingReceivable(
  grandTotal: string,
  depositAmount: string | null | undefined,
): string {
  try {
    const totalDec = new Decimal(grandTotal.trim());
    if (!totalDec.isFinite() || totalDec.isNegative()) return '0';
    if (!depositAmount || depositAmount.trim().length === 0) {
      return totalDec.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0);
    }
    const depositDec = new Decimal(depositAmount.trim());
    if (!depositDec.isFinite() || depositDec.lte(0)) {
      return totalDec.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0);
    }
    const remaining = totalDec.minus(depositDec);
    return remaining.isNegative() ? '0' : remaining.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0);
  } catch {
    return '0';
  }
}

export function computeSuggestedDueDateIso(
  baseDateIso: string | null | undefined,
  dueDays: number | null | undefined,
): string | null {
  if (!baseDateIso || typeof dueDays !== 'number' || !Number.isInteger(dueDays)) return null;
  if (dueDays < 1 || dueDays > 365) return null;
  const dayStr = baseDateIso.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dayStr)) return null;
  const [yStr, mStr, dStr] = dayStr.split('-');
  const dt = new Date(Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr) + dueDays));
  if (Number.isNaN(dt.getTime())) return null;
  return dt.toISOString().slice(0, 10);
}

export interface BuildPricingEInvoiceDraftInput {
  computed: SignPricingTableComputed;
  seriesId: string | null;
  legalEntityId: string | null;
  buyerName: string | null;
  buyerTaxCode: string | null;
  draftId?: string | null | undefined;
  date?: string | undefined;
  labels?: PricingTableEInvoiceLineLabels | undefined;
}

/**
 * Constructs a strict zEInvoiceDraftSave payload from a signed Pricing Table.
 * Never passes subtotal, vatAmount, or total; Finance computes them authoritatively.
 */
export function buildPricingTableEInvoiceDraftSaveInput(
  input: BuildPricingEInvoiceDraftInput,
): EInvoiceDraftSave {
  const cleanName = input.buyerName?.trim().slice(0, 400) || null;
  const cleanTaxCode = input.buyerTaxCode?.trim().slice(0, 20) || null;
  const lines = buildPricingTableEInvoiceLines(input.computed, input.labels);

  return {
    draftId: input.draftId ?? null,
    legalEntityId: input.legalEntityId ?? null,
    date: input.date ?? vietnamToday(),
    saleDate: null,
    lateReason: null,
    seriesId: input.seriesId,
    buyer: {
      kind: cleanTaxCode ? 'business' : 'individual',
      partyId: null,
      taxCode: cleanTaxCode,
      name: cleanName,
      address: null,
      email: null,
      identity: null,
    },
    lines,
  };
}
