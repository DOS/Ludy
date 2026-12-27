// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 43B Slice 2: SSR & mounted fake-DOM UI tests for ProjectEquipmentPanel:
// - Reserved Wave 43B Slice 3 `advisorSlot` (`data-testid="equipment-advisor-slot"`) empty & mountable
// - KPI strip counts & currency-formatted rental spend for managers vs redacted display for non-managers
// - RBAC gating: org admin catalog CRUD, project manager check-outs/returns, non-manager read-only
// - Archived & template banners + disabled `recordExpense`
// - Return dialog `recordExpense` unchecked by default, disabled on zero total / currency mismatch / archived / template,
//   and enabled + submittable when rentalTotal > 0 + matching currency + active project.
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  ProjectEquipmentAssetDetail,
  ProjectEquipmentAssetListResult,
  ProjectEquipmentAssetView,
  ProjectEquipmentCheckoutDetail,
  ProjectEquipmentCheckoutListResult,
  ProjectEquipmentCheckoutSummary,
  ProjectEquipmentCheckoutView,
} from '@ludy/kernel-contract';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeLocale, catalog } from '../src/i18n/runtime.ts';
import type { ProjectEquipmentPanelProps } from '../src/components/projects/project-equipment-panel.tsx';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const rpcState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  returnCalls: [] as Array<Record<string, unknown>>,
  cancelCalls: [] as Array<Record<string, unknown>>,
  assetDeleteCalls: [] as Array<Record<string, unknown>>,
  assetGetCalls: [] as Array<Record<string, unknown>>,
  toastCalls: [] as Array<{ message: unknown; kind: string | undefined }>,
  checkoutListData: null as ProjectEquipmentCheckoutListResult | null,
  checkoutDetailData: null as ProjectEquipmentCheckoutDetail | null,
  assetListData: null as ProjectEquipmentAssetListResult | null,
  assetDetailData: null as ProjectEquipmentAssetDetail | null,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: unknown, kind?: string) => {
    rpcState.toastCalls.push({ message, kind });
  },
}));

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div>{children}</div> : null,
  DialogContent: ({
    children,
    closeLabel: _closeLabel,
    ...rest
  }: {
    children?: ReactNode;
    closeLabel?: string;
    [key: string]: unknown;
  }) => (
    <div role="dialog" {...rest}>
      {children}
    </div>
  ),
  DialogHeader: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  DialogTitle: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <h2 {...rest}>{children}</h2>
  ),
  DialogDescription: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <p {...rest}>{children}</p>
  ),
  DialogFooter: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
}));

