// SPDX-License-Identifier: AGPL-3.0-only
// Mobile e-invoice issue approval card presentation and guard tests (#2636, #5454).
import { describe, expect, it } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import type { EinvoiceIssueDetail, InboxDetail } from '../src/screens/approvals/model.ts';
import { buildEinvoiceIssueCardView, resolveInboxActionGuards } from '../src/screens/approvals/view-state.ts';

function makeEinvoiceDetail(overrides: Partial<EinvoiceIssueDetail> = {}): EinvoiceIssueDetail {
  return {
    draftId: '00000000-0000-4000-8000-0000000000d1',
    state: 'draft',
    date: '2026-11-30',
    saleDate: null,
    lateReason: null,
    currency: 'VND',
    total: '1100000',
    lineCount: 1,
    sellerName: 'Công ty Phát Hành Thử',
    buyerKind: 'business',
    buyerName: 'Công ty Mua Thử',
    buyerTaxCode: '0101234564',
    series: '1/C26TAA',
    subtotal: '1000000',
    vatAmount: '100000',
    lines: [
      {
        lineNo: 1,
        description: 'Dịch vụ tư vấn',
        unit: 'lần',
        quantity: '1',
        unitPrice: '1000000',
        vatRate: '10%',
        amount: '1000000',
        vatAmount: '100000',
      },
    ],
    sourceOrderIds: [],
    current: true,
    ...overrides,
  };
}

function makeEinvoiceInboxDetail(overrides: Partial<InboxDetail> = {}): InboxDetail {
  return {
    id: '00000000-0000-4000-8000-0000000000a1',
    kind: 'finance.einvoice_issue',
    status: 'pending',
    title: 'Phát hành hóa đơn 001',
    direction: null,
    revision: 1,
    sellerName: null,
    buyerName: null,
    legalEntityId: '00000000-0000-4000-8000-0000000000e1',
    total: null,
    issueDate: null,
    failedChecks: 0,
    warnChecks: 0,
    anomalyChecks: 0,
    unclassifiedLines: 0,
    learnedRuleIds: [],
    otherRuleLines: 0,
    signatureStatus: null,
    duplicateOf: null,
    createdAt: '2026-11-30T07:00:00Z',
    requestedByAgent: null,
    requestedByMcp: null,
    extracted: false,
    expiredAfterDays: null,
    voided: false,
    payload: null,
    reversal: null,
    voucher: null,
    journalVoucher: null,
    supplierPayment: null,
    engage: null,
    error: null,
    file: null,
    readFromFile: null,
    decidedAt: null,
    decisionNote: null,
    result: null,
    canApprove: true,
    approveReason: 'ok',
    coAuthor: false,
    canEdit: false,
    canReject: true,
    canResubmit: false,
    resubmittedAs: null,
    resubmittedFrom: null,
    extraction: null,
    canReextract: false,
    originals: [],
    ...overrides,
  };
}

