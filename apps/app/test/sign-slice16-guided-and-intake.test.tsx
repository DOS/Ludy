// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for eSign Slice 16 (#7354):
// - SignWell desktop sticky guided signing bar (Start signing -> Next -> Review & finish, spotlight ring, approver suppression)
// - DocuSeal 2-step Form-First Direct Link (stepper, split layout, mounted PDF preview, 100% AI-off VN SME field hints)
// - Vy sign.intake_check deterministic AI-off fallback (template & envelope modes)
// - VI/EN i18n key parity and zero em/en dashes
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { buildDeterministicSignIntakeCheck, runSignIntakeCheck } from '@ludy/agent';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to, ...rest }: { children?: ReactNode; to: string } & Record<string, unknown>) =>
      createElement('a', { href: to, ...rest }, children),
    useParams: () => ({ slug: 'acme', id: '01900000-0000-7000-8000-000000000016' }),
    useNavigate: () => vi.fn(),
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

const { SignCeremonyReadyView } = await import('../src/routes/sign-ceremony.tsx');
const { SignDirectReadyView, formatDirectMergeVarLabel, validateDirectFieldHint } = await import(
  '../src/routes/sign-direct.tsx'
);

function renderLocale(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)}>
      {node}
    </IntlProvider>,
  );
}

