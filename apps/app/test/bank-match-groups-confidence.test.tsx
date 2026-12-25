// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for Wave 19-2 (#12641):
// - Currency-aware high-value confidence reason chips (VND zero regression + USD/EUR/GBP thresholds)
// - Selective Clean-batch approval (per-line checkboxes, Select All / Clear, exact decimal.js selected total in explicit bookCurrency)
// - Deterministic "Why Ly proposed this" expandable evidence panel on BOTH Clean and Look rows (100% AI-off, zero chat UI)
// - Look exceptions confidence filter pills (all / medium / low) + empty state
// - Fail-closed orgMatchesSlug guard + [slug, legalEntityId] selection/filter reset
// - WCAG 2.5.3 Label-in-Name verbatim prefix in EN & VI, >= 44px touch targets, 1:1 EN/VI i18n parity.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BankMatchGroups as BankMatchGroupsData, BankMatchLine } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { catalog } from '../src/i18n/runtime.ts';
import {
  bankMatchEvidenceOf,
  countLookByConfidence,
  filterLookByConfidence,
  resolveSelectedCleanLines,
  sumBankMatchAmounts,
  summarizeCleanSelection,
  toggleCleanLineSelection,
} from '../src/lib/bank-groups.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

interface ConfirmRecord {
  title: string;
  description: string;
  confirm: string;
  disabled?: boolean | undefined;
  onConfirm: () => void;
}

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  legalEntityId: '0190a000-0000-7000-8000-0000000000e1' as string | undefined,
  org: null as Record<string, unknown> | null,
  matchGroups: null as BankMatchGroupsData | null,
  confirms: [] as ConfirmRecord[],
  clientCalls: [] as Array<{ path: string; input: unknown }>,
  proposalSeq: 0,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  return {
    ...actual,
    Link: ({ children, className }: { children?: ReactNode; className?: string }) => (
      <a href="#mock" className={className}>
        {children}
      </a>
    ),
  };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({
    ready: true,
    legalEntityId: testState.legalEntityId,
    entities: [],
  }),
}));

vi.mock('../src/components/bank-candidates-sentence.tsx', () => ({
  BankCandidatesSentence: () => null,
}));

vi.mock('../src/components/confirm-dialog.tsx', () => ({
  ConfirmDialog: (props: ConfirmRecord & { children?: ReactNode }) => {
    testState.confirms.push(props);
    return (
      <button
        type="button"
        className="min-h-11"
        data-testid="match-clean-action"
        data-confirm-title={props.title}
        data-confirm-description={props.description}
        disabled={props.disabled}
        onClick={() => {
          if (!props.disabled) props.onConfirm();
        }}
      >
        {props.children}
      </button>
    );
  },
}));

