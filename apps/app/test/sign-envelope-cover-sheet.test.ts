// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for Wave 42B (Slice 128): Printable 1-Page Envelope Filing Cover Sheet.
// Covers deterministic shaping, decimal.js money formatting, offline #sha256= QR URL,
// hr_contract & meeting_minutes confidentiality boundaries, AI-off parity, human-approved summary,
// secret/token redaction, bilingual VI/EN dialog rendering, and route wiring.
import { readFileSync } from 'node:fs';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { SignEnvelopeCoverSheetDialog } from '../src/components/sign/SignEnvelopeCoverSheetDialog.tsx';
import {
  COVER_SHEET_MAX_SIGNER_ROWS,
  buildEnvelopeCoverSheet,
  formatCoverSheetMoney,
  formatCoverSheetTimestamp,
  redactCoverSheetText,
  resolveCoverSheetMaxSignerRows,
  type CoverSheetDepositLike,
  type CoverSheetEnvelopeLike,
  type CoverSheetSignerLike,
} from '../src/features/sign/envelope-cover-sheet.ts';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ children }: { children?: ReactNode }) => createElement('div', { 'data-mock': 'dialog' }, children),
  DialogContent: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
    createElement('div', { 'data-mock': 'dialog-content', 'data-testid': rest['data-testid'] }, children),
  DialogDescription: ({ children }: { children?: ReactNode }) => createElement('p', null, children),
  DialogFooter: ({ children }: { children?: ReactNode }) => createElement('footer', null, children),
  DialogHeader: ({ children }: { children?: ReactNode }) => createElement('header', null, children),
  DialogTitle: ({ children }: { children?: ReactNode }) => createElement('h1', null, children),
}));

const VALID_SEALED_SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
const VALID_SOURCE_SHA = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ORIGIN = 'https://app.ludy.vn';
const DASH_RE = /[\u2013\u2014]/;

function makeBaseEnvelope(overrides: Partial<CoverSheetEnvelopeLike> = {}): CoverSheetEnvelopeLike {
  return {
    id: '01JTESTWAVE42B00000000001',
    title: 'Hợp đồng cung cấp dịch vụ kế toán 2027',
    status: 'completed',
    sourceKind: 'standalone',
    routingMode: 'sequential',
    sealStatus: 'sealed',
    pageCount: 6,
    certificateCode: 'cs-42b0-1280-abcd',
    sourceSha256: VALID_SOURCE_SHA,
    sealedSha256: VALID_SEALED_SHA.toUpperCase(),
    certificateSha256: 'f'.repeat(64),
    createdAt: '2027-02-01T02:00:00.000Z',
    sentAt: '2027-02-01T02:15:00.000Z',
    completedAt: '2027-02-01T04:30:00.000Z',
    expiresAt: '2027-02-15T16:59:00.000Z',
    sharedSummary: null,
    ...overrides,
  };
}

function makeBaseSigners(): CoverSheetSignerLike[] {
  return [
    {
      id: 's-2',
      name: 'Trần Thị Bình',
      roleLabel: 'Bên B - Khách hàng',
      signerRole: 'signer',
      routingOrder: 2,
      status: 'signed',
      signedAt: '2027-02-01T04:30:00.000Z',
      viewedAt: '2027-02-01T04:10:00.000Z',
      otpVerifiedAt: '2027-02-01T04:28:00.000Z',
      delegatedFromName: null,
    },
    {
      id: 's-1',
      name: 'Nguyễn Văn An',
      roleLabel: 'Bên A - Giám đốc',
      signerRole: 'signer',
      routingOrder: 1,
      status: 'signed',
      signedAt: '2027-02-01T03:00:00.000Z',
      viewedAt: '2027-02-01T02:45:00.000Z',
      otpVerifiedAt: null,
      delegatedFromName: 'Lê Minh Khôi',
    },
    {
      id: 's-3',
      name: 'Phạm Kế Toán',
      roleLabel: 'Lưu trữ kế toán',
      signerRole: 'cc',
      routingOrder: 3,
      status: 'pending',
      signedAt: null,
      viewedAt: null,
      otpVerifiedAt: null,
    },
  ];
}

