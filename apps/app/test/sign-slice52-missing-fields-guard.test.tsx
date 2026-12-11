// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Slice 52 (#8054):
// - Pure deterministic validator: buildMissingFieldsSummary (reading order, multi-doc, hidden conditional fields excluded, all 9 reason codes)
// - pickNextMissingField reading-order cycling and wrap-around
// - CeremonyMissingFieldsGuard component (live status, per-page chips, 4-chip collapse + expand toggle, consent reminder, hidden when complete)
// - SignCeremonyReadyView integration (validationTriggered inline aria-invalid/aria-describedby highlights, desktop/mobile pills, approver suppression)
// - VI/EN i18n key parity and zero em/en dashes
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { EvaluateSignFieldLogicResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { PublicSignField } from '../src/lib/sign-api.ts';
import {
  buildMissingFieldsSummary,
  pickNextMissingField,
  type CeremonyFieldAnswer,
} from '../src/lib/sign-ceremony-validation.ts';
import { CeremonyMissingFieldsGuard } from '../src/components/sign/ceremony-missing-fields-guard.tsx';

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to, ...rest }: { children?: ReactNode; to: string } & Record<string, unknown>) =>
      createElement('a', { href: to, ...rest }, children),
    useParams: () => ({ slug: 'acme', id: '01900000-0000-7000-8000-000000008054' }),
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

