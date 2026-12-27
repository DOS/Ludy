// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM/SSR tests for Wave 29-3 (Refs #13188):
// - Pure costing helpers (validation, code derivation, inheritance, period mapping, formula-safe CSV)
// - FinanceCostingPage 4th tab "Projects & Contracts" (Month/Quarter/YTD, 5-KPI strip, filters,
//   Unassigned reconciliation tie-out banner, truncation notice, Ledger drilldowns, Vy handoff,
//   fail-closed orgMatchesSlug reset)
// - Finance Inbox review cards (VoucherCard, JournalVoucherCard, ExpenseClaimProposalCard)
//   rendering effective costObject tags (including voucher-level inheritance & explicit null opt-out)
// - 44px mobile touch targets, accounting-table-region, Vy-only rule, and 1:1 VI/EN i18n parity.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CashVoucherProposal,
  CostingProfitabilityReportOut,
  CostingProjectPnlReportOut,
  ExpenseClaimLineView,
  InboxExpenseClaimPreview,
  InboxJournalVoucherProposal,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider, OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import {
  buildProjectPnlCsv,
  buildProjectPnlQuarterOptions,
  deriveProjectCostCode,
  escapeCostingCsvCell,
  ledgerDrilldownPeriod,
  quarterOfMonth,
  resolveEffectiveVoucherLineCostObject,
  validateCostObjectDraft,
} from '../src/lib/costing-project-pnl.ts';
import { previewVoucherJournal } from '../src/lib/vouchers.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ENTITY_VN = '0190a000-0000-7000-8000-0000000000e1';
const ENTITY_GLOBAL = '0190a000-0000-7000-8000-0000000000e2';
const PRJ_ID = '0190a000-0000-7000-8000-000000000101';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  slug: 'hoa-mai-vn' as string | undefined,
  legalEntityId: '0190a000-0000-7000-8000-0000000000e1' as string | undefined,
  org: {
    slug: 'hoa-mai-vn',
    role: 'owner',
    localizationPack: 'vn',
    baseCurrency: 'VND',
  } as Record<string, unknown> | undefined,
  projectPnlInputs: [] as Array<Record<string, unknown>>,
  profitabilityReport: undefined as CostingProfitabilityReportOut | undefined,
  projectPnlReport: undefined as CostingProjectPnlReportOut | undefined,
  projectPnlError: null as Error | null,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  return {
    ...actual,
    useParams: () => ({ slug: testState.slug }),
    Link: ({
      to,
      params,
      search,
      children,
      ...rest
    }: {
      to?: string;
      params?: Record<string, string>;
      search?: Record<string, string>;
      children?: React.ReactNode;
      [k: string]: unknown;
    }) => {
      let href = to ?? '#';
      if (params) {
        for (const [k, v] of Object.entries(params)) {
          href = href.replace(`$${k}`, v);
        }
      }
      if (search) {
        const qs = new URLSearchParams(search).toString();
        if (qs) href += `?${qs}`;
      }
      return (
        <a href={href} {...rest}>
          {children}
        </a>
      );
    },
  };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({
    ready: true,
    legalEntityId: testState.legalEntityId,
    entities: [{ id: testState.legalEntityId ?? ENTITY_VN, name: 'Active Entity', isDefault: true }],
  }),
  useLegalEntity: () => ({
    ready: true,
    legalEntityId: testState.legalEntityId,
    entities: [{ id: testState.legalEntityId ?? ENTITY_VN, name: 'Active Entity', isDefault: true }],
  }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const joined = path.join('.');
            return {
              queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
              queryFn: async () => {
                if (joined === 'org.get') return testState.org;
                if (joined === 'financeCosting.profitability') return testState.profitabilityReport;
                if (joined === 'financeCosting.projectPnl') {
                  testState.projectPnlInputs.push((opts?.input ?? {}) as Record<string, unknown>);
                  if (testState.projectPnlError) throw testState.projectPnlError;
                  return testState.projectPnlReport;
                }
                if (joined === 'projects.list') {
                  return { projects: [{ id: PRJ_ID, name: 'Website Redesign' }], canWrite: true, truncated: false };
                }
                return null;
              },
            };
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: testState.qc,
    errorMessage: (e: unknown) => String(e),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { FinanceCostingPage } = await import('../src/routes/finance-costing.tsx');
const { VoucherCard, JournalVoucherCard } = await import('../src/components/proposal-detail.tsx');
const { ExpenseClaimProposalCard } = await import('../src/components/employee-advance-proposal-cards.tsx');

function makeProfitability(): CostingProfitabilityReportOut {
  return {
    month: '2026-10',
    priorMonth: '2026-09',
    legalEntityId: ENTITY_VN,
    regime: 'tt133',
    stockClosePending: false,
    totals: {
      totalRevenue: '50000000',
      totalCogs: '30000000',
      totalGrossProfit: '20000000',
      overallMarginPct: '40.00',
      priorOverallMarginPct: '38.00',
      overallMarginDeltaPct: '2.00',
      lossItemCount: 0,
      thinItemCount: 0,
    },
    bySku: [],
    byCustomer: [],
    byChannel: [],
  };
}

function makeProjectPnl(overrides: Partial<CostingProjectPnlReportOut> = {}): CostingProjectPnlReportOut {
  return {
    periodKind: 'month',
    period: '2026-10',
    from: '2026-10-01',
    to: '2026-10-31',
    legalEntityId: ENTITY_VN,
    regime: 'tt133',
    projectsLookupAvailable: true,
    projects: [
      {
        costObjectKind: 'project',
        costObjectCode: 'PRJ-WEB',
        costObjectId: PRJ_ID,
        label: 'Website Redesign',
        revenue: '100000000',
        directCost: '40000000',
        grossProfit: '60000000',
        opex: '10000000',
        netProfit: '50000000',
        netMarginPct: '50.00',
        status: 'healthy',
        entryCount: 4,
      },
      {
        costObjectKind: 'contract',
        costObjectCode: 'HD-LOSS',
        costObjectId: null,
        label: 'HD-LOSS',
        revenue: '20000000',
        directCost: '22000000',
        grossProfit: '-2000000',
        opex: '3000000',
        netProfit: '-5000000',
        netMarginPct: '-25.00',
        status: 'loss',
        entryCount: 2,
      },
    ],
    otherAssigned: null,
    unassigned: {
      costObjectKind: null,
      costObjectCode: 'UNASSIGNED',
      costObjectId: null,
      label: 'Unassigned',
      revenue: '30000000',
      directCost: '15000000',
      grossProfit: '15000000',
      opex: '5000000',
      netProfit: '10000000',
      netMarginPct: '33.33',
      status: 'healthy',
      entryCount: 3,
    },
    totals: {
      revenue: '150000000',
      directCost: '77000000',
      grossProfit: '73000000',
      opex: '18000000',
      netProfit: '55000000',
      netMarginPct: '36.67',
    },
    tieOut: {
      periodRevenue: '150000000',
      periodDirectCost: '77000000',
      periodOpex: '18000000',
      periodOperatingProfit: '55000000',
      reconciled: true,
      revenueDiff: '0',
      directCostDiff: '0',
      opexDiff: '0',
      netProfitDiff: '0',
      b02NetRevenue: '150000000',
      b02Cogs: '75000000',
      b02Opex: '18000000',
      wipMovement: '2000000',
    },
    totalAssignedCount: 2,
    truncated: false,
    ...overrides,
  };
}

function collectKeyPaths(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectKeyPaths(v as Record<string, unknown>, path));
    } else {
      keys.push(path);
    }
  }
  return keys.toSorted();
}

