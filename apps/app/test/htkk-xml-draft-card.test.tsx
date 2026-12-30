// SPDX-License-Identifier: AGPL-3.0-only
// SSR unit tests for HtkkXmlDraftCard (#13900): BAN NHAP badge, 05/QTT-TNCN exclusion note,
// honest no_data/blocked states, read-only eTax match preview, #8257 manual upload notice,
// zero "Hỏi Ly" UI, and 44px mobile tap targets in VI and EN.
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { EtaxReceiptMatchPreviewOut, HtkkDraftXmlOut } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api.ts', () => ({
  client: {},
  errorMessage: String,
}));

const { HtkkXmlDraftCard, HtkkXmlDraftResultView, EtaxMatchPreviewResultView, parseExpectedDecimalInput } = await import(
  '../src/components/finance/htkk-xml-draft-card.tsx'
);

const wrap = (locale: 'vi' | 'en', node: React.ReactNode) =>
  renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );

describe('HtkkXmlDraftCard (#13900)', () => {
  it('renders BAN NHAP notice, 05/QTT-TNCN out-of-scope note, 44px tap targets, and zero Hoi Ly UI', () => {
    const htmlVi = wrap(
      'vi',
      <HtkkXmlDraftCard
        form="01/CNKD"
        defaultMatchOpen
        cnkdInput={{ legalEntityId: '00000000-0000-4000-8000-000000000001', year: 2026, quarter: 3 }}
      />,
    );
    expect(htmlVi).toContain('BẢN NHÁP');
    expect(htmlVi).toContain('05/QTT-TNCN');
    expect(htmlVi).toContain('#2535');
    expect(htmlVi).toContain('#2536');
    expect(htmlVi).toContain('#8257');
    expect(htmlVi).toContain('min-h-11');
    expect(htmlVi).not.toMatch(/Hỏi\s+Ly/i);

    const htmlEn = wrap(
      'en',
      <HtkkXmlDraftCard form="03/TNDN" defaultMatchOpen citQuarter="2026-Q4" />,
    );
    expect(htmlEn).toContain('DRAFT (BAN NHAP)');
    expect(htmlEn).toContain('05/QTT-TNCN');
    expect(htmlEn).toContain('upload-only');
    expect(htmlEn).not.toMatch(/Ask\s+Ly/i);
  });

  it('preserves decimal fractions and rejects invalid expectedAmount input', () => {
    expect(parseExpectedDecimalInput('')).toBe('');
    expect(parseExpectedDecimalInput('12500000.50')).toBe('12500000.50');
    expect(parseExpectedDecimalInput('12500000,5')).toBe('12500000.5');
    expect(parseExpectedDecimalInput('12.500.000')).toBe('12500000');
    expect(parseExpectedDecimalInput('12,500,000.50')).toBe('12500000.50');
    expect(parseExpectedDecimalInput('12.500.000,50')).toBe('12500000.50');
    expect(parseExpectedDecimalInput('abc')).toBeNull();
    expect(parseExpectedDecimalInput('-500')).toBeNull();
  });

  it('renders honest no_data, blocked, and draft result views', () => {
    const base: HtkkDraftXmlOut = {
      formCode: '03/TNDN',
      status: 'no_data',
      hasData: false,
      draftBanner: 'BAN NHAP',
      humanReviewRequired: true,
      autoSigned: false,
      autoFiled: false,
      periodLabel: '2026',
      fiscalYear: 2026,
      taxCode: null,
      taxpayerName: null,
      fileName: null,
      contentType: 'application/xml; charset=utf-8',
      xmlContent: null,
      xmlSha256: null,
      byteSize: 0,
      taxPayableAmount: null,
      blockReason: null,
      warnings: [],
      outOfScopeForms: [],
      indicators: {},
      form01TndnMemo: null,
    };

    const noDataHtml = wrap('vi', <HtkkXmlDraftResultView result={base} />);
    expect(noDataHtml).toContain('data-testid="htkk-draft-no-data"');
    expect(noDataHtml).not.toContain('htkk-draft-download-btn');

    const blockedHtml = wrap(
      'en',
      <HtkkXmlDraftResultView result={{ ...base, status: 'blocked', blockReason: 'tax_code_required' }} />,
    );
    expect(blockedHtml).toContain('data-testid="htkk-draft-blocked"');
    expect(blockedHtml).toContain('tax code');

    const draftHtml = wrap(
      'vi',
      <HtkkXmlDraftResultView
        result={{
          ...base,
          status: 'draft',
          hasData: true,
          taxCode: '0312345678',
          taxpayerName: 'Công ty Test',
          fileName: 'HTKK_03TNDN_BAN_NHAP_0312345678_2026.xml',
          xmlContent: '<HSoThueDTu/>',
          xmlSha256: 'a'.repeat(64),
          byteSize: 13,
          taxPayableAmount: '36500000',
          form01TndnMemo: { rowCount: 2, totalAmount: '5000000', missingSellerInfoCount: 0, truncated: false },
        }}
        onDownload={() => undefined}
      />,
    );
    expect(draftHtml).toContain('data-testid="htkk-draft-result"');
    expect(draftHtml).toContain('data-testid="htkk-draft-download-btn"');
    expect(draftHtml).toContain('data-testid="htkk-draft-01tndn-memo"');
  });

  it('renders eTax match preview statuses, XXE alert, and manual upload notice', () => {
    const preview: EtaxReceiptMatchPreviewOut = {
      legalEntityId: '00000000-0000-4000-8000-000000000001',
      matchStatus: 'rejected_notice',
      noticeKind: 'rejected',
      xxeBlocked: true,
      manualUploadRequired: true,
      allowedFileSources: ['upload'],
      checks: {
        taxCode: 'mismatch',
        period: 'match',
        returnKind: 'match',
        amount: 'missing',
        duplicate: 'none',
      },
      expectedTaxCode: '0312345678',
      parsedTaxCode: '0399999991',
      expectedPeriod: '2026-09',
      parsedPeriod: '2026-09',
      expectedReturnKind: 'cit_03_tndn',
      parsedReturnKind: 'cit_03_tndn',
      expectedAmount: '1000000',
      parsedAmount: null,
      parsedCurrency: null,
      amountDelta: null,
      receiptNumber: 'TB-1',
      paymentDate: '2026-10-15',
      subcode: null,
      taxType: null,
      confidence: 'medium',
      existingReceiptIds: [],
      warnings: ['GDT notice rejected'],
    };

    const html = wrap('vi', <EtaxMatchPreviewResultView preview={preview} />);
    expect(html).toContain('data-testid="etax-match-status"');
    expect(html).toContain('data-testid="etax-match-xxe-blocked"');
    expect(html).toContain('data-testid="etax-match-manual-upload-notice"');
    expect(html).toContain('#8257');
  });
});
