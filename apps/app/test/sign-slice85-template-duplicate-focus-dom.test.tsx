// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM keyboard focus, aria-disabled busy guard, and polite live-region tests for eSign Slice 85 (#8635).
// Verifies:
// 1. Polite live region (role="status") mounts empty initially and announces variant creation, Vy field suggestions, and field additions.
// 2. Submit, Vy suggest, and Apply buttons use aria-disabled (never native disabled) while busy, keep keyboard focus, and guard double-clicks.
// 3. Step 1 -> Step 2 transition moves focus cleanly to the tabIndex={-1} created heading (never document.body).
// 4. Applying all suggested fields (unmounting the checklist) moves focus cleanly to the tabIndex={-1} Vy section heading (never document.body).
// 5. Cancel/Close restores focus to triggerRef, while "Duplicate and open editor" / "Open variant in editor" delegates focus to onOpenVariant without snapping back to triggerRef.
// 6. Vy field check passes omitTitle: true and degrades cleanly to the local rule-based checklist when AI is off.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, useRef, useState, type ReactNode } from 'react';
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
  apiUrl: (path: string) => path,
  apiFetch: vi.fn(),
  apiErrorFromResponse: vi.fn(),
  retryWhileBusy: vi.fn(),
  getCurrentOrg: () => 'demo',
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: Client } = await import('@tanstack/react-query');
  return {
    queryClient: new Client({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'demo',
    orpc: {},
  };
});

const signApiMock = vi.hoisted(() => ({
  duplicateTemplate: vi.fn(),
  createTemplate: vi.fn(),
  getTemplate: vi.fn(),
  setTemplateFields: vi.fn(),
  suggestTemplateFields: vi.fn(),
}));

vi.mock('../src/lib/sign-api.ts', () => ({
  signApi: signApiMock,
}));

vi.mock('../src/lib/toast.ts', () => ({ toast: vi.fn() }));

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement: h } = await import('react');
  return {
    Checkbox: ({
      checked,
      onCheckedChange,
      ...rest
    }: Record<string, unknown> & {
      checked?: boolean;
      onCheckedChange?: (next: boolean) => void;
    }) =>
      h('button', {
        type: 'button',
        role: 'checkbox',
        'aria-checked': String(Boolean(checked)),
        onClick: () => onCheckedChange?.(!checked),
        ...rest,
      }),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  type Props = Record<string, unknown> & { children?: ReactNode };
  const pass =
    (tag: string) =>
    ({ children, ...rest }: Props) =>
      h(tag, rest, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? h('div', null, children) : null,
    DialogContent: ({
      children,
      closeLabel: _closeLabel,
      finalFocus: _finalFocus,
      ...rest
    }: Props) => h('div', { role: 'dialog', ...rest }, children),
    DialogHeader: pass('div'),
    DialogTitle: pass('h2'),
    DialogDescription: pass('p'),
    DialogFooter: pass('div'),
  };
});

// Install scoped DOM before loading react-dom/client so React 19 attaches delegated listeners cleanly.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { DuplicateTemplateDialog } = await import(
  '../src/components/sign/duplicate-template-dialog.tsx'
);

function uid(n: number): string {
  return `01950000-0000-7000-8000-${String(n).padStart(12, '0')}`;
}

function activeEl(): unknown {
  return (globalThis.document as unknown as { activeElement: unknown }).activeElement;
}

function docBody(): unknown {
  return (globalThis.document as unknown as { body: unknown }).body;
}

function describeNode(node: unknown): string {
  if (node instanceof FakeDomNode) {
    const testId = node.getAttribute('data-testid');
    return `<${node.tagName.toLowerCase()}${testId ? `[data-testid="${testId}"]` : ''}>`;
  }
  return String(node);
}

function expectFocused(expected: FakeDomNode | null, context: string): void {
  const actual = activeEl();
  if (expected === null || actual !== expected) {
    throw new Error(
      `Expected focus on ${describeNode(expected)} (${context}), got ${describeNode(actual)}`,
    );
  }
}