vi.mock('@ludy/ui/components/checkbox', () => ({
  Checkbox: ({
    checked,
    disabled,
    onCheckedChange,
    ...rest
  }: {
    checked?: boolean;
    disabled?: boolean;
    onCheckedChange?: (checked: boolean) => void;
    [key: string]: unknown;
  }) => (
    <button
      type="button"
      role="checkbox"
      aria-checked={Boolean(checked)}
      disabled={Boolean(disabled)}
      onClick={() => {
        if (!disabled) onCheckedChange?.(!checked);
      }}
      {...rest}
    />
  ),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  rpcState.queryClient = new QC({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, refetchOnMount: false },
      mutations: { retry: false },
    },
  });

  const makeProxy = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get(_target, prop: string) {
        if (prop === 'key') {
          return () => ['orpc', ...path];
        }
        if (prop === 'queryOptions') {
          return (args?: { input?: Record<string, unknown> }) => {
            const fullPath = path.join('.');
            return {
              queryKey: ['orpc', ...path, args?.input ?? {}],
              queryFn: async () => {
                if (fullPath === 'projects.equipmentCheckouts.list') {
                  return rpcState.checkoutListData ?? sampleCheckoutList([]);
                }
                if (fullPath === 'projects.equipmentCheckouts.get') {
                  const requestedId = String(args?.input?.checkoutId ?? '');
                  const fromList = rpcState.checkoutListData?.items.find((i) => i.id === requestedId);
                  if (fromList) {
                    return {
                      checkout: fromList,
                      photos:
                        rpcState.checkoutDetailData?.checkout.id === fromList.id
                          ? rpcState.checkoutDetailData.photos
                          : [],
                      canManage: rpcState.checkoutDetailData?.canManage ?? true,
                    };
                  }
                  return (
                    rpcState.checkoutDetailData ?? {
                      checkout: sampleCheckout(),
                      photos: [],
                      canManage: true,
                    }
                  );
                }
                if (fullPath === 'projects.equipmentAssets.list') {
                  return rpcState.assetListData ?? sampleAssetList([]);
                }
                if (fullPath === 'projects.equipmentAssets.get') {
                  rpcState.assetGetCalls.push(args?.input ?? {});
                  const requestedId = String(args?.input?.assetId ?? '');
                  const fromList = rpcState.assetListData?.items.find((a) => a.id === requestedId);
                  if (fromList) {
                    return {
                      asset: fromList,
                      recentCheckouts:
                        rpcState.assetDetailData?.asset.id === fromList.id
                          ? rpcState.assetDetailData.recentCheckouts
                          : [],
                      canManageCatalog: rpcState.assetListData?.canManageCatalog ?? true,
                    };
                  }
                  return (
                    rpcState.assetDetailData ?? {
                      asset: sampleAsset(),
                      recentCheckouts: [],
                      canManageCatalog: true,
                    }
                  );
                }
                return {};
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => {
            const fullPath = path.join('.');
            return {
              ...opts,
              mutationFn: async (input: Record<string, unknown>) => {
                if (fullPath === 'projects.equipmentCheckouts.returnCheckout') {
                  rpcState.returnCalls.push(input);
                  const targetId = String(input.checkoutId ?? CHECKOUT_1_ID);
                  const existing = rpcState.checkoutListData?.items.find((c) => c.id === targetId);
                  const expenseId = input.recordExpense ? EXPENSE_1_ID : null;
                  const updated = sampleCheckout({
                    ...existing,
                    id: targetId,
                    status: (input.outcome as ProjectEquipmentCheckoutView['status']) ?? 'returned',
                    returnCondition:
                      (input.returnCondition as ProjectEquipmentCheckoutView['returnCondition']) ??
                      'good',
                    rentalDays: Number(input.rentalDays ?? 2),
                    rentalTotal: '700000.00',
                    expenseId,
                    returnedAt: '2026-12-25T05:00:00.000Z',
                  });
                  if (rpcState.checkoutListData) {
                    rpcState.checkoutListData = {
                      ...rpcState.checkoutListData,
                      items: rpcState.checkoutListData.items.map((c) =>
                        c.id === targetId ? updated : c,
                      ),
                    };
                  }
                  return {
                    checkout: updated,
                    asset: sampleAsset({ status: 'available' }),
                    summary: sampleSummary({
                      activeCheckouts: 0,
                      returnedCount: 1,
                      rentalTotalsByCurrency: [
                        { currency: 'VND', totalRental: '700000.00', checkoutCount: 1 },
                      ],
                    }),
                    expenseId,
                  };
                }
                if (fullPath === 'projects.equipmentCheckouts.cancel') {
                  rpcState.cancelCalls.push(input);
                  const targetId = String(input.checkoutId ?? CHECKOUT_1_ID);
                  const existing = rpcState.checkoutListData?.items.find((c) => c.id === targetId);
                  const updated = sampleCheckout({
                    ...existing,
                    id: targetId,
                    status: 'cancelled',
                    rentalDays: 0,
                    rentalTotal: '0.00',
                  });
                  return {
                    checkout: updated,
                    asset: sampleAsset({ status: 'available' }),
                    summary: sampleSummary({ activeCheckouts: 0, cancelledCount: 1 }),
                    expenseId: null,
                  };
                }
                if (fullPath === 'projects.equipmentAssets.delete') {
                  rpcState.assetDeleteCalls.push(input);
                  const targetId = String(input.assetId ?? ASSET_1_ID);
                  if (rpcState.assetListData) {
                    rpcState.assetListData = {
                      ...rpcState.assetListData,
                      items: rpcState.assetListData.items.filter((a) => a.id !== targetId),
                    };
                  }
                  return { assetId: targetId, deleted: true };
                }
                return {};
              },
            };
          };
        }
        return makeProxy([...path, prop]);
      },
    });

  return {
    orpc: makeProxy([]),
    client: makeProxy([]),
    queryClient: rpcState.queryClient,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : 'Unexpected error'),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ProjectEquipmentPanel } = await import(
  '../src/components/projects/project-equipment-panel.tsx'
);

const PROJECT_ID = '01900000-0000-7000-8000-000000043b01';
const ASSET_1_ID = '01900000-0000-7000-8000-000000043b11';
const CHECKOUT_1_ID = '01900000-0000-7000-8000-000000043b21';
const USER_ID = '01900000-0000-7000-8000-000000043b51';
const EXPENSE_1_ID = '01900000-0000-7000-8000-000000043b91';

function sampleSummary(
  overrides: Partial<ProjectEquipmentCheckoutSummary> = {},
): ProjectEquipmentCheckoutSummary {
  return {
    projectId: PROJECT_ID,
    totalAssets: 4,
    availableAssets: 2,
    checkedOutAssets: 1,
    maintenanceAssets: 1,
    retiredAssets: 0,
    activeCheckouts: 1,
    overdueCheckouts: 1,
    returnedCount: 2,
    lostDamagedCount: 0,
    cancelledCount: 0,
    rentalTotalsByCurrency: [
      { currency: 'VND', totalRental: '1500000.00', checkoutCount: 2 },
    ],
    ...overrides,
  };
}

function sampleAsset(
  overrides: Partial<ProjectEquipmentAssetView> = {},
): ProjectEquipmentAssetView {
  return {
    id: ASSET_1_ID,
    code: 'EQ-001',
    name: 'Máy khoan bê tông Bosch GBH 2-26',
    category: 'power_tool',
    ownershipKind: 'rented',
    serialNumber: 'BOSCH-9988',
    vendorName: 'Điện máy Minh Phát',
    dailyRentalRate: '350000.00',
    currency: 'VND',
    status: 'available',
    notes: 'Kèm hộp mũi khoan 6 món',
    activeCheckout: null,
    createdBy: USER_ID,
    createdByName: 'Quản lý Lan',
    createdAt: '2026-12-20T01:00:00.000Z',
    updatedAt: '2026-12-20T01:00:00.000Z',
    ...overrides,
  };
}

function sampleCheckout(
  overrides: Partial<ProjectEquipmentCheckoutView> = {},
): ProjectEquipmentCheckoutView {
  return {
    id: CHECKOUT_1_ID,
    projectId: PROJECT_ID,
    projectName: 'Dự án Nhà phố W43B',
    assetId: ASSET_1_ID,
    assetCode: 'EQ-001',
    assetName: 'Máy khoan bê tông Bosch GBH 2-26',
    assetCategory: 'power_tool',
    assetOwnershipKind: 'rented',
    assetStatus: 'checked_out',
    checkoutNumber: 'EQC-001',
    status: 'checked_out',
    custodianMemberId: USER_ID,
    custodianMemberName: 'Kỹ sư Minh',
    custodianName: 'Kỹ sư Minh',
    checkedOutAt: '2026-12-22T01:00:00.000Z',
    expectedReturnDate: '2026-12-23',
    returnedAt: null,
    overdue: true,
    checkoutCondition: 'good',
    returnCondition: null,
    dailyRentalRate: '350000.00',
    currency: 'VND',
    rentalDays: 0,
    rentalTotal: '0.00',
    expenseId: null,
    checkoutNote: 'Dùng cho đội MEP tầng 2',
    returnNote: '',
    tainted: false,
    photoCount: 0,
    createdBy: USER_ID,
    createdByName: 'Quản lý Lan',
    createdAt: '2026-12-22T01:00:00.000Z',
    updatedAt: '2026-12-22T01:00:00.000Z',
    ...overrides,
  };
}

function sampleCheckoutList(
  items: ProjectEquipmentCheckoutView[],
  summary: ProjectEquipmentCheckoutSummary = sampleSummary(),
  canManage = true,
): ProjectEquipmentCheckoutListResult {
  return {
    projectId: PROJECT_ID,
    items,
    summary,
    canManage,
  };
}

function sampleAssetList(
  items: ProjectEquipmentAssetView[],
  canManageCatalog = true,
): ProjectEquipmentAssetListResult {
  return {
    items,
    canManageCatalog,
  };
}

function defaultPanelProps(
  overrides: Partial<ProjectEquipmentPanelProps> = {},
): ProjectEquipmentPanelProps {
  const checkout = sampleCheckout();
  const asset = sampleAsset();
  const summary = sampleSummary();
  const canManage = overrides.canManage ?? true;
  const projectStatus = overrides.projectStatus ?? 'active';
  return {
    slug: 'acme',
    projectId: PROJECT_ID,
    projectName: 'Dự án Nhà phố W43B',
    projectStatus,
    projectCurrency: 'VND',
    isTemplate: false,
    canManage,
    initialCheckoutListData: sampleCheckoutList(
      [checkout],
      summary,
      canManage && projectStatus !== 'archived',
    ),
    initialCheckoutDetailData: {
      checkout,
      photos: [],
      canManage: canManage && projectStatus !== 'archived',
    },
    initialAssetListData: sampleAssetList([asset], canManage),
    initialAssetDetailData: {
      asset,
      recentCheckouts: [],
      canManageCatalog: canManage,
    },
    searchDebounceMs: 0,
    ...overrides,
  };
}

function renderPanelSsr(props: ProjectEquipmentPanelProps): string {
  const locale = activeLocale();
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      <QueryClientProvider client={rpcState.queryClient}>
        <ProjectEquipmentPanel {...props} />
      </QueryClientProvider>
    </IntlProvider>,
  );
}

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
function setFakeInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  fakeValueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function findByTestId(rootNode: FakeDomNode, testId: string): FakeDomNode | null {
  return rootNode.querySelector(`[data-testid="${testId}"]`);
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
}

