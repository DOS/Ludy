// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic domain engine for Wave 7A-1A (issue #10814):
// Supplier Risk & 5M Split-Invoice Pattern Scanner with canonical Vietnamese tax-law citations.
// Evaluates 4 high-frequency VN tax-inspection triggers strictly via decimal.js (never JS floats):
//   1. split_5m_cluster: 2+ non-voided purchase documents from the same seller within a rolling
//      7-day window where each invoice is in [4,000,000, 5,000,000) VND and cluster total >= 5,000,000 VND
//      without verified non-cash bank settlement (applicable from 2025-07-01 under Law 48/2024 & ND 181/2025).
//   2. round_service_undocumented: non-voided service/expense invoices (>= 10,000,000 VND single or
//      >= 50,000,000 VND monthly per seller) with exact round-million totals and no supporting
//      attachment/contract evidence linked.
//   3. deferred_5m_overdue_or_no_contract: non-voided purchase invoices >= statutory non-cash threshold
//      (5M VND from 2025-07-01; 20M VND prior) marked deferred/unpaid past due_date without full
//      non-cash settlement or missing contract/PO reference.
//   4. risky_seller_mst: non-voided purchase invoices whose seller carries an inactive/absconded/
//      suspended/not-found MST status from existing metadata/cache columns.
import {
  Decimal,
  money,
  parseTaxCode,
  resolveCitDeductibilityLegalRefId,
  resolveNonCashPaymentLegalRefId,
  type DecimalValue,
  type LegalCitationId,
  type Money,
} from '@ludy/l10n-vn';
import {
  classifyMstOperatingStatus,
  isMstRiskStatus,
  type MstOperatingStatus,
} from '@ludy/kernel-contract';
import { canonical } from './money.ts';
import { nonCashThreshold, paymentMethodKind } from './non-cash-payment.ts';

export const SUPPLIER_RISK_CODES = [
  'split_5m_cluster',
  'round_service_undocumented',
  'deferred_5m_overdue_or_no_contract',
  'risky_seller_mst',
] as const;
export type SupplierRiskCode = (typeof SUPPLIER_RISK_CODES)[number];

export const SUPPLIER_RISK_SEVERITIES = ['high', 'medium', 'low'] as const;
export type SupplierRiskSeverity = (typeof SUPPLIER_RISK_SEVERITIES)[number];

export const SPLIT_5M_EFFECTIVE_FROM = '2025-07-01';
export const SPLIT_5M_MIN_INVOICE: Money = '4000000';
export const SPLIT_5M_MAX_INVOICE: Money = '4999999';
export const SPLIT_5M_CLUSTER_THRESHOLD: Money = '5000000';
/** Rolling 7-calendar-day inclusive window: [day 0 .. day 6] => max day delta = 6. */
export const SPLIT_5M_WINDOW_DAYS = 7;
export const SPLIT_5M_MAX_DAY_DELTA = SPLIT_5M_WINDOW_DAYS - 1;

export const ROUND_SERVICE_SINGLE_MIN: Money = '10000000';
export const ROUND_SERVICE_MONTHLY_MIN: Money = '50000000';
export const ROUND_MILLION_UNIT: Money = '1000000';

export const DEFAULT_CIT_EXPOSURE_RATE: Money = '0.20';
export const SUPPLIER_RISK_FINDINGS_CAP = 200;
export const SUPPLIER_RISK_SCAN_DOC_LIMIT = 2000;

const EXPENSE_SERVICE_PREFIXES = ['641', '642', '627', '154', '242', '635', '811'] as const;
const INVENTORY_OR_ASSET_PREFIXES = ['152', '153', '156', '157', '211', '213'] as const;

export interface SupplierRiskDocumentInput {
  id: string;
  invoiceDate: string;
  dueDate: string | null;
  partyId: string | null;
  sellerTaxCode: string | null;
  subtotal: Money;
  vatAmount: Money;
  total: Money;
  paymentMethod: string | null;
  voided?: boolean | undefined;
  hasVerifiedBankSettlement: boolean;
  nonCashSettledAmount?: Money | undefined;
  isServiceOrExpense: boolean;
  hasSupportingEvidence: boolean;
  hasContractOrPoRef: boolean;
  sellerMstStatusText?: string | null | undefined;
  sellerMstStatus?: MstOperatingStatus | null | undefined;
  sellerMstNotFound?: boolean | undefined;
  sellerMstMissingSource?: boolean | undefined;
}

