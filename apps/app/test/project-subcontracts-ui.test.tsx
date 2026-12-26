// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 40B Slice 2 (#12436): SSR & mounted fake-DOM UI tests for ProjectSubcontractsPanel:
//   - Non-manager RBAC guard (renders restricted alert, issues 0 RPC calls)
//   - Archived project read-only banner (hides all mutation controls)
//   - Unsupported currency (EUR) read-only warning
//   - 6-KPI strip + Wave 40B Slice 3 advisorSlot directly below KPI strip (function & ReactNode)
//   - Keyset Load More pagination & stale request fencing on project switch
//   - Create work package & create certificate dialogs with live decimal.js preview
//   - Human-approved Decide Certificate dialog: over-contract warning + required allowOverContract
//     checkbox, recordExpense disabled when netPayable === 0, optimistic concurrency 409 stale reload
//   - Locked badges on approved certificates & hidden delete button when approvedCertCount > 0.
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  ProjectBudgetLine,
  ProjectSiteLogItem,
  ProjectSubcontractCertItem,
  ProjectSubcontractDetail,
  ProjectSubcontractItem,
  ProjectSubcontractListResult,
  ProjectSubcontractSummary,
} from '@ludy/kernel-contract';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import type { ProjectSubcontractsRpcClient } from '../src/lib/project-subcontracts.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const rpcState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  queryCalls: [] as Array<{ path: string; input: unknown }>,
  createCalls: [] as Array<Record<string, unknown>>,
  updateCalls: [] as Array<Record<string, unknown>>,
  deleteCalls: [] as Array<Record<string, unknown>>,
  createCertCalls: [] as Array<Record<string, unknown>>,
  updateCertCalls: [] as Array<Record<string, unknown>>,
  decideCertCalls: [] as Array<Record<string, unknown>>,
  deleteCertCalls: [] as Array<Record<string, unknown>>,
  toastCalls: [] as Array<{ message: unknown; kind: string | undefined }>,
  decideError: null as unknown,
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
                if (fullPath === 'projects.subcontracts.create') {
                  rpcState.createCalls.push(input);
                  const created = sampleSubcontract({
                    id: SUB_2_ID,
                    code: String(input.code ?? 'SC-002'),
                    title: String(input.title ?? 'Gói mới'),
                    vendorName: String(input.vendorName ?? 'Nhà thầu mới'),
                    contractAmount: String(input.contractAmount ?? '20000000.00'),
                  });
                  return { subcontract: created, summary: sampleSummary() };
                }
                if (fullPath === 'projects.subcontracts.update') {
                  rpcState.updateCalls.push(input);
                  return { subcontract: sampleSubcontract(), summary: sampleSummary() };
                }
                if (fullPath === 'projects.subcontracts.delete') {
                  rpcState.deleteCalls.push(input);
                  return {
                    projectId: String(input.projectId ?? PROJECT_ID),
                    subcontractId: String(input.subcontractId ?? SUB_1_ID),
                    deleted: true,
                    summary: sampleSummary({ subcontractCount: 0 }),
                  };
                }
                if (fullPath === 'projects.subcontracts.createCert') {
                  rpcState.createCertCalls.push(input);
                  return {
                    cert: sampleCert({ id: CERT_2_ID, certNo: 2 }),
                    subcontract: sampleSubcontract(),
                    summary: sampleSummary(),
                  };
                }
                if (fullPath === 'projects.subcontracts.updateCert') {
                  rpcState.updateCertCalls.push(input);
                  return {
                    cert: sampleCert(),
                    subcontract: sampleSubcontract(),
                    summary: sampleSummary(),
                  };
                }
                if (fullPath === 'projects.subcontracts.decideCert') {
                  rpcState.decideCertCalls.push(input);
                  if (rpcState.decideError) throw rpcState.decideError;
                  const approved = input.decision === 'approve';
                  return {
                    cert: sampleCert({
                      status: approved ? 'approved' : 'rejected',
                      expenseId: approved && input.recordExpense ? EXPENSE_ID : null,
                    }),
                    subcontract: sampleSubcontract({
                      approvedCertCount: approved ? 1 : 0,
                    }),
                    summary: sampleSummary(),
                    expenseId: approved && input.recordExpense ? EXPENSE_ID : null,
                    marginSummary: null,
                  };
                }
                if (fullPath === 'projects.subcontracts.deleteCert') {
                  rpcState.deleteCertCalls.push(input);
                  return {
                    projectId: String(input.projectId ?? PROJECT_ID),
                    subcontractId: String(input.subcontractId ?? SUB_1_ID),
                    certId: String(input.certId ?? CERT_1_ID),
                    deleted: true,
                    subcontract: sampleSubcontract(),
                    summary: sampleSummary(),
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
      err instanceof Error ? err.message : 'Unexpected subcontract error',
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

const { ProjectSubcontractsPanel } = await import(
  '../src/components/projects/project-subcontracts-panel.tsx'
);

const PROJECT_ID = '01900000-0000-7000-8000-000000040b01';
const PROJECT_2_ID = '01900000-0000-7000-8000-000000040b02';
const SUB_1_ID = '01900000-0000-7000-8000-000000040b11';
const SUB_2_ID = '01900000-0000-7000-8000-000000040b12';
const CERT_1_ID = '01900000-0000-7000-8000-000000040b21';
const CERT_2_ID = '01900000-0000-7000-8000-000000040b22';
const BOQ_1_ID = '01900000-0000-7000-8000-000000040b31';
const LOG_1_ID = '01900000-0000-7000-8000-000000040b41';
const USER_1_ID = '01900000-0000-7000-8000-000000040b51';
const EXPENSE_ID = '01900000-0000-7000-8000-000000040b99';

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

function sampleSummary(overrides: Partial<ProjectSubcontractSummary> = {}): ProjectSubcontractSummary {
  return {
    projectId: PROJECT_ID,
    subcontractCount: 1,
    activeCount: 1,
    completedCount: 0,
    totalContracted: '50000000.00',
    totalCertified: '30000000.00',
    totalRetentionHeld: '1500000.00',
    totalNetPayable: '28500000.00',
    totalRemaining: '20000000.00',
    pendingCertCount: 1,
    currency: 'VND',
    ...overrides,
  };
}

function sampleSubcontract(overrides: Partial<ProjectSubcontractItem> = {}): ProjectSubcontractItem {
  return {
    id: SUB_1_ID,
    projectId: PROJECT_ID,
    budgetLineId: BOQ_1_ID,
    budgetLineCode: 'MEP-01',
    budgetLineName: 'Hạng mục Cơ Điện tầng 1',
    code: 'SC-001',
    vendorName: 'Công ty Cơ Điện Hoàng Long',
    vendorContact: '0909123456',
    title: 'Thi công hệ thống M&E tầng 1',
    scopeSummary: 'Lắp đặt tủ điện và hệ thống đèn chiếu sáng.',
    contractAmount: '50000000.00',
    currency: 'VND',
    retentionPercent: '5.00',
    startDate: '2026-12-01',
    dueDate: '2026-12-31',
    status: 'active',
    cumulativeCertified: '30000000.00',
    cumulativeRetentionHeld: '1500000.00',
    cumulativeNetPayable: '28500000.00',
    remainingBalance: '20000000.00',
    certifiedPercent: '60.00',
    certCount: 2,
    approvedCertCount: 0,
    pendingCertCount: 1,
    createdBy: USER_1_ID,
    createdByName: 'Kỹ sư Minh',
    createdAt: '2026-12-20T08:00:00Z',
    updatedAt: '2026-12-20T09:00:00Z',
    ...overrides,
  };
}

function sampleCert(overrides: Partial<ProjectSubcontractCertItem> = {}): ProjectSubcontractCertItem {
  return {
    id: CERT_1_ID,
    projectId: PROJECT_ID,
    subcontractId: SUB_1_ID,
    certNo: 1,
    periodFrom: '2026-12-01',
    periodTo: '2026-12-15',
    siteLogId: LOG_1_ID,
    siteLogDate: '2026-12-15',
    siteLogTitle: 'Nghiệm thu kéo dây tầng 1',
    siteLogPhotoCount: 3,
    claimedAmount: '25000000.00',
    certifiedAmount: '25000000.00',
    retentionHeld: '1250000.00',
    netPayable: '23750000.00',
    currency: 'VND',
    workSummary: 'Hoàn thiện kéo dây và kiểm tra thông mạch.',
    inspectionNotes: 'Đạt yêu cầu kỹ thuật.',
    status: 'submitted',
    approvedBy: null,
    approvedByName: null,
    approvedAt: null,
    expenseId: null,
    createdBy: USER_1_ID,
    createdByName: 'Kỹ sư Minh',
    createdAt: '2026-12-21T08:00:00Z',
    updatedAt: '2026-12-21T09:00:00Z',
    ...overrides,
  };
}

function sampleBudgetLine(): ProjectBudgetLine {
  return {
    id: BOQ_1_ID,
    projectId: PROJECT_ID,
    code: 'MEP-01',
    name: 'Hạng mục Cơ Điện tầng 1',
    category: 'subcontractor',
    unit: null,
    plannedQuantity: null,
    plannedUnitRate: null,
    plannedAmount: '120000000.0000',
    revisedAmount: '120000000.0000',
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
  };
}

function sampleSiteLog(): ProjectSiteLogItem {
  return {
    id: LOG_1_ID,
    projectId: PROJECT_ID,
    logDate: '2026-12-15',
    title: 'Nghiệm thu kéo dây tầng 1',
    summary: 'Đã kéo dây hoàn tất.',
    workCompleted: 'Tầng 1',
    blockers: '',
    safetyNotes: '',
    weather: 'sunny',
    crewCount: 6,
    status: 'published',
    portalVisible: true,
    publishedAt: '2026-12-15T17:00:00Z',
    photos: [],
    createdBy: USER_1_ID,
    createdByName: 'Kỹ sư Minh',
    createdAt: '2026-12-15T08:00:00Z',
    updatedAt: '2026-12-15T17:00:00Z',
  };
}

function sampleListResult(
  items: ProjectSubcontractItem[] = [sampleSubcontract()],
  nextCursor: ProjectSubcontractListResult['nextCursor'] = null,
): ProjectSubcontractListResult {
  return {
    projectId: PROJECT_ID,
    items,
    nextCursor,
    summary: sampleSummary(),
    canManage: true,
  };
}

function sampleDetailResult(
  subcontract: ProjectSubcontractItem = sampleSubcontract(),
  certs: ProjectSubcontractCertItem[] = [sampleCert()],
): ProjectSubcontractDetail {
  return {
    subcontract,
    certs,
    budgetLine: {
      id: BOQ_1_ID,
      code: 'MEP-01',
      name: 'Hạng mục Cơ Điện tầng 1',
      category: 'subcontractor',
      revisedAmount: '120000000.00',
      currency: 'VND',
      status: 'active',
    },
    canManage: true,
  };
}

describe('ProjectSubcontractsPanel SSR & RBAC rendering', () => {
  beforeEach(() => {
    rpcState.queryClient.clear();
    rpcState.queryCalls = [];
    rpcState.createCalls = [];
    rpcState.updateCalls = [];
    rpcState.deleteCalls = [];
    rpcState.createCertCalls = [];
    rpcState.updateCertCalls = [];
    rpcState.decideCertCalls = [];
    rpcState.deleteCertCalls = [];
    rpcState.toastCalls = [];
    rpcState.decideError = null;
    rpcState.queryHandler = null;
  });

  it('blocks non-managers cleanly without issuing RPC queries', () => {
    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectSubcontractsPanel
          slug="demo-org"
          projectId={PROJECT_ID}
          projectName="Dự án A"
          projectStatus="active"
          projectCurrency="VND"
          canManage={false}
        />,
      ),
    );
    expect(html).toContain('data-testid="project-subcontracts-restricted"');
    expect(html).not.toContain('data-testid="project-subcontracts-panel"');
    expect(rpcState.queryCalls).toHaveLength(0);
  });

  it('renders 6-KPI strip, advisorSlot below KPI strip, BOQ badge, and site-log evidence pill', () => {
    const seenContexts: Array<{ projectId: string; hasSummary: boolean; hasSelected: boolean }> = [];
    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectSubcontractsPanel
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
          advisorSlot={(ctx) => {
            seenContexts.push({
              projectId: ctx.projectId,
              hasSummary: ctx.summary !== null,
              hasSelected: ctx.selectedSubcontract !== null,
            });
            return <div data-testid="vy-subcontract-advisor">Advisor ready</div>;
          }}
        />,
      ),
    );

    expect(html).toContain('data-testid="project-subcontracts-panel"');
    expect(html).toContain('data-testid="subcontracts-kpi-strip"');
    expect(html).toContain('data-testid="subcontracts-advisor-slot"');
    expect(html).toContain('data-testid="vy-subcontract-advisor"');
    expect(html.indexOf('data-testid="subcontracts-kpi-strip"')).toBeLessThan(
      html.indexOf('data-testid="subcontracts-advisor-slot"'),
    );
    expect(seenContexts).toEqual([{ projectId: PROJECT_ID, hasSummary: true, hasSelected: true }]);
    expect(html).toContain('data-testid="subcontract-detail-boq-badge"');
    expect(html).toContain(`data-testid="cert-site-log-pill-${CERT_1_ID}"`);
  });

  it('renders archived projects read-only with banner and zero mutation controls', () => {
    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectSubcontractsPanel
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
    expect(html).toContain('data-testid="subcontracts-archived-banner"');
    expect(html).not.toContain('data-testid="subcontracts-create-btn"');
    expect(html).not.toContain('data-testid="subcontract-edit-btn"');
    expect(html).not.toContain('data-testid="subcontract-delete-btn"');
    expect(html).not.toContain('data-testid="subcontract-add-cert-btn"');
    expect(html).not.toContain(`data-testid="cert-decide-btn-${CERT_1_ID}"`);
    expect(html).not.toContain(`data-testid="cert-edit-btn-${CERT_1_ID}"`);
    expect(html).not.toContain(`data-testid="cert-delete-btn-${CERT_1_ID}"`);
  });

  it('renders unsupported currency banner for EUR and hides delete on packages with approved certs', () => {
    const approvedSub = sampleSubcontract({ approvedCertCount: 1 });
    const approvedCert = sampleCert({ status: 'approved', expenseId: EXPENSE_ID });
    const html = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectSubcontractsPanel
          slug="demo-org"
          projectId={PROJECT_ID}
          projectName="Euro Project"
          projectStatus="active"
          projectCurrency="EUR"
          canManage={true}
          initialListData={sampleListResult([approvedSub])}
          initialDetailData={sampleDetailResult(approvedSub, [approvedCert])}
        />,
      ),
    );
    expect(html).toContain('data-testid="subcontracts-unsupported-currency-banner"');
    expect(html).not.toContain('data-testid="subcontracts-create-btn"');
    expect(html).not.toContain('data-testid="subcontract-delete-btn"');
    expect(html).toContain(`data-testid="cert-locked-badge-${CERT_1_ID}"`);
    expect(html).toContain(`data-testid="cert-expense-badge-${CERT_1_ID}"`);
    expect(html).not.toContain(`data-testid="cert-edit-btn-${CERT_1_ID}"`);
    expect(html).not.toContain(`data-testid="cert-decide-btn-${CERT_1_ID}"`);
    expect(html).not.toContain(`data-testid="cert-delete-btn-${CERT_1_ID}"`);
  });
});

