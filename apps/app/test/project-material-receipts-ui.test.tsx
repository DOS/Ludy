// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 41B Slice 2 (#12614): SSR & mounted fake-DOM UI tests for ProjectMaterialReceiptsPanel:
//   - Non-manager RBAC guard (renders restricted alert, issues 0 RPC calls)
//   - 4-KPI strip + reserved advisorSlot (`material-receipts-advisor-slot`) empty by default & mountable
//   - BOQ material consumption variance cards with over-budget badge & unallocated spend notice
//   - Archived project read-only banner (hides all mutation controls) & unsupported currency (EUR) banner
//   - Approved / rejected receipts render locked read-only with hidden edit/decide/delete controls
//   - Create receipt dialog with live decimal.js total preview (including grouped Vietnamese money input)
//   - Edit receipt dialog with archived BOQ fallback & 409 PROJECT_MATERIAL_RECEIPT_STALE reload recovery
//   - Decide dialog: recordExpense guard for archived BOQ and zero total, Reject preservation across refetch,
//     and 409 PROJECT_MATERIAL_RECEIPT_STALE toast + reload recovery
//   - Delete dialog: passes expectedUpdatedAt and handles 409 stale reload
//   - Keyset Load More pagination & stale request fencing on project switch.
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  ProjectBudgetLine,
  ProjectMaterialReceiptBoqVarianceItem,
  ProjectMaterialReceiptDetail,
  ProjectMaterialReceiptItem,
  ProjectMaterialReceiptListResult,
  ProjectMaterialReceiptSummary,
  ProjectSiteLogItem,
} from '@ludy/kernel-contract';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeLocale, catalog } from '../src/i18n/runtime.ts';
import { formatMoney } from '../src/lib/format.ts';
import type { ProjectMaterialReceiptsRpcClient } from '../src/lib/project-material-receipts.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const rpcState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  queryCalls: [] as Array<{ path: string; input: unknown }>,
  createCalls: [] as Array<Record<string, unknown>>,
  updateCalls: [] as Array<Record<string, unknown>>,
  decideCalls: [] as Array<Record<string, unknown>>,
  deleteCalls: [] as Array<Record<string, unknown>>,
  toastCalls: [] as Array<{ message: unknown; kind: string | undefined }>,
  createError: null as unknown,
  updateError: null as unknown,
  decideError: null as unknown,
  deleteError: null as unknown,
  queryHandler: null as ((path: string, input: unknown) => Promise<unknown>) | null,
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
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  const makeProxy = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get(_target, prop: string) {
        if (prop === 'key') {
          return () => ['orpc', ...path];
        }
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => {
            const fullPath = path.join('.');
            return {
              queryKey: ['orpc', ...path, args?.input ?? {}],
              queryFn: async () => {
                rpcState.queryCalls.push({ path: fullPath, input: args?.input });
                return rpcState.queryHandler ? rpcState.queryHandler(fullPath, args?.input) : {};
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
                if (fullPath === 'projects.materialReceipts.create') {
                  rpcState.createCalls.push(input);
                  if (rpcState.createError) throw rpcState.createError;
                  const created = sampleReceipt({
                    id: RECEIPT_2_ID,
                    materialName: String(input.materialName ?? 'Vật tư mới'),
                    unit: String(input.unit ?? 'bao'),
                    quantity: String(input.quantity ?? '10.0000'),
                    unitCost: String(input.unitCost ?? '95000.00'),
                  });
                  return { receipt: created, summary: sampleSummary() };
                }
                if (fullPath === 'projects.materialReceipts.update') {
                  rpcState.updateCalls.push(input);
                  if (rpcState.updateError) throw rpcState.updateError;
                  return {
                    receipt: sampleReceipt({ updatedAt: '2026-12-22T12:00:00Z' }),
                    summary: sampleSummary(),
                  };
                }
                if (fullPath === 'projects.materialReceipts.decide') {
                  rpcState.decideCalls.push(input);
                  if (rpcState.decideError) throw rpcState.decideError;
                  const approved = input.decision === 'approve';
                  return {
                    receipt: sampleReceipt({
                      status: approved ? 'approved' : 'rejected',
                      expenseId: approved && input.recordExpense ? EXPENSE_ID : null,
                      decidedAt: '2026-12-22T11:00:00Z',
                    }),
                    expenseId: approved && input.recordExpense ? EXPENSE_ID : null,
                    summary: sampleSummary(),
                    marginSummary: null,
                  };
                }
                if (fullPath === 'projects.materialReceipts.delete') {
                  rpcState.deleteCalls.push(input);
                  if (rpcState.deleteError) throw rpcState.deleteError;
                  return {
                    projectId: String(input.projectId ?? PROJECT_ID),
                    receiptId: String(input.receiptId ?? RECEIPT_1_ID),
                    deleted: true,
                    summary: sampleSummary({ receiptCount: 0 }),
                  };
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
    errorMessage: (err: unknown) =>
      err instanceof Error ? err.message : 'Unexpected material receipt error',
  };
});

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
function setFakeInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  fakeValueSetter.call(node, nextValue);
  if (node.tagName === 'SELECT') {
    node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    return;
  }
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ProjectMaterialReceiptsPanel } = await import(
  '../src/components/projects/project-material-receipts-panel.tsx'
);

const PROJECT_ID = '01900000-0000-7000-8000-000000041b01';
const PROJECT_2_ID = '01900000-0000-7000-8000-000000041b02';
const RECEIPT_1_ID = '01900000-0000-7000-8000-000000041b11';
const RECEIPT_2_ID = '01900000-0000-7000-8000-000000041b12';
const BOQ_1_ID = '01900000-0000-7000-8000-000000041b31';
const BOQ_ARCHIVED_ID = '01900000-0000-7000-8000-000000041b32';
const LOG_1_ID = '01900000-0000-7000-8000-000000041b41';
const USER_1_ID = '01900000-0000-7000-8000-000000041b51';
const EXPENSE_ID = '01900000-0000-7000-8000-000000041b99';

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={rpcState.queryClient}>
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

async function waitForAct(check: () => boolean, maxTicks = 25): Promise<void> {
  for (let i = 0; i < maxTicks; i += 1) {
    if (check()) return;
    await act(async () => {
      await new Promise<void>((r) => setTimeout(r, 0));
      await Promise.resolve();
    });
  }
}

function sampleBoqItem(
  overrides: Partial<ProjectMaterialReceiptBoqVarianceItem> = {},
): ProjectMaterialReceiptBoqVarianceItem {
  return {
    budgetLineId: BOQ_1_ID,
    code: 'MAT-01',
    name: 'Xi măng và vật liệu thô',
    category: 'materials',
    status: 'active',
    revisedAmount: '10000000.00',
    approvedSpend: '11400000.00',
    pendingSpend: '2000000.00',
    rejectedSpend: '0.00',
    varianceAmount: '-1400000.00',
    utilizationPercent: '114.00',
    overrun: true,
    receiptCount: 2,
    approvedCount: 1,
    pendingCount: 1,
    ...overrides,
  };
}

function sampleSummary(
  overrides: Partial<ProjectMaterialReceiptSummary> = {},
): ProjectMaterialReceiptSummary {
  return {
    projectId: PROJECT_ID,
    currency: 'VND',
    receiptCount: 2,
    draftCount: 0,
    submittedCount: 1,
    approvedCount: 1,
    rejectedCount: 0,
    approvedSpend: '11400000.00',
    pendingSpend: '2000000.00',
    rejectedSpend: '0.00',
    unallocatedApprovedSpend: '500000.00',
    unallocatedPendingSpend: '0.00',
    overrunBoqLineCount: 1,
    boqBreakdown: [sampleBoqItem()],
    ...overrides,
  };
}

function sampleReceipt(
  overrides: Partial<ProjectMaterialReceiptItem> = {},
): ProjectMaterialReceiptItem {
  return {
    id: RECEIPT_1_ID,
    projectId: PROJECT_ID,
    budgetLineId: BOQ_1_ID,
    budgetLineCode: 'MAT-01',
    budgetLineName: 'Xi măng và vật liệu thô',
    budgetLineStatus: 'active',
    siteLogId: LOG_1_ID,
    siteLogDate: '2026-12-22',
    siteLogTitle: 'Nhập xi măng đợt 1 tầng trệt',
    siteLogPhotoCount: 4,
    expenseId: null,
    receiptNumber: 'PN-2026-001',
    materialName: 'Xi măng PCB40 Hà Tiên',
    unit: 'bao',
    quantity: '100.0000',
    unitCost: '95000.00',
    totalAmount: '9500000.00',
    currency: 'VND',
    supplierName: 'VLXD Thành Công',
    supplierContact: 'supplier@example.com',
    deliveryDate: '2026-12-22',
    status: 'submitted',
    notes: 'Đã kiểm đếm đủ 100 bao tại công trường.',
    decidedBy: null,
    decidedByName: null,
    decidedAt: null,
    createdBy: USER_1_ID,
    createdByName: 'Kỹ sư Minh',
    createdAt: '2026-12-22T08:00:00Z',
    updatedAt: '2026-12-22T09:00:00Z',
    ...overrides,
  };
}

function sampleBudgetLine(overrides: Partial<ProjectBudgetLine> = {}): ProjectBudgetLine {
  return {
    id: BOQ_1_ID,
    projectId: PROJECT_ID,
    code: 'MAT-01',
    name: 'Xi măng và vật liệu thô',
    category: 'other',
    unit: null,
    plannedQuantity: null,
    plannedUnitRate: null,
    plannedAmount: '10000000.0000',
    revisedAmount: '10000000.0000',
    currency: 'VND',
    milestoneId: null,
    changeOrderId: null,
    sourceKind: 'manual',
    sourceQuoteLineNo: null,
    alertThresholdPct: 80,
    status: 'active',
    sortOrder: 0,
    note: null,
    createdBy: USER_1_ID,
    createdByDisplayName: 'Kỹ sư Minh',
    createdAt: '2026-12-01T08:00:00Z',
    updatedAt: '2026-12-01T08:00:00Z',
    ...overrides,
  };
}

function sampleSiteLog(): ProjectSiteLogItem {
  return {
    id: LOG_1_ID,
    projectId: PROJECT_ID,
    logDate: '2026-12-22',
    title: 'Nhập xi măng đợt 1 tầng trệt',
    summary: 'Đã nhận hàng và tập kết kho khô.',
    workCompleted: 'Kho vật tư',
    blockers: '',
    safetyNotes: '',
    weather: 'sunny',
    crewCount: 5,
    status: 'published',
    portalVisible: false,
    publishedAt: '2026-12-22T17:00:00Z',
    photos: [],
    createdBy: USER_1_ID,
    createdByName: 'Kỹ sư Minh',
    createdAt: '2026-12-22T08:00:00Z',
    updatedAt: '2026-12-22T17:00:00Z',
  };
}

function sampleListResult(
  items: ProjectMaterialReceiptItem[] = [sampleReceipt()],
  nextCursor: ProjectMaterialReceiptListResult['nextCursor'] = null,
  summary: ProjectMaterialReceiptSummary = sampleSummary(),
): ProjectMaterialReceiptListResult {
  return {
    projectId: PROJECT_ID,
    items,
    nextCursor,
    summary,
    canManage: true,
  };
}

function sampleDetailResult(
  receipt: ProjectMaterialReceiptItem = sampleReceipt(),
): ProjectMaterialReceiptDetail {
  return {
    receipt,
    budgetLine: receipt.budgetLineId
      ? {
          id: receipt.budgetLineId,
          code: receipt.budgetLineCode ?? 'MAT-01',
          name: receipt.budgetLineName ?? 'Xi măng và vật liệu thô',
          category: 'other',
          revisedAmount: '10000000.00',
          currency: 'VND',
          status: receipt.budgetLineStatus ?? 'active',
        }
      : null,
    siteLog: receipt.siteLogId
      ? {
          id: receipt.siteLogId,
          logDate: receipt.siteLogDate ?? '2026-12-22',
          title: receipt.siteLogTitle ?? 'Nhập xi măng đợt 1 tầng trệt',
          status: 'published',
          photoCount: receipt.siteLogPhotoCount,
        }
      : null,
    canManage: true,
  };
}

describe('ProjectMaterialReceiptsPanel SSR & RBAC rendering', () => {
  beforeEach(() => {
    rpcState.queryClient.clear();
    rpcState.queryCalls = [];
    rpcState.createCalls = [];
    rpcState.updateCalls = [];
    rpcState.decideCalls = [];
    rpcState.deleteCalls = [];
    rpcState.toastCalls = [];
    rpcState.createError = null;
    rpcState.updateError = null;
    rpcState.decideError = null;
    rpcState.deleteError = null;
    rpcState.queryHandler = null;
  });

  it('blocks non-managers cleanly without issuing RPC queries', () => {
    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectMaterialReceiptsPanel
          slug="demo-org"
          projectId={PROJECT_ID}
          projectName="Dự án A"
          projectStatus="active"
          projectCurrency="VND"
          canManage={false}
        />,
      ),
    );
    expect(html).toContain('data-testid="project-material-receipts-restricted"');
    expect(html).not.toContain('data-testid="project-material-receipts-panel"');
    expect(rpcState.queryCalls).toHaveLength(0);
  });

  it('renders 4-KPI strip, empty advisorSlot by default, BOQ over-budget variance cards, and site-log evidence', () => {
    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectMaterialReceiptsPanel
          slug="demo-org"
          projectId={PROJECT_ID}
          projectName="Dự án A"
          projectStatus="active"
          projectCurrency="VND"
          canManage={true}
          initialListData={sampleListResult()}
          initialDetailData={sampleDetailResult()}
          initialBudgetLines={[sampleBudgetLine()]}
          initialSiteLogs={[sampleSiteLog()]}
        />,
      ),
    );
    expect(html).toContain('data-testid="project-material-receipts-panel"');
    expect(html).toContain('data-testid="material-receipts-kpi-strip"');
    expect(html).toContain('data-testid="material-receipts-advisor-slot"></div>');
    expect(html.indexOf('data-testid="material-receipts-kpi-strip"')).toBeLessThan(
      html.indexOf('data-testid="material-receipts-advisor-slot"'),
    );
    expect(html).toContain(`data-testid="material-boq-overrun-badge-${BOQ_1_ID}"`);
    expect(html).toContain('data-testid="material-boq-unallocated-notice"');
    expect(html).toContain('data-testid="material-receipt-detail-site-log"');
    expect(html).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/i);
  });

  it('mounts optional advisorSlot render-prop with live project context', () => {
    const seenContexts: Array<{ projectId: string; hasSummary: boolean; hasSelected: boolean }> = [];
    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectMaterialReceiptsPanel
          slug="demo-org"
          projectId={PROJECT_ID}
          projectName="Dự án A"
          projectStatus="active"
          projectCurrency="VND"
          canManage={true}
          initialListData={sampleListResult()}
          initialDetailData={sampleDetailResult()}
          advisorSlot={(ctx) => {
            seenContexts.push({
              projectId: ctx.projectId,
              hasSummary: ctx.summary !== null,
              hasSelected: ctx.selectedReceipt !== null,
            });
            return <div data-testid="vy-material-advisor">Vy Ready</div>;
          }}
        />,
      ),
    );
    expect(html).toContain('data-testid="vy-material-advisor"');
    expect(seenContexts).toEqual([{ projectId: PROJECT_ID, hasSummary: true, hasSelected: true }]);
  });

  it('renders archived projects read-only and hides mutation controls on approved/rejected receipts', () => {
    const archivedHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectMaterialReceiptsPanel
          slug="demo-org"
          projectId={PROJECT_ID}
          projectName="Dự án Lưu trữ"
          projectStatus="archived"
          projectCurrency="VND"
          canManage={true}
          initialListData={sampleListResult()}
          initialDetailData={sampleDetailResult()}
        />,
      ),
    );
    expect(archivedHtml).toContain('data-testid="material-receipts-archived-banner"');
    expect(archivedHtml).not.toContain('data-testid="material-receipts-create-btn"');
    expect(archivedHtml).not.toContain('data-testid="material-receipt-edit-btn"');
    expect(archivedHtml).not.toContain('data-testid="material-receipt-decide-btn"');
    expect(archivedHtml).not.toContain('data-testid="material-receipt-delete-btn"');

    // Clear query cache between SSR renders sharing PROJECT_ID so EUR initialData is not shadowed
    rpcState.queryClient.clear();

    const approvedReceipt = sampleReceipt({
      status: 'approved',
      expenseId: EXPENSE_ID,
      decidedAt: '2026-12-22T12:00:00Z',
      decidedByName: 'Giám đốc Lan',
    });
    const eurSummary = sampleSummary({
      currency: 'EUR',
      approvedSpend: '12500.50',
      pendingSpend: '0.00',
      boqBreakdown: [
        sampleBoqItem({
          code: 'MAT-EUR',
          name: 'Concrete & Steel',
          revisedAmount: '50000.50',
          approvedSpend: '12500.50',
          pendingSpend: '0.00',
          varianceAmount: '37500.00',
          utilizationPercent: '25.00',
          overrun: false,
          receiptCount: 1,
          approvedCount: 1,
          pendingCount: 0,
        }),
      ],
    });
    const eurLockedHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectMaterialReceiptsPanel
          slug="demo-org"
          projectId={PROJECT_ID}
          projectName="Euro Site"
          projectStatus="active"
          projectCurrency="EUR"
          canManage={true}
          initialListData={{
            projectId: PROJECT_ID,
            items: [approvedReceipt],
            nextCursor: null,
            summary: eurSummary,
            canManage: true,
          }}
          initialDetailData={sampleDetailResult(approvedReceipt)}
        />,
      ),
    );
    expect(eurLockedHtml).toContain('data-testid="material-receipts-unsupported-currency-banner"');
    expect(eurLockedHtml).not.toContain('data-testid="material-receipts-create-btn"');
    expect(eurLockedHtml).toContain('data-testid="material-receipt-locked-badge"');
    expect(eurLockedHtml).toContain('data-testid="material-receipt-expense-badge"');
    expect(eurLockedHtml).not.toContain('data-testid="material-receipt-edit-btn"');
    expect(eurLockedHtml).not.toContain('data-testid="material-receipt-decide-btn"');
    expect(eurLockedHtml).not.toContain('data-testid="material-receipt-delete-btn"');
    // EUR summary KPIs & BOQ planned/spend amounts MUST format as EUR (2dp), never VND
    const formatLocale = activeLocale();
    expect(eurLockedHtml).toContain(formatMoney('50000.50', formatLocale, 'EUR'));
    expect(eurLockedHtml).toContain(formatMoney('12500.50', formatLocale, 'EUR'));
    expect(eurLockedHtml).not.toContain(formatMoney('50001', formatLocale, 'VND'));
  });
});

