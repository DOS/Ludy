// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  buildDocumentRequestReminderDraft,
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

  it('ranks exact-amount + uploaded-file + tax-code + invoice-number + date-proximity highest', () => {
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

  it('does not apply VND exact/near amount matching to foreign-currency invoices', () => {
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

  it('builds deterministic Vietnamese reminder drafts for overdue and upcoming requests', () => {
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
  });
});
