// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR (VI/EN), AI-off parity, and mounted DOM interaction tests for eSign Wave 49D
// (Slice 167, #12813): Prepare Studio Field Alignment Toolbar & Keyboard Nudge Helper.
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
import type { DraftFieldPlacement, NormalizedBox } from '../src/lib/sign-fields.ts';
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
  STUDIO_ALIGNMENT_COARSE_PX,
  STUDIO_ALIGNMENT_FINE_PX,
  STUDIO_ALIGNMENT_SHORTCUT_HINTS,
  alignSamePageFieldsLeft,
  alignSamePageFieldsTop,
  applyStudioAlignmentAction,
  computeStudioFieldBoxUpdates,
  isTextInputEventTarget,
  matchSamePageFieldsWidth,
  matchStudioNudgeKeyEvent,
  nudgeFieldByPixels,
  nudgeFieldGroupByPixels,
  resolvePixelNudgeStep,
  type StudioAlignableField,
} from '../src/features/sign/studio-field-alignment.ts';
import { StudioAlignmentToolbar } from '../src/components/sign/studio-alignment-toolbar.tsx';
import { SignPrepareStudio } from '../src/components/sign/sign-prepare-studio.tsx';

function makeAlignableField(overrides: Partial<StudioAlignableField> = {}): StudioAlignableField {
  return {
    localId: 'f-1',
    documentId: 'doc-1',
    docIndex: 1,
    pageNumber: 1,
    xNorm: 0.2,
    yNorm: 0.3,
    wNorm: 0.2,
    hNorm: 0.08,
    ...overrides,
  };
}

