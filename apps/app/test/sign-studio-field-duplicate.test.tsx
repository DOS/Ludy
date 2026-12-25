// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR (VI/EN), AI-off parity, and mounted DOM interaction tests for eSign Wave 50D
// (Slice 172, #12862): Prepare Studio Field Duplication & Copy-to-Next-Page Helper.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi as vitest } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignSignerRecord } from '../src/lib/sign-api.ts';
import type { DraftFieldPlacement } from '../src/lib/sign-fields.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const aiState = vitest.hoisted(() => ({
  status: 'off' as 'ready' | 'off' | 'budgetStop',
}));

vitest.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({
    status: aiState.status,
    resetAt: null,
    percent: null,
  }),
}));

vitest.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiBase: () => 'http://localhost',
  apiUrl: (path: string) => path,
  rpcUrl: () => 'http://localhost/api/rpc',
  apiFetch: vitest.fn(),
  apiErrorFromResponse: vitest.fn(),
  retryWhileBusy: vitest.fn(),
  getCurrentOrg: () => 'demo',
}));

vitest.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'demo',
    orpc: {},
  };
});

vitest.mock('../src/lib/sign-pdf.ts', () => ({
  loadPdfDocument: vitest.fn(() => new Promise(() => {})),
  PDF_UNSUPPORTED_IMAGE_DECODER_ERROR: 'PDF_UNSUPPORTED_IMAGE_DECODER_ERROR',
}));

import {
  STUDIO_FIELD_DUPLICATE_OFFSET_X,
  STUDIO_FIELD_DUPLICATE_OFFSET_Y,
  canCopyFieldToNextPage,
  copyStudioFieldToNextPage,
  duplicateStudioFieldOnSamePage,
  generateUniqueStudioFieldId,
} from '../src/features/sign/studio-field-duplicate.ts';
import { StudioAlignmentToolbar } from '../src/components/sign/studio-alignment-toolbar.tsx';
import { SignPrepareStudio } from '../src/components/sign/sign-prepare-studio.tsx';

function makeDraftField(
  overrides: Partial<DraftFieldPlacement> & Pick<DraftFieldPlacement, 'localId' | 'signerId' | 'fieldType'>,
): DraftFieldPlacement {
  return {
    documentId: 'doc-1',
    docIndex: 1,
    pageNumber: 1,
    xNorm: 0.2,
    yNorm: 0.3,
    wNorm: 0.24,
    hNorm: 0.08,
    label: 'Chữ ký đại diện',
    required: true,
    proposedByAi: false,
    fieldKey: null,
    fontSizePt: null,
    prefillValue: null,
    options: null,
    condition: null,
    formula: null,
    validation: null,
    ...overrides,
  };
}

function makeSigner(overrides: Partial<SignSignerRecord> & Pick<SignSignerRecord, 'id' | 'name'>): SignSignerRecord {
  return {
    email: `${overrides.id}@example.com`,
    phone: null,
    signerRole: 'signer',
    routingOrder: 1,
    status: 'pending',
    deliveryMode: 'link',
    requireEmailOtp: false,
    tokenLastRemindedAt: null,
    viewedAt: null,
    signedAt: null,
    declinedAt: null,
    declineReason: null,
    otpVerifiedAt: null,
    signatureKind: null,
    consentAcceptedAt: null,
    autoReminderCount: 0,
    lastAutoRemindedAt: null,
    userId: null,
    roleLabel: null,
    hasPasscode: false,
    passcodeHint: null,
    createdAt: '2026-12-25T00:00:00Z',
    updatedAt: '2026-12-25T00:00:00Z',
    ...overrides,
  };
}

function byTestId(container: FakeDomNode, testId: string): FakeDomNode | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

async function clickNode(node: FakeDomNode | null): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    node?.focus();
    node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
  });
}

function renderWithIntl(locale: 'en' | 'vi', node: ReactNode): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

