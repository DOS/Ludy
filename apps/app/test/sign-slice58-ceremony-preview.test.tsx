// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Slice 58 (#8119):
// - Pure deterministic preview model: buildCeremonyDraftPreviewModel (doc/page grouping, reading order, all field types, pricing VND totals, strict PNG allowlist)
// - Watermarked A4 HTML renderer: renderWatermarkedDraftPreviewHtml (VI/EN watermark, zero em/en dashes, XSS escaping, zero <script>/document.write, strict PNG allowlist, @media print)
// - CeremonyDraftPreviewDialog SSR rendering (watermark banner, progress/missing badges, jump button, download/print actions)
// - SignCeremonyReadyView integration (preview button present for signer, suppressed for approver, submit disabled preserved)
// - VI/EN i18n parity for sign.ceremonyPreview and zero em/en dashes
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { EvaluateSignFieldLogicResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { PublicSignField } from '../src/lib/sign-api.ts';
import type { CeremonyFieldAnswer } from '../src/lib/sign-ceremony-validation.ts';
import {
  buildCeremonyDraftPreviewModel,
  DRAFT_PREVIEW_WATERMARK_EN,
  DRAFT_PREVIEW_WATERMARK_VI,
  renderWatermarkedDraftPreviewHtml,
  sanitizeDraftPreviewFilename,
  sanitizeSignaturePngDataUrl,
  type CeremonyDraftPreviewDocumentMeta,
} from '../src/lib/sign-ceremony-preview.ts';

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to, ...rest }: { children?: ReactNode; to: string } & Record<string, unknown>) =>
      createElement('a', { href: to, ...rest }, children),
    useParams: () => ({ slug: 'acme', id: '01900000-0000-7000-8000-000000008119' }),
    useNavigate: () => vi.fn(),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    orpc: {},
    queryClient: new QC(),
    client: {},
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, ...rest }: { children?: ReactNode | undefined } & Record<string, unknown>) =>
      createElement(
        tag,
        typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : null,
        children,
      );
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-testid': 'mock-dialog-root' }, children) : null,
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
  };
});

vi.mock('../src/components/sign/pdf-canvas-viewer.tsx', async () => {
  const { createElement } = await import('react');
  return {
    PdfCanvasViewer: ({
      pageNumber,
      renderOverlay,
    }: {
      pageNumber: number;
      renderOverlay?: (page: number) => ReactNode;
    }) =>
      createElement(
        'div',
        { 'data-testid': 'mock-pdf-viewer' },
        renderOverlay ? renderOverlay(pageNumber) : null,
      ),
  };
});

const { CeremonyDraftPreviewDialog } = await import(
  '../src/components/sign/ceremony-draft-preview-dialog.tsx'
);
const { SignCeremonyReadyView } = await import('../src/routes/sign-ceremony.tsx');

