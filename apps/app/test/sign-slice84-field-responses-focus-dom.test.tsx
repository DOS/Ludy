// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM keyboard focus, live-region, CSV export, and Vy confidentiality tests for eSign Slice 84 (#8634).
// Verifies:
// 1. Polite role="status" live region mounts empty initially (no static speech on open) and announces CSV export & Vy checks.
// 2. Busy "Ask Vy to review" button uses aria-disabled (never native disabled), keeps keyboard focus, and guards duplicate clicks.
// 3. Confidential result sets (hr_contract, meeting_minutes) disable Vy with aria-disabled + confidential note and never call signApi.checkIntake.
// 4. Clicking "Clear filters" moves focus to the tabIndex={-1} summary heading before unmounting so focus never drops to document.body.
// 5. Closing SignFieldResponsesDrawer restores focus cleanly to the invoking trigger button.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, useRef, useState, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SignEnvelopeFieldResponsesResult } from '@ludy/kernel-contract';
import { enterpriseCheckDigit } from '@ludy/l10n-vn';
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

const downloadCsvMock = vi.hoisted(() => vi.fn());
vi.mock('../src/lib/sign-analytics-csv.ts', () => ({
  downloadSignAnalyticsCsv: downloadCsvMock,
}));

const signApiMock = vi.hoisted(() => ({
  getFieldResponses: vi.fn(),
  listTemplates: vi.fn(),
  listFolders: vi.fn(),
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

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { SignFieldResponsesDrawer } = await import(
  '../src/components/sign/sign-field-responses-drawer.tsx'
);

function uid(n: number): string {
  return `01950000-0000-7000-8000-${String(n).padStart(12, '0')}`;
}

const MST_PREFIX = ['990', '000', '002'].join('');
const VALID_MST = `${MST_PREFIX}${String(enterpriseCheckDigit(MST_PREFIX)!)}`;

function buildSampleResponse(
  sourceKind: 'standalone' | 'hr_contract' | 'meeting_minutes' = 'standalone',
): SignEnvelopeFieldResponsesResult {
  const confidential = sourceKind === 'hr_contract' || sourceKind === 'meeting_minutes';
  return {
    columns: [
      {
        columnKey: 'key:ma_so_thue',
        fieldKey: 'ma_so_thue',
        label: 'Mã số thuế',
        fieldType: 'text',
        currency: null,
        decimals: null,
      },
      {
        columnKey: 'key:bang_gia',
        fieldKey: 'bang_gia',
        label: 'Bảng giá dịch vụ',
        fieldType: 'pricing_table',
        currency: 'VND',
        decimals: 0,
      },
    ],
    rows: [
      {
        envelopeId: uid(11),
        title: '08/2026/HĐDV-ABC - Hợp đồng Sao Mai',
        contractNumber: '08/2026/HĐDV-ABC',
        sourceKind,
        completedAt: '2026-12-10T04:00:00.000Z',
        certificateCode: 'CS-1111-2222-3333',
        templateId: uid(90),
        templateTitle: 'Mẫu dịch vụ chuẩn',
        folderId: uid(80),
        folderName: 'Khách hàng Q4',
        signerName: 'Phạm Thị Lan',
        signerEmail: 'lan@saomai.example',
        signerRole: 'Bên B',
        signers: [
          {
            signerId: uid(21),
            name: 'Phạm Thị Lan',
            email: 'lan@saomai.example',
            signerRole: 'signer',
            roleKey: 'ben_b',
            roleLabel: 'Bên B',
            signedAt: '2026-12-10T04:00:00.000Z',
          },
        ],
        totalDecimal: '16500000',
        totalCurrency: 'VND',
        cells: {
          'key:ma_so_thue': {
            fieldType: 'text',
            displayValue: VALID_MST,
            decimalValue: null,
            checkedValue: null,
            packageName: null,
            required: true,
            filled: true,
            conditionallyHidden: false,
          },
          'key:bang_gia': {
            fieldType: 'pricing_table',
            displayValue: '16500000',
            decimalValue: '16500000',
            checkedValue: null,
            packageName: 'Gói Chuẩn',
            required: true,
            filled: true,
            conditionallyHidden: false,
          },
        },
      },
    ],
    totalMatched: 1,
    truncated: false,
    envelopesTruncated: false,
    columnsTruncated: false,
    hasConfidentialRows: confidential,
  };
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
  readonly slug?: string | undefined;
  readonly controlledOpen?: boolean | undefined;
  readonly initialOpen?: boolean | undefined;
  readonly initialTemplateId?: string | null | undefined;
  readonly initialFolderId?: string | null | undefined;
}

function TriggerAndDrawerHarness({
  slug = 'demo',
  controlledOpen,
  initialOpen = false,
  initialTemplateId = null,
  initialFolderId = null,
}: HarnessProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(initialOpen);
  const open = controlledOpen ?? uncontrolledOpen;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  return (
    <div>
      <button type="button" data-testid="org-switcher-trigger">
        Chuyển tổ chức
      </button>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setUncontrolledOpen(true)}
        data-testid="field-responses-open-trigger"
      >
        Bảng dữ liệu người ký
      </button>
      <SignFieldResponsesDrawer
        open={open}
        onOpenChange={setUncontrolledOpen}
        slug={slug}
        triggerRef={triggerRef}
        initialTemplateId={initialTemplateId}
        initialTemplateTitle="Mẫu dịch vụ chuẩn"
        initialFolderId={initialFolderId}
        templates={[{ id: uid(90), title: 'Mẫu dịch vụ chuẩn' }]}
        folders={[{ id: uid(80), name: 'Khách hàng Q4' }]}
        canAskVy
      />
    </div>
  );
}

// TanStack Query notifyManager batches observer notifications via setTimeout(..., 0).
async function flushQueryEffects(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

describe('SignFieldResponsesDrawer mounted DOM focus & live-region behavior (#8634)', () => {
  const domHarness = createScopedDomHarness();
  let queryClient: QueryClient;

  afterEach(async () => {
    aiState.status = 'ready';
    vi.clearAllMocks();
    await domHarness.teardownScopedDom();
  });

  async function mountHarness(initial: HarnessProps = {}) {
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const render = async (nextProps: HarnessProps) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
              <TriggerAndDrawerHarness {...nextProps} />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      await flushQueryEffects();
    };
    await render(initial);
    return { container, render };
  }

  it('mounts polite live region empty, announces CSV export, moves focus to summary heading on filter reset, and restores trigger focus on close', async () => {
    signApiMock.getFieldResponses.mockResolvedValue(buildSampleResponse('standalone'));

    const { container } = await mountHarness({
      initialOpen: false,
      initialTemplateId: uid(90),
    });

    const openBtn = byTestId(container, 'field-responses-open-trigger');
    expect(openBtn).not.toBeNull();
    await act(async () => {
      openBtn?.focus();
      openBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    const liveRegion = byTestId(container, 'sign-field-responses-live');
    expect(liveRegion).not.toBeNull();
    expect(liveRegion?.textContent).toBe('');

    // Wait for query data to settle
    await flushQueryEffects();

    // Click Export CSV -> downloads BOM CSV, announces counts in live region, keeps focus on export button
    const exportBtn = byTestId(container, 'sign-field-responses-export-csv');
    expect(exportBtn).not.toBeNull();
    await act(async () => {
      exportBtn?.focus();
      exportBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(downloadCsvMock).toHaveBeenCalledTimes(1);
    const [, exportedCsv] = downloadCsvMock.mock.calls[0] as [string, string];
    expect(exportedCsv.startsWith('\uFEFF')).toBe(true);
    expect(exportedCsv).toContain('16500000');
    expect(liveRegion?.textContent).toContain('1 hợp đồng');
    expectFocused(exportBtn, 'CSV export button after download');

    // Focus and click Clear filters -> button unmounts, focus moves to summary heading, never document.body
    const resetBtn = byTestId(container, 'sign-field-responses-reset-filters');
    expect(resetBtn).not.toBeNull();
    await act(async () => {
      resetBtn?.focus();
      resetBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(byTestId(container, 'sign-field-responses-reset-filters')).toBeNull();
    const summaryHeading = byTestId(container, 'sign-field-responses-summary-heading');
    expect(activeEl() === docBody()).toBe(false);
    expectFocused(summaryHeading, 'summary heading after Clear filters button unmounts');

    // Close drawer -> focus returns cleanly to invoking trigger button, never document.body
    const closeBtn = byTestId(container, 'sign-field-responses-close-btn');
    await act(async () => {
      closeBtn?.focus();
      closeBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(byTestId(container, 'sign-field-responses-drawer')).toBeNull();
    expect(activeEl() === docBody()).toBe(false);
    expectFocused(openBtn, 'invoking trigger button after closing drawer');
  });

  it('keeps focus on busy Vy button with aria-disabled (never native disabled) and guards duplicate clicks', async () => {
    signApiMock.getFieldResponses.mockResolvedValue(buildSampleResponse('standalone'));
    const deferred: { resolve: ((val: unknown) => void) | null } = { resolve: null };
    signApiMock.checkIntake.mockImplementation(
      () =>
        new Promise((resolve) => {
          deferred.resolve = resolve;
        }),
    );

    const { container } = await mountHarness({ initialOpen: true });

    const vyBtn = byTestId(container, 'sign-field-responses-vy-btn');
    expect(vyBtn).not.toBeNull();
    await act(async () => {
      vyBtn?.focus();
      vyBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(vyBtn?.getAttribute('aria-disabled')).toBe('true');
    expect(vyBtn?.hasAttribute('disabled')).toBe(false);
    expectFocused(vyBtn, 'Vy review button while busy');
    expect(signApiMock.checkIntake).toHaveBeenCalledTimes(1);

    // Duplicate click while busy is guarded
    await act(async () => {
      vyBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(signApiMock.checkIntake).toHaveBeenCalledTimes(1);

    await act(async () => {
      deferred.resolve?.({
        ai: 'used',
        mode: 'envelope',
        tainted: true,
        proposedByAi: true,
        summary: 'Dữ liệu bảng giá và mã số thuế đồng nhất.',
        findings: [],
        language: 'vi',
      });
    });

    expect(vyBtn?.getAttribute('aria-disabled')).toBeNull();
    expectFocused(vyBtn, 'Vy review button after completion');
    expect(byTestId(container, 'sign-field-responses-vy-advisory')?.textContent).toContain(
      'Dữ liệu bảng giá và mã số thuế đồng nhất.',
    );
  });

  it('disables Vy with aria-disabled + confidential note and never calls signApi.checkIntake on hr_contract rows', async () => {
    signApiMock.getFieldResponses.mockResolvedValue(buildSampleResponse('hr_contract'));
    const { container } = await mountHarness({ initialOpen: true });

    const vyBtn = byTestId(container, 'sign-field-responses-vy-btn');
    expect(vyBtn).not.toBeNull();
    expect(vyBtn?.getAttribute('aria-disabled')).toBe('true');
    expect(vyBtn?.hasAttribute('disabled')).toBe(false);
    expect(byTestId(container, 'sign-field-responses-confidential-note')).not.toBeNull();

    await act(async () => {
      vyBtn?.focus();
      vyBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(signApiMock.checkIntake).not.toHaveBeenCalled();
  });

  it('disables Vy with aria-disabled + confidential note and never calls signApi.checkIntake on meeting_minutes rows', async () => {
    signApiMock.getFieldResponses.mockResolvedValue(buildSampleResponse('meeting_minutes'));
    const { container } = await mountHarness({ initialOpen: true });

    const vyBtn = byTestId(container, 'sign-field-responses-vy-btn');
    expect(vyBtn).not.toBeNull();
    expect(vyBtn?.getAttribute('aria-disabled')).toBe('true');
    expect(vyBtn?.hasAttribute('disabled')).toBe(false);
    expect(byTestId(container, 'sign-field-responses-confidential-note')).not.toBeNull();

    await act(async () => {
      vyBtn?.focus();
      vyBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(signApiMock.checkIntake).not.toHaveBeenCalled();
  });

  it('disables Vy with aria-disabled + AI-off note and suppresses onClick when AI is off', async () => {
    aiState.status = 'off';
    signApiMock.getFieldResponses.mockResolvedValue(buildSampleResponse('standalone'));
    const { container } = await mountHarness({ initialOpen: true });

    const vyBtn = byTestId(container, 'sign-field-responses-vy-btn');
    expect(vyBtn).not.toBeNull();
    expect(vyBtn?.getAttribute('aria-disabled')).toBe('true');
    expect(vyBtn?.hasAttribute('disabled')).toBe(false);
    expect(byTestId(container, 'sign-field-responses-ai-off-note')).not.toBeNull();

    await act(async () => {
      vyBtn?.focus();
      vyBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(signApiMock.checkIntake).not.toHaveBeenCalled();
  });

  it('clears Vy advisory, cancels in-flight Vy checks, resets filters, and avoids stealing focus on cross-org slug switch', async () => {
    signApiMock.getFieldResponses.mockResolvedValue(buildSampleResponse('standalone'));
    signApiMock.checkIntake.mockResolvedValueOnce({
      ai: 'used',
      mode: 'envelope',
      tainted: true,
      proposedByAi: true,
      summary: 'Tóm tắt riêng của Org A',
      findings: [],
      language: 'vi',
    });

    const { container, render } = await mountHarness({
      slug: 'org-a',
      controlledOpen: true,
      initialTemplateId: uid(90),
      initialFolderId: uid(80),
    });

    expect(signApiMock.getFieldResponses).toHaveBeenLastCalledWith({
      templateId: uid(90),
      folderId: uid(80),
    });
    expect(byTestId(container, 'sign-field-responses-reset-filters')).not.toBeNull();

    const vyBtnOrgA = byTestId(container, 'sign-field-responses-vy-btn');
    await act(async () => {
      vyBtnOrgA?.focus();
      vyBtnOrgA?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(byTestId(container, 'sign-field-responses-vy-advisory')?.textContent).toContain(
      'Tóm tắt riêng của Org A',
    );
    expect(byTestId(container, 'sign-field-responses-live')?.textContent).not.toBe('');

    // Switch to org-b while drawer stays mounted & open: zero bleed of Org A Vy advisory, filters, or live announcement
    await render({
      slug: 'org-b',
      controlledOpen: true,
      initialTemplateId: null,
      initialFolderId: null,
    });

    expect(byTestId(container, 'sign-field-responses-vy-advisory')).toBeNull();
    expect(byTestId(container, 'sign-field-responses-reset-filters')).toBeNull();
    expect(byTestId(container, 'sign-field-responses-live')?.textContent).toBe('');
    expect(signApiMock.getFieldResponses).toHaveBeenLastCalledWith({});

    // Start an in-flight Vy check in org-b, then switch to org-c before it resolves
    const staleDeferred: { resolve: ((val: unknown) => void) | null } = { resolve: null };
    signApiMock.checkIntake.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          staleDeferred.resolve = resolve;
        }),
    );

    const vyBtnOrgB = byTestId(container, 'sign-field-responses-vy-btn');
    await act(async () => {
      vyBtnOrgB?.focus();
      vyBtnOrgB?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(vyBtnOrgB?.getAttribute('aria-disabled')).toBe('true');

    await render({
      slug: 'org-c',
      controlledOpen: true,
    });
    expect(byTestId(container, 'sign-field-responses-vy-btn')?.getAttribute('aria-disabled')).toBeNull();

    // Resolving the stale org-b promise must be ignored in org-c
    await act(async () => {
      staleDeferred.resolve?.({
        ai: 'used',
        mode: 'envelope',
        tainted: true,
        proposedByAi: true,
        summary: 'Rò rỉ muộn từ Org B',
        findings: [],
        language: 'vi',
      });
    });
    expect(byTestId(container, 'sign-field-responses-vy-advisory')).toBeNull();

    // Closing simultaneously with a slug switch must not steal focus back to triggerRef
    const orgSwitcherBtn = byTestId(container, 'org-switcher-trigger');
    await act(async () => {
      orgSwitcherBtn?.focus();
    });
    expectFocused(orgSwitcherBtn, 'org switcher button before route/org switch');

    await render({
      slug: 'org-d',
      controlledOpen: false,
    });
    expect(byTestId(container, 'sign-field-responses-drawer')).toBeNull();
    expectFocused(orgSwitcherBtn, 'org switcher button preserved when closing on slug change');
  });
});
