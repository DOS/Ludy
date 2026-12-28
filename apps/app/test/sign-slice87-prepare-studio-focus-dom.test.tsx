// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM focus management, keyboard Undo/Redo, live region, Snapping toggle, and coachmark tests
// for eSign Slice 87 (#8763): Full-screen 3-pane Prepare Studio.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignSignerRecord } from '../src/lib/sign-api.ts';
import { canEditDraftEnvelope } from '../src/lib/sign-prepare-studio.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const aiState = vi.hoisted(() => ({
  status: 'ready' as 'ready' | 'off' | 'budgetStop',
}));

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({
    status: aiState.status,
    resetAt: null,
    percent: null,
  }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiBase: () => 'http://localhost',
  apiUrl: (path: string) => path,
  rpcUrl: () => 'http://localhost/api/rpc',
  apiFetch: vi.fn(),
  apiErrorFromResponse: vi.fn(),
  retryWhileBusy: vi.fn(),
  getCurrentOrg: () => 'demo',
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'demo',
    orpc: {},
  };
});

vi.mock('../src/lib/sign-pdf.ts', () => ({
  loadPdfDocument: vi.fn(() => new Promise(() => {})),
  PDF_UNSUPPORTED_IMAGE_DECODER_ERROR: 'PDF_UNSUPPORTED_IMAGE_DECODER_ERROR',
}));

import { SignPrepareStudio } from '../src/components/sign/sign-prepare-studio.tsx';

function byTestId(container: FakeDomNode, testId: string): FakeDomNode | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

function activeEl(): unknown {
  return (globalThis.document as unknown as { activeElement: unknown }).activeElement;
}

async function clickNode(node: FakeDomNode | null): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    node?.focus();
    node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
  });
}

const SIGNERS: SignSignerRecord[] = [
  {
    id: 's1',
    name: 'Trần Minh',
    email: 'minh@example.com',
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
    createdAt: '2026-12-14T00:00:00Z',
    updatedAt: '2026-12-14T00:00:00Z',
  },
];