describe('studio-field-duplicate pure geometry helpers (#12862)', () => {
  it('generates deterministic, collision-free unique local IDs', () => {
    const first = generateUniqueStudioFieldId(['sig-1'], 'sig-1');
    expect(first).toBe('dup-sig-1');
    const second = generateUniqueStudioFieldId(['sig-1', first], 'sig-1');
    expect(second).toBe('dup-sig-2');
    expect(second).not.toBe(first);
    const fallback = generateUniqueStudioFieldId(['dup-1']);
    expect(fallback).toBe('dup-2');
  });

  it('duplicates a field on the same page with smart offset clamped inside [0..1] and preserves metadata', () => {
    const source = makeDraftField({
      localId: 'f-1',
      signerId: 'signer-a',
      fieldType: 'dropdown',
      pageNumber: 2,
      xNorm: 0.25,
      yNorm: 0.4,
      wNorm: 0.22,
      hNorm: 0.06,
      label: 'Chi nhánh',
      required: false,
      proposedByAi: true,
      fieldKey: 'chi_nhanh',
      options: ['Hà Nội', 'TP.HCM'],
    });

    const dup = duplicateStudioFieldOnSamePage(source, [source.localId], {
      existingFieldKeys: ['chi_nhanh'],
    });

    expect(dup.localId).not.toBe(source.localId);
    expect(dup.pageNumber).toBe(2);
    expect(dup.xNorm).toBeCloseTo(0.25 + STUDIO_FIELD_DUPLICATE_OFFSET_X, 6);
    expect(dup.yNorm).toBeCloseTo(0.4 + STUDIO_FIELD_DUPLICATE_OFFSET_Y, 6);
    expect(dup.wNorm).toBeCloseTo(0.22, 6);
    expect(dup.hNorm).toBeCloseTo(0.06, 6);
    expect(dup.signerId).toBe('signer-a');
    expect(dup.fieldType).toBe('dropdown');
    expect(dup.label).toBe('Chi nhánh');
    expect(dup.required).toBe(false);
    expect(dup.proposedByAi).toBe(false);
    expect(dup.fieldKey).toBe('chi_nhanh_2');
    // Options array is cloned, never aliased
    expect(dup.options).toEqual(['Hà Nội', 'TP.HCM']);
    expect(dup.options).not.toBe(source.options);
  });

  it('flips duplicate offset inward when source field sits at bottom-right page edge', () => {
    const corner = makeDraftField({
      localId: 'corner-1',
      signerId: 'signer-a',
      fieldType: 'signature',
      xNorm: 0.76,
      yNorm: 0.92,
      wNorm: 0.24,
      hNorm: 0.08,
    });

    const dup = duplicateStudioFieldOnSamePage(corner, ['corner-1']);
    expect(dup.xNorm).toBeGreaterThanOrEqual(0);
    expect(dup.yNorm).toBeGreaterThanOrEqual(0);
    expect(dup.xNorm + dup.wNorm).toBeLessThanOrEqual(1);
    expect(dup.yNorm + dup.hNorm).toBeLessThanOrEqual(1);
    expect(dup.xNorm).toBeCloseTo(0.76 - STUDIO_FIELD_DUPLICATE_OFFSET_X, 6);
    expect(dup.yNorm).toBeCloseTo(0.92 - STUDIO_FIELD_DUPLICATE_OFFSET_Y, 6);
  });

  it('evaluates canCopyFieldToNextPage strictly against totalPages', () => {
    expect(canCopyFieldToNextPage({ pageNumber: 1 }, 3)).toBe(true);
    expect(canCopyFieldToNextPage({ pageNumber: 2 }, 3)).toBe(true);
    expect(canCopyFieldToNextPage({ pageNumber: 3 }, 3)).toBe(false);
    expect(canCopyFieldToNextPage({ pageNumber: 1 }, 1)).toBe(false);
    expect(canCopyFieldToNextPage(null, 3)).toBe(false);
    expect(canCopyFieldToNextPage({ pageNumber: 0 }, 3)).toBe(false);
  });

  it('copies a field to pageNumber + 1 at identical coordinates and returns null on the last page', () => {
    const source = makeDraftField({
      localId: 'sig-p1',
      signerId: 'signer-b',
      fieldType: 'initials',
      pageNumber: 1,
      xNorm: 0.68,
      yNorm: 0.84,
      wNorm: 0.14,
      hNorm: 0.06,
      label: 'Ký nháy',
      required: true,
      proposedByAi: true,
      fieldKey: 'ky_nhay',
    });

    const copied = copyStudioFieldToNextPage(source, 3, ['sig-p1'], {
      existingFieldKeys: ['ky_nhay'],
    });
    expect(copied).not.toBeNull();
    expect(copied?.localId).not.toBe(source.localId);
    expect(copied?.pageNumber).toBe(2);
    expect(copied?.xNorm).toBeCloseTo(0.68, 6);
    expect(copied?.yNorm).toBeCloseTo(0.84, 6);
    expect(copied?.wNorm).toBeCloseTo(0.14, 6);
    expect(copied?.hNorm).toBeCloseTo(0.06, 6);
    expect(copied?.signerId).toBe('signer-b');
    expect(copied?.fieldType).toBe('initials');
    expect(copied?.label).toBe('Ký nháy');
    expect(copied?.required).toBe(true);
    expect(copied?.proposedByAi).toBe(false);
    expect(copied?.fieldKey).toBe('ky_nhay_2');

    // Last page returns null
    const onLastPage = makeDraftField({
      localId: 'sig-p3',
      signerId: 'signer-b',
      fieldType: 'initials',
      pageNumber: 3,
    });
    expect(copyStudioFieldToNextPage(onLastPage, 3, ['sig-p3'])).toBeNull();
  });
});