const VALID_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function renderLocale(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

function makeField(
  overrides: Partial<PublicSignField> & { id: string; fieldType: PublicSignField['fieldType'] },
): PublicSignField {
  return {
    documentId: null,
    pageNumber: 1,
    xNorm: 0.1,
    yNorm: 0.2,
    wNorm: 0.25,
    hNorm: 0.06,
    label: overrides.id,
    required: true,
    ...overrides,
  };
}

describe('eSign Slice 58: buildCeremonyDraftPreviewModel & PNG allowlist (#8119)', () => {
  it('enforces strict PNG data URL allowlist and rejects javascript:/svg/https URLs', () => {
    expect(sanitizeSignaturePngDataUrl(VALID_PNG_DATA_URL)).toBe(VALID_PNG_DATA_URL);
    expect(sanitizeSignaturePngDataUrl('javascript:alert(1)')).toBeNull();
    expect(
      sanitizeSignaturePngDataUrl('data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+'),
    ).toBeNull();
    expect(sanitizeSignaturePngDataUrl('https://evil.example/sig.png')).toBeNull();
    expect(sanitizeSignaturePngDataUrl('data:image/png;base64,abc" onload="alert(1)')).toBeNull();
    expect(sanitizeSignaturePngDataUrl('')).toBeNull();
    expect(sanitizeSignaturePngDataUrl(null)).toBeNull();
  });

  it('sanitizes draft preview download filenames safely', () => {
    expect(sanitizeDraftPreviewFilename('Hợp đồng dịch vụ 2026 / Sao Mai')).toBe(
      'hop-dong-dich-vu-2026-sao-mai-draft-preview.html',
    );
    expect(sanitizeDraftPreviewFilename('   ')).toBe('ludy-draft-draft-preview.html');
  });

  it('groups fields by document and page in reading order and formats all field types', () => {
    const packetDocuments: CeremonyDraftPreviewDocumentMeta[] = [
      { id: 'doc-1', docIndex: 1, title: 'Hợp đồng chính', pageCount: 2 },
      { id: 'doc-2', docIndex: 2, title: 'Phụ lục báo giá', pageCount: 1 },
    ];

    const visibleFields: PublicSignField[] = [
      makeField({
        id: 'f-pricing',
        documentId: 'doc-2',
        fieldType: 'pricing_table',
        pageNumber: 1,
        yNorm: 0.2,
        label: 'Bảng giá dịch vụ',
      }),
      makeField({
        id: 'f-sig-bad',
        documentId: 'doc-1',
        fieldType: 'signature',
        pageNumber: 2,
        yNorm: 0.8,
        label: 'Chữ ký không hợp lệ',
      }),
      makeField({
        id: 'f-sig-ok',
        documentId: 'doc-1',
        fieldType: 'signature',
        pageNumber: 2,
        yNorm: 0.5,
        label: 'Chữ ký Bên B',
      }),
      makeField({
        id: 'f-name',
        documentId: 'doc-1',
        fieldType: 'text',
        pageNumber: 1,
        yNorm: 0.2,
        label: 'Họ và tên',
      }),
      makeField({
        id: 'f-formula',
        documentId: 'doc-1',
        fieldType: 'formula',
        pageNumber: 1,
        yNorm: 0.3,
        label: 'Tổng thanh toán',
        formula: { expression: 'qty * price', currency: 'VND', decimals: 0 },
      }),
      makeField({
        id: 'f-attach',
        documentId: 'doc-1',
        fieldType: 'attachment',
        pageNumber: 1,
        yNorm: 0.4,
        label: 'Giấy phép kinh doanh',
      }),
      makeField({
        id: 'f-missing',
        documentId: 'doc-1',
        fieldType: 'date',
        pageNumber: 1,
        yNorm: 0.5,
        label: 'Ngày hiệu lực',
        required: true,
      }),
    ];

    const answers: Record<string, CeremonyFieldAnswer> = {
      'f-name': { valueText: 'Nguyễn Văn B' },
      'f-sig-ok': { signaturePngDataUrl: VALID_PNG_DATA_URL },
      'f-sig-bad': { signaturePngDataUrl: 'data:image/svg+xml;base64,PHN2Zz4=' },
      'f-attach': {
        attachment: {
          fileId: '01900000-0000-7000-8000-000000000001',
          filename: 'gpkd-sao-mai.pdf',
          contentType: 'application/pdf',
          sizeBytes: 2048,
          sha256: 'abc',
          uploadedAt: '2026-12-11T00:00:00Z',
        },
      },
    };

    const logicEval: EvaluateSignFieldLogicResult = {
      visibleByFieldId: {},
      hiddenFieldIds: [],
      computedFormulas: { 'f-formula': '15000000' },
      formulaErrors: {},
      computedPricingTables: {
        'f-pricing': {
          packageId: 'pkg-pro',
          packageName: 'Gói Doanh Nghiệp',
          packagePrice: '10000000',
          addons: [],
          currency: 'VND',
          subtotal: '10000000',
          vatRate: '10',
          vatAmount: '1000000',
          grandTotal: '11000000',
          summaryText: 'Gói Doanh Nghiệp (11.000.000 VND)',
        },
      },
      pricingTableErrors: {},
    };

    const model = buildCeremonyDraftPreviewModel({
      viewState: {
        orgName: 'Công ty TNHH Sao Mai',
        title: 'Hợp đồng dịch vụ 2026',
        signerName: 'Nguyễn Văn B',
        roleLabel: 'Bên B',
      },
      packetDocuments,
      visibleFields,
      answers,
      logicEval,
      locale: 'vi',
    });

    expect(model.documentCount).toBe(2);
    expect(model.totalFields).toBe(7);
    expect(model.missingRequiredCount).toBe(1);
    expect(model.documents.map((d) => d.docKey)).toEqual(['doc-1', 'doc-2']);
    expect(model.documents[0]!.pages.map((p) => p.pageNumber)).toEqual([1, 2]);
    expect(model.documents[0]!.pages[0]!.fields.map((f) => f.fieldId)).toEqual([
      'f-name',
      'f-formula',
      'f-attach',
      'f-missing',
    ]);

    const formulaField = model.documents[0]!.pages[0]!.fields[1]!;
    expect(formulaField.formattedValue).toBe('15.000.000 VND');

    const attachField = model.documents[0]!.pages[0]!.fields[2]!;
    expect(attachField.attachmentFilename).toBe('gpkd-sao-mai.pdf');

    const missingField = model.documents[0]!.pages[0]!.fields[3]!;
    expect(missingField.isMissingRequired).toBe(true);

    const sigOkField = model.documents[0]!.pages[1]!.fields[0]!;
    expect(sigOkField.signaturePngDataUrl).toBe(VALID_PNG_DATA_URL);

    const sigBadField = model.documents[0]!.pages[1]!.fields[1]!;
    expect(sigBadField.signaturePngDataUrl).toBeNull();

    const pricingField = model.documents[1]!.pages[0]!.fields[0]!;
    expect(pricingField.pricingPackageName).toBe('Gói Doanh Nghiệp');
    expect(pricingField.pricingGrandTotalVnd).toBe('11.000.000 VND');
  });

  it('does not flag optional empty fields as missing required', () => {
    const model = buildCeremonyDraftPreviewModel({
      viewState: {
        orgName: 'Công ty TNHH Sao Mai',
        title: 'Hợp đồng dịch vụ 2026',
        signerName: 'Nguyễn Văn B',
        roleLabel: 'Bên B',
      },
      packetDocuments: [{ id: 'doc-1', docIndex: 1, title: 'Hợp đồng chính', pageCount: 1 }],
      visibleFields: [
        makeField({
          id: 'f-optional-note',
          documentId: 'doc-1',
          fieldType: 'text',
          pageNumber: 1,
          yNorm: 0.2,
          label: 'Ghi chú thêm',
          required: false,
        }),
        makeField({
          id: 'f-optional-formula-err',
          documentId: 'doc-1',
          fieldType: 'formula',
          pageNumber: 1,
          yNorm: 0.4,
          label: 'Phụ phí tùy chọn',
          required: false,
          formula: { expression: 'a / b', decimals: 0, currency: 'VND' },
        }),
      ],
      answers: {},
      logicEval: {
        visibleByFieldId: {},
        hiddenFieldIds: [],
        computedFormulas: {},
        formulaErrors: { 'f-optional-formula-err': 'DIVISION_BY_ZERO' },
        computedPricingTables: {},
        pricingTableErrors: {},
      },
      locale: 'vi',
    });

    expect(model.requiredCount).toBe(0);
    expect(model.missingRequiredCount).toBe(0);
    expect(model.documents[0]!.pages[0]!.fields.every((f) => !f.isMissingRequired)).toBe(true);
  });
});

describe('eSign Slice 58: renderWatermarkedDraftPreviewHtml security & watermark (#8119)', () => {
  it('escapes XSS payloads, bans <script> and document.write, and renders VI/EN watermarks without em/en dashes', () => {
    const xssPayload = '<script>alert("xss")</script><img src=x onerror=alert(1)> & \'quoted\'';
    const modelVi = buildCeremonyDraftPreviewModel({
      viewState: {
        orgName: `Org ${xssPayload}`,
        title: `Title ${xssPayload}`,
        signerName: `Signer ${xssPayload}`,
        roleLabel: 'Bên B',
      },
      packetDocuments: [{ id: 'doc-1', docIndex: 1, title: `Doc ${xssPayload}`, pageCount: 1 }],
      visibleFields: [
        makeField({ id: 'f-xss', fieldType: 'text', label: `Label ${xssPayload}` }),
        makeField({ id: 'f-sig', fieldType: 'signature', label: 'Chữ ký' }),
      ],
      answers: {
        'f-xss': { valueText: xssPayload },
        'f-sig': { signaturePngDataUrl: VALID_PNG_DATA_URL },
      },
      locale: 'vi',
    });

    const htmlVi = renderWatermarkedDraftPreviewHtml(modelVi);
    expect(htmlVi).toContain(DRAFT_PREVIEW_WATERMARK_VI);
    expect(htmlVi).not.toContain('—');
    expect(htmlVi).not.toContain('–');
    expect(htmlVi.toLowerCase()).not.toContain('<script');
    expect(htmlVi).not.toContain('document.write');
    expect(htmlVi).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
    expect(htmlVi).toContain(`src="${VALID_PNG_DATA_URL}"`);
    expect(htmlVi).toContain('@media print');

    const modelEn = buildCeremonyDraftPreviewModel({
      viewState: {
        orgName: 'Acme Corp',
        title: 'Service Agreement',
        signerName: 'Alex Example',
        roleLabel: 'Counterparty',
      },
      packetDocuments: [{ id: 'doc-1', docIndex: 1, title: 'Service Agreement', pageCount: 1 }],
      visibleFields: [
        makeField({ id: 'f-1', fieldType: 'text', label: 'Phone' }),
      ],
      answers: {
        'f-1': { valueText: '0900000001' },
      },
      locale: 'en',
    });
    const htmlEn = renderWatermarkedDraftPreviewHtml(modelEn);
    expect(htmlEn).toContain(DRAFT_PREVIEW_WATERMARK_EN);
    expect(htmlEn).not.toContain('—');
    expect(htmlEn).not.toContain('–');
    expect(htmlEn.toLowerCase()).not.toContain('<script');
    expect(htmlEn).not.toContain('document.write');
  });
});

describe('eSign Slice 58: CeremonyDraftPreviewDialog & SignCeremonyReadyView SSR (#8119)', () => {
  const fields: PublicSignField[] = [
    makeField({ id: 'f-txt', fieldType: 'text', pageNumber: 1, yNorm: 0.2, label: 'Họ tên' }),
    makeField({ id: 'f-sig', fieldType: 'signature', pageNumber: 1, yNorm: 0.7, label: 'Chữ ký Bên B' }),
  ];

  const baseProps = {
    viewState: {
      state: 'ready' as const,
      orgName: 'Công ty TNHH Sao Mai',
      title: 'Hợp đồng dịch vụ 2026',
      message: null,
      signerName: 'Nguyễn Văn B',
      signerRole: 'signer' as const,
      roleLabel: 'Bên B',
      expiresAt: '2026-12-31T23:59:59Z',
      pageCount: 1,
      fields,
    },
    answers: {
      'f-txt': { valueText: 'Nguyễn Văn B' },
    },
    pdfBytes: new Uint8Array([37, 80, 68, 70]),
    loadingPdf: false,
    pdfError: null,
    viewerRenderError: null,
    pageNumber: 1,
    scale: 1,
    consentChecked: false,
    canSubmit: false,
    submitting: false,
    submitError: null,
    declineOpen: false,
    declineReason: '',
    declining: false,
    declineError: null,
    padFieldId: null,
    onPageChange: () => {},
    onScaleChange: () => {},
    onRenderStatusChange: () => {},
    onJumpToNext: () => {},
    onOpenPad: () => {},
    onUpdateAnswer: () => {},
    onConsentChange: () => {},
    onSubmit: () => {},
    onDeclineOpenChange: () => {},
    onDeclineReasonChange: () => {},
    onDeclineSubmit: () => {},
  };

  it('renders CeremonyDraftPreviewDialog with watermark notice, missing jump button, download and print actions', () => {
    const html = renderLocale(
      <CeremonyDraftPreviewDialog
        open={true}
        onOpenChange={() => {}}
        viewState={baseProps.viewState}
        packetDocuments={[{ id: null, docIndex: 1, title: baseProps.viewState.title, pageCount: 1 }]}
        visibleFields={fields}
        answers={{
          'f-txt': { valueText: 'Nguyễn Văn B' },
        }}
        onJumpToField={() => {}}
      />,
      'vi',
    );

    expect(html).toContain('data-testid="ceremony-draft-preview-dialog"');
    expect(html).toContain('data-testid="ceremony-draft-preview-watermark-banner"');
    expect(html).toContain('Bản xem trước chưa ký - Không có giá trị pháp lý');
    expect(html).toContain('data-testid="ceremony-draft-preview-missing-badge"');
    expect(html).toContain('data-testid="ceremony-draft-preview-jump-f-sig"');
    expect(html).not.toContain('data-testid="ceremony-draft-preview-jump-f-txt"');
    expect(html).toContain('data-testid="ceremony-draft-preview-download-btn"');
    expect(html).toContain('data-testid="ceremony-draft-preview-print-btn"');
    expect(html).toContain('Tải bản xem trước (.html)');
    expect(html).toContain('In / Lưu PDF');
  });

  it('shows preview button for signer in SignCeremonyReadyView, preserves disabled submit, and suppresses for approver', () => {
    const signerHtml = renderLocale(<SignCeremonyReadyView {...baseProps} />, 'vi');
    expect(signerHtml).toContain('data-testid="ceremony-draft-preview-btn"');
    expect(signerHtml).toMatch(/disabled=""[^>]*data-testid="ceremony-submit-btn"/);

    const approverHtml = renderLocale(
      <SignCeremonyReadyView
        {...baseProps}
        viewState={{
          ...baseProps.viewState,
          signerRole: 'approver',
          roleLabel: 'Người duyệt',
          fields: [],
        }}
      />,
      'vi',
    );
    expect(approverHtml).not.toContain('data-testid="ceremony-draft-preview-btn"');
  });

  it('maintains 1:1 VI/EN i18n key parity for sign.ceremonyPreview with zero em/en dashes', () => {
    const viKeys = Object.keys(viCatalog.sign.ceremonyPreview).sort();
    const enKeys = Object.keys(en.sign.ceremonyPreview).sort();
    expect(viKeys).toEqual(enKeys);
    expect(viKeys.length).toBeGreaterThanOrEqual(20);

    for (const key of viKeys) {
      const viVal = (viCatalog.sign.ceremonyPreview as Record<string, string>)[key]!;
      const enVal = (en.sign.ceremonyPreview as Record<string, string>)[key]!;
      expect(viVal.trim().length).toBeGreaterThan(0);
      expect(enVal.trim().length).toBeGreaterThan(0);
      expect(viVal).not.toMatch(/[—–]/);
      expect(enVal).not.toMatch(/[—–]/);
    }
  });
});
