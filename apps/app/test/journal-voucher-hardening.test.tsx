// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted UI tests for Wave 23-6 (#12834):
// - Fail-closed orgMatchesSlug gating on booksEffective, accounts, parties, staff advances, and form submission
// - Synchronous [slug, entity.legalEntityId] state reset (draft lines, partyId, memo, date, idempotencyKey, mutation state)
// - Global local calendar ISO date parity vs Vietnam today (UTC+7)
// - Exact decimal.js imbalance (Debit - Credit, quantized via CURRENCY_MINOR_UNITS, -0 -> 0) and 1-click auto-balance
//   across VND (0dp), USD/EUR/GBP (2dp), and KWD (3dp) without auto-submitting
// - WCAG 2.5.3 verbatim visible-text prefix in EN/VI aria-labels, >=44px mobile touch targets, tabular-nums,
//   1:1 EN/VI i18n parity, and zero coworker chat / DOS branding leakage.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type FormEvent, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JOURNAL_VOUCHER_MAX_LINES, vietnamToday, type AccountingRegime } from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider, OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { formatMoney } from '../src/lib/format.ts';
import {
  applyJournalAutoBalance,
  defaultJournalVoucherDate,
  formatJournalInputAmount,
  journalCurrencyMinorUnits,
  journalImbalance,
  localCalendarIsoDate,
  planJournalAutoBalance,
  type JournalCopy,
  type JournalFormLine,
} from '../src/lib/journal-voucher.ts';
import { createScopedDomHarness, FakeDomNode } from './fake-dom.ts';

const ENTITY_A = '0195f000-0000-7000-8000-0000000000a1';
const ENTITY_B = '0195f000-0000-7000-8000-0000000000b2';
const PARTY_A = '0195f000-1111-7000-8000-000000000001';

const VN_ACCOUNTS = [
  { code: '6422', name: 'Chi phí quản lý doanh nghiệp', parentCode: '642', rootCode: '642', active: true, custom: false },
  { code: '331', name: 'Phải trả cho người bán', parentCode: null, rootCode: '331', active: true, custom: false },
  { code: '1111', name: 'Tiền Việt Nam', parentCode: '111', rootCode: '111', active: true, custom: false },
  { code: '141', name: 'Tạm ứng', parentCode: null, rootCode: '141', active: true, custom: false },
];

const GLOBAL_ACCOUNTS = [
  { code: '6200', name: 'Operating Expenses', parentCode: null, rootCode: '6200', active: true, custom: false },
  { code: '2000', name: 'Accounts Payable', parentCode: null, rootCode: '2000', active: true, custom: false },
  { code: '1000', name: 'Cash on Hand', parentCode: null, rootCode: '1000', active: true, custom: false },
];

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  org: null as {
    slug?: string;
    role?: 'owner' | 'admin' | 'member' | 'viewer';
    localizationPack?: 'vn' | 'global';
    baseCurrency?: string;
  } | null,
  entity: {
    ready: true,
    legalEntityId: '0195f000-0000-7000-8000-0000000000a1' as string | undefined,
    entities: [] as Array<{ id: string; name: string }>,
  },
  accounts: [] as Array<{ code: string; name: string; parentCode: string | null; rootCode: string; active: boolean; custom: boolean }>,
  parties: [] as Array<{ id: string; name: string; taxCode: string | null }>,
  regime: 'tt133' as AccountingRegime,
  calledEndpoints: [] as string[],
  mutations: [] as Array<{ command: string; idempotencyKey: string; input: Record<string, unknown> }>,
  mutationResponse: { proposalId: '0195f000-9999-7000-8000-000000000001' } as { proposalId: string } | null,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    to,
    params,
    className,
  }: {
    children?: ReactNode;
    to?: string;
    params?: Record<string, string>;
    className?: string;
  }) => {
    let href = to ?? '#';
    if (params) {
      for (const [k, v] of Object.entries(params)) href = href.replace(`$${k}`, encodeURIComponent(v));
    }
    return (
      <a href={href} className={className}>
        {children}
      </a>
    );
  },
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => state.entity,
}));

vi.mock('../src/components/form-panel.tsx', () => ({
  FormPanel: ({
    title,
    description,
    busy,
    onSubmit,
    footer,
    children,
  }: {
    title: string;
    description?: ReactNode;
    busy?: boolean;
    onClose: () => void;
    onSubmit?: ((event: FormEvent<HTMLFormElement>) => void) | undefined;
    footer: ReactNode | ((close: () => void) => ReactNode);
    children: ReactNode;
  }) => {
    const renderedFooter = typeof footer === 'function' ? footer(() => undefined) : footer;
    if (!onSubmit) {
      return (
        <div data-testid="journal-voucher-result-panel">
          <h2>{title}</h2>
          {children}
          <div>{renderedFooter}</div>
        </div>
      );
    }
    return (
      <form aria-label={title} data-testid="journal-voucher-form" data-busy={busy ? 'true' : 'false'} onSubmit={onSubmit}>
        <h2>{title}</h2>
        {description ? <p>{description}</p> : null}
        {children}
        <div>{renderedFooter}</div>
      </form>
    );
  },
}));