export interface SupplierRiskFinding {
  code: SupplierRiskCode;
  severity: SupplierRiskSeverity;
  legalRefId: LegalCitationId;
  asOfDate: string;
  vatExposure: Money;
  citExposure: Money;
  totalExposure: Money;
  affectedDocumentIds: string[];
  sellerKey: string;
  sellerTaxCode: string | null;
  partyId: string | null;
  remediationVi: string;
  remediationEn: string;
  metrics: Record<string, string | number | boolean | null>;
}

export interface SupplierRiskScanSummary {
  totalFindings: number;
  highCount: number;
  mediumCount: number;
  lowCount: number;
  byCode: Record<SupplierRiskCode, number>;
  totalVatExposure: Money;
  totalCitExposure: Money;
  totalExposure: Money;
  affectedDocumentCount: number;
  scannedDocumentCount: number;
  truncated: boolean;
}

export interface SupplierRiskScanResult {
  asOfDate: string;
  findings: SupplierRiskFinding[];
  summary: SupplierRiskScanSummary;
  unverifiedMstWarnings?: readonly UnverifiedSupplierMstWarning[] | undefined;
}

export interface SupplierRiskScanOptions {
  /** Evaluation date (YYYY-MM-DD), typically max(periodEnd, today) or period end. */
  asOfDate: string;
  /** Optional inclusive period start (YYYY-MM-DD); lookback docs before periodFrom only participate in split_5m_cluster when paired with an in-period doc. */
  periodFrom?: string | undefined;
  /** Optional inclusive period end (YYYY-MM-DD). */
  periodTo?: string | undefined;
  /** CIT rate used for exposure estimate (default '0.20' = 20%). */
  citRate?: Money | undefined;
  /** Maximum findings returned (default SUPPLIER_RISK_FINDINGS_CAP = 200). */
  limit?: number | undefined;
  /** Set true by the SQL caller when the underlying scan query hit its bounded row limit. */
  sourceTruncated?: boolean | undefined;
}

function daysBetweenIso(fromIso: string, toIso: string): number {
  const fromMs = Date.parse(`${fromIso}T00:00:00Z`);
  const toMs = Date.parse(`${toIso}T00:00:00Z`);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return Number.POSITIVE_INFINITY;
  return Math.floor((toMs - fromMs) / 86_400_000);
}

function roundVnd(value: DecimalValue): DecimalValue {
  return Decimal.max(money(0), value).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
}

/**
 * Classifies whether a purchase document's posted debit accounts represent a service/period expense
 * (as opposed to inventory goods or capitalized fixed assets).
 */
export function isServiceExpenseDocument(
  debitAccounts: readonly (string | null | undefined)[],
  hasStockMove: boolean,
): boolean {
  if (hasStockMove) return false;
  let hasExpenseAccount = false;
  let hasInventoryOrAsset = false;
  for (const raw of debitAccounts) {
    if (!raw) continue;
    const code = raw.trim();
    if (code.length === 0) continue;
    if (EXPENSE_SERVICE_PREFIXES.some((prefix) => code.startsWith(prefix))) {
      hasExpenseAccount = true;
    } else if (INVENTORY_OR_ASSET_PREFIXES.some((prefix) => code.startsWith(prefix))) {
      hasInventoryOrAsset = true;
    }
  }
  return hasExpenseAccount && !hasInventoryOrAsset;
}

/**
 * Normalizes a seller grouping key from MST (preferred, normalized via @ludy/l10n-vn parseTaxCode)
 * or falls back to canonical partyId. Returns null if neither identifier is present.
 */
export function normalizeSellerKey(
  sellerTaxCode: string | null | undefined,
  partyId: string | null | undefined,
): { key: string; normalizedTaxCode: string | null } | null {
  const rawTax = sellerTaxCode?.trim() ?? '';
  if (rawTax.length > 0) {
    const parsed = parseTaxCode(rawTax);
    const normalized = parsed ? parsed.normalized : rawTax.replace(/[\s.]/g, '').toUpperCase();
    if (normalized.length > 0) {
      return { key: `mst:${normalized}`, normalizedTaxCode: normalized };
    }
  }
  const rawParty = partyId?.trim().toLowerCase() ?? '';
  if (rawParty.length > 0) {
    return { key: `party:${rawParty}`, normalizedTaxCode: null };
  }
  return null;
}

