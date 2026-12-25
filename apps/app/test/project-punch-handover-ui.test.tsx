// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 42B Slice 2 (#12776): SSR & mounted fake-DOM UI tests for
// ProjectPunchHandoverPanel and PortalPunchHandoverSection:
// - Reserved Wave 42B Slice 3 `advisorSlot` (`punch-handover-advisor-slot`) empty by default & mountable
// - KPI strip counts & open-critical warning badge
// - Role gating: viewer read-only, non-manager member (no verify/waive/delete or handover mutations), manager full access
// - Archived project banner hides all mutation buttons
// - Handover Mark Ready & Sign-Off open-critical gate: unchecked by default, requires explicit human check
// - Signed handover renders immutable banner and hides edit/markReady/sign/void/delete controls
// - Public Client Portal renders aggregate punchReadiness & ready/signed handovers with zero internal leaks.
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  ProjectHandoverListResult,
  ProjectHandoverView,
  ProjectPortalPublicHandover,
  ProjectPortalPublicPunchReadiness,
  ProjectPunchItemDetail,
  ProjectPunchItemListResult,
  ProjectPunchItemView,
  ProjectPunchListSummary,
} from '@ludy/kernel-contract';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeLocale, catalog } from '../src/i18n/runtime.ts';
import type { ProjectPunchHandoverPanelProps } from '../src/components/projects/project-punch-handover-panel.tsx';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const rpcState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  markReadyCalls: [] as Array<Record<string, unknown>>,
  signCalls: [] as Array<Record<string, unknown>>,
  transitionCalls: [] as Array<Record<string, unknown>>,
  createPunchCalls: [] as Array<Record<string, unknown>>,
  toastCalls: [] as Array<{ message: unknown; kind: string | undefined }>,
  punchListData: null as ProjectPunchItemListResult | null,
  punchDetailData: null as ProjectPunchItemDetail | null,
  handoverListData: null as ProjectHandoverListResult | null,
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
                if (fullPath === 'projects.punchItems.list') {
                  return rpcState.punchListData ?? samplePunchList([]);
                }
                if (fullPath === 'projects.punchItems.get') {
                  const requestedId = String(args?.input?.punchItemId ?? '');
                  const fromList = rpcState.punchListData?.items.find((i) => i.id === requestedId);
                  if (fromList) {
                    return {
                      item: fromList,
                      photos:
                        rpcState.punchDetailData?.item.id === fromList.id
                          ? rpcState.punchDetailData.photos
                          : [],
                      canEdit: rpcState.punchDetailData?.canEdit ?? true,
                      canManage: rpcState.punchDetailData?.canManage ?? true,
                    };
                  }
                  return (
                    rpcState.punchDetailData ?? {
                      item: samplePunchItem(),
                      photos: [],
                      canEdit: true,
                      canManage: true,
                    }
                  );
                }
                if (fullPath === 'projects.handovers.list') {
                  return rpcState.handoverListData ?? sampleHandoverList([]);
                }
                if (fullPath === 'projects.subcontracts.list') {
                  return { items: [] };
                }
                if (fullPath === 'sign.envelope.by_source') {
                  return { envelope: null };
                }
                if (fullPath === 'projects.members.list') {
                  return { members: [] };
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
                if (fullPath === 'projects.handovers.markReady') {
                  rpcState.markReadyCalls.push(input);
                  const targetId = String(input.handoverId ?? HANDOVER_1_ID);
                  const existing = rpcState.handoverListData?.items.find((h) => h.id === targetId);
                  const updated = sampleHandover({
                    ...existing,
                    id: targetId,
                    status: 'ready',
                    openCriticalAcknowledged: Boolean(input.acknowledgeOpenCritical),
                  });
                  if (rpcState.handoverListData) {
                    rpcState.handoverListData = {
                      ...rpcState.handoverListData,
                      items: rpcState.handoverListData.items.map((h) =>
                        h.id === targetId ? updated : h,
                      ),
                    };
                  }
                  return {
                    handover: updated,
                    punchSummary: rpcState.handoverListData?.punchSummary ?? sampleSummary(),
                  };
                }
                if (fullPath === 'projects.handovers.sign') {
                  rpcState.signCalls.push(input);
                  const targetId = String(input.handoverId ?? HANDOVER_1_ID);
                  const existing = rpcState.handoverListData?.items.find((h) => h.id === targetId);
                  const updated = sampleHandover({
                    ...existing,
                    id: targetId,
                    status: 'signed',
                    signedByClientName: String(input.signedByClientName ?? 'Khách hàng'),
                    signedAt: '2026-12-25T05:00:00.000Z',
                  });
                  if (rpcState.handoverListData) {
                    rpcState.handoverListData = {
                      ...rpcState.handoverListData,
                      items: rpcState.handoverListData.items.map((h) =>
                        h.id === targetId ? updated : h,
                      ),
                    };
                  }
                  return {
                    handover: updated,
                    punchSummary: rpcState.handoverListData?.punchSummary ?? sampleSummary(),
                  };
                }
                if (fullPath === 'projects.punchItems.transition') {
                  rpcState.transitionCalls.push(input);
                  const targetId = String(input.punchItemId ?? PUNCH_1_ID);
                  const existing = rpcState.punchListData?.items.find((i) => i.id === targetId);
                  const updated = samplePunchItem({
                    ...existing,
                    id: targetId,
                    status: input.status as ProjectPunchItemView['status'],
                  });
                  if (rpcState.punchListData) {
                    rpcState.punchListData = {
                      ...rpcState.punchListData,
                      items: rpcState.punchListData.items.map((i) =>
                        i.id === targetId ? updated : i,
                      ),
                    };
                  }
                  return {
                    item: updated,
                    summary: rpcState.punchListData?.summary ?? sampleSummary(),
                  };
                }
                if (fullPath === 'projects.punchItems.create') {
                  rpcState.createPunchCalls.push(input);
                  return {
                    item: samplePunchItem({ title: String(input.title ?? 'New') }),
                    summary: rpcState.punchListData?.summary ?? sampleSummary(),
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
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : 'Unexpected error'),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { PortalPunchHandoverSection } = await import(
  '../src/components/projects/portal-punch-handover-section.tsx'
);
const { ProjectPunchHandoverPanel } = await import(
  '../src/components/projects/project-punch-handover-panel.tsx'
);

const PROJECT_ID = '01900000-0000-7000-8000-000000042b01';
const PUNCH_1_ID = '01900000-0000-7000-8000-000000042b11';
const HANDOVER_1_ID = '01900000-0000-7000-8000-000000042b31';
const USER_ID = '01900000-0000-7000-8000-000000042b51';

function sampleSummary(
  overrides: Partial<ProjectPunchListSummary> = {},
): ProjectPunchListSummary {
  return {
    projectId: PROJECT_ID,
    total: 3,
    openCount: 1,
    inProgressCount: 1,
    readyForVerifyCount: 0,
    verifiedCount: 1,
    waivedCount: 0,
    openCriticalCount: 1,
    openMajorCount: 1,
    openMinorCount: 0,
    overdueCount: 0,
    readyForHandover: false,
    ...overrides,
  };
}

function samplePunchItem(
  overrides: Partial<ProjectPunchItemView> = {},
): ProjectPunchItemView {
  return {
    id: PUNCH_1_ID,
    projectId: PROJECT_ID,
    code: 'PL-001',
    title: 'Thấm nước trần khu vệ sinh',
    description: 'Thấm nước quanh hộp kỹ thuật',
    location: 'Tầng 2 - WC',
    severity: 'critical',
    status: 'ready_for_verify',
    assigneeMemberId: USER_ID,
    assigneeMemberName: 'Kỹ sư Minh',
    subcontractId: null,
    subcontractCode: null,
    subcontractTitle: null,
    taskId: null,
    dueDate: '2026-12-30',
    verifiedBy: null,
    verifiedByName: null,
    verifiedAt: null,
    resolutionNote: 'Đã bơm keo chống thấm',
    tainted: false,
    photoCount: 2,
    createdBy: USER_ID,
    createdByName: 'Kỹ sư Minh',
    createdAt: '2026-12-25T02:00:00.000Z',
    updatedAt: '2026-12-25T02:30:00.000Z',
    ...overrides,
  };
}

function sampleHandover(
  overrides: Partial<ProjectHandoverView> = {},
): ProjectHandoverView {
  return {
    id: HANDOVER_1_ID,
    projectId: PROJECT_ID,
    handoverNumber: 'HO-001',
    title: 'Biên bản bàn giao hoàn thiện đợt 1',
    handoverDate: '2026-12-25',
    status: 'draft',
    scopeSummary: 'Bàn giao hệ thống điện nước và hoàn thiện sàn gỗ tầng 2',
    clientName: 'Công ty Minh An',
    clientContact: 'secret-client@example.com',
    signedByClientName: null,
    signedAt: null,
    signEnvelopeId: null,
    portalVisible: true,
    openCriticalAcknowledged: false,
    createdBy: USER_ID,
    createdByName: 'Quản lý Lan',
    createdAt: '2026-12-25T03:00:00.000Z',
    updatedAt: '2026-12-25T03:00:00.000Z',
    ...overrides,
  };
}

function defaultPanelProps(
  overrides: Partial<ProjectPunchHandoverPanelProps> = {},
): ProjectPunchHandoverPanelProps {
  const item = samplePunchItem();
  const summary = sampleSummary();
  const listData: ProjectPunchItemListResult = {
    projectId: PROJECT_ID,
    items: [item],
    summary,
    canManage: overrides.canManage ?? true,
  };
  const detailData: ProjectPunchItemDetail = {
    item,
    photos: [],
    canEdit: (overrides.canWrite ?? true) && (overrides.projectStatus ?? 'active') !== 'archived',
    canManage: (overrides.canManage ?? true) && (overrides.projectStatus ?? 'active') !== 'archived',
  };
  const handoverListData: ProjectHandoverListResult = {
    projectId: PROJECT_ID,
    items: [sampleHandover()],
    punchSummary: summary,
    canManage: overrides.canManage ?? true,
  };
  return {
    slug: 'acme',
    projectId: PROJECT_ID,
    projectName: 'Dự án Nhà phố W42B',
    projectStatus: 'active',
    canWrite: true,
    canManage: true,
    currentUserId: USER_ID,
    initialPunchListData: listData,
    initialPunchDetailData: detailData,
    initialHandoverListData: handoverListData,
    initialSubcontracts: [],
    initialSignEnvelopes: [],
    searchDebounceMs: 0,
    ...overrides,
  };
}

function renderPanelSsr(props: ProjectPunchHandoverPanelProps): string {
  const locale = activeLocale();
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      <QueryClientProvider client={rpcState.queryClient}>
        <ProjectPunchHandoverPanel {...props} />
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

describe('ProjectPunchHandoverPanel SSR & role gating', () => {
  beforeEach(() => {
    rpcState.markReadyCalls.length = 0;
    rpcState.signCalls.length = 0;
    rpcState.transitionCalls.length = 0;
    rpcState.createPunchCalls.length = 0;
    rpcState.toastCalls.length = 0;
    rpcState.queryClient.clear();
  });

  it('mounts reserved advisorSlot cleanly and renders KPI strip with open critical warning', () => {
    const htmlDefault = renderPanelSsr(defaultPanelProps());
    expect(htmlDefault).toContain('data-testid="punch-handover-advisor-slot"');
    expect(htmlDefault).toContain('data-testid="punch-handover-kpi-strip"');
    expect(htmlDefault).toContain('data-testid="punch-kpi-open-critical"');

    const htmlWithSlot = renderPanelSsr(
      defaultPanelProps({
        advisorSlot: ({ punchSummary }) => (
          <div data-testid="vy-slice3-stub">{`Open critical: ${punchSummary?.openCriticalCount}`}</div>
        ),
      }),
    );
    expect(htmlWithSlot).toContain('data-testid="vy-slice3-stub"');
    expect(htmlWithSlot).toContain('Open critical: 1');
  });

  it('enforces viewer read-only, non-manager member limits, and archived project banner', () => {
    // Viewer: cannot create, edit, delete, or transition
    const viewerHtml = renderPanelSsr(
      defaultPanelProps({ canWrite: false, canManage: false }),
    );
    expect(viewerHtml).not.toContain('data-testid="punch-create-btn"');
    expect(viewerHtml).not.toContain('data-testid="handover-create-btn"');
    expect(viewerHtml).not.toContain('data-testid="punch-edit-btn"');
    expect(viewerHtml).not.toContain('data-testid="punch-delete-btn"');
    expect(viewerHtml).not.toContain('data-testid="punch-transition-btn-verified"');

    // Non-manager member on ready_for_verify: can return to in_progress, cannot verify/waive/delete or create handover
    const memberHtml = renderPanelSsr(
      defaultPanelProps({ canWrite: true, canManage: false }),
    );
    expect(memberHtml).toContain('data-testid="punch-create-btn"');
    expect(memberHtml).toContain('data-testid="punch-transition-btn-in_progress"');
    expect(memberHtml).not.toContain('data-testid="punch-transition-btn-verified"');
    expect(memberHtml).not.toContain('data-testid="punch-transition-btn-waived"');
    expect(memberHtml).not.toContain('data-testid="punch-delete-btn"');
    expect(memberHtml).not.toContain('data-testid="handover-create-btn"');

    // Archived project: shows banner and hides all mutation controls
    const archivedHtml = renderPanelSsr(
      defaultPanelProps({ projectStatus: 'archived', canWrite: true, canManage: true }),
    );
    expect(archivedHtml).toContain('data-testid="punch-handover-archived-banner"');
    expect(archivedHtml).not.toContain('data-testid="punch-create-btn"');
    expect(archivedHtml).not.toContain('data-testid="handover-create-btn"');
  });
});

function samplePunchList(
  items: ProjectPunchItemView[],
  summary: ProjectPunchListSummary = sampleSummary(),
  canManage = true,
): ProjectPunchItemListResult {
  return {
    projectId: PROJECT_ID,
    items,
    summary,
    canManage,
  };
}

function sampleHandoverList(
  items: ProjectHandoverView[],
  punchSummary: ProjectPunchListSummary = sampleSummary(),
  canManage = true,
): ProjectHandoverListResult {
  return {
    projectId: PROJECT_ID,
    items,
    punchSummary,
    canManage,
  };
}

describe('ProjectPunchHandoverPanel interactive handover gates & immutability', () => {
  let dom: ReturnType<typeof createScopedDomHarness>;
  let container: FakeDomNode;
  let root: ReturnType<typeof createRoot>;

  async function mountPanel(overrides: Partial<ProjectPunchHandoverPanelProps> = {}) {
    const locale = activeLocale();
    const props = defaultPanelProps(overrides);
    rpcState.punchListData = props.initialPunchListData ?? null;
    rpcState.punchDetailData = props.initialPunchDetailData ?? null;
    rpcState.handoverListData = props.initialHandoverListData ?? null;
    await act(async () => {
      root.render(
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
          <QueryClientProvider client={rpcState.queryClient}>
            <ProjectPunchHandoverPanel {...props} />
          </QueryClientProvider>
        </IntlProvider>,
      );
    });
    return { container };
  }

  beforeEach(() => {
    rpcState.markReadyCalls.length = 0;
    rpcState.signCalls.length = 0;
    rpcState.transitionCalls.length = 0;
    rpcState.createPunchCalls.length = 0;
    rpcState.toastCalls.length = 0;
    rpcState.punchListData = null;
    rpcState.punchDetailData = null;
    rpcState.handoverListData = null;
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

  it('requires unchecked-by-default open-critical confirmation on Mark Ready and Sign-Off, and locks signed handovers', async () => {
    const draftHandover = sampleHandover({ status: 'draft' });
    const readyHandover = sampleHandover({
      id: '01900000-0000-7000-8000-000000042b32',
      handoverNumber: 'HO-002',
      status: 'ready',
    });
    const signedHandover = sampleHandover({
      id: '01900000-0000-7000-8000-000000042b33',
      handoverNumber: 'HO-003',
      status: 'signed',
      signedByClientName: 'Nguyễn Minh Anh',
      signedAt: '2026-12-25T05:00:00.000Z',
    });

    await mountPanel({
      initialHandoverListData: {
        projectId: PROJECT_ID,
        items: [draftHandover, readyHandover, signedHandover],
        punchSummary: sampleSummary({ openCriticalCount: 2 }),
        canManage: true,
      },
    });

    // Switch to Handovers sub-workspace
    const handoversTab = findByTestId(container, 'punch-handover-tab-handovers')!;
    await act(async () => {
      clickNode(handoversTab);
    });
    await waitForAct(() => findByTestId(container, 'handover-mark-ready-btn') !== null);

    // 1) Draft handover -> Mark Ready with openCriticalCount=2
    const markReadyBtn = findByTestId(container, 'handover-mark-ready-btn')!;
    await act(async () => {
      clickNode(markReadyBtn);
    });
    await waitForAct(() => findByTestId(container, 'handover-mark-ready-dialog') !== null);

    const markReadyAck = findByTestId(container, 'handover-mark-ready-ack-checkbox')!;
    const markReadySubmit = findByTestId(container, 'handover-mark-ready-submit')!;
    expect(markReadyAck.getAttribute('aria-checked')).toBe('false');
    expect(markReadySubmit.disabled).toBe(true);

    await act(async () => {
      clickNode(markReadyAck);
    });
    expect(markReadyAck.getAttribute('aria-checked')).toBe('true');
    expect(markReadySubmit.disabled).toBe(false);

    await act(async () => {
      submitDialogForm(container, 'handover-mark-ready-dialog');
    });
    await waitForAct(() => rpcState.markReadyCalls.length === 1);
    expect(rpcState.markReadyCalls).toHaveLength(1);
    expect(rpcState.markReadyCalls[0]?.acknowledgeOpenCritical).toBe(true);

    // 2) Ready handover -> Sign-Off requires fresh unchecked confirmation + client name
    const readyListItem = findByTestId(container, `handover-list-item-${readyHandover.id}`)!;
    await act(async () => {
      clickNode(readyListItem);
    });
    await waitForAct(() => findByTestId(container, 'handover-sign-btn') !== null);

    const signBtn = findByTestId(container, 'handover-sign-btn')!;
    await act(async () => {
      clickNode(signBtn);
    });
    await waitForAct(() => findByTestId(container, 'handover-sign-dialog') !== null);

    const signAck = findByTestId(container, 'handover-sign-ack-checkbox')!;
    const signSubmit = findByTestId(container, 'handover-sign-submit')!;
    expect(signAck.getAttribute('aria-checked')).toBe('false');
    expect(signSubmit.disabled).toBe(true);

    const signerInput = findByTestId(container, 'handover-sign-client-name')!;
    await act(async () => {
      setFakeInputValue(signerInput, 'Trần Văn Hùng');
      clickNode(signAck);
    });
    expect(signSubmit.disabled).toBe(false);

    await act(async () => {
      submitDialogForm(container, 'handover-sign-dialog');
    });
    await waitForAct(() => rpcState.signCalls.length === 1);
    expect(rpcState.signCalls).toHaveLength(1);
    expect(rpcState.signCalls[0]).toMatchObject({
      signedByClientName: 'Trần Văn Hùng',
      acknowledgeOpenCritical: true,
    });

    // 3) Signed handover renders immutable banner & zero mutation controls
    const signedListItem = findByTestId(container, `handover-list-item-${signedHandover.id}`)!;
    await act(async () => {
      clickNode(signedListItem);
    });
    await waitForAct(() => findByTestId(container, 'handover-signed-immutable-banner') !== null);
    expect(findByTestId(container, 'handover-signed-immutable-banner')).not.toBeNull();
    expect(findByTestId(container, 'handover-edit-btn')).toBeNull();
    expect(findByTestId(container, 'handover-void-btn')).toBeNull();
    expect(findByTestId(container, 'handover-delete-btn')).toBeNull();
    expect(findByTestId(container, 'handover-sign-btn')).toBeNull();
  });

  it('keeps an open punch transition dialog locked to the originally opened item ID even if selection shifts', async () => {
    const itemA = samplePunchItem({
      id: PUNCH_1_ID,
      code: 'PL-001',
      title: 'Hạng mục A',
      status: 'ready_for_verify',
      updatedAt: '2026-12-25T01:00:00.000Z',
    });
    const itemB = samplePunchItem({
      id: '01900000-0000-7000-8000-000000042b19',
      code: 'PL-002',
      title: 'Hạng mục B',
      status: 'ready_for_verify',
      updatedAt: '2026-12-25T02:00:00.000Z',
    });

    await mountPanel({
      initialPunchListData: samplePunchList([itemA, itemB]),
      initialPunchDetailData: { item: itemA, photos: [], canEdit: true, canManage: true },
    });

    // Open transition dialog for itemA
    const verifyBtn = findByTestId(container, 'punch-transition-btn-verified')!;
    await act(async () => {
      clickNode(verifyBtn);
    });
    await waitForAct(() => findByTestId(container, 'punch-transition-dialog') !== null);
    expect(findByTestId(container, 'punch-transition-dialog')).not.toBeNull();

    // Switch active selection in the list to itemB while the dialog stays open
    const itemBBtn = findByTestId(container, `punch-list-item-${itemB.id}`)!;
    await act(async () => {
      clickNode(itemBBtn);
    });

    // Submit the open transition dialog: MUST still target itemA with itemA's snapshot updatedAt
    await act(async () => {
      submitDialogForm(container, 'punch-transition-dialog');
    });
    await waitForAct(() => rpcState.transitionCalls.length === 1);
    expect(rpcState.transitionCalls).toHaveLength(1);
    expect(rpcState.transitionCalls[0]).toMatchObject({
      punchItemId: itemA.id,
      expectedUpdatedAt: itemA.updatedAt,
      status: 'verified',
    });
  });

  it('allows unlinking an unavailable eSign envelope during sign-off when project becomes private', async () => {
    const linkedEnvelopeId = '01900000-0000-7000-8000-000000042b99';
    const readyHandover = sampleHandover({
      id: HANDOVER_1_ID,
      status: 'ready',
      clientName: 'Công ty Minh An',
      signEnvelopeId: linkedEnvelopeId,
    });
    const voidedHandover = sampleHandover({
      id: '01900000-0000-7000-8000-000000042b38',
      handoverNumber: 'HO-009',
      status: 'voided',
    });

    await mountPanel({
      projectVisibility: 'private',
      signAppEnabled: true,
      initialPunchListData: samplePunchList(
        [],
        sampleSummary({ openCriticalCount: 0, readyForHandover: true }),
      ),
      initialHandoverListData: sampleHandoverList(
        [readyHandover, voidedHandover],
        sampleSummary({ openCriticalCount: 0, readyForHandover: true }),
      ),
    });

    // Switch to Handovers tab
    await act(async () => {
      clickNode(findByTestId(container, 'punch-handover-tab-handovers')!);
    });
    await waitForAct(
      () => findByTestId(container, `handover-list-item-${voidedHandover.id}`) !== null,
    );

    // Voided handover must not render empty action bar
    await act(async () => {
      clickNode(findByTestId(container, `handover-list-item-${voidedHandover.id}`)!);
    });
    expect(findByTestId(container, 'handover-action-bar')).toBeNull();

    // Switch back to readyHandover and open Sign-Off dialog
    await act(async () => {
      clickNode(findByTestId(container, `handover-list-item-${readyHandover.id}`)!);
    });
    await waitForAct(() => findByTestId(container, 'handover-sign-btn') !== null);
    await act(async () => {
      clickNode(findByTestId(container, 'handover-sign-btn')!);
    });
    await waitForAct(() => findByTestId(container, 'handover-sign-dialog') !== null);

    // Unavailable envelope notice & explicit unlink button must appear
    expect(findByTestId(container, 'handover-sign-unavailable-envelope')).not.toBeNull();
    const unlinkBtn = findByTestId(container, 'handover-sign-unlink-envelope-btn')!;
    await act(async () => {
      clickNode(unlinkBtn);
    });

    await act(async () => {
      submitDialogForm(container, 'handover-sign-dialog');
    });
    await waitForAct(() => rpcState.signCalls.length === 1);
    expect(rpcState.signCalls).toHaveLength(1);
    expect(rpcState.signCalls[0]).toMatchObject({
      handoverId: readyHandover.id,
      signEnvelopeId: null,
    });
  });
});

describe('PortalPunchHandoverSection public read-only rendering', () => {
  it('renders aggregate punchReadiness and ready/signed handovers with zero internal leaks', () => {
    const locale = activeLocale();
    const readiness: ProjectPortalPublicPunchReadiness = {
      total: 9,
      openCritical: 0,
      openMajor: 1,
      openMinor: 1,
      readyForVerify: 1,
      verified: 5,
      waived: 1,
    };
    const handovers: ProjectPortalPublicHandover[] = [
      {
        id: HANDOVER_1_ID,
        handoverNumber: 'HO-001',
        title: 'Biên bản bàn giao nội thất',
        handoverDate: '2026-12-25',
        status: 'signed',
        scopeSummary: 'Bàn giao đầy đủ hạng mục tầng 1-2',
        clientName: 'Công ty Minh An',
        signedByClientName: 'Nguyễn Minh Anh',
        signedAt: '2026-12-25T05:00:00.000Z',
        updatedAt: '2026-12-25T05:00:00.000Z',
      },
    ];

    const html = renderToStaticMarkup(
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <PortalPunchHandoverSection punchReadiness={readiness} handovers={handovers} />
      </IntlProvider>,
    );

    expect(html).toContain('data-testid="client-portal-punch-handover-section"');
    expect(html).toContain('data-testid="portal-punch-readiness-card"');
    // openTotal (2) - readyForVerify (1) = 1 (no double-counting readyForVerify)
    expect(html).toContain('data-testid="portal-punch-readiness-open">1<');
    expect(html).toContain('data-testid="portal-punch-readiness-waived"');
    expect(html).toContain('HO-001');
    expect(html).toContain('Nguyễn Minh Anh');
    expect(html).toContain('Công ty Minh An');
    expect(html).not.toContain('clientContact');
    expect(html).not.toContain('signEnvelopeId');
    expect(html).not.toContain('<input');
    expect(html).not.toContain('<form');
  });

  it('renders nothing when neither punchReadiness nor handovers are present', () => {
    const locale = activeLocale();
    const html = renderToStaticMarkup(
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <PortalPunchHandoverSection punchReadiness={null} handovers={[]} />
      </IntlProvider>,
    );
    expect(html).toBe('');
  });
});