function collectLeafValues(obj: Record<string, unknown>): string[] {
  const vals: string[] = [];
  for (const v of Object.values(obj)) {
    if (typeof v === 'string') vals.push(v);
    else if (v && typeof v === 'object' && !Array.isArray(v)) {
      vals.push(...collectLeafValues(v as Record<string, unknown>));
    }
  }
  return vals;
}

describe('costing-project-pnl pure helpers (#13188)', () => {
  it('validates and normalizes costObject drafts and rejects control chars and reserved codes', () => {
    expect(validateCostObjectDraft({ kind: '', code: '', id: null })).toEqual({ ok: true, value: null });
    expect(validateCostObjectDraft({ kind: 'project', code: '  prj-abc  ', id: PRJ_ID })).toEqual({
      ok: true,
      value: { kind: 'project', code: 'PRJ-ABC', id: PRJ_ID },
    });
    expect(validateCostObjectDraft({ kind: 'contract', code: '   ', id: null })).toEqual({
      ok: false,
      error: 'code_required',
    });
    expect(validateCostObjectDraft({ kind: 'department', code: 'A'.repeat(65), id: null })).toEqual({
      ok: false,
      error: 'code_too_long',
    });
    expect(validateCostObjectDraft({ kind: 'project', code: 'PRJ\n1', id: null })).toEqual({
      ok: false,
      error: 'control_chars',
    });
    expect(validateCostObjectDraft({ kind: 'project', code: 'unassigned', id: null })).toEqual({
      ok: false,
      error: 'reserved_code',
    });
    expect(validateCostObjectDraft({ kind: 'contract', code: 'OTHER_ASSIGNED', id: null })).toEqual({
      ok: false,
      error: 'reserved_code',
    });
  });

  it('derives stable, rename-proof uppercase project cost codes from the UUIDv7 random tail', () => {
    const tail = PRJ_ID.replaceAll('-', '').slice(-12).toUpperCase();
    const otherId = '0190a000-0000-7000-8000-000000000202';
    const otherTail = otherId.replaceAll('-', '').slice(-12).toUpperCase();
    // Shared UUIDv7 timestamp prefix + same name must still produce distinct codes
    expect(deriveProjectCostCode('Website Redesign', PRJ_ID)).toBe(`PRJ-${tail}`);
    expect(deriveProjectCostCode('Website Redesign', otherId)).toBe(`PRJ-${otherTail}`);
    expect(deriveProjectCostCode('Website Redesign', PRJ_ID)).not.toBe(
      deriveProjectCostCode('Website Redesign', otherId),
    );
    // Renaming a project must keep the exact same code so P&L never splits
    expect(deriveProjectCostCode('Renamed Project Name', PRJ_ID)).toBe(`PRJ-${tail}`);
    // Shared 32-char prefix names stay distinct and within max length
    const codeA = deriveProjectCostCode('Thiet ke website cho cong ty TNHH ABC', PRJ_ID);
    const codeB = deriveProjectCostCode('Thiet ke website cho cong ty TNHH XYZ', otherId);
    expect(codeA).not.toBe(codeB);
    expect(codeA.length).toBeLessThanOrEqual(64);
    expect(deriveProjectCostCode('!!!', PRJ_ID)).toBe(`PRJ-${tail}`);
    expect(deriveProjectCostCode('UNASSIGNED', PRJ_ID)).toBe(`PRJ-${tail}`);
  });

  it('mirrors voucher line costObject inheritance and explicit null opt-out', () => {
    const header = { kind: 'project' as const, code: 'PRJ-HDR', id: null };
    const override = { kind: 'department' as const, code: 'DEPT-OPS', id: null };
    expect(resolveEffectiveVoucherLineCostObject(undefined, header)).toEqual(header);
    expect(resolveEffectiveVoucherLineCostObject(override, header)).toEqual(override);
    expect(resolveEffectiveVoucherLineCostObject(null, header)).toBeNull();
    expect(resolveEffectiveVoucherLineCostObject(undefined, null)).toBeNull();
  });

  it('resolves quarters and ledger drilldown periods cleanly', () => {
    expect(quarterOfMonth('2026-01')).toBe('2026-Q1');
    expect(quarterOfMonth('2026-10')).toBe('2026-Q4');
    expect(buildProjectPnlQuarterOptions(['2026-10', '2026-09', '2026-08', '2026-07'])).toEqual([
      '2026-Q4',
      '2026-Q3',
    ]);
    expect(ledgerDrilldownPeriod('month', '2026-10')).toBe('2026-10');
    expect(ledgerDrilldownPeriod('quarter', '2026-Q4')).toBe('2026-Q4');
    expect(ledgerDrilldownPeriod('ytd', '2026-10')).toBe('2026-10');
  });

  it('builds formula-safe UTF-8 BOM CSV output neutralizing formulas while keeping numeric losses summable', () => {
    expect(escapeCostingCsvCell('=CMD|calc')).toBe("'=CMD|calc");
    expect(escapeCostingCsvCell('+100')).toBe("'+100");
    expect(escapeCostingCsvCell('-cmd')).toBe("'-cmd");
    expect(escapeCostingCsvCell('-50')).toBe('-50');
    expect(escapeCostingCsvCell('-125.50')).toBe('-125.50');
    expect(escapeCostingCsvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(escapeCostingCsvCell('\tfoo')).toBe('"\'\tfoo"');
    expect(escapeCostingCsvCell('\rbar')).toBe('"\'\rbar"');
    // #13205: invisible zero-width and leading-whitespace masks before formula prefixes, plus ; and \t quoting.
    expect(escapeCostingCsvCell('\u200B=CMD|calc')).toBe("'\u200B=CMD|calc");
    expect(escapeCostingCsvCell('\u200B=WEBSERVICE("http://evil")')).toBe(
      '"\'\u200B=WEBSERVICE(""http://evil"")"',
    );
    expect(escapeCostingCsvCell('\uFEFF+100')).toBe("'\uFEFF+100");
    expect(escapeCostingCsvCell(' =SUM(A1)')).toBe("' =SUM(A1)");
    expect(escapeCostingCsvCell('  \u200B\t=1+1')).toBe('"\'  \u200B\t=1+1"');
    expect(escapeCostingCsvCell('\n=SUM(A1)')).toBe('"\'\n=SUM(A1)"');
    expect(escapeCostingCsvCell('\u200B-50')).toBe("'\u200B-50");
    expect(escapeCostingCsvCell('alpha;beta')).toBe('"alpha;beta"');
    expect(escapeCostingCsvCell('alpha\tbeta')).toBe('"alpha\tbeta"');
    expect(escapeCostingCsvCell('alpha;=1+1')).toBe('"alpha;=1+1"');
    expect(escapeCostingCsvCell('alpha\t=1+1')).toBe('"alpha\t=1+1"');

    const report = makeProjectPnl({
      projects: [
        {
          costObjectKind: 'project',
          costObjectCode: 'PRJ-1',
          costObjectId: null,
          label: '=HYPERLINK("http://evil","x")',
          revenue: '100',
          directCost: '150',
          grossProfit: '-50',
          opex: '0',
          netProfit: '-50',
          netMarginPct: '-50.00',
          status: 'loss',
          entryCount: 1,
        },
      ],
    });
    const csv = buildProjectPnlCsv(report, report.projects, {
      period: 'Period',
      range: 'Range',
      kind: 'Kind',
      code: 'Code',
      label: 'Label',
      revenue: 'Revenue',
      directCost: 'Direct cost',
      grossProfit: 'Gross profit',
      opex: 'OpEx',
      netProfit: 'Net profit',
      netMarginPct: 'Net margin %',
      status: 'Status',
      entryCount: 'Entries',
      kindNames: {
        project: 'Project',
        contract: 'Contract',
        department: 'Department',
        unassigned: 'Unassigned',
        other_assigned: 'Other assigned',
        total: 'Total',
      },
      statusNames: { loss: 'Loss', thin: 'Thin', healthy: 'Healthy', no_revenue: 'No revenue' },
    });
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('"\'=HYPERLINK(""http://evil"",""x"")"');
    expect(csv).toContain(',-50,');
    expect(csv).toContain('Unassigned');
    expect(csv).toContain('Total');
    // #13204: the summary row is named in the file's language, never by the report's reserved code.
    expect(csv).not.toContain('UNASSIGNED');
  });
});

describe('previewVoucherJournal costObject propagation (#13188)', () => {
  it('propagates effective costObject to counter and fee lines (matching backend cash-voucher.ts), never cash lines', () => {
    const header = { kind: 'project' as const, code: 'PRJ-HDR', id: null };
    const override = { kind: 'contract' as const, code: 'HD-9', id: null };
    const journal = previewVoucherJournal({
      type: 'cash_payment',
      cashAccount: '1111',
      costObject: header,
      lines: [
        { account: '6422', amount: '1000000' },
        { account: '6422', amount: '2000000', costObject: override },
        { account: '6422', amount: '500000', costObject: null },
      ],
    });
    expect(journal[0]?.costObject).toEqual(header);
    expect(journal[1]?.costObject).toEqual(override);
    expect(journal[2]?.costObject).toBeUndefined();
    expect(journal[3]?.accountCode).toBe('1111');
    expect(journal[3]?.costObject).toBeUndefined();

    const feeJournal = previewVoucherJournal({
      type: 'bank_credit',
      cashAccount: '1121',
      costObject: header,
      lines: [{ account: '131', amount: '990000' }],
      feeSettlement: {
        documentId: PRJ_ID,
        feeAccount: '6422',
        feeAmount: '10000',
        invoiceOpenAmount: '1000000',
      },
    });
    expect(feeJournal[0]?.accountCode).toBe('1121');
    expect(feeJournal[0]?.costObject).toBeUndefined();
    expect(feeJournal[1]?.accountCode).toBe('6422');
    expect(feeJournal[1]?.costObject).toEqual(header);
    expect(feeJournal[2]?.accountCode).toBe('131');
    expect(feeJournal[2]?.costObject).toEqual(header);
  });
});

describe('FinanceCostingPage Projects & Contracts tab (#13188)', () => {
  const harness = createScopedDomHarness();

  beforeEach(() => {
    harness.installScopedDom();
    testState.slug = 'hoa-mai-vn';
    testState.legalEntityId = ENTITY_VN;
    testState.org = { slug: 'hoa-mai-vn', role: 'owner', localizationPack: 'vn', baseCurrency: 'VND' };
    testState.projectPnlInputs = [];
    testState.profitabilityReport = makeProfitability();
    testState.projectPnlReport = makeProjectPnl();
    testState.projectPnlError = null;
    testState.qc.clear();
    setActiveLocale('en');
  });

  afterEach(async () => {
    await harness.teardownScopedDom();
  });

  function clickNode(node: FakeDomNode): void {
    node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
  }

  async function flushDom(delayMs = 15): Promise<void> {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
    await new Promise((r) => setTimeout(r, delayMs));
  }

  function renderPage() {
    return (
      <QueryClientProvider client={testState.qc}>
        <OrgCurrencyProvider currency="VND">
          <I18nProvider>
            <FinanceCostingPage />
          </I18nProvider>
        </OrgCurrencyProvider>
      </QueryClientProvider>
    );
  }

  it('mounts 4th Projects & Contracts tab with 5 KPIs, tie-out banner, filters, Ledger links, and Vy handoff', async () => {
    const body = document.body as unknown as FakeDomNode;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(renderPage());
      await flushDom();
    });

    const projectsTab = body.querySelector('[data-testid="costing-tab-projects"]') as FakeDomNode;
    expect(projectsTab).not.toBeNull();

    await act(async () => {
      clickNode(projectsTab);
      await flushDom();
    });

    expect(testState.projectPnlInputs.length).toBeGreaterThan(0);
    expect(body.querySelector('[data-testid="costing-projects-stat-strip"]')).not.toBeNull();
    expect(body.querySelector('[data-testid="costing-projects-tie-out-banner"]')).not.toBeNull();
    expect(body.querySelector('[data-testid="costing-projects-tie-out-badge"]')?.textContent).toContain('Reconciled');
    expect(body.querySelector('[data-testid="costing-project-row-PRJ-WEB"]')).not.toBeNull();
    expect(body.querySelector('[data-testid="costing-project-row-HD-LOSS"]')).not.toBeNull();
    expect(body.querySelector('[data-testid="costing-project-row-UNASSIGNED"]')).not.toBeNull();
    // #13204: the row reads as its translated name, not the reserved code.
    expect(body.querySelector('[data-testid="costing-project-row-UNASSIGNED"]')?.textContent).not.toContain('UNASSIGNED');
    expect(body.querySelector('[data-testid="costing-projects-open-statements"]')?.getAttribute('href')).toContain(
      '/hoa-mai-vn/ledger?period=2026-10&report=statements',
    );

    // Filter by loss status
    const lossBtn = body.querySelector('[data-testid="costing-status-loss"]') as FakeDomNode;
    await act(async () => {
      clickNode(lossBtn);
      await flushDom();
    });
    expect(body.querySelector('[data-testid="costing-project-row-PRJ-WEB"]')).toBeNull();
    expect(body.querySelector('[data-testid="costing-project-row-HD-LOSS"]')).not.toBeNull();
    // Unassigned row remains visible for reconciliation transparency
    expect(body.querySelector('[data-testid="costing-project-row-UNASSIGNED"]')).not.toBeNull();

    // Switch granularity to quarter
    const quarterBtn = body.querySelector('[data-testid="costing-projects-period-quarter"]') as FakeDomNode;
    await act(async () => {
      clickNode(quarterBtn);
      await flushDom();
    });
    const lastInput = testState.projectPnlInputs.at(-1);
    expect(lastInput?.periodKind).toBe('quarter');
    expect(String(lastInput?.period)).toMatch(/^\d{4}-Q[1-4]$/);

    // Org switch resets back to sku tab and hides stale rows
    testState.slug = 'other-org';
    testState.legalEntityId = ENTITY_GLOBAL;
    await act(async () => {
      root.render(renderPage());
      await flushDom();
    });
    expect(body.querySelector('[data-testid="costing-project-row-HD-LOSS"]')).toBeNull();
  });
});