describe('ProjectSubcontractsPanel interactive mounted flows', () => {
  let dom: ReturnType<typeof createScopedDomHarness>;
  let container: FakeDomNode;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    rpcState.queryClient.clear();
    rpcState.queryCalls = [];
    rpcState.createCalls = [];
    rpcState.updateCalls = [];
    rpcState.deleteCalls = [];
    rpcState.createCertCalls = [];
    rpcState.updateCertCalls = [];
    rpcState.decideCertCalls = [];
    rpcState.deleteCertCalls = [];
    rpcState.toastCalls = [];
    rpcState.decideError = null;
    rpcState.queryHandler = async (path) => {
      if (path === 'projects.subcontracts.list') return sampleListResult();
      if (path === 'projects.subcontracts.get') return sampleDetailResult();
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

  it('enforces over-contract warning + allowOverContract checkbox and passes expectedUpdatedAt tokens', async () => {
    // Subcontract contractAmount=50M, cumulativeCertified=30M; cert #1 certified=25M -> projected 55M > 50M!
    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectSubcontractsPanel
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
    });

    await waitForAct(() => findTestId(`cert-decide-btn-${CERT_1_ID}`) !== null);
    await act(async () => {
      clickFakeNode(findTestId(`cert-decide-btn-${CERT_1_ID}`)!);
    });

    await waitForAct(() => findTestId('subcontract-cert-decide-dialog') !== null);
    expect(findTestId('cert-decide-over-contract-warning')).not.toBeNull();

    // Submit button must be disabled while over-contract checkbox is unchecked
    const submitBtn = findTestId('cert-decide-submit')!;
    expect(submitBtn.disabled).toBe(true);

    // Check explicit over-contract override checkbox
    await act(async () => {
      clickFakeNode(findTestId('cert-decide-allow-over-contract')!);
    });
    expect(findTestId('cert-decide-submit')!.disabled).toBe(false);

    // Approve certificate
    await act(async () => {
      submitFakeForm(findTestId('cert-decide-submit')!);
    });

    await waitForAct(() => rpcState.decideCertCalls.length === 1);
    expect(rpcState.decideCertCalls[0]).toMatchObject({
      projectId: PROJECT_ID,
      subcontractId: SUB_1_ID,
      certId: CERT_1_ID,
      decision: 'approve',
      allowOverContract: true,
      recordExpense: true,
      expectedUpdatedAt: '2026-12-21T09:00:00Z',
      expectedSubcontractUpdatedAt: '2026-12-20T09:00:00Z',
    });
  });

  it('preserves chosen Reject decision and notes across background subcontract.updatedAt refetch in Decide dialog', async () => {
    const initialSub = sampleSubcontract({ updatedAt: '2026-12-20T09:00:00Z' });
    const refetchedSub = sampleSubcontract({ updatedAt: '2026-12-20T10:30:00Z' });
    const cert = sampleCert();
    let currentSub = initialSub;
    rpcState.queryHandler = async (path) => {
      if (path === 'projects.subcontracts.list') return sampleListResult([currentSub]);
      if (path === 'projects.subcontracts.get') return sampleDetailResult(currentSub, [cert]);
      if (path === 'projects.budgetLines.list') return { lines: [sampleBudgetLine()] };
      if (path === 'projects.siteLogs.list') return { items: [sampleSiteLog()] };
      return {};
    };

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectSubcontractsPanel
            slug="demo-org"
            projectId={PROJECT_ID}
            projectName="Dự án A"
            projectStatus="active"
            projectCurrency="VND"
            canManage={true}
            initialListData={sampleListResult([initialSub])}
            initialDetailData={sampleDetailResult(initialSub, [cert])}
            initialBudgetLines={[sampleBudgetLine()]}
            initialSiteLogs={[sampleSiteLog()]}
          />,
        ),
      );
    });

    await waitForAct(
      () =>
        findTestId(`cert-decide-btn-${CERT_1_ID}`) !== null &&
        rpcState.queryCalls.some((c) => c.path === 'projects.subcontracts.get') &&
        rpcState.queryClient.isFetching() === 0,
    );
    await act(async () => {
      clickFakeNode(findTestId(`cert-decide-btn-${CERT_1_ID}`)!);
    });
    await waitForAct(() => findTestId('subcontract-cert-decide-dialog') !== null);

    // Manager chooses Reject and enters notes
    await act(async () => {
      clickFakeNode(findTestId('cert-decide-mode-reject')!);
      setFakeInputValue(findTestId('cert-decide-notes')!, 'Thiếu ảnh nghiệm thu hiện trường');
    });

    // Simulate background refetch updating subcontract.updatedAt while dialog is open
    currentSub = refetchedSub;
    await act(async () => {
      rpcState.queryClient.setQueryData(
        ['orpc', 'projects', 'subcontracts', 'get', { projectId: PROJECT_ID, subcontractId: SUB_1_ID }],
        sampleDetailResult(refetchedSub, [cert]),
      );
    });

    // Submit must still send decision: 'reject' with manager's notes and original snapshot token!
    await act(async () => {
      submitFakeForm(findTestId('cert-decide-submit')!);
    });
    await waitForAct(() => rpcState.decideCertCalls.length === 1);
    expect(rpcState.decideCertCalls[0]).toMatchObject({
      decision: 'reject',
      recordExpense: false,
      inspectionNotes: 'Thiếu ảnh nghiệm thu hiện trường',
      expectedSubcontractUpdatedAt: '2026-12-20T09:00:00Z',
    });
  });

  it('disables recordExpense when netPayable === 0 and surfaces 409 stale reload alert', async () => {
    const zeroNetCert = sampleCert({
      claimedAmount: '10000000.00',
      certifiedAmount: '10000000.00',
      retentionHeld: '10000000.00',
      netPayable: '0.00',
    });
    const underCapSub = sampleSubcontract({
      cumulativeCertified: '10000000.00',
      remainingBalance: '40000000.00',
    });
    rpcState.decideError = { data: { code: 'PROJECT_SUBCONTRACT_CERT_STALE' } };
    rpcState.queryHandler = async (path) => {
      if (path === 'projects.subcontracts.list') return sampleListResult([underCapSub]);
      if (path === 'projects.subcontracts.get') return sampleDetailResult(underCapSub, [zeroNetCert]);
      if (path === 'projects.budgetLines.list') return { lines: [sampleBudgetLine()] };
      if (path === 'projects.siteLogs.list') return { items: [sampleSiteLog()] };
      return {};
    };

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectSubcontractsPanel
            slug="demo-org"
            projectId={PROJECT_ID}
            projectName="Dự án A"
            projectStatus="active"
            projectCurrency="VND"
            canManage={true}
            initialListData={sampleListResult([underCapSub])}
            initialDetailData={sampleDetailResult(underCapSub, [zeroNetCert])}
            initialBudgetLines={[sampleBudgetLine()]}
            initialSiteLogs={[sampleSiteLog()]}
          />,
        ),
      );
    });

    await waitForAct(() => findTestId(`cert-decide-btn-${CERT_1_ID}`) !== null);
    await act(async () => {
      clickFakeNode(findTestId(`cert-decide-btn-${CERT_1_ID}`)!);
    });

    await waitForAct(() => findTestId('subcontract-cert-decide-dialog') !== null);
    expect(findTestId('cert-decide-record-expense')!.disabled).toBe(true);
    expect(findTestId('cert-decide-zero-net-hint')).not.toBeNull();

    await act(async () => {
      submitFakeForm(findTestId('cert-decide-submit')!);
    });

    await waitForAct(() => findTestId('cert-decide-stale-alert') !== null);
    expect(rpcState.decideCertCalls[0]).toMatchObject({
      recordExpense: false,
    });
    expect(findTestId('cert-decide-reload-btn')).not.toBeNull();
  });

  it('loads next page via keyset cursor and fences stale responses on project switch', async () => {
    const page2Sub = sampleSubcontract({
      id: SUB_2_ID,
      code: 'SC-002',
      title: 'Gói thầu sơn nước tầng 2',
    });
    const listWithCursor = sampleListResult([sampleSubcontract()], {
      updatedAt: '2026-12-20T09:00:00Z',
      id: SUB_1_ID,
    });
    const listCalls: Array<Record<string, unknown>> = [];
    let resolveDelayedPage2: ((val: ProjectSubcontractListResult) => void) | null = null;
    rpcState.queryHandler = async (path, input) => {
      if (path === 'projects.subcontracts.list') {
        const pid = (input as { projectId?: string } | undefined)?.projectId;
        if (pid === PROJECT_2_ID) {
          return {
            projectId: PROJECT_2_ID,
            items: [],
            nextCursor: null,
            summary: sampleSummary({ projectId: PROJECT_2_ID, subcontractCount: 0 }),
            canManage: true,
          };
        }
        return listWithCursor;
      }
      if (path === 'projects.subcontracts.get') return sampleDetailResult();
      if (path === 'projects.budgetLines.list') return { lines: [sampleBudgetLine()] };
      if (path === 'projects.siteLogs.list') return { items: [sampleSiteLog()] };
      return {};
    };
    const fakeRpc = {
      list: vi.fn(async (input: Record<string, unknown>) => {
        listCalls.push(input);
        return new Promise<ProjectSubcontractListResult>((resolvePromise) => {
          resolveDelayedPage2 = resolvePromise;
        });
      }),
    } as unknown as ProjectSubcontractsRpcClient;

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectSubcontractsPanel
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
        findTestId('subcontracts-load-more-btn') !== null &&
        rpcState.queryCalls.some((c) => c.path === 'projects.subcontracts.list') &&
        rpcState.queryClient.isFetching() === 0,
    );
    await act(async () => {
      clickFakeNode(findTestId('subcontracts-load-more-btn')!);
    });
    await waitForAct(() => listCalls.length === 1);
    expect(listCalls[0]).toMatchObject({
      projectId: PROJECT_ID,
      cursor: { updatedAt: '2026-12-20T09:00:00Z', id: SUB_1_ID },
    });

    // Switch project BEFORE page 2 resolves: stale page 2 MUST be discarded by request fence!
    const project2List: ProjectSubcontractListResult = {
      projectId: PROJECT_2_ID,
      items: [],
      nextCursor: null,
      summary: sampleSummary({ projectId: PROJECT_2_ID, subcontractCount: 0 }),
      canManage: true,
    };
    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectSubcontractsPanel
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
      resolveDelayedPage2?.({
        projectId: PROJECT_ID,
        items: [page2Sub],
        nextCursor: null,
        summary: sampleSummary(),
        canManage: true,
      });
    });

    // Stale page2Sub from PROJECT_ID must NEVER leak into PROJECT_2_ID!
    expect(findTestId(`subcontract-row-${SUB_2_ID}`)).toBeNull();
  });

  it('submits create package form with normalized decimal values', async () => {
    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectSubcontractsPanel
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
    });

    await waitForAct(() => findTestId('subcontracts-create-btn') !== null);
    await act(async () => {
      clickFakeNode(findTestId('subcontracts-create-btn')!);
    });
    await waitForAct(() => findTestId('subcontract-form-dialog') !== null);

    await act(async () => {
      setFakeInputValue(findTestId('subcontract-form-code')!, 'SC-009');
      setFakeInputValue(findTestId('subcontract-form-vendor-name')!, 'Nhà thầu Sơn Đại Việt');
      setFakeInputValue(findTestId('subcontract-form-title')!, 'Sơn bả toàn bộ khối nhà A');
      setFakeInputValue(findTestId('subcontract-form-amount')!, '35000000');
      setFakeInputValue(findTestId('subcontract-form-retention')!, '5');
    });

    await act(async () => {
      submitFakeForm(findTestId('subcontract-form-submit')!);
    });

    await waitForAct(() => rpcState.createCalls.length === 1);
    expect(rpcState.createCalls[0]).toMatchObject({
      projectId: PROJECT_ID,
      code: 'SC-009',
      vendorName: 'Nhà thầu Sơn Đại Việt',
      title: 'Sơn bả toàn bộ khối nhà A',
      contractAmount: '35000000.00',
      retentionPercent: '5.00',
      currency: 'VND',
      status: 'active',
    });
  });

  it('preserves a page-2 package selection across cert mutation reloadAll() without jumping to page 1', async () => {
    const page2Sub = sampleSubcontract({
      id: SUB_2_ID,
      code: 'SC-002',
      title: 'Gói thầu sơn nước tầng 2',
      cumulativeCertified: '0.00',
      remainingBalance: '50000000.00',
    });
    const page2Cert = sampleCert({
      id: CERT_2_ID,
      subcontractId: SUB_2_ID,
      certNo: 1,
      claimedAmount: '10000000.00',
      certifiedAmount: '10000000.00',
      retentionHeld: '500000.00',
      netPayable: '9500000.00',
    });
    const listWithCursor = sampleListResult([sampleSubcontract()], {
      updatedAt: '2026-12-20T09:00:00Z',
      id: SUB_1_ID,
    });
    rpcState.queryHandler = async (path, input) => {
      if (path === 'projects.subcontracts.list') return listWithCursor;
      if (path === 'projects.subcontracts.get') {
        const subId = (input as { subcontractId?: string } | undefined)?.subcontractId;
        if (subId === SUB_2_ID) return sampleDetailResult(page2Sub, [page2Cert]);
        return sampleDetailResult();
      }
      if (path === 'projects.budgetLines.list') return { lines: [sampleBudgetLine()] };
      if (path === 'projects.siteLogs.list') return { items: [sampleSiteLog()] };
      return {};
    };

    const fakeRpc = {
      list: vi.fn(async () => ({
        projectId: PROJECT_ID,
        items: [page2Sub],
        nextCursor: null,
        summary: sampleSummary(),
        canManage: true,
      })),
    } as unknown as ProjectSubcontractsRpcClient;

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectSubcontractsPanel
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

    // Load page 2 and select SUB_2_ID (wait for initial listQuery mount refetch first)
    await waitForAct(
      () =>
        findTestId('subcontracts-load-more-btn') !== null &&
        rpcState.queryCalls.some((c) => c.path === 'projects.subcontracts.list') &&
        rpcState.queryClient.isFetching() === 0,
    );
    await act(async () => {
      clickFakeNode(findTestId('subcontracts-load-more-btn')!);
    });
    await waitForAct(() => findTestId(`subcontract-row-${SUB_2_ID}`) !== null);
    await act(async () => {
      clickFakeNode(findTestId(`subcontract-row-${SUB_2_ID}`)!);
    });
    await waitForAct(() => findTestId(`cert-decide-btn-${CERT_2_ID}`) !== null);
    expect(findTestId('subcontract-detail-title')!.textContent).toContain('Gói thầu sơn nước tầng 2');

    // Approve cert on page-2 package (triggers reloadAll() which clears extraItems)
    await act(async () => {
      clickFakeNode(findTestId(`cert-decide-btn-${CERT_2_ID}`)!);
    });
    await waitForAct(() => findTestId('cert-decide-submit') !== null);
    await act(async () => {
      submitFakeForm(findTestId('cert-decide-submit')!);
    });
    await waitForAct(() => rpcState.decideCertCalls.length === 1);

    // Selection must remain on SUB_2_ID rather than jumping back to SUB_1_ID
    expect(findTestId('subcontract-detail-title')!.textContent).toContain('Gói thầu sơn nước tầng 2');
  });

  it('resets loadMoreBusy when reloadAll() runs while a Load More request is in flight', async () => {
    const listWithCursor = sampleListResult([sampleSubcontract()], {
      updatedAt: '2026-12-20T09:00:00Z',
      id: SUB_1_ID,
    });
    let resolvePendingLoadMore: ((val: ProjectSubcontractListResult) => void) | null = null;
    const fakeRpc = {
      list: vi.fn(
        async () =>
          new Promise<ProjectSubcontractListResult>((resolvePromise) => {
            resolvePendingLoadMore = resolvePromise;
          }),
      ),
    } as unknown as ProjectSubcontractsRpcClient;
    rpcState.queryHandler = async (path) => {
      if (path === 'projects.subcontracts.list') return listWithCursor;
      if (path === 'projects.subcontracts.get') return sampleDetailResult();
      if (path === 'projects.budgetLines.list') return { lines: [sampleBudgetLine()] };
      if (path === 'projects.siteLogs.list') return { items: [sampleSiteLog()] };
      return {};
    };

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectSubcontractsPanel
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
        findTestId('subcontracts-load-more-btn') !== null &&
        rpcState.queryCalls.some((c) => c.path === 'projects.subcontracts.list') &&
        rpcState.queryClient.isFetching() === 0,
    );
    await act(async () => {
      clickFakeNode(findTestId('subcontracts-load-more-btn')!);
    });
    expect(findTestId('subcontracts-load-more-btn')!.disabled).toBe(true);

    // Trigger a mutation that invokes reloadAll() while Load More is still pending
    await act(async () => {
      clickFakeNode(findTestId('subcontracts-create-btn')!);
    });
    await waitForAct(() => findTestId('subcontract-form-dialog') !== null);
    await act(async () => {
      setFakeInputValue(findTestId('subcontract-form-vendor-name')!, 'Nhà thầu B');
      setFakeInputValue(findTestId('subcontract-form-title')!, 'Gói thầu B');
      setFakeInputValue(findTestId('subcontract-form-amount')!, '5.000.000');
      setFakeInputValue(findTestId('subcontract-form-retention')!, '5');
    });
    await act(async () => {
      submitFakeForm(findTestId('subcontract-form-submit')!);
    });
    await waitForAct(() => rpcState.createCalls.length === 1);
    expect(rpcState.createCalls[0]).toMatchObject({ contractAmount: '5000000.00' });

    // Load More button must no longer be stuck disabled
    await waitForAct(() => findTestId('subcontracts-load-more-btn')?.disabled === false);
    expect(findTestId('subcontracts-load-more-btn')!.disabled).toBe(false);

    // Resolving the superseded Load More request afterwards must remain harmless
    await act(async () => {
      resolvePendingLoadMore?.({
        projectId: PROJECT_ID,
        items: [],
        nextCursor: null,
        summary: sampleSummary(),
        canManage: true,
      });
    });
  });

  it('shows a fallback option in Edit Certificate when linked siteLogId is outside the loaded siteLogs list', async () => {
    const olderSiteLogId = '01900000-0000-7000-8000-000000040b88';
    const certWithOlderLog = sampleCert({
      siteLogId: olderSiteLogId,
      siteLogDate: '2026-10-05',
      siteLogTitle: 'Nhật ký nền móng cũ',
      siteLogPhotoCount: 4,
    });
    rpcState.queryHandler = async (path) => {
      if (path === 'projects.subcontracts.list') return sampleListResult();
      if (path === 'projects.subcontracts.get') {
        return sampleDetailResult(sampleSubcontract(), [certWithOlderLog]);
      }
      if (path === 'projects.budgetLines.list') return { lines: [sampleBudgetLine()] };
      if (path === 'projects.siteLogs.list') return { items: [sampleSiteLog()] };
      return {};
    };

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectSubcontractsPanel
            slug="demo-org"
            projectId={PROJECT_ID}
            projectName="Dự án A"
            projectStatus="active"
            projectCurrency="VND"
            canManage={true}
            initialListData={sampleListResult()}
            initialDetailData={sampleDetailResult(sampleSubcontract(), [certWithOlderLog])}
            initialBudgetLines={[sampleBudgetLine()]}
            initialSiteLogs={[sampleSiteLog()]}
          />,
        ),
      );
    });

    await waitForAct(
      () =>
        findTestId(`cert-edit-btn-${CERT_1_ID}`) !== null &&
        rpcState.queryCalls.some((c) => c.path === 'projects.subcontracts.get') &&
        rpcState.queryClient.isFetching() === 0,
    );
    await act(async () => {
      clickFakeNode(findTestId(`cert-edit-btn-${CERT_1_ID}`)!);
    });
    await waitForAct(() => findTestId('subcontract-cert-form-dialog') !== null);

    const selectEl = findTestId('cert-form-site-log')!;
    expect(selectEl.textContent).toContain('Nhật ký nền móng cũ');
    expect(selectEl.textContent).toContain('2026-10-05');
  });
});
