// SPDX-License-Identifier: AGPL-3.0-only
// Tests for Wave 54C (Slice 191, #13041): "Chờ bàn giao sau ký (N)" Smart View,
// content-free Vy Home Today count i18n, and 1-click unified PostSealApprovalDrawer
// (including loading/error gating, CRM quote->order->invoice chain, stale-quote refusal,
// VAT-inclusive math, and idempotent retry for invoice recording & project task failures).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { Quote, SalesOrderHandoff, SignPostSealPendingItem, SignPostSealStateRecord } from '@ludy/kernel-contract';
import {
  EnvelopeSmartViewsBar,
  computeEnvelopeSmartViewCounts,
  filterEnvelopesBySmartView,
  parseEnvelopeSmartViewParam,
} from '../src/components/sign/envelope-smart-views.tsx';
import {
  PostSealApprovalDrawer,
  buildPostSealBundlePlan,
  buildStandalonePostSealEInvoicePayload,
  canSubmitPostSealBundle,
  computeStandaloneVatBreakdown,
  createPostSealExecutionState,
  executePostSealBundle,
  executePostSealDismiss,
  filterPendingPostSealItems,
  isCrmSourceEligibleForDealWin,
  isEligiblePostSealApprovalItem,
  isPostSealQuoteStale,
  resolvePostSealDrawerCounterparty,
  type ExecutePostSealBundleDeps,
} from '../src/components/sign/post-seal-approval-drawer.tsx';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignEnvelopeSummary } from '../src/lib/sign-api.ts';

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
    Link: ({
      children,
      className,
      to,
      ...rest
    }: { children?: ReactNode; className?: string; to?: string } & Record<string, unknown>) =>
      createElement(
        'a',
        {
          href: typeof to === 'string' ? to : '#',
          ...(className ? { className } : {}),
          ...(typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : {}),
        },
        children,
      ),
  };
});

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement } = await import('react');
  const pass =
    (tag: string) =>
    ({ children, ...rest }: Record<string, unknown> & { children?: ReactNode }) =>
      createElement(tag, rest, children);
  return {
    Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', { role: 'dialog', 'aria-modal': 'true' }, children) : null,
    SheetContent: pass('div'),
    SheetHeader: pass('div'),
    SheetBody: pass('div'),
    SheetFooter: pass('div'),
    SheetTitle: pass('h2'),
    SheetDescription: pass('p'),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const proxyNode = (segments: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_target, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? segments : [...segments, options.input],
            queryFn: () => Promise.resolve(null),
          });
        }
        if (prop === 'key') return () => segments;
        return proxyNode([...segments, prop]);
      },
    });
  return {
    orpc: proxyNode([]),
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
    client: {},
    clientForOrg: () => ({}),
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['sign', 'finance', 'crm', 'projects'],
  useModulesVersion: () => 1,
}));

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({ status: 'off', reason: 'disabled' }),
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useLegalEntity: () => ({ entityId: '01900000-0000-7000-8000-0000000000ee' }),
}));

function makePendingItem(overrides: Partial<SignPostSealPendingItem> = {}): SignPostSealPendingItem {
  return {
    envelopeId: '01900000-0000-7000-8000-000000000101',
    title: 'Hợp đồng cung cấp phần mềm ABC 2026',
    sourceKind: 'standalone',
    sourceId: null,
    certificateCode: 'SIGN-2026-0191',
    completedAt: '2026-12-25T09:00:00.000Z',
    state: {
      envelopeId: '01900000-0000-7000-8000-000000000101',
      contractDirection: 'revenue',
      salesInvoiceDraftId: null,
      expenseBillRefId: null,
      projectId: null,
      crmSyncedAt: null,
      opsStatus: 'pending',
      updatedBy: null,
      updatedAt: null,
      persisted: false,
    },
    ...overrides,
  };
}

function makeEnvelope(overrides: Partial<SignEnvelopeSummary> = {}): SignEnvelopeSummary {
  return {
    id: '01900000-0000-7000-8000-000000000101',
    title: 'Hợp đồng cung cấp phần mềm ABC 2026',
    status: 'completed',
    routingMode: 'parallel',
    sourceKind: 'standalone',
    sourceId: null,
    parentEnvelopeId: null,
    relationshipKind: null,
    sourceFileId: '01900000-0000-7000-8000-000000000099',
    inspectStatus: 'passed',
    sealStatus: 'sealed',
    certificateCode: 'SIGN-2026-0191',
    pageCount: 3,
    expiresAt: null,
    sentAt: '2026-12-24T08:00:00.000Z',
    completedAt: '2026-12-25T09:00:00.000Z',
    voidedAt: null,
    expiredAt: null,
    version: 1,
    createdBy: '01900000-0000-7000-8000-000000000010',
    createdAt: '2026-12-24T08:00:00.000Z',
    updatedAt: '2026-12-25T09:00:00.000Z',
    signerSummary: { total: 2, signed: 2, waitingForMe: false },
    folderId: null,
    folderName: null,
    starred: false,
    recipients: [],
    ...overrides,
  };
}