describe('Finance Inbox review cards display effective costObject tags (#13188)', () => {
  function renderCard(node: React.ReactElement) {
    setActiveLocale('vi');
    return renderToStaticMarkup(
      <QueryClientProvider client={testState.qc}>
        <OrgCurrencyProvider currency="VND">
          <I18nProvider>{node}</I18nProvider>
        </OrgCurrencyProvider>
      </QueryClientProvider>,
    );
  }

  it('renders voucher header costObject and effective line tags (respecting explicit null opt-out)', () => {
    const voucher: CashVoucherProposal = {
      type: 'cash_payment',
      date: '2026-10-15',
      cashAccount: '1111',
      party: null,
      personName: 'Nguyen Van A',
      description: 'Chi phí dự án',
      costObject: { kind: 'project', code: 'PRJ-HDR', id: null },
      lines: [
        { account: '6422', amount: '1000000' },
        { account: '6422', amount: '2000000', costObject: { kind: 'contract', code: 'HD-88', id: null } },
        { account: '6422', amount: '500000', costObject: null },
      ],
      total: '3500000',
    };
    const html = renderCard(
      <VoucherCard voucher={voucher} code={null} slug="hoa-mai-vn" accountName={(c) => c} />,
    );
    expect(html).toContain('data-testid="voucher-cost-object"');
    expect(html).toContain('PRJ-HDR');
    expect(html).toContain('data-testid="voucher-line-cost-object-1"');
    expect(html).toContain('data-testid="voucher-line-cost-object-2"');
    expect(html).toContain('HD-88');
    // Line 3 explicitly opted out of voucher default
    expect(html).not.toContain('data-testid="voucher-line-cost-object-3"');
  });

  it('renders journal voucher line costObject tags', () => {
    const voucher: InboxJournalVoucherProposal = {
      date: '2026-10-15',
      description: 'Phân bổ chi phí',
      total: '5000000',
      lines: [
        {
          account: '6422',
          party: null,
          debit: '5000000',
          credit: '0',
          costObject: { kind: 'department', code: 'PB-TECH', id: null },
        },
        {
          account: '335',
          party: null,
          debit: '0',
          credit: '5000000',
        },
      ],
    };
    const html = renderCard(
      <JournalVoucherCard
        voucher={voucher}
        code={null}
        slug="hoa-mai-vn"
        accountName={(c) => c}
        proposalId="0190a000-0000-7000-8000-000000000999"
      />,
    );
    expect(html).toContain('data-testid="journal-voucher-line-cost-object-1"');
    expect(html).toContain('PB-TECH');
    expect(html).not.toContain('data-testid="journal-voucher-line-cost-object-2"');
  });

  it('renders expense claim line costObject tags', () => {
    const claim: InboxExpenseClaimPreview = {
      claimId: '0190a000-0000-7000-8000-000000000777',
      legalEntityId: ENTITY_VN,
      partyId: '0190a000-0000-7000-8000-000000000888',
      partyName: 'Tran Thi B',
      kind: 'direct_reimbursement',
      advanceId: null,
      date: '2026-10-15',
      title: 'Chi phí công tác',
      totalNet: '1000000',
      totalVat: '100000',
      totalAmount: '1100000',
      total: '1100000',
      deltaAmount: '1100000',
      deltaMode: 'payout_now',
      payoutAccount: '1111',
      hasVatNonCashRisk: false,
      hasMissingInvoice: false,
      acknowledgeNonCashVatRisk: false,
      lyFlags: [],
      lineCount: 1,
      regime: 'tt133',
    };
    const lines: ExpenseClaimLineView[] = [
      {
        id: '0190a000-0000-7000-8000-000000000666',
        claimId: claim.claimId,
        lineNo: 1,
        expenseDate: '2026-10-15',
        description: 'Vé máy bay',
        expenseAccount: '6422',
        amountNet: '1000000',
        vatAmount: '100000',
        vatDeductible: true,
        total: '1100000',
        paymentMethod: 'bank',
        vendorName: 'Vietnam Airlines',
        vendorTaxCode: null,
        invoiceSeries: null,
        invoiceNumber: null,
        invoiceDate: null,
        purchaseDocumentId: null,
        receiptFileId: null,
        vatNonCashRisk: false,
        missingVatInvoice: false,
        costObject: { kind: 'project', code: 'PRJ-FLY', id: null },
      },
    ];
    const html = renderCard(
      <ExpenseClaimProposalCard
        claim={claim}
        slug="hoa-mai-vn"
        accountName={(c) => c}
        linesOverride={lines}
      />,
    );
    expect(html).toContain('data-testid="expense-claim-line-cost-object-1"');
    expect(html).toContain('PRJ-FLY');

    // Linked purchase bill line settles payable without costObject: never show misleading tag badge
    const linkedHtml = renderCard(
      <ExpenseClaimProposalCard
        claim={{ ...claim, lineCount: 1 }}
        slug="hoa-mai-vn"
        accountName={(c) => c}
        linesOverride={[
          {
            ...lines[0]!,
            purchaseDocumentId: '0190a000-0000-7000-8000-000000000555',
            costObject: { kind: 'project', code: 'PRJ-SHOULD-HIDE', id: null },
          },
        ]}
      />,
    );
    expect(linkedHtml).not.toContain('PRJ-SHOULD-HIDE');
    expect(linkedHtml).not.toContain('data-testid="expense-claim-line-cost-object-1"');
  });
});