describe('StudioAlignmentToolbar duplication & copy-to-next-page SSR and i18n parity (#12862)', () => {
  it('enforces exact VI/EN key parity, <= 140 chars, and zero em/en dashes', () => {
    const enBar = en.sign.prepareStudio.selectionBar;
    const viBar = viCatalog.sign.prepareStudio.selectionBar;
    const enKeys = Object.keys(enBar).sort();
    const viKeys = Object.keys(viBar).sort();
    expect(viKeys).toEqual(enKeys);

    expect(viBar.duplicateButton).toBe('Nhân bản ô');
    expect(viBar.copyNextPageButton).toBe('Chép sang trang sau');

    for (const key of enKeys) {
      const enVal = enBar[key as keyof typeof enBar];
      const viVal = viBar[key as keyof typeof viBar];
      expect(enVal.length).toBeGreaterThan(0);
      expect(viVal.length).toBeGreaterThan(0);
      expect(enVal.length).toBeLessThanOrEqual(140);
      expect(viVal.length).toBeLessThanOrEqual(140);
      expect(enVal).not.toMatch(/[\u2013\u2014]/);
      expect(viVal).not.toMatch(/[\u2013\u2014]/);
    }
  });

  it('renders both min-h-11 responsive controls in VI and EN SSR and disables copy-next-page on last page', () => {
    const noop = () => {};
    const viHtml = renderWithIntl(
      'vi',
      <StudioAlignmentToolbar
        selectedCount={1}
        samePageCount={1}
        canAlign={false}
        canDuplicate
        canCopyToNextPage
        onSelectAllOnPage={noop}
        onAlignLeft={noop}
        onAlignTop={noop}
        onMatchWidth={noop}
        onDuplicate={noop}
        onCopyToNextPage={noop}
        onDelete={noop}
      />,
    );
    expect(viHtml).toContain('data-testid="studio-duplicate-field-btn"');
    expect(viHtml).toContain('data-testid="studio-copy-next-page-btn"');
    expect(viHtml).toContain('Nhân bản ô');
    expect(viHtml).toContain('Chép sang trang sau');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('[overflow-wrap:anywhere]');
    expect(viHtml).toContain('flex-wrap');

    const enLastPageHtml = renderWithIntl(
      'en',
      <StudioAlignmentToolbar
        selectedCount={1}
        samePageCount={1}
        canAlign={false}
        canDuplicate
        canCopyToNextPage={false}
        onSelectAllOnPage={noop}
        onAlignLeft={noop}
        onAlignTop={noop}
        onMatchWidth={noop}
        onDuplicate={noop}
        onCopyToNextPage={noop}
        onDelete={noop}
      />,
    );
    expect(enLastPageHtml).toContain('Duplicate field');
    expect(enLastPageHtml).toContain('Copy to next page');
    expect(enLastPageHtml).toContain('aria-disabled="true"');
  });
});