vi.mock('@ludy/ui/components/checkbox', () => ({
  Checkbox: ({
    checked,
    disabled,
    onCheckedChange,
    'aria-label': ariaLabel,
    'data-testid': testId,
  }: {
    checked?: boolean | undefined;
    disabled?: boolean | undefined;
    onCheckedChange?: ((checked: boolean) => void) | undefined;
    'aria-label'?: string | undefined;
    'data-testid'?: string | undefined;
  }) => (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked ? 'true' : 'false'}
      aria-label={ariaLabel}
      data-testid={testId}
      disabled={disabled}
      onClick={() => {
        if (!disabled) onCheckedChange?.(!checked);
      }}
    />
  ),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });
  const resolveQuery = (path: string): unknown => {
    if (path === 'org.get') return testState.org;
    if (path === 'bank.matchGroups') return testState.matchGroups;
    if (path === 'chart.get') return { agents: [] };
    if (path === 'chart.templates') return [];
    return null;
  };
  const makeNode = (path: string[]): unknown =>
    new Proxy(
      (...args: unknown[]) => {
        const joined = path.join('.');
        testState.clientCalls.push({ path: joined, input: args[0] });
        if (joined === 'inbox.request') {
          testState.proposalSeq += 1;
          return Promise.resolve({ proposalId: `prop-${testState.proposalSeq}` });
        }
        if (joined === 'inbox.approveMany') {
          const payload = args[0] as { items: Array<{ id: string }> };
          return Promise.resolve({
            results: payload.items.map((item) => ({ id: item.id, outcome: 'approved' as const })),
          });
        }
        return Promise.resolve({});
      },
      {
        get: (_t, prop: string) => {
          if (prop === 'queryOptions') {
            return (opts?: { input?: unknown }) => {
              const joined = path.join('.');
              return {
                queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
                queryFn: async () => resolveQuery(joined),
              };
            };
          }
          if (prop === 'key') return () => path;
          return makeNode([...path, prop]);
        },
      },
    );
  return {
    orpc: makeNode([]),
    client: makeNode([]),
    queryClient: testState.qc,
    errorMessage: String,
    isStepUpRequired: () => false,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { BankMatchGroups } = await import('../src/components/bank-match-groups.tsx');
const { ConfidenceReasonChips } = await import('../src/components/proposal-badges.tsx');

const CLEAN_LINE_1: BankMatchLine = {
  bankAccount: '1010',
  line: {
    id: '0190a000-0000-7000-8000-000000000201',
    date: '2026-12-05',
    description: 'WIRE 0309876546 INV 101',
    amount: '450.25',
    balance: '5450.25',
    reference: 'WIRE-101',
    ambiguous: false,
    importId: '0190a000-0000-7000-8000-000000000099',
    state: { status: 'open' },
  },
  voucher: {
    type: 'bank_credit',
    date: '2026-12-05',
    amount: '450.25',
    description: 'WIRE 0309876546 INV 101',
    counterAccount: '1200',
  },
  suggested: {
    party: { id: 'p-1', name: 'Acme US Corp', taxCode: '0309876546' },
    reason: 'tax_code',
    invoice: { series: 'INV', number: '101' },
  },
  candidates: [
    {
      party: { id: 'p-1', name: 'Acme US Corp', taxCode: '0309876546' },
      reason: 'tax_code',
      invoice: { series: 'INV', number: '101' },
    },
  ],
  confidenceTier: 'high',
  confidenceScore: '0.94',
  confidenceReasons: ['bank_match_strong'],
  group: 'clean',
  why: null,
};

const CLEAN_LINE_2_HIGH_VAL: BankMatchLine = {
  bankAccount: '1010',
  line: {
    id: '0190a000-0000-7000-8000-000000000202',
    date: '2026-12-06',
    description: 'WIRE 0309876546 INV 202',
    amount: '-1250.50',
    balance: '4199.75',
    reference: 'WIRE-202',
    ambiguous: false,
    importId: '0190a000-0000-7000-8000-000000000099',
    state: { status: 'open' },
  },
  voucher: {
    type: 'bank_debit',
    date: '2026-12-06',
    amount: '1250.50',
    description: 'WIRE 0309876546 INV 202',
    counterAccount: '2000',
  },
  suggested: {
    party: { id: 'p-2', name: 'Global Cloud Inc', taxCode: '0309876546' },
    reason: 'invoice',
    invoice: { series: 'BILL', number: '202' },
  },
  candidates: [
    {
      party: { id: 'p-2', name: 'Global Cloud Inc', taxCode: '0309876546' },
      reason: 'invoice',
      invoice: { series: 'BILL', number: '202' },
    },
  ],
  confidenceTier: 'medium',
  confidenceScore: '0.79',
  confidenceReasons: ['bank_match_strong', 'high_value_amount'],
  group: 'clean',
  why: null,
};

const LOOK_LINE_MEDIUM: BankMatchLine = {
  bankAccount: '1010',
  line: {
    id: '0190a000-0000-7000-8000-000000000203',
    date: '2026-12-08',
    description: 'ACH GLOBAL CLOUD',
    amount: '-820.00',
    balance: '3379.75',
    reference: 'ACH-303',
    ambiguous: false,
    importId: '0190a000-0000-7000-8000-000000000099',
    state: { status: 'open' },
  },
  voucher: {
    type: 'bank_debit',
    date: '2026-12-08',
    amount: '820.00',
    description: 'ACH GLOBAL CLOUD',
    counterAccount: '2000',
  },
  suggested: {
    party: { id: 'p-2', name: 'Global Cloud Inc', taxCode: null },
    reason: 'learned',
  },
  candidates: [{ party: { id: 'p-2', name: 'Global Cloud Inc', taxCode: null }, reason: 'learned' }],
  confidenceTier: 'medium',
  confidenceScore: '0.78',
  confidenceReasons: ['bank_match_learned', 'rule_history_overridden'],
  group: 'look',
  why: 'weak',
};

const LOOK_LINE_LOW: BankMatchLine = {
  bankAccount: '1010',
  line: {
    id: '0190a000-0000-7000-8000-000000000204',
    date: '2026-12-09',
    description: 'DUPLICATE WIRE REF',
    amount: '-500.00',
    balance: '2879.75',
    reference: 'DUP-404',
    ambiguous: true,
    importId: '0190a000-0000-7000-8000-000000000099',
    state: { status: 'open' },
  },
  voucher: {
    type: 'bank_debit',
    date: '2026-12-09',
    amount: '500.00',
    description: 'DUPLICATE WIRE REF',
    counterAccount: '2000',
  },
  suggested: null,
  candidates: [
    { party: { id: 'p-1', name: 'Acme US Corp', taxCode: null }, reason: 'name' },
    { party: { id: 'p-2', name: 'Global Cloud Inc', taxCode: null }, reason: 'name' },
  ],
  confidenceTier: 'low',
  confidenceScore: '0.45',
  confidenceReasons: ['bank_match_ambiguous'],
  group: 'look',
  why: 'several',
};

const SAMPLE_GROUPS: BankMatchGroupsData = {
  clean: [CLEAN_LINE_1, CLEAN_LINE_2_HIGH_VAL],
  look: [LOOK_LINE_MEDIUM, LOOK_LINE_LOW],
  more: false,
};

function renderStatic(node: ReactNode, locale: 'en' | 'vi' = 'en', currency = 'USD'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
        <OrgCurrencyProvider currency={currency}>{node}</OrgCurrencyProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
}

async function flushDom(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 10));
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