describe('Wave 29-3 UI & i18n guardrails (#13188)', () => {
  it('maintains 1:1 en/vi parity, zero em dashes, touch targets, and Vy-only coworker rule', () => {
    const enCo = collectKeyPaths(en.costObject as unknown as Record<string, unknown>);
    const viCo = collectKeyPaths(viMessages.costObject as unknown as Record<string, unknown>);
    expect(viCo).toEqual(enCo);

    const enProj = collectKeyPaths(en.financeCosting.projects as unknown as Record<string, unknown>);
    const viProj = collectKeyPaths(viMessages.financeCosting.projects as unknown as Record<string, unknown>);
    expect(viProj).toEqual(enProj);

    for (const val of [
      ...collectLeafValues(en.costObject as unknown as Record<string, unknown>),
      ...collectLeafValues(viMessages.costObject as unknown as Record<string, unknown>),
      ...collectLeafValues(en.financeCosting.projects as unknown as Record<string, unknown>),
      ...collectLeafValues(viMessages.financeCosting.projects as unknown as Record<string, unknown>),
    ]) {
      expect(val.trim().length).toBeGreaterThan(0);
      expect(val).not.toContain('\u2014');
    }

    const tabSrc = readFileSync(
      resolve(import.meta.dirname, '../src/components/finance/costing-project-pnl-tab.tsx'),
      'utf8',
    );
    const inputSrc = readFileSync(
      resolve(import.meta.dirname, '../src/components/finance/cost-object-tag-input.tsx'),
      'utf8',
    );
    for (const src of [tabSrc, inputSrc]) {
      expect(src).toContain('pointer-coarse:min-h-11');
      expect(src).not.toContain('\u2014');
      expect(src).not.toMatch(/Hỏi Ly|Ask Ly|coworker-chat/i);
    }
    expect(tabSrc).toContain('className="accounting-table-region"');
  });
});
