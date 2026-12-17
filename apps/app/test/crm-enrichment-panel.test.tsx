// SPDX-License-Identifier: AGPL-3.0-only
// SSR & mounted DOM render tests for CrmEnrichmentPanel (#8943) in Vietnamese and English.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CrmEnrichmentCoverageOutput,
  CrmEnrichmentDyHintOutput,
  CrmEnrichmentPreviewOutput,
  CrmEnrichmentWebsiteProbeOutput,
  CrmHygieneSummaryOutput,
  EnrichmentBatchRunGetOutput,
  EnrichmentBatchRunsListOutput,
  EnrichmentBatchScheduleOutput,
} from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

function makeCoverage(overrides: Partial<CrmEnrichmentCoverageOutput> = {}): CrmEnrichmentCoverageOutput {
  return {
    contacts: {
      analyzed: 20,
      withAvailableEnrichment: 8,
      matchRatePct: 40,
      properties: [
        { property: 'email', filled: 16, total: 20, fillRatePct: 80, enrichable: 2 },
        { property: 'phone', filled: 14, total: 20, fillRatePct: 70, enrichable: 3 },
        { property: 'company', filled: 10, total: 20, fillRatePct: 50, enrichable: 4 },
        { property: 'job_title', filled: 6, total: 20, fillRatePct: 30, enrichable: 0 },
        { property: 'tax_code', filled: 2, total: 20, fillRatePct: 10, enrichable: 0 },
        { property: 'address', filled: 8, total: 20, fillRatePct: 40, enrichable: 0 },
        { property: 'website', filled: 4, total: 20, fillRatePct: 20, enrichable: 1 },
      ],
    },
    companies: {
      analyzed: 10,
      withAvailableEnrichment: 6,
      matchRatePct: 60,
      properties: [
        { property: 'website', filled: 5, total: 10, fillRatePct: 50, enrichable: 3 },
        { property: 'tax_code', filled: 8, total: 10, fillRatePct: 80, enrichable: 0 },
        { property: 'address', filled: 4, total: 10, fillRatePct: 40, enrichable: 4 },
        { property: 'email', filled: 7, total: 10, fillRatePct: 70, enrichable: 1 },
        { property: 'phone', filled: 6, total: 10, fillRatePct: 60, enrichable: 1 },
      ],
    },
    attribution: {
      enrichedContactsWithQualifiedLeads: 12,
      enrichedContactsWithOpenDeals: 7,
      enrichedContactsWithWonDeals: 5,
      enrichedCompaniesWithOpenDeals: 4,
      enrichedCompaniesWithWonDeals: 3,
      enrichedTotalWithDeals: 11,
      enrichedTotalWithWonDeals: 8,
    },
    taxLookupEnabled: true,
    ...overrides,
  };
}

