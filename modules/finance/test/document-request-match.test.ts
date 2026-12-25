// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  buildDeterministicReason,
  buildDocumentRequestReminderDraft,
  documentRequestNearAmountThreshold,
  rankDocumentRequestCandidates,
  type DocumentRequestBankLineFact,
  type DocumentRequestCandidateDoc,
} from '../src/domain/document-request-match.ts';

describe('document-request deterministic match candidates', () => {
  const line: DocumentRequestBankLineFact = {
    id: '11111111-1111-4111-8111-111111111111',
    date: '2026-06-15',
    amount: '-11000000',
    description: 'CK thanh toan HD 000456 MST 0101234564',
    reference: 'FT26166001',
  };

  it('ranks exact-amount + uploaded-file + tax-code + invoice-number + date-proximity highest (VND zero regression)', () => {
    const docs: DocumentRequestCandidateDoc[] = [
      {
        id: 'doc-near',
        partyId: 'p-1',
        partyName: 'NCC A',
        partyTaxCode: '0109999999',
        invoiceSeries: 'C26TAA',
        invoiceNumber: '000999',
        invoiceDate: '2026-06-14',
        total: '10989000', // 11,000 VND bank fee variance (within 50,000 VND)
        currency: 'VND',
        sourceFileId: 'file-gen',
      },
      {
        id: 'doc-exact',
        partyId: 'p-2',
        partyName: 'NCC B',
        partyTaxCode: '0101234564',
        invoiceSeries: 'C26TBB',
        invoiceNumber: '000456',
        invoiceDate: '2026-06-12', // 3 days before bank line (within +/- 5 days)
        total: '11000000',
        currency: 'VND',
        sourceFileId: 'file-item',
      },
      {
        id: 'doc-unrelated',
        partyId: 'p-3',
        partyName: 'NCC C',
        partyTaxCode: '0308888888',
        invoiceSeries: 'C26TCC',
        invoiceNumber: '000111',
        invoiceDate: '2026-06-05',
        total: '5000000',
        currency: 'VND',
        sourceFileId: null,
      },
    ];

    const ranked = rankDocumentRequestCandidates(
      line,
      docs,
      new Set(['file-item']),
      new Set(['file-gen']),
    );

    expect(ranked).toHaveLength(2);
    expect(ranked[0]!.documentId).toBe('doc-exact');
    expect(ranked[0]!.fileSource).toBe('item_upload');
    expect(ranked[0]!.amountMatch).toBe('exact');
    expect(ranked[0]!.amountVariance).toBe('0');
    expect(ranked[0]!.dateMatch).toBe(true);
    expect(ranked[0]!.taxCodeMatch).toBe(true);
    expect(ranked[0]!.invoiceNumberMatch).toBe(true);
    expect(ranked[0]!.confidence).toBe('high');
    expect(ranked[0]!.score).toBe(100);

    expect(ranked[1]!.documentId).toBe('doc-near');
    expect(ranked[1]!.fileSource).toBe('general_upload');
    expect(ranked[1]!.amountMatch).toBe('near');
    expect(ranked[1]!.amountVariance).toBe('11000');
    expect(ranked[1]!.dateMatch).toBe(true);
    expect(ranked[1]!.reason).toContain('11000 VND');
  });

  it('does not apply VND exact/near amount matching to foreign-currency invoices on VND books', () => {
    const smallFeeLine: DocumentRequestBankLineFact = {
      id: '22222222-2222-4222-8222-222222222222',
      date: '2026-06-15',
      amount: '-30000',
      description: 'Phi dich vu',
      reference: null,
    };
    const usdDoc: DocumentRequestCandidateDoc = {
      id: 'doc-usd',
      partyId: 'p-usd',
      partyName: 'Foreign Vendor',
      partyTaxCode: null,
      invoiceSeries: 'INV',
      invoiceNumber: 'USD-1',
      invoiceDate: '2026-06-15',
      total: '100',
      currency: 'USD',
      sourceFileId: 'file-usd',
    };
    const ranked = rankDocumentRequestCandidates(smallFeeLine, [usdDoc], new Set(['file-usd']), new Set());
    expect(ranked).toHaveLength(1);
    expect(ranked[0]!.amountMatch).toBe('none');
    expect(ranked[0]!.currency).toBe('USD');
  });

  it('scores non-VND (USD, EUR, GBP, SGD, JPY) exact (+45) and near wire-fee (+25) invoices accurately via decimal.js', () => {
    expect(documentRequestNearAmountThreshold('VND')).toBe('50000');
    expect(documentRequestNearAmountThreshold('USD')).toBe('2');
    expect(documentRequestNearAmountThreshold('EUR')).toBe('2');
    expect(documentRequestNearAmountThreshold('GBP')).toBe('2');
    expect(documentRequestNearAmountThreshold('SGD')).toBe('2');
    expect(documentRequestNearAmountThreshold('JPY')).toBe('300');
    expect(documentRequestNearAmountThreshold('KRW')).toBe('3000');
    expect(documentRequestNearAmountThreshold('KWD')).toBe('1');

    // USD exact (+45) + item_upload (+25) + dateMatch (+20) + invoiceNumber (+20) = 100 (clamped)
    const usdLine: DocumentRequestBankLineFact = {
      id: '33333333-3333-4333-8333-333333333333',
      date: '2026-06-15',
      amount: '-1250.50',
      description: 'ACH PAYMENT INV-8842 ACME CLOUD EIN 12-3456789',
      reference: 'WIRE-20260615',
    };
    const usdDocs: DocumentRequestCandidateDoc[] = [
      {
        id: 'doc-usd-exact',
        partyId: 'p-us-1',
        partyName: 'Acme Cloud Inc.',
        partyTaxCode: '12-3456789',
        invoiceSeries: 'INV',
        invoiceNumber: '8842',
        invoiceDate: '2026-06-14',
        total: '1250.5',
        currency: 'USD',
        sourceFileId: 'file-us-1',
      },
      {
        id: 'doc-usd-near',
        partyId: 'p-us-2',
        partyName: 'Wire Vendor LLC',
        partyTaxCode: null,
        invoiceSeries: 'INV',
        invoiceNumber: '9001',
        invoiceDate: '2026-06-15',
        total: '1240.00', // $10.50 wire fee <= 1% of $1250.50 ($12.505)
        currency: 'USD',
        sourceFileId: 'file-us-2',
      },
      {
        id: 'doc-eur-mismatch',
        partyId: 'p-eu-1',
        partyName: 'Euro Vendor GmbH',
        partyTaxCode: null,
        invoiceSeries: 'EU',
        invoiceNumber: '5555',
        invoiceDate: '2026-06-15',
        total: '1250.50',
        currency: 'EUR',
        sourceFileId: 'file-eu-1',
      },
    ];

    const rankedUsd = rankDocumentRequestCandidates(
      usdLine,
      usdDocs,
      new Set(['file-us-1', 'file-us-2', 'file-eu-1']),
      new Set(),
      { bookCurrency: 'USD', locale: 'en', isGlobalPack: true },
    );

    expect(rankedUsd).toHaveLength(3);
    expect(rankedUsd[0]!.documentId).toBe('doc-usd-exact');
    expect(rankedUsd[0]!.amountMatch).toBe('exact');
    expect(rankedUsd[0]!.amountVariance).toBe('0');
    expect(rankedUsd[0]!.taxCodeMatch).toBe(true);
    expect(rankedUsd[0]!.invoiceNumberMatch).toBe(true);
    expect(rankedUsd[0]!.score).toBe(100);
    expect(rankedUsd[0]!.confidence).toBe('high');
    expect(rankedUsd[0]!.reason).toContain('exact amount match');
    expect(rankedUsd[0]!.reason).toContain('tax ID matches');
    expect(rankedUsd[0]!.reason).not.toContain('VND');
    expect(rankedUsd[0]!.reason).not.toContain('Zalo');

    expect(rankedUsd[1]!.documentId).toBe('doc-usd-near');
    expect(rankedUsd[1]!.amountMatch).toBe('near');
    expect(rankedUsd[1]!.amountVariance).toBe('10.5');
    expect(rankedUsd[1]!.score).toBe(70); // item_upload 25 + near 25 + date 20
    expect(rankedUsd[1]!.confidence).toBe('high');
    expect(rankedUsd[1]!.reason).toContain('10.50 USD');
    expect(rankedUsd[1]!.reason).not.toContain('VND');

    // Foreign-currency EUR invoice on USD book must NOT get exact/near amount points.
    expect(rankedUsd[2]!.documentId).toBe('doc-eur-mismatch');
    expect(rankedUsd[2]!.amountMatch).toBe('none');
    expect(rankedUsd[2]!.score).toBe(45); // item_upload 25 + date 20

    // Verify EUR, GBP, SGD, and JPY exact + near floor matching via decimal.js
    const currencyCases: Array<{ currency: string; bankAmount: string; nearTotal: string; expectedVar: string; expectedLabel: string }> = [
      { currency: 'EUR', bankAmount: '-85.25', nearTotal: '83.50', expectedVar: '1.75', expectedLabel: '1.75 EUR' },
      { currency: 'GBP', bankAmount: '-120.00', nearTotal: '118.20', expectedVar: '1.8', expectedLabel: '1.80 GBP' },
      { currency: 'SGD', bankAmount: '-95.00', nearTotal: '93.50', expectedVar: '1.5', expectedLabel: '1.50 SGD' },
      { currency: 'JPY', bankAmount: '-15000', nearTotal: '14750', expectedVar: '250', expectedLabel: '250 JPY' },
    ];
    for (const c of currencyCases) {
      const bankLine: DocumentRequestBankLineFact = {
        id: `44444444-4444-4444-8444-444444444444`,
        date: '2026-07-10',
        amount: c.bankAmount,
        description: `WIRE ${c.currency}`,
        reference: null,
      };
      const exactDoc: DocumentRequestCandidateDoc = {
        id: `exact-${c.currency}`,
        partyId: 'p-c',
        partyName: 'Global Vendor',
        partyTaxCode: null,
        invoiceSeries: 'INV',
        invoiceNumber: '101',
        invoiceDate: '2026-07-10',
        total: c.bankAmount.slice(1),
        currency: c.currency,
        sourceFileId: null,
      };
      const nearDoc: DocumentRequestCandidateDoc = {
        ...exactDoc,
        id: `near-${c.currency}`,
        total: c.nearTotal,
      };
      const out = rankDocumentRequestCandidates(bankLine, [nearDoc, exactDoc], new Set(), new Set(), {
        bookCurrency: c.currency,
        locale: 'en',
        isGlobalPack: true,
      });
      expect(out).toHaveLength(2);
      expect(out[0]!.documentId).toBe(`exact-${c.currency}`);
      expect(out[0]!.amountMatch).toBe('exact');
      expect(out[0]!.score).toBe(65); // exact 45 + date 20
      expect(out[1]!.documentId).toBe(`near-${c.currency}`);
      expect(out[1]!.amountMatch).toBe('near');
      expect(out[1]!.amountVariance).toBe(c.expectedVar);
      expect(out[1]!.score).toBe(45); // near 25 + date 20
      expect(out[1]!.reason).toContain(c.expectedLabel);
      expect(out[1]!.reason).not.toContain('VND');
    }
  });

  it('builds bilingual deterministic reasons with active bookCurrency and zero VND leakage on non-VND orgs', () => {
    const enReason = buildDeterministicReason({
      fileSource: 'item_upload',
      amountMatch: 'near',
      amountVariance: '1.5',
      daysDiff: 1,
      dateMatch: true,
      taxCodeMatch: true,
      invoiceNumberMatch: true,
      bookCurrency: 'USD',
      locale: 'en',
      isGlobalPack: true,
    });
    expect(enReason).toBe(
      'Uploaded directly for this bank line, amount variance of 1.50 USD (possible bank/wire fee), 1 day apart, invoice number matches, tax ID matches.',
    );
    expect(enReason).not.toContain('VND');

    const viUsdReason = buildDeterministicReason({
      fileSource: 'general_upload',
      amountMatch: 'near',
      amountVariance: '2',
      daysDiff: 0,
      dateMatch: true,
      taxCodeMatch: false,
      invoiceNumberMatch: false,
      bookCurrency: 'USD',
      locale: 'vi',
      isGlobalPack: true,
    });
    expect(viUsdReason).toContain('2.00 USD');
    expect(viUsdReason).not.toContain('VND');

    expect(
      buildDeterministicReason({
        fileSource: 'extracted_books',
        amountMatch: 'none',
        amountVariance: '0',
        daysDiff: 20,
        dateMatch: false,
        taxCodeMatch: false,
        invoiceNumberMatch: false,
        bookCurrency: 'USD',
        locale: 'en',
        isGlobalPack: true,
      }),
    ).toBe('Manual accountant review needed');
  });

  it('builds deterministic Vietnamese and English/Global reminder drafts with zero Zalo or VND leaks on Global/EN orgs', () => {
    const overdueDraft = buildDocumentRequestReminderDraft({
      openItemCount: 3,
      dueDate: '2026-06-01',
      overdue: true,
      channel: 'link',
    });
    expect(overdueDraft).toContain('quá hạn 2026-06-01');
    expect(overdueDraft).toContain('3 khoản giao dịch');
    expect(overdueDraft).toContain('liên kết tải lên');

    const upcomingDraft = buildDocumentRequestReminderDraft({
      openItemCount: 1,
      dueDate: '2026-06-25',
      overdue: false,
      channel: 'email',
    });
    expect(upcomingDraft).toContain('hạn 2026-06-25');
    expect(upcomingDraft).toContain('phản hồi email này');

    const vnZaloDraft = buildDocumentRequestReminderDraft({
      openItemCount: 2,
      dueDate: '2026-06-25',
      overdue: false,
      channel: 'zalo_copy',
      locale: 'vi',
      isGlobalPack: false,
    });
    expect(vnZaloDraft).toContain('Zalo');

    // Global/EN orgs must never leak Zalo or VND across any channel.
    for (const channel of ['link', 'zalo_copy', 'email'] as const) {
      const globalEnOverdue = buildDocumentRequestReminderDraft({
        openItemCount: 2,
        dueDate: '2026-06-01',
        overdue: true,
        channel,
        locale: 'en',
        isGlobalPack: true,
        bookCurrency: 'USD',
      });
      expect(globalEnOverdue).toContain('overdue since 2026-06-01');
      expect(globalEnOverdue).toContain('2 bank transactions are');
      expect(globalEnOverdue).not.toContain('Zalo');
      expect(globalEnOverdue).not.toContain('VND');

      const globalViDraft = buildDocumentRequestReminderDraft({
        openItemCount: 1,
        dueDate: '2026-06-15',
        overdue: false,
        channel,
        locale: 'vi',
        isGlobalPack: true,
        bookCurrency: 'USD',
      });
      expect(globalViDraft).not.toContain('Zalo');
      expect(globalViDraft).not.toContain('VND');
    }

    const globalSingular = buildDocumentRequestReminderDraft({
      openItemCount: 1,
      dueDate: '2026-06-15',
      overdue: false,
      channel: 'link',
      isGlobalPack: true,
      bookCurrency: 'EUR',
    });
    expect(globalSingular).toContain('1 bank transaction needs');
    expect(globalSingular).toContain('via the shared upload link');
    expect(globalSingular).not.toContain('Zalo');
    expect(globalSingular).not.toContain('VND');
  });
});
