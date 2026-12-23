// SPDX-License-Identifier: AGPL-3.0-only
// Wave 37C Slice 2 (#11968): Unit, SSR, and mounted DOM tests for:
//   - ProjectSnagsWarrantyPanel (KPI strip, filters, lazy snag/warranty dialogs, manager-only verification/delete/retention gates,
//     1-click task link, subcontractor work order dispatch, decimal-string retention release with FX rate, maintenance spawn, advisorSlot)
//   - ProjectWarrantyQrStickerDialog (lazy mount, pure SVG QR path, zero dangerouslySetInnerHTML, no raw token leak, print trigger, missing portal link guidance)
//   - ProjectHandoverPackDrawer (openCriticalSnagCount readiness banner + requireZeroCriticalSnags publish guard)
//   - VI/EN i18n parity, zero em dashes, zero operational coworker assistant copy, min-h-11 touch targets, error code coverage.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  type ProjectHandoverPack,
  type ProjectHandoverPackListResult,
  type ProjectPortalLinkItem,
  type ProjectSnagItem,
  type ProjectSnagListResult,
  type ProjectWarrantyItem,
  type ProjectWarrantyListResult,
  type ProjectWarrantySummaryResult,
} from '@ludy/kernel-contract';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { KERNEL_ERROR_CODES } from '../src/lib/kernel-errors.ts';
import {
  canDeleteSnagItem,
  canTransitionSnagStatus,
  deriveWarrantyDisplayState,
  normalizeWarrantyStickerPortalUrl,
  plainWarrantyCoveragePreview,
} from '../src/lib/project-snags-warranty.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const rpcState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  queryPaths: [] as string[],
  mutationPaths: [] as string[],
  warrantyAdviseCalls: [] as Array<Record<string, unknown>>,
  snagsListInputs: [] as Array<Record<string, unknown>>,
  snagsList: [] as ProjectSnagItem[],
  snagsPage2List: [] as ProjectSnagItem[],
  warrantiesList: [] as ProjectWarrantyItem[],
  warrantySummary: null as ProjectWarrantySummaryResult | null,
  portalLinks: [] as ProjectPortalLinkItem[],
  snagCreateCalls: [] as Array<Record<string, unknown>>,
  snagUpdateCalls: [] as Array<Record<string, unknown>>,
  snagTransitionCalls: [] as Array<Record<string, unknown>>,
  snagDeleteCalls: [] as Array<Record<string, unknown>>,
  snagLinkTaskCalls: [] as Array<Record<string, unknown>>,
  snagDispatchCalls: [] as Array<Record<string, unknown>>,
  warrantyCreateCalls: [] as Array<Record<string, unknown>>,
  warrantyUpdateCalls: [] as Array<Record<string, unknown>>,
  warrantyDeleteCalls: [] as Array<Record<string, unknown>>,
  retentionReleaseCalls: [] as Array<Record<string, unknown>>,
  retentionStatusCalls: [] as Array<Record<string, unknown>>,
  spawnMaintenanceCalls: [] as Array<Record<string, unknown>>,
  handoverPublishCalls: [] as Array<Record<string, unknown>>,
  toastCalls: [] as Array<{ message: unknown; kind: string | undefined }>,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    children,
    ...rest
  }: {
    to: string;
    children?: ReactNode;
    [key: string]: unknown;
  }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: 'demo-org' }),
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: unknown, kind?: string) => {
    rpcState.toastCalls.push({ message, kind });
  },
}));

vi.mock('../src/lib/http-fetch.ts', () => ({
  getCurrentOrg: () => 'demo-org',
  setCurrentOrg: () => undefined,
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
  DialogClose: ({
    children,
    render,
    ...rest
  }: {
    children?: ReactNode;
    render?: ReactNode;
    [key: string]: unknown;
  }) =>
    render ? (
      <div {...rest}>{children}</div>
    ) : (
      <button type="button" {...rest}>
        {children}
      </button>
    ),
}));

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div data-mock-sheet="true">{children}</div> : null,
  SheetContent: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  SheetHeader: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  SheetTitle: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <h2 {...rest}>{children}</h2>
  ),
  SheetDescription: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <p {...rest}>{children}</p>
  ),
  SheetBody: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
}));

