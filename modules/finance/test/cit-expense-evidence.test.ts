// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 8A-1 (issue #11093):
// Pure deterministic CIT deductible expense evidence rule engine across all 6 VN categories,
// bitemporal 5M/20M thresholds, same-day seller aggregates, diacritic-folded file matching,
// Wave 6A status transitions, decimal.js CIT exposure, and non-bank Vietnamese reminder drafts.
import { describe, expect, it } from 'vitest';
import {
  invoiceNumberNeedles,
  matchTaxFilingReceiptForDoc,
} from '../src/cit-expense-evidence.ts';
import {
  BUYER_INTERNAL_CIT_EVIDENCE_KINDS,
  buildCitEvidenceReminderDraftVi,
  evaluateCitExpenseEvidence,
  matchEvidenceFileKinds,
  type CitEvidenceDocumentInput,
} from '../src/domain/cit-expense-evidence.ts';

function makeDoc(overrides: Partial<CitEvidenceDocumentInput> = {}): CitEvidenceDocumentInput {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    partyId: '00000000-0000-4000-8000-000000000101',
    partyKind: 'organization',
    sellerName: 'Công ty TNHH Minh Phát',
    sellerTaxCode: '0101234567',
    invoiceSeries: '1C26TAA',
    invoiceNumber: '0000101',
    invoiceDate: '2026-07-10',
    entryDate: '2026-07-10',
    dueDate: null,
    currency: 'VND',
    subtotal: '6000000',
    vatAmount: '600000',
    total: '6600000',
    foreignTotal: null,
    paymentMethod: 'TM/CK',
    debitAccounts: ['6422'],
    lineDescriptions: ['Văn phòng phẩm định kỳ'],
    entryDescription: null,
    paidByInputVatCheck: false,
    supplierPaymentSettledVnd: '0',
    supplierPaymentSettledForeign: '0',
    bankVoucherSettledVnd: '0',
    hasFixedAssetRecord: false,
    hasPurchaseLineSourceLink: false,
    bankLineId: null,
    bankLineMatchKind: 'none',
    documentRequest: null,
    candidateFiles: [],
    ...overrides,
  };
}

const BASE_OPTS = {
  month: '2026-07',
  legalEntityId: '00000000-0000-4000-8000-000000000999',
  asOfDate: '2026-07-31',
};