describe('pure decimal.js selective batch & exception filter helpers (#12641)', () => {
  it('sums positive and negative line amounts exactly with decimal.js', () => {
    expect(sumBankMatchAmounts([])).toBe('0');
    expect(sumBankMatchAmounts([CLEAN_LINE_1, CLEAN_LINE_2_HIGH_VAL])).toBe('1700.75');
    expect(sumBankMatchAmounts([CLEAN_LINE_1])).toBe('450.25');
  });

  it('toggles individual Clean lines, prunes stale IDs, and summarizes subset totals', () => {
    const clean = [CLEAN_LINE_1, CLEAN_LINE_2_HIGH_VAL];
    expect(resolveSelectedCleanLines(clean, null)).toHaveLength(2);
    expect(summarizeCleanSelection(clean, null)).toMatchObject({
      selectedCount: 2,
      totalCount: 2,
      selectedTotal: '1700.75',
      allSelected: true,
      noneSelected: false,
    });

    const unchecked = toggleCleanLineSelection(clean, null, CLEAN_LINE_2_HIGH_VAL.line.id, false);
    expect([...unchecked]).toEqual([CLEAN_LINE_1.line.id]);
    expect(summarizeCleanSelection(clean, unchecked)).toMatchObject({
      selectedCount: 1,
      totalCount: 2,
      selectedTotal: '450.25',
      allSelected: false,
      noneSelected: false,
    });

    const withStale = new Set(['stale-id', CLEAN_LINE_1.line.id]);
    const rechecked = toggleCleanLineSelection(clean, withStale, CLEAN_LINE_2_HIGH_VAL.line.id, true);
    expect(rechecked.has('stale-id')).toBe(false);
    expect(rechecked.size).toBe(2);

    expect(summarizeCleanSelection(clean, new Set())).toMatchObject({
      selectedCount: 0,
      selectedTotal: '0',
      noneSelected: true,
      allSelected: false,
    });
  });

  it('counts and filters Look exception lines by all / medium / low confidence tier', () => {
    const look = [LOOK_LINE_MEDIUM, LOOK_LINE_LOW];
    expect(countLookByConfidence(look)).toEqual({ all: 2, medium: 1, low: 1 });
    expect(filterLookByConfidence(look, 'all')).toHaveLength(2);
    expect(filterLookByConfidence(look, 'medium').map((l) => l.line.id)).toEqual([LOOK_LINE_MEDIUM.line.id]);
    expect(filterLookByConfidence(look, 'low').map((l) => l.line.id)).toEqual([LOOK_LINE_LOW.line.id]);
  });

  it('extracts deterministic evidence summaries including invoice ref, bank ref, score percent, override history, and high-value cap', () => {
    expect(bankMatchEvidenceOf(CLEAN_LINE_1)).toEqual({
      reason: 'taxCodeInvoice',
      invoiceRef: 'INV-101',
      voucherRef: null,
      bankRef: 'WIRE-101',
      counterAccount: '1200',
      partyName: 'Acme US Corp',
      candidateCount: 1,
      confidenceScorePercent: '94',
      hasOverrideHistory: false,
      hasHighValueCap: false,
    });
    expect(bankMatchEvidenceOf(CLEAN_LINE_2_HIGH_VAL)).toMatchObject({
      invoiceRef: 'BILL-202',
      voucherRef: null,
      bankRef: 'WIRE-202',
      confidenceScorePercent: '79',
      hasHighValueCap: true,
      hasOverrideHistory: false,
    });
    expect(bankMatchEvidenceOf(LOOK_LINE_MEDIUM)).toMatchObject({
      reason: 'learned',
      voucherRef: null,
      bankRef: 'ACH-303',
      confidenceScorePercent: '78',
      hasOverrideHistory: true,
      hasHighValueCap: false,
    });
  });
});

