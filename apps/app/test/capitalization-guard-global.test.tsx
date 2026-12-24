// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for CapitalizationGuardPanel Global pack parity, buildAssetPrefillFromCandidate
// (Global 1500/1510, 1600/1610, 1300 vs VN 211/213/242 -> 2141/2143), fail-closed orgMatchesSlug guard,
// and international accounting policy copy rendering (issue #12440).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  JOURNAL_VOUCHER_COMMAND,
  JOURNAL_VOUCHER_KIND,
  LEGAL_REF_TT45_ART3,
  LEGAL_REF_TT96_ART4,
  type CapitalizationGuardCandidate,
  type CapitalizationGuardReport,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { catalog } from '../src/i18n/runtime.ts';

const ORG_ENTITY_ID = '0195a000-0000-7000-8000-0000000000e1';
const ENTRY_TANGIBLE_ID = '0195a000-0000-7000-8000-000000000301';
const ENTRY_INTANGIBLE_ID = '0195a000-0000-7000-8000-000000000302';
const ENTRY_PREPAID_ID = '0195a000-0000-7000-8000-000000000303';
const PROPOSAL_ID = '0195a000-0000-7000-8000-000000000888';

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    children: ReactNode;
  } & Record<string, unknown>) => {
    let href = to;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        href = href.replace(`$${k}`, v);
      }
    }
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ ready: true, legalEntityId: ORG_ENTITY_ID }),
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
          return (opts: { input?: Record<string, unknown> } = {}) => {
            const joined = path.join('.');
            const includeAi = opts.input?.includeAi === true;
            return {
              queryKey:
                joined === 'fixedAssets.capitalizationGuard'
                  ? [...path, includeAi ? 'ai' : 'base']
                  : path,
              queryFn: async () => null,
              retryOnMount: false,
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            mutationFn: async () => ({ proposalId: PROPOSAL_ID }),
            ...opts,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: state.qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

const { CapitalizationGuardPanel, buildAssetPrefillFromCandidate } = await import(
  '../src/components/finance/capitalization-guard-panel.tsx'
);

function makeGlobalCandidate(
  overrides: Partial<CapitalizationGuardCandidate> = {},
): CapitalizationGuardCandidate {
  return {
    candidateKey: `${ENTRY_TANGIBLE_ID}:1`,
    entryId: ENTRY_TANGIBLE_ID,
    lineNo: 1,
    entryDate: '2026-06-15',
    sourceType: 'finance.purchase_document',
    sourceId: '0195a000-0000-7000-8000-000000000401',
    invoiceNumber: 'INV-2026-101',
    invoiceSeries: null,
    partyId: null,
    partyName: 'Acme Hardware Corp.',
    accountCode: '6200',
    accountPrefix: '6200',
    description: 'Dell PowerEdge rack server',
    sanitizedDescription: 'Dell PowerEdge rack server',
    netAmount: '3250.75',
    amountBand: '30m_to_100m',
    kind: 'tscd_candidate',
    severity: 'high',
    legalRefId: LEGAL_REF_TT45_ART3,
    matchedKeywords: ['it_hardware'],
    classification: {
      verdict: 'tscd_211_213',
      usefulLifeMonths: 36,
      confidence: 'medium',
      reason: 'Suggested fixed asset capitalization (1500/1600, indicative 36 months) per accounting policy; please review invoice scope.',
      source: 'deterministic',
    },
    reclassificationProposal: {
      command: JOURNAL_VOUCHER_COMMAND,
      kind: JOURNAL_VOUCHER_KIND,
      requiresHumanApproval: true,
      reclassificationTag: `[cap-reclass:${ENTRY_TANGIBLE_ID}:1]`,
      suggestedAssetAccount: '1500',
      originalExpenseAccount: '6200',
      amount: '3250.75',
      roundedToWholeVnd: false,
      input: {
        date: '2026-06-15',
        description: `Reclassify fixed asset to account 1500 - Invoice INV-2026-101 [cap-reclass:${ENTRY_TANGIBLE_ID}:1]`,
        legalEntityId: ORG_ENTITY_ID,
        lines: [
          {
            account: '1500',
            partyId: null,
            debit: '3250.75',
            credit: '0',
            memo: `Capitalize to account 1500 from account 6200 [cap-reclass:${ENTRY_TANGIBLE_ID}:1]`,
          },
          {
            account: '6200',
            partyId: null,
            debit: '0',
            credit: '3250.75',
            memo: `Reclassify direct-expensed line from account 6200 [cap-reclass:${ENTRY_TANGIBLE_ID}:1]`,
          },
        ],
      },
    },
    ...overrides,
  };
}

function makeGlobalIntangibleCandidate(): CapitalizationGuardCandidate {
  const base = makeGlobalCandidate();
  return {
    ...base,
    candidateKey: `${ENTRY_INTANGIBLE_ID}:1`,
    entryId: ENTRY_INTANGIBLE_ID,
    accountCode: '6300',
    accountPrefix: '6300',
    description: 'Enterprise ERP software license',
    sanitizedDescription: 'Enterprise ERP software license',
    netAmount: '4800.00',
    reclassificationProposal: {
      ...base.reclassificationProposal,
      reclassificationTag: `[cap-reclass:${ENTRY_INTANGIBLE_ID}:1]`,
      suggestedAssetAccount: '1600',
      originalExpenseAccount: '6300',
      amount: '4800',
      input: {
        ...base.reclassificationProposal.input,
        lines: [
          { account: '1600', partyId: null, debit: '4800', credit: '0', memo: 'Capitalize to 1600' },
          { account: '6300', partyId: null, debit: '0', credit: '4800', memo: 'Credit 6300' },
        ],
      },
    },
  };
}

function makeGlobalPrepaidCandidate(): CapitalizationGuardCandidate {
  const base = makeGlobalCandidate();
  return {
    ...base,
    candidateKey: `${ENTRY_PREPAID_ID}:2`,
    entryId: ENTRY_PREPAID_ID,
    lineNo: 2,
    accountCode: '6100',
    accountPrefix: '6100',
    description: 'Annual SaaS cloud subscription 12 months',
    sanitizedDescription: 'Annual SaaS cloud subscription 12 months',
    netAmount: '1499.50',
    amountBand: '10m_to_15m',
    kind: 'prepaid_candidate',
    severity: 'medium',
    legalRefId: LEGAL_REF_TT96_ART4,
    classification: {
      verdict: 'prepaid_242',
      usefulLifeMonths: 12,
      confidence: 'medium',
      reason: 'Suggested prepaid expense allocation via 1300 (indicative 12 months); please review benefit period.',
      source: 'deterministic',
    },
    reclassificationProposal: {
      ...base.reclassificationProposal,
      reclassificationTag: `[cap-reclass:${ENTRY_PREPAID_ID}:2]`,
      suggestedAssetAccount: '1300',
      originalExpenseAccount: '6100',
      amount: '1499.5',
      input: {
        ...base.reclassificationProposal.input,
        lines: [
          { account: '1300', partyId: null, debit: '1499.5', credit: '0', memo: 'Reclassify to 1300' },
          { account: '6100', partyId: null, debit: '0', credit: '1499.5', memo: 'Credit 6100' },
        ],
      },
    },
  };
}

function makeGlobalReport(
  overrides: Partial<CapitalizationGuardReport> = {},
): CapitalizationGuardReport {
  const candidates = overrides.candidates ?? [
    makeGlobalCandidate(),
    makeGlobalPrepaidCandidate(),
  ];
  const tscdCount = candidates.filter((c) => c.kind === 'tscd_candidate').length;
  const prepaidCount = candidates.filter((c) => c.kind === 'prepaid_candidate').length;
  return {
    legalEntityId: ORG_ENTITY_ID,
    regime: 'us_gaap',
    chartVersion: '2026.1',
    fromDate: '2026-01-01',
    toDate: '2026-06-30',
    thresholds: {
      tscdMinVnd: '2500',
      prepaidMinVnd: '1000',
      prepaidMaxVnd: '2499.99',
    },
    summary: {
      totalCandidates: candidates.length,
      tscdCount,
      prepaidCount,
      totalAtRiskVnd: '4750.25',
      tscdExposureVnd: '3250.75',
      prepaidExposureVnd: '1499.5',
      truncated: false,
    },
    ai: 'off',
    fallback: true,
    candidates,
    ...overrides,
  };
}

function renderPanel(opts: {
  report: CapitalizationGuardReport;
  slug?: string;
  locale?: 'en' | 'vi';
  currency?: string;
  org?: { slug: string; localizationPack: 'vn' | 'global'; baseCurrency: string };
  canReclassify?: boolean;
}): string {
  state.qc.clear();
  state.qc.setQueryData(['fixedAssets', 'capitalizationGuard', 'base'], opts.report, {
    updatedAt: 1000,
  });
  if (opts.org) {
    state.qc.setQueryData(['org', 'get'], opts.org, { updatedAt: 1000 });
  }
  const locale = opts.locale ?? 'en';
  const currency = opts.currency ?? 'USD';
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <OrgCurrencyProvider currency={currency}>
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
          <CapitalizationGuardPanel
            slug={opts.slug ?? 'acme-us'}
            canReclassify={opts.canReclassify ?? true}
          />
        </IntlProvider>
      </OrgCurrencyProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  state.qc?.clear();
});

describe('buildAssetPrefillFromCandidate Global vs VN COA mapping (#12440)', () => {
  it('maps Global tangible 1500 -> 1510, intangible 1600 -> 1610, and prepaid 1300 -> empty accumulated account', () => {
    const tangible = buildAssetPrefillFromCandidate(makeGlobalCandidate(), PROPOSAL_ID);
    expect(tangible).toMatchObject({
      kind: 'fixed_asset',
      name: 'Dell PowerEdge rack server',
      cost: '3250.75',
      assetAccount: '1500',
      accumulatedAccount: '1510',
      expenseAccount: '6200',
      startMonth: '2026-06',
      months: '36',
      proposalId: PROPOSAL_ID,
    });

    const intangible = buildAssetPrefillFromCandidate(makeGlobalIntangibleCandidate());
    expect(intangible).toMatchObject({
      kind: 'fixed_asset',
      assetAccount: '1600',
      accumulatedAccount: '1610',
      expenseAccount: '6300',
      cost: '4800',
    });

    const prepaid = buildAssetPrefillFromCandidate(makeGlobalPrepaidCandidate());
    expect(prepaid).toMatchObject({
      kind: 'prepaid_cost',
      assetAccount: '1300',
      accumulatedAccount: '',
      expenseAccount: '6100',
      cost: '1499.5',
      months: '12',
    });
  });

  it('preserves Vietnam 2111 -> 2141, 2113/213 -> 2143, and 242 -> empty accumulated account', () => {
    const base = makeGlobalCandidate();
    const vnTangible = buildAssetPrefillFromCandidate({
      ...base,
      reclassificationProposal: {
        ...base.reclassificationProposal,
        suggestedAssetAccount: '2111',
        originalExpenseAccount: '6422',
      },
    });
    expect(vnTangible.kind).toBe('fixed_asset');
    expect(vnTangible.accumulatedAccount).toBe('2141');

    const vnIntangible = buildAssetPrefillFromCandidate({
      ...base,
      reclassificationProposal: {
        ...base.reclassificationProposal,
        suggestedAssetAccount: '213',
        originalExpenseAccount: '642',
      },
    });
    expect(vnIntangible.kind).toBe('fixed_asset');
    expect(vnIntangible.accumulatedAccount).toBe('2143');

    const vnPrepaid = buildAssetPrefillFromCandidate({
      ...base,
      reclassificationProposal: {
        ...base.reclassificationProposal,
        suggestedAssetAccount: '242',
        originalExpenseAccount: '6421',
      },
    });
    expect(vnPrepaid.kind).toBe('prepaid_cost');
    expect(vnPrepaid.accumulatedAccount).toBe('');
  });
});

describe('CapitalizationGuardPanel Global copy rendering and fail-closed orgMatchesSlug guard (#12440)', () => {
  it('renders international US GAAP / UK GAAP / IFRS for SMEs policy guidance without Circular 45 references in EN and VI', () => {
    for (const locale of ['en', 'vi'] as const) {
      const html = renderPanel({
        report: makeGlobalReport({ regime: 'us_gaap' }),
        slug: 'acme-us',
        locale,
        currency: 'USD',
        org: { slug: 'acme-us', localizationPack: 'global', baseCurrency: 'USD' },
      });

      expect(html).toContain('data-pack="global"');
      expect(html).toContain('US GAAP');
      expect(html).toContain('6100/6200/6300/1220');
      expect(html).toContain('1500/1600');
      expect(html).toContain('1300');
      expect(html).toContain(`data-testid="cap-guard-policy-ref-${ENTRY_TANGIBLE_ID}:1"`);
      expect(html).toContain(`data-testid="cap-guard-policy-ref-${ENTRY_PREPAID_ID}:2"`);
      // Never renders Vietnam Circular 45/96 legal citation badges or Vietnamese statutory abbreviations.
      expect(html).not.toContain('data-legal-ref-id');
      expect(html).not.toMatch(/Circular 45|Circular 96|Thông tư 45|Thông tư 96|TT45|TT 45|30M|30tr|TSCĐ|CCDC|\b211\/213\b|\b242\b/);
      // Mobile touch targets and zero coworker chat controls.
      expect(html).toContain('pointer-coarse:min-h-11');
      expect(html.toLowerCase()).not.toContain('ask ly');
      expect(html.toLowerCase()).not.toContain('hỏi ly');
      expect(html.toLowerCase()).not.toContain('trợ lý');
    }

    const ukHtml = renderPanel({
      report: makeGlobalReport({
        regime: 'uk_gaap',
        thresholds: { tscdMinVnd: '2000', prepaidMinVnd: '750', prepaidMaxVnd: '1999.99' },
      }),
      slug: 'acme-uk',
      locale: 'en',
      currency: 'GBP',
      org: { slug: 'acme-uk', localizationPack: 'global', baseCurrency: 'GBP' },
    });
    expect(ukHtml).toContain('UK GAAP');
    expect(ukHtml).toContain('£');
    expect(ukHtml).not.toMatch(/Circular 45|TT45/);

    const ifrsHtml = renderPanel({
      report: makeGlobalReport({ regime: 'ifrs_sme' }),
      slug: 'acme-eu',
      locale: 'en',
      currency: 'EUR',
      org: { slug: 'acme-eu', localizationPack: 'global', baseCurrency: 'EUR' },
    });
    expect(ifrsHtml).toContain('IFRS for SMEs');
    expect(ifrsHtml).toContain('€');

    // Global USD org on fallback TT133 chart renders truthful 641/642/627/154 labels with neutral SME policy (no Circular 45 or TT133 policy label).
    const fallbackGlobalHtml = renderPanel({
      report: makeGlobalReport({ regime: 'tt133' }),
      slug: 'acme-us',
      locale: 'en',
      currency: 'USD',
      org: { slug: 'acme-us', localizationPack: 'global', baseCurrency: 'USD' },
    });
    expect(fallbackGlobalHtml).toContain('data-pack="global"');
    expect(fallbackGlobalHtml).toContain('641/642/627/154');
    expect(fallbackGlobalHtml).not.toContain('6100/6200/6300/1220');
    expect(fallbackGlobalHtml).toContain('SME capitalization policy');
    expect(fallbackGlobalHtml).not.toContain('TT133 capitalization policy');
    expect(fallbackGlobalHtml).not.toMatch(/Circular 45|TT45/);
  });

  it('fails closed on orgMatchesSlug so stale cached Global org data never leaks into a Vietnam org route', () => {
    const vnCandidate = makeGlobalCandidate({
      accountCode: '6422',
      accountPrefix: '642',
      netAmount: '45000000',
      description: 'Máy chủ Dell PowerEdge',
      classification: {
        verdict: 'tscd_211_213',
        usefulLifeMonths: 36,
        confidence: 'medium',
        reason: 'Gợi ý ghi nhận TSCĐ (211/213, dự kiến 36 tháng) theo TT 45/2013/TT-BTC.',
        source: 'deterministic',
      },
      reclassificationProposal: {
        ...makeGlobalCandidate().reclassificationProposal,
        suggestedAssetAccount: '2111',
        originalExpenseAccount: '6422',
        amount: '45000000',
      },
    });
    const vnReport: CapitalizationGuardReport = {
      legalEntityId: ORG_ENTITY_ID,
      regime: 'tt133',
      chartVersion: '2026.1',
      fromDate: '2026-01-01',
      toDate: '2026-06-30',
      thresholds: {
        tscdMinVnd: '30000000',
        prepaidMinVnd: '10000000',
        prepaidMaxVnd: '29999999',
      },
      summary: {
        totalCandidates: 1,
        tscdCount: 1,
        prepaidCount: 0,
        totalAtRiskVnd: '45000000',
        tscdExposureVnd: '45000000',
        prepaidExposureVnd: '0',
        truncated: false,
      },
      ai: 'off',
      fallback: true,
      candidates: [vnCandidate],
    };

    // Route slug is 'vn-acme', while stale cached org.get belongs to 'other-global' (USD, global).
    const html = renderPanel({
      report: vnReport,
      slug: 'vn-acme',
      locale: 'vi',
      currency: 'VND',
      org: { slug: 'other-global', localizationPack: 'global', baseCurrency: 'USD' },
    });

    expect(html).toContain('data-pack="vn"');
    expect(html).toContain('TT133');
    expect(html).toContain('data-legal-ref-id="vn/tt/45-2013-btc/art-3"');
    expect(html).not.toContain('6100/6200/6300/1220');
    expect(html).not.toContain('$45,000,000');
  });

  it('keeps 1:1 EN/VI i18n parity for fixedAssets.capitalizationGuard.global with zero forbidden terminology', () => {
    const collectKeys = (obj: Record<string, unknown>, prefix = ''): string[] => {
      const keys: string[] = [];
      for (const [k, v] of Object.entries(obj)) {
        const next = prefix ? `${prefix}.${k}` : k;
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          keys.push(...collectKeys(v as Record<string, unknown>, next));
        } else {
          keys.push(next);
        }
      }
      return keys.sort();
    };

    const enGlobal = en.fixedAssets.capitalizationGuard.global as unknown as Record<string, unknown>;
    const viGlobal = viMessages.fixedAssets.capitalizationGuard.global as unknown as Record<string, unknown>;
    expect(collectKeys(viGlobal)).toEqual(collectKeys(enGlobal));

    const combined = JSON.stringify(enGlobal) + JSON.stringify(viGlobal);
    expect(combined).not.toContain('\u2014');
    expect(combined.toLowerCase()).not.toContain('hỏi ly');
    expect(combined.toLowerCase()).not.toContain('ask ly');
    expect(combined.toLowerCase()).not.toContain('trợ lý');
    expect(combined.toLowerCase()).not.toContain('assistant');
  });
});