function makePreview(): CrmEnrichmentPreviewOutput {
  return {
    items: [
      {
        id: '00000000-0000-4000-8000-000000000011:phone:whatsapp_sender',
        partyId: '00000000-0000-4000-8000-000000000011',
        partyKind: 'person',
        partyName: 'Nguyen Van An',
        partyVersion: 1,
        field: 'phone',
        source: 'whatsapp_sender',
        sourceLabel: '84912345678',
        currentValue: null,
        proposedValue: '0912345678',
        isHumanVerified: false,
        tainted: true,
      },
    ],
    partiesScanned: 5,
    taxLookupEnabled: true,
    taxLookupApplied: false,
    taxLookupStopReason: null,
  };
}

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  aiEnabled: false,
  coverage: null as CrmEnrichmentCoverageOutput | null,
  preview: null as CrmEnrichmentPreviewOutput | null,
  hygiene: null as CrmHygieneSummaryOutput | null,
  dyHint: null as CrmEnrichmentDyHintOutput | null,
  websiteProbe: null as CrmEnrichmentWebsiteProbeOutput | null,
  previewInputs: [] as Array<Record<string, unknown>>,
  batchRuns: null as EnrichmentBatchRunsListOutput | null,
  batchRunGet: null as EnrichmentBatchRunGetOutput | null,
  batchStartCalls: [] as Array<Record<string, unknown>>,
  batchScheduleCalls: [] as Array<Record<string, unknown>>,
  applyCalls: [] as Array<Record<string, unknown>>,
  applyError: null as unknown,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'crm'], aiEnabled: testState.aiEnabled }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { describeError } = await import('../src/lib/errors.ts');
  const { activeLocale, translator } = await import('../src/i18n/runtime.ts');
  testState.queryClient = new QC({
    defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } },
  });

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const route = path.join('.');
            return {
              queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
              queryFn: async () => {
                if (route === 'crm.enrichment.coverage') return testState.coverage;
                if (route === 'crm.enrichment.preview') {
                  if (opts?.input && typeof opts.input === 'object') {
                    testState.previewInputs.push(opts.input as Record<string, unknown>);
                  }
                  return testState.preview;
                }
                if (route === 'crm.enrichment.hygiene') return testState.hygiene;
                if (route === 'crm.enrichment.connectors.list') return { sealingAvailable: true, items: [] };
                if (route === 'crm.enrichment.externalProposals.list') return { items: [] };
                if (route === 'crm.parties.search') return [];
                if (route === 'crm.enrichment.batchRuns') return testState.batchRuns;
                if (route === 'crm.enrichment.batchScheduleGet') return testState.batchRuns?.schedule;
                if (route === 'crm.enrichment.batchRunGet') return testState.batchRunGet;
                if (route === 'chart.get') return { agents: [] };
                if (route === 'chart.templates') return [];
                return {};
              },
            };
          };
        }
        if (prop === 'call') {
          return async (input?: Record<string, unknown>) => {
            const route = path.join('.');
            if (route === 'crm.enrichment.dyHint') return testState.dyHint;
            if (route === 'crm.enrichment.websiteProbe') return testState.websiteProbe;
            if (route === 'crm.enrichment.batchStart') {
              if (input) testState.batchStartCalls.push(input);
              return testState.batchRuns?.runs[0] ?? null;
            }
            if (route === 'crm.enrichment.batchScheduleSet') {
              if (input) testState.batchScheduleCalls.push(input);
              const base: EnrichmentBatchScheduleOutput = testState.batchRuns?.schedule ?? {
                cadence: 'off',
                nextRunAt: null,
                lastRunAt: null,
                lastRunId: null,
                updatedAt: null,
                canEdit: true,
              };
              return { ...base, cadence: (input?.cadence as EnrichmentBatchScheduleOutput['cadence']) ?? 'off' };
            }
            if (route === 'crm.enrichment.apply') {
              if (input) testState.applyCalls.push(input);
              if (testState.applyError) throw testState.applyError;
              return { appliedCount: 1, skippedCount: 0, updatedParties: [] };
            }
            return {};
          };
        }
        if (prop === 'key') return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        return makeApi([...path, prop]);
      },
    });

  return {
    orpc: makeApi([]),
    queryClient: testState.queryClient,
    errorMessage: (error: unknown) => describeError(error, translator(), activeLocale()),
  };
});

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement: h } = await import('react');
  return {
    Sheet: ({ open, children }: { open: boolean; children?: ReactNode }) => (open ? h('div', { 'data-slot': 'sheet' }, children) : null),
    SheetContent: ({ children, closeLabel, ...rest }: { children?: ReactNode; closeLabel: string; [k: string]: unknown }) =>
      h('section', { role: 'dialog', 'data-close-label': closeLabel, ...rest }, children),
    SheetHeader: ({ children }: { children?: ReactNode }) => h('header', null, children),
    SheetTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    SheetDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
    SheetBody: ({ children }: { children?: ReactNode }) => h('div', null, children),
    SheetFooter: ({ children }: { children?: ReactNode }) => h('footer', null, children),
  };
});