function renderWithProviders(locale: 'vi' | 'en', node: ReactElement): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function makeBaseExecDeps(overrides: Partial<ExecutePostSealBundleDeps> = {}): ExecutePostSealBundleDeps {
  const item = overrides.item ?? makePendingItem();
  const state: SignPostSealStateRecord = { ...item.state };
  const api: ExecutePostSealBundleDeps['api'] = {
    getPostSealState: vi.fn(async () => ({ state: { ...state } })),
    recordPostSealAction: vi.fn(async (patch) => {
      if (patch.salesInvoiceDraftId !== undefined) state.salesInvoiceDraftId = patch.salesInvoiceDraftId;
      if (patch.projectId !== undefined) state.projectId = patch.projectId;
      if (patch.crmSyncedAt !== undefined) state.crmSyncedAt = patch.crmSyncedAt;
      if (patch.opsStatus !== undefined) state.opsStatus = patch.opsStatus;
      return { state: { ...state, persisted: true } };
    }),
    batchConfirmObligations: vi.fn(async () => ({ confirmedCount: 1 })),
    acceptQuote: vi.fn(async () => ({ orderId: '01900000-0000-7000-8000-000000000501' })),
    moveDeal: vi.fn(async () => ({})),
    orderHandoff: vi.fn(async () => ({
      orderId: '01900000-0000-7000-8000-000000000501',
      orderNumber: 'SO-001',
      currency: 'VND',
      buyer: {
        kind: 'business',
        partyId: null,
        name: 'Công ty ABC',
        taxCode: '0101234567',
        address: null,
        email: null,
      },
      lines: [
        {
          lineNo: 1,
          kind: 'item',
          description: 'Gói phần mềm',
          unit: 'Gói',
          quantity: '1',
          unitPrice: '50000000',
          vatRate: '10%',
          discountPercent: '0',
        },
      ],
    }) as unknown as SalesOrderHandoff),
    orderLines: vi.fn(async () => ({ orders: [] })),
    createInvoiceFromOrder: vi.fn(async () => ({ id: '01900000-0000-7000-8000-000000000601' })),
    saveInvoiceDraft: vi.fn(async () => ({ id: '01900000-0000-7000-8000-000000000602' })),
    createProject: vi.fn(async () => ({ projectId: '01900000-0000-7000-8000-000000000701' })),
    createProjectTask: vi.fn(async () => ({ taskId: 'task-1' })),
  };

  return {
    item,
    contractDirection: 'revenue',
    checked: {
      confirmObligations: false,
      syncCrmDeal: false,
      createFinanceDraft: false,
      createProjectKickoff: false,
    },
    bundlePlan: buildPostSealBundlePlan({
      sourceKind: item.sourceKind,
      contractDirection: 'revenue',
      state: item.state,
      modules: { hasFinance: true, hasCrm: true, hasProjects: true },
      obligation: null,
      canAcceptQuote: false,
      canWinDeal: false,
      hasLinkedConfirmedOrder: false,
      contractAmount: '50000000',
      invoiceCurrency: 'VND',
      hasDefaultInvoiceSeries: true,
    }),
    execState: createPostSealExecutionState(),
    attemptEpoch: 'test-epoch-1',
    obligation: null,
    quote: null,
    quoteIsStale: false,
    canAcceptQuote: false,
    canWinDeal: false,
    deal: null,
    wonStageId: null,
    linkedConfirmedOrderId: null,
    signedPricingTable: null,
    pricingLabels: { packageUnit: 'Gói', addonUnit: 'Tùy chọn', preSlice25AddonFallback: 'Hạng mục bổ sung' },
    contractAmount: '50000000',
    vatRate: '10%',
    amountIncludesVat: false,
    seriesId: '01900000-0000-7000-8000-000000000301',
    legalEntityId: '01900000-0000-7000-8000-000000000302',
    buyerName: 'Công ty ABC',
    buyerTaxCode: '0101234567',
    aiInvoiceDescription: null,
    projectDraft: {
      projectName: 'Triển khai ABC',
      projectDescription: 'Khởi tạo từ hợp đồng',
      tasks: [
        { id: 't1', selected: true, title: 'Kickoff meeting', description: '', dueDate: '' },
        { id: 't2', selected: true, title: 'Bàn giao đợt 1', description: '', dueDate: '' },
      ],
    },
    errors: {
      quoteStale: 'Quote is stale',
      missingAmountOrSeries: 'Missing amount or series',
      alreadyClosed: 'Already closed by another member',
    },
    api,
    ...overrides,
  };
}

describe('Wave 54C (#13041): Pending Post-Seal Smart View', () => {
  it('parses ?smartView=pending_post_seal and filters by pendingPostSealEnvelopeIds', () => {
    expect(parseEnvelopeSmartViewParam('pending_post_seal')).toBe('pending_post_seal');

    const sealedPending = makeEnvelope({ id: 'env-1' });
    const sealedDone = makeEnvelope({ id: 'env-2', title: 'Hợp đồng đã bàn giao' });
    const pendingSet = new Set(['env-1']);

    const counts = computeEnvelopeSmartViewCounts([sealedPending, sealedDone], {
      nowMs: Date.parse('2026-12-26T00:00:00Z'),
      pendingPostSealEnvelopeIds: pendingSet,
    });
    expect(counts.pending_post_seal).toBe(1);

    const filtered = filterEnvelopesBySmartView([sealedPending, sealedDone], 'pending_post_seal', {
      nowMs: Date.parse('2026-12-26T00:00:00Z'),
      pendingPostSealEnvelopeIds: pendingSet,
    });
    expect(filtered.map((e) => e.id)).toEqual(['env-1']);
  });

  it('renders Vietnamese and English pending post-seal pills with count and 44px touch target', () => {
    const counts = {
      all: 5,
      pending_post_seal: 3,
      awaiting_customer: 1,
      awaiting_internal: 1,
      expiring_soon: 0,
      hr_records: 0,
      addendum: 0,
    };
    const viHtml = renderWithProviders(
      'vi',
      <EnvelopeSmartViewsBar activeView="pending_post_seal" counts={counts} onSelectView={() => {}} />,
    );
    expect(viHtml).toContain('Chờ bàn giao sau ký');
    expect(viHtml).toContain('data-testid="sign-smart-view-pending_post_seal"');
    expect(viHtml).toContain('data-testid="sign-smart-view-count-pending_post_seal"');
    expect(viHtml).toContain('>3</span>');
    expect(viHtml).toContain('min-h-11');

    const enHtml = renderWithProviders(
      'en',
      <EnvelopeSmartViewsBar activeView="pending_post_seal" counts={counts} onSelectView={() => {}} />,
    );
    expect(enHtml).toContain('Pending post-seal ops');
  });

  it('filters pending post-seal queue diacritic-insensitively and excludes confidential kinds', () => {
    const items: SignPostSealPendingItem[] = [
      makePendingItem({ envelopeId: 'e1', title: 'Hợp đồng phần mềm', sourceKind: 'standalone' }),
      makePendingItem({ envelopeId: 'e2', title: 'Hợp đồng lao động', sourceKind: 'hr_contract' }),
      makePendingItem({ envelopeId: 'e3', title: 'Biên bản họp HĐQT', sourceKind: 'meeting_minutes' }),
      makePendingItem({ envelopeId: 'e4', title: 'Báo giá thiết bị', certificateCode: 'CERT-88', sourceKind: 'crm_quote' }),
    ];

    expect(filterPendingPostSealItems(items, '').map((i) => i.envelopeId)).toEqual(['e1', 'e4']);
    expect(filterPendingPostSealItems(items, 'phan mem').map((i) => i.envelopeId)).toEqual(['e1']);
    expect(filterPendingPostSealItems(items, 'cert-88').map((i) => i.envelopeId)).toEqual(['e4']);
    expect(isEligiblePostSealApprovalItem(items[1])).toBe(false);
    expect(isEligiblePostSealApprovalItem(items[2])).toBe(false);
  });
});