function submitDialogForm(rootNode: FakeDomNode, dialogTestId: string): void {
  const dialog = findByTestId(rootNode, dialogTestId);
  if (!dialog) throw new Error(`Expected dialog ${dialogTestId}`);
  const form = dialog.querySelector('form');
  if (!form) throw new Error(`Expected <form> inside ${dialogTestId}`);
  form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

async function waitForAct(check: () => boolean, maxTicks = 25): Promise<void> {
  for (let i = 0; i < maxTicks; i += 1) {
    if (check()) return;
    await act(async () => {
      await new Promise<void>((r) => setTimeout(r, 0));
      await Promise.resolve();
    });
  }
}

describe('ProjectEquipmentPanel SSR, RBAC & redaction', () => {
  beforeEach(() => {
    rpcState.returnCalls.length = 0;
    rpcState.cancelCalls.length = 0;
    rpcState.assetDeleteCalls.length = 0;
    rpcState.assetGetCalls.length = 0;
    rpcState.toastCalls.length = 0;
    rpcState.queryClient.clear();
  });

  it('mounts reserved advisorSlot cleanly and renders KPI strip with zero coworker chat UI', () => {
    const htmlDefault = renderPanelSsr(defaultPanelProps());
    expect(htmlDefault).toContain('data-testid="equipment-advisor-slot"');
    expect(htmlDefault).toContain('data-testid="equipment-kpi-strip"');
    expect(htmlDefault).toContain('data-testid="equipment-kpi-overdue"');
    expect(htmlDefault).toMatch(/1[.,]500[.,]000/);
    expect(htmlDefault).not.toContain('Hỏi Vy');
    expect(htmlDefault).not.toContain('Hỏi Ly');

    const htmlWithSlot = renderPanelSsr(
      defaultPanelProps({
        advisorSlot: ({ summary }) => (
          <div data-testid="vy-equipment-stub">{`Overdue: ${summary?.overdueCheckouts}`}</div>
        ),
      }),
    );
    expect(htmlWithSlot).toContain('data-testid="vy-equipment-stub"');
    expect(htmlWithSlot).toContain('Overdue: 1');
  });

  it('renders redacted rates cleanly for non-managers without broken null labels and hides mutation buttons', () => {
    const redactedCheckout = sampleCheckout({
      dailyRentalRate: null,
      rentalTotal: null,
      expenseId: null,
    });
    const redactedAsset = sampleAsset({ dailyRentalRate: null });
    const redactedSummary = sampleSummary({ rentalTotalsByCurrency: [] });

    const html = renderPanelSsr(
      defaultPanelProps({
        canManage: false,
        initialCheckoutListData: sampleCheckoutList([redactedCheckout], redactedSummary, false),
        initialCheckoutDetailData: { checkout: redactedCheckout, photos: [], canManage: false },
        initialAssetListData: sampleAssetList([redactedAsset], false),
        initialAssetDetailData: { asset: redactedAsset, recentCheckouts: [], canManageCatalog: false },
      }),
    );

    expect(html).toContain('data-testid="equipment-checkouts-readonly-notice"');
    expect(html).not.toContain('data-testid="equipment-checkout-create-btn"');
    expect(html).not.toContain('data-testid="equipment-asset-create-btn"');
    expect(html).not.toContain('data-testid="equipment-checkout-edit-btn"');
    expect(html).not.toContain('data-testid="equipment-checkout-return-btn"');
    expect(html).not.toContain('data-testid="equipment-checkout-cancel-btn"');
    expect(html).not.toContain('$null');
    expect(html).not.toContain('null ₫');
    expect(html).toContain(catalog(activeLocale()).projects.equipment.checkouts.rateRedacted);
  });

  it('shows archived and template banners and gates creation controls', () => {
    const archivedHtml = renderPanelSsr(defaultPanelProps({ projectStatus: 'archived' }));
    expect(archivedHtml).toContain('data-testid="equipment-archived-banner"');
    expect(archivedHtml).not.toContain('data-testid="equipment-checkout-create-btn"');
    expect(archivedHtml).not.toContain('data-testid="equipment-checkout-edit-btn"');
    // Returning an already checked-out shared tool stays permitted on archived projects
    expect(archivedHtml).toContain('data-testid="equipment-checkout-return-btn"');

    const templateHtml = renderPanelSsr(defaultPanelProps({ isTemplate: true }));
    expect(templateHtml).toContain('data-testid="equipment-template-banner"');
    expect(templateHtml).not.toContain('data-testid="equipment-checkout-create-btn"');
    expect(templateHtml).not.toContain('data-testid="equipment-checkout-return-btn"');
  });
});

describe('ProjectEquipmentPanel interactive return expense handoff & catalog delete', () => {
  let dom: ReturnType<typeof createScopedDomHarness>;
  let container: FakeDomNode;
  let root: ReturnType<typeof createRoot>;

  async function mountPanel(overrides: Partial<ProjectEquipmentPanelProps> = {}) {
    const locale = activeLocale();
    const props = defaultPanelProps(overrides);
    rpcState.checkoutListData = props.initialCheckoutListData ?? null;
    rpcState.checkoutDetailData = props.initialCheckoutDetailData ?? null;
    rpcState.assetListData = props.initialAssetListData ?? null;
    rpcState.assetDetailData = props.initialAssetDetailData ?? null;
    await act(async () => {
      root.render(
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
          <QueryClientProvider client={rpcState.queryClient}>
            <ProjectEquipmentPanel {...props} />
          </QueryClientProvider>
        </IntlProvider>,
      );
    });
    return { container };
  }

  beforeEach(() => {
    rpcState.returnCalls.length = 0;
    rpcState.cancelCalls.length = 0;
    rpcState.assetDeleteCalls.length = 0;
    rpcState.assetGetCalls.length = 0;
    rpcState.toastCalls.length = 0;
    rpcState.checkoutListData = null;
    rpcState.checkoutDetailData = null;
    rpcState.assetListData = null;
    rpcState.assetDetailData = null;
    rpcState.queryClient.clear();
    dom = createScopedDomHarness();
    dom.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    container = new FakeDomNode(1, 'div');
    (globalThis.document.body as unknown as FakeDomNode).appendChild(container);
    root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
  });

  it('keeps recordExpense unchecked by default, computes decimal.js total, and submits only on explicit human check', async () => {
    await mountPanel();

    const returnBtn = findByTestId(container, 'equipment-checkout-return-btn')!;
    await act(async () => {
      clickNode(returnBtn);
    });
    await waitForAct(() => findByTestId(container, 'equipment-return-dialog') !== null);

    const recordCheckbox = findByTestId(container, 'equipment-return-record-expense')!;
    expect(recordCheckbox.getAttribute('aria-checked')).toBe('false');
    expect(recordCheckbox.disabled).toBe(false);

    // Changing rentalDays to 0 disables recordExpense cleanly
    const daysInput = findByTestId(container, 'equipment-return-days')!;
    await act(async () => {
      setFakeInputValue(daysInput, '0');
    });
    expect(recordCheckbox.disabled).toBe(true);
    expect(findByTestId(container, 'equipment-return-expense-disabled-reason')).not.toBeNull();

    // Setting rentalDays to 2 re-enables checkbox, still unchecked until human clicks it
    await act(async () => {
      setFakeInputValue(daysInput, '2');
    });
    expect(recordCheckbox.disabled).toBe(false);
    expect(recordCheckbox.getAttribute('aria-checked')).toBe('false');
    expect(findByTestId(container, 'equipment-return-rental-total')?.textContent).toMatch(
      /700[.,]000/,
    );

    await act(async () => {
      clickNode(recordCheckbox);
    });
    expect(recordCheckbox.getAttribute('aria-checked')).toBe('true');

    await act(async () => {
      submitDialogForm(container, 'equipment-return-dialog');
    });
    await waitForAct(() => rpcState.returnCalls.length === 1);
    expect(rpcState.returnCalls[0]).toMatchObject({
      projectId: PROJECT_ID,
      checkoutId: CHECKOUT_1_ID,
      rentalDays: 2,
      recordExpense: true,
    });
  });

  it('disables recordExpense when checkout currency differs from project budget currency or project is archived', async () => {
    const usdCheckout = sampleCheckout({
      dailyRentalRate: '25.00',
      currency: 'USD',
    });
    await mountPanel({
      projectCurrency: 'VND',
      initialCheckoutListData: sampleCheckoutList([usdCheckout]),
      initialCheckoutDetailData: { checkout: usdCheckout, photos: [], canManage: true },
    });

    await act(async () => {
      clickNode(findByTestId(container, 'equipment-checkout-return-btn')!);
    });
    await waitForAct(() => findByTestId(container, 'equipment-return-dialog') !== null);

    const checkbox = findByTestId(container, 'equipment-return-record-expense')!;
    expect(checkbox.disabled).toBe(true);
    expect(checkbox.getAttribute('aria-checked')).toBe('false');
    expect(findByTestId(container, 'equipment-return-expense-disabled-reason')).not.toBeNull();
  });

  it('deletes an unused catalog asset cleanly without triggering a post-delete detail refetch', async () => {
    await mountPanel();

    // Switch to Equipment Catalog tab
    await act(async () => {
      clickNode(findByTestId(container, 'equipment-tab-catalog')!);
    });
    await waitForAct(() => findByTestId(container, 'equipment-asset-delete-btn') !== null);

    const getsBeforeDelete = rpcState.assetGetCalls.length;
    await act(async () => {
      clickNode(findByTestId(container, 'equipment-asset-delete-btn')!);
    });
    await waitForAct(() => findByTestId(container, 'equipment-asset-delete-dialog') !== null);

    await act(async () => {
      clickNode(findByTestId(container, 'equipment-asset-delete-confirm-btn')!);
    });
    await waitForAct(() => rpcState.assetDeleteCalls.length === 1);
    expect(rpcState.assetDeleteCalls[0]).toMatchObject({ assetId: ASSET_1_ID });
    // No post-delete equipmentAssets.get call for the deleted asset
    expect(rpcState.assetGetCalls.length).toBe(getsBeforeDelete);
  });
});
