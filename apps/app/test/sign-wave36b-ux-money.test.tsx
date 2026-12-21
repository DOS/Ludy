// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for eSign Wave 36B (#10562):
//   - seedInitialAddons preserving defaultQty/minQty add-ons before package selection
//   - FieldOverlayLayer Enter/Space selection, 44px coarse resize hit target, and local-state drag perf
//   - SignPrepareStudio focus trap, background inert handling (respecting nestedDialogOpen), and compact mobile toolbar
//   - SignApiKeysView double-submit guard while creating=true
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, useRef, useState } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SignPricingTableConfig } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignSignerRecord } from '../src/lib/sign-api.ts';
import type { DraftFieldPlacement } from '../src/lib/sign-fields.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({
    status: 'ready',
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
    isStepUpRequired: () => false,
    getCurrentOrg: () => 'demo',
    orpc: {},
  };
});

vi.mock('../src/lib/sign-pdf.ts', () => ({
  loadPdfDocument: vi.fn(() => new Promise(() => {})),
  PDF_UNSUPPORTED_IMAGE_DECODER_ERROR: 'PDF_UNSUPPORTED_IMAGE_DECODER_ERROR',
}));

// Install a scoped DOM with `oninput`/`onchange` before loading react-dom/client so React 19 tracks form events on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { seedInitialAddons } = await import('../src/components/sign/ceremony-pricing-table-field.tsx');
const { FieldOverlayLayer } = await import('../src/components/sign/field-placer.tsx');
const { SignPrepareStudio } = await import('../src/components/sign/sign-prepare-studio.tsx');
const { SignApiKeysView } = await import('../src/routes/sign-settings.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

async function typeInput(node: FakeDomNode | null, nextValue: string): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    if (!node) return;
    if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
    node.focus();
    valueSetter.call(node, nextValue);
    node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  });
}

function byTestId(container: FakeDomNode, testId: string): FakeDomNode | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

function activeEl(): unknown {
  return (globalThis.document as unknown as { activeElement: unknown }).activeElement;
}

const SIGNERS: SignSignerRecord[] = [
  {
    id: 's1',
    name: 'Tran Minh',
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
    createdAt: '2026-12-20T00:00:00Z',
    updatedAt: '2026-12-20T00:00:00Z',
  },
];

const SAMPLE_FIELD: DraftFieldPlacement = {
  localId: 'f-1',
  signerId: 's1',
  fieldType: 'signature',
  pageNumber: 1,
  xNorm: 0.1,
  yNorm: 0.2,
  wNorm: 0.2,
  hNorm: 0.08,
  label: 'Chu ky',
  required: true,
  proposedByAi: false,
};

describe('Wave 36B seedInitialAddons helper (#10562)', () => {
  const config: SignPricingTableConfig = {
    currency: 'VND',
    vatRate: '10',
    packages: [
      { id: 'starter', name: 'Starter', unitPrice: '5000000' },
      { id: 'pro', name: 'Pro', unitPrice: '10000000' },
    ],
    addons: [
      { id: 'training', name: 'Training', unitPrice: '1000000', allowQuantity: true, minQty: 0, maxQty: 5, defaultQty: 2 },
      { id: 'sla', name: 'SLA', unitPrice: '500000', allowQuantity: false, minQty: 1, maxQty: 1, defaultQty: 0 },
      { id: 'extra', name: 'Extra', unitPrice: '200000', allowQuantity: true, minQty: 0, maxQty: 3, defaultQty: 0 },
    ],
  };

  it('seeds defaultQty and minQty add-ons when selection is null so toggling one add-on does not drop others', () => {
    expect(seedInitialAddons(config, null)).toEqual({
      training: 2,
      sla: 1,
    });
  });

  it('preserves explicit user selection addons without re-seeding cleared defaults', () => {
    expect(seedInitialAddons(config, { packageId: 'starter', addons: { sla: 1, extra: 2 } })).toEqual({
      sla: 1,
      extra: 2,
    });
  });
});