describe('mobile e-invoice issue approval card view', () => {
  it('displays sellerName cleanly in Vietnamese and English when present', () => {
    const detail = makeEinvoiceDetail();
    const viView = buildEinvoiceIssueCardView(detail, {
      locale: 'vi',
      t: createTranslator('vi'),
      showAllLines: false,
      initialLinesPreview: 25,
    });
    expect(viView.sellerLabel).toBe('Người bán: Công ty Phát Hành Thử');
    expect(viView.buyerName).toBe('Công ty Mua Thử');
    expect(viView.buyerTaxCodeLabel).toBe('Mã số thuế: 0101234564');
    expect(viView.totalText).toBe('1.100.000 ₫');
    expect(viView.visibleLines).toEqual([{ lineNo: 1, text: '1. Dịch vụ tư vấn: 1.000.000 ₫' }]);
    expect(viView.showAllLinesLabel).toBeNull();

    const enView = buildEinvoiceIssueCardView(
      makeEinvoiceDetail({ sellerName: '  Chi nhánh Miền Nam  ' }),
      {
        locale: 'en',
        t: createTranslator('en'),
        showAllLines: false,
        initialLinesPreview: 25,
      },
    );
    expect(enView.sellerLabel).toBe('Seller: Chi nhánh Miền Nam');
    expect(enView.buyerTaxCodeLabel).toBe('Tax code: 0101234564');
    expect(enView.totalText).toBe('1,100,000 ₫');
  });

  it('omits sellerLabel, buyerName, and buyerTaxCodeLabel when null or blank', () => {
    const view = buildEinvoiceIssueCardView(
      makeEinvoiceDetail({ sellerName: null, buyerName: '   ', buyerTaxCode: '' }),
      {
        locale: 'vi',
        t: createTranslator('vi'),
        showAllLines: false,
        initialLinesPreview: 25,
      },
    );
    expect(view.sellerLabel).toBeNull();
    expect(view.buyerName).toBeNull();
    expect(view.buyerTaxCodeLabel).toBeNull();

    const blankSellerView = buildEinvoiceIssueCardView(makeEinvoiceDetail({ sellerName: '   ' }), {
      locale: 'en',
      t: createTranslator('en'),
      showAllLines: false,
      initialLinesPreview: 25,
    });
    expect(blankSellerView.sellerLabel).toBeNull();
  });

  it('truncates lines until showAllLines is enabled and formats the expand button label', () => {
    const lines = Array.from({ length: 27 }, (_, idx) => ({
      lineNo: idx + 1,
      description: `Hàng hóa ${idx + 1}`,
      unit: 'cái',
      quantity: '1',
      unitPrice: '10000',
      vatRate: '10%',
      amount: '10000',
      vatAmount: '1000',
    }));
    const detail = makeEinvoiceDetail({ lineCount: 27, lines });

    const collapsed = buildEinvoiceIssueCardView(detail, {
      locale: 'vi',
      t: createTranslator('vi'),
      showAllLines: false,
      initialLinesPreview: 25,
    });
    expect(collapsed.visibleLines).toHaveLength(25);
    expect(collapsed.showAllLinesLabel).toBe('Xem đủ tất cả 27 dòng');

    const expanded = buildEinvoiceIssueCardView(detail, {
      locale: 'en',
      t: createTranslator('en'),
      showAllLines: true,
      initialLinesPreview: 25,
    });
    expect(expanded.visibleLines).toHaveLength(27);
    expect(expanded.showAllLinesLabel).toBeNull();
  });

  it('keeps e-invoice approval gated until einvoice issueRequest finishes loading', () => {
    const detail = makeEinvoiceInboxDetail();
    const loadingGuards = resolveInboxActionGuards(detail, {
      isOffline: false,
      editingAccounts: false,
      acceptFailedChecks: false,
      acceptUnverifiedSig: false,
      einvoiceLoaded: false,
    });
    expect(loadingGuards.payloadReady).toBe(false);
    expect(loadingGuards.canApproveNow).toBe(false);
    expect(loadingGuards.showWebPrimary).toBe(true);

    const readyGuards = resolveInboxActionGuards(detail, {
      isOffline: false,
      editingAccounts: false,
      acceptFailedChecks: false,
      acceptUnverifiedSig: false,
      einvoiceLoaded: true,
    });
    expect(readyGuards.payloadReady).toBe(true);
    expect(readyGuards.canApproveNow).toBe(true);
    expect(readyGuards.canRejectNow).toBe(true);
    expect(readyGuards.showWebPrimary).toBe(false);

    const fourEyesGuards = resolveInboxActionGuards(
      makeEinvoiceInboxDetail({ canApprove: false, approveReason: 'four_eyes' }),
      {
        isOffline: false,
        editingAccounts: false,
        acceptFailedChecks: false,
        acceptUnverifiedSig: false,
        einvoiceLoaded: true,
      },
    );
    expect(fourEyesGuards.needsFourEyes).toBe(true);
    expect(fourEyesGuards.canApproveNow).toBe(false);
    expect(fourEyesGuards.showWebPrimary).toBe(true);
  });
});