describe('SignPrepareStudio mounted DOM field duplication & copy-to-next-page (#12862)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    aiState.status = 'off';
  });

  it('duplicates a field on the same page and copies a field to the next page while disabling copy on the last page (AI-off)', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const signer = makeSigner({ id: 's1', name: 'Trần Minh' });

    function Harness() {
      const [pageNumber, setPageNumber] = useState(1);
      const [fields, setFields] = useState<DraftFieldPlacement[]>([
        makeDraftField({
          localId: 'f1',
          signerId: 's1',
          fieldType: 'signature',
          pageNumber: 1,
          xNorm: 0.3,
          yNorm: 0.4,
          wNorm: 0.25,
          hNorm: 0.08,
          label: 'Chữ ký bên A',
          required: true,
        }),
      ]);
      const [selectedFieldId, setSelectedFieldId] = useState<string | null>('f1');

      return (
        <div>
          <SignPrepareStudio
            open
            onClose={() => {}}
            orgKey="demo"
            envelopeTitle="Hợp đồng thuê văn phòng"
            pdfBytes={null}
            pageNumber={pageNumber}
            pageCount={2}
            scale={1}
            onPageChange={setPageNumber}
            onScaleChange={() => {}}
            documents={[]}
            activeDocKey="doc-1"
            onSelectDocument={() => {}}
            signers={[signer]}
            activeSignerId="s1"
            onSelectSigner={() => {}}
            fields={fields}
            fieldsOnDoc={fields}
            proposals={[]}
            selectedFieldId={selectedFieldId}
            onSelectField={setSelectedFieldId}
            onAddField={() => {}}
            onUpdateFieldBox={() => {}}
            onDuplicateField={(sourceId) => {
              const source = fields.find((item) => item.localId === sourceId);
              if (!source) return;
              const dup = duplicateStudioFieldOnSamePage(
                source,
                fields.map((item) => item.localId),
              );
              setFields((prev) => [...prev, dup]);
              setSelectedFieldId(dup.localId);
            }}
            onCopyFieldToNextPage={(sourceId) => {
              const source = fields.find((item) => item.localId === sourceId);
              if (!source) return;
              const copied = copyStudioFieldToNextPage(
                source,
                2,
                fields.map((item) => item.localId),
              );
              if (!copied) return;
              setFields((prev) => [...prev, copied]);
              setSelectedFieldId(copied.localId);
            }}
            onDeleteField={() => {}}
            onApplyProposal={() => {}}
            onDismissProposal={() => {}}
            onAddAttachmentPack={() => {}}
            initialAllPosition="bottom-right"
            onChangeInitialAllPosition={() => {}}
            initialAllScope="preceding"
            onChangeInitialAllScope={() => {}}
            onInitialAllPrecedingPages={() => {}}
            signingSignersCount={1}
            onInitialAllSigners={() => {}}
            initialCoverage={{ coveredPages: 0, targetPages: 1 }}
            docInitialsCount={0}
            onClearPlacedInitials={() => {}}
            canUndo={false}
            canRedo={false}
            onUndo={() => {}}
            onRedo={() => {}}
            snappingEnabled
            onToggleSnapping={() => {}}
            fieldsDirty={false}
            savingFields={false}
            onSaveDraft={() => {}}
            canSend
            onOpenSend={() => {}}
            inspectorContent={<div data-testid="test-inspector" />}
          />
          <div data-testid="debug-state">
            {`${pageNumber}|${fields.length}|${fields.map((f) => `${f.localId}:p${f.pageNumber}@${f.xNorm},${f.yNorm}`).join(';')}`}
          </div>
        </div>
      );
    }

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <Harness />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    // 1. Duplicate on page 1 -> smart offset (+0.02, +0.02)
    await clickNode(byTestId(container, 'studio-duplicate-field-btn'));
    expect(byTestId(container, 'debug-state')?.textContent).toBe(
      '1|2|f1:p1@0.3,0.4;dup-f1-1:p1@0.32,0.42',
    );
    expect(byTestId(container, 'studio-live-region')?.textContent).toBe('Đã nhân bản ô ký.');

    // 2. Copy newly selected duplicate to page 2 at exact coordinates (0.32, 0.42)
    const copyBtn = byTestId(container, 'studio-copy-next-page-btn');
    expect(copyBtn?.getAttribute('aria-disabled')).toBeNull();
    await clickNode(copyBtn);
    expect(byTestId(container, 'debug-state')?.textContent).toBe(
      '2|3|f1:p1@0.3,0.4;dup-f1-1:p1@0.32,0.42;dup-f1-2:p2@0.32,0.42',
    );
    expect(byTestId(container, 'studio-live-region')?.textContent).toBe(
      'Đã sao chép ô ký sang trang 2.',
    );

    // 3. On page 2 (last page), copy-next-page button is disabled and clicking is a no-op
    const copyBtnOnLastPage = byTestId(container, 'studio-copy-next-page-btn');
    expect(copyBtnOnLastPage?.getAttribute('aria-disabled')).toBe('true');
    await clickNode(copyBtnOnLastPage);
    expect(byTestId(container, 'debug-state')?.textContent).toBe(
      '2|3|f1:p1@0.3,0.4;dup-f1-1:p1@0.32,0.42;dup-f1-2:p2@0.32,0.42',
    );
  });
});