describe('BankMatchGroups currency-aware explainability, selective batches, and tenancy guards (#12641)', () => {
  const domHarness = createScopedDomHarness();

  function seedOrg(slug: string, baseCurrency: string, groups: BankMatchGroupsData = SAMPLE_GROUPS) {
    testState.qc.clear();
    testState.confirms.length = 0;
    testState.clientCalls.length = 0;
    testState.proposalSeq = 0;
    testState.legalEntityId = '0190a000-0000-7000-8000-0000000000e1';
    testState.org = { id: `org-${slug}`, slug, name: slug, role: 'owner', baseCurrency, permissions: [] };
    testState.matchGroups = groups;
    testState.qc.setQueryData(['org', 'get'], testState.org);
    testState.qc.setQueryData(
      ['bank', 'matchGroups', { bankAccount: '1010', period: '2026-12', legalEntityId: testState.legalEntityId }],
      groups,
    );
    testState.qc.setQueryData(['chart', 'get'], { agents: [] });
    testState.qc.setQueryData(['chart', 'templates'], []);
  }

  beforeEach(() => {
    seedOrg('global-us', 'USD');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
  });

  it('SSR: renders ConfidenceReasonChips on Clean and Look rows, currency-aware high-value chip, and fails closed on slug mismatch', () => {
    const usdEn = renderStatic(<BankMatchGroups slug="global-us" bankAccount="1010" month="2026-12" canApprove />, 'en', 'USD');
    expect(usdEn).toContain('data-testid="confidence-reason-bank_match_strong"');
    expect(usdEn).toContain('data-testid="confidence-reason-high_value_amount"');
    expect(usdEn).toMatch(/Amount is (?:US)?\$1,000\.00 or higher/);
    expect(usdEn).toContain('Why Ly proposed this');
    expect(usdEn).toContain('data-testid="match-look-filter-group"');
    expect(usdEn).toContain('data-testid="match-clean-select-all"');
    expect(usdEn).toContain('data-testid="match-clean-clear"');

    // VND zero-regression wording in both VI and EN.
    const vndVi = renderStatic(<ConfidenceReasonChips reasons={['high_value_amount']} bookCurrency="VND" />, 'vi', 'VND');
    expect(vndVi).toContain('Giá trị từ 20 triệu đồng trở lên');
    const vndEn = renderStatic(<ConfidenceReasonChips reasons={['high_value_amount']} bookCurrency="VND" />, 'en', 'VND');
    expect(vndEn).toContain('Amount is 20,000,000 VND or higher');

    // Fail-closed on org slug mismatch (cached global-us org while active slug is other-org).
    const mismatchHtml = renderStatic(<BankMatchGroups slug="other-org" bankAccount="1010" month="2026-12" canApprove />, 'en', 'USD');
    expect(mismatchHtml).toBe('');
  });

  it('mounted DOM: unchecking Clean lines updates decimal.js total and submits ONLY checked lines, expands deterministic evidence on Clean & Look, filters Look by confidence, enforces WCAG 2.5.3 in EN & VI, and resets on org/entity switch', async () => {
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    domHarness.setMountedRoot(root);

    const renderGroups = async (slug = 'global-us', locale: 'en' | 'vi' = 'en', currency = 'USD') => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
              <OrgCurrencyProvider currency={currency}>
                <BankMatchGroups slug={slug} bankAccount="1010" month="2026-12" canApprove />
              </OrgCurrencyProvider>
            </IntlProvider>
          </QueryClientProvider>,
        );
        await flushDom();
      });
    };

    await renderGroups('global-us', 'en', 'USD');
    const rootNode = container as unknown as FakeDomNode;

    // Initial state: both Clean lines checked, total = $1,700.75.
    expect(rootNode.querySelector('[data-testid="match-clean-selection-summary"]')?.textContent).toContain('2 of 2 selected');
    expect(rootNode.querySelector('[data-testid="match-clean-selection-summary"]')?.textContent).toMatch(/1[.,]700/);
    expect(testState.confirms.at(-1)?.description).toMatch(/1[.,]700/);

    // WCAG 2.5.3 Label-in-Name on every button with aria-label in EN.
    for (const selector of [
      '[data-testid="match-clean-select-all"]',
      '[data-testid="match-clean-clear"]',
      `[data-testid="match-evidence-toggle-${CLEAN_LINE_1.line.id}"]`,
      `[data-testid="match-evidence-toggle-${LOOK_LINE_MEDIUM.line.id}"]`,
    ]) {
      const btn = rootNode.querySelector(selector);
      expect(btn, selector).not.toBeNull();
      const visible = btn!.textContent.trim();
      const aria = btn!.getAttribute('aria-label') ?? '';
      expect(aria.startsWith(visible), `${selector}: "${aria}" startsWith "${visible}"`).toBe(true);
    }

    // Expand deterministic "Why Ly proposed this" on Clean line 2 (high-value) and Look medium line (overridden rule).
    const cleanToggle = rootNode.querySelector(`[data-testid="match-evidence-toggle-${CLEAN_LINE_2_HIGH_VAL.line.id}"]`)!;
    expect(cleanToggle.getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      clickNode(cleanToggle);
      await flushDom();
    });
    expect(cleanToggle.getAttribute('aria-expanded')).toBe('true');
    const cleanPanel = rootNode.querySelector(`[data-testid="match-evidence-panel-${CLEAN_LINE_2_HIGH_VAL.line.id}"]`);
    expect(cleanPanel).not.toBeNull();
    expect(cleanPanel?.textContent).toContain('BILL-202');
    expect(cleanPanel?.textContent).toContain('79% (0.79)');
    expect(cleanPanel?.textContent).toContain('Works with AI off');

    const lookToggle = rootNode.querySelector(`[data-testid="match-evidence-toggle-${LOOK_LINE_MEDIUM.line.id}"]`)!;
    await act(async () => {
      clickNode(lookToggle);
      await flushDom();
    });
    const lookPanel = rootNode.querySelector(`[data-testid="match-evidence-panel-${LOOK_LINE_MEDIUM.line.id}"]`);
    expect(lookPanel).not.toBeNull();
    expect(lookPanel?.textContent).toContain('ACH-303');
    expect(lookPanel?.textContent).toContain('Previously overridden by reviewers');

    // Look confidence filter pills: medium -> 1 row, low -> 1 row, all -> 2 rows.
    expect(rootNode.querySelectorAll('[data-testid="match-look-line"]')).toHaveLength(2);
    await act(async () => {
      clickNode(rootNode.querySelector('[data-testid="match-look-filter-medium"]')!);
      await flushDom();
    });
    expect(rootNode.querySelector('[data-testid="match-look-filter-medium"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(rootNode.querySelectorAll('[data-testid="match-look-line"]')).toHaveLength(1);

    await act(async () => {
      clickNode(rootNode.querySelector('[data-testid="match-look-filter-low"]')!);
      await flushDom();
    });
    expect(rootNode.querySelector('[data-testid="match-look-filter-low"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(rootNode.querySelectorAll('[data-testid="match-look-line"]')).toHaveLength(1);

    // Clear selection disables Confirm; Select All re-enables; unchecking high-value line 2 leaves only line 1 ($450.25).
    await act(async () => {
      clickNode(rootNode.querySelector('[data-testid="match-clean-clear"]')!);
      await flushDom();
    });
    expect(rootNode.querySelector('[data-testid="match-clean-selection-summary"]')?.textContent).toContain('0 of 2 selected');
    expect(rootNode.querySelector('[data-testid="match-clean-action"]')?.disabled).toBe(true);

    await act(async () => {
      clickNode(rootNode.querySelector('[data-testid="match-clean-select-all"]')!);
      await flushDom();
    });
    expect(rootNode.querySelector('[data-testid="match-clean-selection-summary"]')?.textContent).toContain('2 of 2 selected');

    await act(async () => {
      clickNode(rootNode.querySelector(`[data-testid="match-clean-checkbox-${CLEAN_LINE_2_HIGH_VAL.line.id}"]`)!);
      await flushDom();
    });
    expect(rootNode.querySelector('[data-testid="match-clean-selection-summary"]')?.textContent).toContain('1 of 2 selected');
    expect(rootNode.querySelector('[data-testid="match-clean-selection-summary"]')?.textContent).toContain('450');

    // Switch to VI locale and verify WCAG 2.5.3 Label-in-Name verbatim prefix on rendered DOM.
    await renderGroups('global-us', 'vi', 'USD');
    for (const selector of [
      '[data-testid="match-clean-select-all"]',
      '[data-testid="match-clean-clear"]',
      `[data-testid="match-evidence-toggle-${CLEAN_LINE_1.line.id}"]`,
    ]) {
      const btn = rootNode.querySelector(selector);
      expect(btn, selector).not.toBeNull();
      const visible = btn!.textContent.trim();
      const aria = btn!.getAttribute('aria-label') ?? '';
      expect(aria.startsWith(visible), `VI ${selector}: "${aria}" startsWith "${visible}"`).toBe(true);
    }

    // Confirm submits ONLY the 1 checked Clean line through inbox.request + inbox.approveMany.
    await act(async () => {
      clickNode(rootNode.querySelector('[data-testid="match-clean-action"]')!);
      await flushDom();
    });
    const requests = testState.clientCalls.filter((c) => c.path === 'inbox.request');
    const approvals = testState.clientCalls.filter((c) => c.path === 'inbox.approveMany');
    expect(requests).toHaveLength(1);
    const reqInput = requests[0]?.input as { input?: { bankLineId?: string } } | undefined;
    expect(reqInput?.input?.bankLineId).toBe(CLEAN_LINE_1.line.id);
    expect(approvals).toHaveLength(1);
    const approveInput = approvals[0]?.input as { items?: Array<{ id: string }> } | undefined;
    expect(approveInput?.items).toHaveLength(1);

    // Switching legalEntityId resets run, selection (back to all 2), lookFilter (back to all), and expanded panels.
    testState.legalEntityId = '0190a000-0000-7000-8000-0000000000e9';
    testState.qc.setQueryData(
      ['bank', 'matchGroups', { bankAccount: '1010', period: '2026-12', legalEntityId: testState.legalEntityId }],
      SAMPLE_GROUPS,
    );
    await renderGroups('global-us', 'en', 'USD');
    expect(rootNode.querySelector('[data-testid="match-clean-selection-summary"]')?.textContent).toContain('2 of 2 selected');
    expect(rootNode.querySelector('[data-testid="match-look-filter-all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(rootNode.querySelector(`[data-testid="match-evidence-panel-${CLEAN_LINE_2_HIGH_VAL.line.id}"]`)).toBeNull();

    // Switching slug while cached org still holds 'global-us' fails closed.
    await renderGroups('other-org', 'en', 'USD');
    expect(rootNode.querySelector('[data-testid="match-groups"]')).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });
});

describe('Bilingual parity, WCAG 2.5.3, and hygiene guardrails (#12641)', () => {
  function leafEntries(obj: Record<string, unknown>, prefix = ''): Array<[string, string]> {
    const out: Array<[string, string]> = [];
    for (const [k, v] of Object.entries(obj)) {
      const next = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        out.push(...leafEntries(v as Record<string, unknown>, next));
      } else {
        out.push([next, String(v)]);
      }
    }
    return out.sort(([a], [b]) => a.localeCompare(b));
  }

  function icuPlaceholders(message: string): string[] {
    const names = new Set<string>();
    for (const match of message.matchAll(/\{([a-zA-Z0-9_]+)(?:,|\})/g)) {
      if (match[1]) names.add(match[1]);
    }
    return [...names].sort();
  }

  it('maintains 1:1 EN/VI key and ICU placeholder parity across bank.match and inbox.confidence', () => {
    for (const [enObj, viObj] of [
      [en.bank.match as unknown as Record<string, unknown>, viMessages.bank.match as unknown as Record<string, unknown>],
      [en.inbox.confidence as unknown as Record<string, unknown>, viMessages.inbox.confidence as unknown as Record<string, unknown>],
    ] as const) {
      const enLeaves = leafEntries(enObj);
      const viLeaves = leafEntries(viObj);
      expect(enLeaves.map(([k]) => k)).toEqual(viLeaves.map(([k]) => k));
      for (let i = 0; i < enLeaves.length; i += 1) {
        const [key, enVal] = enLeaves[i]!;
        const [, viVal] = viLeaves[i]!;
        expect(icuPlaceholders(viVal), key).toEqual(icuPlaceholders(enVal));
        expect(enVal, `en ${key}`).not.toContain('\u2014');
        expect(viVal, `vi ${key}`).not.toContain('\u2014');
      }
    }
  });

  it('enforces SPDX line 1, zero em dashes, zero coworker chat UI, >= 44px targets, and explicit bookCurrency on all f.money calls', () => {
    const componentSrc = readFileSync(resolve(import.meta.dirname, '../src/components/bank-match-groups.tsx'), 'utf8');
    const libSrc = readFileSync(resolve(import.meta.dirname, '../src/lib/bank-groups.ts'), 'utf8');
    const badgesSrc = readFileSync(resolve(import.meta.dirname, '../src/components/proposal-badges.tsx'), 'utf8');
    const testSrc = readFileSync(resolve(import.meta.dirname, './bank-match-groups-confidence.test.tsx'), 'utf8');

    for (const [name, src] of [
      ['bank-match-groups.tsx', componentSrc],
      ['bank-groups.ts', libSrc],
      ['proposal-badges.tsx', badgesSrc],
      ['bank-match-groups-confidence.test.tsx', testSrc],
    ] as const) {
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), name).toBe(true);
      expect(src, name).not.toMatch(/Hỏi\s+Ly|Ask\s+Ly|\u2014/i);
    }

    expect(componentSrc).toContain('min-h-11');
    expect(componentSrc).toContain('orgMatchesSlug');
    // Every f.money(...) call in bank-match-groups.tsx must pass explicit bookCurrency as 2nd argument.
    const moneyCalls = [...componentSrc.matchAll(/f\.money\(([^)]+)\)/g)].map((m) => m[1] ?? '');
    expect(moneyCalls.length).toBeGreaterThanOrEqual(4);
    for (const args of moneyCalls) {
      expect(args, `f.money(${args})`).toContain('bookCurrency');
    }
  });
});