function renderLocale(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

function makeField(overrides: Partial<PublicSignField> & { id: string; fieldType: PublicSignField['fieldType'] }): PublicSignField {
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

describe('eSign Slice 52: buildMissingFieldsSummary & pickNextMissingField (#8054)', () => {
  it('sorts missing fields in reading order across multi-doc packets and groups by page', () => {
    const documents = [
      { id: 'doc-a', docIndex: 1 },
      { id: 'doc-b', docIndex: 2 },
    ];
    const fields: PublicSignField[] = [
      makeField({ id: 'd2-p1-top', documentId: 'doc-b', fieldType: 'signature', pageNumber: 1, xNorm: 0.1, yNorm: 0.2, label: 'Chữ ký Phụ lục' }),
      makeField({ id: 'd1-p2-right', documentId: 'doc-a', fieldType: 'text', pageNumber: 2, xNorm: 0.6, yNorm: 0.4, label: 'Chức vụ' }),
      makeField({ id: 'd1-p2-left', documentId: 'doc-a', fieldType: 'text', pageNumber: 2, xNorm: 0.1, yNorm: 0.4, label: 'Họ tên' }),
      makeField({ id: 'd1-p1-bottom', documentId: null, fieldType: 'initials', pageNumber: 1, xNorm: 0.2, yNorm: 0.85, label: 'Ký nháy trang 1' }),
      makeField({ id: 'd1-p1-optional', documentId: 'doc-a', fieldType: 'text', pageNumber: 1, xNorm: 0.1, yNorm: 0.1, required: false, label: 'Ghi chú' }),
      makeField({ id: 'd1-p1-filled', documentId: 'doc-a', fieldType: 'text', pageNumber: 1, xNorm: 0.1, yNorm: 0.15, label: 'Đã điền' }),
    ];

    const summary = buildMissingFieldsSummary({
      visibleFields: fields,
      answers: { 'd1-p1-filled': { valueText: 'Công ty TNHH Sao Mai' } },
      documents,
      doc1Id: 'doc-a',
    });

    expect(summary.totalMissing).toBe(4);
    expect(summary.items.map((i) => i.fieldId)).toEqual([
      'd1-p1-bottom',
      'd1-p2-left',
      'd1-p2-right',
      'd2-p1-top',
    ]);
    expect(summary.byPage).toEqual([
      { docKey: 'doc-a', docIndex: 1, pageNumber: 1, count: 1, firstFieldId: 'd1-p1-bottom' },
      { docKey: 'doc-a', docIndex: 1, pageNumber: 2, count: 2, firstFieldId: 'd1-p2-left' },
      { docKey: 'doc-b', docIndex: 2, pageNumber: 1, count: 1, firstFieldId: 'd2-p1-top' },
    ]);
  });

  it('excludes hidden conditional fields so they never false-trigger', () => {
    const visibleField = makeField({ id: 'f-vis', fieldType: 'text', label: 'Họ tên' });
    const hiddenField = makeField({ id: 'f-hid', fieldType: 'signature', label: 'Chữ ký ẩn' });
    const logicEval: EvaluateSignFieldLogicResult = {
      visibleByFieldId: { 'f-vis': true, 'f-hid': false },
      hiddenFieldIds: ['f-hid'],
      computedFormulas: {},
      formulaErrors: {},
      computedPricingTables: {},
      pricingTableErrors: {},
    };

    const summary = buildMissingFieldsSummary({
      visibleFields: [visibleField, hiddenField],
      answers: {},
      logicEval,
    });

    expect(summary.totalMissing).toBe(1);
    expect(summary.items.map((i) => i.fieldId)).toEqual(['f-vis']);
  });

  it('produces all 9 deterministic reason codes for each field type', () => {
    const fields: PublicSignField[] = [
      makeField({ id: 'f-sig', fieldType: 'signature', yNorm: 0.1 }),
      makeField({ id: 'f-init', fieldType: 'initials', yNorm: 0.2 }),
      makeField({ id: 'f-stamp', fieldType: 'stamp', yNorm: 0.3 }),
      makeField({ id: 'f-text', fieldType: 'text', yNorm: 0.4 }),
      makeField({ id: 'f-num-bad', fieldType: 'number', yNorm: 0.5 }),
      makeField({ id: 'f-cb', fieldType: 'checkbox', yNorm: 0.6 }),
      makeField({ id: 'f-drop', fieldType: 'dropdown', options: ['A', 'B'], yNorm: 0.7 }),
      makeField({ id: 'f-att', fieldType: 'attachment', yNorm: 0.8 }),
      makeField({ id: 'f-price', fieldType: 'pricing_table', yNorm: 0.9 }),
    ];

    const answers: Record<string, CeremonyFieldAnswer> = {
      'f-num-bad': { valueText: 'not-a-number' },
    };

    const summary = buildMissingFieldsSummary({ visibleFields: fields, answers });
    expect(summary.items.map((i) => i.reasonCode)).toEqual([
      'missing_signature',
      'missing_initials',
      'missing_stamp',
      'missing_text',
      'invalid_number',
      'missing_checkbox',
      'missing_choice',
      'missing_attachment',
      'missing_pricing',
    ]);
  });

  it('cycles through missing fields in reading order and wraps around cleanly', () => {
    const summary = buildMissingFieldsSummary({
      visibleFields: [
        makeField({ id: 'f-1', fieldType: 'text', yNorm: 0.1 }),
        makeField({ id: 'f-2', fieldType: 'text', yNorm: 0.2 }),
        makeField({ id: 'f-3', fieldType: 'signature', yNorm: 0.3 }),
      ],
      answers: {},
    });

    expect(pickNextMissingField([], null)).toBeNull();
    expect(pickNextMissingField(summary.items, null)?.fieldId).toBe('f-1');
    expect(pickNextMissingField(summary.items, 'unknown')?.fieldId).toBe('f-1');
    expect(pickNextMissingField(summary.items, 'f-1')?.fieldId).toBe('f-2');
    expect(pickNextMissingField(summary.items, 'f-2')?.fieldId).toBe('f-3');
    expect(pickNextMissingField(summary.items, 'f-3')?.fieldId).toBe('f-1');
  });
});

describe('eSign Slice 52: CeremonyMissingFieldsGuard component (#8054)', () => {
  it('renders live status, per-page chips, first 4 field chips + expand toggle, and 1-tap CTA', () => {
    const fields: PublicSignField[] = [
      makeField({ id: 'f1', fieldType: 'text', pageNumber: 1, yNorm: 0.1, label: 'Họ tên' }),
      makeField({ id: 'f2', fieldType: 'text', pageNumber: 2, yNorm: 0.1, label: 'Mã số thuế' }),
      makeField({ id: 'f3', fieldType: 'checkbox', pageNumber: 2, yNorm: 0.2, label: 'Xác nhận điều khoản' }),
      makeField({ id: 'f4', fieldType: 'initials', pageNumber: 3, yNorm: 0.1, label: 'Ký nháy trang 3' }),
      makeField({ id: 'f5', fieldType: 'signature', pageNumber: 4, yNorm: 0.8, label: 'Chữ ký Bên B' }),
    ];
    const summary = buildMissingFieldsSummary({ visibleFields: fields, answers: {} });

    const htmlVi = renderLocale(
      <CeremonyMissingFieldsGuard
        summary={summary}
        consentChecked={false}
        validationTriggered={true}
        activeFieldId="f2"
        onJumpToField={() => {}}
        onJumpToNextMissing={() => {}}
        onJumpToConsent={() => {}}
      />,
      'vi',
    );

    expect(htmlVi).toContain('role="status"');
    expect(htmlVi).toContain('aria-live="polite"');
    expect(htmlVi).toContain('data-testid="ceremony-missing-fields-guard"');
    expect(htmlVi).toContain('border-destructive');
    expect(htmlVi).toContain('bg-destructive/10');
    expect(htmlVi).toContain('text-destructive');
    expect(htmlVi).toContain('min-h-11');
    expect(htmlVi).toContain('Còn 5 ô bắt buộc');
    expect(htmlVi).toContain('Trang 2 · 2 ô');
    expect(htmlVi).toContain('data-testid="ceremony-missing-jump-btn"');
    expect(htmlVi).toContain('Điền ô thiếu tiếp theo');
    expect(htmlVi).toContain('data-testid="ceremony-missing-field-chip-f1"');
    expect(htmlVi).toContain('data-testid="ceremony-missing-field-chip-f4"');
    expect(htmlVi).not.toContain('data-testid="ceremony-missing-field-chip-f5"');
    expect(htmlVi).toContain('data-testid="ceremony-missing-expand-btn"');
    expect(htmlVi).toContain('Xem thêm +1');
  });

  it('shows inline consent reminder when all fields are done but consent is unchecked and validation triggered, and hides otherwise', () => {
    const emptySummary = buildMissingFieldsSummary({ visibleFields: [], answers: {} });

    const hiddenNotTriggered = renderLocale(
      <CeremonyMissingFieldsGuard
        summary={emptySummary}
        consentChecked={false}
        validationTriggered={false}
        onJumpToField={() => {}}
        onJumpToNextMissing={() => {}}
        onJumpToConsent={() => {}}
      />,
      'vi',
    );
    expect(hiddenNotTriggered).toBe('');

    const hiddenConsentChecked = renderLocale(
      <CeremonyMissingFieldsGuard
        summary={emptySummary}
        consentChecked={true}
        validationTriggered={true}
        onJumpToField={() => {}}
        onJumpToNextMissing={() => {}}
        onJumpToConsent={() => {}}
      />,
      'vi',
    );
    expect(hiddenConsentChecked).toBe('');

    const consentReminder = renderLocale(
      <CeremonyMissingFieldsGuard
        summary={emptySummary}
        consentChecked={false}
        validationTriggered={true}
        onJumpToField={() => {}}
        onJumpToNextMissing={() => {}}
        onJumpToConsent={() => {}}
      />,
      'vi',
    );
    expect(consentReminder).toContain('data-testid="ceremony-missing-fields-guard"');
    expect(consentReminder).toContain('data-testid="ceremony-missing-consent-reminder"');
    expect(consentReminder).toContain('data-testid="ceremony-missing-consent-jump-btn"');
    expect(consentReminder).toContain('Đến ô đồng ý');
  });
});

describe('eSign Slice 52: SignCeremonyReadyView integration (#8054)', () => {
  const fields: PublicSignField[] = [
    makeField({ id: 'f-txt', fieldType: 'text', pageNumber: 1, yNorm: 0.3, label: 'Họ tên' }),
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
    answers: { 'f-txt': { valueText: 'Nguyễn Văn B' } },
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

  it('mounts guard above consent card, highlights missing fields when validationTriggered, and keeps submit disabled', () => {
    const html = renderLocale(<SignCeremonyReadyView {...baseProps} validationTriggered={true} />, 'vi');

    const guardIdx = html.indexOf('data-testid="ceremony-missing-fields-guard"');
    const consentIdx = html.indexOf('data-testid="ceremony-consent-card"');
    expect(guardIdx).toBeGreaterThan(-1);
    expect(consentIdx).toBeGreaterThan(guardIdx);

    expect(html).toContain('data-testid="ceremony-desktop-missing-pill"');
    expect(html).toContain('data-testid="ceremony-mobile-missing-pill"');
    expect(html).toContain('data-testid="ceremony-overlay-field-f-sig"');
    expect(html).toContain('data-missing-highlight="true"');
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('ring-2 ring-destructive/40');
    expect(html).toContain('id="ceremony-field-error-f-sig"');
    expect(html).toContain('aria-describedby="ceremony-field-error-f-sig"');
    expect(html).not.toContain('id="ceremony-field-error-f-txt"');
    expect(html).toMatch(/disabled=""[^>]*data-testid="ceremony-submit-btn"/);
  });

  it('strictly suppresses missing-fields guard and pills for approver ceremony', () => {
    const html = renderLocale(
      <SignCeremonyReadyView
        {...baseProps}
        validationTriggered={true}
        viewState={{
          ...baseProps.viewState,
          signerRole: 'approver',
          fields: [],
        }}
      />,
      'vi',
    );

    expect(html).not.toContain('data-testid="ceremony-missing-fields-guard"');
    expect(html).not.toContain('data-testid="ceremony-desktop-missing-pill"');
    expect(html).not.toContain('data-testid="ceremony-mobile-missing-pill"');
  });
});

describe('eSign Slice 52: VI/EN i18n parity & zero em/en dashes (#8054)', () => {
  it('maintains strict VI/EN key parity, <= 140 char copy, and zero em/en dashes', () => {
    const keys = [
      'missingGuardCount',
      'missingGuardPageChip',
      'missingGuardJumpNext',
      'missingGuardShowMore',
      'missingGuardShowLess',
      'missingGuardConsentReminder',
      'missingGuardConsentJump',
      'missingReasonSignature',
      'missingReasonInitials',
      'missingReasonStamp',
      'missingReasonText',
      'missingReasonNumber',
      'missingReasonCheckbox',
      'missingReasonChoice',
      'missingReasonAttachment',
      'missingReasonPricing',
    ] as const;

    for (const key of keys) {
      const viVal = viCatalog.sign.ceremony[key];
      const enVal = en.sign.ceremony[key];
      expect(typeof viVal).toBe('string');
      expect(typeof enVal).toBe('string');
      expect(viVal.length).toBeGreaterThan(0);
      expect(enVal.length).toBeGreaterThan(0);
      expect(viVal.length).toBeLessThanOrEqual(140);
      expect(enVal.length).toBeLessThanOrEqual(140);
      expect(viVal).not.toMatch(/[\u2013\u2014]/);
      expect(enVal).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