function inPeriod(date: string, periodFrom?: string, periodTo?: string): boolean {
  if (periodFrom !== undefined && date < periodFrom) return false;
  if (periodTo !== undefined && date > periodTo) return false;
  return true;
}

function isExactRoundMillion(total: DecimalValue): boolean {
  return total.greaterThan(0) && total.modulo(ROUND_MILLION_UNIT).isZero();
}

function unsettledAmounts(
  doc: SupplierRiskDocumentInput,
  citRate: DecimalValue,
): { unsettledTotal: DecimalValue; vat: DecimalValue; cit: DecimalValue } {
  const total = money(doc.total);
  if (!total.greaterThan(0)) {
    return { unsettledTotal: money(0), vat: money(0), cit: money(0) };
  }
  const settled =
    doc.nonCashSettledAmount !== undefined
      ? Decimal.max(money(0), money(doc.nonCashSettledAmount))
      : doc.hasVerifiedBankSettlement
        ? total
        : money(0);
  if (settled.greaterThanOrEqualTo(total)) {
    return { unsettledTotal: money(0), vat: money(0), cit: money(0) };
  }
  const unsettledTotal = total.minus(settled);
  const ratio = unsettledTotal.dividedBy(total);
  const vat = roundVnd(Decimal.max(money(0), money(doc.vatAmount)).times(ratio));
  const cit = roundVnd(Decimal.max(money(0), money(doc.subtotal)).times(ratio).times(citRate));
  return { unsettledTotal, vat, cit };
}