describe('cit-expense-evidence domain engine (#11093)', () => {
  it('enforces bitemporal 5M (>= 2025-07-01) vs 20M (< 2025-07-01) non-cash threshold and deferred contract requirement', () => {
    // Post-2025-07-01: 5,000,000 VND triggers non_cash_over_threshold + vn/nd/181-2025-nd-cp/art-26
    const postRes = evaluateCitExpenseEvidence(
      [
        makeDoc({
          id: '00000000-0000-4000-8000-000000000010',
          invoiceDate: '2025-07-01',
          dueDate: '2025-07-31',
          subtotal: '4545455',
          vatAmount: '454545',
          total: '5000000',
        }),
      ],
      { ...BASE_OPTS, month: '2025-07', asOfDate: '2025-07-31' },
    );
    expect(postRes.invoices).toHaveLength(1);
    const postInv = postRes.invoices[0]!;
    expect(postInv.categories).toEqual(['non_cash_over_threshold']);
    expect(postInv.legalRefIds).toContain('vn/nd/181-2025-nd-cp/art-26');
    expect(postInv.items.map((i) => i.kind)).toEqual(['non_cash_payment', 'contract_or_po']);
    expect(postInv.sameDayAggregateTriggered).toBe(false);
    // 20% of 4,545,455 = 909,091 VND
    expect(postInv.citExposure).toBe('909091');

    // Pre-2025-07-01: distinct sellers so single-invoice threshold is tested independently of same-day aggregation.
    // 15,000,000 VND is below 20M -> NOT flagged; 20,000,000 VND IS flagged with vn/tt/219-2013-btc/art-15
    const preRes = evaluateCitExpenseEvidence(
      [
        makeDoc({
          id: '00000000-0000-4000-8000-000000000011',
          partyId: '00000000-0000-4000-8000-000000000111',
          sellerTaxCode: '0101111111',
          invoiceDate: '2025-06-30',
          subtotal: '13636364',
          vatAmount: '1363636',
          total: '15000000',
        }),
        makeDoc({
          id: '00000000-0000-4000-8000-000000000012',
          partyId: '00000000-0000-4000-8000-000000000112',
          sellerTaxCode: '0102222222',
          invoiceDate: '2025-06-30',
          subtotal: '18181818',
          vatAmount: '1818182',
          total: '20000000',
        }),
      ],
      { ...BASE_OPTS, month: '2025-06', asOfDate: '2025-06-30' },
    );
    expect(preRes.invoices).toHaveLength(1);
    expect(preRes.invoices[0]!.documentId).toBe('00000000-0000-4000-8000-000000000012');
    expect(preRes.invoices[0]!.legalRefIds).toContain('vn/tt/219-2013-btc/art-15');
    expect(preRes.invoices[0]!.items.map((i) => i.kind)).toEqual(['non_cash_payment']);
  });

  it('detects same-day seller aggregate >= 5M VND across split invoices from the same MST', () => {
    const res = evaluateCitExpenseEvidence(
      [
        makeDoc({
          id: '00000000-0000-4000-8000-000000000021',
          invoiceNumber: '0000201',
          invoiceDate: '2026-07-12',
          subtotal: '2500000',
          vatAmount: '250000',
          total: '2750000',
          sellerTaxCode: '0109998888',
        }),
        makeDoc({
          id: '00000000-0000-4000-8000-000000000022',
          invoiceNumber: '0000202',
          invoiceDate: '2026-07-12',
          subtotal: '2500000',
          vatAmount: '250000',
          total: '2750000',
          sellerTaxCode: '0109998888',
        }),
      ],
      BASE_OPTS,
    );
    expect(res.invoices).toHaveLength(2);
    for (const inv of res.invoices) {
      expect(inv.categories).toContain('non_cash_over_threshold');
      expect(inv.sameDayAggregateTriggered).toBe(true);
      expect(inv.sameDaySellerTotal).toBe('5500000');
    }
    expect(res.summary.totalCitExposureVnd).toBe('1000000');
  });

  it('evaluates fixed_asset_or_tool (211/213/242, >= 30M non-service/import, TSCD/CCDC keywords) and auto-detects fixed_asset + PO', () => {
    const res = evaluateCitExpenseEvidence(
      [
        makeDoc({
          id: '00000000-0000-4000-8000-000000000031',
          debitAccounts: ['2111'],
          lineDescriptions: ['Máy in công nghiệp'],
          subtotal: '40000000',
          vatAmount: '4000000',
          total: '44000000',
          paidByInputVatCheck: true,
          hasFixedAssetRecord: true,
          hasPurchaseLineSourceLink: true,
        }),
        // Pure inventory 156 >= 30M should trigger non_cash_over_threshold, NOT fixed_asset_or_tool
        makeDoc({
          id: '00000000-0000-4000-8000-000000000032',
          debitAccounts: ['1561'],
          lineDescriptions: ['Hàng hóa thương mại nhập kho'],
          subtotal: '50000000',
          vatAmount: '5000000',
          total: '55000000',
          paidByInputVatCheck: true,
        }),
      ],
      BASE_OPTS,
    );

    const faInv = res.invoices.find((i) => i.documentId === '00000000-0000-4000-8000-000000000031')!;
    expect(faInv.categories).toEqual(['non_cash_over_threshold', 'fixed_asset_or_tool']);
    expect(faInv.legalRefIds).toContain('vn/tt/45-2013-btc/art-3');
    const byKind = new Map(faInv.items.map((item) => [item.kind, item]));
    expect(byKind.get('non_cash_payment')).toMatchObject({ state: 'uploaded', autoDetected: true, source: 'input_vat_check' });
    expect(byKind.get('depreciation_schedule')).toMatchObject({ state: 'uploaded', autoDetected: true, source: 'fixed_asset' });
    expect(byKind.get('contract_or_po')).toMatchObject({ state: 'uploaded', autoDetected: true, source: 'purchase_line_source' });
    expect(byKind.get('handover_minutes')?.state).toBe('missing');
    expect(byKind.get('acceptance_minutes')?.state).toBe('missing');
    expect(byKind.get('commissioning_decision')?.state).toBe('missing');

    const invGoods = res.invoices.find((i) => i.documentId === '00000000-0000-4000-8000-000000000032')!;
    expect(invGoods.categories).toEqual(['non_cash_over_threshold']);
    expect(invGoods.status).toBe('complete');
    expect(invGoods.citExposure).toBe('0');
  });

  it('evaluates services_consulting_marketing, office_rent_individual_landlord, import_goods, and cross_period_accrual', () => {
    const res = evaluateCitExpenseEvidence(
      [
        // 3. Services / Consulting / Marketing
        makeDoc({
          id: '00000000-0000-4000-8000-000000000041',
          debitAccounts: ['6418'],
          lineDescriptions: ['Dịch vụ tư vấn marketing Facebook Ads tháng 07'],
          subtotal: '12000000',
          vatAmount: '1200000',
          total: '13200000',
        }),
        // 4a. Office rent from individual landlord (no MST)
        makeDoc({
          id: '00000000-0000-4000-8000-000000000042',
          partyKind: 'person',
          sellerName: 'Nguyễn Văn Hùng',
          sellerTaxCode: null,
          debitAccounts: ['6427'],
          lineDescriptions: ['Tiền thuê văn phòng tháng 07/2026'],
          subtotal: '18000000',
          vatAmount: '0',
          total: '18000000',
        }),
        // 4b. Office rent from VAT-registered corporate landlord -> no landlord_tax_receipt required
        makeDoc({
          id: '00000000-0000-4000-8000-000000000043',
          partyKind: 'organization',
          sellerName: 'Công ty BĐS Sài Gòn',
          sellerTaxCode: '0301234567',
          debitAccounts: ['242'],
          lineDescriptions: ['Cho thuê văn phòng quý 3'],
          subtotal: '30000000',
          vatAmount: '3000000',
          total: '33000000',
        }),
        // 5. Import goods (USD currency)
        makeDoc({
          id: '00000000-0000-4000-8000-000000000044',
          currency: 'USD',
          debitAccounts: ['1561'],
          lineDescriptions: ['Linh kiện điện tử FOB Shenzhen'],
          subtotal: '25000000',
          vatAmount: '0',
          total: '25000000',
          foreignTotal: '1000',
        }),
        // 6. Cross-period accrual (invoice_date in 2026-06 while selected month is 2026-07)
        makeDoc({
          id: '00000000-0000-4000-8000-000000000045',
          invoiceDate: '2026-06-29',
          entryDate: '2026-07-02',
          debitAccounts: ['335'],
          lineDescriptions: ['Trích trước chi phí cắt kỳ'],
          subtotal: '3000000',
          vatAmount: '300000',
          total: '3300000',
        }),
      ],
      BASE_OPTS,
    );

    const svc = res.invoices.find((i) => i.documentId === '00000000-0000-4000-8000-000000000041')!;
    expect(svc.categories).toContain('services_consulting_marketing');
    expect(svc.legalRefIds).toContain('vn/tt/96-2015-btc/art-4');
    expect(svc.items.map((i) => i.kind)).toEqual(['non_cash_payment', 'contract_or_po', 'acceptance_minutes']);

    const rentIndividual = res.invoices.find((i) => i.documentId === '00000000-0000-4000-8000-000000000042')!;
    expect(rentIndividual.categories).toContain('office_rent_individual_landlord');
    expect(rentIndividual.items.map((i) => i.kind)).toEqual(['non_cash_payment', 'lease_contract', 'landlord_tax_receipt']);

    const rentCorp = res.invoices.find((i) => i.documentId === '00000000-0000-4000-8000-000000000043')!;
    expect(rentCorp.categories).toEqual(['non_cash_over_threshold', 'office_rent_individual_landlord']);
    expect(rentCorp.items.map((i) => i.kind)).toEqual(['non_cash_payment', 'lease_contract']);

    const imp = res.invoices.find((i) => i.documentId === '00000000-0000-4000-8000-000000000044')!;
    expect(imp.categories).toContain('import_goods');
    expect(imp.legalRefIds).toContain('vn/tt/78-2014-btc/art-6');
    expect(imp.items.map((i) => i.kind)).toEqual([
      'non_cash_payment',
      'customs_declaration',
      'commercial_invoice',
      'packing_list',
      'bill_of_lading',
      'import_tax_receipt',
      'fx_bank_transfer',
    ]);

    const accrual = res.invoices.find((i) => i.documentId === '00000000-0000-4000-8000-000000000045')!;
    expect(accrual.categories).toEqual(['cross_period_accrual']);
    expect(accrual.legalRefIds).toContain('vn/tt/78-2014-btc/art-6');
    expect(accrual.items.map((i) => i.kind)).toEqual(['period_handover_minutes']);
  });

  it('resolves Wave 6A status transitions (missing -> waiting_client -> received_pending_review -> uploaded) and diacritic-folded file matching', () => {
    expect(matchEvidenceFileKinds('Hợp_đồng_dịch_vụ_2026.pdf')).toContain('contract_or_po');
    expect(matchEvidenceFileKinds('Bien-ban-nghiem-thu-T07.pdf')).toContain('acceptance_minutes');
    expect(matchEvidenceFileKinds('To_khai_hai_quan_001.pdf')).toContain('customs_declaration');
    expect(matchEvidenceFileKinds('SWIFT_MT103_USD.pdf')).toContain('fx_bank_transfer');
    // Guard against short acronym false positives
    expect(matchEvidenceFileKinds('monthly_report_official_letter.pdf')).toEqual([]);

    const bankLineId = '00000000-0000-4000-8000-000000000777';
    const requestId = '00000000-0000-4000-8000-000000000888';
    const itemId = '00000000-0000-4000-8000-000000000889';

    // 1. waiting_client (pending Wave 6A request, 0 uploads)
    const waitingRes = evaluateCitExpenseEvidence(
      [
        makeDoc({
          debitAccounts: ['6422'],
          lineDescriptions: ['Dịch vụ tư vấn thiết kế'],
          bankLineId,
          bankLineMatchKind: 'candidate',
          documentRequest: {
            requestId,
            itemId,
            bankLineId,
            requestStatus: 'sent',
            itemStatus: 'pending',
            dueDate: '2026-07-25',
            receivedCount: 0,
            hasActiveLink: true,
          },
        }),
      ],
      BASE_OPTS,
    );
    expect(waitingRes.invoices[0]!.status).toBe('waiting_client');
    expect(waitingRes.invoices[0]!.items.every((i) => i.state === 'waiting_client')).toBe(true);

    // 2. received_pending_review (client uploaded file, awaiting accountant match)
    const receivedRes = evaluateCitExpenseEvidence(
      [
        makeDoc({
          debitAccounts: ['6422'],
          lineDescriptions: ['Dịch vụ tư vấn thiết kế'],
          bankLineId,
          bankLineMatchKind: 'candidate',
          documentRequest: {
            requestId,
            itemId,
            bankLineId,
            requestStatus: 'partially_received',
            itemStatus: 'received',
            dueDate: '2026-07-25',
            receivedCount: 1,
            hasActiveLink: true,
          },
          candidateFiles: [
            {
              fileId: '00000000-0000-4000-8000-000000000501',
              filename: 'scan_tong_hop_01.pdf',
              source: 'document_request_item',
              verified: false,
            },
          ],
        }),
      ],
      BASE_OPTS,
    );
    expect(receivedRes.invoices[0]!.status).toBe('pending_review');
    expect(receivedRes.invoices[0]!.items.every((i) => i.state === 'received_pending_review')).toBe(true);

    // 3. uploaded (bank voucher settled >= total + matched verified contract & acceptance files)
    const completeRes = evaluateCitExpenseEvidence(
      [
        makeDoc({
          debitAccounts: ['6422'],
          lineDescriptions: ['Dịch vụ tư vấn thiết kế'],
          bankVoucherSettledVnd: '6600000',
          bankLineId,
          bankLineMatchKind: 'matched',
          documentRequest: {
            requestId,
            itemId,
            bankLineId,
            requestStatus: 'completed',
            itemStatus: 'matched',
            dueDate: '2026-07-25',
            receivedCount: 2,
            hasActiveLink: false,
          },
          candidateFiles: [
            {
              fileId: '00000000-0000-4000-8000-000000000502',
              filename: 'Hop_dong_dich_vu_thiet_ke.pdf',
              source: 'document_request_item',
              verified: true,
            },
            {
              fileId: '00000000-0000-4000-8000-000000000503',
              filename: 'Bien_ban_nghiem_thu_hoan_thanh.pdf',
              source: 'intake_item',
              verified: true,
            },
          ],
        }),
      ],
      BASE_OPTS,
    );
    expect(completeRes.invoices[0]!.status).toBe('complete');
    expect(completeRes.invoices[0]!.citExposure).toBe('0');
    expect(completeRes.invoices[0]!.items.every((i) => i.state === 'uploaded')).toBe(true);
  });

  it('generates supplier-grouped Vietnamese reminder drafts ONLY for non-bank invoices with missing items', () => {
    const res = evaluateCitExpenseEvidence(
      [
        makeDoc({
          id: '00000000-0000-4000-8000-000000000061',
          sellerName: 'Công ty Alpha',
          sellerTaxCode: '0101111111',
          invoiceNumber: '0000001',
          bankLineId: null,
          debitAccounts: ['6422'],
          lineDescriptions: ['Dịch vụ marketing'],
        }),
        makeDoc({
          id: '00000000-0000-4000-8000-000000000062',
          sellerName: 'Công ty Alpha',
          sellerTaxCode: '0101111111',
          invoiceNumber: '0000002',
          bankLineId: null,
          debitAccounts: ['6422'],
          lineDescriptions: ['Dịch vụ tư vấn'],
        }),
        // Bank-linked invoice must NOT appear in non-bank reminder drafts (it uses Wave 6A drawer)
        makeDoc({
          id: '00000000-0000-4000-8000-000000000063',
          sellerName: 'Công ty Beta Bank',
          sellerTaxCode: '0102222222',
          invoiceNumber: '0000003',
          bankLineId: '00000000-0000-4000-8000-000000000991',
          bankLineMatchKind: 'candidate',
        }),
      ],
      BASE_OPTS,
    );

    expect(res.reminderDrafts).toHaveLength(1);
    expect(res.reminderDrafts[0]!.sellerName).toBe('Công ty Alpha');
    expect(res.reminderDrafts[0]!.invoiceCount).toBe(2);
    expect(res.reminderDrafts[0]!.draftVi).toContain('0000001');
    expect(res.reminderDrafts[0]!.draftVi).toContain('0000002');
    expect(res.reminderDrafts[0]!.draftVi).toContain('Hợp đồng mua bán / Đơn đặt hàng (PO)');
    expect(res.reminderDraftVi).not.toBeNull();
    expect(res.reminderDraftVi).not.toContain('Công ty Beta Bank');

    const emptyDraft = buildCitEvidenceReminderDraftVi([]);
    expect(emptyDraft.groups).toEqual([]);
    expect(emptyDraft.combinedDraftVi).toBeNull();
  });

  it('preserves full summary metrics when category/status filters and sourceTruncated are applied', () => {
    const res = evaluateCitExpenseEvidence(
      [
        makeDoc({
          id: '00000000-0000-4000-8000-000000000071',
          debitAccounts: ['6422'],
          lineDescriptions: ['Dịch vụ quảng cáo'],
          subtotal: '10000000',
          vatAmount: '1000000',
          total: '11000000',
        }),
        makeDoc({
          id: '00000000-0000-4000-8000-000000000072',
          currency: 'USD',
          debitAccounts: ['1561'],
          lineDescriptions: ['Import electronics'],
          subtotal: '20000000',
          vatAmount: '0',
          total: '20000000',
        }),
      ],
      { ...BASE_OPTS, category: 'import_goods', sourceTruncated: true },
    );

    expect(res.invoices).toHaveLength(1);
    expect(res.invoices[0]!.documentId).toBe('00000000-0000-4000-8000-000000000072');
    expect(res.summary.flaggedInvoiceCount).toBe(2);
    expect(res.summary.byCategory.services_consulting_marketing).toBe(1);
    expect(res.summary.byCategory.import_goods).toBe(1);
    expect(res.summary.totalCitExposureVnd).toBe('6000000');
    expect(res.sourceTruncated).toBe(true);
    expect(res.summary.sourceTruncated).toBe(true);
  });

  it('requires FX bank settlement (not domestic VND voucher) to auto-detect fx_bank_transfer and labels reminder totals in VND', () => {
    const vndOnly = evaluateCitExpenseEvidence(
      [
        makeDoc({
          id: '00000000-0000-4000-8000-000000000081',
          currency: 'USD',
          foreignTotal: '1000',
          debitAccounts: ['1561'],
          lineDescriptions: ['Import machinery parts'],
          subtotal: '25000000',
          vatAmount: '0',
          total: '25000000',
          bankVoucherSettledVnd: '25000000',
          fxBankVoucherSettledVnd: '0',
          bankLineId: null,
          bankLineMatchKind: 'none',
        }),
      ],
      BASE_OPTS,
    );
    const vndRow = vndOnly.invoices[0]!;
    expect(vndRow.items.find((i) => i.kind === 'non_cash_payment')?.state).toBe('uploaded');
    expect(vndRow.items.find((i) => i.kind === 'fx_bank_transfer')?.state).toBe('missing');
    expect(vndOnly.reminderDraftVi).toContain('25.000.000 VND');
    expect(vndOnly.reminderDraftVi).toContain('nguyên tệ USD');
    expect(vndOnly.reminderDraftVi).not.toContain('25.000.000 USD');

    const fxSettled = evaluateCitExpenseEvidence(
      [
        makeDoc({
          id: '00000000-0000-4000-8000-000000000082',
          currency: 'USD',
          foreignTotal: '1000',
          debitAccounts: ['1561'],
          lineDescriptions: ['Import machinery parts'],
          subtotal: '25000000',
          vatAmount: '0',
          total: '25000000',
          bankVoucherSettledVnd: '25000000',
          fxBankVoucherSettledVnd: '25000000',
        }),
      ],
      BASE_OPTS,
    );
    expect(fxSettled.invoices[0]!.items.find((i) => i.kind === 'fx_bank_transfer')?.state).toBe('uploaded');
    expect(fxSettled.invoices[0]!.items.find((i) => i.kind === 'fx_bank_transfer')?.autoDetected).toBe(true);
  });

  it('does not classify USD service invoices as import_goods, preserves reminder drafts across limit, and honors cross-period sameDaySellerTotals', () => {
    const res = evaluateCitExpenseEvidence(
      [
        makeDoc({
          id: '00000000-0000-4000-8000-000000000091',
          partyId: '00000000-0000-4000-8000-000000000991',
          sellerName: 'Acme SaaS Inc',
          sellerTaxCode: null,
          currency: 'USD',
          foreignTotal: '500',
          debitAccounts: ['6422'],
          lineDescriptions: ['Dịch vụ tư vấn phần mềm SaaS'],
          subtotal: '12500000',
          vatAmount: '0',
          total: '12500000',
        }),
        makeDoc({
          id: '00000000-0000-4000-8000-000000000092',
          partyId: '00000000-0000-4000-8000-000000000992',
          sellerName: 'Công ty Cross Period',
          sellerTaxCode: '0109997778',
          invoiceDate: '2026-06-30',
          entryDate: '2026-07-02',
          debitAccounts: ['6422'],
          lineDescriptions: ['Chi phí giao hàng tháng 6'],
          subtotal: '3000000',
          vatAmount: '0',
          total: '3000000',
        }),
      ],
      {
        ...BASE_OPTS,
        limit: 1,
        sameDaySellerTotals: new Map([['mst:0109997778\u00002026-06-30', '6000000']]),
      },
    );

    expect(res.invoices).toHaveLength(1);
    const saasRow = res.invoices[0]!;
    expect(saasRow.categories).toContain('services_consulting_marketing');
    expect(saasRow.categories).not.toContain('import_goods');
    // Both non-bank missing suppliers must remain in reminderDrafts even when limit=1
    expect(res.reminderDrafts).toHaveLength(2);
    expect(res.reminderDraftVi).toContain('Acme SaaS Inc');
    expect(res.reminderDraftVi).toContain('Công ty Cross Period');
    // Cross-period 3M invoice with 6M sameDaySellerTotals must be flagged for non_cash_over_threshold
    expect(res.summary.byCategory.non_cash_over_threshold).toBe(2);
  });

  it('keeps remaining items in waiting_client on partial classified Wave 6A upload and ignores unclassified request-wide general_file_ids (Audit R13-1 #1)', () => {
    const bankLineId = '00000000-0000-4000-8000-000000000771';
    const requestId = '00000000-0000-4000-8000-000000000881';
    const itemId = '00000000-0000-4000-8000-000000000882';

    // Partial classified upload (contract uploaded on open request; acceptance & non_cash_payment still pending)
    const partialRes = evaluateCitExpenseEvidence(
      [
        makeDoc({
          id: '00000000-0000-4000-8000-000000000101',
          debitAccounts: ['6422'],
          lineDescriptions: ['Dịch vụ tư vấn thiết kế'],
          bankLineId,
          bankLineMatchKind: 'candidate',
          documentRequest: {
            requestId,
            itemId,
            bankLineId,
            requestStatus: 'partially_received',
            itemStatus: 'received',
            dueDate: '2026-07-25',
            receivedCount: 1,
            hasActiveLink: true,
          },
          candidateFiles: [
            {
              fileId: '00000000-0000-4000-8000-000000000511',
              filename: 'Hop_dong_dich_vu_01.pdf',
              source: 'document_request_item',
              verified: false,
            },
          ],
        }),
      ],
      BASE_OPTS,
    );
    const partialRow = partialRes.invoices[0]!;
    const partialByKind = new Map(partialRow.items.map((i) => [i.kind, i]));
    expect(partialByKind.get('contract_or_po')?.state).toBe('received_pending_review');
    expect(partialByKind.get('acceptance_minutes')?.state).toBe('waiting_client');
    expect(partialByKind.get('non_cash_payment')?.state).toBe('waiting_client');
    expect(partialRow.missingCount).toBe(0);
    expect(partialRow.waitingClientCount).toBe(2);
    expect(partialRow.pendingReviewCount).toBe(1);
    expect(partialRow.status).toBe('pending_review');

    // Pending item (item-scoped receivedCount=0) sharing a request with an unclassified general_file_ids upload
    const generalFileRes = evaluateCitExpenseEvidence(
      [
        makeDoc({
          id: '00000000-0000-4000-8000-000000000102',
          debitAccounts: ['6422'],
          lineDescriptions: ['Dịch vụ tư vấn thiết kế'],
          bankLineId,
          bankLineMatchKind: 'candidate',
          documentRequest: {
            requestId,
            itemId,
            bankLineId,
            requestStatus: 'partially_received',
            itemStatus: 'pending',
            dueDate: '2026-07-25',
            receivedCount: 0,
            hasActiveLink: true,
          },
          candidateFiles: [
            {
              fileId: '00000000-0000-4000-8000-000000000512',
              filename: 'scan_chung_khac.pdf',
              source: 'document_request_item',
              verified: false,
              requestWide: true,
            },
          ],
        }),
      ],
      BASE_OPTS,
    );
    const generalRow = generalFileRes.invoices[0]!;
    expect(generalRow.status).toBe('waiting_client');
    expect(generalRow.items.every((i) => i.state === 'waiting_client')).toBe(true);
    expect(generalRow.missingCount).toBe(0);
  });

  it('excludes calendar-year needles, periodic returns, and requires corroboration for tax_filing_receipt verification (Audit R13-1 #2)', () => {
    expect(invoiceNumberNeedles('0002026')).toEqual(['0002026']);
    expect(invoiceNumberNeedles('2026')).toEqual([]);
    expect(invoiceNumberNeedles('1999')).toEqual([]);
    expect(invoiceNumberNeedles('2100')).toEqual([]);
    expect(invoiceNumberNeedles('0003003')).toEqual(['0003003', '3003']);

    // Non-withholding periodic returns must NEVER match landlord_tax_receipt / import_tax_receipt
    for (const kind of ['vat_01_gtgt', 'cit_03_tndn', 'fs_annual']) {
      expect(
        matchTaxFilingReceiptForDoc(
          'GNT_0003003_Minh_0101234567.pdf',
          'gnt 0003003 minh 0101234567 pdf',
          kind,
          ['0003003', '3003'],
          '2c26t03',
          '0101234567',
          ['minh'],
        ),
      ).toBeNull();
    }

    // Invoice number without seller/series/MST corroboration -> matched but verified=false (received_pending_review)
    expect(
      matchTaxFilingReceiptForDoc(
        'GNT_thue_cho_thue_nha_0003003.pdf',
        'gnt thue cho thue nha 0003003 pdf',
        'pit_05_kk',
        ['0003003', '3003'],
        '2c26t03',
        '',
        ['tran', 'minh'],
      ),
    ).toEqual({ matched: true, verified: false });

    // Corroborated by distinctive seller token, series, or bounded MST -> verified=true
    expect(
      matchTaxFilingReceiptForDoc(
        'GNT_thue_cho_thue_nha_Minh_0003003.pdf',
        'gnt thue cho thue nha minh 0003003 pdf',
        'pit_05_kk',
        ['0003003', '3003'],
        '2c26t03',
        '',
        ['tran', 'minh'],
      ),
    ).toEqual({ matched: true, verified: true });

    expect(
      matchTaxFilingReceiptForDoc(
        'GNT_2C26T03_0003003.pdf',
        'gnt 2c26t03 0003003 pdf',
        'fct_01_ntnn',
        ['0003003', '3003'],
        '2c26t03',
        '',
        ['tran', 'minh'],
      ),
    ).toEqual({ matched: true, verified: true });
  });

  it('rejects domestic paidByInputVatCheck shortcut for fx_bank_transfer and settles split foreign supplier_payment + cash_voucher (Audit R13-1 #4)', () => {
    const domesticOnly = evaluateCitExpenseEvidence(
      [
        makeDoc({
          id: '00000000-0000-4000-8000-000000000104',
          currency: 'USD',
          foreignTotal: '1000',
          debitAccounts: ['1561'],
          lineDescriptions: ['Import machinery parts'],
          subtotal: '25000000',
          vatAmount: '0',
          total: '25000000',
          paidByInputVatCheck: true,
        }),
      ],
      BASE_OPTS,
    );
    expect(domesticOnly.invoices[0]!.items.find((i) => i.kind === 'non_cash_payment')?.state).toBe('uploaded');
    expect(domesticOnly.invoices[0]!.items.find((i) => i.kind === 'fx_bank_transfer')?.state).toBe('missing');

    // Split foreign payment: 600 USD via supplier_payment + 400 USD via fx_settlements cash_voucher = 1000 USD
    const splitFx = evaluateCitExpenseEvidence(
      [
        makeDoc({
          id: '00000000-0000-4000-8000-000000000105',
          currency: 'USD',
          foreignTotal: '1000',
          debitAccounts: ['1561'],
          lineDescriptions: ['Import machinery parts'],
          subtotal: '25000000',
          vatAmount: '0',
          total: '25000000',
          supplierPaymentSettledForeign: '600',
          fxBankVoucherSettledForeign: '400',
          fxBankVoucherSettledVnd: '10000000',
        }),
      ],
      BASE_OPTS,
    );
    expect(splitFx.invoices[0]!.items.find((i) => i.kind === 'non_cash_payment')?.state).toBe('uploaded');
    expect(splitFx.invoices[0]!.items.find((i) => i.kind === 'fx_bank_transfer')).toMatchObject({
      state: 'uploaded',
      autoDetected: true,
      source: 'supplier_payment',
    });

    // Partial split foreign payment (600 + 300 < 1000) must remain missing
    const partialSplitFx = evaluateCitExpenseEvidence(
      [
        makeDoc({
          id: '00000000-0000-4000-8000-000000000106',
          currency: 'USD',
          foreignTotal: '1000',
          debitAccounts: ['1561'],
          lineDescriptions: ['Import machinery parts'],
          subtotal: '25000000',
          vatAmount: '0',
          total: '25000000',
          supplierPaymentSettledForeign: '600',
          fxBankVoucherSettledForeign: '300',
        }),
      ],
      BASE_OPTS,
    );
    expect(partialSplitFx.invoices[0]!.items.find((i) => i.kind === 'fx_bank_transfer')?.state).toBe('missing');
  });

  it('respects asOfDate for immature deferred invoices and excludes buyer-internal items from supplier reminders (Audit R13-1 #5)', () => {
    // Immature deferred invoice (dueDate 2026-08-31 > asOfDate 2026-07-31) with contract_or_po uploaded -> 0 immediate CIT exposure
    const immatureWithContract = evaluateCitExpenseEvidence(
      [
        makeDoc({
          id: '00000000-0000-4000-8000-000000000107',
          invoiceDate: '2026-07-10',
          dueDate: '2026-08-31',
          subtotal: '10000000',
          vatAmount: '1000000',
          total: '11000000',
          hasPurchaseLineSourceLink: true,
        }),
      ],
      { ...BASE_OPTS, asOfDate: '2026-07-31' },
    );
    expect(immatureWithContract.invoices[0]!.citExposure).toBe('0');
    expect(immatureWithContract.summary.totalCitExposureVnd).toBe('0');
    // Only non_cash_payment (buyer-internal) is missing -> NO supplier reminder draft
    expect(immatureWithContract.reminderDrafts).toEqual([]);
    expect(immatureWithContract.reminderDraftVi).toBeNull();

    // Same invoice once matured (asOfDate >= dueDate) -> 20% CIT exposure applies
    const matured = evaluateCitExpenseEvidence(
      [
        makeDoc({
          id: '00000000-0000-4000-8000-000000000107',
          invoiceDate: '2026-07-10',
          dueDate: '2026-08-31',
          subtotal: '10000000',
          vatAmount: '1000000',
          total: '11000000',
          hasPurchaseLineSourceLink: true,
        }),
      ],
      { ...BASE_OPTS, asOfDate: '2026-08-31' },
    );
    expect(matured.invoices[0]!.citExposure).toBe('2000000');

    // Mixed supplier + buyer-internal missing items: reminder draft includes ONLY supplier-requestable items
    const mixed = evaluateCitExpenseEvidence(
      [
        makeDoc({
          id: '00000000-0000-4000-8000-000000000108',
          debitAccounts: ['2111'],
          lineDescriptions: ['Máy in công nghiệp TSCD'],
          subtotal: '40000000',
          vatAmount: '4000000',
          total: '44000000',
        }),
      ],
      BASE_OPTS,
    );
    expect(BUYER_INTERNAL_CIT_EVIDENCE_KINDS.has('non_cash_payment')).toBe(true);
    expect(BUYER_INTERNAL_CIT_EVIDENCE_KINDS.has('commissioning_decision')).toBe(true);
    expect(BUYER_INTERNAL_CIT_EVIDENCE_KINDS.has('depreciation_schedule')).toBe(true);
    expect(mixed.reminderDrafts).toHaveLength(1);
    const draft = mixed.reminderDrafts[0]!.draftVi;
    expect(draft).toContain('Hợp đồng mua bán / Đơn đặt hàng (PO)');
    expect(draft).toContain('Biên bản bàn giao tài sản / công cụ dụng cụ');
    expect(draft).toContain('Biên bản nghiệm thu');
    expect(draft).not.toContain('Chứng từ thanh toán không dùng tiền mặt');
    expect(draft).not.toContain('Quyết định đưa tài sản cố định vào sử dụng');
    expect(draft).not.toContain('Thẻ tài sản cố định');
    expect(mixed.reminderDrafts[0]!.missingItemCount).toBe(3);
  });
});