describe('Wave 54C (#13041): Planning, VAT math & loading/error gating', () => {
  it('gates Approve while loading, errored, busy, or non-writer', () => {
    expect(canSubmitPostSealBundle({ canEdit: true, isBusy: false, isAnyDataLoading: true, isAnyDataError: false })).toBe(false);
    expect(canSubmitPostSealBundle({ canEdit: true, isBusy: false, isAnyDataLoading: false, isAnyDataError: true })).toBe(false);
    expect(canSubmitPostSealBundle({ canEdit: false, isBusy: false, isAnyDataLoading: false, isAnyDataError: false })).toBe(false);
    expect(canSubmitPostSealBundle({ canEdit: true, isBusy: true, isAnyDataLoading: false, isAnyDataError: false })).toBe(false);
    expect(canSubmitPostSealBundle({ canEdit: true, isBusy: false, isAnyDataLoading: false, isAnyDataError: false })).toBe(true);
  });

  it('keeps AI obligation proposals unchecked by default, blocks stale quotes, and unlocks finance when CRM sync creates an order', () => {
    const planWithProposal = buildPostSealBundlePlan({
      sourceKind: 'crm_quote',
      contractDirection: 'revenue',
      state: { salesInvoiceDraftId: null, expenseBillRefId: null, projectId: null, crmSyncedAt: null },
      modules: { hasFinance: true, hasCrm: true, hasProjects: true },
      obligation: {
        id: 'obl-1',
        orgId: 'org-1',
        envelopeId: 'env-1',
        counterpartyName: null,
        counterpartyTaxCode: null,
        effectiveDate: null,
        expiryDate: null,
        renewalNoticeDays: null,
        autoRenew: false,
        contractValue: null,
        currency: 'VND',
        obligations: [],
        proposal: {
          counterpartyName: 'Công ty ABC',
          counterpartyTaxCode: '0101234567',
          effectiveDate: '2026-12-25',
          expiryDate: '2027-12-25',
          renewalNoticeDays: 30,
          autoRenew: false,
          contractValue: '50000000',
          currency: 'VND',
          obligations: [],
          citations: [],
          proposedByAi: true,
        },
        status: 'proposed',
        promptVersion: null,
        createdBy: 'user-1',
        createdAt: '2026-12-25T09:00:00Z',
        confirmedBy: null,
        confirmedAt: null,
        updatedAt: '2026-12-25T09:00:00Z',
      },
      canAcceptQuote: true,
      quoteIsStale: false,
      canWinDeal: false,
      hasLinkedConfirmedOrder: false,
      willCreateOrderViaCrmSync: true,
      contractAmount: '50000000',
      invoiceCurrency: 'VND',
      hasDefaultInvoiceSeries: true,
    });

    // AI obligation proposal MUST be unchecked by default until reviewed by human.
    expect(planWithProposal.confirmObligations).toMatchObject({ available: true, defaultChecked: false, reason: 'ready' });
    // Accepting the sent quote unlocks finance in the same click.
    expect(planWithProposal.syncCrmDeal).toMatchObject({ available: true, defaultChecked: true, reason: 'ready' });
    expect(planWithProposal.createFinanceDraft).toMatchObject({ available: true, defaultChecked: true, reason: 'ready' });

    const stalePlan = buildPostSealBundlePlan({
      sourceKind: 'crm_quote',
      contractDirection: 'revenue',
      state: { salesInvoiceDraftId: null, expenseBillRefId: null, projectId: null, crmSyncedAt: null },
      modules: { hasFinance: true, hasCrm: true, hasProjects: false },
      obligation: null,
      canAcceptQuote: false,
      quoteIsStale: true,
      canWinDeal: false,
      hasLinkedConfirmedOrder: false,
      willCreateOrderViaCrmSync: false,
      contractAmount: '50000000',
      invoiceCurrency: 'VND',
      hasDefaultInvoiceSeries: true,
    });
    expect(stalePlan.syncCrmDeal).toMatchObject({ available: false, reason: 'quote_stale' });
    expect(stalePlan.createFinanceDraft).toMatchObject({ available: false, reason: 'missing_amount_or_series' });
  });

  it('computes exact whole-VND VAT-inclusive and VAT-exclusive standalone invoice payloads matching Finance rounding', () => {
    const inclusiveEven = computeStandaloneVatBreakdown({
      amount: '110000000',
      vatRate: '10%',
      amountIncludesVat: true,
    });
    expect(inclusiveEven).toEqual({
      unitPrice: '100000000',
      vatAmount: '10000000',
      grandTotal: '110000000',
    });

    // 60,000,000 at 10% inclusive rounds pre-VAT to 54,545,455 and VAT to 5,454,546 -> 60,000,001 (exact Finance scale-0 parity).
    const inclusiveRounded = computeStandaloneVatBreakdown({
      amount: '60000000',
      vatRate: '10%',
      amountIncludesVat: true,
    });
    expect(inclusiveRounded).toEqual({
      unitPrice: '54545455',
      vatAmount: '5454546',
      grandTotal: '60000001',
    });

    const payload = buildStandalonePostSealEInvoicePayload({
      title: 'Hợp đồng dịch vụ',
      certificateCode: 'SIGN-2026-0191',
      amount: '110000000',
      vatRate: '10%',
      amountIncludesVat: true,
      seriesId: '01900000-0000-7000-8000-000000000301',
      legalEntityId: '01900000-0000-7000-8000-000000000302',
      buyerName: 'Công ty Minh Anh',
      buyerTaxCode: '0312345678',
      date: '2026-12-26',
    });
    expect(payload.lines[0]).toMatchObject({
      unitPrice: '100000000',
      vatRate: '10%',
      quantity: '1',
    });
  });
});