describe('envelope-cover-sheet pure builder (Wave 42B, Slice 128)', () => {
  it('shapes metadata, sorts signers by routingOrder, prefers sealed SHA-256, and builds offline verify QR URL', () => {
    const model = buildEnvelopeCoverSheet({
      envelope: makeBaseEnvelope(),
      signers: makeBaseSigners(),
      orgName: 'Công ty TNHH Minh Phát',
      origin: ORIGIN,
      locale: 'vi',
      generatedAtIso: '2027-02-01T05:00:00.000Z',
    });

    expect(model.envelopeId).toBe('01JTESTWAVE42B00000000001');
    expect(model.title).toBe('Hợp đồng cung cấp dịch vụ kế toán 2027');
    expect(model.orgName).toBe('Công ty TNHH Minh Phát');
    expect(model.certificateCode).toBe('CS-42B0-1280-ABCD');
    expect(model.documentSha256).toBe(VALID_SEALED_SHA);
    expect(model.shortSha256).toBe(VALID_SEALED_SHA.slice(0, 12));
    expect(model.sha256Source).toBe('sealed');
    expect(model.verifyQrUrl).toBe(`${ORIGIN}/-/sign/verify#sha256=${VALID_SEALED_SHA}`);
    expect(model.verifyPath).toBe(`/-/sign/verify#sha256=${VALID_SEALED_SHA}`);
    expect(model.isConfidential).toBe(false);
    expect(model.pageCount).toBe(6);
    expect(model.routingMode).toBe('sequential');

    // Sorted by routingOrder: s-1 (1), s-2 (2), s-3 (3)
    expect(model.signers.map((s) => s.id)).toEqual(['s-1', 's-2', 's-3']);
    expect(model.signers[0]?.delegatedFromName).toBe('Lê Minh Khôi');
    expect(model.signers[1]?.otpVerified).toBe(true);
    expect(model.signerCounts).toEqual({
      totalSigners: 2,
      signedSigners: 2,
      totalApprovers: 0,
      approvedApprovers: 0,
      ccCount: 1,
    });
    expect(model.timestamps.completedAt).toBe(formatCoverSheetTimestamp('2027-02-01T04:30:00.000Z', 'vi'));
    expect(model.timestamps.generatedAt).toBe(formatCoverSheetTimestamp('2027-02-01T05:00:00.000Z', 'vi'));
    expect(model.approvedSummary).toBeNull();
    expect(model.financials).toBeNull();
  });

  it('falls back to sourceSha256 when unsealed and rejects hostile origins or invalid hashes', () => {
    const draftModel = buildEnvelopeCoverSheet({
      envelope: makeBaseEnvelope({
        status: 'sent',
        sealStatus: null,
        sealedSha256: null,
        certificateCode: 'invalid code!',
      }),
      signers: [],
      origin: ORIGIN,
      locale: 'en',
    });

    expect(draftModel.documentSha256).toBe(VALID_SOURCE_SHA);
    expect(draftModel.sha256Source).toBe('source');
    expect(draftModel.certificateCode).toBeNull();
    expect(draftModel.verifyQrUrl).toBe(`${ORIGIN}/-/sign/verify#sha256=${VALID_SOURCE_SHA}`);

    // Unsealed packet whose original Doc 1 was removed uses active documents[0].sourceSha256 over stale envelope.sourceSha256.
    const activeDoc1Sha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const reindexedPacketModel = buildEnvelopeCoverSheet({
      envelope: makeBaseEnvelope({
        status: 'draft',
        sealStatus: null,
        sealedSha256: null,
        sourceSha256: VALID_SOURCE_SHA,
      }),
      documents: [
        { docIndex: 2, sourceSha256: 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc' },
        { docIndex: 1, sourceSha256: activeDoc1Sha },
      ],
      signers: [],
      origin: ORIGIN,
      locale: 'vi',
    });
    expect(reindexedPacketModel.documentSha256).toBe(activeDoc1Sha);
    expect(reindexedPacketModel.verifyQrUrl).toBe(`${ORIGIN}/-/sign/verify#sha256=${activeDoc1Sha}`);

    const hostileOriginModel = buildEnvelopeCoverSheet({
      envelope: makeBaseEnvelope(),
      signers: [],
      origin: 'javascript:alert(1)',
      locale: 'en',
    });
    expect(hostileOriginModel.verifyQrUrl).toBeNull();
    expect(hostileOriginModel.verifyPath).toBe(`/-/sign/verify#sha256=${VALID_SEALED_SHA}`);

    const badHashModel = buildEnvelopeCoverSheet({
      envelope: makeBaseEnvelope({ sealedSha256: 'not-a-hash', sourceSha256: 'short' }),
      signers: [],
      origin: ORIGIN,
      locale: 'en',
    });
    expect(badHashModel.documentSha256).toBeNull();
    expect(badHashModel.verifyQrUrl).toBeNull();
    expect(badHashModel.verifyPath).toBeNull();
  });

  it('formats money strictly via decimal.js without float precision loss and computes formula deposits', () => {
    // Precision past Number.MAX_SAFE_INTEGER
    expect(formatCoverSheetMoney('9999999999999999.2500', 'VND', 'vi')).toBe('9.999.999.999.999.999,25 VND');
    expect(formatCoverSheetMoney('9999999999999999.2500', 'VND', 'en')).toBe('9,999,999,999,999,999.25 VND');
    expect(formatCoverSheetMoney('125000000.0000', 'VND', 'vi')).toBe('125.000.000 VND');
    expect(formatCoverSheetMoney('125000000.0000', 'VND', 'en')).toBe('125,000,000 VND');
    expect(formatCoverSheetMoney('-100', 'VND', 'vi')).toBeNull();
    expect(formatCoverSheetMoney('NaN', 'VND', 'vi')).toBeNull();

    const deposit: CoverSheetDepositLike = {
      amountMode: 'formula',
      amount: null,
      formulaFieldKey: 'contract_total',
      depositPercent: 30,
      currency: 'VND',
      signerProofFilename: 'unc-dat-coc.pdf',
    };

    const model = buildEnvelopeCoverSheet({
      envelope: makeBaseEnvelope(),
      signers: makeBaseSigners(),
      fields: [
        {
          fieldType: 'formula',
          fieldKey: 'contract_total',
          valueText: '85500000.0000',
        },
      ],
      deposit,
      origin: ORIGIN,
      locale: 'vi',
    });

    expect(model.financials).not.toBeNull();
    expect(model.financials?.contractValueFormatted).toBe('85.500.000 VND');
    expect(model.financials?.depositAmountFormatted).toBe('25.650.000 VND');
    expect(model.financials?.depositPercent).toBe(30);
    expect(model.financials?.depositProofRecorded).toBe(true);
    expect(model.financials?.depositNoticeRecorded).toBe(false);

    // Transfer notice without an uploaded proof file must NOT claim deposit proof is recorded.
    const noticeOnlyModel = buildEnvelopeCoverSheet({
      envelope: makeBaseEnvelope(),
      signers: makeBaseSigners(),
      deposit: {
        amountMode: 'fixed',
        amount: '15000000',
        currency: 'VND',
        signerNoticeAt: '2027-02-01T04:45:00.000Z',
        signerProofFilename: null,
      },
      origin: ORIGIN,
      locale: 'vi',
    });
    expect(noticeOnlyModel.financials?.depositProofRecorded).toBe(false);
    expect(noticeOnlyModel.financials?.depositNoticeRecorded).toBe(true);
  });

  it('extracts contract value from a signed pricing_table field and fixed deposit', () => {
    const pricingJson = JSON.stringify({
      version: 1,
      selectionMode: 'single',
      packageId: 'pkg-pro',
      packageName: 'Gói Chuyên nghiệp',
      packagePrice: '50000000',
      addonIds: [],
      subtotal: '50000000',
      vatRate: '10',
      vatAmount: '5000000',
      grandTotal: '55000000',
      summaryText: 'Gói Chuyên nghiệp: 55.000.000 VND',
    });

    const model = buildEnvelopeCoverSheet({
      envelope: makeBaseEnvelope(),
      signers: makeBaseSigners(),
      fields: [{ fieldType: 'pricing_table', fieldKey: 'pricing', valueText: pricingJson }],
      deposit: { amountMode: 'fixed', amount: '16500000.00', currency: 'VND' },
      origin: ORIGIN,
      locale: 'en',
    });

    expect(model.financials?.contractValueFormatted).toBe('55,000,000 VND');
    expect(model.financials?.depositAmountFormatted).toBe('16,500,000 VND');

    // Never compute a VND formula deposit from a mismatched non-VND contract value override.
    const mismatchedCurrencyModel = buildEnvelopeCoverSheet({
      envelope: makeBaseEnvelope(),
      signers: makeBaseSigners(),
      contractValue: { amount: '10000', currency: 'USD' },
      deposit: { amountMode: 'formula', amount: null, depositPercent: 20, currency: 'VND' },
      origin: ORIGIN,
      locale: 'en',
    });
    expect(mismatchedCurrencyModel.financials?.contractValueFormatted).toBe('10,000 USD');
    expect(mismatchedCurrencyModel.financials?.depositAmountFormatted).toBeNull();
    expect(mismatchedCurrencyModel.financials?.depositPercent).toBe(20);

    // Non-VND formula field referenced by VND deposit must NOT be mislabeled as VND or used for a VND deposit.
    const usdFormulaModel = buildEnvelopeCoverSheet({
      envelope: makeBaseEnvelope(),
      signers: makeBaseSigners(),
      fields: [
        {
          fieldType: 'formula',
          fieldKey: 'usd_total',
          valueText: '10000',
          formula: { currency: 'USD' },
        },
      ],
      deposit: {
        amountMode: 'formula',
        amount: null,
        formulaFieldKey: 'usd_total',
        depositPercent: 25,
        currency: 'VND',
      },
      origin: ORIGIN,
      locale: 'vi',
    });
    expect(usdFormulaModel.financials?.contractValueFormatted).toBeNull();
    expect(usdFormulaModel.financials?.depositAmountFormatted).toBeNull();
    expect(usdFormulaModel.financials?.depositPercent).toBe(25);

    // When deposit.formulaFieldKey targets a hidden/null field, never fall back to an unrelated pricing table total.
    const hiddenFormulaTargetModel = buildEnvelopeCoverSheet({
      envelope: makeBaseEnvelope(),
      signers: makeBaseSigners(),
      fields: [
        { fieldType: 'pricing_table', fieldKey: 'pricing', valueText: pricingJson },
        { fieldType: 'number', fieldKey: 'service_fee', valueText: null },
      ],
      deposit: {
        amountMode: 'formula',
        amount: null,
        formulaFieldKey: 'service_fee',
        depositPercent: 30,
        currency: 'VND',
      },
      origin: ORIGIN,
      locale: 'vi',
    });
    expect(hiddenFormulaTargetModel.financials?.contractValueFormatted).toBe('55.000.000 VND');
    expect(hiddenFormulaTargetModel.financials?.depositAmountFormatted).toBeNull();
    expect(hiddenFormulaTargetModel.financials?.depositPercent).toBe(30);
  });

  it('enforces hr_contract and meeting_minutes confidentiality boundaries by omitting commercials and summaries', () => {
    for (const sourceKind of ['hr_contract', 'meeting_minutes'] as const) {
      const model = buildEnvelopeCoverSheet({
        envelope: makeBaseEnvelope({
          sourceKind,
          sharedSummary: {
            summaryText: 'Tóm tắt bí mật không được phép xuất trên bìa.',
            keyTerms: [{ label: 'Lương', value: '30.000.000 VND' }],
          },
        }),
        signers: makeBaseSigners(),
        contractValue: { amount: '360000000', currency: 'VND' },
        deposit: { amountMode: 'fixed', amount: '10000000', currency: 'VND' },
        origin: ORIGIN,
        locale: 'vi',
      });

      expect(model.isConfidential).toBe(true);
      expect(model.financials).toBeNull();
      expect(model.approvedSummary).toBeNull();
    }
  });

  it('renders human-approved saved summary (max 3 lines, max 3 terms) on non-confidential envelopes and works 100% AI off', () => {
    const withSummary = buildEnvelopeCoverSheet({
      envelope: makeBaseEnvelope({
        sharedSummary: {
          summaryText: 'Dòng 1: Thời hạn 12 tháng.\nDòng 2: Thanh toán trong 7 ngày.\nDòng 3: Bảo hành 6 tháng.\nDòng 4: Bị cắt để vừa 1 trang A4.',
          keyTerms: [
            { label: 'Thời hạn', value: '12 tháng' },
            { label: 'Thanh toán', value: 'Chuyển khoản 7 ngày' },
            { label: 'Bảo hành', value: '6 tháng' },
            { label: 'Bị cắt', value: 'Điều khoản thứ 4' },
          ],
        },
      }),
      signers: makeBaseSigners(),
      origin: ORIGIN,
      locale: 'vi',
    });

    expect(withSummary.approvedSummary).not.toBeNull();
    expect(withSummary.approvedSummary?.lines).toHaveLength(3);
    expect(withSummary.approvedSummary?.lines.join(' ')).not.toContain('Dòng 4');
    expect(withSummary.approvedSummary?.keyTerms).toHaveLength(3);

    const aiOffModel = buildEnvelopeCoverSheet({
      envelope: makeBaseEnvelope({ sharedSummary: null }),
      signers: makeBaseSigners(),
      origin: ORIGIN,
      locale: 'vi',
    });
    expect(aiOffModel.approvedSummary).toBeNull();
    expect(aiOffModel.title).toBe('Hợp đồng cung cấp dịch vụ kế toán 2027');
  });

  it('strictly redacts signing links, tokens, JWTs, OTPs, PINs, and API secrets from text fields', () => {
    const syntheticJwt = ['eyJ' + 'headerTest01', 'eyJ' + 'payloadTest01', 'sigTest01'].join('.');
    const dirty = [
      'Link https://app.ludy.vn/-/sign#secret-signing-token-99999',
      'Direct /-/sign/d?token=abc123456',
      'Bearer superSecretTokenValue12345',
      `JWT ${syntheticJwt}`,
      'OTP: 849201',
      'OTP\u200B: 919293',
      'PIN=2580',
      'ludy_sk_liveSecretKey999',
    ].join(' | ');

    const redacted = redactCoverSheetText(dirty);
    expect(redacted).not.toContain('secret-signing-token-99999');
    expect(redacted).not.toContain('abc123456');
    expect(redacted).not.toContain('superSecretTokenValue12345');
    expect(redacted).not.toContain('payloadTest01');
    expect(redacted).not.toContain('849201');
    expect(redacted).not.toContain('919293');
    expect(redacted).not.toContain('2580');
    expect(redacted).not.toContain('ludy_sk_liveSecretKey999');

    const model = buildEnvelopeCoverSheet({
      envelope: makeBaseEnvelope({
        title: 'Hợp đồng OTP: 778899 https://app.ludy.vn/-/sign#tok_secret_xyz',
        sharedSummary: {
          summaryText: 'Mã xác thực: 654321 và Bearer token_very_secret_abc',
        },
      }),
      signers: makeBaseSigners(),
      origin: ORIGIN,
      locale: 'vi',
    });

    const serialized = JSON.stringify(model);
    expect(serialized).not.toContain('778899');
    expect(serialized).not.toContain('tok_secret_xyz');
    expect(serialized).not.toContain('654321');
    expect(serialized).not.toContain('token_very_secret_abc');
    expect(serialized).not.toMatch(DASH_RE);

    // Ordinary Vietnamese "pin" (battery) titles must not be falsely redacted.
    expect(redactCoverSheetText('Hợp đồng mua pin: Lithium 48V')).toBe('Hợp đồng mua pin: Lithium 48V');
  });

  it('adapts signer row budget to optional sections so fullest cover sheet stays compact for A4', () => {
    expect(resolveCoverSheetMaxSignerRows(false, false)).toBe(COVER_SHEET_MAX_SIGNER_ROWS);
    expect(resolveCoverSheetMaxSignerRows(true, false)).toBe(COVER_SHEET_MAX_SIGNER_ROWS - 2);
    expect(resolveCoverSheetMaxSignerRows(false, true)).toBe(COVER_SHEET_MAX_SIGNER_ROWS - 2);
    expect(resolveCoverSheetMaxSignerRows(true, true)).toBe(COVER_SHEET_MAX_SIGNER_ROWS - 4);

    const manySigners: CoverSheetSignerLike[] = Array.from({ length: COVER_SHEET_MAX_SIGNER_ROWS + 4 }, (_, i) => ({
      id: `signer-${i + 1}`,
      name: `Người ký ${i + 1}`,
      signerRole: 'signer',
      routingOrder: i + 1,
      status: 'signed',
      signedAt: '2027-02-01T04:00:00.000Z',
    }));

    const baseModel = buildEnvelopeCoverSheet({
      envelope: makeBaseEnvelope(),
      signers: manySigners,
      origin: ORIGIN,
      locale: 'vi',
    });
    expect(baseModel.signers).toHaveLength(COVER_SHEET_MAX_SIGNER_ROWS);
    expect(baseModel.totalRecipients).toBe(COVER_SHEET_MAX_SIGNER_ROWS + 4);
    expect(baseModel.omittedSignersCount).toBe(4);

    const fullModel = buildEnvelopeCoverSheet({
      envelope: makeBaseEnvelope({
        sharedSummary: { summaryText: 'Tóm tắt đã duyệt ngắn gọn.' },
      }),
      signers: manySigners,
      contractValue: { amount: '120000000', currency: 'VND' },
      origin: ORIGIN,
      locale: 'vi',
    });
    expect(fullModel.signers).toHaveLength(COVER_SHEET_MAX_SIGNER_ROWS - 4);
    expect(fullModel.omittedSignersCount).toBe(8);
  });
});

describe('SignEnvelopeCoverSheetDialog SSR & wiring', () => {
  it('renders crisp bilingual VI and EN cover sheet dialogs with offline SVG QR and zero em/en dashes', () => {
    for (const locale of ['vi', 'en'] as const) {
      const html = renderToStaticMarkup(
        createElement(IntlProvider, {
          locale,
          messages: catalog(locale),
          children: createElement(SignEnvelopeCoverSheetDialog, {
            open: true,
            onOpenChange: () => {},
            envelope: makeBaseEnvelope({
              sharedSummary: {
                summaryText: 'Tóm tắt đã duyệt: thời hạn 12 tháng.',
                keyTerms: [{ label: 'Kỳ hạn', value: '12 tháng' }],
              },
            }),
            signers: makeBaseSigners(),
            contractValue: { amount: '120000000', currency: 'VND' },
            deposit: { amountMode: 'fixed', amount: '36000000', currency: 'VND' },
            orgName: 'Công ty TNHH Minh Phát',
            origin: ORIGIN,
            generatedAtIso: '2027-02-01T05:00:00.000Z',
          }),
        }),
      );

      expect(html).toContain('data-testid="sign-cover-sheet-article"');
      expect(html).toContain('sign-cover-sheet');
      expect(html).toContain('CS-42B0-1280-ABCD');
      expect(html).toContain(VALID_SEALED_SHA);
      expect(html).toContain(`${ORIGIN}/-/sign/verify#sha256=${VALID_SEALED_SHA}`);
      expect(html).toContain('data-testid="sign-cover-sheet-qr-svg"');
      expect(html).toContain('<path d="');
      expect(html).toContain('data-testid="sign-cover-sheet-signers-table"');
      expect(html).toContain('data-testid="sign-cover-sheet-approved-summary"');
      expect(html).toContain(locale === 'vi' ? '120.000.000 VND' : '120,000,000 VND');
      expect(html).toContain(locale === 'vi' ? '36.000.000 VND' : '36,000,000 VND');
      // CC recipient row must render neutral '-' in the signed-at cell instead of Pending / Chưa ký.
      expect(html).toContain('data-testid="sign-cover-sheet-signer-signed-at-s-3">-</td>');
      expect(html).not.toMatch(DASH_RE);
    }

    // Notice-only deposit renders transfer-reported badge, not deposit-proof badge.
    const noticeHtml = renderToStaticMarkup(
      createElement(IntlProvider, {
        locale: 'vi',
        messages: catalog('vi'),
        children: createElement(SignEnvelopeCoverSheetDialog, {
          open: true,
          onOpenChange: () => {},
          envelope: makeBaseEnvelope(),
          signers: makeBaseSigners(),
          deposit: {
            amountMode: 'fixed',
            amount: '36000000',
            currency: 'VND',
            signerNoticeAt: '2027-02-01T04:45:00.000Z',
            signerProofFilename: null,
          },
          origin: ORIGIN,
        }),
      }),
    );
    expect(noticeHtml).toContain('data-testid="sign-cover-sheet-deposit-notice-badge"');
    expect(noticeHtml).not.toContain('data-testid="sign-cover-sheet-deposit-proof-badge"');

    // Mixed signer + approver progress renders both counts cleanly.
    const mixedApproverHtml = renderToStaticMarkup(
      createElement(IntlProvider, {
        locale: 'en',
        messages: catalog('en'),
        children: createElement(SignEnvelopeCoverSheetDialog, {
          open: true,
          onOpenChange: () => {},
          envelope: makeBaseEnvelope({ status: 'in_progress' }),
          signers: [
            ...makeBaseSigners().slice(0, 1),
            {
              id: 'appr-1',
              name: 'CFO Approver',
              roleLabel: 'Finance Director',
              signerRole: 'approver',
              routingOrder: 1,
              status: 'pending',
              signedAt: null,
            },
          ],
          origin: ORIGIN,
        }),
      }),
    );
    expect(mixedApproverHtml).toContain('1/1 signers · 0/1 approvers');
  });

  it('mounts nothing when closed and omits financials/summary on hr_contract', () => {
    const closedHtml = renderToStaticMarkup(
      createElement(IntlProvider, {
        locale: 'vi',
        messages: catalog('vi'),
        children: createElement(SignEnvelopeCoverSheetDialog, {
          open: false,
          onOpenChange: () => {},
          envelope: makeBaseEnvelope(),
          signers: makeBaseSigners(),
          origin: ORIGIN,
        }),
      }),
    );
    expect(closedHtml).toBe('');

    const hrHtml = renderToStaticMarkup(
      createElement(IntlProvider, {
        locale: 'vi',
        messages: catalog('vi'),
        children: createElement(SignEnvelopeCoverSheetDialog, {
          open: true,
          onOpenChange: () => {},
          envelope: makeBaseEnvelope({
            sourceKind: 'hr_contract',
            sharedSummary: { summaryText: 'Lương nội bộ bí mật' },
          }),
          signers: makeBaseSigners(),
          contractValue: { amount: '50000000', currency: 'VND' },
          deposit: { amountMode: 'fixed', amount: '5000000', currency: 'VND' },
          origin: ORIGIN,
        }),
      }),
    );
    expect(hrHtml).toContain('data-testid="sign-cover-sheet-confidential-badge"');
    expect(hrHtml).not.toContain('data-testid="sign-cover-sheet-financials"');
    expect(hrHtml).not.toContain('data-testid="sign-cover-sheet-approved-summary"');
    expect(hrHtml).not.toContain('50.000.000 VND');
    expect(hrHtml).not.toContain('Lương nội bộ bí mật');
  });

  it('lazy-loads SignEnvelopeCoverSheetDialog in sign-envelope-detail.tsx with cover sheet trigger button', () => {
    const detailSrc = readFileSync(
      new URL('../src/routes/sign-envelope-detail.tsx', import.meta.url),
      'utf8',
    );
    expect(detailSrc).toContain("import('../components/sign/SignEnvelopeCoverSheetDialog.tsx')");
    expect(detailSrc).toContain('data-testid="sign-envelope-cover-sheet-open-btn"');
    expect(detailSrc).toContain('<SignEnvelopeCoverSheetDialog');
  });
});