vi.mock('@ludy/ui/components/tabs', () => ({
  Tabs: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  TabsList: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <div role="tablist" {...rest}>{children}</div>
  ),
  TabsTrigger: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <button type="button" role="tab" {...rest}>{children}</button>
  ),
  TabsContent: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <div role="tabpanel" {...rest}>{children}</div>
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
    <input
      type="checkbox"
      checked={Boolean(checked)}
      disabled={Boolean(disabled)}
      onChange={(e) => onCheckedChange?.(e.currentTarget.checked)}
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
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => {
            const fullPath = path.join('.');
            rpcState.queryPaths.push(fullPath);
            return {
              queryKey: ['orpc', ...path, args?.input ?? {}],
              queryFn: async () => {
                if (fullPath === 'projects.snags.list') {
                  const inputObj = (args?.input ?? {}) as Record<string, unknown>;
                  rpcState.snagsListInputs.push(inputObj);
                  const offset = typeof inputObj.offset === 'number' ? inputObj.offset : 0;
                  if (offset > 0) {
                    return sampleSnagListResult(rpcState.snagsPage2List);
                  }
                  return sampleSnagListResult(rpcState.snagsList);
                }
                if (fullPath === 'projects.workOrders.list') {
                  return {
                    projectId: PROJECT_ID,
                    items: [],
                    total: 0,
                    summary: {
                      totalCount: 0,
                      openCount: 0,
                      submittedCount: 0,
                      acceptedCount: 0,
                      agreedTotalByCurrency: {},
                      acceptedTotalByCurrency: {},
                    },
                    financeEnabled: false,
                  };
                }
                if (fullPath === 'projects.warranties.list') {
                  return sampleWarrantyListResult(rpcState.warrantiesList);
                }
                if (fullPath === 'projects.warranties.summary') {
                  return rpcState.warrantySummary ?? sampleWarrantySummary();
                }
                if (fullPath === 'projects.portal.linkList') {
                  return {
                    projectId: PROJECT_ID,
                    canWrite: true,
                    canManage: true,
                    links: rpcState.portalLinks,
                  };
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
                rpcState.mutationPaths.push(fullPath);
                if (fullPath === 'projects.warranties.advise') {
                  rpcState.warrantyAdviseCalls.push(input);
                  return {};
                }
                if (fullPath === 'projects.snags.create') {
                  rpcState.snagCreateCalls.push(input);
                  const created = sampleSnag({ title: String(input.title ?? 'New snag') });
                  return { snag: created, summary: sampleSnagListResult([created]).summary };
                }
                if (fullPath === 'projects.snags.update') {
                  rpcState.snagUpdateCalls.push(input);
                  const updated = sampleSnag({ id: String(input.snagId ?? SNAG_1_ID) });
                  return { snag: updated, summary: sampleSnagListResult([updated]).summary };
                }
                if (fullPath === 'projects.snags.transition') {
                  rpcState.snagTransitionCalls.push(input);
                  const updated = sampleSnag({
                    id: String(input.snagId ?? SNAG_1_ID),
                    status: (input.status as ProjectSnagItem['status']) ?? 'in_progress',
                  });
                  return { snag: updated, summary: sampleSnagListResult([updated]).summary };
                }
                if (fullPath === 'projects.snags.delete') {
                  rpcState.snagDeleteCalls.push(input);
                  return {
                    deleted: true,
                    snagId: String(input.snagId ?? SNAG_1_ID),
                    summary: sampleSnagListResult([]).summary,
                  };
                }
                if (fullPath === 'projects.snags.linkTask') {
                  rpcState.snagLinkTaskCalls.push(input);
                  return {
                    snag: sampleSnag({ id: String(input.snagId ?? SNAG_1_ID), linkedTaskId: TASK_1_ID }),
                    taskId: TASK_1_ID,
                    createdTask: !input.taskId,
                  };
                }
                if (fullPath === 'projects.snags.dispatchWorkOrder') {
                  rpcState.snagDispatchCalls.push(input);
                  return {
                    snag: sampleSnag({ id: String(input.snagId ?? SNAG_1_ID), linkedWorkOrderId: WO_1_ID }),
                    workOrderId: WO_1_ID,
                    magicUrl: null,
                  };
                }
                if (fullPath === 'projects.warranties.create') {
                  rpcState.warrantyCreateCalls.push(input);
                  return { warranty: sampleWarranty({ title: String(input.title ?? 'New warranty') }) };
                }
                if (fullPath === 'projects.warranties.update') {
                  rpcState.warrantyUpdateCalls.push(input);
                  return { warranty: sampleWarranty({ id: String(input.warrantyId ?? WAR_1_ID) }) };
                }
                if (fullPath === 'projects.warranties.delete') {
                  rpcState.warrantyDeleteCalls.push(input);
                  return { deleted: true, warrantyId: String(input.warrantyId ?? WAR_1_ID) };
                }
                if (fullPath === 'projects.warranties.requestRetentionRelease') {
                  rpcState.retentionReleaseCalls.push(input);
                  return {
                    warranty: sampleWarranty({
                      id: String(input.warrantyId ?? WAR_1_ID),
                      retentionStatus: 'release_proposed',
                      retentionFinanceProposalId: PROP_1_ID,
                    }),
                    proposalId: PROP_1_ID,
                    voucherCommand: 'finance.journal_voucher.record',
                    vndAmount: '63500000.00',
                    exchangeRate: typeof input.exchangeRate === 'string' ? input.exchangeRate : null,
                  };
                }
                if (fullPath === 'projects.warranties.markRetentionStatus') {
                  rpcState.retentionStatusCalls.push(input);
                  return {
                    warranty: sampleWarranty({
                      id: String(input.warrantyId ?? WAR_1_ID),
                      retentionStatus: (input.retentionStatus as ProjectWarrantyItem['retentionStatus']) ?? 'released',
                    }),
                  };
                }
                if (fullPath === 'projects.warranties.spawnMaintenanceTask') {
                  rpcState.spawnMaintenanceCalls.push(input);
                  return {
                    warranty: sampleWarranty({ id: String(input.warrantyId ?? WAR_1_ID) }),
                    taskId: TASK_1_ID,
                    nextMaintenanceDueOn: '2027-03-01',
                  };
                }
                if (fullPath === 'projects.handoverPack.publishToPortal') {
                  rpcState.handoverPublishCalls.push(input);
                  return {
                    pack: sampleHandoverPack({ status: 'published_to_portal' }),
                    portalUpdateId: '01900000-0000-7000-8000-000000037c99',
                    portalLinkId: PORTAL_LINK_1_ID,
                    publishedAt: '2026-12-23T03:00:00Z',
                  };
                }
                return {};
              },
            };
          };
        }
        if (prop === 'key') return () => ['orpc', ...path];
        if (prop === 'call') return () => Promise.resolve({});
        return makeProxy([...path, prop]);
      },
    });

  return {
    orpc: makeProxy([]),
    client: makeProxy([]),
    queryClient: rpcState.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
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

const { ProjectSnagsWarrantyPanel } = await import(
  '../src/components/projects/project-snags-warranty-panel.tsx'
);
const { ProjectWarrantyQrStickerDialog } = await import(
  '../src/components/projects/project-warranty-qr-sticker-dialog.tsx'
);
const { ProjectHandoverPackDrawer } = await import(
  '../src/components/projects/project-handover-pack-drawer.tsx'
);

const PROJECT_ID = '01900000-0000-7000-8000-000000037c01';
const SNAG_1_ID = '01900000-0000-7000-8000-000000037c11';
const WAR_1_ID = '01900000-0000-7000-8000-000000037c21';
const WAR_2_ID = '01900000-0000-7000-8000-000000037c22';
const TASK_1_ID = '01900000-0000-7000-8000-000000037c31';
const WO_1_ID = '01900000-0000-7000-8000-000000037c41';
const PROP_1_ID = '01900000-0000-7000-8000-000000037c51';
const PORTAL_LINK_1_ID = '01900000-0000-7000-8000-000000037c61';
const PACK_1_ID = '01900000-0000-7000-8000-000000037c71';
const USER_1_ID = '01900000-0000-7000-8000-000000037c81';
const USER_2_ID = '01900000-0000-7000-8000-000000037c82';

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={rpcState.queryClient}>
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

async function flushAsync(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function sampleSnag(overrides: Partial<ProjectSnagItem> = {}): ProjectSnagItem {
  return {
    id: SNAG_1_ID,
    projectId: PROJECT_ID,
    warrantyId: WAR_1_ID,
    portalLinkId: PORTAL_LINK_1_ID,
    seqNo: 1,
    code: 'SNAG-001',
    title: 'Rò rỉ van nước tầng 2',
    description: 'Nước rò nhỏ giọt tại khớp nối chính',
    location: 'Phòng kỹ thuật tầng 2',
    severity: 'critical',
    status: 'open',
    origin: 'portal_defect',
    tainted: true,
    coverageVerdict: 'covered',
    reporterName: 'Anh Hải (Khách hàng)',
    reporterContact: '0901234567',
    assigneeUserId: USER_1_ID,
    assigneeName: 'Minh Kỹ Thuật',
    linkedTaskId: null,
    linkedWorkOrderId: null,
    dueOn: '2026-12-30',
    slaDueAt: '2026-12-22T10:00:00Z',
    slaBreached: true,
    hasPhoto: true,
    photoFilename: 'van-ro-ri.jpg',
    photoContentType: 'image/jpeg',
    photoSizeBytes: 245_000,
    hasResolvedPhoto: false,
    resolutionNote: null,
    fixedAt: null,
    verifiedBy: null,
    verifiedByName: null,
    verifiedAt: null,
    createdBy: USER_1_ID,
    createdByName: 'Minh Kỹ Thuật',
    createdAt: '2026-12-20T08:00:00Z',
    updatedAt: '2026-12-20T08:00:00Z',
    ...overrides,
  };
}

function sampleSnagListResult(items: ProjectSnagItem[]): ProjectSnagListResult {
  const open = items.filter((s) => s.status === 'open').length;
  const inProgress = items.filter((s) => s.status === 'in_progress').length;
  const fixed = items.filter((s) => s.status === 'fixed').length;
  const verified = items.filter((s) => s.status === 'verified').length;
  const wontFix = items.filter((s) => s.status === 'wont_fix').length;
  const openCritical = items.filter(
    (s) => s.severity === 'critical' && (s.status === 'open' || s.status === 'in_progress' || s.status === 'fixed'),
  ).length;
  const portalDefectCount = items.filter((s) => s.origin === 'portal_defect').length;
  const slaBreachedCount = items.filter((s) => s.slaBreached).length;
  return {
    projectId: PROJECT_ID,
    items,
    total: items.length,
    summary: {
      total: items.length,
      open,
      inProgress,
      fixed,
      verified,
      wontFix,
      openCritical,
      portalDefectCount,
      slaBreachedCount,
    },
  };
}

function sampleWarranty(overrides: Partial<ProjectWarrantyItem> = {}): ProjectWarrantyItem {
  return {
    id: WAR_1_ID,
    projectId: PROJECT_ID,
    seqNo: 1,
    code: 'WAR-001',
    title: 'Bảo hành hệ thống cơ điện 12 tháng',
    scopeMd: 'Bảo hành thiết bị, van nước và đường ống chính.',
    warrantyStartOn: '2026-01-01',
    warrantyEndOn: '2027-01-10',
    slaResponseHours: 24,
    slaResolutionHours: 72,
    retentionAmount: '50000000.00',
    retentionCurrency: 'VND',
    retentionReleaseDueOn: '2027-01-15',
    retentionStatus: 'held',
    retentionReleasedAt: null,
    retentionMilestoneId: null,
    retentionFinanceProposalId: null,
    handoverPackId: null,
    maintenanceCadence: 'quarterly',
    maintenanceNextDueOn: '2027-01-01',
    maintenancePlaybookId: null,
    status: 'active',
    note: 'Ghi chú nội bộ: giữ lại 5% theo Phụ lục 02.',
    openSnagCount: 1,
    createdBy: USER_1_ID,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

function sampleWarrantyListResult(items: ProjectWarrantyItem[], canManage = true): ProjectWarrantyListResult {
  return {
    projectId: PROJECT_ID,
    canManage,
    items,
  };
}

function sampleWarrantySummary(
  overrides: Partial<ProjectWarrantySummaryResult> = {},
): ProjectWarrantySummaryResult {
  return {
    projectId: PROJECT_ID,
    canManage: true,
    totalCount: 1,
    activeCount: 1,
    expiringSoonCount: 1,
    expiredCount: 0,
    retentionHeldByCurrency: { VND: '50000000.00' },
    retentionProposedByCurrency: null,
    retentionReleasedByCurrency: null,
    openSnagCount: 1,
    openCriticalSnagCount: 1,
    slaBreachedSnagCount: 1,
    nextRetentionDueOn: '2027-01-15',
    nextMaintenanceDueOn: '2027-01-01',
    ...overrides,
  };
}

function samplePortalLink(overrides: Partial<ProjectPortalLinkItem> = {}): ProjectPortalLinkItem {
  return {
    id: PORTAL_LINK_1_ID,
    projectId: PROJECT_ID,
    label: 'Cổng khách hàng chính',
    brand: null,
    allowedEmails: null,
    allowClientFeedback: true,
    showDueDate: true,
    wikiNotebookId: null,
    showPaymentStrip: false,
    paymentBankAccountId: null,
    showRetainerStatement: false,
    allowHandoverCsat: false,
    showWarrantyCard: true,
    allowDefectIntake: true,
    state: 'live',
    expiresAt: '2027-12-31T00:00:00Z',
    revokedAt: null,
    createdBy: USER_1_ID,
    createdByName: 'Quản lý dự án',
    canManage: true,
    approvalSummary: {
      total: 0,
      approved: 0,
      changesRequested: 0,
      pending: 0,
    },
    tasks: [],
    feedback: [],
    updates: [],
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

function sampleHandoverPack(overrides: Partial<ProjectHandoverPack> = {}): ProjectHandoverPack {
  return {
    id: PACK_1_ID,
    projectId: PROJECT_ID,
    kind: 'completion',
    status: 'approved',
    clientSummaryMd: '# Gói bàn giao dự án\n\nĐã hoàn thành các hạng mục chính.',
    retroWhatWentWell: '',
    retroWhatToImprove: '',
    retroActionItems: [],
    savedWikiNoteId: null,
    portalUpdateId: null,
    approvedAt: '2026-12-22T00:00:00Z',
    approvedBy: USER_1_ID,
    approvedByName: 'Quản lý dự án',
    createdBy: USER_1_ID,
    createdByName: 'Quản lý dự án',
    createdAt: '2026-12-20T00:00:00Z',
    updatedAt: '2026-12-22T00:00:00Z',
    snapshot: {
      generatedAt: '2026-12-20T00:00:00Z',
      kind: 'completion',
      project: {
        id: PROJECT_ID,
        name: 'Nhà xưởng A',
        status: 'active',
        billingMode: 'fixed_fee',
        startOn: '2026-01-01',
        targetOn: '2026-12-31',
      },
      hours: {
        totalLoggedHours: '40.00',
        billableHours: '38.00',
        nonBillableHours: '2.00',
        budgetHours: '50.00',
        hoursRemaining: '10.00',
        hoursUtilizationPct: '80.0',
      },
      budget: null,
      retainer: null,
      milestones: [],
      portal: {
        activeLinkId: PORTAL_LINK_1_ID,
        activeLinkLabel: 'Cổng khách hàng chính',
        deliverableCount: 2,
        approvalRequiredCount: 2,
        approvedDeliverableCount: 2,
        changesRequestedCount: 0,
        deliverables: [],
      },
      internalMargin: null,
      esign: null,
      snags: {
        totalSnags: 3,
        openSnagCount: 2,
        openCriticalSnagCount: 1,
        fixedSnagCount: 0,
        verifiedSnagCount: 1,
        wontFixSnagCount: 0,
        activeWarrantyCount: 1,
        latestWarrantyEndOn: '2027-01-10',
      },
    },
    ...overrides,
  };
}

describe('Wave 37C Slice 2: Snags & Warranty helpers', () => {
  it('derives warranty display states cleanly for active, expiring_soon, expired, closed, and voided', () => {
    expect(deriveWarrantyDisplayState({ status: 'active', warrantyEndOn: '2027-06-01' }, '2026-12-23')).toEqual({
      state: 'active',
      daysRemaining: 160,
    });
    expect(deriveWarrantyDisplayState({ status: 'active', warrantyEndOn: '2027-01-10' }, '2026-12-23')).toEqual({
      state: 'expiring_soon',
      daysRemaining: 18,
    });
    expect(deriveWarrantyDisplayState({ status: 'active', warrantyEndOn: '2026-12-20' }, '2026-12-23')).toEqual({
      state: 'expired',
      daysRemaining: -3,
    });
    expect(deriveWarrantyDisplayState({ status: 'expired', warrantyEndOn: '2027-06-01' }, '2026-12-23')).toEqual({
      state: 'expired',
      daysRemaining: null,
    });
    expect(deriveWarrantyDisplayState({ status: 'voided', warrantyEndOn: '2027-06-01' }, '2026-12-23')).toEqual({
      state: 'voided',
      daysRemaining: null,
    });
    expect(deriveWarrantyDisplayState({ status: 'closed', warrantyEndOn: '2027-06-01' }, '2026-12-23')).toEqual({
      state: 'closed',
      daysRemaining: null,
    });
  });

  it('enforces manager-only gates on verified/wont_fix transitions and critical snag deletion', () => {
    expect(canTransitionSnagStatus('in_progress', false)).toBe(true);
    expect(canTransitionSnagStatus('fixed', false)).toBe(true);
    expect(canTransitionSnagStatus('verified', false)).toBe(false);
    expect(canTransitionSnagStatus('wont_fix', false)).toBe(false);
    expect(canTransitionSnagStatus('verified', true)).toBe(true);
    expect(canTransitionSnagStatus('wont_fix', true)).toBe(true);

    expect(
      canDeleteSnagItem(
        { severity: 'critical', createdBy: USER_1_ID },
        true,
        false,
        USER_1_ID,
      ),
    ).toBe(false);
    expect(
      canDeleteSnagItem(
        { severity: 'minor', createdBy: USER_1_ID },
        true,
        false,
        USER_1_ID,
      ),
    ).toBe(true);
    expect(
      canDeleteSnagItem(
        { severity: 'minor', createdBy: USER_2_ID },
        true,
        false,
        USER_1_ID,
      ),
    ).toBe(false);
    expect(
      canDeleteSnagItem(
        { severity: 'critical', createdBy: USER_2_ID },
        true,
        true,
        USER_1_ID,
      ),
    ).toBe(true);
  });

  it('validates sticker portal URLs strictly and strips markdown from coverage preview', () => {
    const validToken = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-12345';
    expect(normalizeWarrantyStickerPortalUrl(`https://app.ludy.vn/-/portal#${validToken}`)).toBe(
      `https://app.ludy.vn/-/portal#${validToken}`,
    );
    expect(normalizeWarrantyStickerPortalUrl(`https://app.ludy.vn/-/portal/${validToken}`)).toBe(
      `https://app.ludy.vn/-/portal/${validToken}`,
    );
    expect(normalizeWarrantyStickerPortalUrl(`/-/portal#${validToken}`, 'https://app.ludy.vn')).toBe(
      `https://app.ludy.vn/-/portal#${validToken}`,
    );
    expect(normalizeWarrantyStickerPortalUrl(`/-/portal/${validToken}`, 'https://app.ludy.vn')).toBe(
      `https://app.ludy.vn/-/portal/${validToken}`,
    );
    expect(normalizeWarrantyStickerPortalUrl('https://app.ludy.vn/-/portal')).toBeNull();
    expect(normalizeWarrantyStickerPortalUrl('https://app.ludy.vn/-/portalfoo')).toBeNull();
    expect(normalizeWarrantyStickerPortalUrl('https://app.ludy.vn/-/portal/token123')).toBeNull();
    expect(normalizeWarrantyStickerPortalUrl('javascript:alert(1)')).toBeNull();
    expect(normalizeWarrantyStickerPortalUrl('//evil.example/steal')).toBeNull();
    expect(plainWarrantyCoveragePreview('## **Bảo hành** _12 tháng_ [chi tiết](https://example.com)')).toBe(
      'Bảo hành 12 tháng chi tiết',
    );
    expect(plainWarrantyCoveragePreview('- **Bảo hành** 12-24 tháng (WAR-001)\n> Ghi chú')).toBe(
      'Bảo hành 12-24 tháng (WAR-001) Ghi chú',
    );
  });
});

describe('Wave 37C Slice 2: ProjectSnagsWarrantyPanel & QR Sticker & Handover Drawer', () => {
  let domHarness = createScopedDomHarness();

  beforeEach(() => {
    domHarness = createScopedDomHarness();
    rpcState.queryClient.clear();
    rpcState.queryPaths = [];
    rpcState.mutationPaths = [];
    rpcState.warrantyAdviseCalls = [];
    rpcState.snagsListInputs = [];
    rpcState.snagsList = [sampleSnag()];
    rpcState.snagsPage2List = [];
    rpcState.warrantiesList = [sampleWarranty()];
    rpcState.warrantySummary = sampleWarrantySummary();
    rpcState.portalLinks = [samplePortalLink()];
    rpcState.snagCreateCalls = [];
    rpcState.snagUpdateCalls = [];
    rpcState.snagTransitionCalls = [];
    rpcState.snagDeleteCalls = [];
    rpcState.snagLinkTaskCalls = [];
    rpcState.snagDispatchCalls = [];
    rpcState.warrantyCreateCalls = [];
    rpcState.warrantyUpdateCalls = [];
    rpcState.warrantyDeleteCalls = [];
    rpcState.retentionReleaseCalls = [];
    rpcState.retentionStatusCalls = [];
    rpcState.spawnMaintenanceCalls = [];
    rpcState.handoverPublishCalls = [];
    rpcState.toastCalls = [];
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('renders KPI strip, advisorSlot, photo indicators, and hides manager retention data for non-managers', () => {
    const snag = sampleSnag({ hasPhoto: true, photoFilename: 'leak.jpg', hasResolvedPhoto: true });
    const warranty = sampleWarranty({
      retentionAmount: null,
      note: null,
      retentionStatus: null,
    });

    const nonManagerHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectSnagsWarrantyPanel
          slug="demo-org"
          projectId={PROJECT_ID}
          projectName="Nhà xưởng A"
          projectStatus="active"
          canWrite={true}
          canManage={false}
          currentUserId={USER_1_ID}
          initialSnagsData={sampleSnagListResult([snag])}
          initialWarrantiesData={sampleWarrantyListResult([warranty], false)}
          initialSummaryData={sampleWarrantySummary({ canManage: false, retentionHeldByCurrency: null })}
          advisorSlot={<div data-testid="wave37c-s3-vy-slot">Vy warranty slot</div>}
        />,
      ),
    );

    expect(nonManagerHtml).toContain('data-testid="project-snags-warranty-panel"');
    expect(nonManagerHtml).toContain('data-testid="snags-warranty-kpi-strip"');
    expect(nonManagerHtml).toContain('data-testid="wave37c-s3-vy-slot"');
    expect(nonManagerHtml).toContain('leak.jpg');
    expect(nonManagerHtml).toContain('Đã có ảnh sau sửa');
    expect(nonManagerHtml).toContain('data-testid="warranty-manager-gate-notice"');
    expect(nonManagerHtml).not.toContain('data-testid="warranty-create-btn"');
    expect(nonManagerHtml).not.toContain(`data-testid="warranty-retention-box-${WAR_1_ID}"`);
    expect(nonManagerHtml).not.toContain(`data-testid="snag-dispatch-wo-btn-${SNAG_1_ID}"`);
    expect(nonManagerHtml).not.toContain(`data-testid="snag-delete-btn-${SNAG_1_ID}"`);
    expect(nonManagerHtml).toContain('min-h-11');
  });

  it('supports snag create, transition, 1-click task link, subcontractor dispatch, retention release with FX rate, and maintenance spawn', async () => {
    const body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    const snag = sampleSnag();
    const usdWarranty = sampleWarranty({
      id: WAR_2_ID,
      code: 'WAR-002',
      retentionAmount: '2500.00',
      retentionCurrency: 'USD',
      retentionStatus: 'held',
    });

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectSnagsWarrantyPanel
            slug="demo-org"
            projectId={PROJECT_ID}
            projectName="Nhà xưởng A"
            projectStatus="active"
            projectCurrency="VND"
            canWrite={true}
            canManage={true}
            currentUserId={USER_1_ID}
            members={[{ userId: USER_1_ID, displayName: 'Minh Kỹ Thuật', email: 'minh@example.com' }]}
            initialSnagsData={sampleSnagListResult([snag])}
            initialWarrantiesData={sampleWarrantyListResult([usdWarranty], true)}
            initialSummaryData={sampleWarrantySummary()}
            initialPortalLinks={[samplePortalLink()]}
          />,
        ),
      );
      await flushAsync();
    });

    // Dialogs stay lazy-unmounted initially
    expect(container.querySelector('[data-testid="snag-form-dialog"]')).toBeNull();
    expect(container.querySelector('[data-testid="warranty-qr-sticker-dialog"]')).toBeNull();

    // 1. Open Create Snag dialog & submit
    await act(async () => {
      container.querySelector('[data-testid="snag-create-btn"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    const snagTitleInput = container.querySelector('[data-testid="snag-form-title"]');
    expect(snagTitleInput).not.toBeNull();
    await act(async () => {
      setFakeInputValue(snagTitleInput!, 'Nứt gạch hành lang tầng 1');
      await flushAsync();
    });
    await act(async () => {
      snagTitleInput!.closest('form')!.dispatchEvent({
        type: 'submit',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    expect(rpcState.snagCreateCalls).toHaveLength(1);
    expect(rpcState.snagCreateCalls[0]?.title).toBe('Nứt gạch hành lang tầng 1');

    // 2. Manager transition to verified
    const statusSelect = container.querySelector(`[data-testid="snag-status-select-${SNAG_1_ID}"]`);
    expect(statusSelect).not.toBeNull();
    await act(async () => {
      setFakeInputValue(statusSelect!, 'verified');
      await flushAsync();
    });
    expect(rpcState.snagTransitionCalls).toHaveLength(1);
    expect(rpcState.snagTransitionCalls[0]?.status).toBe('verified');

    // 3. 1-click create fix task (omits taskId per S1 contract to create a bug task)
    await act(async () => {
      container.querySelector(`[data-testid="snag-create-task-btn-${SNAG_1_ID}"]`)!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    expect(rpcState.snagLinkTaskCalls).toHaveLength(1);
    expect(rpcState.snagLinkTaskCalls[0]?.snagId).toBe(SNAG_1_ID);
    expect('taskId' in (rpcState.snagLinkTaskCalls[0] ?? {})).toBe(false);

    // 4. Dispatch subcontractor work order
    await act(async () => {
      container.querySelector(`[data-testid="snag-dispatch-wo-btn-${SNAG_1_ID}"]`)!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    const vendorInput = container.querySelector('[data-testid="snag-wo-vendor-name"]');
    const amountInput = container.querySelector('[data-testid="snag-wo-agreed-amount"]');
    expect(vendorInput).not.toBeNull();
    expect(amountInput).not.toBeNull();
    await act(async () => {
      setFakeInputValue(vendorInput!, 'Đội cơ điện Minh Phát');
      setFakeInputValue(amountInput!, '3500000.00');
      await flushAsync();
    });
    await act(async () => {
      vendorInput!.closest('form')!.dispatchEvent({
        type: 'submit',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    expect(rpcState.snagDispatchCalls).toHaveLength(1);
    expect(rpcState.snagDispatchCalls[0]?.vendorName).toBe('Đội cơ điện Minh Phát');
    expect(rpcState.snagDispatchCalls[0]?.agreedAmount).toBe('3500000.00');
    expect(String(rpcState.snagDispatchCalls[0]?.scopeMd ?? '')).toContain('Phòng kỹ thuật tầng 2');
    expect(String(rpcState.snagDispatchCalls[0]?.scopeMd ?? '')).toContain('Nước rò nhỏ giọt tại khớp nối chính');

    // 5. Retention release proposal for USD warranty requires explicit exchangeRate
    await act(async () => {
      container.querySelector(`[data-testid="warranty-request-release-btn-${WAR_2_ID}"]`)!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    const fxInput = container.querySelector('[data-testid="warranty-retention-fx-rate-input"]');
    expect(fxInput).not.toBeNull();
    await act(async () => {
      setFakeInputValue(fxInput!, '25400');
      await flushAsync();
    });
    await act(async () => {
      fxInput!.closest('form')!.dispatchEvent({
        type: 'submit',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    expect(rpcState.retentionReleaseCalls).toHaveLength(1);
    expect(rpcState.retentionReleaseCalls[0]?.exchangeRate).toBe('25400');

    // 6. 1-click spawn periodic maintenance task
    await act(async () => {
      container.querySelector(`[data-testid="warranty-spawn-maintenance-btn-${WAR_2_ID}"]`)!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    expect(rpcState.spawnMaintenanceCalls).toHaveLength(1);
    expect(rpcState.spawnMaintenanceCalls[0]?.warrantyId).toBe(WAR_2_ID);
  });

  it('allows marking retention on release_proposed (executed -> released and rejected -> held), hides invalid voided/closed actions, and supports cancelled work-order re-dispatch', async () => {
    const body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    const WO_CANCELLED_ID = '00000000-0000-4000-8000-000000000777';
    const WAR_VOIDED_ID = '00000000-0000-4000-8000-000000000888';
    const WAR_CLOSED_ID = '00000000-0000-4000-8000-000000000889';
    const SNAG_EXTRA_ID = '00000000-0000-4000-8000-000000000999';

    const proposedWarranty = sampleWarranty({
      id: WAR_1_ID,
      code: 'WAR-001',
      status: 'active',
      retentionAmount: '50000000.00',
      retentionCurrency: 'VND',
      retentionStatus: 'release_proposed',
      retentionFinanceProposalId: '00000000-0000-4000-8000-000000000666',
    });
    const voidedWarranty = sampleWarranty({
      id: WAR_VOIDED_ID,
      code: 'WAR-002',
      title: 'Phiếu bảo hành đã hủy',
      status: 'voided',
      retentionAmount: '10000000.00',
      retentionStatus: 'held',
    });
    const closedWarranty = sampleWarranty({
      id: WAR_CLOSED_ID,
      code: 'WAR-003',
      title: 'Phiếu bảo hành đã đóng',
      status: 'closed',
      retentionAmount: '10000000.00',
      retentionStatus: 'forfeited',
    });
    const snagOnVoided = sampleSnag({
      id: SNAG_1_ID,
      code: 'SNAG-001',
      title: 'Lỗi gắn phiếu hủy',
      warrantyId: WAR_VOIDED_ID,
      linkedWorkOrderId: WO_CANCELLED_ID,
    });
    const page2Snag = sampleSnag({
      id: SNAG_EXTRA_ID,
      seqNo: 2,
      code: 'SNAG-002',
      title: 'Mục lỗi trang 2',
    });
    rpcState.snagsPage2List = [page2Snag];

    const pagedList: ProjectSnagListResult = {
      ...sampleSnagListResult([snagOnVoided]),
      total: 2,
    };

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectSnagsWarrantyPanel
            slug="demo-org"
            projectId={PROJECT_ID}
            projectName="Nhà xưởng A"
            projectStatus="active"
            projectCurrency="VND"
            canWrite={true}
            canManage={true}
            currentUserId={USER_1_ID}
            initialSnagsData={pagedList}
            initialWarrantiesData={sampleWarrantyListResult(
              [proposedWarranty, voidedWarranty, closedWarranty],
              true,
            )}
            initialSummaryData={sampleWarrantySummary()}
            initialWorkOrderStatusById={{ [WO_CANCELLED_ID]: 'cancelled' }}
          />,
        ),
      );
      await flushAsync();
    });

    // 1. Voided warranty hides edit & spawn maintenance; closed warranty hides spawn maintenance & forfeited hides mark retention
    expect(container.querySelector(`[data-testid="warranty-edit-btn-${WAR_VOIDED_ID}"]`)).toBeNull();
    expect(container.querySelector(`[data-testid="warranty-spawn-maintenance-btn-${WAR_VOIDED_ID}"]`)).toBeNull();
    expect(container.querySelector(`[data-testid="warranty-spawn-maintenance-btn-${WAR_CLOSED_ID}"]`)).toBeNull();
    expect(container.querySelector(`[data-testid="warranty-mark-retention-btn-${WAR_CLOSED_ID}"]`)).toBeNull();

    // 2. release_proposed exposes Mark retention button: defaults to 'held' (rejected path) and allows selecting 'released' (executed path)
    const markBtn = container.querySelector(`[data-testid="warranty-mark-retention-btn-${WAR_1_ID}"]`);
    expect(markBtn).not.toBeNull();
    await act(async () => {
      markBtn!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await flushAsync();
    });
    const markSelect = container.querySelector('[data-testid="warranty-mark-retention-select"]');
    expect(markSelect).not.toBeNull();
    await act(async () => {
      markSelect!.closest('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushAsync();
    });
    expect(rpcState.retentionStatusCalls).toHaveLength(1);
    expect(rpcState.retentionStatusCalls[0]?.retentionStatus).toBe('held');

    // Re-open and mark as 'released' (executed proposal path)
    await act(async () => {
      container.querySelector(`[data-testid="warranty-mark-retention-btn-${WAR_1_ID}"]`)!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    const markSelect2 = container.querySelector('[data-testid="warranty-mark-retention-select"]');
    await act(async () => {
      setFakeInputValue(markSelect2!, 'released');
      await flushAsync();
    });
    await act(async () => {
      markSelect2!.closest('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushAsync();
    });
    expect(rpcState.retentionStatusCalls).toHaveLength(2);
    expect(rpcState.retentionStatusCalls[1]?.retentionStatus).toBe('released');

    // 3. Edit snag linked to voided warranty omits unchanged warrantyId
    await act(async () => {
      container.querySelector(`[data-testid="snag-edit-btn-${SNAG_1_ID}"]`)!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    const editTitleInput = container.querySelector('[data-testid="snag-form-title"]');
    expect(editTitleInput).not.toBeNull();
    await act(async () => {
      setFakeInputValue(editTitleInput!, 'Lỗi gắn phiếu hủy - đã sửa tiêu đề');
      await flushAsync();
    });
    await act(async () => {
      editTitleInput!.closest('form')!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      await flushAsync();
    });
    expect(rpcState.snagUpdateCalls).toHaveLength(1);
    expect(rpcState.snagUpdateCalls[0]?.title).toBe('Lỗi gắn phiếu hủy - đã sửa tiêu đề');
    expect('warrantyId' in (rpcState.snagUpdateCalls[0] ?? {})).toBe(false);

    // 4. Cancelled linked work order shows cancelled badge + re-dispatch button
    expect(container.querySelector(`[data-testid="snag-wo-cancelled-badge-${SNAG_1_ID}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-testid="snag-dispatch-wo-btn-${SNAG_1_ID}"]`)).not.toBeNull();

    // 5. Snags pagination renders load-more bar when total > items.length and loads page 2
    const loadMoreBtn = container.querySelector('[data-testid="snags-load-more-btn"]');
    expect(loadMoreBtn).not.toBeNull();
    await act(async () => {
      loadMoreBtn!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
      await flushAsync(8);
    });
    expect(rpcState.snagsListInputs.some((input) => input.offset === 1)).toBe(true);
    expect(container.querySelector(`[data-testid="snag-row-${SNAG_EXTRA_ID}"]`)).not.toBeNull();
  });

  it('renders ProjectWarrantyQrStickerDialog with pure SVG QR path, hides internal retention/notes, and handles missing portal links', () => {
    const closedHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectWarrantyQrStickerDialog
          open={false}
          onOpenChange={() => undefined}
          projectName="Nhà xưởng A"
          warranty={sampleWarranty()}
        />,
      ),
    );
    expect(closedHtml).toBe('');

    const secretToken = 'SecretPortalToken_1234567890_ABCDEFGHIJKLMN';
    const withUrlHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectWarrantyQrStickerDialog
          open={true}
          onOpenChange={() => undefined}
          projectName="Nhà xưởng A"
          warranty={sampleWarranty()}
          portalLinks={[samplePortalLink()]}
          initialPortalUrl={`https://app.ludy.vn/-/portal#${secretToken}`}
        />,
      ),
    );

    expect(withUrlHtml).toContain('data-testid="warranty-qr-sticker-dialog"');
    expect(withUrlHtml).toContain('warranty-sticker-print-sheet');
    expect(withUrlHtml).toContain('data-testid="warranty-qr-svg"');
    expect(withUrlHtml).toContain('<path ');
    expect(withUrlHtml).toContain('WAR-001');
    // Internal retention amount and internal note must NEVER appear on printed sticker
    expect(withUrlHtml).not.toContain('50.000.000');
    expect(withUrlHtml).not.toContain('50000000');
    expect(withUrlHtml).not.toContain('Phụ lục 02');
    expect(withUrlHtml).not.toContain('dangerouslySetInnerHTML');

    // Print isolation CSS ties warranty-sticker-print-sheet to A6 @page and hides #root & dialog chrome
    const stylesCssPath = resolve(dirname(fileURLToPath(import.meta.url)), '../src/styles.css');
    const stylesCss = readFileSync(stylesCssPath, 'utf8');
    expect(stylesCss).toContain('@page warranty-sticker');
    expect(stylesCss).toContain('size: A6 portrait;');
    expect(stylesCss).toContain('body:has(.warranty-sticker-print-sheet) #root');
    expect(stylesCss).toContain("body:has(.warranty-sticker-print-sheet) [data-slot='dialog-overlay']");
    expect(stylesCss).toContain("body:has(.warranty-sticker-print-sheet) [data-slot='dialog-close']");
    expect(stylesCss).toContain('.warranty-sticker-print-sheet');

    const noPortalHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectWarrantyQrStickerDialog
          open={true}
          onOpenChange={() => undefined}
          projectName="Nhà xưởng A"
          warranty={sampleWarranty()}
          portalLinks={[]}
        />,
      ),
    );
    expect(noPortalHtml).toContain('data-testid="warranty-qr-no-portal-link-alert"');
    expect(noPortalHtml).toContain('data-testid="warranty-qr-placeholder"');
  });

  it('surfaces Handover Pack critical snag readiness banner and forwards requireZeroCriticalSnags guard toggle', async () => {
    const body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    const pack = sampleHandoverPack();
    const listData: ProjectHandoverPackListResult = {
      projectId: PROJECT_ID,
      canManage: true,
      packs: [pack],
    };

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectHandoverPackDrawer
            open={true}
            onOpenChange={() => undefined}
            slug="demo-org"
            project={{
              id: PROJECT_ID,
              name: 'Nhà xưởng A',
              status: 'active',
              visibility: 'org',
              canWrite: true,
              canManage: true,
            }}
            initialListData={listData}
            initialPortalLinks={[samplePortalLink()]}
            notesEnabled={false}
            emailEnabled={false}
            signEnabled={false}
          />,
        ),
      );
      await flushAsync();
    });

    const banner = container.querySelector('[data-testid="handover-critical-snags-banner"]');
    expect(banner).not.toBeNull();
    expect(banner!.textContent).toContain('1');

    const guardToggle = container.querySelector('[data-testid="handover-require-zero-critical-snags-toggle"]');
    expect(guardToggle).not.toBeNull();

    // Open publish confirm and submit with default requireZeroCriticalSnags=true
    await act(async () => {
      container.querySelector('[data-testid="handover-publish-portal-btn"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });
    await act(async () => {
      container.querySelector('[data-testid="handover-publish-confirm-btn"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
      await flushAsync();
    });

    expect(rpcState.handoverPublishCalls).toHaveLength(1);
    expect(rpcState.handoverPublishCalls[0]?.requireZeroCriticalSnags).toBe(true);
  });

  it('maintains 100% VI/EN i18n parity, zero em dashes, zero assistant copy, and registers S1 error codes', () => {
    const collectKeys = (obj: unknown, prefix = ''): string[] => {
      if (!obj || typeof obj !== 'object') return [prefix];
      return Object.entries(obj as Record<string, unknown>)
        .flatMap(([k, v]) => collectKeys(v, prefix ? `${prefix}.${k}` : k))
        .sort();
    };

    const collectStrings = (obj: unknown): string[] => {
      if (typeof obj === 'string') return [obj];
      if (!obj || typeof obj !== 'object') return [];
      return Object.values(obj as Record<string, unknown>).flatMap(collectStrings);
    };

    expect(collectKeys(viMessages.projects.snagsWarranty)).toEqual(collectKeys(en.projects.snagsWarranty));
    expect(collectKeys(viMessages.projects.portal.public.warranty)).toEqual(
      collectKeys(en.projects.portal.public.warranty),
    );
    expect(viMessages.nav.projectTabs.snagsWarranty).toBeTruthy();
    expect(en.nav.projectTabs.snagsWarranty).toBeTruthy();
    expect(viMessages.projects.detail.viewSnagsWarranty).toBeTruthy();
    expect(en.projects.detail.viewSnagsWarranty).toBeTruthy();
    expect(viMessages.projects.handoverPack.snagReadinessBanner).toBeTruthy();
    expect(en.projects.handoverPack.snagReadinessBanner).toBeTruthy();
    expect(viMessages.projects.portal.admin.showWarrantyCardLabel).toBeTruthy();
    expect(en.projects.portal.admin.showWarrantyCardLabel).toBeTruthy();

    const allNewStrings = [
      ...collectStrings(viMessages.projects.snagsWarranty),
      ...collectStrings(en.projects.snagsWarranty),
      ...collectStrings(viMessages.projects.portal.public.warranty),
      ...collectStrings(en.projects.portal.public.warranty),
      viMessages.projects.handoverPack.snagReadinessBanner,
      en.projects.handoverPack.snagReadinessBanner,
      viMessages.projects.portal.admin.showWarrantyCardLabel,
      en.projects.portal.admin.showWarrantyCardLabel,
      viMessages.projects.portal.admin.allowDefectIntakeLabel,
      en.projects.portal.admin.allowDefectIntakeLabel,
    ];
    for (const s of allNewStrings) {
      expect(s).not.toContain('\u2014');
      expect(s.toLowerCase()).not.toContain('trợ lý');
      expect(s.toLowerCase()).not.toContain('assistant');
      expect(s).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/i);
    }

    expect(KERNEL_ERROR_CODES).toContain('HANDOVER_PACK_CRITICAL_SNAGS_OPEN');
    expect(KERNEL_ERROR_CODES).toContain('PORTAL_DEFECT_PRIVATE_PROJECT_FORBIDDEN');
    expect(KERNEL_ERROR_CODES).toContain('PROJECT_WARRANTY_RATE_REQUIRED');
    expect(KERNEL_ERROR_CODES).toContain('PROJECT_SNAG_NOT_FOUND');
    expect(KERNEL_ERROR_CODES).toContain('PROJECT_SNAG_WORK_ORDER_ALREADY_LINKED');
    expect(KERNEL_ERROR_CODES).toContain('PROJECT_WARRANTY_VOIDED');
  });

  it('mounts click-only ProjectWarrantyVyCard in advisorSlot for managers, hides for non-managers/archived, and switches selected snag', async () => {
    const snag2Id = '01900000-0000-7000-8000-000000037c12';
    const snag1 = sampleSnag({ id: SNAG_1_ID, code: 'SNAG-001', title: 'Rò rỉ ống nước tầng 2' });
    const snag2 = sampleSnag({ id: snag2Id, code: 'SNAG-002', title: 'Chập dây điện sảnh' });
    const warranty = sampleWarranty();

    // Non-manager without explicit advisorSlot override: Vy warranty advisor card is hidden
    const nonMgrHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectSnagsWarrantyPanel
          slug="demo-org"
          projectId={PROJECT_ID}
          projectName="Nhà xưởng A"
          projectStatus="active"
          canWrite={true}
          canManage={false}
          currentUserId={USER_1_ID}
          initialSnagsData={sampleSnagListResult([snag1, snag2])}
          initialWarrantiesData={sampleWarrantyListResult([warranty], false)}
          initialSummaryData={sampleWarrantySummary({ canManage: false })}
        />,
      ),
    );
    expect(nonMgrHtml).not.toContain('data-testid="snags-warranty-advisor-slot"');
    expect(nonMgrHtml).not.toContain('data-testid="project-warranty-vy-card"');

    // Archived project: Vy warranty advisor card is hidden even for managers
    const archivedHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectSnagsWarrantyPanel
          slug="demo-org"
          projectId={PROJECT_ID}
          projectName="Nhà xưởng A"
          projectStatus="archived"
          canWrite={true}
          canManage={true}
          currentUserId={USER_1_ID}
          initialSnagsData={sampleSnagListResult([snag1])}
          initialWarrantiesData={sampleWarrantyListResult([warranty], true)}
          initialSummaryData={sampleWarrantySummary()}
        />,
      ),
    );
    expect(archivedHtml).not.toContain('data-testid="project-warranty-vy-card"');

    // Manager on active project: mounted inside advisorSlot with click-only trigger (zero auto-spend)
    const body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrap(
          'vi',
          <ProjectSnagsWarrantyPanel
            slug="demo-org"
            projectId={PROJECT_ID}
            projectName="Nhà xưởng A"
            projectStatus="active"
            canWrite={true}
            canManage={true}
            currentUserId={USER_1_ID}
            initialSnagsData={sampleSnagListResult([snag1, snag2])}
            initialWarrantiesData={sampleWarrantyListResult([warranty], true)}
            initialSummaryData={sampleWarrantySummary()}
          />,
        ),
      );
    });

    const advisorSlotNode = container.querySelector('[data-testid="snags-warranty-advisor-slot"]');
    expect(advisorSlotNode).not.toBeNull();
    const vyCard = container.querySelector('[data-testid="project-warranty-vy-card"]');
    expect(vyCard).not.toBeNull();
    expect(container.querySelector('[data-testid="warranty-vy-advise-trigger"]')).not.toBeNull();
    expect(vyCard?.textContent).toContain('SNAG-001');
    expect(rpcState.queryPaths).not.toContain('projects.warranties.advise');
    expect(rpcState.mutationPaths).not.toContain('projects.warranties.advise');
    expect(rpcState.warrantyAdviseCalls).toHaveLength(0);

    // Clicking snag2 switches the Vy advisor card target to SNAG-002
    const snag2Row = container.querySelector(`[data-testid="snag-row-${snag2Id}"]`);
    expect(snag2Row).not.toBeNull();
    await act(async () => {
      snag2Row!.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    expect(vyCard?.textContent).toContain('SNAG-002');
  });
});