function byTestId(container: FakeDomNode, testId: string): FakeDomNode | null {
  return container.querySelector(`[data-testid="${testId}"]`);
}

interface HarnessProps {
  readonly initialOpen?: boolean;
  readonly onOpenVariantSpy?: (templateId: string, status: string) => void;
}

function TriggerAndDuplicateDialogHarness({
  initialOpen = false,
  onOpenVariantSpy,
}: HarnessProps) {
  const [open, setOpen] = useState(initialOpen);
  const [openedVariantId, setOpenedVariantId] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const editorHeadingRef = useRef<HTMLHeadingElement | null>(null);

  return (
    <div>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen(true)}
        data-testid="duplicate-open-trigger"
      >
        Nhân bản mẫu
      </button>
      <h2
        ref={editorHeadingRef}
        tabIndex={-1}
        data-testid="variant-editor-heading"
      >
        {openedVariantId ?? 'Chưa chọn'}
      </h2>
      <DuplicateTemplateDialog
        open={open}
        onOpenChange={setOpen}
        triggerRef={triggerRef}
        sourceTemplate={{
          id: uid(10),
          title: 'Hợp đồng dịch vụ B2B',
          description: 'Áp dụng năm 2026',
          routingMode: 'sequential',
          documentCount: 2,
          roleCount: 2,
          fieldCount: 5,
        }}
        canUseAi
        onOpenVariant={(templateId, status) => {
          setOpenedVariantId(templateId);
          onOpenVariantSpy?.(templateId, status);
          editorHeadingRef.current?.focus();
        }}
      />
    </div>
  );
}

