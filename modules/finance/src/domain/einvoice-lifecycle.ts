// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain helpers for monotonic e-invoice lifecycle tracking and PMKT export gating (Wave 32-1, #13399).
// Blocks PMKT exports (MISA SME, Fast Accounting, Bravo) whenever a cancelled or replaced invoice
// still has an active approved/posted voucher. All money math uses decimal.js strictly.
// Strictly pure (no @ludy/einvoice or runtime imports; obeys depcruise domain-pure rule).
import { money, normalizeNumber, parseTaxCode, type Money } from '@ludy/l10n-vn';
import { canonical } from './money.ts';
import { invoiceSymbol } from './portal-reconcile.ts';

export type LifecycleStatus =
  | 'active'
  | 'adjusted_original'
  | 'adjusted'
  | 'replaced'
  | 'cancelled';

const LIFECYCLE_STATUS_RANK: Readonly<Record<LifecycleStatus, number>> = Object.freeze({
  active: 0,
  adjusted_original: 1,
  adjusted: 2,
  replaced: 3,
  cancelled: 4,
});

export function isTerminalLifecycleStatus(
  status: LifecycleStatus,
): status is 'cancelled' | 'replaced' {
  return status === 'cancelled' || status === 'replaced';
}

export function mergeLifecycleStatus(
  current: LifecycleStatus,
  incoming: LifecycleStatus,
): LifecycleStatus {
  return LIFECYCLE_STATUS_RANK[incoming] > LIFECYCLE_STATUS_RANK[current] ? incoming : current;
}

export const EINVOICE_LIFECYCLE_EXPORT_BLOCKED_CODE = 'EINVOICE_LIFECYCLE_EXPORT_BLOCKED';

export interface LifecycleExportVoucherInput {
  readonly documentId: string;
  readonly voucherNo: string;
  readonly legalEntityId: string;
  readonly direction: 'purchase' | 'sale';
  readonly sellerTaxCode: string | null;
  readonly invoiceSeries: string;
  readonly invoiceNumber: string;
  readonly amount: Money;
  readonly approvedOrPosted: boolean;
  readonly voidedOrReversed?: boolean | undefined;
}

export interface LifecycleStatusRecordInput {
  readonly legalEntityId: string;
  readonly sellerTaxCode: string | null;
  readonly invoiceSeries: string;
  readonly invoiceNumber: string;
  readonly status: LifecycleStatus;
  readonly rawStatus?: string | null | undefined;
  readonly documentId?: string | null | undefined;
}

export interface LifecycleExportBlockingFinding {
  readonly code: typeof EINVOICE_LIFECYCLE_EXPORT_BLOCKED_CODE;
  readonly severity: 'high';
  readonly blocking: true;
  readonly legalEntityId: string;
  readonly documentId: string;
  readonly voucherNo: string;
  readonly invoiceSeries: string;
  readonly invoiceNumber: string;
  readonly sellerTaxCode: string | null;
  readonly lifecycleStatus: Extract<LifecycleStatus, 'cancelled' | 'replaced'>;
  readonly amount: Money;
  readonly remediationVi: string;
  readonly remediationEn: string;
}

export interface LifecycleExportGateResult {
  readonly blocked: boolean;
  readonly checkedVoucherCount: number;
  readonly blockingFindings: readonly LifecycleExportBlockingFinding[];
  readonly blockedTotalAmount: Money;
}

function normalizeTaxKey(raw: string | null | undefined): string {
  if (!raw) return '';
  const parsed = parseTaxCode(raw);
  return parsed ? parsed.normalized : raw.replace(/[\s.]/g, '').toUpperCase();
}

export function lifecycleMatchKey(
  legalEntityId: string,
  sellerTaxCode: string | null | undefined,
  series: string,
  number: string,
): string {
  const sym = invoiceSymbol(null, series);
  return JSON.stringify([
    legalEntityId.toLowerCase(),
    normalizeTaxKey(sellerTaxCode),
    sym.series,
    normalizeNumber(number),
  ]);
}

export function looseLifecycleMatchKey(
  legalEntityId: string,
  series: string,
  number: string,
): string {
  const sym = invoiceSymbol(null, series);
  return JSON.stringify([
    legalEntityId.toLowerCase(),
    sym.series,
    normalizeNumber(number),
  ]);
}