function sortUniqueIds(ids: readonly string[]): string[] {
  return [...new Set(ids)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

const SEVERITY_ORDER: Readonly<Record<SupplierRiskSeverity, number>> = {
  high: 0,
  medium: 1,
  low: 2,
};

/**
 * Pure deterministic scanner for all 4 Vietnamese supplier-risk & split-invoice patterns (#10814).
 * Zero DB calls, zero floating-point money math, zero PII assumptions.
 */
export function scanSupplierRisk(
  documents: readonly SupplierRiskDocumentInput[],
  options: SupplierRiskScanOptions,
): SupplierRiskScanResult {
  const asOfDate = options.asOfDate;
  const periodFrom = options.periodFrom;
  const periodTo = options.periodTo;
  const citRate = money(options.citRate ?? DEFAULT_CIT_EXPOSURE_RATE);
  const cap = Math.max(1, Math.min(options.limit ?? SUPPLIER_RISK_FINDINGS_CAP, SUPPLIER_RISK_FINDINGS_CAP));

  const liveDocs = documents.filter((d) => d.voided !== true && money(d.total).greaterThan(0));
  const findings: SupplierRiskFinding[] = [];
  const docExposure = new Map<string, { vat: DecimalValue; cit: DecimalValue }>();

  const recordDocExposure = (docId: string, vat: DecimalValue, cit: DecimalValue): void => {
    const prev = docExposure.get(docId);
    if (!prev) {
      docExposure.set(docId, { vat, cit });
    } else {
      docExposure.set(docId, {
        vat: Decimal.max(prev.vat, vat),
        cit: Decimal.max(prev.cit, cit),
      });
    }
  };

  // -------------------------------------------------------------------------
  // Pattern 1: split_5m_cluster
  // 2+ non-voided purchase docs from the same seller within a rolling 7-day
  // window (day delta <= 6), each in [4,000,000, 5,000,000) VND, cluster total
  // >= 5,000,000 VND, without verified non-cash bank settlement, from 2025-07-01.
  // -------------------------------------------------------------------------
  const splitMin = money(SPLIT_5M_MIN_INVOICE);
  const splitClusterMin = money(SPLIT_5M_CLUSTER_THRESHOLD);

  const splitCandidatesBySeller = new Map<
    string,
    { sellerTaxCode: string | null; partyId: string | null; docs: SupplierRiskDocumentInput[] }
  >();

  for (const doc of liveDocs) {
    if (doc.invoiceDate < SPLIT_5M_EFFECTIVE_FROM) continue;
    if (periodTo !== undefined && doc.invoiceDate > periodTo) continue;
    const total = money(doc.total);
    if (total.lessThan(splitMin) || total.greaterThanOrEqualTo(splitClusterMin)) continue;
    const { unsettledTotal } = unsettledAmounts(doc, citRate);
    if (!unsettledTotal.greaterThan(0)) continue;

    const seller = normalizeSellerKey(doc.sellerTaxCode, doc.partyId);
    if (!seller) continue;

    const bucket = splitCandidatesBySeller.get(seller.key);
    if (bucket) {
      bucket.docs.push(doc);
      if (bucket.sellerTaxCode === null && seller.normalizedTaxCode !== null) {
        bucket.sellerTaxCode = seller.normalizedTaxCode;
      }
    } else {
      splitCandidatesBySeller.set(seller.key, {
        sellerTaxCode: seller.normalizedTaxCode,
        partyId: doc.partyId,
        docs: [doc],
      });
    }
  }

  for (const [sellerKey, bucket] of splitCandidatesBySeller.entries()) {
    if (bucket.docs.length < 2) continue;
    const sorted = [...bucket.docs].sort((a, b) => {
      if (a.invoiceDate !== b.invoiceDate) return a.invoiceDate < b.invoiceDate ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

    // Identify all qualifying rolling 7-day windows ([anchor, anchor + 6 days]) of 2+ docs
    // whose window total >= 5,000,000 VND, then merge overlapping qualifying windows so chained
    // bursts (e.g. day 1, day 7, day 8) never drop overlapping docs or double-count exposure.
    const qualifyingRanges: Array<{ start: number; end: number }> = [];
    for (let i = 0; i < sorted.length; i += 1) {
      const anchor = sorted[i];
      if (!anchor) break;
      let end = i;
      let windowTotal = money(anchor.total);
      while (end + 1 < sorted.length) {
        const nextDoc = sorted[end + 1];
        if (!nextDoc) break;
        if (daysBetweenIso(anchor.invoiceDate, nextDoc.invoiceDate) <= SPLIT_5M_MAX_DAY_DELTA) {
          end += 1;
          windowTotal = windowTotal.plus(money(nextDoc.total));
        } else {
          break;
        }
      }
      if (end > i && windowTotal.greaterThanOrEqualTo(splitClusterMin)) {
        const prev = qualifyingRanges[qualifyingRanges.length - 1];
        if (prev && i <= prev.end) {
          prev.end = Math.max(prev.end, end);
        } else {
          qualifyingRanges.push({ start: i, end });
        }
      }
    }

    for (const range of qualifyingRanges) {
      const cluster = sorted.slice(range.start, range.end + 1);
      const firstInCluster = cluster[0];
      const lastInCluster = cluster[cluster.length - 1];
      if (!firstInCluster || !lastInCluster || cluster.length < 2) continue;

      let clusterTotal = money(0);
      let touchesPeriod = periodFrom === undefined && periodTo === undefined;
      for (const item of cluster) {
        clusterTotal = clusterTotal.plus(money(item.total));
        if (inPeriod(item.invoiceDate, periodFrom, periodTo)) touchesPeriod = true;
      }
      if (!touchesPeriod || !clusterTotal.greaterThanOrEqualTo(splitClusterMin)) continue;

      let vatTotal = money(0);
      let citTotal = money(0);
      for (const item of cluster) {
        const exp = unsettledAmounts(item, citRate);
        vatTotal = vatTotal.plus(exp.vat);
        citTotal = citTotal.plus(exp.cit);
        recordDocExposure(item.id, exp.vat, exp.cit);
      }

      findings.push({
        code: 'split_5m_cluster',
        severity: 'high',
        legalRefId: 'vn/nd/181-2025-nd-cp/art-26',
        asOfDate: lastInCluster.invoiceDate,
        vatExposure: canonical(vatTotal),
        citExposure: canonical(citTotal),
        totalExposure: canonical(vatTotal.plus(citTotal)),
        affectedDocumentIds: sortUniqueIds(cluster.map((c) => c.id)),
        sellerKey,
        sellerTaxCode: bucket.sellerTaxCode,
        partyId: bucket.partyId,
        remediationVi:
          'Kiểm tra cụm hóa đơn 4-5 triệu đồng trong 7 ngày của cùng nhà cung cấp; bổ sung chứng từ thanh toán không dùng tiền mặt (UNC) hoặc giải trình lý do mua tách đợt để tránh bị loại khấu trừ GTGT và chi phí TNDN.',
        remediationEn:
          'Review this cluster of 4M-4.99M VND invoices from the same seller within 7 days; attach non-cash bank transfer proof or document distinct commercial deliveries to avoid VAT and CIT disallowance.',
        metrics: {
          invoiceCount: cluster.length,
          clusterTotal: canonical(clusterTotal),
          windowFrom: firstInCluster.invoiceDate,
          windowTo: lastInCluster.invoiceDate,
        },
      });
    }
  }

  // -------------------------------------------------------------------------
  // Pattern 2: round_service_undocumented
  // Non-voided service/expense invoices (>= 10M single or >= 50M monthly per
  // seller) with exact round-million totals and no supporting evidence linked.
  // -------------------------------------------------------------------------
  const singleServiceMin = money(ROUND_SERVICE_SINGLE_MIN);
  const monthlyServiceMin = money(ROUND_SERVICE_MONTHLY_MIN);

  const serviceBySellerMonth = new Map<
    string,
    {
      sellerKey: string;
      sellerTaxCode: string | null;
      partyId: string | null;
      month: string;
      docs: SupplierRiskDocumentInput[];
    }
  >();

  for (const doc of liveDocs) {
    if (!inPeriod(doc.invoiceDate, periodFrom, periodTo)) continue;
    if (!doc.isServiceOrExpense) continue;
    if (doc.hasSupportingEvidence) continue;
    const total = money(doc.total);
    if (!isExactRoundMillion(total)) continue;

    const seller = normalizeSellerKey(doc.sellerTaxCode, doc.partyId);
    const sellerKey = seller?.key ?? `doc:${doc.id}`;
    const month = doc.invoiceDate.slice(0, 7);
    const groupKey = `${sellerKey}\0${month}`;

    const existing = serviceBySellerMonth.get(groupKey);
    if (existing) {
      existing.docs.push(doc);
      if (existing.sellerTaxCode === null && seller?.normalizedTaxCode) {
        existing.sellerTaxCode = seller.normalizedTaxCode;
      }
    } else {
      serviceBySellerMonth.set(groupKey, {
        sellerKey,
        sellerTaxCode: seller?.normalizedTaxCode ?? null,
        partyId: doc.partyId,
        month,
        docs: [doc],
      });
    }
  }

  for (const group of serviceBySellerMonth.values()) {
    let monthlyTotal = money(0);
    const singleHits: SupplierRiskDocumentInput[] = [];
    for (const doc of group.docs) {
      const total = money(doc.total);
      monthlyTotal = monthlyTotal.plus(total);
      if (total.greaterThanOrEqualTo(singleServiceMin)) {
        singleHits.push(doc);
      }
    }
    const monthlyTriggered = monthlyTotal.greaterThanOrEqualTo(monthlyServiceMin);
    const flagged = monthlyTriggered ? group.docs : singleHits;
    if (flagged.length === 0) continue;

    let vatTotal = money(0);
    let citTotal = money(0);
    let flaggedTotal = money(0);
    let latestDate = flagged[0]?.invoiceDate ?? asOfDate;

    for (const doc of flagged) {
      if (doc.invoiceDate > latestDate) latestDate = doc.invoiceDate;
      flaggedTotal = flaggedTotal.plus(money(doc.total));
      const vat = roundVnd(Decimal.max(money(0), money(doc.vatAmount)));
      const cit = roundVnd(Decimal.max(money(0), money(doc.subtotal)).times(citRate));
      vatTotal = vatTotal.plus(vat);
      citTotal = citTotal.plus(cit);
      recordDocExposure(doc.id, vat, cit);
    }

    const triggerKind =
      monthlyTriggered && singleHits.length > 0
        ? 'both'
        : monthlyTriggered
          ? 'monthly_50m'
          : 'single_10m';

    findings.push({
      code: 'round_service_undocumented',
      severity: monthlyTriggered ? 'high' : 'medium',
      legalRefId: resolveCitDeductibilityLegalRefId(latestDate),
      asOfDate: latestDate,
      vatExposure: canonical(vatTotal),
      citExposure: canonical(citTotal),
      totalExposure: canonical(vatTotal.plus(citTotal)),
      affectedDocumentIds: sortUniqueIds(flagged.map((d) => d.id)),
      sellerKey: group.sellerKey,
      sellerTaxCode: group.sellerTaxCode,
      partyId: group.partyId,
      remediationVi:
        'Bổ sung hợp đồng dịch vụ, biên bản nghiệm thu/bàn giao và chứng từ liên quan cho hóa đơn dịch vụ số tròn triệu để chứng minh chi phí thực tế theo Thông tư 96/2015/TT-BTC.',
      remediationEn:
        'Attach service contracts, delivery/acceptance minutes, and supporting documentation for round-million service invoices to substantiate CIT deductibility under Circular 96/2015/TT-BTC.',
      metrics: {
        invoiceCount: flagged.length,
        flaggedTotal: canonical(flaggedTotal),
        monthlyTotal: canonical(monthlyTotal),
        month: group.month,
        triggerKind,
      },
    });
  }

  // -------------------------------------------------------------------------
  // Pattern 3: deferred_5m_overdue_or_no_contract
  // Non-voided purchase invoices >= statutory non-cash threshold (5M from
  // 2025-07-01; 20M prior) that are deferred/unpaid without full non-cash
  // settlement and are either past due_date or missing a contract/PO ref.
  // -------------------------------------------------------------------------
  const deferredBySeller = new Map<
    string,
    {
      sellerTaxCode: string | null;
      partyId: string | null;
      docs: Array<{
        doc: SupplierRiskDocumentInput;
        overdue: boolean;
        missingContract: boolean;
        daysOverdue: number;
        vat: DecimalValue;
        cit: DecimalValue;
        unsettledTotal: DecimalValue;
      }>;
    }
  >();

  for (const doc of liveDocs) {
    if (!inPeriod(doc.invoiceDate, periodFrom, periodTo)) continue;
    const threshold = nonCashThreshold(doc.invoiceDate);
    if (money(doc.total).lessThan(money(threshold.amount))) continue;

    const exp = unsettledAmounts(doc, citRate);
    if (!exp.unsettledTotal.greaterThan(0)) continue;

    const isDeferred = doc.dueDate !== null || paymentMethodKind(doc.paymentMethod) !== 'cash';
    if (!isDeferred) continue;

    const overdue = doc.dueDate !== null && doc.dueDate < asOfDate;
    const missingContract = !doc.hasContractOrPoRef;
    if (!overdue && !missingContract) continue;

    const daysOverdue = overdue && doc.dueDate !== null ? Math.max(0, daysBetweenIso(doc.dueDate, asOfDate)) : 0;
    const seller = normalizeSellerKey(doc.sellerTaxCode, doc.partyId);
    const sellerKey = seller?.key ?? `doc:${doc.id}`;

    const entry = {
      doc,
      overdue,
      missingContract,
      daysOverdue,
      vat: exp.vat,
      cit: exp.cit,
      unsettledTotal: exp.unsettledTotal,
    };
    const existing = deferredBySeller.get(sellerKey);
    if (existing) {
      existing.docs.push(entry);
      if (existing.sellerTaxCode === null && seller?.normalizedTaxCode) {
        existing.sellerTaxCode = seller.normalizedTaxCode;
      }
    } else {
      deferredBySeller.set(sellerKey, {
        sellerTaxCode: seller?.normalizedTaxCode ?? null,
        partyId: doc.partyId,
        docs: [entry],
      });
    }
  }

  for (const [sellerKey, group] of deferredBySeller.entries()) {
    let vatTotal = money(0);
    let citTotal = money(0);
    let unsettledTotal = money(0);
    let overdueCount = 0;
    let missingContractCount = 0;
    let maxDaysOverdue = 0;
    let latestInvoiceDate = group.docs[0]?.doc.invoiceDate ?? asOfDate;

    for (const item of group.docs) {
      if (item.doc.invoiceDate > latestInvoiceDate) latestInvoiceDate = item.doc.invoiceDate;
      vatTotal = vatTotal.plus(item.vat);
      citTotal = citTotal.plus(item.cit);
      unsettledTotal = unsettledTotal.plus(item.unsettledTotal);
      if (item.overdue) {
        overdueCount += 1;
        if (item.daysOverdue > maxDaysOverdue) maxDaysOverdue = item.daysOverdue;
      }
      if (item.missingContract) missingContractCount += 1;
      recordDocExposure(item.doc.id, item.vat, item.cit);
    }

    findings.push({
      code: 'deferred_5m_overdue_or_no_contract',
      severity: overdueCount > 0 ? 'high' : 'medium',
      legalRefId: resolveNonCashPaymentLegalRefId(latestInvoiceDate),
      asOfDate: latestInvoiceDate,
      vatExposure: canonical(vatTotal),
      citExposure: canonical(citTotal),
      totalExposure: canonical(vatTotal.plus(citTotal)),
      affectedDocumentIds: sortUniqueIds(group.docs.map((d) => d.doc.id)),
      sellerKey,
      sellerTaxCode: group.sellerTaxCode,
      partyId: group.partyId,
      remediationVi:
        overdueCount > 0
          ? 'Hóa đơn trả chậm từ ngưỡng không dùng tiền mặt đã quá hạn thanh toán nhưng chưa có chứng từ ngân hàng; cần hoàn tất chuyển khoản hoặc lập phụ lục gia hạn hợp đồng và kê khai điều chỉnh giảm thuế GTGT nếu quá hạn.'
          : 'Bổ sung hợp đồng mua bán hoặc đơn đặt hàng (PO) có điều khoản thanh toán trả chậm để giữ quyền khấu trừ thuế GTGT đầu vào trong thời hạn thanh toán.',
      remediationEn:
        overdueCount > 0
          ? 'Deferred purchase invoice(s) at or above the non-cash threshold are past due without full bank settlement; complete bank payment or execute a contract extension addendum and review VAT adjustment obligations.'
          : 'Attach a written contract or purchase order specifying deferred payment terms to substantiate provisional input VAT deduction prior to settlement.',
      metrics: {
        invoiceCount: group.docs.length,
        unsettledTotal: canonical(unsettledTotal),
        overdueCount,
        missingContractCount,
        maxDaysOverdue,
        evaluatedAsOfDate: asOfDate,
      },
    });
  }

  // -------------------------------------------------------------------------
  // Pattern 4: risky_seller_mst
  // Non-voided purchase invoices whose seller MST carries an inactive,
  // abandoned/absconded, suspended, or not-found status in existing metadata.
  // -------------------------------------------------------------------------
  const riskyBySeller = new Map<
    string,
    {
      sellerTaxCode: string | null;
      partyId: string | null;
      mstStatus: string;
      docs: SupplierRiskDocumentInput[];
    }
  >();

  for (const doc of liveDocs) {
    if (!inPeriod(doc.invoiceDate, periodFrom, periodTo)) continue;
    const status = doc.sellerMstStatus ?? classifyMstOperatingStatus(doc.sellerMstStatusText);
    const risky = isMstRiskStatus(status) || doc.sellerMstNotFound === true;
    if (!risky) continue;

    const effectiveStatus = isMstRiskStatus(status) ? status : 'not_found';
    const seller = normalizeSellerKey(doc.sellerTaxCode, doc.partyId);
    const sellerKey = seller?.key ?? `doc:${doc.id}`;

    const existing = riskyBySeller.get(sellerKey);
    if (existing) {
      existing.docs.push(doc);
      if (existing.sellerTaxCode === null && seller?.normalizedTaxCode) {
        existing.sellerTaxCode = seller.normalizedTaxCode;
      }
    } else {
      riskyBySeller.set(sellerKey, {
        sellerTaxCode: seller?.normalizedTaxCode ?? null,
        partyId: doc.partyId,
        mstStatus: effectiveStatus,
        docs: [doc],
      });
    }
  }

  for (const [sellerKey, group] of riskyBySeller.entries()) {
    let vatTotal = money(0);
    let citTotal = money(0);
    let invoiceTotal = money(0);
    let latestDate = group.docs[0]?.invoiceDate ?? asOfDate;

    for (const doc of group.docs) {
      if (doc.invoiceDate > latestDate) latestDate = doc.invoiceDate;
      invoiceTotal = invoiceTotal.plus(money(doc.total));
      const vat = roundVnd(Decimal.max(money(0), money(doc.vatAmount)));
      const cit = roundVnd(Decimal.max(money(0), money(doc.subtotal)).times(citRate));
      vatTotal = vatTotal.plus(vat);
      citTotal = citTotal.plus(cit);
      recordDocExposure(doc.id, vat, cit);
    }

    findings.push({
      code: 'risky_seller_mst',
      severity: 'high',
      legalRefId: 'vn/nd/123-2020-cp/art-10',
      asOfDate: latestDate,
      vatExposure: canonical(vatTotal),
      citExposure: canonical(citTotal),
      totalExposure: canonical(vatTotal.plus(citTotal)),
      affectedDocumentIds: sortUniqueIds(group.docs.map((d) => d.id)),
      sellerKey,
      sellerTaxCode: group.sellerTaxCode,
      partyId: group.partyId,
      remediationVi:
        'Nhà cung cấp có mã số thuế ngừng hoạt động, tạm ngừng hoặc bỏ địa chỉ đăng ký; đối chiếu thời điểm phát hành hóa đơn trên cổng thuế, chuẩn bị hồ sơ chứng minh giao dịch thực tế hoặc loại khỏi khấu trừ GTGT/TNDN.',
      remediationEn:
        'Seller tax code is flagged inactive, suspended, abandoned, or not found; verify invoice issuance timing against the tax portal, compile proof of genuine delivery/payment, or exclude from VAT/CIT deductions.',
      metrics: {
        invoiceCount: group.docs.length,
        invoiceTotal: canonical(invoiceTotal),
        mstStatus: group.mstStatus,
      },
    });
  }

  // Deterministic ordering: highest severity -> highest totalExposure -> code -> sellerKey.
  findings.sort((a, b) => {
    const sev = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (sev !== 0) return sev;
    const expCmp = money(b.totalExposure).comparedTo(money(a.totalExposure));
    if (expCmp !== 0) return expCmp;
    if (a.code !== b.code) return a.code < b.code ? -1 : 1;
    return a.sellerKey < b.sellerKey ? -1 : a.sellerKey > b.sellerKey ? 1 : 0;
  });

  const cappedTruncated = findings.length > cap || options.sourceTruncated === true;
  const boundedFindings = findings.slice(0, cap);

  // Compute summary totals over the full pre-cap findings & docExposure set so limit slicing
  // does not distort aggregate counts or total VAT/CIT exposure metrics.
  const byCode: Record<SupplierRiskCode, number> = {
    split_5m_cluster: 0,
    round_service_undocumented: 0,
    deferred_5m_overdue_or_no_contract: 0,
    risky_seller_mst: 0,
  };
  let highCount = 0;
  let mediumCount = 0;
  let lowCount = 0;
  for (const f of findings) {
    byCode[f.code] += 1;
    if (f.severity === 'high') highCount += 1;
    else if (f.severity === 'medium') mediumCount += 1;
    else lowCount += 1;
  }

  let totalVat = money(0);
  let totalCit = money(0);
  for (const exp of docExposure.values()) {
    totalVat = totalVat.plus(exp.vat);
    totalCit = totalCit.plus(exp.cit);
  }

  return {
    asOfDate,
    findings: boundedFindings,
    summary: {
      totalFindings: findings.length,
      highCount,
      mediumCount,
      lowCount,
      byCode,
      totalVatExposure: canonical(totalVat),
      totalCitExposure: canonical(totalCit),
      totalExposure: canonical(totalVat.plus(totalCit)),
      affectedDocumentCount: docExposure.size,
      scannedDocumentCount: liveDocs.length,
      truncated: cappedTruncated,
    },
  };
}

export interface UnverifiedSupplierMstWarning {
  readonly code: 'SUPPLIER_MST_STATUS_UNVERIFIED';
  readonly status: 'missing_source';
  readonly documentId: string;
  readonly sellerTaxCode: string | null;
}

// Emits explicit missing_source warnings for live purchase documents whose seller MST status could not be verified,
// without fabricating an 'active' status or altering the 4 canonical supplier-risk scan codes.
export function collectUnverifiedSupplierMstWarnings(
  documents: readonly SupplierRiskDocumentInput[],
): UnverifiedSupplierMstWarning[] {
  const warnings: UnverifiedSupplierMstWarning[] = [];
  for (const doc of documents) {
    if (doc.voided === true) continue;
    const status = doc.sellerMstStatus ?? classifyMstOperatingStatus(doc.sellerMstStatusText);
    const hasRisk = isMstRiskStatus(status) || doc.sellerMstNotFound === true;
    if (hasRisk) continue;
    if (doc.sellerMstMissingSource === true || status === 'unknown') {
      warnings.push({
        code: 'SUPPLIER_MST_STATUS_UNVERIFIED',
        status: 'missing_source',
        documentId: doc.id,
        sellerTaxCode: doc.sellerTaxCode,
      });
    }
  }
  return warnings;
}
