// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM keyboard focus, live-region, and in-memory interaction tests for eSign Slice 83 (#8587).
// Verifies:
// 1. Polite live region mounts empty initially (no static banner speech on open) and announces user transitions.
// 2. Role, viewport (Desktop / Phone 375 px), and language (VI / EN) toggle buttons retain keyboard focus and update aria-pressed.
// 3. Busy "Ask Vy to check signer flow" button uses aria-disabled (never native disabled), keeps focus, guards repeated clicks,
//    omits template titles on template checks, and strictly refuses AI calls on confidential sources (hr_contract, meeting_minutes).
// 4. Dynamic role/field removal never leaves focus on document.body (falls back to tabIndex={-1} role heading).
// 5. Closing SignSignerDryRunDialog restores focus cleanly to the invoking trigger button.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, useRef, useState, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import type { DryRunFieldInput, DryRunRoleInput } from '../src/lib/sign-signer-dry-run.ts';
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
  suggestTemplateFields: vi.fn(),
  suggestAiLogic: vi.fn(),
  checkIntake: vi.fn(),
}));

vi.mock('../src/lib/sign-api.ts', () => ({
  signApi: signApiMock,
}));

vi.mock('../src/lib/toast.ts', () => ({ toast: vi.fn() }));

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

const { SignSignerDryRunDialog } = await import(
  '../src/components/sign/sign-signer-dry-run-dialog.tsx'
);

function uid(n: number): string {
  return `01950000-0000-7000-8000-${String(n).padStart(12, '0')}`;
}

const SAMPLE_ROLES: readonly DryRunRoleInput[] = [
  {
    id: uid(1),
    roleKey: 'signer_b',
    signerRole: 'signer',
    roleLabel: 'Bên B',
    name: 'Nguyễn Văn Minh',
    routingOrder: 1,
    deliveryMode: 'email',
    requireEmailOtp: true,
    hasPasscode: true,
    passcodeHint: '4 số cuối',
  },
  {
    id: uid(2),
    roleKey: 'approver_a',
    signerRole: 'approver',
    roleLabel: 'Người duyệt',
    name: 'Lê Thu Trang',
    routingOrder: 2,
    deliveryMode: 'email',
    requireEmailOtp: false,
  },
  {
    id: uid(3),
    roleKey: 'cc_acc',
    signerRole: 'cc',
    roleLabel: 'Kế toán CC',
    name: 'Phạm Hải',
    routingOrder: 3,
    deliveryMode: 'email',
    requireEmailOtp: false,
  },
];

const SAMPLE_FIELDS: readonly DryRunFieldInput[] = [
  {
    id: uid(51),
    signerId: uid(1),
    fieldKey: 'so_luong',
    fieldType: 'number',
    pageNumber: 1,
    xNorm: 0.1,
    yNorm: 0.2,
    label: 'Số lượng',
    required: true,
    valueText: '3',
  },
  {
    id: uid(52),
    signerId: uid(1),
    fieldKey: 'thanh_tien',
    fieldType: 'formula',
    pageNumber: 1,
    xNorm: 0.1,
    yNorm: 0.3,
    label: 'Thành tiền',
    required: false,
    formula: {
      expression: 'so_luong * 500000',
      decimals: 0,
      currency: 'VND',
    },
  },
  {
    id: uid(53),
    signerId: uid(1),
    fieldKey: 'chu_ky',
    fieldType: 'signature',
    pageNumber: 1,
    xNorm: 0.5,
    yNorm: 0.75,
    label: null,
    required: true,
  },
];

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
  readonly mode?: 'envelope' | 'template';
  readonly sourceKind?: string;
  readonly roles?: readonly DryRunRoleInput[];
  readonly fields?: readonly DryRunFieldInput[];
}

