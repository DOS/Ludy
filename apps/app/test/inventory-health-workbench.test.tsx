// SPDX-License-Identifier: AGPL-3.0-only
// Component, pure-helper, SSR & interactive DOM tests for Inventory Capital Health Workbench
// (Wave 8C-2, issue #11098): KPI strip, 4-bucket aging, slow/dead filter & truncation, COGS &
// GL 152-156 tie-out alerts, TT 48/2019 Art. 4 legal drawer, OPC zero-state, fail-closed RBAC,
// balanced TK 2294 top-up & reversal draft submission to Approval Queue, AI-off fallback, and zero "Hỏi Ly" UI.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  INVENTORY_PROVISION_LEGAL_CITATION_ID,
  JOURNAL_VOUCHER_COMMAND,
  type FinanceInventoryHealthCommentaryOut,
  type FinanceInventoryHealthOut,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ENTITY_ID = '0195b000-0000-7000-8000-0000000000e1';
const OTHER_ENTITY_ID = '0195b000-0000-7000-8000-0000000000e2';
const ITEM_DEAD_ID = '0195b000-0000-7000-8000-000000000101';
const ITEM_SLOW_ID = '0195b000-0000-7000-8000-000000000102';
const ITEM_NEG_ID = '0195b000-0000-7000-8000-000000000103';
const ITEM_UNPRICED_ID = '0195b000-0000-7000-8000-000000000104';
const PROPOSAL_ID = '0195b000-0000-7000-8000-000000000999';

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  aiStatus: 'off' as 'unknown' | 'ready' | 'off' | 'budgetStop',
  workbench: null as FinanceInventoryHealthOut | null,
  commentary: null as FinanceInventoryHealthCommentaryOut | null,
  requests: [] as Array<unknown>,
  sheets: new Map<string, { finalFocus: unknown }>(),
  requestError: null as unknown,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    hash,
    search,
    className,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    hash?: string;
    search?: Record<string, string>;
    className?: string;
    children: ReactNode;
  } & Record<string, unknown>) => {
    let href = to;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        href = href.replace(`$${k}`, v);
      }
    }
    if (search && Object.keys(search).length > 0) {
      const qs = new URLSearchParams(search).toString();
      if (qs) href = `${href}?${qs}`;
    }
    if (hash) href = `${href}#${hash}`;
    return (
      <a href={href} className={className} {...rest}>
        {children}
      </a>
    );
  },
}));

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({ status: state.aiStatus, resetAt: null, percent: null }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({
            queryKey: path,
            queryFn: async () => {
              const joined = path.join('.');
              if (joined === 'financeInventoryHealth.workbench') return state.workbench;
              if (joined === 'financeInventoryHealth.commentary') return state.commentary;
              return null;
            },
            retryOnMount: false,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      inbox: {
        request: async (payload: unknown) => {
          state.requests.push(payload);
          if (state.requestError) throw state.requestError;
          return { proposalId: PROPOSAL_ID };
        },
      },
    },
    queryClient: state.qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <div data-testid="sheet-root">{children}</div> : null,
  SheetContent: ({
    children,
    finalFocus,
    closeLabel: _closeLabel,
    'data-peek-sheet': peekId,
    ...rest
  }: {
    children: ReactNode;
    finalFocus?: unknown;
    closeLabel?: string;
    'data-peek-sheet'?: string;
  } & Record<string, unknown>) => {
    const key =
      peekId ?? (typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined);
    if (key) state.sheets.set(key, { finalFocus });
    return (
      <div data-peek-sheet={peekId} {...rest}>
        {children}
      </div>
    );
  },
  SheetHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SheetBody: ({ children, ...rest }: { children: ReactNode } & Record<string, unknown>) => (
    <div data-slot="sheet-body" {...rest}>
      {children}
    </div>
  ),
  SheetFooter: ({ children, ...rest }: { children: ReactNode } & Record<string, unknown>) => (
    <div data-slot="sheet-footer" {...rest}>
      {children}
    </div>
  ),
  SheetTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  SheetDescription: ({ id, children }: { id?: string; children: ReactNode }) => (
    <p id={id}>{children}</p>
  ),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  InventoryHealthWorkbench,
  buildInventoryProvisionDraft,
  buildInventoryProvisionIdempotencyKey,
  clampAgingBarPct,
  filterSlowDeadSkus,
  getProvisionBlockingReasons,
  inventoryHealthFingerprint,
  isAuthorizedForInventoryProvision,
  isBalancedProvisionDraft,
  isEmptyInventoryHealth,
  isInventoryProvisionConflictError,
  normalizeWholeVndTarget,
} = await import('../src/components/finance/inventory-health-workbench.tsx');

function sampleWorkbench(
  overrides: Partial<FinanceInventoryHealthOut> = {},
): FinanceInventoryHealthOut {
  return {
    period: '2026-11',
    from: '2026-11-01',
    to: '2026-11-30',
    flowTo: '2026-11-30',
    asOf: '2026-11-30',
    legalEntityId: ENTITY_ID,
    regime: 'tt99',
    costingMethod: 'monthly_weighted_average',
    gl: {
      gl152: '50000000',
      gl153: '10000000',
      gl155: '0',
      gl156: '240000000',
      glInventoryGross: '300000000',
      existingProvision2294: '20000000',
      negative2294Anomaly: false,
      glInventoryNet: '280000000',
      waitingShortage1381: '0',
      subledger156Value: '240000000',
      subledgerTotalValue: '300000000',
      reconciliationGap156: '0',
      glSubledgerMismatch: false,
      periodCogs: '180000000',
      periodDays: 30,
      dioDays: '50.0',
    },
    aging: {
      buckets: {
        active_0_59: { skuCount: 8, closingValue: '190000000', sharePct: '63.33' },
        slow_60_89: { skuCount: 1, closingValue: '30000000', sharePct: '10.00' },
        stagnant_90_179: { skuCount: 0, closingValue: '0', sharePct: '0.00' },
        dead_180_plus: { skuCount: 1, closingValue: '80000000', sharePct: '26.67' },
        unknown_age: { skuCount: 0, closingValue: '0', sharePct: '0.00' },
      },
      positiveSkuCount: 10,
      positiveStockValue: '300000000',
      slowDeadTotalCount: 2,
      slowDeadReturnedCount: 2,
      slowDeadTruncated: false,
      slowDeadTotalValue: '110000000',
      stagnantAndDeadValue: '80000000',
      dead180PlusValue: '80000000',
      neverSoldCount: 1,
      neverSoldValue: '80000000',
    },
    slowDeadSkus: [
      {
        itemId: ITEM_DEAD_ID,
        code: 'SP-DEAD-01',
        name: 'Linh kiện mẫu cũ 2025',
        unit: 'cái',
        stockAccount: '156',
        closingQuantity: '40',
        closingValue: '80000000',
        unitCost: '2000000',
        lastOutDate: null,
        lastInDate: '2026-04-01',
        daysIdle: 243,
        neverSold: true,
        bucket: 'dead_180_plus',
      },
      {
        itemId: ITEM_SLOW_ID,
        code: 'SP-SLOW-02',
        name: 'Phụ kiện đóng gói mùa cũ',
        unit: 'hộp',
        stockAccount: '156',
        closingQuantity: '100',
        closingValue: '30000000',
        unitCost: '300000',
        lastOutDate: '2026-09-20',
        lastInDate: '2026-08-01',
        daysIdle: 71,
        neverSold: false,
        bucket: 'slow_60_89',
      },
    ],
    negativeStockSkus: [],
    unpricedSkus: [],
    cogsHealth: {
      status: 'healthy',
      negativeStockCount: 0,
      negativeStockReturnedCount: 0,
      negativeStockTruncated: false,
      totalEstimatedUnderstatedCogsVnd: '0',
      unpricedCount: 0,
      unpricedReturnedCount: 0,
      unpricedTruncated: false,
      lastClosedMonth: '2026-10',
      unclosedMonths: [],
      unpostedProvisionalCogsVnd: '0',
    },
    provisionHint: {
      legalCitationId: INVENTORY_PROVISION_LEGAL_CITATION_ID,
      existing2294Balance: '20000000',
      stagnantAndDeadValue: '80000000',
      dead180PlusValue: '80000000',
      prerequisites: {
        hasNegativeStock: false,
        hasUnpricedMoves: false,
        hasUnclosedPriorPeriods: false,
        waitingShortage1381: '0',
        hasWaitingShortage1381: false,
        periodLockedForAsOf: false,
        negative2294Anomaly: false,
        readyForProposal: true,
      },
      proposalTag: '[DPHTK:2026-11-30]',
      pendingProposalId: null,
      accounts: {
        expense: '632',
        provision: '2294',
      },
      requiresHumanApproval: true,
    },
    itemsScanned: 10,
    itemsTruncated: false,
    ...overrides,
  };
}

function emptyWorkbench(): FinanceInventoryHealthOut {
  return sampleWorkbench({
    gl: {
      gl152: '0',
      gl153: '0',
      gl155: '0',
      gl156: '0',
      glInventoryGross: '0',
      existingProvision2294: '0',
      negative2294Anomaly: false,
      glInventoryNet: '0',
      waitingShortage1381: '0',
      subledger156Value: '0',
      subledgerTotalValue: '0',
      reconciliationGap156: '0',
      glSubledgerMismatch: false,
      periodCogs: '0',
      periodDays: 30,
      dioDays: null,
    },
    aging: {
      buckets: {
        active_0_59: { skuCount: 0, closingValue: '0', sharePct: '0.00' },
        slow_60_89: { skuCount: 0, closingValue: '0', sharePct: '0.00' },
        stagnant_90_179: { skuCount: 0, closingValue: '0', sharePct: '0.00' },
        dead_180_plus: { skuCount: 0, closingValue: '0', sharePct: '0.00' },
        unknown_age: { skuCount: 0, closingValue: '0', sharePct: '0.00' },
      },
      positiveSkuCount: 0,
      positiveStockValue: '0',
      slowDeadTotalCount: 0,
      slowDeadReturnedCount: 0,
      slowDeadTruncated: false,
      slowDeadTotalValue: '0',
      stagnantAndDeadValue: '0',
      dead180PlusValue: '0',
      neverSoldCount: 0,
      neverSoldValue: '0',
    },
    slowDeadSkus: [],
    itemsScanned: 0,
    itemsTruncated: false,
  });
}

function collectKeyPaths(node: unknown, prefix = ''): string[] {
  if (typeof node === 'string') return [prefix];
  if (!node || typeof node !== 'object') return [];
  return Object.entries(node as Record<string, unknown>)
    .flatMap(([k, v]) => collectKeyPaths(v, prefix ? `${prefix}.${k}` : k))
    .sort();
}

function renderSsr(opts: {
  workbench: FinanceInventoryHealthOut;
  locale?: 'vi' | 'en';
  role?: string | null;
  orgLoaded?: boolean;
  legalEntityId?: string;
  aiStatus?: 'unknown' | 'ready' | 'off' | 'budgetStop';
  commentary?: FinanceInventoryHealthCommentaryOut;
  commentaryKeyOverride?: string;
}): string {
  state.qc.clear();
  state.aiStatus = opts.aiStatus ?? 'off';
  state.qc.setQueryData(['financeInventoryHealth', 'workbench'], opts.workbench);
  if (opts.commentary) {
    const fp = opts.commentaryKeyOverride ?? inventoryHealthFingerprint(opts.workbench);
    state.qc.setQueryData(['financeInventoryHealth', 'commentary', fp], opts.commentary);
  }
  const locale = opts.locale ?? 'vi';
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <InventoryHealthWorkbench
          slug="demo"
          legalEntityId={opts.legalEntityId ?? ENTITY_ID}
          ready
          role={opts.role === undefined ? 'owner' : opts.role}
          orgLoaded={opts.orgLoaded ?? true}
        />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function typeInput(node: FakeDomNode, value: string): void {
  (node as unknown as { value: string }).value = value;
  const propsKey = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
  const reactProps = propsKey
    ? ((node as unknown as Record<string, unknown>)[propsKey] as {
        onChange?: (e: { target: { value: string }; currentTarget: { value: string } }) => void;
      })
    : undefined;
  if (reactProps?.onChange) {
    reactProps.onChange({ target: { value }, currentTarget: { value } });
    return;
  }
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

beforeEach(() => {
  state.qc?.clear();
  state.aiStatus = 'off';
  state.workbench = null;
  state.commentary = null;
  state.requests.length = 0;
  state.sheets.clear();
  state.requestError = null;
});

describe('inventory-health-workbench pure helpers (#11098)', () => {
  it('enforces fail-closed RBAC until org role is loaded and denies viewers', () => {
    expect(isAuthorizedForInventoryProvision('owner', false)).toBe(false);
    expect(isAuthorizedForInventoryProvision(undefined, false)).toBe(false);
    expect(isAuthorizedForInventoryProvision('viewer', true)).toBe(false);
    expect(isAuthorizedForInventoryProvision(null, true)).toBe(false);
    expect(isAuthorizedForInventoryProvision('owner', true)).toBe(true);
    expect(isAuthorizedForInventoryProvision('admin', true)).toBe(true);
    expect(isAuthorizedForInventoryProvision('member', true)).toBe(true);
  });

  it('normalizes non-negative whole-VND targets strictly per locale and builds balanced top-up (632/2294) & reversal (2294/632) drafts', () => {
    expect(normalizeWholeVndTarget('0', 'vi')).toBe('0');
    expect(normalizeWholeVndTarget('35.000.000', 'vi')).toBe('35000000');
    expect(normalizeWholeVndTarget('35 000 000', 'vi')).toBe('35000000');
    expect(normalizeWholeVndTarget('15,000', 'vi')).toBeNull();
    expect(normalizeWholeVndTarget('35,000,000', 'vi')).toBeNull();
    expect(normalizeWholeVndTarget('35,000,000', 'en')).toBe('35000000');
    expect(normalizeWholeVndTarget('35 000 000', 'en')).toBe('35000000');
    expect(normalizeWholeVndTarget('15.000', 'en')).toBeNull();
    expect(normalizeWholeVndTarget('35.000.000', 'en')).toBeNull();
    expect(normalizeWholeVndTarget('-1000', 'vi')).toBeNull();
    expect(normalizeWholeVndTarget('12.5', 'vi')).toBeNull();
    expect(normalizeWholeVndTarget('abc', 'vi')).toBeNull();
    expect(normalizeWholeVndTarget('1000000000000000', 'vi')).toBeNull();

    // Top-up: existing 20M -> target 35M => Dr 632 15M / Cr 2294 15M
    const topUp = buildInventoryProvisionDraft({
      asOf: '2026-11-30',
      legalEntityId: ENTITY_ID,
      proposalTag: '[DPHTK:2026-11-30]',
      existing2294Balance: '20000000',
      negative2294Anomaly: false,
      targetProvisionText: '35.000.000',
      note: 'Biên bản NRV Q4',
      accounts: { expense: '632', provision: '2294' },
      locale: 'vi',
    });
    expect(topUp.ok).toBe(true);
    if (topUp.ok) {
      expect(topUp.direction).toBe('top_up');
      expect(topUp.amount).toBe('15000000');
      expect(topUp.lines[0]).toMatchObject({ account: '632', debit: '15000000', credit: '0' });
      expect(topUp.lines[1]).toMatchObject({ account: '2294', debit: '0', credit: '15000000' });
      expect(topUp.description.startsWith('[DPHTK:2026-11-30]')).toBe(true);
      expect(topUp.description).toContain('Biên bản NRV Q4');
      expect(isBalancedProvisionDraft(topUp, '[DPHTK:2026-11-30]')).toBe(true);
    }

    // Reversal: existing 20M -> target 0 => Dr 2294 20M / Cr 632 20M
    const reversal = buildInventoryProvisionDraft({
      asOf: '2026-11-30',
      legalEntityId: ENTITY_ID,
      proposalTag: '[DPHTK:2026-11-30]',
      existing2294Balance: '20000000',
      negative2294Anomaly: false,
      targetProvisionText: '0',
      accounts: { expense: '632', provision: '2294' },
      locale: 'vi',
    });
    expect(reversal.ok).toBe(true);
    if (reversal.ok) {
      expect(reversal.direction).toBe('reversal');
      expect(reversal.amount).toBe('20000000');
      expect(reversal.lines[0]).toMatchObject({ account: '2294', debit: '20000000', credit: '0' });
      expect(reversal.lines[1]).toMatchObject({ account: '632', debit: '0', credit: '20000000' });
      expect(isBalancedProvisionDraft(reversal, '[DPHTK:2026-11-30]')).toBe(true);
    }

    // No change when target === existing
    const noChange = buildInventoryProvisionDraft({
      asOf: '2026-11-30',
      legalEntityId: ENTITY_ID,
      proposalTag: '[DPHTK:2026-11-30]',
      existing2294Balance: '20000000',
      negative2294Anomaly: false,
      targetProvisionText: '20000000',
      accounts: { expense: '632', provision: '2294' },
      locale: 'vi',
    });
    expect(noChange).toEqual({ ok: false, reason: 'no_change' });

    // Negative 2294 anomaly rejected
    const anomaly = buildInventoryProvisionDraft({
      asOf: '2026-11-30',
      legalEntityId: ENTITY_ID,
      proposalTag: '[DPHTK:2026-11-30]',
      existing2294Balance: '-5000000',
      negative2294Anomaly: true,
      targetProvisionText: '10000000',
      accounts: { expense: '632', provision: '2294' },
      locale: 'vi',
    });
    expect(anomaly).toEqual({ ok: false, reason: 'negative_2294_anomaly' });
  });

  it('detects OPC zero-state, clamps bar pct, filters slow/dead buckets, and computes deterministic fingerprints', () => {
    expect(isEmptyInventoryHealth(emptyWorkbench())).toBe(true);
    expect(isEmptyInventoryHealth(sampleWorkbench())).toBe(false);
    expect(
      isEmptyInventoryHealth(
        sampleWorkbench({
          itemsScanned: 0,
          gl: { ...emptyWorkbench().gl, gl156: '5000000', glInventoryGross: '5000000' },
        }),
      ),
    ).toBe(false);

    expect(clampAgingBarPct('-4')).toBe(0);
    expect(clampAgingBarPct('26.67')).toBe(26.7);
    expect(clampAgingBarPct('125')).toBe(100);

    const wb = sampleWorkbench();
    expect(filterSlowDeadSkus(wb.slowDeadSkus, 'all')).toHaveLength(2);
    expect(filterSlowDeadSkus(wb.slowDeadSkus, 'dead_180_plus')).toHaveLength(1);
    expect(filterSlowDeadSkus(wb.slowDeadSkus, 'slow_60_89')).toHaveLength(1);
    expect(filterSlowDeadSkus(wb.slowDeadSkus, 'stagnant_90_179')).toHaveLength(0);

    const fp1 = inventoryHealthFingerprint(wb);
    const fp2 = inventoryHealthFingerprint(sampleWorkbench({ legalEntityId: OTHER_ENTITY_ID }));
    const fp3 = inventoryHealthFingerprint(
      sampleWorkbench({ gl: { ...wb.gl, existingProvision2294: '25000000' } }),
    );
    expect(fp1).not.toBe(fp2);
    expect(fp1).not.toBe(fp3);

    const blocked = sampleWorkbench({
      itemsTruncated: true,
      provisionHint: {
        ...wb.provisionHint,
        pendingProposalId: PROPOSAL_ID,
        prerequisites: {
          hasNegativeStock: true,
          hasUnpricedMoves: true,
          hasUnclosedPriorPeriods: true,
          waitingShortage1381: '500000',
          hasWaitingShortage1381: true,
          periodLockedForAsOf: true,
          negative2294Anomaly: true,
          readyForProposal: false,
        },
      },
    });
    expect(getProvisionBlockingReasons(blocked, PROPOSAL_ID)).toEqual([
      'items_truncated',
      'period_locked',
      'pending_proposal',
      'negative_stock',
      'unpriced_moves',
      'unclosed_prior_periods',
      'waiting_shortage_1381',
      'negative_2294_anomaly',
    ]);
  });
});

describe('InventoryHealthWorkbench SSR & i18n compliance (#11098)', () => {
  it('renders KPI strip, 4-bucket aging bar, slow/dead table, TT48 legal badge, mobile wrapping, and zero Hoi Ly buttons', () => {
    const html = renderSsr({ workbench: sampleWorkbench(), locale: 'vi', role: 'owner' });
    expect(html).toContain('data-testid="inventory-health-kpi-strip"');
    expect(html).toContain('50 ngày');
    expect(html).toContain('data-testid="inventory-health-aging-bar"');
    expect(html).toContain('0-59 ngày (Bình thường)');
    expect(html).toContain('60-89 ngày (Chậm)');
    expect(html).toContain('90-179 ngày (Tồn đọng)');
    expect(html).toContain('180+ ngày (Tồn chết)');
    expect(html).toContain('SP-DEAD-01');
    expect(html).toContain('Chưa phát sinh bán');
    expect(html).toContain('data-legal-ref-id="vn/tt/48-2019-btc/art-4"');
    expect(html).toContain('TT 48/2019/TT-BTC Điều 4');
    expect(html).toContain('data-testid="inventory-health-ly-commentary"');
    expect(html).toContain('data-ai-mode="fallback"');
    expect(html).toContain('min-h-11');
    expect(html).toContain('h-auto');
    expect(html).not.toMatch(/Hỏi\s+Ly|Hoi\s+Ly|Ask\s+Ly/i);
  });

  it('renders negative stock, unpriced moves, unclosed prior periods, TK 1381 shortage, GL 156 gap, and truncation alerts', () => {
    const wb = sampleWorkbench({
      itemsTruncated: true,
      gl: {
        ...sampleWorkbench().gl,
        waitingShortage1381: '3500000',
        subledger156Value: '230000000',
        reconciliationGap156: '10000000',
        glSubledgerMismatch: true,
      },
      aging: {
        ...sampleWorkbench().aging,
        slowDeadTruncated: true,
        slowDeadTotalCount: 65,
        slowDeadReturnedCount: 50,
      },
      negativeStockSkus: [
        {
          itemId: ITEM_NEG_ID,
          code: 'SP-NEG-01',
          name: 'Hàng xuất trước nhập sau',
          unit: 'cái',
          stockAccount: '156',
          closingQuantity: '-5',
          shortfallQuantity: '5',
          estimatedUnitCost: '1000000',
          estimatedUnderstatedCogsVnd: '5000000',
          blocksStockClose: true,
        },
      ],
      unpricedSkus: [
        {
          itemId: ITEM_UNPRICED_ID,
          code: 'SP-UNP-01',
          name: 'Hàng chưa có đơn giá',
          unit: 'kg',
          stockAccount: '156',
          outQuantity: '12',
          closingQuantity: '0',
          blocksStockClose: true,
        },
      ],
      cogsHealth: {
        status: 'critical',
        negativeStockCount: 1,
        negativeStockReturnedCount: 1,
        negativeStockTruncated: false,
        totalEstimatedUnderstatedCogsVnd: '5000000',
        unpricedCount: 1,
        unpricedReturnedCount: 1,
        unpricedTruncated: false,
        lastClosedMonth: '2026-08',
        unclosedMonths: ['2026-09', '2026-10'],
        unpostedProvisionalCogsVnd: '45000000',
      },
      provisionHint: {
        ...sampleWorkbench().provisionHint,
        pendingProposalId: PROPOSAL_ID,
        prerequisites: {
          hasNegativeStock: true,
          hasUnpricedMoves: true,
          hasUnclosedPriorPeriods: true,
          waitingShortage1381: '3500000',
          hasWaitingShortage1381: true,
          periodLockedForAsOf: true,
          negative2294Anomaly: false,
          readyForProposal: false,
        },
      },
    });
    const html = renderSsr({ workbench: wb, locale: 'vi', role: 'owner' });
    expect(html).toContain('data-testid="inventory-health-items-truncated-warning"');
    expect(html).toContain('data-testid="inventory-health-slow-dead-truncated"');
    expect(html).toContain('data-testid="inventory-health-negative-stock-alert"');
    expect(html).toContain('SP-NEG-01');
    expect(html).toContain('data-testid="inventory-health-unpriced-alert"');
    expect(html).toContain('SP-UNP-01');
    expect(html).toContain('data-testid="inventory-health-unclosed-periods-alert"');
    expect(html).toContain('2026-09, 2026-10');
    expect(html).toContain('data-testid="inventory-health-shortage-1381-alert"');
    expect(html).toContain('data-testid="inventory-health-cogs-gl-gap-alert"');
    expect(html).toContain('TK 156 lệch thẻ kho');
    expect(html).toContain('account=156');
    expect(html).toContain('period=2026-11');
    expect(html).toContain('data-testid="inventory-health-provision-blocked"');
    expect(html).toContain(`/demo/inbox/${PROPOSAL_ID}`);
    expect(html).toContain('data-testid="inventory-health-block-items_truncated"');
    expect(html).toContain('data-testid="inventory-health-block-period_locked"');
    expect(html).toContain('data-testid="inventory-health-block-negative_stock"');

    // GL-156-only warning renders alert inside COGS card and never shows false shortage alert on negative 1381
    const glOnlyWarning = sampleWorkbench({
      gl: {
        ...sampleWorkbench().gl,
        waitingShortage1381: '-2000000',
        subledger156Value: '235000000',
        reconciliationGap156: '5000000',
        glSubledgerMismatch: true,
      },
      cogsHealth: {
        ...sampleWorkbench().cogsHealth,
        status: 'warning',
      },
      provisionHint: {
        ...sampleWorkbench().provisionHint,
        prerequisites: {
          ...sampleWorkbench().provisionHint.prerequisites,
          waitingShortage1381: '-2000000',
          hasWaitingShortage1381: false,
        },
      },
    });
    const glOnlyHtml = renderSsr({ workbench: glOnlyWarning, locale: 'vi', role: 'owner' });
    expect(glOnlyHtml).toContain('data-testid="inventory-health-cogs-gl-gap-alert"');
    expect(glOnlyHtml).not.toContain('data-testid="inventory-health-shortage-1381-alert"');
  });

  it('renders clean OPC zero-state when entity has no items and zero GL 152-156 balance', () => {
    const html = renderSsr({ workbench: emptyWorkbench(), locale: 'vi', role: 'owner' });
    expect(html).toContain('data-testid="inventory-health-empty"');
    expect(html).toContain('Chưa có tồn kho hoặc số dư TK 152-156');
    expect(html).toContain('href="/demo/documents"');
    expect(html).not.toContain('data-testid="inventory-health-kpi-strip"');
  });

  it('enforces fail-closed RBAC for viewers and while orgLoaded is false', () => {
    const viewerHtml = renderSsr({
      workbench: sampleWorkbench(),
      locale: 'vi',
      role: 'viewer',
      orgLoaded: true,
    });
    expect(viewerHtml).toContain('data-testid="inventory-health-provision-readonly-notice"');
    expect(viewerHtml).toMatch(/disabled=""[^>]*data-testid="inventory-health-open-provision-btn"/);

    const loadingOrgHtml = renderSsr({
      workbench: sampleWorkbench(),
      locale: 'vi',
      role: 'owner',
      orgLoaded: false,
    });
    expect(loadingOrgHtml).toMatch(/disabled=""[^>]*data-testid="inventory-health-open-provision-btn"/);
  });

  it('renders AI commentary only when AI is ready & fingerprint/scope match, with deterministic fallback otherwise', () => {
    const aiCommentary: FinanceInventoryHealthCommentaryOut = {
      ai: 'used',
      summary: 'Cần rà soát tồn chết 80 triệu đồng trên mã SP-DEAD-01 và đánh giá NRV cho TK 2294.',
      fallback: false,
    };
    const aiHtml = renderSsr({
      workbench: sampleWorkbench(),
      aiStatus: 'ready',
      commentary: aiCommentary,
    });
    expect(aiHtml).toContain('data-ai-mode="ai"');
    expect(aiHtml).toContain('SP-DEAD-01');

    const staleFpHtml = renderSsr({
      workbench: sampleWorkbench(),
      aiStatus: 'ready',
      commentary: aiCommentary,
      commentaryKeyOverride: 'stale-fp',
    });
    expect(staleFpHtml).toContain('data-ai-mode="fallback"');
    expect(staleFpHtml).not.toContain('Cần rà soát tồn chết 80 triệu đồng trên mã SP-DEAD-01');

    const budgetStopHtml = renderSsr({
      workbench: sampleWorkbench(),
      aiStatus: 'budgetStop',
      commentary: aiCommentary,
    });
    expect(budgetStopHtml).toContain('data-ai-mode="fallback"');
    expect(budgetStopHtml).not.toContain('data-testid="load-error"');
  });

  it('maintains 100% VI/EN i18n parity and zero forbidden terminology', () => {
    expect(collectKeyPaths(viMessages.stock.tabs)).toEqual(collectKeyPaths(en.stock.tabs));
    expect(collectKeyPaths(viMessages.stock.health)).toEqual(collectKeyPaths(en.stock.health));

    const viJson = JSON.stringify(viMessages.stock.health);
    expect(viJson.toLowerCase()).not.toContain('hỏi ly');
    expect(viJson.toLowerCase()).not.toContain('hoi ly');
    expect(viJson.toLowerCase()).not.toContain('trợ lý');
    expect(viJson).not.toContain('Hộp duyệt');
    expect(viJson).not.toContain('Hộp thư');
    expect(viJson).not.toContain('—');

    const enJson = JSON.stringify(en.stock.health);
    expect(enJson.toLowerCase()).not.toContain('ask ly');
    expect(enJson.toLowerCase()).not.toContain('assistant');
    expect(enJson).not.toContain('—');
  });
});

describe('InventoryHealthWorkbench interactive DOM flows (#11098)', () => {
  let harness: ReturnType<typeof createScopedDomHarness>;

  beforeEach(() => {
    harness = createScopedDomHarness();
    harness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  });

  afterEach(async () => {
    await harness.teardownScopedDom();
  });

  it('opens TT48 legal drawer with finalFocus, filters slow/dead SKUs, previews 632/2294 top-up & 2294/632 reversal, and submits to Approval Queue', async () => {
    state.workbench = sampleWorkbench();
    state.aiStatus = 'off';

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <InventoryHealthWorkbench
              slug="demo"
              legalEntityId={ENTITY_ID}
              ready
              role="owner"
              orgLoaded
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Zero auto-posts on page load
    expect(state.requests).toHaveLength(0);

    // 1. Filter slow/dead table to 180d+ only
    const deadFilterBtn = container.querySelector('[data-testid="inventory-health-filter-dead_180_plus"]')!;
    await act(async () => {
      clickNode(deadFilterBtn);
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="inventory-health-slow-row-SP-DEAD-01"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="inventory-health-slow-row-SP-SLOW-02"]')).toBeNull();

    // 2. Open TT 48/2019 Art. 4 LegalCitationBadge -> shared LegalArticleDrawer
    const legalBtn = container.querySelector('[data-testid="inventory-health-legal-citation-btn"]')!;
    expect(legalBtn.getAttribute('aria-expanded')).toBe('false');
    expect(legalBtn.getAttribute('aria-controls')).toBeNull();
    await act(async () => {
      clickNode(legalBtn);
      await Promise.resolve();
    });
    expect(legalBtn.getAttribute('aria-expanded')).toBe('true');
    expect(legalBtn.getAttribute('aria-controls')).toBeTruthy();
    const legalDrawer = container.querySelector('[data-testid="inventory-health-legal-drawer"]');
    expect(legalDrawer).not.toBeNull();
    expect(legalDrawer?.textContent).toContain('TT 48/2019/TT-BTC Điều 4');
    const legalFinalFocus = state.sheets.get('inventory-health-legal-drawer')?.finalFocus as
      | (() => unknown)
      | undefined;
    expect(typeof legalFinalFocus).toBe('function');
    expect(legalFinalFocus?.()).toBe(legalBtn);

    // 3. Open TK 2294 Draft Provision PeekSheet
    const openBtn = container.querySelector('[data-testid="inventory-health-open-provision-btn"]')!;
    expect(openBtn.getAttribute('aria-expanded')).toBe('false');
    expect(openBtn.getAttribute('aria-controls')).toBeNull();
    await act(async () => {
      clickNode(openBtn);
      await Promise.resolve();
    });
    expect(openBtn.getAttribute('aria-expanded')).toBe('true');
    expect(openBtn.getAttribute('aria-controls')).toBeTruthy();
    const sheet = container.querySelector('[data-testid="inventory-health-provision-sheet"]');
    expect(sheet).not.toBeNull();
    expect(state.requests).toHaveLength(0);

    // 4. Enter target 10.000.000 (< existing 20M) -> reversal preview (Nợ 2294 / Có 632)
    const targetInput = container.querySelector('[data-testid="inventory-health-target-provision-input"]')!;
    await act(async () => {
      typeInput(targetInput, '10.000.000');
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="inventory-health-draft-direction-badge"]')?.textContent,
    ).toContain('Hoàn nhập dự phòng (Nợ 2294 / Có 632)');

    // 5. Enter target 35.000.000 (> existing 20M) -> top-up preview (Nợ 632 / Có 2294) & submit
    await act(async () => {
      typeInput(targetInput, '35.000.000');
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="inventory-health-draft-direction-badge"]')?.textContent,
    ).toContain('Trích lập bổ sung (Nợ 632 / Có 2294)');

    const submitBtn = container.querySelector('[data-testid="inventory-health-submit-provision-btn"]')!;
    await act(async () => {
      clickNode(submitBtn);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(state.requests).toHaveLength(1);
    const submitted = state.requests[0] as {
      command: string;
      idempotencyKey: string;
      input: {
        date: string;
        legalEntityId: string;
        description: string;
        lines: Array<{ account: string; debit: string; credit: string }>;
      };
    };
    expect(submitted.command).toBe(JOURNAL_VOUCHER_COMMAND);
    expect(submitted.idempotencyKey).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(submitted.idempotencyKey).toBe(
      buildInventoryProvisionIdempotencyKey({
        legalEntityId: ENTITY_ID,
        asOf: '2026-11-30',
        existing2294Balance: '20000000',
        targetWholeVnd: '35000000',
      }),
    );
    expect(submitted.input.date).toBe('2026-11-30');
    expect(submitted.input.legalEntityId).toBe(ENTITY_ID);
    expect(submitted.input.description.startsWith('[DPHTK:2026-11-30]')).toBe(true);
    expect(submitted.input.lines).toHaveLength(2);
    expect(submitted.input.lines[0]).toMatchObject({ account: '632', debit: '15000000', credit: '0' });
    expect(submitted.input.lines[1]).toMatchObject({ account: '2294', debit: '0', credit: '15000000' });

    const createdAlert = container.querySelector('[data-testid="inventory-health-provision-created"]');
    expect(createdAlert).not.toBeNull();
    const createdLink = container.querySelector('[data-testid="inventory-health-created-proposal-link"]');
    expect(createdLink?.getAttribute('href')).toBe(`/demo/inbox/${PROPOSAL_ID}`);
  });

  it('derives deterministic cross-user TK 2294 idempotencyKey and invalidates workbench on 409 conflict (#11233)', async () => {
    const k1 = buildInventoryProvisionIdempotencyKey({
      legalEntityId: ENTITY_ID,
      asOf: '2026-11-30',
      existing2294Balance: '20000000',
      targetWholeVnd: '35000000',
    });
    const k2 = buildInventoryProvisionIdempotencyKey({
      legalEntityId: ENTITY_ID,
      asOf: '2026-11-30',
      existing2294Balance: '20000000',
      targetWholeVnd: '35000000',
    });
    const kDiffTarget = buildInventoryProvisionIdempotencyKey({
      legalEntityId: ENTITY_ID,
      asOf: '2026-11-30',
      existing2294Balance: '20000000',
      targetWholeVnd: '40000000',
    });
    const kDiffEntity = buildInventoryProvisionIdempotencyKey({
      legalEntityId: OTHER_ENTITY_ID,
      asOf: '2026-11-30',
      existing2294Balance: '20000000',
      targetWholeVnd: '35000000',
    });
    expect(k1).toBe(k2);
    expect(k1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(k1).not.toBe(kDiffTarget);
    expect(k1).not.toBe(kDiffEntity);

    expect(isInventoryProvisionConflictError({ status: 409 })).toBe(true);
    expect(isInventoryProvisionConflictError({ code: 'DUPLICATE_PROVISION_PROPOSAL' })).toBe(true);
    expect(isInventoryProvisionConflictError({ data: { code: 'CONFLICT' } })).toBe(true);
    expect(isInventoryProvisionConflictError({ status: 422, code: 'VOUCHER_INVALID' })).toBe(false);
    expect(isInventoryProvisionConflictError(new Error('network'))).toBe(false);

    // Concurrent 409 conflict invalidates financeInventoryHealth.workbench immediately (never AI commentary)
    state.workbench = sampleWorkbench();
    state.aiStatus = 'off';
    state.requestError = Object.assign(new Error('Duplicate provision proposal'), {
      status: 409,
      code: 'DUPLICATE_PROVISION_PROPOSAL',
    });
    const invalidateSpy = vi.spyOn(state.qc, 'invalidateQueries').mockResolvedValue(undefined);

    try {
      const container = document.createElement('div') as unknown as FakeDomNode;
      document.body.appendChild(container as unknown as Node);
      const root = createRoot(container as unknown as Element);
      harness.setMountedRoot(root);

      await act(async () => {
        root.render(
          <QueryClientProvider client={state.qc}>
            <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
              <InventoryHealthWorkbench
                slug="demo"
                legalEntityId={ENTITY_ID}
                ready
                role="owner"
                orgLoaded
              />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const openSheetBtn = container.querySelector('[data-testid="inventory-health-open-provision-btn"]')!;
      await act(async () => {
        clickNode(openSheetBtn);
        await Promise.resolve();
      });
      const targetInput = container.querySelector('[data-testid="inventory-health-target-provision-input"]')!;
      await act(async () => {
        typeInput(targetInput, '35.000.000');
        await Promise.resolve();
      });

      invalidateSpy.mockClear();
      const submitBtn = container.querySelector('[data-testid="inventory-health-submit-provision-btn"]')!;
      await act(async () => {
        clickNode(submitBtn);
        await Promise.resolve();
        await Promise.resolve();
      });

      const invalidatedKeys = invalidateSpy.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey));
      expect(invalidatedKeys).toContain(JSON.stringify(['financeInventoryHealth', 'workbench']));
      expect(invalidatedKeys).toContain(JSON.stringify(['inbox', 'list']));
      expect(invalidatedKeys).not.toContain(JSON.stringify(['financeInventoryHealth', 'commentary']));
    } finally {
      invalidateSpy.mockRestore();
      state.requestError = null;
    }
  });
});