// Evaluates whether any approved/posted (non-voided, non-reversed) voucher scheduled for PMKT export
// corresponds to a cancelled or replaced invoice in the same legal entity.
// Adjusted and adjusted_original invoices remain exportable.
export function evaluateLifecycleExportGate(
  vouchers: readonly LifecycleExportVoucherInput[],
  lifecycleRecords: readonly LifecycleStatusRecordInput[],
): LifecycleExportGateResult {
  const byDocId = new Map<string, LifecycleStatus>();
  const byExactKey = new Map<string, LifecycleStatus>();
  const byLooseKey = new Map<string, LifecycleStatus>();
  const looseKeySellerCount = new Map<string, Set<string>>();

  for (const rec of lifecycleRecords) {
    if (rec.documentId) {
      const idKey = `${rec.legalEntityId.toLowerCase()}:${rec.documentId.toLowerCase()}`;
      const prev = byDocId.get(idKey);
      byDocId.set(idKey, prev ? mergeLifecycleStatus(prev, rec.status) : rec.status);
    }

    const exactKey = lifecycleMatchKey(rec.legalEntityId, rec.sellerTaxCode, rec.invoiceSeries, rec.invoiceNumber);
    const prevExact = byExactKey.get(exactKey);
    byExactKey.set(exactKey, prevExact ? mergeLifecycleStatus(prevExact, rec.status) : rec.status);

    const looseKey = looseLifecycleMatchKey(rec.legalEntityId, rec.invoiceSeries, rec.invoiceNumber);
    const normSeller = normalizeTaxKey(rec.sellerTaxCode);
    const sellerSet = looseKeySellerCount.get(looseKey) ?? new Set<string>();
    sellerSet.add(normSeller);
    looseKeySellerCount.set(looseKey, sellerSet);

    const prevLoose = byLooseKey.get(looseKey);
    byLooseKey.set(looseKey, prevLoose ? mergeLifecycleStatus(prevLoose, rec.status) : rec.status);
  }

  const findings: LifecycleExportBlockingFinding[] = [];
  let blockedTotal = money(0);
  let checkedVoucherCount = 0;

  for (const voucher of vouchers) {
    if (!voucher.approvedOrPosted || voucher.voidedOrReversed === true) continue;
    checkedVoucherCount += 1;

    const idKey = `${voucher.legalEntityId.toLowerCase()}:${voucher.documentId.toLowerCase()}`;
    const exactKey = lifecycleMatchKey(
      voucher.legalEntityId,
      voucher.sellerTaxCode,
      voucher.invoiceSeries,
      voucher.invoiceNumber,
    );
    const looseKey = looseLifecycleMatchKey(voucher.legalEntityId, voucher.invoiceSeries, voucher.invoiceNumber);

    const byId = byDocId.get(idKey);
    const byKey = byExactKey.get(exactKey);
    // Merge monotonically when both documentId-linked and key-matched records exist so a stale
    // active documentId record can never mask a terminal cancelled/replaced portal record.
    let status: LifecycleStatus | undefined =
      byId && byKey ? mergeLifecycleStatus(byId, byKey) : (byId ?? byKey);
    if (!normalizeTaxKey(voucher.sellerTaxCode)) {
      const sellers = looseKeySellerCount.get(looseKey);
      if (sellers && sellers.size === 1) {
        const byLoose = byLooseKey.get(looseKey);
        if (byLoose) {
          status = status ? mergeLifecycleStatus(status, byLoose) : byLoose;
        }
      }
    }

    if (!status || !isTerminalLifecycleStatus(status)) continue;

    const amount = money(voucher.amount).abs();
    blockedTotal = blockedTotal.plus(amount);

    findings.push({
      code: EINVOICE_LIFECYCLE_EXPORT_BLOCKED_CODE,
      severity: 'high',
      blocking: true,
      legalEntityId: voucher.legalEntityId,
      documentId: voucher.documentId,
      voucherNo: voucher.voucherNo,
      invoiceSeries: voucher.invoiceSeries,
      invoiceNumber: voucher.invoiceNumber,
      sellerTaxCode: voucher.sellerTaxCode,
      lifecycleStatus: status,
      amount: canonical(amount),
      remediationVi:
        status === 'cancelled'
          ? 'Hóa đơn đã bị hủy nhưng chứng từ vẫn đang ở trạng thái đã duyệt/ghi sổ. Hãy đảo hoặc hủy chứng từ trước khi xuất PMKT.'
          : 'Hóa đơn đã bị thay thế nhưng chứng từ gốc vẫn đang ở trạng thái đã duyệt/ghi sổ. Hãy đảo chứng từ gốc và hạch toán hóa đơn thay thế trước khi xuất PMKT.',
      remediationEn:
        status === 'cancelled'
          ? 'Invoice is cancelled while its voucher remains approved/posted. Reverse or void the voucher before exporting to accounting software.'
          : 'Invoice has been replaced while the original voucher remains approved/posted. Reverse the original voucher and book the replacement before exporting.',
    });
  }

  findings.sort((a, b) => {
    if (a.voucherNo !== b.voucherNo) return a.voucherNo < b.voucherNo ? -1 : 1;
    return a.documentId < b.documentId ? -1 : a.documentId > b.documentId ? 1 : 0;
  });

  return {
    blocked: findings.length > 0,
    checkedVoucherCount,
    blockingFindings: findings,
    blockedTotalAmount: canonical(blockedTotal),
  };
}