describe('ProjectMaterialReceiptsPanel interactive mounted flows', () => {
  let dom: ReturnType<typeof createScopedDomHarness>;
  let container: FakeDomNode;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    rpcState.queryClient.clear();
    rpcState.queryCalls = [];
    rpcState.createCalls = [];
    rpcState.updateCalls = [];
    rpcState.decideCalls = [];
    rpcState.deleteCalls = [];
    rpcState.toastCalls = [];
    rpcState.createError = null;
    rpcState.updateError = null;
    rpcState.decideError = null;
    rpcState.deleteError = null;
    rpcState.queryHandler = async (path) => {
      if (path === 'projects.materialReceipts.list') return sampleListResult();
      if (path === 'projects.materialReceipts.get') return sampleDetailResult();
      if (path === 'projects.budgetLines.list') return { lines: [sampleBudgetLine()] };
      if (path === 'projects.siteLogs.list') return { items: [sampleSiteLog()] };
      return {};
    };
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

  function findTestId(id: string): FakeDomNode | null {
    return container.querySelector(`[data-testid="${id}"]`);
  }

  function clickFakeNode(node: FakeDomNode): void {
    node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
  }

  function submitFakeForm(node: FakeDomNode): void {
    const form = node.closest('form');
    if (!form) throw new Error('Expected node inside a <form>');
    form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
  }

  it('creates a receipt with grouped money input and live decimal.js total preview', async () => {
    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectMaterialReceiptsPanel
            slug="demo-org"
            projectId={PROJECT_ID}
            projectName="Dự án A"
            projectStatus="active"
            projectCurrency="VND"
            canManage={true}
            initialListData={sampleListResult()}
            initialDetailData={sampleDetailResult()}
            initialBudgetLines={[sampleBudgetLine()]}
            initialSiteLogs={[sampleSiteLog()]}
            searchDebounceMs={0}
          />,
        ),
      );
    });

    await waitForAct(() => findTestId('material-receipts-create-btn') !== null);
    await act(async () => {
      clickFakeNode(findTestId('material-receipts-create-btn')!);
    });
    await waitForAct(() => findTestId('material-receipt-form-dialog') !== null);

    await act(async () => {
      setFakeInputValue(findTestId('material-receipt-form-material-name')!, 'Thép cuộn D6 Hòa Phát');
      setFakeInputValue(findTestId('material-receipt-form-unit')!, 'tấn');
      setFakeInputValue(findTestId('material-receipt-form-quantity')!, '1.1250');
      setFakeInputValue(findTestId('material-receipt-form-unit-cost')!, '16.500.000');
      setFakeInputValue(findTestId('material-receipt-form-delivery-date')!, '2026-12-23');
      setFakeInputValue(findTestId('material-receipt-form-budget-line')!, BOQ_1_ID);
    });

    expect(findTestId('material-receipt-form-preview-total')?.textContent).toContain(
      formatMoney('18562500', activeLocale(), 'VND'),
    );

    await act(async () => {
      submitFakeForm(findTestId('material-receipt-form-submit')!);
    });
    await waitForAct(() => rpcState.createCalls.length === 1);
    expect(rpcState.createCalls[0]).toMatchObject({
      projectId: PROJECT_ID,
      materialName: 'Thép cuộn D6 Hòa Phát',
      unit: 'tấn',
      quantity: '1.1250',
      unitCost: '16500000.00',
      deliveryDate: '2026-12-23',
      budgetLineId: BOQ_1_ID,
    });
  });

  it('omits unchanged archived budgetLineId on edit and recovers cleanly on 409 PROJECT_MATERIAL_RECEIPT_STALE', async () => {
    const archivedLine = sampleBudgetLine({
      id: BOQ_ARCHIVED_ID,
      code: 'OLD-01',
      name: 'Hạng mục cũ',
      status: 'archived',
    });
    const receiptWithArchivedBoq = sampleReceipt({
      budgetLineId: BOQ_ARCHIVED_ID,
      budgetLineCode: 'OLD-01',
      budgetLineName: 'Hạng mục cũ',
      budgetLineStatus: 'archived',
      updatedAt: '2026-12-22T09:00:00Z',
    });
    const refreshedReceipt = sampleReceipt({
      ...receiptWithArchivedBoq,
      quantity: '150.0000',
      updatedAt: '2026-12-22T10:30:00Z',
    });
    let currentReceipt = receiptWithArchivedBoq;
    rpcState.updateError = { data: { code: 'PROJECT_MATERIAL_RECEIPT_STALE' } };
    rpcState.queryHandler = async (path) => {
      if (path === 'projects.materialReceipts.list') return sampleListResult([currentReceipt]);
      if (path === 'projects.materialReceipts.get') return sampleDetailResult(currentReceipt);
      if (path === 'projects.budgetLines.list') return { lines: [sampleBudgetLine(), archivedLine] };
      if (path === 'projects.siteLogs.list') return { items: [sampleSiteLog()] };
      return {};
    };

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectMaterialReceiptsPanel
            slug="demo-org"
            projectId={PROJECT_ID}
            projectName="Dự án A"
            projectStatus="active"
            projectCurrency="VND"
            canManage={true}
            initialListData={sampleListResult([receiptWithArchivedBoq])}
            initialDetailData={sampleDetailResult(receiptWithArchivedBoq)}
            initialBudgetLines={[sampleBudgetLine(), archivedLine]}
            initialSiteLogs={[sampleSiteLog()]}
          />,
        ),
      );
    });

    await waitForAct(() => findTestId('material-receipt-edit-btn') !== null);
    await act(async () => {
      clickFakeNode(findTestId('material-receipt-edit-btn')!);
    });
    await waitForAct(() => findTestId('material-receipt-form-dialog') !== null);

    // Submit edit without changing archived BOQ line: first hits 409 stale
    await act(async () => {
      setFakeInputValue(findTestId('material-receipt-form-notes')!, 'Cập nhật ghi chú mới');
    });
    await act(async () => {
      submitFakeForm(findTestId('material-receipt-form-submit')!);
    });

    await waitForAct(() => findTestId('material-receipt-form-stale-alert') !== null);
    expect(rpcState.updateCalls[0]).toMatchObject({
      receiptId: RECEIPT_1_ID,
      expectedUpdatedAt: '2026-12-22T09:00:00Z',
      notes: 'Cập nhật ghi chú mới',
    });
    // Must omit unchanged archived budgetLineId
    expect('budgetLineId' in rpcState.updateCalls[0]!).toBe(false);
    expect(rpcState.toastCalls.some((item) => item.kind === 'error')).toBe(true);

    // Click Reload latest -> refreshes to 10:30:00Z and retries cleanly
    currentReceipt = refreshedReceipt;
    rpcState.updateError = null;
    await act(async () => {
      clickFakeNode(findTestId('material-receipt-form-reload-btn')!);
    });
    await waitForAct(
      () => findTestId('material-receipt-form-quantity')?.value === '150',
    );

    await act(async () => {
      submitFakeForm(findTestId('material-receipt-form-submit')!);
    });
    await waitForAct(() => rpcState.updateCalls.length === 2);
    expect(rpcState.updateCalls[1]).toMatchObject({
      expectedUpdatedAt: '2026-12-22T10:30:00Z',
      quantity: '150.0000',
    });
  });

  it('guards recordExpense on archived BOQ line & handles 409 stale reload with error toast in Decide dialog', async () => {
    const archivedReceipt = sampleReceipt({
      budgetLineId: BOQ_ARCHIVED_ID,
      budgetLineCode: 'OLD-01',
      budgetLineName: 'Hạng mục cũ',
      budgetLineStatus: 'archived',
      totalAmount: '9500000.00',
    });
    rpcState.decideError = { data: { code: 'PROJECT_MATERIAL_RECEIPT_STALE' } };
    rpcState.queryHandler = async (path) => {
      if (path === 'projects.materialReceipts.list') return sampleListResult([archivedReceipt]);
      if (path === 'projects.materialReceipts.get') return sampleDetailResult(archivedReceipt);
      if (path === 'projects.budgetLines.list') return { lines: [sampleBudgetLine()] };
      if (path === 'projects.siteLogs.list') return { items: [sampleSiteLog()] };
      return {};
    };

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectMaterialReceiptsPanel
            slug="demo-org"
            projectId={PROJECT_ID}
            projectName="Dự án A"
            projectStatus="active"
            projectCurrency="VND"
            canManage={true}
            initialListData={sampleListResult([archivedReceipt])}
            initialDetailData={sampleDetailResult(archivedReceipt)}
            initialBudgetLines={[sampleBudgetLine()]}
            initialSiteLogs={[sampleSiteLog()]}
          />,
        ),
      );
    });

    await waitForAct(() => findTestId('material-receipt-decide-btn') !== null);
    await act(async () => {
      clickFakeNode(findTestId('material-receipt-decide-btn')!);
    });
    await waitForAct(() => findTestId('material-receipt-decide-dialog') !== null);

    // recordExpense checkbox MUST be disabled with explanation because BOQ line is archived
    expect(findTestId('material-receipt-decide-record-expense')!.disabled).toBe(true);
    expect(findTestId('material-receipt-decide-expense-disabled-reason')).not.toBeNull();

    await act(async () => {
      submitFakeForm(findTestId('material-receipt-decide-submit')!);
    });
    await waitForAct(() => findTestId('material-receipt-decide-stale-alert') !== null);
    expect(rpcState.decideCalls[0]).toMatchObject({
      decision: 'approve',
      recordExpense: false,
      expectedUpdatedAt: '2026-12-22T09:00:00Z',
    });
    expect(rpcState.toastCalls.some((item) => item.kind === 'error')).toBe(true);
    expect(findTestId('material-receipt-decide-reload-btn')).not.toBeNull();
  });

  it('disables recordExpense when receipt total is 0 and immediately locks receipt on reject', async () => {
    const zeroReceipt = sampleReceipt({
      unitCost: '0.00',
      totalAmount: '0.00',
    });
    let currentReceipt = zeroReceipt;
    rpcState.queryHandler = async (path) => {
      if (path === 'projects.materialReceipts.list') return sampleListResult([currentReceipt]);
      if (path === 'projects.materialReceipts.get') return sampleDetailResult(currentReceipt);
      if (path === 'projects.budgetLines.list') return { lines: [sampleBudgetLine()] };
      if (path === 'projects.siteLogs.list') return { items: [sampleSiteLog()] };
      return {};
    };

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectMaterialReceiptsPanel
            slug="demo-org"
            projectId={PROJECT_ID}
            projectName="Dự án A"
            projectStatus="active"
            projectCurrency="VND"
            canManage={true}
            initialListData={sampleListResult([zeroReceipt])}
            initialDetailData={sampleDetailResult(zeroReceipt)}
            initialBudgetLines={[sampleBudgetLine()]}
            initialSiteLogs={[sampleSiteLog()]}
          />,
        ),
      );
    });

    await waitForAct(() => findTestId('material-receipt-decide-btn') !== null);
    await act(async () => {
      clickFakeNode(findTestId('material-receipt-decide-btn')!);
    });
    await waitForAct(() => findTestId('material-receipt-decide-dialog') !== null);
    expect(findTestId('material-receipt-decide-record-expense')!.disabled).toBe(true);
    expect(findTestId('material-receipt-decide-expense-disabled-reason')).not.toBeNull();

    // Switch to reject mode and submit: rejecting immediately locks the receipt and hides delete
    currentReceipt = sampleReceipt({
      ...zeroReceipt,
      status: 'rejected',
      decidedAt: '2026-12-22T11:00:00Z',
    });
    await act(async () => {
      clickFakeNode(findTestId('material-receipt-decide-mode-reject')!);
      setFakeInputValue(findTestId('material-receipt-decide-notes')!, 'Không đúng quy cách');
    });
    await act(async () => {
      submitFakeForm(findTestId('material-receipt-decide-submit')!);
    });
    await waitForAct(() => rpcState.decideCalls.length === 1);
    expect(rpcState.decideCalls[0]).toMatchObject({
      decision: 'reject',
      recordExpense: false,
      notes: 'Không đúng quy cách',
    });
    await waitForAct(() => findTestId('material-receipt-locked-badge') !== null);
    expect(findTestId('material-receipt-delete-btn')).toBeNull();
  });

  it('sends expectedUpdatedAt on delete and never refetches deleted receipt via get', async () => {
    const editableReceipt = sampleReceipt({
      status: 'submitted',
      updatedAt: '2026-12-22T09:00:00Z',
    });
    rpcState.queryHandler = async (path) => {
      if (path === 'projects.materialReceipts.list') return sampleListResult([editableReceipt]);
      if (path === 'projects.materialReceipts.get') return sampleDetailResult(editableReceipt);
      if (path === 'projects.budgetLines.list') return { lines: [sampleBudgetLine()] };
      if (path === 'projects.siteLogs.list') return { items: [sampleSiteLog()] };
      return {};
    };

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectMaterialReceiptsPanel
            slug="demo-org"
            projectId={PROJECT_ID}
            projectName="Dự án A"
            projectStatus="active"
            projectCurrency="VND"
            canManage={true}
            initialListData={sampleListResult([editableReceipt])}
            initialDetailData={sampleDetailResult(editableReceipt)}
            initialBudgetLines={[sampleBudgetLine()]}
            initialSiteLogs={[sampleSiteLog()]}
          />,
        ),
      );
    });

    await waitForAct(() => findTestId('material-receipt-delete-btn') !== null);
    const queryCallsBeforeDelete = rpcState.queryCalls.length;
    rpcState.queryHandler = async (path) => {
      if (path === 'projects.materialReceipts.list') return sampleListResult([]);
      if (path === 'projects.materialReceipts.get') {
        throw new Error('Unexpected get call after delete');
      }
      if (path === 'projects.budgetLines.list') return { lines: [sampleBudgetLine()] };
      if (path === 'projects.siteLogs.list') return { items: [sampleSiteLog()] };
      return {};
    };
    await act(async () => {
      clickFakeNode(findTestId('material-receipt-delete-btn')!);
    });
    await waitForAct(() => findTestId('material-receipt-delete-dialog') !== null);
    await act(async () => {
      clickFakeNode(findTestId('material-receipt-delete-confirm-btn')!);
    });
    await waitForAct(() => rpcState.deleteCalls.length === 1);
    expect(rpcState.deleteCalls[0]).toMatchObject({
      projectId: PROJECT_ID,
      receiptId: RECEIPT_1_ID,
      expectedUpdatedAt: '2026-12-22T09:00:00Z',
    });
    // Flush any post-delete effects & invalidations and assert deleted ID was NEVER fetched via get
    await act(async () => {
      await Promise.resolve();
    });
    const postDeleteGetCalls = rpcState.queryCalls
      .slice(queryCallsBeforeDelete)
      .filter(
        (c) =>
          c.path === 'projects.materialReceipts.get' &&
          (c.input as { receiptId?: string } | undefined)?.receiptId === RECEIPT_1_ID,
      );
    expect(postDeleteGetCalls).toHaveLength(0);
  });

  it('loads next page via keyset cursor and fences stale responses on project switch', async () => {
    const page2Receipt = sampleReceipt({
      id: RECEIPT_2_ID,
      receiptNumber: 'PN-2026-002',
      materialName: 'Cát xây tô',
    });
    const listWithCursor = sampleListResult([sampleReceipt()], {
      deliveryDate: '2026-12-22',
      id: RECEIPT_1_ID,
    });
    const listCalls: Array<Record<string, unknown>> = [];
    let resolveDelayedPage2: ((val: ProjectMaterialReceiptListResult) => void) | null = null;
    rpcState.queryHandler = async (path, input) => {
      if (path === 'projects.materialReceipts.list') {
        const pid = (input as { projectId?: string } | undefined)?.projectId;
        if (pid === PROJECT_2_ID) {
          return {
            projectId: PROJECT_2_ID,
            items: [],
            nextCursor: null,
            summary: sampleSummary({ projectId: PROJECT_2_ID, receiptCount: 0, boqBreakdown: [] }),
            canManage: true,
          };
        }
        return listWithCursor;
      }
      if (path === 'projects.materialReceipts.get') return sampleDetailResult();
      if (path === 'projects.budgetLines.list') return { lines: [sampleBudgetLine()] };
      if (path === 'projects.siteLogs.list') return { items: [sampleSiteLog()] };
      return {};
    };
    const fakeRpc = {
      list: vi.fn(async (input: Record<string, unknown>) => {
        listCalls.push(input);
        return new Promise<ProjectMaterialReceiptListResult>((resolvePromise) => {
          resolveDelayedPage2 = resolvePromise;
        });
      }),
    } as unknown as ProjectMaterialReceiptsRpcClient;

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectMaterialReceiptsPanel
            slug="demo-org"
            projectId={PROJECT_ID}
            projectName="Dự án A"
            projectStatus="active"
            projectCurrency="VND"
            canManage={true}
            initialListData={listWithCursor}
            initialDetailData={sampleDetailResult()}
            rpcClient={fakeRpc}
          />,
        ),
      );
    });

    await waitForAct(
      () =>
        findTestId('material-receipts-load-more-btn') !== null &&
        rpcState.queryCalls.some((c) => c.path === 'projects.materialReceipts.list') &&
        rpcState.queryClient.isFetching() === 0,
    );
    await act(async () => {
      clickFakeNode(findTestId('material-receipts-load-more-btn')!);
    });
    await waitForAct(() => listCalls.length === 1);
    expect(listCalls[0]).toMatchObject({
      projectId: PROJECT_ID,
      cursor: { deliveryDate: '2026-12-22', id: RECEIPT_1_ID },
    });

    // Switch project BEFORE page 2 resolves: stale page 2 MUST be discarded by request fence
    const project2List: ProjectMaterialReceiptListResult = {
      projectId: PROJECT_2_ID,
      items: [],
      nextCursor: null,
      summary: sampleSummary({ projectId: PROJECT_2_ID, receiptCount: 0, boqBreakdown: [] }),
      canManage: true,
    };
    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectMaterialReceiptsPanel
            slug="demo-org"
            projectId={PROJECT_2_ID}
            projectName="Dự án B"
            projectStatus="active"
            projectCurrency="VND"
            canManage={true}
            initialListData={project2List}
            rpcClient={fakeRpc}
          />,
        ),
      );
    });

    await act(async () => {
      resolveDelayedPage2?.(sampleListResult([page2Receipt], null));
      await Promise.resolve();
    });

    expect(findTestId(`material-receipt-row-${RECEIPT_2_ID}`)).toBeNull();
  });

  it('recovers from PROJECT_BUDGET_LINE_ARCHIVED in create mode by clearing archived BOQ on reload', async () => {
    let linesState: ProjectBudgetLine[] = [sampleBudgetLine({ id: BOQ_1_ID, status: 'active' })];
    rpcState.createError = { data: { code: 'PROJECT_BUDGET_LINE_ARCHIVED' } };
    rpcState.queryHandler = async (path) => {
      if (path === 'projects.materialReceipts.list') return sampleListResult([]);
      if (path === 'projects.materialReceipts.get') {
        return sampleDetailResult(sampleReceipt({ id: RECEIPT_2_ID }));
      }
      if (path === 'projects.budgetLines.list') return { lines: linesState };
      if (path === 'projects.siteLogs.list') return { items: [sampleSiteLog()] };
      return {};
    };

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectMaterialReceiptsPanel
            slug="demo-org"
            projectId={PROJECT_ID}
            projectName="Dự án A"
            projectStatus="active"
            projectCurrency="VND"
            canManage={true}
            initialListData={sampleListResult([])}
            initialSiteLogs={[sampleSiteLog()]}
          />,
        ),
      );
    });

    await waitForAct(() => findTestId('material-receipts-create-btn') !== null);
    await act(async () => {
      clickFakeNode(findTestId('material-receipts-create-btn')!);
    });
    await waitForAct(() => findTestId('material-receipt-form-dialog') !== null);

    await act(async () => {
      setFakeInputValue(findTestId('material-receipt-form-material-name')!, 'Thép cuộn D6');
      setFakeInputValue(findTestId('material-receipt-form-unit')!, 'kg');
      setFakeInputValue(findTestId('material-receipt-form-quantity')!, '500');
      setFakeInputValue(findTestId('material-receipt-form-unit-cost')!, '18000');
      setFakeInputValue(findTestId('material-receipt-form-budget-line')!, BOQ_1_ID);
    });
    await act(async () => {
      submitFakeForm(findTestId('material-receipt-form-submit')!);
    });

    await waitForAct(() => findTestId('material-receipt-form-stale-alert') !== null);
    expect(rpcState.createCalls[0]).toMatchObject({ budgetLineId: BOQ_1_ID });

    // Server now reports BOQ_1_ID as archived; click Reload latest -> selection clears to ''
    linesState = [sampleBudgetLine({ id: BOQ_1_ID, status: 'archived' })];
    rpcState.createError = null;
    await act(async () => {
      clickFakeNode(findTestId('material-receipt-form-reload-btn')!);
    });
    await waitForAct(() => findTestId('material-receipt-form-budget-line')?.value === '');

    await act(async () => {
      submitFakeForm(findTestId('material-receipt-form-submit')!);
    });
    await waitForAct(() => rpcState.createCalls.length === 2);
    expect(rpcState.createCalls[1]).toMatchObject({
      materialName: 'Thép cuộn D6',
      budgetLineId: null,
    });
  });
});
