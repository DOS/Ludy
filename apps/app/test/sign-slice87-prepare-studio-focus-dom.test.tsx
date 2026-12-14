// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM focus management, keyboard Undo/Redo, live region, Snapping toggle, and coachmark tests
// for eSign Slice 87 (#8763): Full-screen 3-pane Prepare Studio.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, useRef, useState } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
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

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  if (root.getAttribute('data-testid') === testId) return root;
  for (const child of root.childNodes) {
    const found = findByTestId(child, testId);
    if (found) return found;
  }
  return null;
}

describe('SignPrepareStudio mounted DOM focus & keyboard accessibility (#8763)', () => {
  let cleanup: (() => void) | null = null;

  afterEach(() => {
    cleanup?.();
    cleanup = null;
    vi.clearAllMocks();
  });

  it('mounts polite live region empty, manages focus on open/close, announces Undo/Redo/Snapping, and ignores shortcuts inside inputs', async () => {
    const harness = createScopedDomHarness();
    cleanup = harness.cleanup;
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
        <QueryClientProvider client={qc}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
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
                signers={[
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
                    viewedAt: null,
                    signedAt: null,
                    declinedAt: null,
                    declineReason: null,
                    autoReminderCount: 0,
                    lastRemindedAt: null,
                    userId: null,
                    roleKey: null,
                    roleLabel: null,
                    hasPasscode: false,
                    passcodeHint: null,
                  },
                ]}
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
          </IntlProvider>
        </QueryClientProvider>
      );
    }

    await harness.render(<Host />);

    const openBtn = findByTestId(harness.container, 'host-open-studio');
    expect(openBtn).not.toBeNull();
    await harness.click(openBtn!);

    // 1. Focus moves cleanly to studio heading on open
    const heading = findByTestId(harness.container, 'studio-heading');
    expect(heading).not.toBeNull();
    expect(harness.document.activeElement).toBe(heading);

    // 2. Polite live region mounts empty initially
    const liveRegion = findByTestId(harness.container, 'studio-live-region');
    expect(liveRegion).not.toBeNull();
    expect(liveRegion?.textContent).toBe('');

    // 3. Snapping toggle updates aria-pressed and announces
    const snappingBtn = findByTestId(harness.container, 'studio-snapping-toggle');
    expect(snappingBtn?.getAttribute('aria-pressed')).toBe('true');
    await harness.click(snappingBtn!);
    expect(snappingBtn?.getAttribute('aria-pressed')).toBe('false');
    expect(liveRegion?.textContent).toContain('tắt bắt dính');

    // 4. Keyboard Cmd+Z / Cmd+Shift+Z trigger Undo / Redo and announce
    await act(async () => {
      harness.window.dispatchEvent({
        type: 'keydown',
        key: 'z',
        metaKey: true,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        target: heading,
        preventDefault: vi.fn(),
      } as unknown as Event);
    });
    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(liveRegion?.textContent).toContain('hoàn tác');

    await act(async () => {
      harness.window.dispatchEvent({
        type: 'keydown',
        key: 'z',
        metaKey: true,
        ctrlKey: false,
        shiftKey: true,
        altKey: false,
        target: heading,
        preventDefault: vi.fn(),
      } as unknown as Event);
    });
    expect(onRedo).toHaveBeenCalledTimes(1);
    expect(liveRegion?.textContent).toContain('làm lại');

    // 5. Shortcuts are ignored when focus/target is inside an <input>
    const searchInput = findByTestId(harness.container, 'studio-palette-search');
    expect(searchInput).not.toBeNull();
    await act(async () => {
      harness.window.dispatchEvent({
        type: 'keydown',
        key: 'z',
        metaKey: true,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        target: searchInput,
        preventDefault: vi.fn(),
      } as unknown as Event);
    });
    expect(onUndo).toHaveBeenCalledTimes(1);

    // 6. Clicking a palette tile calls onAddField and announces
    const sigBtn = findByTestId(harness.container, 'palette-add-signature');
    expect(sigBtn).not.toBeNull();
    await harness.click(sigBtn!);
    expect(onAddField).toHaveBeenCalledWith('signature', undefined, undefined);

    // 7. Coachmark dismiss button hides coachmark cleanly
    const coachmarkDismiss = findByTestId(harness.container, 'studio-coachmark-dismiss-btn');
    expect(coachmarkDismiss).not.toBeNull();
    await harness.click(coachmarkDismiss!);
    expect(findByTestId(harness.container, 'studio-coachmark')).toBeNull();

    // 8. Preview button calls onOpenPreview
    const previewBtn = findByTestId(harness.container, 'studio-preview-btn');
    await harness.click(previewBtn!);
    expect(onOpenPreview).toHaveBeenCalledTimes(1);

    // 9. Closing Studio restores focus to triggerRef (never document.body)
    const closeBtn = findByTestId(harness.container, 'studio-close-btn');
    await harness.click(closeBtn!);
    expect(findByTestId(harness.container, 'sign-prepare-studio')).toBeNull();
    expect(harness.document.activeElement).toBe(openBtn);
  });
});