describe('eSign Slice 16: SignWell desktop guided signing bar', () => {
  const baseFields = [
    {
      id: 'f-sig-1',
      documentId: null,
      fieldType: 'signature' as const,
      pageNumber: 1,
      xNorm: 0.1,
      yNorm: 0.7,
      wNorm: 0.25,
      hNorm: 0.08,
      label: 'Chữ ký Bên B',
      required: true,
    },
    {
      id: 'f-txt-1',
      documentId: null,
      fieldType: 'text' as const,
      pageNumber: 1,
      xNorm: 0.1,
      yNorm: 0.5,
      wNorm: 0.3,
      hNorm: 0.05,
      label: 'Mã số thuế',
      required: true,
    },
  ];

  const baseProps = {
    viewState: {
      state: 'ready' as const,
      orgName: 'Công ty TNHH Sao Mai',
      title: 'Hợp đồng dịch vụ 2026',
      signerName: 'Trần Thị B',
      signerRole: 'signer' as const,
      roleLabel: 'Bên B',
      pageCount: 1,
      fields: baseFields,
    },
    answers: {},
    pdfBytes: new Uint8Array([37, 80, 68, 70]),
    loadingPdf: false,
    pdfError: null,
    viewerRenderError: null,
    pageNumber: 1,
    scale: 0.95,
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

  it('shows Start signing CTA before first jump, Next CTA in progress, and Review & finish when all required fields are done', () => {
    const startHtml = renderLocale(<SignCeremonyReadyView {...baseProps} />, 'en');
    expect(startHtml).toContain('data-testid="ceremony-desktop-guided-bar"');
    expect(startHtml).toContain('data-testid="ceremony-desktop-next-btn"');
    expect(startHtml).toContain('Start signing');
    expect(startHtml).toContain('Completed 0/2');

    const midHtml = renderLocale(
      <SignCeremonyReadyView
        {...baseProps}
        activeFieldId="f-txt-1"
        hasStartedGuided={true}
        answers={{
          'f-sig-1': { signaturePngDataUrl: 'data:image/png;base64,iVBORw0KGgo=' },
        }}
      />,
      'en',
    );
    expect(midHtml).toContain('Next: Mã số thuế (1 left)');
    expect(midHtml).toContain('data-testid="ceremony-overlay-field-f-txt-1"');
    expect(midHtml).toContain('data-testid="ceremony-field-card-f-txt-1"');
    expect(midHtml).toContain('ring-2 ring-primary ring-offset-2 shadow-md');

    const doneHtml = renderLocale(
      <SignCeremonyReadyView
        {...baseProps}
        hasStartedGuided={true}
        answers={{
          'f-sig-1': { signaturePngDataUrl: 'data:image/png;base64,iVBORw0KGgo=' },
          'f-txt-1': { valueText: '0101234567' },
        }}
      />,
      'vi',
    );
    expect(doneHtml).toContain('data-testid="ceremony-desktop-finish-btn"');
    expect(doneHtml).toContain('Đến bước xác nhận &amp; gửi');
  });

  it('keeps both desktop guided bar and mobile dock hidden for approver role', () => {
    const approverHtml = renderLocale(
      <SignCeremonyReadyView
        {...baseProps}
        viewState={{
          ...baseProps.viewState,
          signerRole: 'approver',
          fields: [],
        }}
      />,
      'vi',
    );
    expect(approverHtml).not.toContain('data-testid="ceremony-desktop-guided-bar"');
    expect(approverHtml).not.toContain('data-testid="ceremony-mobile-dock"');
  });
});

describe('eSign Slice 16: DocuSeal Form-First Direct Link & VN SME field hints', () => {
  it('validates Vietnam SME field formats deterministically and never blocks template braces', () => {
    expect(validateDirectFieldHint('ma_so_thue', '0101234567')).toBeNull();
    expect(validateDirectFieldHint('tax_code', '0101234567-001')).toBeNull();
    expect(validateDirectFieldHint('mst', '12345')).toBe('taxCodeFormat');

    expect(validateDirectFieldHint('cccd', '079095001234')).toBeNull();
    expect(validateDirectFieldHint('cmnd', '123456789')).toBeNull();
    expect(validateDirectFieldHint('id_number', '1234')).toBe('cccdFormat');

    expect(validateDirectFieldHint('sdt', '0901 234 567')).toBeNull();
    expect(validateDirectFieldHint('so_dien_thoai', '090-123-4567')).toBeNull();
    expect(validateDirectFieldHint('phone', '84901234567')).toBe('phoneFormat');

    expect(validateDirectFieldHint('amount', '15,000,000')).toBeNull();
    expect(validateDirectFieldHint('gia_tri', '-500')).toBe('amountFormat');
    expect(validateDirectFieldHint('so_luong', 'abc')).toBe('placeholder');

    expect(validateDirectFieldHint('company_name', 'test')).toBe('placeholder');
    expect(validateDirectFieldHint('company_name', 'xxx')).toBe('placeholder');
    expect(validateDirectFieldHint('company_name', 'Cong ty {{signature, r2}} Khach')).toBeNull();

    expect(formatDirectMergeVarLabel('ma_so_thue')).toBe('Ma so thue');
    expect(formatDirectMergeVarLabel('companyName')).toBe('Company Name');
  });

  it('renders 2-step stepper, form-first split layout, and keeps PDF preview mounted in DOM', () => {
    const html = renderLocale(
      <SignDirectReadyView
        viewState={{
          state: 'ready',
          orgName: 'Công ty TNHH Sao Mai',
          title: 'Hợp đồng cung cấp dịch vụ',
          description: null,
          message: null,
          roleLabel: 'Bên B',
          signerRole: 'signer',
          emailRequired: false,
          requireEmailOtp: false,
          otpVerified: false,
          verifiedEmail: null,
          pageCount: 2,
          fieldCount: 2,
          mergeVariables: ['ma_so_thue', 'so_dien_thoai'],
        }}
        name="Nguyễn Văn B"
        email=""
        mergeValues={{ ma_so_thue: '12345', so_dien_thoai: '0901234567' }}
        starting={false}
        startError={null}
        pdfBytes={null}
        loadingPdf={true}
        pdfError={null}
        pageNumber={1}
        scale={0.95}
        onNameChange={() => {}}
        onEmailChange={() => {}}
        onMergeValueChange={() => {}}
        onPageChange={() => {}}
        onScaleChange={() => {}}
        onStart={() => {}}
      />,
      'vi',
    );
    expect(html).toContain('data-testid="sign-direct-stepper"');
    expect(html).toContain('1. Điền thông tin');
    expect(html).toContain('2. Xem &amp; Ký');
    expect(html).toContain('data-testid="sign-direct-pdf-toggle-btn"');
    expect(html).toContain('data-testid="sign-direct-pdf-preview"');
    expect(html).toContain('data-testid="direct-merge-hint-ma_so_thue"');
    expect(html).not.toContain('data-testid="direct-merge-hint-so_dien_thoai"');
  });
});

describe('eSign Slice 16: Vy sign.intake_check deterministic AI-off fallback', () => {
  it('flags unclear keys and missing SME fields in template mode without AI', async () => {
    const res = await runSignIntakeCheck(null, {
      mode: 'template',
      title: 'Hợp đồng dịch vụ',
      language: 'vi',
      mergeVariables: ['var1', 'ten_cong_ty'],
      roles: [{ roleKey: 'r1', roleLabel: 'Bên B', signerRole: 'signer' }],
    });
    expect(res.ai).toBe('off');
    expect(res.proposedByAi).toBe(false);
    expect(res.findings.some((f) => f.code === 'UNCLEAR_KEY' && f.fieldKey === 'var1')).toBe(true);
    expect(res.findings.some((f) => f.code === 'MISSING_TAX_CODE')).toBe(true);
    expect(res.findings.every((f) => f.proposedByAi === false)).toBe(true);
  });

  it('flags VN format mismatches and placeholders in envelope mode deterministically', () => {
    const res = buildDeterministicSignIntakeCheck({
      mode: 'envelope',
      title: 'Hợp đồng đối tác A',
      language: 'en',
      submittedValues: [
        { key: 'tax_code', label: 'Tax code', value: '1234' },
        { key: 'cccd', label: 'CCCD', value: '079095001234' },
        { key: 'phone', label: 'Phone', value: '0901234567' },
        { key: 'company_name', label: 'Company', value: 'test' },
      ],
    });
    expect(res.proposedByAi).toBe(false);
    expect(res.findings.map((f) => f.code)).toEqual(['INVALID_TAX_CODE', 'PLACEHOLDER_VALUE']);
  });
});

describe('eSign Slice 16: VI/EN i18n parity & zero em/en dashes', () => {
  it('keeps Slice 16 i18n keys in parity without em or en dashes', () => {
    const ceremonyKeys = ['guidedStartSigning', 'guidedNextField', 'guidedReviewAndFinish', 'guidedAllDoneStatus'] as const;
    for (const k of ceremonyKeys) {
      expect(en.sign.ceremony[k]).toBeTruthy();
      expect(viCatalog.sign.ceremony[k]).toBeTruthy();
      expect(en.sign.ceremony[k]).not.toMatch(/[\u2013\u2014]/);
      expect(viCatalog.sign.ceremony[k]).not.toMatch(/[\u2013\u2014]/);
    }

    const directKeys = ['stepperAriaLabel', 'stepFillInfo', 'stepReviewAndSign', 'showPdfPreview', 'hidePdfPreview', 'pdfPagesBadge'] as const;
    for (const k of directKeys) {
      expect(en.sign.direct[k]).toBeTruthy();
      expect(viCatalog.sign.direct[k]).toBeTruthy();
      expect(en.sign.direct[k]).not.toMatch(/[\u2013\u2014]/);
      expect(viCatalog.sign.direct[k]).not.toMatch(/[\u2013\u2014]/);
    }
    expect(Object.keys(en.sign.direct.fieldHints).sort()).toEqual(Object.keys(viCatalog.sign.direct.fieldHints).sort());

    const tplKeys = [
      'intakeCheckTitle',
      'intakeCheckHint',
      'intakeCheckButton',
      'envelopeIntakeCheckTitle',
      'envelopeIntakeCheckHint',
      'envelopeIntakeCheckButton',
      'intakeCheckAiBadge',
      'intakeCheckDeterministicBadge',
      'intakeSeverityCritical',
      'intakeSeverityWarn',
      'intakeSeverityInfo',
    ] as const;
    for (const k of tplKeys) {
      expect(en.sign.templates[k]).toBeTruthy();
      expect(viCatalog.sign.templates[k]).toBeTruthy();
      expect(en.sign.templates[k]).not.toMatch(/[\u2013\u2014]/);
      expect(viCatalog.sign.templates[k]).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