describe('Wave 36B FieldOverlayLayer a11y, touch target, and local drag state (#10562)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    vi.clearAllMocks();
    await domHarness.teardownScopedDom();
  });

  it('selects focused field on Enter and Space, renders 44px coarse resize hit target, and defers onUpdateFieldBox to pointerup', async () => {
    const onSelectField = vi.fn();
    const onUpdateFieldBox = vi.fn();
    const onCommitFieldBox = vi.fn();

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <FieldOverlayLayer
            pageNumber={1}
            fields={[SAMPLE_FIELD]}
            proposals={[]}
            signers={SIGNERS}
            selectedFieldId={null}
            editable
            onSelectField={onSelectField}
            onUpdateFieldBox={onUpdateFieldBox}
            onCommitFieldBox={onCommitFieldBox}
            onDeleteField={vi.fn()}
            onApplyProposal={vi.fn()}
            onDismissProposal={vi.fn()}
          />
        </IntlProvider>,
      );
    });

    const layer = byTestId(container, 'field-overlay-layer');
    expect(layer).not.toBeNull();
    if (layer) {
      layer.getBoundingClientRect = () => ({
        x: 0,
        y: 0,
        left: 0,
        top: 0,
        right: 1000,
        bottom: 1000,
        width: 1000,
        height: 1000,
      });
    }

    const fieldEl = byTestId(container, 'placed-field-f-1');
    expect(fieldEl).not.toBeNull();

    // 1. Enter and Space select the focused field
    await act(async () => {
      fieldEl?.dispatchEvent({ type: 'keydown', key: 'Enter', bubbles: true, cancelable: true });
    });
    expect(onSelectField).toHaveBeenCalledWith('f-1');

    onSelectField.mockClear();
    await act(async () => {
      fieldEl?.dispatchEvent({ type: 'keydown', key: ' ', bubbles: true, cancelable: true });
    });
    expect(onSelectField).toHaveBeenCalledWith('f-1');

    // 2. Resize handle carries coarse-pointer 44x44px hit-area classes
    const resizeHandle = container.querySelector('[data-resize-handle="true"]');
    expect(resizeHandle).not.toBeNull();
    expect(resizeHandle?.className).toContain('after:-inset-3');
    expect(resizeHandle?.className).toContain('[@media(pointer:coarse)]:after:-inset-4');

    // 3. Dragging updates local state during pointermove without calling onUpdateFieldBox until pointerup
    await act(async () => {
      fieldEl?.dispatchEvent({
        type: 'pointerdown',
        pointerId: 1,
        clientX: 100,
        clientY: 200,
        bubbles: true,
        cancelable: true,
      });
    });
    await act(async () => {
      fieldEl?.dispatchEvent({
        type: 'pointermove',
        pointerId: 1,
        clientX: 250,
        clientY: 300,
        bubbles: true,
        cancelable: true,
      });
      fieldEl?.dispatchEvent({
        type: 'pointermove',
        pointerId: 1,
        clientX: 300,
        clientY: 350,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(onUpdateFieldBox).not.toHaveBeenCalled();

    await act(async () => {
      fieldEl?.dispatchEvent({
        type: 'pointerup',
        pointerId: 1,
        clientX: 300,
        clientY: 350,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(onUpdateFieldBox).toHaveBeenCalledTimes(1);
    expect(onCommitFieldBox).toHaveBeenCalledTimes(1);
  });
});

describe('Wave 36B SignPrepareStudio focus trap, background inert, and mobile toolbar (#10562)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    vi.clearAllMocks();
    await domHarness.teardownScopedDom();
  });

  it('traps Tab focus, marks background siblings inert while open, releases inert for nested dialogs, and uses non-wrapping mobile toolbar', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    function Host() {
      const triggerRef = useRef<HTMLButtonElement | null>(null);
      const [open, setOpen] = useState(true);
      const [nestedOpen, setNestedOpen] = useState(false);

      return (
        <div>
          <div data-testid="background-sibling">
            <button ref={triggerRef} type="button" onClick={() => setOpen(true)}>
              Background button
            </button>
          </div>
          <button type="button" data-testid="toggle-nested" onClick={() => setNestedOpen((v) => !v)}>
            Toggle nested
          </button>
          <SignPrepareStudio
            open={open}
            nestedDialogOpen={nestedOpen}
            onClose={() => setOpen(false)}
            triggerRef={triggerRef}
            orgKey="org-wave36b"
            envelopeTitle="Hop dong dich vu"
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
            initialCoverage={{ coveredPages: 0, targetPages: 1 }}
            docInitialsCount={0}
            onClearPlacedInitials={() => {}}
            canUndo
            canRedo
            onUndo={() => {}}
            onRedo={() => {}}
            snappingEnabled
            onToggleSnapping={() => {}}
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

    const bgSibling = byTestId(container, 'background-sibling');
    expect(bgSibling?.hasAttribute('inert')).toBe(true);

    const secondaryToolbar = byTestId(container, 'studio-secondary-toolbar');
    expect(secondaryToolbar).not.toBeNull();
    expect(secondaryToolbar?.className).toContain('flex-nowrap');
    expect(secondaryToolbar?.className).toContain('overflow-x-auto');

    // Shift+Tab from heading wraps focus to the last focusable inside studio
    const closeBtn = byTestId(container, 'studio-close-btn');
    await act(async () => {
      closeBtn?.focus();
    });
    expect(activeEl()).toBe(closeBtn);
    let prevented = false;
    await act(async () => {
      for (const listener of keydownListeners) {
        listener({
          key: 'Tab',
          shiftKey: true,
          defaultPrevented: false,
          preventDefault: () => {
            prevented = true;
          },
        } as unknown as KeyboardEvent);
      }
    });
    expect(prevented).toBe(true);
    expect(activeEl()).not.toBe(closeBtn);

    // Opening nested dialog releases inert on background siblings
    const toggleNested = byTestId(container, 'toggle-nested');
    await act(async () => {
      toggleNested?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(bgSibling?.hasAttribute('inert')).toBe(false);
  });
});

describe('Wave 36B SignApiKeysView double-submit guard (#10562)', () => {
  const domHarness = createScopedDomHarness();
  let hadLocation = false;
  let prevLocation: unknown;

  afterEach(async () => {
    vi.clearAllMocks();
    if (hadLocation) {
      (globalThis as unknown as Record<string, unknown>).location = prevLocation;
    } else {
      delete (globalThis as unknown as Record<string, unknown>).location;
    }
    await domHarness.teardownScopedDom();
  });

  it('ignores form submit while creating=true so rapid double-Enter cannot fire duplicate API key creation', async () => {
    const onCreate = vi.fn();
    const body = domHarness.installScopedDom();
    hadLocation = 'location' in globalThis;
    prevLocation = (globalThis as unknown as Record<string, unknown>).location;
    (globalThis as unknown as Record<string, unknown>).location = { origin: 'https://app.ludy.vn' };
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const renderView = async (creating: boolean) => {
      await act(async () => {
        root.render(
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <SignApiKeysView
              role="owner"
              orgSlug="demo"
              items={[]}
              createdSecret={null}
              creating={creating}
              onCreate={onCreate}
              onDismissSecret={() => {}}
              onRevoke={() => {}}
            />
          </IntlProvider>,
        );
      });
    };

    await renderView(true);
    const nameInput = byTestId(container, 'sign-api-key-name-input');
    await typeInput(nameInput, 'CRM key');

    const form = byTestId(container, 'sign-api-key-create-form');
    expect(form).not.toBeNull();
    await act(async () => {
      form?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      form?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    expect(onCreate).not.toHaveBeenCalled();

    await renderView(false);
    await act(async () => {
      form?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ name: 'CRM key', scopes: ['sign:read'] }));
  });
});