describe('Wave 54C (#13041): executePostSealBundle end-to-end execution & retry safety', () => {
  it('chains sent crm_quote -> accept (esign + envelopeId) -> fromOrder -> completed', async () => {
    const item = makePendingItem({ sourceKind: 'crm_quote', sourceId: '01900000-0000-7000-8000-000000000401' });
    const bundlePlan = buildPostSealBundlePlan({
      sourceKind: 'crm_quote',
      contractDirection: 'revenue',
      state: item.state,
      modules: { hasFinance: true, hasCrm: true, hasProjects: false },
      obligation: null,
      canAcceptQuote: true,
      quoteIsStale: false,
      canWinDeal: false,
      hasLinkedConfirmedOrder: false,
      willCreateOrderViaCrmSync: true,
      contractAmount: '50000000',
      invoiceCurrency: 'VND',
      hasDefaultInvoiceSeries: true,
    });

    const deps = makeBaseExecDeps({
      item,
      bundlePlan,
      quote: {
        id: '01900000-0000-7000-8000-000000000401',
        version: 2,
        status: 'sent',
        expired: false,
        sentAt: '2026-12-24T08:00:00.000Z',
      } as unknown as Quote,
      canAcceptQuote: true,
      checked: {
        confirmObligations: false,
        syncCrmDeal: true,
        createFinanceDraft: true,
        createProjectKickoff: false,
      },
    });

    const res = await executePostSealBundle(deps);
    expect(res.completedAll).toBe(true);
    expect(deps.api.acceptQuote).toHaveBeenCalledWith(
      expect.objectContaining({
        quoteId: '01900000-0000-7000-8000-000000000401',
        acceptedOn: '2026-12-25',
        acceptedVia: 'esign',
        acceptedEnvelopeId: item.envelopeId,
      }),
    );
    expect(deps.api.createInvoiceFromOrder).toHaveBeenCalledTimes(1);
    expect(deps.api.saveInvoiceDraft).not.toHaveBeenCalled();
    expect(deps.api.recordPostSealAction).toHaveBeenCalledWith(
      expect.objectContaining({ opsStatus: 'completed' }),
    );
  });

  it('refuses stale quote acceptance and does not mark contract completed', async () => {
    const item = makePendingItem({ sourceKind: 'crm_quote', sourceId: '01900000-0000-7000-8000-000000000401' });
    const deps = makeBaseExecDeps({
      item,
      quote: {
        id: '01900000-0000-7000-8000-000000000401',
        version: 2,
        status: 'sent',
        expired: false,
        sentAt: '2026-12-24T08:00:00.000Z',
      } as unknown as Quote,
      quoteIsStale: true,
      canAcceptQuote: true,
      bundlePlan: {
        confirmObligations: { available: false, completed: false, defaultChecked: false, reason: 'no_proposal' },
        syncCrmDeal: { available: true, completed: false, defaultChecked: true, reason: 'ready' },
        createFinanceDraft: { available: false, completed: false, defaultChecked: false, reason: 'missing_amount_or_series' },
        createProjectKickoff: { available: false, completed: false, defaultChecked: false, reason: 'module_disabled' },
      },
      checked: {
        confirmObligations: false,
        syncCrmDeal: true,
        createFinanceDraft: false,
        createProjectKickoff: false,
      },
    });

    const res = await executePostSealBundle(deps);
    expect(res.completedAll).toBe(false);
    expect(res.reports[0]).toMatchObject({ key: 'syncCrmDeal', status: 'failed' });
    expect(deps.api.acceptQuote).not.toHaveBeenCalled();
  });

  it('recovers idempotently when recordPostSealAction fails after saveInvoiceDraft (0 duplicate drafts)', async () => {
    const deps = makeBaseExecDeps({
      checked: {
        confirmObligations: false,
        syncCrmDeal: false,
        createFinanceDraft: true,
        createProjectKickoff: false,
      },
    });

    let failOnce = true;
    const baseRecord = deps.api.recordPostSealAction;
    deps.api.recordPostSealAction = vi.fn(async (patch) => {
      if (patch.salesInvoiceDraftId && failOnce) {
        failOnce = false;
        throw new Error('transient network error');
      }
      return baseRecord(patch);
    });

    const first = await executePostSealBundle(deps);
    expect(first.completedAll).toBe(false);
    expect(deps.api.saveInvoiceDraft).toHaveBeenCalledTimes(1);
    expect(deps.execState.createdInvoiceDraftId).toBe('01900000-0000-7000-8000-000000000602');

    // Retry with updated VAT rate updates the SAME draft in place (draftId set) with zero duplicates.
    deps.vatRate = '8%';
    const second = await executePostSealBundle(deps);
    expect(second.completedAll).toBe(true);
    expect(deps.api.saveInvoiceDraft).toHaveBeenCalledTimes(2);
    expect(deps.api.saveInvoiceDraft).toHaveBeenLastCalledWith(
      expect.objectContaining({
        draftId: '01900000-0000-7000-8000-000000000602',
        lines: [expect.objectContaining({ vatRate: '8%' })],
      }),
    );
    expect(deps.execState.createdInvoiceDraftId).toBeNull();
  });

  it('resumes remaining project kickoff tasks on retry without creating a duplicate project', async () => {
    const deps = makeBaseExecDeps({
      checked: {
        confirmObligations: false,
        syncCrmDeal: false,
        createFinanceDraft: false,
        createProjectKickoff: true,
      },
    });

    let taskCalls = 0;
    deps.api.createProjectTask = vi.fn(async () => {
      taskCalls += 1;
      if (taskCalls === 2) {
        throw new Error('task 2 failed');
      }
      return { taskId: `task-${taskCalls}` };
    });

    const first = await executePostSealBundle(deps);
    expect(first.completedAll).toBe(false);
    expect(deps.api.createProject).toHaveBeenCalledTimes(1);
    expect(deps.api.createProjectTask).toHaveBeenCalledTimes(2);
    expect(deps.execState.partialProjectId).toBe('01900000-0000-7000-8000-000000000701');
    expect(deps.execState.createdTaskKeys.size).toBe(1);

    // Retry resumes with task 2 only using the frozen projectDraft even if deps.projectDraft changes.
    deps.projectDraft = {
      projectName: 'Rebuilt Project Name',
      projectDescription: 'Changed after refetch',
      tasks: [
        { id: 't-new-1', selected: true, title: 'Brand new task 1', description: '', dueDate: '' },
        { id: 't-new-2', selected: true, title: 'Brand new task 2', description: '', dueDate: '' },
      ],
    };
    const second = await executePostSealBundle(deps);
    expect(second.completedAll).toBe(true);
    expect(deps.api.createProject).toHaveBeenCalledTimes(1);
    expect(deps.api.createProjectTask).toHaveBeenCalledTimes(3);
    expect(deps.execState.partialProjectId).toBeNull();
    expect(deps.execState.frozenProjectDraft).toBeNull();
  });

  it('derives stale-quote status from nested SignEnvelopeDetail.envelope using sentAt and sentPdfSha256', () => {
    const staleQuote = {
      id: 'q-1',
      status: 'sent',
      sentAt: '2026-12-26T10:00:00.000Z',
      updatedAt: '2026-12-26T10:00:00.000Z',
      sentPdfSha256: 'hash-new',
      hasSellerLogo: false,
    } as unknown as Quote;
    expect(
      isPostSealQuoteStale(staleQuote, {
        envelope: {
          status: 'completed',
          createdAt: '2026-12-25T08:00:00.000Z',
          sourceSha256: 'hash-old',
        },
      }),
    ).toBe(true);
    expect(
      isPostSealQuoteStale(
        {
          id: 'q-1',
          status: 'sent',
          sentAt: '2026-12-25T07:00:00.000Z',
          updatedAt: '2026-12-25T07:00:00.000Z',
          sentPdfSha256: 'hash-same',
          hasSellerLogo: false,
        } as unknown as Quote,
        {
          envelope: {
            status: 'completed',
            createdAt: '2026-12-25T08:00:00.000Z',
            sourceSha256: 'hash-same',
          },
        },
      ),
    ).toBe(false);
  });

  it('blocks win-only CRM sync for expired/rejected quotes and cancelled orders, and rejects already-confirmed obligation overwrites', async () => {
    expect(
      isCrmSourceEligibleForDealWin({
        sourceKind: 'crm_quote',
        quote: { status: 'sent', expired: true },
        order: null,
        canAcceptQuote: false,
        hasLinkedConfirmedOrder: false,
      }),
    ).toBe(false);
    expect(
      isCrmSourceEligibleForDealWin({
        sourceKind: 'crm_quote',
        quote: { status: 'declined', expired: false },
        order: null,
        canAcceptQuote: false,
        hasLinkedConfirmedOrder: false,
      }),
    ).toBe(false);
    expect(
      isCrmSourceEligibleForDealWin({
        sourceKind: 'crm_quote',
        quote: { status: 'accepted', expired: false },
        order: null,
        canAcceptQuote: false,
        hasLinkedConfirmedOrder: false,
      }),
    ).toBe(false);
    expect(
      isCrmSourceEligibleForDealWin({
        sourceKind: 'crm_order',
        quote: null,
        order: { status: 'cancelled' },
        canAcceptQuote: false,
        hasLinkedConfirmedOrder: false,
      }),
    ).toBe(false);
    expect(
      isCrmSourceEligibleForDealWin({
        sourceKind: 'crm_quote',
        quote: { status: 'accepted', expired: false },
        order: null,
        canAcceptQuote: false,
        hasLinkedConfirmedOrder: true,
      }),
    ).toBe(true);

    // Obligation confirm race: batchConfirmObligations throws 409 when already confirmed by another user.
    const racedObl = makeBaseExecDeps({
      obligation: {
        id: 'obl-1',
        orgId: 'org-1',
        envelopeId: '01900000-0000-7000-8000-000000000101',
        counterpartyName: null,
        counterpartyTaxCode: null,
        effectiveDate: null,
        expiryDate: null,
        renewalNoticeDays: null,
        autoRenew: false,
        contractValue: null,
        currency: 'VND',
        obligations: [],
        proposal: {
          counterpartyName: 'Công ty ABC',
          counterpartyTaxCode: '0101234567',
          effectiveDate: '2026-12-25',
          expiryDate: '2027-12-25',
          renewalNoticeDays: 30,
          autoRenew: false,
          contractValue: '50000000',
          currency: 'VND',
          obligations: [],
          citations: [],
          proposedByAi: true,
        },
        status: 'proposed',
        promptVersion: null,
        createdBy: 'user-1',
        createdAt: '2026-12-25T09:00:00Z',
        confirmedBy: null,
        confirmedAt: null,
        updatedAt: '2026-12-25T09:00:00Z',
      },
      bundlePlan: {
        confirmObligations: { available: true, completed: false, defaultChecked: false, reason: 'ready' },
        syncCrmDeal: { available: false, completed: false, defaultChecked: false, reason: 'not_applicable' },
        createFinanceDraft: { available: false, completed: false, defaultChecked: false, reason: 'missing_amount_or_series' },
        createProjectKickoff: { available: false, completed: false, defaultChecked: false, reason: 'module_disabled' },
      },
      checked: {
        confirmObligations: true,
        syncCrmDeal: false,
        createFinanceDraft: false,
        createProjectKickoff: false,
      },
    });
    racedObl.api.batchConfirmObligations = vi.fn(async () => {
      throw new Error('Already confirmed');
    });
    const res = await executePostSealBundle(racedObl);
    expect(res.completedAll).toBe(false);
    expect(res.reports[0]).toMatchObject({ key: 'confirmObligations', status: 'failed' });
  });

  it('rebuilds project kickoff tasks from confirmed obligation milestones when both steps run in 1 click', async () => {
    const combined = makeBaseExecDeps({
      obligation: {
        id: 'obl-1',
        orgId: 'org-1',
        envelopeId: '01900000-0000-7000-8000-000000000101',
        counterpartyName: null,
        counterpartyTaxCode: null,
        effectiveDate: null,
        expiryDate: null,
        renewalNoticeDays: null,
        autoRenew: false,
        contractValue: null,
        currency: 'VND',
        obligations: [],
        proposal: {
          counterpartyName: 'Công ty ABC',
          counterpartyTaxCode: '0101234567',
          effectiveDate: '2026-12-25',
          expiryDate: '2027-12-25',
          renewalNoticeDays: 30,
          autoRenew: false,
          contractValue: '50000000',
          currency: 'VND',
          obligations: [
            {
              id: 'prop-obl-1',
              title: 'Bàn giao thiết kế UI/UX',
              dueDate: '2027-01-15',
              status: 'pending',
              pageNumber: 2,
              quoteExcerpt: 'Mốc 1',
              proposedByAi: true,
            },
          ],
          citations: [],
          proposedByAi: true,
        },
        status: 'proposed',
        promptVersion: null,
        createdBy: 'user-1',
        createdAt: '2026-12-25T09:00:00Z',
        confirmedBy: null,
        confirmedAt: null,
        updatedAt: '2026-12-25T09:00:00Z',
      },
      bundlePlan: {
        confirmObligations: { available: true, completed: false, defaultChecked: false, reason: 'ready' },
        syncCrmDeal: { available: false, completed: false, defaultChecked: false, reason: 'not_applicable' },
        createFinanceDraft: { available: false, completed: false, defaultChecked: false, reason: 'missing_amount_or_series' },
        createProjectKickoff: { available: true, completed: false, defaultChecked: true, reason: 'ready' },
      },
      checked: {
        confirmObligations: true,
        syncCrmDeal: false,
        createFinanceDraft: false,
        createProjectKickoff: true,
      },
      rebuildProjectDraftForConfirmedObligation: (confirmedObl) => ({
        projectName: `Triển khai ${confirmedObl.counterpartyName ?? ''}`.trim(),
        projectDescription: 'Từ nghĩa vụ đã xác nhận',
        tasks: confirmedObl.obligations.map((o) => ({
          id: o.id,
          selected: true,
          title: o.title,
          description: '',
          dueDate: o.dueDate ?? '',
        })),
      }),
    });

    const res = await executePostSealBundle(combined);
    expect(res.completedAll).toBe(true);
    expect(combined.api.createProjectTask).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Bàn giao thiết kế UI/UX' }),
    );

    // If confirmObligations fails, kickoff MUST NOT run from unconfirmed AI proposal terms.
    const blockedKickoff = makeBaseExecDeps({
      obligation: combined.obligation,
      bundlePlan: combined.bundlePlan,
      checked: {
        confirmObligations: true,
        syncCrmDeal: false,
        createFinanceDraft: false,
        createProjectKickoff: true,
      },
    });
    blockedKickoff.api.batchConfirmObligations = vi.fn(async () => {
      throw new Error('409 already confirmed');
    });
    const blockedRes = await executePostSealBundle(blockedKickoff);
    expect(blockedRes.completedAll).toBe(false);
    expect(blockedKickoff.api.createProject).not.toHaveBeenCalled();
    expect(blockedKickoff.execState.frozenProjectDraft).toBeNull();

    // Leftover createdInvoiceDraftId reconciles cleanly when freshState already has salesInvoiceDraftId.
    const reconcileDeps = makeBaseExecDeps({
      bundlePlan: {
        confirmObligations: { available: false, completed: false, defaultChecked: false, reason: 'no_proposal' },
        syncCrmDeal: { available: false, completed: false, defaultChecked: false, reason: 'not_applicable' },
        createFinanceDraft: { available: false, completed: true, defaultChecked: false, reason: 'already_done' },
        createProjectKickoff: { available: false, completed: false, defaultChecked: false, reason: 'module_disabled' },
      },
      checked: {
        confirmObligations: false,
        syncCrmDeal: false,
        createFinanceDraft: false,
        createProjectKickoff: false,
      },
    });
    reconcileDeps.execState.createdInvoiceDraftId = '01900000-0000-7000-8000-000000000602';
    reconcileDeps.api.getPostSealState = vi.fn(async () => ({
      state: {
        ...reconcileDeps.item.state,
        salesInvoiceDraftId: '01900000-0000-7000-8000-000000000602',
        persisted: true,
      },
    }));
    const reconciled = await executePostSealBundle(reconcileDeps);
    expect(reconciled.completedAll).toBe(true);
    expect(reconcileDeps.execState.createdInvoiceDraftId).toBeNull();

    // Mixed discounted + undiscounted CRM order reports skippedLines and holds opsStatus pending for review.
    const mixedOrderItem = makePendingItem({
      sourceKind: 'crm_order',
      sourceId: '01900000-0000-7000-8000-000000000501',
    });
    const mixedDeps = makeBaseExecDeps({
      item: mixedOrderItem,
      linkedConfirmedOrderId: '01900000-0000-7000-8000-000000000501',
      bundlePlan: buildPostSealBundlePlan({
        sourceKind: 'crm_order',
        contractDirection: 'revenue',
        state: mixedOrderItem.state,
        modules: { hasFinance: true, hasCrm: true, hasProjects: false },
        obligation: null,
        canAcceptQuote: false,
        canWinDeal: false,
        hasLinkedConfirmedOrder: true,
        contractAmount: '50000000',
        invoiceCurrency: 'VND',
        hasDefaultInvoiceSeries: true,
      }),
      checked: {
        confirmObligations: false,
        syncCrmDeal: false,
        createFinanceDraft: true,
        createProjectKickoff: false,
      },
    });
    mixedDeps.api.orderHandoff = vi.fn(async () => ({
      orderId: '01900000-0000-7000-8000-000000000501',
      orderNumber: 'SO-002',
      currency: 'VND',
      buyer: { kind: 'business', partyId: null, name: 'ABC', taxCode: '0101234567', address: null, email: null },
      lines: [
        { lineNo: 1, kind: 'item', description: 'Line 1', unit: 'Gói', quantity: '1', unitPrice: '30000000', vatRate: '10%', discountPercent: '0' },
        { lineNo: 2, kind: 'item', description: 'Line 2', unit: 'Gói', quantity: '1', unitPrice: '20000000', vatRate: '10%', discountPercent: '5' },
      ],
    }) as unknown as SalesOrderHandoff);
    let failMixedRecordOnce = true;
    const baseMixedRecord = mixedDeps.api.recordPostSealAction;
    mixedDeps.api.recordPostSealAction = vi.fn(async (patch) => {
      if (patch.salesInvoiceDraftId && failMixedRecordOnce) {
        failMixedRecordOnce = false;
        throw new Error('transient record error');
      }
      return baseMixedRecord(patch);
    });
    const mixedFirst = await executePostSealBundle(mixedDeps);
    expect(mixedFirst.completedAll).toBe(false);
    // Retry after recordPostSealAction failure must still surface skippedLines: [2] and hold opsStatus pending.
    const mixedRes = await executePostSealBundle(mixedDeps);
    expect(mixedRes.completedAll).toBe(false);
    expect(mixedRes.reports[0]).toMatchObject({
      key: 'createFinanceDraft',
      status: 'succeeded',
      skippedLines: [2],
    });
    expect(mixedDeps.api.recordPostSealAction).not.toHaveBeenCalledWith(
      expect.objectContaining({ opsStatus: 'completed' }),
    );
  });

  it('refuses both approve and dismiss with 409 when another member already closed opsStatus', async () => {
    const closedApproveDeps = makeBaseExecDeps({
      checked: {
        confirmObligations: false,
        syncCrmDeal: false,
        createFinanceDraft: true,
        createProjectKickoff: true,
      },
    });
    closedApproveDeps.api.getPostSealState = vi.fn(async () => ({
      state: { ...closedApproveDeps.item.state, opsStatus: 'skipped' as const, persisted: true },
    }));
    await expect(executePostSealBundle(closedApproveDeps)).rejects.toThrow('Already closed by another member');
    expect(closedApproveDeps.api.saveInvoiceDraft).not.toHaveBeenCalled();
    expect(closedApproveDeps.api.createProject).not.toHaveBeenCalled();

    const recordDismiss = vi.fn();
    await expect(
      executePostSealDismiss({
        item: closedApproveDeps.item,
        contractDirection: 'revenue',
        alreadyClosedError: 'Already closed by another member',
        api: {
          getPostSealState: vi.fn(async () => ({
            state: { ...closedApproveDeps.item.state, opsStatus: 'completed' as const, persisted: true },
          })),
          recordPostSealAction: recordDismiss,
        },
      }),
    ).rejects.toThrow('Already closed by another member');
    expect(recordDismiss).not.toHaveBeenCalled();
  });

  it('re-records projectId on retry if recordPostSealAction failed right after createProject, and skips tasks on cross-tab race', async () => {
    const deps = makeBaseExecDeps({
      checked: {
        confirmObligations: false,
        syncCrmDeal: false,
        createFinanceDraft: false,
        createProjectKickoff: true,
      },
    });
    let failProjectRecord = true;
    const baseRecord = deps.api.recordPostSealAction;
    deps.api.recordPostSealAction = vi.fn(async (patch) => {
      if (patch.projectId && failProjectRecord) {
        failProjectRecord = false;
        throw new Error('record projectId failed');
      }
      return baseRecord(patch);
    });

    const first = await executePostSealBundle(deps);
    expect(first.completedAll).toBe(false);
    expect(deps.api.createProject).toHaveBeenCalledTimes(1);

    const second = await executePostSealBundle(deps);
    expect(second.completedAll).toBe(true);
    expect(deps.api.createProject).toHaveBeenCalledTimes(1);
    expect(deps.api.recordPostSealAction).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: '01900000-0000-7000-8000-000000000701' }),
    );

    // Cross-tab race with stale partialProjectId = A while server already has projectId = B.
    const racedDeps = makeBaseExecDeps({
      checked: {
        confirmObligations: false,
        syncCrmDeal: false,
        createFinanceDraft: false,
        createProjectKickoff: true,
      },
    });
    racedDeps.execState.partialProjectId = '01900000-0000-7000-8000-000000000888';
    racedDeps.execState.frozenProjectDraft = racedDeps.projectDraft;
    racedDeps.api.getPostSealState = vi.fn(async () => ({
      state: {
        ...racedDeps.item.state,
        projectId: '01900000-0000-7000-8000-000000000999',
        persisted: true,
      },
    }));
    const racedRes = await executePostSealBundle(racedDeps);
    expect(racedRes.completedAll).toBe(true);
    expect(racedDeps.execState.partialProjectId).toBeNull();
    expect(racedDeps.execState.frozenProjectDraft).toBeNull();
    expect(racedDeps.api.createProject).not.toHaveBeenCalled();
    expect(racedDeps.api.createProjectTask).not.toHaveBeenCalled();
  });

  it('falls back to confirmed obligation counterpartyTaxCode when CRM/KYC has no tax code', () => {
    const resolved = resolvePostSealDrawerCounterparty({
      obligation: {
        id: 'obl-1',
        orgId: 'org-1',
        envelopeId: 'env-1',
        counterpartyName: 'Công ty Minh Anh',
        counterpartyTaxCode: '0312345678',
        effectiveDate: null,
        expiryDate: null,
        renewalNoticeDays: null,
        autoRenew: false,
        contractValue: '50000000',
        currency: 'VND',
        obligations: [],
        proposal: null,
        status: 'confirmed',
        promptVersion: null,
        createdBy: 'user-1',
        createdAt: '2026-12-25T09:00:00Z',
        confirmedBy: 'user-1',
        confirmedAt: '2026-12-25T10:00:00Z',
        updatedAt: '2026-12-25T10:00:00Z',
      },
      kycItems: [],
      quote: null,
      order: null,
    });
    expect(resolved).toEqual({
      buyerName: 'Công ty Minh Anh',
      buyerTaxCode: '0312345678',
    });
  });
});