describe('SignPrepareStudio mounted DOM focus & keyboard accessibility (#8763)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    aiState.status = 'ready';
    vi.clearAllMocks();
    await domHarness.teardownScopedDom();
  });

  it('mounts polite live region empty, manages focus on open/close, announces Undo/Redo/Snapping, and ignores shortcuts inside inputs', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onUndo = vi.fn();
    const onRedo = vi.fn();
    const onAddField = vi.fn();
    const onOpenPreview = vi.fn();

    function Host() {
      const triggerRef = useRef<HTMLButtonElement | null>(null);
      const [open, setOpen] = useState(false);
      const [snapping, setSnapping] = useState(true);
      const [selectedFieldId, setSelectedFieldId] = useState<string | null>(null);

      return (
        <div>
          <button
            ref={triggerRef}
            type="button"
            data-testid="host-open-studio"
            onClick={() => setOpen(true)}
          >
            Mở Studio
          </button>
          <SignPrepareStudio
            open={open}
            onClose={() => setOpen(false)}
            triggerRef={triggerRef}
            orgKey="org-focus-test"
            envelopeTitle="Hợp đồng thuê văn phòng"
            pdfBytes={null}
            pageNumber={1}
            pageCount={2}
            scale={1}
            onPageChange={() => {}}
            onScaleChange={() => {}}
            documents={[]}
            activeDocKey="doc-1"
            onSelectDocument={() => {}}
            signers={SIGNERS}
            activeSignerId="s1"
            onSelectSigner={() => {}}
            fields={[]}
            fieldsOnDoc={[]}
            proposals={[]}
            selectedFieldId={selectedFieldId}
            onSelectField={setSelectedFieldId}
            onAddField={onAddField}
            onUpdateFieldBox={() => {}}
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
            canUndo
            canRedo
            onUndo={onUndo}
            onRedo={onRedo}
            snappingEnabled={snapping}
            onToggleSnapping={() => setSnapping((prev) => !prev)}
            onOpenPreview={onOpenPreview}
            canPreview
            fieldsDirty
            savingFields={false}
            onSaveDraft={() => {}}
            canSend
            onOpenSend={() => {}}
            inspectorContent={<div data-testid="mock-inspector">Inspector</div>}
          />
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
          listener(event as unknown as KeyboardEvent);
        }
      });
    };

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <Host />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const openBtn = byTestId(container, 'host-open-studio');
    await clickNode(openBtn);

    // 1. Focus moves cleanly to studio heading on open
    const heading = byTestId(container, 'studio-heading');
    expect(heading).not.toBeNull();
    expect(activeEl()).toBe(heading);

    // 2. Polite live region mounts empty initially
    const liveRegion = byTestId(container, 'studio-live-region');
    expect(liveRegion).not.toBeNull();
    expect(liveRegion?.textContent).toBe('');

    // 3. Snapping toggle updates aria-pressed and announces
    const snappingBtn = byTestId(container, 'studio-snapping-toggle');
    expect(snappingBtn?.getAttribute('aria-pressed')).toBe('true');
    await clickNode(snappingBtn);
    expect(snappingBtn?.getAttribute('aria-pressed')).toBe('false');
    expect(liveRegion?.textContent).toContain('tắt bắt dính');

    // 4. Keyboard Cmd+Z / Cmd+Shift+Z trigger Undo / Redo and announce
    await fireWindowKeyDown({
      type: 'keydown',
      key: 'z',
      metaKey: true,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      defaultPrevented: false,
      target: heading,
      preventDefault: vi.fn(),
    });
    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(liveRegion?.textContent).toContain('hoàn tác');

    await fireWindowKeyDown({
      type: 'keydown',
      key: 'z',
      metaKey: true,
      ctrlKey: false,
      shiftKey: true,
      altKey: false,
      defaultPrevented: false,
      target: heading,
      preventDefault: vi.fn(),
    });
    expect(onRedo).toHaveBeenCalledTimes(1);
    expect(liveRegion?.textContent).toContain('làm lại');

    // 5. Shortcuts are ignored when target is inside an <input>
    const searchInput = byTestId(container, 'studio-palette-search');
    expect(searchInput).not.toBeNull();
    await fireWindowKeyDown({
      type: 'keydown',
      key: 'z',
      metaKey: true,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      defaultPrevented: false,
      target: searchInput,
      preventDefault: vi.fn(),
    });
    expect(onUndo).toHaveBeenCalledTimes(1);

    // 6. Clicking a palette tile calls onAddField
    const sigBtn = byTestId(container, 'palette-add-signature');
    await clickNode(sigBtn);
    expect(onAddField).toHaveBeenCalledWith('signature', undefined, undefined);

    // 7. Stacked center banners/coachmark are removed; right rail collapses and expands cleanly (#13297)
    expect(byTestId(container, 'studio-coachmark')).toBeNull();
    expect(byTestId(container, 'studio-role-balance-bar')).toBeNull();
    expect(byTestId(container, 'studio-field-checklist')).toBeNull();
    expect(byTestId(container, 'pdf-floating-toolbar')).not.toBeNull();

    const collapseBtn = byTestId(container, 'studio-right-rail-toggle');
    await clickNode(collapseBtn);
    const expandBtn = byTestId(container, 'studio-right-rail-expand');
    expect(expandBtn).not.toBeNull();
    expect(activeEl()).toBe(expandBtn);
    await clickNode(expandBtn);
    expect(byTestId(container, 'studio-right-rail-expand')).toBeNull();
    expect(activeEl()).toBe(byTestId(container, 'studio-right-rail-toggle'));

    // 8. Preview button calls onOpenPreview
    const previewBtn = byTestId(container, 'studio-preview-btn');
    await clickNode(previewBtn);
    expect(onOpenPreview).toHaveBeenCalledTimes(1);

    // 9. Closing Studio restores focus to triggerRef (never document.body)
    const closeBtn = byTestId(container, 'studio-close-btn');
    await clickNode(closeBtn);
    expect(byTestId(container, 'sign-prepare-studio')).toBeNull();
    expect(activeEl()).toBe(openBtn);
  });

  it('renders zero Prepare Studio or draft write controls for viewer role even with studio=1 intent', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const canEdit = canEditDraftEnvelope({
      isDraft: true,
      canChangeDraft: true,
      isApprovalLocked: false,
      role: 'viewer',
    });
    expect(canEdit).toBe(false);

    function ViewerHost() {
      return (
        <div>
          {canEdit ? (
            <>
              <button type="button" data-testid="sign-open-studio-btn">
                Mở Studio đặt ô ký
              </button>
              <SignPrepareStudio
                open
                onClose={() => {}}
                orgKey="org-viewer-test"
                envelopeTitle="Hợp đồng chỉ xem"
                pdfBytes={null}
                pageNumber={1}
                pageCount={1}
                scale={1}
                onPageChange={() => {}}
                onScaleChange={() => {}}
                documents={[]}
                activeDocKey="doc-1"
                onSelectDocument={() => {}}
                signers={SIGNERS}
                activeSignerId="s1"
                onSelectSigner={() => {}}
                fields={[]}
                fieldsOnDoc={[]}
                proposals={[]}
                selectedFieldId={null}
                onSelectField={() => {}}
                onAddField={() => {}}
                onUpdateFieldBox={() => {}}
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
                canSend={false}
                onOpenSend={() => {}}
                inspectorContent={null}
              />
            </>
          ) : null}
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
        <QueryClientProvider client={qc}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <ViewerHost />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    expect(byTestId(container, 'sign-open-studio-btn')).toBeNull();
    expect(byTestId(container, 'sign-prepare-studio')).toBeNull();
    expect(byTestId(container, 'sign-save-fields-btn')).toBeNull();
    expect(byTestId(container, 'sign-send-open-btn')).toBeNull();
    expect(byTestId(container, 'palette-add-signature')).toBeNull();
  });

  it('moves focus to the enabled primary action when the focused disabled-reason hint unmounts (#13437)', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    function HintFocusHost() {
      const [canSend, setCanSend] = useState(false);

      return (
        <div>
          <button
            type="button"
            data-testid="host-enable-send"
            onClick={() => setCanSend(true)}
          >
            Enable
          </button>
          <SignPrepareStudio
            open
            onClose={() => {}}
            orgKey="org-hint-focus-test"
            envelopeTitle="Hợp đồng focus"
            pdfBytes={null}
            pageNumber={1}
            pageCount={1}
            scale={1}
            onPageChange={() => {}}
            onScaleChange={() => {}}
            documents={[]}
            activeDocKey="doc-1"
            onSelectDocument={() => {}}
            signers={SIGNERS}
            activeSignerId="s1"
            onSelectSigner={() => {}}
            fields={[]}
            fieldsOnDoc={[]}
            proposals={[]}
            selectedFieldId={null}
            onSelectField={() => {}}
            onAddField={() => {}}
            onUpdateFieldBox={() => {}}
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
            initialCoverage={{ coveredPages: 0, targetPages: 0 }}
            docInitialsCount={0}
            onClearPlacedInitials={() => {}}
            canUndo
            canRedo={false}
            onUndo={() => setCanSend(true)}
            onRedo={() => {}}
            snappingEnabled
            onToggleSnapping={() => {}}
            fieldsDirty={false}
            savingFields={false}
            onSaveDraft={() => {}}
            canSend={canSend}
            sendDisabledReason={canSend ? null : 'Thiếu chữ ký'}
            onOpenSend={() => {}}
            inspectorContent={null}
          />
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
        <QueryClientProvider client={qc}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <HintFocusHost />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const hintBtn = byTestId(container, 'studio-send-disabled-hint-btn');
    expect(hintBtn).not.toBeNull();
    await act(async () => {
      hintBtn?.focus();
    });
    expect(activeEl()).toBe(hintBtn);

    const enableBtn = byTestId(container, 'host-enable-send');
    await act(async () => {
      enableBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(byTestId(container, 'studio-send-disabled-hint-btn')).toBeNull();
    expect(activeEl()).toBe(byTestId(container, 'sign-send-open-btn'));

    // Reset and verify focus is NOT stolen when another control owns focus during unmount.
    const container2 = new FakeDomNode(1, 'div');
    body.appendChild(container2);
    const root2 = createRoot(container2 as unknown as Element);
    try {
      await act(async () => {
        root2.render(
          <QueryClientProvider client={qc}>
            <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
              <HintFocusHost />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });

      const undoBtn2 = byTestId(container2, 'studio-undo-btn');
      expect(undoBtn2).not.toBeNull();
      await clickNode(undoBtn2);
      expect(byTestId(container2, 'studio-send-disabled-hint-btn')).toBeNull();
      expect(activeEl()).toBe(undoBtn2);
    } finally {
      await act(async () => {
        root2.unmount();
      });
      if (container2.parentNode) container2.parentNode.removeChild(container2);
    }

    // Focus waits through primaryActionLoading and restores once loading ends (if still on body).
    function LoadingFocusHost() {
      const [loading, setLoading] = useState(false);
      const [canSend, setCanSend] = useState(false);
      return (
        <div>
          <button
            type="button"
            data-testid="host-start-loading"
            onClick={() => setLoading(true)}
          >
            Start loading
          </button>
          <button
            type="button"
            data-testid="host-finish-loading"
            onClick={() => {
              setLoading(false);
              setCanSend(true);
            }}
          >
            Finish loading
          </button>
          <SignPrepareStudio
            open
            onClose={() => {}}
            orgKey="org-hint-loading-test"
            envelopeTitle="Hợp đồng loading"
            pdfBytes={null}
            pageNumber={1}
            pageCount={1}
            scale={1}
            onPageChange={() => {}}
            onScaleChange={() => {}}
            documents={[]}
            activeDocKey="doc-1"
            onSelectDocument={() => {}}
            signers={SIGNERS}
            activeSignerId="s1"
            onSelectSigner={() => {}}
            fields={[]}
            fieldsOnDoc={[]}
            proposals={[]}
            selectedFieldId={null}
            onSelectField={() => {}}
            onAddField={() => {}}
            onUpdateFieldBox={() => {}}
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
            initialCoverage={{ coveredPages: 0, targetPages: 0 }}
            docInitialsCount={0}
            onClearPlacedInitials={() => {}}
            canUndo
            canRedo={false}
            onUndo={() => {}}
            onRedo={() => {}}
            snappingEnabled
            onToggleSnapping={() => {}}
            fieldsDirty={false}
            savingFields={false}
            onSaveDraft={() => {}}
            canSend={canSend}
            primaryActionLoading={loading}
            sendDisabledReason={canSend ? null : 'Thiếu chữ ký'}
            onOpenSend={() => {}}
            inspectorContent={null}
          />
        </div>
      );
    }

    const container3 = new FakeDomNode(1, 'div');
    body.appendChild(container3);
    const root3 = createRoot(container3 as unknown as Element);
    try {
      await act(async () => {
        root3.render(
          <QueryClientProvider client={qc}>
            <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
              <LoadingFocusHost />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });

      const hintBtn3 = byTestId(container3, 'studio-send-disabled-hint-btn');
      expect(hintBtn3).not.toBeNull();
      await act(async () => {
        hintBtn3?.focus();
      });
      await act(async () => {
        byTestId(container3, 'host-start-loading')?.dispatchEvent({
          type: 'click',
          button: 0,
          bubbles: true,
          cancelable: true,
        });
      });
      expect(byTestId(container3, 'studio-send-disabled-hint-btn')).toBeNull();

      await act(async () => {
        byTestId(container3, 'host-finish-loading')?.dispatchEvent({
          type: 'click',
          button: 0,
          bubbles: true,
          cancelable: true,
        });
      });
      expect(activeEl()).toBe(byTestId(container3, 'sign-send-open-btn'));
    } finally {
      await act(async () => {
        root3.unmount();
      });
      if (container3.parentNode) container3.parentNode.removeChild(container3);
    }
  });
});