function makeDraftField(
  overrides: Partial<DraftFieldPlacement> & Pick<DraftFieldPlacement, 'localId' | 'signerId' | 'fieldType'>,
): DraftFieldPlacement {
  return {
    documentId: 'doc-1',
    docIndex: 1,
    pageNumber: 1,
    xNorm: 0.2,
    yNorm: 0.3,
    wNorm: 0.2,
    hNorm: 0.08,
    label: 'Field',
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

describe('studio-field-alignment pure geometry helpers (#12813)', () => {
  it('aligns selected same-page fields to leftmost edge without touching other pages', () => {
    const fields = [
      makeAlignableField({ localId: 'f1', pageNumber: 1, xNorm: 0.42, yNorm: 0.2 }),
      makeAlignableField({ localId: 'f2', pageNumber: 1, xNorm: 0.15, yNorm: 0.5 }),
      makeAlignableField({ localId: 'f3', pageNumber: 2, xNorm: 0.05, yNorm: 0.1 }),
      makeAlignableField({ localId: 'f4', pageNumber: 1, xNorm: 0.7, yNorm: 0.6 }),
    ];

    const aligned = alignSamePageFieldsLeft(fields, ['f1', 'f2', 'f3'], 'f1');
    expect(aligned.find((f) => f.localId === 'f1')?.xNorm).toBeCloseTo(0.15, 6);
    expect(aligned.find((f) => f.localId === 'f2')?.xNorm).toBeCloseTo(0.15, 6);
    // Page 2 and unselected f4 remain untouched
    expect(aligned.find((f) => f.localId === 'f3')?.xNorm).toBeCloseTo(0.05, 6);
    expect(aligned.find((f) => f.localId === 'f4')?.xNorm).toBeCloseTo(0.7, 6);
  });

  it('aligns selected same-page fields to topmost edge deterministically', () => {
    const fields = [
      makeAlignableField({ localId: 'f1', pageNumber: 1, xNorm: 0.1, yNorm: 0.48 }),
      makeAlignableField({ localId: 'f2', pageNumber: 1, xNorm: 0.45, yNorm: 0.22 }),
    ];

    const aligned = alignSamePageFieldsTop(fields, ['f1', 'f2'], 'f1');
    expect(aligned[0]?.yNorm).toBeCloseTo(0.22, 6);
    expect(aligned[1]?.yNorm).toBeCloseTo(0.22, 6);
  });

  it('matches width to anchor field and clamps fields near right edge inside [0, 1]', () => {
    const fields = [
      makeAlignableField({ localId: 'anchor', pageNumber: 1, xNorm: 0.1, yNorm: 0.2, wNorm: 0.35 }),
      makeAlignableField({ localId: 'right-edge', pageNumber: 1, xNorm: 0.8, yNorm: 0.4, wNorm: 0.15 }),
    ];

    const matched = matchSamePageFieldsWidth(fields, ['anchor', 'right-edge'], 'anchor');
    const rightEdge = matched.find((f) => f.localId === 'right-edge')!;
    expect(rightEdge.wNorm).toBeCloseTo(0.35, 6);
    expect(rightEdge.xNorm + rightEdge.wNorm).toBeLessThanOrEqual(1);
    expect(rightEdge.xNorm).toBeCloseTo(0.65, 6);
  });

  it('dispatches applyStudioAlignmentAction and computes minimal changed updates', () => {
    const fields = [
      makeAlignableField({ localId: 'f1', xNorm: 0.2, yNorm: 0.3, wNorm: 0.25 }),
      makeAlignableField({ localId: 'f2', xNorm: 0.5, yNorm: 0.3, wNorm: 0.15 }),
    ];
    const leftResult = applyStudioAlignmentAction(fields, ['f1', 'f2'], 'align-left', 'f1');
    const leftUpdates = computeStudioFieldBoxUpdates(fields, leftResult, ['f1', 'f2']);
    expect(leftUpdates).toHaveLength(1);
    expect(leftUpdates[0]?.fieldId).toBe('f2');
    expect(leftUpdates[0]?.box.xNorm).toBeCloseTo(0.2, 6);

    // Already top-aligned => 0 updates
    const topResult = applyStudioAlignmentAction(fields, ['f1', 'f2'], 'align-top', 'f1');
    expect(computeStudioFieldBoxUpdates(fields, topResult, ['f1', 'f2'])).toHaveLength(0);
  });

  it('nudges single field and field groups by 1px and 10px strictly clamped to [0, 1]', () => {
    const canvasSize = { width: 500, height: 1000 };
    expect(resolvePixelNudgeStep(false, canvasSize)).toEqual({ stepX: 0.002, stepY: 0.001 });
    expect(resolvePixelNudgeStep(true, canvasSize)).toEqual({ stepX: 0.02, stepY: 0.01 });

    const box: NormalizedBox = { xNorm: 0.5, yNorm: 0.5, wNorm: 0.2, hNorm: 0.1 };
    const fineRight = nudgeFieldByPixels(box, 'right', { shiftKey: false, canvasSize });
    expect(fineRight.xNorm).toBeCloseTo(0.502, 6);
    expect(fineRight.wNorm).toBe(0.2);

    const coarseDown = nudgeFieldByPixels(box, 'down', { shiftKey: true, canvasSize });
    expect(coarseDown.yNorm).toBeCloseTo(0.51, 6);
    expect(coarseDown.hNorm).toBe(0.1);

    // Clamping at boundaries
    const corner: NormalizedBox = { xNorm: 0.001, yNorm: 0.895, wNorm: 0.2, hNorm: 0.1 };
    expect(nudgeFieldByPixels(corner, 'left', { shiftKey: true, canvasSize }).xNorm).toBe(0);
    const clampedDown = nudgeFieldByPixels(corner, 'down', { shiftKey: true, canvasSize });
    expect(clampedDown.yNorm + clampedDown.hNorm).toBeLessThanOrEqual(1);

    // Group nudge preserves spacing when one member hits edge
    const group = [
      makeAlignableField({ localId: 'g1', xNorm: 0.004, wNorm: 0.2 }),
      makeAlignableField({ localId: 'g2', xNorm: 0.304, wNorm: 0.2 }),
    ];
    const nudgedGroup = nudgeFieldGroupByPixels(group, 'left', { shiftKey: true, canvasSize });
    expect(nudgedGroup[0]?.xNorm).toBeCloseTo(0, 6);
    expect(nudgedGroup[1]?.xNorm).toBeCloseTo(0.3, 6);
  });

  it('never hijacks arrow keys inside input, textarea, select, or contenteditable targets', () => {
    const editableTargets = [
      { tagName: 'INPUT' },
      { tagName: 'TEXTAREA' },
      { tagName: 'SELECT' },
      { tagName: 'DIV', isContentEditable: true },
      { tagName: 'DIV', getAttribute: (name: string) => (name === 'contenteditable' ? 'true' : null) },
      { tagName: 'SPAN', closest: () => ({ tagName: 'INPUT' }) },
    ];

    for (const target of editableTargets) {
      expect(isTextInputEventTarget(target)).toBe(true);
      expect(
        matchStudioNudgeKeyEvent({
          key: 'ArrowRight',
          shiftKey: false,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          target,
        }),
      ).toBeNull();
    }

    // Button / interactive roles are also ignored for arrows
    expect(
      matchStudioNudgeKeyEvent({
        key: 'ArrowLeft',
        shiftKey: false,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        target: { tagName: 'BUTTON' },
      }),
    ).toBeNull();

    // Non-editable canvas target matches 1px and 10px
    expect(
      matchStudioNudgeKeyEvent({
        key: 'ArrowUp',
        shiftKey: false,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        target: { tagName: 'DIV' },
      }),
    ).toEqual({ direction: 'up', shiftKey: false, px: STUDIO_ALIGNMENT_FINE_PX });

    expect(
      matchStudioNudgeKeyEvent({
        key: 'ArrowDown',
        shiftKey: true,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        target: { tagName: 'DIV' },
      }),
    ).toEqual({ direction: 'down', shiftKey: true, px: STUDIO_ALIGNMENT_COARSE_PX });
  });
});

describe('StudioAlignmentToolbar SSR, i18n parity, and responsive classes (#12813)', () => {
  it('enforces 100% VI/EN key parity, <= 140 chars, and zero em/en dashes', () => {
    const enBar = en.sign.prepareStudio.selectionBar;
    const viBar = viCatalog.sign.prepareStudio.selectionBar;
    const enKeys = Object.keys(enBar).sort();
    const viKeys = Object.keys(viBar).sort();
    expect(viKeys).toEqual(enKeys);

    for (const key of enKeys) {
      const enVal = enBar[key as keyof typeof enBar];
      const viVal = viBar[key as keyof typeof viBar];
      expect(typeof enVal).toBe('string');
      expect(typeof viVal).toBe('string');
      expect(enVal.length).toBeGreaterThan(0);
      expect(viVal.length).toBeGreaterThan(0);
      expect(enVal.length).toBeLessThanOrEqual(140);
      expect(viVal.length).toBeLessThanOrEqual(140);
      expect(enVal).not.toMatch(/[\u2013\u2014]/);
      expect(viVal).not.toMatch(/[\u2013\u2014]/);
    }
  });

  it('renders cleanly in VI and EN SSR with min-h-11 targets, overflow-wrap, and shortcuts trigger', () => {
    const noop = () => {};
    for (const locale of ['vi', 'en'] as const) {
      const html = renderWithIntl(
        locale,
        <StudioAlignmentToolbar
          selectedCount={2}
          samePageCount={3}
          canAlign
          canDuplicate={false}
          onSelectAllOnPage={noop}
          onAlignLeft={noop}
          onAlignTop={noop}
          onMatchWidth={noop}
          onDuplicate={noop}
          onDelete={noop}
          shortcutsOpen
        />,
      );
      expect(html).toContain('data-testid="studio-field-align-bar"');
      expect(html).toContain('data-testid="studio-align-left-btn"');
      expect(html).toContain('data-testid="studio-align-top-btn"');
      expect(html).toContain('data-testid="studio-match-width-btn"');
      expect(html).toContain('data-testid="studio-shortcuts-popover-trigger"');
      expect(html).toContain('data-testid="studio-shortcuts-popover"');
      expect(html).toContain('min-h-11');
      expect(html).toContain('[overflow-wrap:anywhere]');
      expect(html).toContain('flex-wrap');
      for (const hint of STUDIO_ALIGNMENT_SHORTCUT_HINTS) {
        expect(html).toContain(`data-testid="studio-shortcut-hint-${hint.id}"`);
      }
    }
  });
});

describe('StudioAlignmentToolbar & SignPrepareStudio mounted DOM interactions (#12813)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    aiState.status = 'off';
  });

  it('opens and closes the keyboard shortcuts popover, aligns same-page fields, and safely guards arrow keys in inputs', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onClose = vitest.fn();
    const signer = makeSigner({ id: 's1', name: 'Nguyễn An' });

    function Harness() {
      const [fields, setFields] = useState<DraftFieldPlacement[]>([
        makeDraftField({
          localId: 'f1',
          signerId: 's1',
          fieldType: 'signature',
          xNorm: 0.4,
          yNorm: 0.5,
          wNorm: 0.28,
          hNorm: 0.08,
          label: 'Chữ ký',
        }),
        makeDraftField({
          localId: 'f2',
          signerId: 's1',
          fieldType: 'text',
          xNorm: 0.12,
          yNorm: 0.2,
          wNorm: 0.18,
          hNorm: 0.08,
          label: 'Họ tên',
        }),
      ]);
      const [selectedFieldId, setSelectedFieldId] = useState<string | null>('f1');

      return (
        <div>
          <SignPrepareStudio
            open
            onClose={onClose}
            orgKey="demo"
            envelopeTitle="Hợp đồng dịch vụ"
            pdfBytes={null}
            pageNumber={1}
            pageCount={1}
            scale={1}
            onPageChange={() => {}}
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
            onUpdateFieldBox={(fieldId, box) => {
              setFields((prev) => prev.map((f) => (f.localId === fieldId ? { ...f, ...box } : f)));
            }}
            onBatchUpdateFieldBoxes={(updates) => {
              const map = new Map(updates.map((u) => [u.fieldId, u.box]));
              setFields((prev) =>
                prev.map((f) => {
                  const nextBox = map.get(f.localId);
                  return nextBox ? { ...f, ...nextBox } : f;
                }),
              );
            }}
            onDeleteField={(fieldId) => {
              setFields((prev) => prev.filter((f) => f.localId !== fieldId));
              setSelectedFieldId(null);
            }}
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
            initialCoverage={{ coveredPages: 0, targetPages: 0 }}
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
            inspectorContent={
              <div data-testid="test-inspector">
                <input data-testid="inspector-label-input" defaultValue="Chữ ký" />
              </div>
            }
          />
          <div data-testid="debug-f1-pos">
            {fields.find((f) => f.localId === 'f1')?.xNorm},
            {fields.find((f) => f.localId === 'f1')?.yNorm},
            {fields.find((f) => f.localId === 'f2')?.wNorm}
          </div>
        </div>
      );
    }

    const body = domHarness.installScopedDom();
    const keydownListeners = new Set<(event: KeyboardEvent) => void>();
    const origAdd = globalThis.window.addEventListener;
    const origRemove = globalThis.window.removeEventListener;
    globalThis.window.addEventListener = ((type: string, fn: unknown, opts?: unknown) => {
      if (type === 'keydown' && typeof fn === 'function') {
        keydownListeners.add(fn as (event: KeyboardEvent) => void);
      }
      origAdd.call(globalThis.window, type, fn as EventListenerOrEventListenerObject, opts as boolean);
    }) as typeof globalThis.window.addEventListener;
    globalThis.window.removeEventListener = ((type: string, fn: unknown, opts?: unknown) => {
      if (type === 'keydown' && typeof fn === 'function') {
        keydownListeners.delete(fn as (event: KeyboardEvent) => void);
      }
      origRemove.call(globalThis.window, type, fn as EventListenerOrEventListenerObject, opts as boolean);
    }) as typeof globalThis.window.removeEventListener;

    const fireWindowKeyDown = async (event: Record<string, unknown>) => {
      await act(async () => {
        for (const listener of keydownListeners) {
          listener({
            defaultPrevented: false,
            preventDefault: () => {},
            stopPropagation: () => {},
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            altKey: false,
            ...event,
          } as unknown as KeyboardEvent);
        }
      });
    };

    try {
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

      // 1. Shortcuts popover toggles open and Escape closes popover without closing Studio
      const trigger = byTestId(container, 'studio-shortcuts-popover-trigger');
      expect(trigger?.getAttribute('aria-expanded')).toBe('false');
      expect(byTestId(container, 'studio-shortcuts-popover')).toBeNull();

      await clickNode(trigger);
      expect(trigger?.getAttribute('aria-expanded')).toBe('true');
      expect(byTestId(container, 'studio-shortcuts-popover')).not.toBeNull();

      // Close button dismisses popover and returns focus to trigger
      await clickNode(byTestId(container, 'studio-shortcuts-popover-close'));
      expect(byTestId(container, 'studio-shortcuts-popover')).toBeNull();
      expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(trigger);

      // Reopen and verify Escape closes popover without closing Studio
      await clickNode(trigger);
      expect(byTestId(container, 'studio-shortcuts-popover')).not.toBeNull();

      await fireWindowKeyDown({ key: 'Escape' });
      expect(byTestId(container, 'studio-shortcuts-popover')).toBeNull();
      expect(onClose).not.toHaveBeenCalled();

      // 2. Select all on page -> Align Left -> Align Top -> Match Width
      await clickNode(byTestId(container, 'studio-select-page-fields-btn'));
      await clickNode(byTestId(container, 'studio-align-left-btn'));
      await clickNode(byTestId(container, 'studio-align-top-btn'));
      await clickNode(byTestId(container, 'studio-match-width-btn'));
      expect(byTestId(container, 'debug-f1-pos')?.textContent).toBe('0.12,0.2,0.28');

      // 3. ArrowRight inside <input> must NOT nudge f1
      const inputEl = byTestId(container, 'inspector-label-input');
      expect(inputEl).not.toBeNull();
      await fireWindowKeyDown({ key: 'ArrowRight', target: inputEl });
      expect(byTestId(container, 'debug-f1-pos')?.textContent).toBe('0.12,0.2,0.28');

      // 4. ArrowRight on canvas nudges f1 by 1px on the rendered pdf-page-surface (FakeDomNode rect is 100x100 => +0.01)
      await fireWindowKeyDown({ key: 'ArrowRight', target: container });
      expect(byTestId(container, 'debug-f1-pos')?.textContent).toBe('0.13,0.2,0.28');
    } finally {
      globalThis.window.addEventListener = origAdd;
      globalThis.window.removeEventListener = origRemove;
    }
  });
});