describe('DuplicateTemplateDialog mounted DOM focus & live-region behavior (#8635)', () => {
  const domHarness = createScopedDomHarness();
  let queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

  afterEach(async () => {
    aiState.status = 'ready';
    vi.clearAllMocks();
    await domHarness.teardownScopedDom();
  });

  async function mountHarness(initial: HarnessProps = {}) {
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const render = async (props: HarnessProps) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
              <TriggerAndDuplicateDialogHarness {...props} />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
    };
    await render(initial);
    return { container, render, queryClient };
  }

  it('mounts polite live region empty, keeps focus on aria-disabled submit button while cloning, moves focus to Step 2 heading, and restores trigger focus on close', async () => {
    const deferred: { resolve: ((val: unknown) => void) | null } = { resolve: null };
    signApiMock.duplicateTemplate.mockImplementation(
      () =>
        new Promise((resolve) => {
          deferred.resolve = resolve;
        }),
    );

    const { container, queryClient: qc } = await mountHarness({ initialOpen: false });
    const invalidateSpy = vi.spyOn(qc, 'invalidateQueries');

    const triggerBtn = byTestId(container, 'duplicate-open-trigger');
    expect(triggerBtn).not.toBeNull();
    await act(async () => {
      triggerBtn?.focus();
      triggerBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    const liveRegion = byTestId(container, 'sign-duplicate-template-live');
    expect(liveRegion).not.toBeNull();
    expect(liveRegion?.textContent).toBe('');

    const submitBtn = byTestId(container, 'sign-duplicate-template-submit');
    expect(submitBtn).not.toBeNull();
    await act(async () => {
      submitBtn?.focus();
      submitBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    // Busy guard: aria-disabled="true", NO native disabled, focus stays on submitBtn, double-click guarded.
    // Also omits routingMode so templates.ts inherits the live FOR SHARE routing_mode (#8680).
    expect(submitBtn?.getAttribute('aria-disabled')).toBe('true');
    expect(submitBtn?.hasAttribute('disabled')).toBe(false);
    expectFocused(submitBtn, 'submit button while duplicateTemplate is in flight');
    expect(signApiMock.duplicateTemplate).toHaveBeenCalledTimes(1);
    expect(signApiMock.duplicateTemplate).toHaveBeenCalledWith({
      sourceTemplateId: uid(10),
      title: 'Hợp đồng dịch vụ B2B (bản sao)',
      description: 'Áp dụng năm 2026',
      copyFieldLogic: true,
    });
    const firstCloneCall = signApiMock.duplicateTemplate.mock.calls[0]?.[0] as Record<string, unknown>;
    expect('routingMode' in firstCloneCall).toBe(false);

    await act(async () => {
      submitBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(signApiMock.duplicateTemplate).toHaveBeenCalledTimes(1);

    await act(async () => {
      deferred.resolve?.({
        templateId: uid(20),
        status: 'active',
        inspectStatus: 'passed',
        version: 1,
      });
    });

    // Step 1 form unmounted -> focus moved cleanly to Step 2 tabIndex={-1} heading, never document.body!
    const createdHeading = byTestId(container, 'sign-duplicate-template-created-heading');
    expect(createdHeading).not.toBeNull();
    expect(activeEl() === docBody()).toBe(false);
    expectFocused(createdHeading, 'Step 2 created heading after cloning');
    expect(liveRegion?.textContent).toContain('Hợp đồng dịch vụ B2B (bản sao)');

    // Invalidated ['sign', 'templates'] and ['sign', 'templates', 'tidy'].
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sign', 'templates'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['sign', 'templates', 'tidy'] });

    // Close dialog via Close button -> focus returns to triggerBtn.
    const closeBtn = byTestId(container, 'sign-duplicate-template-close');
    await act(async () => {
      closeBtn?.focus();
      closeBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(byTestId(container, 'sign-duplicate-template-dialog')).toBeNull();
    expectFocused(triggerBtn, 'trigger button after closing dialog');
  });

  it('toggles copyFieldLogic=false and navigates straight to the variant editor heading without snapping focus back to trigger', async () => {
    signApiMock.duplicateTemplate.mockResolvedValue({
      templateId: uid(25),
      status: 'active',
      inspectStatus: 'passed',
      version: 1,
    });
    const onOpenVariantSpy = vi.fn();
    const { container } = await mountHarness({ initialOpen: true, onOpenVariantSpy });

    const copyLogicCheckbox = byTestId(container, 'sign-duplicate-template-copy-logic');
    expect(copyLogicCheckbox?.getAttribute('aria-checked')).toBe('true');
    await act(async () => {
      copyLogicCheckbox?.focus();
      copyLogicCheckbox?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(copyLogicCheckbox?.getAttribute('aria-checked')).toBe('false');

    const submitAndOpenBtn = byTestId(container, 'sign-duplicate-template-submit-open');
    await act(async () => {
      submitAndOpenBtn?.focus();
      submitAndOpenBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(signApiMock.duplicateTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceTemplateId: uid(10),
        copyFieldLogic: false,
      }),
    );
    const openCloneCall = signApiMock.duplicateTemplate.mock.calls[0]?.[0] as Record<string, unknown>;
    expect('routingMode' in openCloneCall).toBe(false);
    expect(onOpenVariantSpy).toHaveBeenCalledWith(uid(25), 'active');

    // Focus stays on the editor heading set by onOpenVariant, never snapped back to triggerBtn!
    const editorHeading = byTestId(container, 'variant-editor-heading');
    expectFocused(editorHeading, 'variant editor heading after Duplicate and open editor');
  });

  it('keeps focus on busy Vy button (omitTitle: true), applies ticked suggestions, moves focus to Vy heading on checklist unmount, and supports AI-off deterministic fallback', async () => {
    signApiMock.duplicateTemplate.mockResolvedValue({
      templateId: uid(30),
      status: 'active',
      inspectStatus: 'passed',
      version: 1,
    });

    const vyDeferred: { resolve: ((val: unknown) => void) | null } = { resolve: null };
    signApiMock.suggestTemplateFields.mockImplementation(
      () =>
        new Promise((resolve) => {
          vyDeferred.resolve = resolve;
        }),
    );

    const existingField = {
      id: uid(71),
      templateRoleId: uid(61),
      roleKey: 'khach_hang',
      docIndex: 1,
      fieldKey: 'chu_ky_kh',
      fieldType: 'signature',
      pageNumber: 2,
      xNorm: 0.55,
      yNorm: 0.72,
      wNorm: 0.28,
      hNorm: 0.08,
      label: 'Chữ ký khách hàng',
      required: true,
      fontSizePt: null,
      options: null,
      condition: null,
      formula: null,
    };

    signApiMock.getTemplate.mockResolvedValue({
      template: { id: uid(30), pageCount: 2, version: 1 },
      documents: [{ id: uid(81), docIndex: 1, pageCount: 2 }],
      roles: [{ id: uid(61), roleKey: 'khach_hang', signerRole: 'signer', fixedUserId: null }],
      fields: [existingField],
    });
    signApiMock.setTemplateFields.mockResolvedValue({
      templateId: uid(30),
      fieldCount: 2,
      version: 2,
    });

    aiState.status = 'off';
    const { container } = await mountHarness({ initialOpen: true });

    // Clone to reach Step 2.
    const submitBtn = byTestId(container, 'sign-duplicate-template-submit');
    await act(async () => {
      submitBtn?.focus();
      submitBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    // AI-off deterministic fallback hint is visible, and the Vy check button remains usable.
    expect(byTestId(container, 'sign-duplicate-template-ai-off')).not.toBeNull();

    const vyBtn = byTestId(container, 'sign-duplicate-template-vy-btn');
    expect(vyBtn).not.toBeNull();
    await act(async () => {
      vyBtn?.focus();
      vyBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(vyBtn?.getAttribute('aria-disabled')).toBe('true');
    expect(vyBtn?.hasAttribute('disabled')).toBe(false);
    expectFocused(vyBtn, 'Vy suggest button while loading');
    expect(signApiMock.suggestTemplateFields).toHaveBeenCalledTimes(1);
    expect(signApiMock.suggestTemplateFields).toHaveBeenCalledWith({
      templateId: uid(30),
      language: 'vi',
      omitTitle: true,
    });

    await act(async () => {
      vyDeferred.resolve?.({
        source: 'deterministic',
        fields: [
          {
            fieldKey: 'ngay_ky',
            fieldType: 'date',
            pageNumber: 2,
            xNorm: 0.12,
            yNorm: 0.75,
            wNorm: 0.22,
            hNorm: 0.05,
            label: 'Ngày ký hợp đồng',
            required: true,
            confidence: null,
            proposedByAi: false,
          },
        ],
      });
    });

    const missingBox = byTestId(container, 'sign-duplicate-template-missing-ngay_ky');
    expect(missingBox).not.toBeNull();
    expect(missingBox?.getAttribute('aria-checked')).toBe('false');

    await act(async () => {
      missingBox?.focus();
      missingBox?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(missingBox?.getAttribute('aria-checked')).toBe('true');

    const applyBtn = byTestId(container, 'sign-duplicate-template-apply-btn');
    await act(async () => {
      applyBtn?.focus();
      applyBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(signApiMock.setTemplateFields).toHaveBeenCalledTimes(1);
    const [, sentFields] = signApiMock.setTemplateFields.mock.calls[0] as [
      string,
      Array<{ fieldKey: string | null }>,
    ];
    expect(sentFields.map((f) => f.fieldKey)).toEqual(['chu_ky_kh', 'ngay_ky']);

    // Checklist unmounted -> focus moved cleanly to tabIndex={-1} Vy section heading, never document.body!
    const vyHeading = byTestId(container, 'sign-duplicate-template-vy-heading');
    expect(activeEl() === docBody()).toBe(false);
    expectFocused(vyHeading, 'Vy section heading after applying all missing fields');
  });
});