vi.mock('@ludy/ui/components/dialog', async (importOriginal) => {
  const { cloneElement, createElement: h, isValidElement } = await import('react');
  const renderAs = (renderProp: unknown, props: Record<string, unknown>, children?: ReactNode) =>
    isValidElement(renderProp)
      ? cloneElement(renderProp as ReactElement<Record<string, unknown>>, props, children)
      : h('button', { type: 'button', ...props }, children);
  return {
    ...(await importOriginal<object>()),
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) => (open ? h('div', { 'data-slot': 'dialog' }, children) : null),
    DialogTrigger: ({ render: r, disabled, children }: { render?: unknown; disabled?: boolean; children?: ReactNode }) =>
      renderAs(r, { disabled }, children),
    DialogClose: ({ render: r, onClick, children }: { render?: unknown; onClick?: () => void; children?: ReactNode }) =>
      renderAs(r, { onClick }, children),
    DialogContent: ({ children, closeLabel, ...rest }: { children?: ReactNode; closeLabel: string; [k: string]: unknown }) =>
      h('section', { role: 'dialog', 'data-close-label': closeLabel, ...rest }, children),
    DialogHeader: ({ children }: { children?: ReactNode }) => h('header', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => h('footer', null, children),
  };
});

vi.mock('@ludy/ui/components/info-popover', async () => {
  const { createElement: h } = await import('react');
  return {
    InfoPopover: ({ label, title, children }: { label: string; title?: string; children?: ReactNode }) =>
      h('div', { 'data-slot': 'info-popover', 'aria-label': label }, title ? h('span', null, title) : null, children),
  };
});

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement: h } = await import('react');
  return {
    Checkbox: ({ checked, onCheckedChange, ...rest }: { checked?: boolean; onCheckedChange?: (v: boolean) => void; [k: string]: unknown }) =>
      h('button', { type: 'button', role: 'checkbox', 'aria-checked': Boolean(checked), onClick: () => onCheckedChange?.(!checked), ...rest }),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { CrmEnrichmentPanel } = await import('../src/components/crm-enrichment-panel.tsx');

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 60): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