vi.mock('../src/components/date-input.tsx', () => ({
  DateInput: ({
    value,
    onChange,
    inputClassName,
  }: {
    value: string;
    onChange: (next: string) => void;
    inputClassName?: string;
  }) => (
    <input
      type="text"
      data-testid="journal-voucher-date-input"
      className={inputClassName}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  ),
}));

vi.mock('../src/components/party-combobox.tsx', () => ({
  PartyCombobox: ({
    value,
    onChange,
    inputProps,
  }: {
    value: string;
    onChange: (partyId: string) => void;
    noneLabel: string;
    inputProps?: Record<string, unknown>;
  }) => (
    <input
      type="text"
      data-testid="journal-voucher-party-input"
      data-party-id={value}
      aria-label={typeof inputProps?.['aria-label'] === 'string' ? inputProps['aria-label'] : undefined}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  ),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
            queryFn: async () => {
              const joined = path.join('.');
              state.calledEndpoints.push(joined);
              if (joined === 'org.get') return state.org;
              if (joined === 'booksRegime.effective') return { regime: state.regime, chartVersion: '2026.1' };
              if (joined === 'accounts.list') return state.accounts;
              if (joined === 'parties.list') return state.parties;
              if (joined === 'financeStaffAdvances.get') return [];
              return null;
            },
            retryOnMount: false,
          });
        }
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => ({
            mutationFn: async (payload: { command: string; idempotencyKey: string; input: Record<string, unknown> }) => {
              state.mutations.push(payload);
              return state.mutationResponse ?? { proposalId: '0195f000-9999-7000-8000-000000000001' };
            },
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

// Register oninput/onchange before importing react-dom/client so React 19 attaches input listeners to FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { JournalVoucherFormPanel } = await import('../src/routes/journal-voucher.tsx');

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode, value: string): void {
  if (node.tagName === 'INPUT' && node.type === '') {
    node.type = 'text';
  }
  fakeValueSetter.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function submitForm(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

async function flushQueries(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  });
}

const line = (
  account: string,
  debit: string,
  credit: string,
  options: { partyId?: string; amountLocale?: 'en' | 'vi' } = {},
): JournalFormLine => ({
  account,
  partyId: options.partyId ?? '',
  debit,
  credit,
  ...(options.amountLocale ? { amountLocale: options.amountLocale } : {}),
});

describe('Pure journal voucher decimal.js imbalance, auto-balance, and Global date helpers (#12834)', () => {
  it('resolves CURRENCY_MINOR_UNITS safely across 0dp, 2dp, 3dp, 4dp, and unlisted/prototype keys', () => {
    expect(journalCurrencyMinorUnits('VND')).toBe(0);
    expect(journalCurrencyMinorUnits('jpy')).toBe(0);
    expect(journalCurrencyMinorUnits('USD')).toBe(2);
    expect(journalCurrencyMinorUnits(' EUR ')).toBe(2);
    expect(journalCurrencyMinorUnits('GBP')).toBe(2);
    expect(journalCurrencyMinorUnits('KWD')).toBe(3);
    expect(journalCurrencyMinorUnits('CLF')).toBe(4);
    expect(journalCurrencyMinorUnits('XYZ')).toBe(0);
    expect(journalCurrencyMinorUnits('constructor')).toBe(0);
    expect(journalCurrencyMinorUnits('__proto__')).toBe(0);
  });

  it('computes exact decimal.js imbalance without JS float drift and normalizes -0 to 0 across VND/USD/EUR/GBP/KWD', () => {
    // Classic IEEE-754 float trap: 0.1 + 0.2 - 0.3 !== 0 in JS numbers, exact 0 in decimal.js.
    const floatTrap = journalImbalance(
      [line('6200', '0.10', ''), line('6200', '0.20', ''), line('1000', '', '0.30')],
      'USD',
      'en',
    );
    expect(floatTrap).toEqual({
      debit: '0.3',
      credit: '0.3',
      signedDifference: '0',
      absDifference: '0',
      missingSide: null,
      balanced: true,
      hasInvalidAmount: false,
      minorUnits: 2,
    });
    expect(Object.is(floatTrap.signedDifference, '-0')).toBe(false);

    // VND (0dp): Debit exceeds Credit -> short on Credit.
    const vndShortCredit = journalImbalance(
      [line('6422', '1.500.000', ''), line('331', '', '500.000')],
      'VND',
      'vi',
    );
    expect(vndShortCredit).toEqual({
      debit: '1500000',
      credit: '500000',
      signedDifference: '1000000',
      absDifference: '1000000',
      missingSide: 'credit',
      balanced: false,
      hasInvalidAmount: false,
      minorUnits: 0,
    });

    // EUR / GBP (2dp): Credit exceeds Debit -> short on Debit, signedDifference is negative.
    const eurShortDebit = journalImbalance(
      [line('6200', '100,25', ''), line('2000', '', '250,70')],
      'EUR',
      'vi',
    );
    expect(eurShortDebit).toEqual({
      debit: '100.25',
      credit: '250.7',
      signedDifference: '-150.45',
      absDifference: '150.45',
      missingSide: 'debit',
      balanced: false,
      hasInvalidAmount: false,
      minorUnits: 2,
    });

    const gbpShortCredit = journalImbalance(
      [line('6200', '1,234.56', ''), line('2000', '', '234.55')],
      'GBP',
      'en',
    );
    expect(gbpShortCredit.signedDifference).toBe('1000.01');
    expect(gbpShortCredit.absDifference).toBe('1000.01');
    expect(gbpShortCredit.missingSide).toBe('credit');

    // KWD (3dp): exact 3-decimal precision.
    const kwdShortCredit = journalImbalance(
      [line('6200', '100.125', ''), line('6200', '0.005', ''), line('1000', '', '40.005')],
      'KWD',
      'en',
    );
    expect(kwdShortCredit).toEqual({
      debit: '100.13',
      credit: '40.005',
      signedDifference: '60.125',
      absDifference: '60.125',
      missingSide: 'credit',
      balanced: false,
      hasInvalidAmount: false,
      minorUnits: 3,
    });

    // Invalid amount flags hasInvalidAmount without crashing.
    const invalid = journalImbalance([line('6422', '1000', ''), line('331', '', '12x')], 'VND', 'vi');
    expect(invalid.hasInvalidAmount).toBe(true);
    expect(invalid.absDifference).toBe('1000');
  });

  it('plans and immutably applies 1-click auto-balance across VND (0dp), USD/EUR/GBP (2dp), and KWD (3dp)', () => {
    // Fills the first empty line without mutating input array.
    const originalVnd = [line('6422', '1.500.000', ''), line('331', '', '')];
    const appliedVnd = applyJournalAutoBalance(originalVnd, () => line('', '', ''), 'VND', 'vi');
    expect(appliedVnd).not.toBeNull();
    expect(appliedVnd!.plan).toEqual({
      targetIndex: 1,
      mode: 'fill_line',
      side: 'credit',
      canonicalAmount: '1500000',
      inputAmount: '1500000',
    });
    expect(originalVnd[1]!.credit).toBe('');
    expect(appliedVnd!.lines[1]!.credit).toBe('1500000');
    expect(journalImbalance(appliedVnd!.lines, 'VND', 'vi').balanced).toBe(true);

    // Appends a balancing line when all existing lines already hold amounts (USD 2dp).
    const twoFilledUsd = [line('6200', '125.40', ''), line('2000', '', '80.15')];
    const appliedUsd = applyJournalAutoBalance(twoFilledUsd, () => line('1000', '', ''), 'USD', 'en');
    expect(appliedUsd).not.toBeNull();
    expect(appliedUsd!.plan).toEqual({
      targetIndex: 2,
      mode: 'append_line',
      side: 'credit',
      canonicalAmount: '45.25',
      inputAmount: '45.25',
    });
    expect(appliedUsd!.lines).toHaveLength(3);
    expect(appliedUsd!.lines[0]!.debit).toBe('125.40');
    expect(appliedUsd!.lines[1]!.credit).toBe('80.15');
    expect(appliedUsd!.lines[2]!.credit).toBe('45.25');
    expect(journalImbalance(appliedUsd!.lines, 'USD', 'en').balanced).toBe(true);

    // KWD (3dp) in Vietnamese locale uses dot thousands and comma decimal and round-trips cleanly.
    const kwdVi = [line('6200', '', '1.234,567', { amountLocale: 'vi' }), line('1000', '', '', { amountLocale: 'vi' })];
    const appliedKwdVi = applyJournalAutoBalance(kwdVi, () => line('', '', ''), 'KWD', 'vi');
    expect(appliedKwdVi).not.toBeNull();
    expect(appliedKwdVi!.plan).toEqual({
      targetIndex: 1,
      mode: 'fill_line',
      side: 'debit',
      canonicalAmount: '1234.567',
      inputAmount: '1.234,567',
    });
    expect(journalImbalance(appliedKwdVi!.lines, 'KWD', 'vi').balanced).toBe(true);

    // Refuses when balanced, when invalid amount exists, when at max lines (50) with no blank line, or on overflow.
    expect(planJournalAutoBalance(appliedUsd!.lines, 'USD', 'en')).toBeNull();
    expect(planJournalAutoBalance([line('6422', '1000', ''), line('331', '', 'bad')], 'VND', 'vi')).toBeNull();
    const fiftyFilled = Array.from({ length: JOURNAL_VOUCHER_MAX_LINES }, (_, idx) =>
      line('6422', String(idx + 1), ''),
    );
    expect(planJournalAutoBalance(fiftyFilled, 'VND', 'vi')).toBeNull();
    const overflow = [line('6422', '999999999999999', ''), line('6422', '999999999999999', ''), line('331', '', '')];
    expect(planJournalAutoBalance(overflow, 'VND', 'vi')).toBeNull();
    expect(formatJournalInputAmount('12.50', 'USD', 'vi')).toBe('12,5');
    expect(formatJournalInputAmount('12.50', 'USD', 'en')).toBe('12.5');
    expect(formatJournalInputAmount('not-a-number', 'USD', 'en')).toBe('');
    expect(formatJournalInputAmount('Infinity', 'USD', 'en')).toBe('');
  });

  it('uses local calendar ISO date for Global orgs and preserves vietnamToday() for VN orgs', () => {
    const instant = new Date('2026-12-25T17:30:00Z');
    expect(defaultJournalVoucherDate({ isGlobalOrg: false, now: instant })).toBe('2026-12-26');
    expect(defaultJournalVoucherDate({ isGlobalOrg: false, now: instant })).toBe(vietnamToday(instant));

    const expectedLocal = `${String(instant.getFullYear()).padStart(4, '0')}-${String(instant.getMonth() + 1).padStart(2, '0')}-${String(instant.getDate()).padStart(2, '0')}`;
    expect(localCalendarIsoDate(instant)).toBe(expectedLocal);
    expect(defaultJournalVoucherDate({ isGlobalOrg: true, now: instant })).toBe(expectedLocal);

    // Invalid Date falls back safely to vietnamToday().
    expect(localCalendarIsoDate(new Date('invalid'))).toBe(vietnamToday());
  });
});

describe('Mounted JournalVoucherFormPanel hardening, Global date parity, and 1-click auto-balance (#12834)', () => {
  const harness = createScopedDomHarness();

  beforeEach(() => {
    harness.installScopedDom();
    state.qc.clear();
    state.org = null;
    state.entity = { ready: true, legalEntityId: ENTITY_A, entities: [] };
    state.accounts = VN_ACCOUNTS;
    state.parties = [{ id: PARTY_A, name: 'Công ty ABC', taxCode: '0101234567' }];
    state.regime = 'tt133';
    state.calledEndpoints.length = 0;
    state.mutations.length = 0;
    state.mutationResponse = { proposalId: '0195f000-9999-7000-8000-000000000001' };
    setActiveLocale('en');
  });

  afterEach(async () => {
    vi.useRealTimers();
    await harness.teardownScopedDom();
  });

  async function mountPanel(
    container: FakeDomNode,
    root: ReturnType<typeof createRoot>,
    options: {
      slug: string;
      locale?: 'en' | 'vi';
      currency?: string;
      copyFrom?: JournalCopy;
      mountKey?: string;
    },
  ): Promise<void> {
    const locale = options.locale ?? 'en';
    const currency = options.currency ?? 'VND';
    setActiveLocale(locale);
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <OrgCurrencyProvider currency={currency}>
              <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
                <JournalVoucherFormPanel
                  key={options.mountKey ?? 'shared-panel'}
                  slug={options.slug}
                  onClose={() => undefined}
                  {...(options.copyFrom ? { copyFrom: options.copyFrom } : {})}
                />
              </IntlProvider>
            </OrgCurrencyProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flushQueries();
  }

  it('fails closed on org slug mismatch by blocking tenant queries, auto-balance, and form submission', async () => {
    state.org = { slug: 'org-a', role: 'owner', localizationPack: 'vn', baseCurrency: 'VND' };
    const copy: JournalCopy = {
      description: 'Stale org A voucher',
      date: '2026-12-20',
      lines: [
        { account: '141', debit: '1500000', credit: '', partyId: PARTY_A },
        { account: '1111', debit: '', credit: '1500000' },
      ],
    };

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await mountPanel(container, root, { slug: 'org-b', locale: 'en', currency: 'VND', copyFrom: copy });

    expect(state.calledEndpoints).toContain('org.get');
    expect(state.calledEndpoints).not.toContain('booksRegime.effective');
    expect(state.calledEndpoints).not.toContain('accounts.list');
    expect(state.calledEndpoints).not.toContain('parties.list');
    expect(state.calledEndpoints).not.toContain('parties.pick');
    expect(state.calledEndpoints).not.toContain('financeStaffAdvances.get');

    // PartyCombobox is NOT mounted when orgMatchesSlug is false (renders locked fallback input instead).
    expect(container.querySelectorAll('[data-testid="journal-voucher-party-input"]')).toHaveLength(0);
    expect(container.querySelectorAll('[data-testid="journal-voucher-party-locked"]')).toHaveLength(2);

    const submitBtn = container.querySelector('button[type="submit"]');
    expect(submitBtn?.disabled).toBe(true);

    // Even programmatic form submit fails closed and never invokes inbox.request.
    const form = container.querySelector('[data-testid="journal-voucher-form"]')!;
    await act(async () => {
      submitForm(form);
    });
    await flushQueries();
    expect(state.mutations).toHaveLength(0);

    // Edit line 2 credit to create an imbalance while mismatched: auto-balance button must remain disabled.
    const creditInputs = container.querySelectorAll('input[placeholder="Credit"]');
    await act(async () => {
      setInputValue(creditInputs[1]!, '');
    });
    const autoBtn = container.querySelector('[data-testid="journal-voucher-auto-balance"]');
    expect(autoBtn).not.toBeNull();
    expect(autoBtn!.disabled).toBe(true);
    await act(async () => {
      clickNode(autoBtn!);
    });
    expect(creditInputs[1]!.value).toBe('');
  });

  it('resets draft lines, partyId, memo, date, mutation state, and idempotencyKey synchronously on [slug, entity.legalEntityId] switches', async () => {
    state.org = { slug: 'acme-vn', role: 'owner', localizationPack: 'vn', baseCurrency: 'VND' };
    state.accounts = VN_ACCOUNTS;

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await mountPanel(container, root, { slug: 'acme-vn', locale: 'en', currency: 'VND' });

    // Fill description, custom date, line memos, partyId, and balanced lines in ENTITY_A.
    const descInput = container.querySelector('input[required]')!;
    const dateInput = container.querySelector('[data-testid="journal-voucher-date-input"]')!;
    const partyInputs = container.querySelectorAll('[data-testid="journal-voucher-party-input"]');
    const debitInputs = container.querySelectorAll('input[placeholder="Debit"]');
    const creditInputs = container.querySelectorAll('input[placeholder="Credit"]');
    const moreDetailsBtn = container.querySelectorAll('button').find((b) => b.textContent === 'Add a note to each line')!;

    await act(async () => {
      setInputValue(descInput, 'Accrued rent entity A');
      setInputValue(dateInput, '2026-11-15');
      setInputValue(partyInputs[0]!, PARTY_A);
      setInputValue(debitInputs[0]!, '1000000');
      setInputValue(creditInputs[1]!, '1000000');
      clickNode(moreDetailsBtn);
    });
    const memoInputs = container.querySelectorAll('input[placeholder="Line description (optional)"]');
    expect(memoInputs.length).toBe(2);
    await act(async () => {
      setInputValue(memoInputs[0]!, 'Branch A office memo');
    });

    // Submit in ENTITY_A to capture idempotencyKey #1 and transition to result panel.
    await act(async () => {
      submitForm(container.querySelector('[data-testid="journal-voucher-form"]')!);
    });
    await flushQueries();
    expect(state.mutations).toHaveLength(1);
    const firstKey = state.mutations[0]!.idempotencyKey;
    expect(state.mutations[0]!.input.legalEntityId).toBe(ENTITY_A);
    expect(state.mutations[0]!.input.date).toBe('2026-11-15');
    expect(container.querySelector('[data-testid="journal-voucher-result-panel"]')).not.toBeNull();

    // Switch legalEntityId -> ENTITY_B: result panel and all stale draft fields reset synchronously.
    state.entity = { ready: true, legalEntityId: ENTITY_B, entities: [] };
    await mountPanel(container, root, { slug: 'acme-vn', locale: 'en', currency: 'VND' });

    expect(container.querySelector('[data-testid="journal-voucher-result-panel"]')).toBeNull();
    expect(container.querySelector('[data-testid="journal-voucher-form"]')).not.toBeNull();
    expect(container.querySelector('input[required]')!.value).toBe('');
    expect(container.querySelector('[data-testid="journal-voucher-date-input"]')!.value).toBe(vietnamToday());
    expect(container.querySelectorAll('input[placeholder="Line description (optional)"]').length).toBe(0);
    for (const p of container.querySelectorAll('[data-testid="journal-voucher-party-input"]')) {
      expect(p.value).toBe('');
    }
    for (const d of container.querySelectorAll('input[placeholder="Debit"]')) {
      expect(d.value).toBe('');
    }
    for (const c of container.querySelectorAll('input[placeholder="Credit"]')) {
      expect(c.value).toBe('');
    }

    // Submit a new entry in ENTITY_B -> idempotencyKey MUST rotate so it can never collide with ENTITY_A.
    await act(async () => {
      setInputValue(container.querySelector('input[required]')!, 'Accrued rent entity B');
      setInputValue(container.querySelectorAll('input[placeholder="Debit"]')[0]!, '500000');
      setInputValue(container.querySelectorAll('input[placeholder="Credit"]')[1]!, '500000');
    });
    await act(async () => {
      submitForm(container.querySelector('[data-testid="journal-voucher-form"]')!);
    });
    await flushQueries();
    expect(state.mutations).toHaveLength(2);
    expect(state.mutations[1]!.idempotencyKey).not.toBe(firstKey);
    expect(state.mutations[1]!.input.legalEntityId).toBe(ENTITY_B);

    // Switch tenant slug -> acme-us (Global USD): all state clears and date aligns to Global local calendar ISO date.
    state.qc.clear();
    state.org = { slug: 'acme-us', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' };
    state.accounts = GLOBAL_ACCOUNTS;
    state.regime = 'us_gaap';
    await mountPanel(container, root, { slug: 'acme-us', locale: 'en', currency: 'USD' });

    expect(container.querySelector('[data-testid="journal-voucher-result-panel"]')).toBeNull();
    expect(container.querySelector('input[required]')!.value).toBe('');
    expect(container.querySelector('[data-testid="journal-voucher-date-input"]')!.value).toBe(localCalendarIsoDate());
  });

  it('defaults Global orgs to local calendar ISO date (including async org settlement) while preserving VN vietnamToday() and copyFrom dates', async () => {
    vi.useFakeTimers();
    const fixedNow = new Date('2026-12-25T17:30:00Z');
    vi.setSystemTime(fixedNow);

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    // 1. Global org settling from org.get updates untouched default date to local calendar ISO date.
    state.org = { slug: 'acme-us', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' };
    state.accounts = GLOBAL_ACCOUNTS;
    state.regime = 'us_gaap';
    await mountPanel(container, root, { slug: 'acme-us', locale: 'en', currency: 'USD', mountKey: 'date-global' });
    expect(container.querySelector('[data-testid="journal-voucher-date-input"]')!.value).toBe(localCalendarIsoDate(fixedNow));

    // 2. VN org keeps vietnamToday() (2026-12-26 at 17:30Z).
    state.qc.clear();
    state.org = { slug: 'acme-vn', role: 'owner', localizationPack: 'vn', baseCurrency: 'VND' };
    state.accounts = VN_ACCOUNTS;
    state.regime = 'tt133';
    await mountPanel(container, root, { slug: 'acme-vn', locale: 'vi', currency: 'VND', mountKey: 'date-vn' });
    expect(container.querySelector('[data-testid="journal-voucher-date-input"]')!.value).toBe('2026-12-26');

    // 3. Explicit copyFrom.date is preserved even when org is Global and initial entity settles ready:false -> true.
    state.qc.clear();
    state.entity = { ready: false, legalEntityId: undefined, entities: [] };
    state.org = { slug: 'acme-gb', role: 'owner', localizationPack: 'global', baseCurrency: 'GBP' };
    state.accounts = GLOBAL_ACCOUNTS;
    state.regime = 'uk_gaap';
    const gbCopy: JournalCopy = {
      description: 'Prior period accrual',
      date: '2026-10-31',
      lines: [
        { account: '6200', debit: '50.00', credit: '' },
        { account: '1000', debit: '', credit: '50.00' },
      ],
    };
    await mountPanel(container, root, {
      slug: 'acme-gb',
      locale: 'en',
      currency: 'GBP',
      copyFrom: gbCopy,
      mountKey: 'date-gb-copy',
    });
    // Settle initial entity for the same slug: copyFrom date & description must NOT be wiped.
    state.entity = { ready: true, legalEntityId: ENTITY_A, entities: [] };
    await mountPanel(container, root, {
      slug: 'acme-gb',
      locale: 'en',
      currency: 'GBP',
      copyFrom: gbCopy,
      mountKey: 'date-gb-copy',
    });
    expect(container.querySelector('[data-testid="journal-voucher-date-input"]')!.value).toBe('2026-10-31');
    expect(container.querySelector('input[required]')!.value).toBe('Prior period accrual');
  });

  it('shows exact decimal.js imbalance badge and 1-click auto-balance across VND (0dp), USD (2dp), and KWD (3dp) without auto-submitting, honoring WCAG 2.5.3', async () => {
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    // --- Case 1: VND (0dp) in VI locale ---
    state.org = { slug: 'acme-vn', role: 'owner', localizationPack: 'vn', baseCurrency: 'VND' };
    state.accounts = VN_ACCOUNTS;
    state.regime = 'tt133';
    await mountPanel(container, root, { slug: 'acme-vn', locale: 'vi', currency: 'VND', mountKey: 'ab-vnd' });

    await act(async () => {
      setInputValue(container.querySelectorAll('input[placeholder="Nợ"]')[0]!, '1.500.000');
    });

    const vndBadge = container.querySelector('[data-testid="journal-voucher-imbalance-badge"]')!;
    const vndAutoBtn = container.querySelector('[data-testid="journal-voucher-auto-balance"]')!;
    expect(vndBadge.textContent).toContain(formatMoney('1500000', 'vi', 'VND'));
    expect(vndBadge.textContent).toContain('thiếu bên Có');
    expect(vndBadge.className).toContain('tabular-nums');
    // WCAG 2.5.3 Label-in-Name in VI: aria-label starts verbatim with visible button text.
    expect(vndAutoBtn.textContent).toBe('Điền số tiền cân đối');
    expect(vndAutoBtn.getAttribute('aria-label')?.startsWith(vndAutoBtn.textContent)).toBe(true);
    expect(vndAutoBtn.className).toContain('min-h-11');

    await act(async () => {
      clickNode(vndAutoBtn);
    });
    // Never auto-submits!
    expect(state.mutations).toHaveLength(0);
    expect(container.querySelectorAll('input[placeholder="Có"]')[1]!.value).toBe('1.500.000');
    expect(container.querySelector('[data-testid="journal-voucher-imbalance-badge"]')!.textContent).toBe('Cân đối Nợ/Có');
    expect(container.querySelector('[data-testid="journal-voucher-auto-balance"]')).toBeNull();
    expect(container.querySelector('[data-testid="journal-voucher-auto-balance-notice"]')!.textContent).toContain('dòng 2');

    // --- Case 2: USD (2dp) in EN locale with 2 non-empty lines -> appends line 3 without overwriting ---
    state.qc.clear();
    state.org = { slug: 'acme-us', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' };
    state.accounts = GLOBAL_ACCOUNTS;
    state.regime = 'us_gaap';
    await mountPanel(container, root, { slug: 'acme-us', locale: 'en', currency: 'USD', mountKey: 'ab-usd' });

    await act(async () => {
      setInputValue(container.querySelector('input[required]')!, 'Split office expense');
      setInputValue(container.querySelectorAll('input[placeholder="Debit"]')[0]!, '125.40');
      setInputValue(container.querySelectorAll('input[placeholder="Credit"]')[1]!, '80.15');
    });

    const usdBadge = container.querySelector('[data-testid="journal-voucher-imbalance-badge"]')!;
    const usdAutoBtn = container.querySelector('[data-testid="journal-voucher-auto-balance"]')!;
    expect(usdBadge.textContent).toContain(formatMoney('45.25', 'en', 'USD'));
    expect(usdBadge.textContent).toContain('short on Credit');
    // WCAG 2.5.3 Label-in-Name in EN: aria-label starts verbatim with visible button text.
    expect(usdAutoBtn.textContent).toBe('Fill balancing amount');
    expect(usdAutoBtn.getAttribute('aria-label')?.startsWith(usdAutoBtn.textContent)).toBe(true);

    await act(async () => {
      clickNode(usdAutoBtn);
    });
    expect(state.mutations).toHaveLength(0);
    const usdCredits = container.querySelectorAll('input[placeholder="Credit"]');
    expect(usdCredits).toHaveLength(3);
    expect(usdCredits[1]!.value).toBe('80.15');
    expect(usdCredits[2]!.value).toBe('45.25');
    expect(container.querySelector('[data-testid="journal-voucher-imbalance-badge"]')!.textContent).toBe('Balanced');

    // Explicit human submit sends exact canonical USD decimal strings.
    await act(async () => {
      submitForm(container.querySelector('[data-testid="journal-voucher-form"]')!);
    });
    await flushQueries();
    expect(state.mutations).toHaveLength(1);
    const usdLines = state.mutations[0]!.input.lines as Array<{ debit: string; credit: string }>;
    expect(usdLines).toHaveLength(3);
    expect(usdLines[0]!.debit).toBe('125.4');
    expect(usdLines[1]!.credit).toBe('80.15');
    expect(usdLines[2]!.credit).toBe('45.25');

    // --- Case 3: KWD (3dp) in VI locale ---
    state.qc.clear();
    state.org = { slug: 'acme-kw', role: 'owner', localizationPack: 'global', baseCurrency: 'KWD' };
    state.accounts = GLOBAL_ACCOUNTS;
    state.regime = 'ifrs_sme';
    await mountPanel(container, root, { slug: 'acme-kw', locale: 'vi', currency: 'KWD', mountKey: 'ab-kwd' });

    await act(async () => {
      setInputValue(container.querySelector('input[required]')!, 'Chi phí ngân hàng KWD');
      setInputValue(container.querySelectorAll('input[placeholder="Có"]')[0]!, '12,345');
    });

    const kwdBadge = container.querySelector('[data-testid="journal-voucher-imbalance-badge"]')!;
    expect(kwdBadge.textContent).toContain(formatMoney('12.345', 'vi', 'KWD'));
    expect(kwdBadge.textContent).toContain('thiếu bên Nợ');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="journal-voucher-auto-balance"]')!);
    });
    expect(state.mutations).toHaveLength(1);
    expect(container.querySelectorAll('input[placeholder="Nợ"]')[1]!.value).toBe('12,345');

    await act(async () => {
      submitForm(container.querySelector('[data-testid="journal-voucher-form"]')!);
    });
    await flushQueries();
    expect(state.mutations).toHaveLength(2);
    const kwdLines = state.mutations[1]!.input.lines as Array<{ debit: string; credit: string }>;
    expect(kwdLines[0]!.credit).toBe('12.345');
    expect(kwdLines[1]!.debit).toBe('12.345');
  });
});

describe('i18n 1:1 parity, WCAG 2.5.3 static verification, and domain guardrails (#12834)', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const routeSrc = readFileSync(resolve(here, '../src/routes/journal-voucher.tsx'), 'utf8');
  const libSrc = readFileSync(resolve(here, '../src/lib/journal-voucher.ts'), 'utf8');

  it('maintains 1:1 EN/VI keys under journalVoucher.{imbalance,autoBalance}.* with WCAG 2.5.3 prefixes and clean Vietnamese copy', () => {
    const enImbalance = enMessages.journalVoucher.imbalance;
    const viImbalance = viMessages.journalVoucher.imbalance;
    const enAuto = enMessages.journalVoucher.autoBalance;
    const viAuto = viMessages.journalVoucher.autoBalance;

    expect(Object.keys(enImbalance).sort()).toEqual(Object.keys(viImbalance).sort());
    expect(Object.keys(enAuto).sort()).toEqual(Object.keys(viAuto).sort());

    expect(enAuto.buttonAria.startsWith(enAuto.button)).toBe(true);
    expect(viAuto.buttonAria.startsWith(viAuto.button)).toBe(true);

    for (const text of [...Object.values(viImbalance), ...Object.values(viAuto)]) {
      expect(text.trim().length).toBeGreaterThan(0);
      expect(text).not.toMatch(/decimal\.js|out of balance|fill balancing|\u2014/i);
    }
    for (const text of [...Object.values(enImbalance), ...Object.values(enAuto)]) {
      expect(text.trim().length).toBeGreaterThan(0);
      expect(text).not.toContain('\u2014');
    }
  });

  it('enforces responsive 1440px/375px layout guards, zero em dashes, zero coworker chat controls, and zero DOS branding', () => {
    expect(routeSrc).toContain('orgMatchesSlug');
    expect(routeSrc).toContain('flex-wrap');
    expect(routeSrc).toContain('min-w-0');
    expect(routeSrc).toContain('tabular-nums');
    expect(routeSrc).toContain('min-h-11');
    expect(routeSrc).toContain('pointer-coarse:min-h-11');
    expect(routeSrc).toContain('focus-visible:ring-2');
    expect(routeSrc).not.toContain('\u2014');
    expect(libSrc).not.toContain('\u2014');
    expect(routeSrc).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)|Ask\s+(Ly|Uy|Dy|My|Ty)/i);
    expect(routeSrc).not.toMatch(/\bAn\s+Nhàn\b|\bDOS\b/);
    expect(libSrc).not.toMatch(/\bAn\s+Nhàn\b|\bDOS\b/);
  });
});