function TriggerAndDialogHarness({
  initialOpen = false,
  mode = 'template',
  sourceKind = 'standalone',
  roles = SAMPLE_ROLES,
  fields = SAMPLE_FIELDS,
}: HarnessProps) {
  const [open, setOpen] = useState(initialOpen);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  return (
    <div>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen(true)}
        data-testid="dry-run-open-trigger"
      >
        Mở xem thử
      </button>
      <SignSignerDryRunDialog
        open={open}
        onOpenChange={setOpen}
        triggerRef={triggerRef}
        mode={mode}
        templateId={mode === 'template' ? uid(90) : null}
        envelopeId={mode === 'envelope' ? uid(91) : null}
        envelopeStatus="draft"
        title="Hợp đồng mẫu"
        routingMode="sequential"
        sourceKind={sourceKind}
        roles={roles}
        fields={fields}
        documents={[{ id: uid(80), docIndex: 1, title: 'Hợp đồng mẫu', pageCount: 1 }]}
        canWrite
      />
    </div>
  );
}

describe('SignSignerDryRunDialog mounted DOM focus & live-region behavior (#8587)', () => {
  const domHarness = createScopedDomHarness();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

  afterEach(async () => {
    aiState.status = 'ready';
    vi.clearAllMocks();
    await domHarness.teardownScopedDom();
  });

  async function mountHarness(initial: HarnessProps = {}) {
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
              <TriggerAndDialogHarness {...props} />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
    };
    await render(initial);
    return { container, render };
  }

  it('mounts polite live region empty, keeps focus across role/viewport/language toggles, and restores focus to trigger on close', async () => {
    const { container } = await mountHarness({ initialOpen: false });

    const openBtn = byTestId(container, 'dry-run-open-trigger');
    expect(openBtn).not.toBeNull();
    await act(async () => {
      openBtn?.focus();
      openBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    const liveRegion = byTestId(container, 'sign-dry-run-live');
    expect(liveRegion).not.toBeNull();
    expect(liveRegion?.textContent).toBe('');

    // Switch role from Signer -> Approver -> CC: focus stays on the pressed role button
    const approverBtn = byTestId(container, `sign-dry-run-role-${uid(2)}`);
    expect(approverBtn?.getAttribute('aria-pressed')).toBe('false');
    await act(async () => {
      approverBtn?.focus();
      approverBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(approverBtn?.getAttribute('aria-pressed')).toBe('true');
    expectFocused(approverBtn, 'approver role toggle button after switching role');
    expect(byTestId(container, 'sign-dry-run-approver-card')).not.toBeNull();
    expect(liveRegion?.textContent).toContain('Lê Thu Trang');

    const ccBtn = byTestId(container, `sign-dry-run-role-${uid(3)}`);
    await act(async () => {
      ccBtn?.focus();
      ccBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(ccBtn?.getAttribute('aria-pressed')).toBe('true');
    expectFocused(ccBtn, 'CC role toggle button after switching role');
    expect(byTestId(container, 'sign-dry-run-cc-card')).not.toBeNull();

    // Switch viewport to Phone 375 px: focus stays on phone viewport button
    const phoneBtn = byTestId(container, 'sign-dry-run-viewport-phone');
    await act(async () => {
      phoneBtn?.focus();
      phoneBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(phoneBtn?.getAttribute('aria-pressed')).toBe('true');
    expectFocused(phoneBtn, 'phone 375 px viewport toggle');
    expect(byTestId(container, 'sign-dry-run-stage')?.getAttribute('data-viewport')).toBe('phone');

    // Switch preview language to EN: focus stays on EN toggle button and stage switches lang="en"
    const enBtn = byTestId(container, 'sign-dry-run-lang-en');
    await act(async () => {
      enBtn?.focus();
      enBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(enBtn?.getAttribute('aria-pressed')).toBe('true');
    expectFocused(enBtn, 'EN language toggle');
    expect(byTestId(container, 'sign-dry-run-stage')?.getAttribute('lang')).toBe('en');

    // Close dialog: focus returns cleanly to the trigger button, never document.body
    const closeBtn = byTestId(container, 'sign-dry-run-close-btn');
    await act(async () => {
      closeBtn?.focus();
      closeBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(byTestId(container, 'sign-signer-dry-run-dialog')).toBeNull();
    expect(activeEl() === docBody()).toBe(false);
    expectFocused(openBtn, 'invoking trigger button after closing dialog');
  });

  it('keeps focus on busy Vy flow check button (aria-disabled, no native disabled), omits title on templates, and moves focus to heading if a focused role unmounts', async () => {
    const deferred: { resolve: ((val: unknown) => void) | null } = { resolve: null };
    signApiMock.suggestTemplateFields.mockImplementation(
      () =>
        new Promise((resolve) => {
          deferred.resolve = resolve;
        }),
    );

    const { container, render } = await mountHarness({ initialOpen: true, mode: 'template' });

    const vyBtn = byTestId(container, 'sign-dry-run-vy-btn');
    expect(vyBtn).not.toBeNull();
    await act(async () => {
      vyBtn?.focus();
      vyBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    // While pending: aria-disabled="true", no native disabled, focus stays on vyBtn
    expect(vyBtn?.getAttribute('aria-disabled')).toBe('true');
    expect(vyBtn?.hasAttribute('disabled')).toBe(false);
    expectFocused(vyBtn, 'Vy flow check button while busy');
    expect(signApiMock.suggestTemplateFields).toHaveBeenCalledTimes(1);
    expect(signApiMock.suggestTemplateFields).toHaveBeenCalledWith({
      templateId: uid(90),
      language: 'vi',
      omitTitle: true,
    });

    // Clicking again while busy is guarded
    await act(async () => {
      vyBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(signApiMock.suggestTemplateFields).toHaveBeenCalledTimes(1);

    await act(async () => {
      deferred.resolve?.({
        ai: 'used',
        source: 'ai',
        tainted: true,
        proposedByAi: true,
        language: 'vi',
        fields: [
          {
            fieldKey: 'ngay_ky',
            fieldType: 'date',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.7,
            wNorm: 0.2,
            hNorm: 0.05,
            label: 'Ngày ký',
            required: true,
            confidence: 0.9,
            proposedByAi: true,
          },
        ],
      });
    });

    expect(vyBtn?.getAttribute('aria-disabled')).toBeNull();
    expectFocused(vyBtn, 'Vy flow check button after completion');
    expect(byTestId(container, 'sign-dry-run-vy-advisory')?.textContent).toContain('Ngày ký');

    // Focus the CC role button, then drop CC from the roles prop -> focus lands on role heading, never document.body
    const ccBtn = byTestId(container, `sign-dry-run-role-${uid(3)}`);
    await act(async () => {
      ccBtn?.focus();
    });
    expectFocused(ccBtn, 'CC button before dynamic role removal');

    await render({
      initialOpen: true,
      mode: 'template',
      roles: SAMPLE_ROLES.slice(0, 2),
    });

    const heading = byTestId(container, 'sign-dry-run-role-heading');
    expect(activeEl() === docBody()).toBe(false);
    expectFocused(heading, 'role summary heading after focused role button unmounted');
  });

  it('moves focus to the role heading when a focused conditional field hides after an upstream input change', async () => {
    const condFields: readonly DryRunFieldInput[] = [
      {
        id: uid(71),
        signerId: uid(1),
        fieldKey: 'ngay_bat_dau',
        fieldType: 'date',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.2,
        label: 'Ngày bắt đầu',
        required: false,
        valueText: '',
      },
      {
        id: uid(72),
        signerId: uid(1),
        fieldKey: 'ly_do_chua_co_ngay',
        fieldType: 'text',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.35,
        label: 'Lý do chưa chốt ngày',
        required: false,
        condition: {
          mode: 'all',
          rules: [{ fieldKey: 'ngay_bat_dau', op: 'is_empty' }],
        },
      },
      {
        id: uid(73),
        signerId: uid(1),
        fieldKey: 'chu_ky',
        fieldType: 'signature',
        pageNumber: 1,
        xNorm: 0.5,
        yNorm: 0.75,
        label: null,
        required: true,
      },
    ];

    const { container } = await mountHarness({
      initialOpen: true,
      mode: 'template',
      roles: [SAMPLE_ROLES[0]!],
      fields: condFields,
    });

    const conditionalInput = byTestId(container, `sign-dry-run-input-${uid(72)}`);
    expect(conditionalInput).not.toBeNull();
    await act(async () => {
      conditionalInput?.focus();
    });
    expectFocused(conditionalInput, 'conditional input before upstream date fill');

    const fillTodayBtn = byTestId(container, `sign-dry-run-date-today-${uid(71)}`);
    expect(fillTodayBtn).not.toBeNull();
    await act(async () => {
      fillTodayBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(byTestId(container, `sign-dry-run-input-${uid(72)}`)).toBeNull();
    const heading = byTestId(container, 'sign-dry-run-role-heading');
    expect(activeEl() === docBody()).toBe(false);
    expectFocused(heading, 'role summary heading after conditional input hid');
  });

  it('never calls any signApi AI endpoint when sourceKind is hr_contract or meeting_minutes', async () => {
    for (const confidentialKind of ['hr_contract', 'meeting_minutes']) {
      const { container } = await mountHarness({
        initialOpen: true,
        mode: 'envelope',
        sourceKind: confidentialKind,
      });

      const vyBtn = byTestId(container, 'sign-dry-run-vy-btn');
      await act(async () => {
        vyBtn?.focus();
        vyBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });

      expect(signApiMock.suggestAiLogic).not.toHaveBeenCalled();
      expect(signApiMock.checkIntake).not.toHaveBeenCalled();
      expect(signApiMock.suggestTemplateFields).not.toHaveBeenCalled();
      expect(byTestId(container, 'sign-dry-run-vy-source')?.textContent).toContain('hồ sơ mật');
      await domHarness.teardownScopedDom();
    }
  });

  it('evaluates template Vy field suggestions against the external counterparty role rather than a fixed internal org signer', async () => {
    signApiMock.suggestTemplateFields.mockResolvedValue({
      ai: 'used',
      source: 'ai',
      tainted: true,
      proposedByAi: true,
      language: 'vi',
      fields: [
        {
          fieldKey: 'signature',
          fieldType: 'signature',
          pageNumber: 1,
          xNorm: 0.6,
          yNorm: 0.75,
          wNorm: 0.24,
          hNorm: 0.08,
          label: 'Chữ ký đối tác',
          required: true,
          confidence: 0.95,
          proposedByAi: true,
        },
      ],
    });

    const twoPartyRoles: readonly DryRunRoleInput[] = [
      {
        id: uid(10),
        roleKey: 'internal_a',
        signerRole: 'signer',
        roleLabel: 'Đại diện nội bộ',
        routingOrder: 1,
        deliveryMode: 'email',
        requireEmailOtp: false,
        fixedUserId: uid(77),
      },
      {
        id: uid(11),
        roleKey: 'external_b',
        signerRole: 'signer',
        roleLabel: 'Khách hàng',
        routingOrder: 2,
        deliveryMode: 'link',
        requireEmailOtp: false,
        fixedUserId: null,
      },
    ];

    // Internal Role 1 already has a signature field; External Role 2 does not.
    const onlyInternalFields: readonly DryRunFieldInput[] = [
      {
        id: uid(60),
        signerId: uid(10),
        fieldKey: 'sig_a',
        fieldType: 'signature',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.75,
        label: 'Chữ ký bên A',
        required: true,
      },
    ];

    const { container } = await mountHarness({
      initialOpen: true,
      mode: 'template',
      roles: twoPartyRoles,
      fields: onlyInternalFields,
    });

    const vyBtn = byTestId(container, 'sign-dry-run-vy-btn');
    await act(async () => {
      vyBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(byTestId(container, 'sign-dry-run-vy-advisory')?.textContent).toContain('Chữ ký đối tác');
  });
});