describe('CrmEnrichmentPanel (#8943)', () => {
  const domHarness = createScopedDomHarness();
  let activeRoot: ReturnType<typeof createRoot> | null = null;

  beforeEach(() => {
    testState.aiEnabled = false;
    testState.coverage = makeCoverage();
    testState.previewInputs = [];
    testState.preview = makePreview();
    testState.hygiene = {
      bouncedEmails: [
        {
          partyId: '00000000-0000-4000-8000-000000000021',
          partyKind: 'person',
          partyName: 'Tran Bounced',
          partyVersion: 2,
          email: 'bounced@example.test',
          suppressed: true,
          suppressionScope: 'all',
          suppressionReason: 'hard_bounce',
          suppressedAt: '2026-12-10T01:00:00.000Z',
          mxStatus: 'unchecked',
          hasOpenDeal: true,
          hasSentQuote: false,
          latestDealId: '00000000-0000-4000-8000-000000000091',
        },
      ],
      mstRisks: [
        {
          partyId: '00000000-0000-4000-8000-000000000022',
          partyKind: 'organization',
          partyName: 'Cong ty Rủi Ro MST',
          partyVersion: 4,
          taxCode: '0301234567',
          cacheId: '00000000-0000-4000-8000-000000000081',
          mstStatus: 'suspended',
          statusText: 'Tạm ngừng kinh doanh',
          storedAddress: '10 Nguyễn Huệ, Quận 1',
          registeredAddress: '20 Lê Lợi, Quận 1',
          addressDrifted: true,
          fetchedAt: '2026-12-10T01:00:00.000Z',
          hasOpenDeal: true,
          hasSentQuote: true,
          latestDealId: '00000000-0000-4000-8000-000000000092',
        },
      ],
      summary: {
        bouncedCount: 1,
        mstRiskCount: 1,
        mstAddressDriftCount: 1,
        impactedOpenDeals: 2,
      },
      taxLookupEnabled: true,
      taxLookupApplied: false,
      taxLookupStopReason: null,
    };
    testState.dyHint = { ai: 'off', summary: null, priorities: [], tainted: true };
    testState.websiteProbe = {
      normalizedUrl: 'https://acme.com.vn/',
      domain: 'acme.com.vn',
      domainStatus: 'reachable',
      httpStatus: 200,
      title: 'Acme Vietnam',
      siteName: 'Acme',
      description: 'B2B supplier',
      logoUrl: 'https://acme.com.vn/logo.png',
      probedAt: '2026-12-15T00:00:00.000Z',
    };
    testState.batchRuns = {
      schedule: {
        cadence: 'off',
        nextRunAt: null,
        lastRunAt: '2026-12-15T09:30:00.000Z',
        lastRunId: '00000000-0000-4000-8000-000000000101',
        updatedAt: '2026-12-15T09:30:00.000Z',
        canEdit: true,
      },
      runs: [
        {
          id: '00000000-0000-4000-8000-000000000101',
          triggerKind: 'manual',
          status: 'completed',
          requestedLimit: 100,
          includeMst: true,
          includeWebsite: true,
          scannedCount: 12,
          mstHitCount: 8,
          websiteHitCount: 10,
          logoHitCount: 7,
          suggestionCount: 4,
          errorCount: 1,
          stopReason: null,
          createdAt: '2026-12-15T09:29:00.000Z',
          startedAt: '2026-12-15T09:29:05.000Z',
          finishedAt: '2026-12-15T09:30:00.000Z',
        },
      ],
      taxLookupEnabled: true,
      canStart: true,
    };
    testState.batchRunGet = {
      run: testState.batchRuns.runs[0]!,
      items: [
        {
          partyId: '00000000-0000-4000-8000-000000000031',
          partyName: 'Alpha Tech JSC',
          partyVersion: 3,
          taxCode: '0101234564',
          websiteUrl: 'https://alpha.example.vn/',
          mstFound: true,
          mstName: 'CONG TY CO PHAN ALPHA',
          mstAddress: '99 Nguyen Hue, Q1',
          mstStatusText: 'Dang hoat dong',
          websiteStatus: 'reachable',
          websiteHttpStatus: 200,
          websiteTitle: 'Alpha Tech',
          websiteSiteName: 'Alpha',
          websiteDescription: 'Cloud platform',
          websiteLogoUrl: 'https://alpha.example.vn/logo.png',
          websiteLogoDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
          derivedFromEmailDomain: false,
          candidates: [
            {
              id: '00000000-0000-4000-8000-000000000031:address:vietnam_mst_lookup',
              partyId: '00000000-0000-4000-8000-000000000031',
              partyKind: 'organization',
              partyName: 'Alpha Tech JSC',
              partyVersion: 3,
              field: 'address',
              source: 'vietnam_mst_lookup',
              sourceLabel: 'MST 0101234564',
              currentValue: null,
              proposedValue: '99 Nguyen Hue, Q1',
              isHumanVerified: false,
              tainted: true,
            },
          ],
          errorCode: null,
        },
      ],
      taxLookupEnabled: true,
    };
    testState.batchStartCalls = [];
    testState.batchScheduleCalls = [];
    testState.applyCalls = [];
    testState.applyError = null;
    testState.queryClient.clear();
  });

  afterEach(async () => {
    if (activeRoot) {
      const root = activeRoot;
      activeRoot = null;
      await act(async () => {
        root.unmount();
      });
    }
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
  });

  function renderSsr(locale: 'vi' | 'en', canEdit = true) {
    setActiveLocale(locale);
    const qc = new QueryClient();
    qc.setQueryData(['crm', 'enrichment', 'coverage', {}], testState.coverage);
    qc.setQueryData(['crm', 'enrichment', 'hygiene', { includeTaxLookup: false, limit: 25 }], testState.hygiene);
    qc.setQueryData(['crm', 'enrichment', 'batchRuns', { limit: 5 }], {
      ...testState.batchRuns!,
      schedule: { ...testState.batchRuns!.schedule, canEdit },
      canStart: canEdit,
    });
    const tree: ReactNode = (
      <QueryClientProvider client={qc}>
        <I18nProvider>
          <CrmEnrichmentPanel canEdit={canEdit} />
        </I18nProvider>
      </QueryClientProvider>
    );
    return renderToStaticMarkup(tree);
  }

  it('renders coverage KPIs, Contacts/Companies summary cards, and PDPL InfoPopover in Vietnamese', () => {
    const html = renderSsr('vi');
    expect(html).toContain('Độ phủ làm giàu dữ liệu');
    expect(html).toContain('Hồ sơ đủ dữ liệu có cơ hội');
    expect(html).toContain('Hồ sơ đủ dữ liệu chốt đơn');
    expect(html).toContain('Tỷ lệ đầy đủ theo từng trường');
    expect(html).toContain('data-testid="enrichment-prop-email"');
    expect(html).toContain('data-testid="enrichment-prop-job_title"');
    expect(html).toContain('Xem đề xuất &amp; làm giàu');
    expect(html).toContain('Tra cứu website DN');
  });

  it('renders cleanly in English and hides write actions for viewers', () => {
    const html = renderSsr('en', false);
    expect(html).toContain('Data enrichment coverage');
    expect(html).toContain('Enriched records with deals');
    expect(html).toContain('Enriched records with won deals');
    expect(html).toContain('Property coverage');
    expect(html).not.toContain('enrichment-open-preview');
    expect(html).not.toContain('enrichment-open-website');
  });

  it('toggles Contacts vs Companies properties via SegmentedControl and shows graceful AI-off Dy state', async () => {
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    activeRoot = createRoot(container);
    setActiveLocale('vi');

    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <CrmEnrichmentPanel canEdit />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    const rootNode = container as unknown as FakeDomNode;
    await waitUntil(() => Boolean(rootNode.querySelector('[data-testid="enrichment-scope-companies"]')), 'coverage loaded');

    // Initially shows Contacts properties (includes job_title).
    expect(rootNode.querySelector('[data-testid="enrichment-prop-job_title"]')).not.toBeNull();

    // Toggle to Companies via SegmentedControl.
    const companiesBtn = rootNode.querySelector('[data-testid="enrichment-scope-companies"]') as FakeDomNode;
    await act(async () => {
      clickNode(companiesBtn);
    });
    expect(rootNode.querySelector('[data-testid="enrichment-prop-job_title"]')).toBeNull();
    expect(rootNode.querySelector('[data-testid="enrichment-prop-website"]')).not.toBeNull();
    expect(rootNode.querySelector('[data-testid="enrichment-prop-tax_code"]')).not.toBeNull();

    // Ask Dy when AI is off shows clean notice without error.
    const askDyBtn = rootNode.querySelector('[data-testid="enrichment-ask-dy"]') as FakeDomNode;
    await act(async () => {
      clickNode(askDyBtn);
    });
    await waitUntil(() => Boolean(rootNode.querySelector('[data-testid="enrichment-dy-card"]')), 'dy hint card');
    expect(rootNode.querySelector('[data-testid="enrichment-dy-card"]')?.textContent).toContain('AI đang tắt');
    expect(rootNode.querySelector('[data-testid="coworker-attribution"]')).not.toBeNull();
  });

  it('uses NavIcon instead of bespoke SVGs, shows ProposalSurface with AI badge when Dy returns ok, and rolls back Shield address apply on error (#9225)', async () => {
    const { readFileSync } = await import('node:fs');
    const panelSrc = readFileSync(new URL('../src/components/crm-enrichment-panel.tsx', import.meta.url), 'utf8');
    expect(panelSrc).not.toContain('<svg');

    const ssrHtml = renderSsr('vi');
    expect(ssrHtml).toContain('lucide');

    testState.dyHint = {
      ai: 'ok',
      summary: 'Ưu tiên bổ sung số điện thoại trước.',
      priorities: [{ property: 'phone', reason: 'Còn thiếu ở 3 hồ sơ có cơ hội.' }],
      tainted: true,
    };

    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    activeRoot = createRoot(container);
    setActiveLocale('vi');

    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <CrmEnrichmentPanel canEdit />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    const rootNode = container as unknown as FakeDomNode;
    await waitUntil(() => Boolean(rootNode.querySelector('[data-testid="enrichment-ask-dy"]')), 'ready');
    await act(async () => {
      clickNode(rootNode.querySelector('[data-testid="enrichment-ask-dy"]') as FakeDomNode);
    });
    await waitUntil(() => Boolean(rootNode.querySelector('[data-testid="proposal-source-tag"]')), 'dy proposal rendered');
    const dyCard = rootNode.querySelector('[data-testid="enrichment-dy-card"]');
    expect(dyCard?.className).toContain('border-dashed');
    expect(dyCard?.textContent).toContain('Ưu tiên bổ sung số điện thoại trước.');

    // Failed applyAddress rolls back optimistic mstAddressDrift removal so retry remains available.
    testState.applyError = new Error('temporary failure');
    await waitUntil(() => Boolean(rootNode.querySelector('[data-testid="shield-apply-address"]')), 'shield apply present');
    await act(async () => {
      clickNode(rootNode.querySelector('[data-testid="shield-apply-address"]') as FakeDomNode);
    });
    await waitUntil(() => testState.applyCalls.length === 1, 'apply attempted');
    await waitUntil(() => Boolean(rootNode.querySelector('[data-slot="alert"]')), 'error alert shown');
    expect(rootNode.querySelector('[data-slot="alert"]')?.textContent).toContain('temporary failure');
    expect(rootNode.querySelector('[data-testid="shield-apply-address"]')).not.toBeNull();
  });

  it('renders Data Hygiene & Risk Shield alerts cleanly with AI off and applies tax-registered address on user click (#9083)', async () => {
    const viHtml = renderSsr('vi');
    expect(viHtml).toContain('data-testid="enrichment-shield-card"');
    expect(viHtml).toContain('Lá chắn vệ sinh dữ liệu &amp; rủi ro');
    expect(viHtml).toContain('bounced@example.test');
    expect(viHtml).toContain('0301234567');
    expect(viHtml).toContain('Tạm ngừng kinh doanh');
    expect(viHtml).toContain('20 Lê Lợi, Quận 1');
    expect(viHtml).toContain('Cập nhật địa chỉ theo MST');

    // Viewers see alerts in English with write buttons hidden.
    const viewerHtml = renderSsr('en', false);
    expect(viewerHtml).toContain('Data hygiene &amp; risk shield');
    expect(viewerHtml).toContain('Temporarily suspended');
    expect(viewerHtml).not.toContain('data-testid="shield-apply-address"');
    expect(viewerHtml).not.toContain('data-testid="shield-refresh-mst"');

    // Also works when taxLookupEnabled = false (shows opt-out notice).
    testState.coverage = makeCoverage({ taxLookupEnabled: false });
    testState.hygiene = {
      ...testState.hygiene!,
      taxLookupEnabled: false,
    };
    const offHtml = renderSsr('vi', true);
    expect(offHtml).toContain('data-testid="shield-mst-off-note"');
    expect(offHtml).not.toContain('data-testid="shield-refresh-mst"');

    // Interactive DOM click applies registered address via crm.enrichment.apply.
    testState.coverage = makeCoverage({ taxLookupEnabled: true });
    testState.hygiene = {
      ...testState.hygiene!,
      taxLookupEnabled: true,
    };
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    activeRoot = createRoot(container);
    setActiveLocale('vi');

    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <CrmEnrichmentPanel canEdit />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    const rootNode = container as unknown as FakeDomNode;
    await waitUntil(() => Boolean(rootNode.querySelector('[data-testid="shield-apply-address"]')), 'shield apply button');
    const applyBtn = rootNode.querySelector('[data-testid="shield-apply-address"]') as FakeDomNode;
    await act(async () => {
      clickNode(applyBtn);
    });
    await waitUntil(() => testState.applyCalls.length === 1, 'apply called');
    expect(testState.applyCalls[0]).toMatchObject({
      items: [
        {
          partyId: '00000000-0000-4000-8000-000000000022',
          expectedVersion: 4,
          field: 'address',
          value: '20 Lê Lợi, Quận 1',
          source: 'vietnam_mst_lookup',
        },
      ],
    });
  });

  it('renders signature/quote/booking provenance badges, createCompany badge & payload, AI toggle, and zero Hoi Dy buttons (#9547)', async () => {
    testState.aiEnabled = true;
    testState.preview = {
      items: [
        {
          id: '00000000-0000-4000-8000-000000000031:job_title:email_signature',
          partyId: '00000000-0000-4000-8000-000000000031',
          partyKind: 'person',
          partyName: 'Nguyen Thi Lan',
          partyVersion: 1,
          field: 'job_title',
          source: 'email_signature',
          sourceLabel: 'Truong phong Mua hang',
          currentValue: null,
          proposedValue: 'Truong phong Mua hang',
          refinedByAi: true,
          isHumanVerified: false,
          tainted: true,
        },
        {
          id: '00000000-0000-4000-8000-000000000031:company:quote',
          partyId: '00000000-0000-4000-8000-000000000031',
          partyKind: 'person',
          partyName: 'Nguyen Thi Lan',
          partyVersion: 1,
          field: 'company',
          source: 'quote',
          sourceLabel: 'BG-9547',
          currentValue: null,
          proposedValue: 'Cong ty TNHH Tan Tien',
          proposedLabel: 'Cong ty TNHH Tan Tien',
          createCompany: true,
          isHumanVerified: false,
          tainted: true,
        },
        {
          id: '00000000-0000-4000-8000-000000000032:phone:booking',
          partyId: '00000000-0000-4000-8000-000000000032',
          partyKind: 'person',
          partyName: 'Tran Van Hung',
          partyVersion: 1,
          field: 'phone',
          source: 'booking',
          sourceLabel: '0900000004',
          currentValue: null,
          proposedValue: '0900000004',
          isHumanVerified: false,
          tainted: true,
        },
      ],
      partiesScanned: 3,
      taxLookupEnabled: true,
      taxLookupApplied: false,
      taxLookupStopReason: null,
      aiSignatureState: 'paused',
      aiSignatureApplied: false,
    };

    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    activeRoot = createRoot(container);
    setActiveLocale('vi');

    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <CrmEnrichmentPanel canEdit />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    const rootNode = container as unknown as FakeDomNode;
    await waitUntil(() => Boolean(rootNode.querySelector('[data-testid="enrichment-open-preview"]')), 'open preview btn');
    await act(async () => {
      clickNode(rootNode.querySelector('[data-testid="enrichment-open-preview"]') as FakeDomNode);
    });

    await waitUntil(() => Boolean(rootNode.querySelector('[data-testid="enrichment-source-email_signature"]')), 'sheet rendered');
    const sheet = rootNode.querySelector('[data-testid="enrichment-preview-sheet"]') as FakeDomNode;
    expect(sheet.textContent).toContain('Chữ ký email');
    expect(sheet.textContent).toContain('Báo giá');
    expect(sheet.textContent).toContain('Lịch hẹn');
    expect(sheet.textContent).toContain('Tạo công ty mới');
    expect(sheet.textContent).toContain('Gợi ý AI');
    expect(sheet.textContent).not.toContain('Hỏi Dy');
    expect(rootNode.querySelector('[data-testid="enrichment-ai-signature-status"]')?.textContent).toContain('tạm dừng');

    // Toggle includeAiSignature checkbox -> triggers preview query with includeAiSignature: true.
    const aiToggle = rootNode.querySelector('[data-testid="enrichment-include-ai-signature"]') as FakeDomNode;
    await act(async () => {
      clickNode(aiToggle);
    });
    await waitUntil(() => testState.previewInputs.some((inp) => inp.includeAiSignature === true), 'ai toggle query');

    // Select createCompany candidate and apply -> forwards createCompany: true to crm.enrichment.apply.
    const candidateCheckboxes = sheet.querySelectorAll('[role="checkbox"]');
    const companyCheckbox = candidateCheckboxes.find((el) =>
      String(el.getAttribute('aria-label') ?? '').includes('Công ty') &&
      String(el.getAttribute('aria-label') ?? '').includes('Nguyen Thi Lan'),
    );
    expect(companyCheckbox).toBeDefined();
    await act(async () => {
      clickNode(companyCheckbox!);
    });
    const applyBtn = rootNode.querySelector('[data-testid="enrichment-apply-button"]') as FakeDomNode;
    await act(async () => {
      clickNode(applyBtn);
    });
    await waitUntil(() => testState.applyCalls.length === 1, 'company create apply');
    expect(testState.applyCalls[0]).toMatchObject({
      items: [
        {
          partyId: '00000000-0000-4000-8000-000000000031',
          expectedVersion: 1,
          field: 'company',
          value: 'Cong ty TNHH Tan Tien',
          source: 'quote',
          createCompany: true,
        },
      ],
    });
  });

  it('renders batch enrichment scan card, owner/admin schedule control, HTTPS logo preview, and apply flow (#9546)', async () => {
    const viHtml = renderSsr('vi', true);
    expect(viHtml).toContain('data-testid="enrichment-batch-card"');
    expect(viHtml).toContain('Quét làm giàu dữ liệu doanh nghiệp');
    expect(viHtml).toContain('Quét công ty hàng loạt');
    expect(viHtml).toContain('enrichment-batch-schedule');

    const memberViewerHtml = renderSsr('en', false);
    expect(memberViewerHtml).toContain('Batch company enrichment &amp; schedule');
    expect(memberViewerHtml).toContain('Last scan:');
    expect(memberViewerHtml).not.toContain('data-testid="enrichment-batch-start"');
    expect(memberViewerHtml).not.toContain('data-testid="enrichment-batch-cadence-weekly"');

    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    activeRoot = createRoot(container);
    setActiveLocale('vi');

    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <CrmEnrichmentPanel canEdit />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    const rootNode = container as unknown as FakeDomNode;
    await waitUntil(() => Boolean(rootNode.querySelector('[data-testid="enrichment-batch-start"]')), 'batch card ready');

    // Trigger 1-click scan.
    await act(async () => {
      clickNode(rootNode.querySelector('[data-testid="enrichment-batch-start"]') as FakeDomNode);
    });
    await waitUntil(() => testState.batchStartCalls.length === 1, 'batchStart called');
    expect(testState.batchStartCalls[0]).toMatchObject({ limit: 100, includeMst: true, includeWebsite: true });

    // Owner/admin toggles recurring cadence to weekly.
    await act(async () => {
      clickNode(rootNode.querySelector('[data-testid="enrichment-batch-cadence-weekly"]') as FakeDomNode);
    });
    await waitUntil(() => testState.batchScheduleCalls.length === 1, 'batchScheduleSet called');
    expect(testState.batchScheduleCalls[0]).toMatchObject({ cadence: 'weekly' });

    // Open batch result preview sheet, inspect logo, select all safe, and apply.
    await act(async () => {
      clickNode(rootNode.querySelector('[data-testid="enrichment-batch-open-run"]') as FakeDomNode);
    });
    await waitUntil(() => Boolean(rootNode.querySelector('[data-testid="enrichment-batch-company-item"]')), 'batch preview items rendered');
    const sheetNode = rootNode.querySelector('[data-testid="enrichment-batch-sheet"]') as FakeDomNode;
    expect(sheetNode.textContent).toContain('Alpha Tech JSC');
    expect(sheetNode.querySelector('[data-testid="enrichment-batch-logo"]')?.getAttribute('src')).toBe(
      'data:image/png;base64,iVBORw0KGgo=',
    );

    await act(async () => {
      clickNode(rootNode.querySelector('[data-testid="enrichment-batch-select-all"]') as FakeDomNode);
    });
    await act(async () => {
      clickNode(rootNode.querySelector('[data-testid="enrichment-batch-apply-button"]') as FakeDomNode);
    });
    await waitUntil(() => testState.applyCalls.length === 1, 'batch apply called');
    expect(testState.applyCalls[0]).toMatchObject({
      items: [
        {
          partyId: '00000000-0000-4000-8000-000000000031',
          expectedVersion: 3,
          field: 'address',
          value: '99 Nguyen Hue, Q1',
          source: 'vietnam_mst_lookup',
        },
      ],
    });
  });
});