describe('Wave 54C (#13041): PostSealApprovalDrawer rendering, 375px a11y, and VI/EN i18n', () => {
  it('renders cleanly in VI and EN with AI off, 44px touch targets, wrapping, and refuses confidential items', () => {
    const item = makePendingItem();
    const viHtml = renderWithProviders(
      'vi',
      <PostSealApprovalDrawer open onOpenChange={() => {}} slug="acme" item={item} canEdit />,
    );

    expect(viHtml).toContain('data-testid="post-seal-approval-drawer"');
    expect(viHtml).toContain('data-testid="post-seal-drawer-project-preview"');
    expect(viHtml).toContain('Duyệt bàn giao sau ký');
    expect(viHtml).toContain('Nhờ Vy điền nháp trọn bộ');
    expect(viHtml).toContain('Không cần bàn giao');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('min-w-0');
    expect(viHtml).toContain('[overflow-wrap:anywhere]');
    expect(viHtml).not.toContain('Hỏi Vy');
    expect(viHtml).not.toContain('Hỏi Ly');
    expect(viHtml).not.toContain('\u2014');

    const enHtml = renderWithProviders(
      'en',
      <PostSealApprovalDrawer open onOpenChange={() => {}} slug="acme" item={item} canEdit />,
    );
    expect(enHtml).toContain('Post-seal handoff approval');
    expect(enHtml).toContain('Mark No Ops Needed');
    expect(enHtml).not.toContain('\u2014');

    const hrHtml = renderWithProviders(
      'vi',
      <PostSealApprovalDrawer
        open
        onOpenChange={() => {}}
        slug="acme"
        item={makePendingItem({ sourceKind: 'hr_contract' })}
        canEdit
      />,
    );
    expect(hrHtml).toBe('');
  });

  it('has matching VI/EN i18n keys for today.items.sign.postSealPendingCount and postSealApprovalDrawer', () => {
    const viCatalog = catalog('vi');
    const enCatalog = catalog('en');

    expect(viCatalog.today.items.sign.postSealPendingCount).toContain('chờ bàn giao sau ký');
    expect(enCatalog.today.items.sign.postSealPendingCount).toContain('post-seal handoff');
    expect(viCatalog.sign.smartViews.pendingPostSeal).toBe('Chờ bàn giao sau ký');
    expect(enCatalog.sign.smartViews.pendingPostSeal).toBe('Pending post-seal ops');

    const flattenKeys = (obj: Record<string, unknown>, prefix = ''): string[] => {
      const out: string[] = [];
      for (const [k, v] of Object.entries(obj)) {
        const next = prefix ? `${prefix}.${k}` : k;
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          out.push(...flattenKeys(v as Record<string, unknown>, next));
        } else {
          out.push(next);
          expect(String(v), next).not.toContain('\u2014');
        }
      }
      return out.sort();
    };

    expect(flattenKeys(viCatalog.sign.postSealApprovalDrawer as Record<string, unknown>)).toEqual(
      flattenKeys(enCatalog.sign.postSealApprovalDrawer as Record<string, unknown>),
    );
  });
});
