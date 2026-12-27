// SPDX-License-Identifier: AGPL-3.0-only
// Regression & hardening tests for Wave 22-6 (#12790):
// - Pure formula-safe UTF-8 BOM RFC 4180 CRLF Close Readiness Sign-Off CSV builders for Month-End and Year-End
// - Exact decimal.js completion percentages, VN vs Global item filtering, FYE metadata, filename sanitization, Blob cleanup
// - PeriodLockPanel fail-closed orgMatchesSlug guard via useParams({ strict: false }), [slug, legalEntityId] state reset,
//   Global-safe local calendar month resolution, >=44px (min-h-11) mobile controls, and WCAG 2.5.3 naming
// - MonthCloseCard & YearEndCard 1-click Sign-Off CSV export with fail-closed orgMatchesSlug, aria-live status,
//   WCAG 2.5.3 Label-in-Name in EN & VI, AI-off parity, zero coworker chat controls, zero DOS/An Nhan branding,
//   100% VN TT133/TT99 zero-regression, and 1:1 EN/VI i18n parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MonthClose, MonthCloseItem, MonthCloseKey, YearEnd, YearEndItem, YearEndKey } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider, OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import {
  CLOSE_READINESS_CSV_REVOKE_DELAY_MS,
  CLOSE_READINESS_CSV_UTF8_BOM,
  buildMonthCloseSignoffCsv,
  buildYearEndSignoffCsv,
  computeCloseCompletionPct,
  downloadCloseReadinessCsv,
  escapeCloseReadinessCsvCell,
  formatCloseReadinessDecimalCell,
  monthClosePhaseOf,
  monthCloseSignoffCsvFilename,
  neutralizeCloseReadinessCsvFormula,
  sanitizeCloseReadinessCsvFilename,
  yearEndPhaseOf,
  yearEndSignoffCsvFilename,
  type MonthCloseSignoffCsvLabels,
  type YearEndSignoffCsvLabels,
} from '../src/lib/close-readiness-csv.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ENTITY_A = '0195c000-0000-7000-8000-0000000000a1';
const ENTITY_B = '0195c000-0000-7000-8000-0000000000b2';

interface RecordedConfirmProps {
  title: string;
  description: string;
  confirm: string;
  cancel?: string;
  disabled?: boolean;
  onConfirm: () => void;
}

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  routeSlug: 'acme-us' as string | undefined,
  legalEntityId: '0195c000-0000-7000-8000-0000000000a1' as string | undefined,
  entities: [
    { id: '0195c000-0000-7000-8000-0000000000a1', name: 'Acme US LLC', isDefault: true },
    { id: '0195c000-0000-7000-8000-0000000000b2', name: 'Acme UK Ltd', isDefault: false },
  ] as Array<{ id: string; name: string; isDefault: boolean; kind?: string; fiscalYearEndMonth?: number | null }>,
  org: null as {
    slug?: string;
    localizationPack?: string;
    baseCurrency?: string;
    role?: string;
  } | null,
  periodLockState: null as {
    lockedThrough: string | null;
    nextMonth: string | null;
    lastMonth: string | null;
    unlockable: boolean;
    legalEntityId: string | null;
    updatedAt: string | null;
    updatedBy: string | null;
  } | null,
  monthClose: null as MonthClose | null,
  yearEnd: null as YearEnd | null,
  taxProfile: null as { fiscalYearEndMonth?: number } | null,
  taxProfilePending: false,
  taxProfileError: null as Error | null,
  lockMutationError: null as Error | null,
  calledEndpoints: [] as string[],
  mutations: [] as Array<{ path: string; variables: unknown }>,
  confirmDialogs: [] as RecordedConfirmProps[],
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    search,
    hash,
    className,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    search?: Record<string, string>;
    hash?: string;
    className?: string;
    children: ReactNode;
  } & Record<string, unknown>) => {
    let href = to;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        href = href.replace(`$${k}`, encodeURIComponent(v));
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
  useParams: () => (state.routeSlug === undefined ? {} : { slug: state.routeSlug }),
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({
    ready: true,
    legalEntityId: state.legalEntityId,
    entities: state.entities,
  }),
}));

vi.mock('../src/lib/stream-hook.ts', () => ({
  useStreamLive: () => false,
  pollEvery: () => false,
  SAFETY_POLL_MS: 60_000,
}));

vi.mock('../src/components/confirm-dialog.tsx', () => ({
  ConfirmDialog: (props: RecordedConfirmProps & { render?: ReactNode; children?: ReactNode }) => {
    state.confirmDialogs.push({
      title: props.title,
      description: props.description,
      confirm: props.confirm,
      ...(props.cancel !== undefined ? { cancel: props.cancel } : {}),
      ...(props.disabled !== undefined ? { disabled: props.disabled } : {}),
      onConfirm: props.onConfirm,
    });
    return (
      <button
        type="button"
        className="min-h-11"
        disabled={props.disabled}
        data-testid="period-lock-btn"
        onClick={props.onConfirm}
      >
        {props.children}
      </button>
    );
  },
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
            queryKey: opts?.input ? [...path, opts.input] : path,
            queryFn: async () => {
              const joined = path.join('.');
              state.calledEndpoints.push(joined);
              if (joined === 'org.get') return state.org;
              if (joined === 'org.taxProfile') {
                if (state.taxProfileError) throw state.taxProfileError;
                if (state.taxProfilePending) return new Promise(() => undefined);
                return state.taxProfile;
              }
              if (joined === 'periodLock.state') return state.periodLockState;
              if (joined === 'financeMonthClose.get') return state.monthClose;
              if (joined === 'financeYearEnd.get') return state.yearEnd;
              return null;
            },
            retryOnMount: false,
          });
        }
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => ({
            ...opts,
            mutationFn: async (variables: unknown) => {
              state.mutations.push({ path: path.join('.'), variables });
              if (path.join('.') === 'periodLock.lock' && state.lockMutationError) {
                throw state.lockMutationError;
              }
              return { ok: true };
            },
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: state.qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { PeriodLockPanel, localCalendarMonth, resolvePeriodLockCurrentMonth } = await import(
  '../src/components/period-lock.tsx'
);
const { MonthCloseCard } = await import('../src/components/month-close-card.tsx');
const { YearEndCard } = await import('../src/components/year-end-card.tsx');

const TODAY_MONTH = new Date(2026, 10, 22);
// May 15, 2026: with FYE month 3, fiscalYearOfDate('2026-05-15', 3) is 2027 and fyMonth is 2 (< 10),
// so defaultCloseYear(TODAY_YEAR_FYE03, 3) resolves to 2026 (matching FULL_YEAR_END.year).
const TODAY_YEAR_FYE03 = new Date(2026, 4, 15);
const TODAY_YEAR = new Date(2027, 0, 10);

const mcItem = (key: MonthCloseKey, count: number, over: Partial<MonthCloseItem> = {}): MonthCloseItem => ({
  key,
  count,
  period: null,
  ...over,
});

const yeItem = (key: YearEndKey, stateVal: YearEndItem['state'], over: Partial<YearEndItem> = {}): YearEndItem => ({
  key,
  state: stateVal,
  waiting: false,
  count: stateVal === 'open' ? 1 : 0,
  due: null,
  ...over,
});

const FULL_MONTH_CLOSE: MonthClose = {
  month: '2026-10',
  legalEntityId: ENTITY_A,
  items: [
    mcItem('proposals', 3),
    mcItem('invoices', 2, { period: '2026-10' }),
    mcItem('bank', 0, { bankBalanceMismatch: { count: 1, difference: '125.50' } }),
    mcItem('cash', 2),
    mcItem('advances', 0),
    mcItem('marketplace', 4),
    mcItem('stock', 0),
    mcItem('vat', 1, { period: '2026-10' }),
    mcItem('depreciation', 0),
    mcItem('opening_depreciation', 0),
    mcItem('lock', 1),
  ],
};

const FULL_YEAR_END: YearEnd = {
  year: 2026,
  legalEntityId: ENTITY_A,
  over: true,
  items: [
    yeItem('balances', 'open', { count: 4, partyless: 2 }),
    yeItem('depreciation', 'open', { count: 0, unregistered: 2 }),
    yeItem('stock_count', 'done'),
    yeItem('closing_entry', 'done'),
    yeItem('result_carried', 'na'),
    yeItem('months_locked', 'open'),
    yeItem('statements', 'open', { due: '2027-03-31' }),
    yeItem('cit', 'open', { due: '2027-03-31' }),
    yeItem('pit', 'na'),
    yeItem('household_return', 'na'),
    yeItem('einvoice_series', 'open'),
  ],
};

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setInputValue(node: FakeDomNode | null | undefined, value: string): void {
  if (!node) throw new Error('Expected input DOM node');
  // React 19 ChangeEventPlugin skips input events when FakeDomNode.type is empty string.
  if (node.tagName === 'INPUT' && node.type === '') {
    node.type = 'text';
  }
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  setter?.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

async function flushQueries(rounds = 6): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    await act(async () => {
      for (let tick = 0; tick < 6; tick += 1) {
        await Promise.resolve();
      }
    });
  }
}

function assertWcagLabelInName(html: string): void {
  const matches = [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)];
  for (const match of matches) {
    const attrs = match[1] ?? '';
    const inner = (match[2] ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const ariaMatch = /aria-label="([^"]+)"/.exec(attrs);
    if (ariaMatch && inner.length > 0) {
      const ariaLabel = ariaMatch[1]!.replaceAll('&amp;', '&').replaceAll('&quot;', '"');
      expect(ariaLabel.startsWith(inner), `WCAG 2.5.3: "${ariaLabel}" must start with "${inner}"`).toBe(true);
    }
  }
}

const MONTH_LABELS: MonthCloseSignoffCsvLabels = {
  headers: {
    month: 'Close month',
    pack: 'Localization pack',
    entity: 'Legal entity',
    currency: 'Book currency',
    completionPct: 'Completion (%)',
    openItemsTotal: 'Open items total',
    phase: 'Close phase',
    phaseStatus: 'Phase status',
    itemKey: 'Item key',
    status: 'Status',
    openCount: 'Open count',
    details: 'Checklist detail',
  },
  packLabel: 'Global',
  phaseLabel: (phase) => phase,
  phaseStatusLabel: (status) => status,
  statusLabel: (open) => (open ? 'Open' : 'Done'),
  itemDetail: (item) => `Detail for ${item.key}`,
};

const YEAR_LABELS: YearEndSignoffCsvLabels = {
  headers: {
    fiscalYear: 'Fiscal year',
    fiscalYearEndMonth: 'Fiscal year-end month',
    pack: 'Localization pack',
    entity: 'Legal entity',
    yearStatus: 'Fiscal year status',
    completionPct: 'Completion (%)',
    openItemsTotal: 'Open items total',
    phase: 'Close phase',
    itemKey: 'Item key',
    status: 'Status',
    openCount: 'Open count',
    dueDate: 'Due date',
    details: 'Checklist detail',
  },
  packLabel: 'Global',
  yearStatusLabel: 'Ended',
  phaseLabel: (phase) => phase,
  statusLabel: (status) => status,
  itemDetail: (item) => `Detail for ${item.key}`,
};

describe('Close Readiness Sign-Off CSV pure helpers (#12790)', () => {
  it('neutralizes formula injection payloads including leading whitespace and invisible Unicode controls', () => {
    const payloads = [
      '=SUM(A1:A2)',
      '+1+1',
      '-cmd|\' /C calc\'!A0',
      '@SUM(1+1)',
      '\t=1+1',
      '\r=1+1',
      '\n=1+1',
      '   =HYPERLINK("http://evil")',
      '\u200B=1+1',
      '\uFEFF+2*3',
      '\u202E@SUM(A1)',
      '\u3164-100',
      '\u0000=CMD()',
    ];
    for (const payload of payloads) {
      expect(neutralizeCloseReadinessCsvFormula(payload)).toBe(`'${payload}`);
      expect(escapeCloseReadinessCsvCell(payload).startsWith(`"'`)).toBe(true);
    }
    expect(neutralizeCloseReadinessCsvFormula('Acme US LLC')).toBe('Acme US LLC');
    expect(escapeCloseReadinessCsvCell('Acme "North", Inc.')).toBe('"Acme ""North"", Inc."');
    expect(formatCloseReadinessDecimalCell('12.50')).toBe('12.5');
    expect(formatCloseReadinessDecimalCell('=1+1')).toBe(`"'=1+1"`);
  });

  it('computes exact completion percentages with decimal.js rounding', () => {
    expect(computeCloseCompletionPct(1, 8)).toBe('12.5');
    expect(computeCloseCompletionPct(2, 3)).toBe('66.7');
    expect(computeCloseCompletionPct(4, 8)).toBe('50.0');
    expect(computeCloseCompletionPct(7, 7)).toBe('100.0');
    expect(computeCloseCompletionPct(0, 7)).toBe('0.0');
    expect(computeCloseCompletionPct(0, 0)).toBe('0.0');
  });

  it('builds formula-safe UTF-8 BOM RFC 4180 CRLF Month-End CSV for Global and VN packs', () => {
    const globalCsv = buildMonthCloseSignoffCsv({
      month: '2026-10',
      entityName: '=Acme US LLC',
      bookCurrency: 'usd',
      isGlobal: true,
      items: FULL_MONTH_CLOSE.items,
      labels: MONTH_LABELS,
    });
    expect(globalCsv.startsWith(CLOSE_READINESS_CSV_UTF8_BOM)).toBe(true);
    expect(globalCsv.endsWith('\r\n')).toBe(true);
    const globalLines = globalCsv.slice(1).split('\r\n').filter(Boolean);
    // 1 header + 8 Global items (vat, invoices, marketplace filtered out)
    expect(globalLines).toHaveLength(9);
    expect(globalCsv).not.toContain('"vat"');
    expect(globalCsv).not.toContain('"invoices"');
    expect(globalCsv).not.toContain('"marketplace"');
    // 4 open (proposals, bank mismatch, cash, lock) of 8 -> 4 done -> 50.0%
    expect(globalLines[1]).toContain('"\'=Acme US LLC"');
    expect(globalLines[1]).toContain('"USD",50,4');
    // Bank with count 0 but bankBalanceMismatch count 1 is Open with openCount 1
    const bankLine = globalLines.find((line) => line.includes('"bank"'));
    expect(bankLine).toContain('"Open",1');
    expect(monthClosePhaseOf('bank')).toBe('bankCash');
    expect(monthClosePhaseOf('lock')).toBe('lock');

    const vnCsv = buildMonthCloseSignoffCsv({
      month: '2026-10',
      entityName: 'Công ty An Khang',
      bookCurrency: 'VND',
      isGlobal: false,
      items: FULL_MONTH_CLOSE.items,
      labels: { ...MONTH_LABELS, packLabel: 'Vietnam (TT133/TT99)' },
    });
    const vnLines = vnCsv.slice(1).split('\r\n').filter(Boolean);
    // 1 header + all 11 VN items
    expect(vnLines).toHaveLength(12);
    expect(vnCsv).toContain('"vat"');
    expect(vnCsv).toContain('"invoices"');
    expect(vnCsv).toContain('"marketplace"');
  });

  it('builds formula-safe UTF-8 BOM RFC 4180 CRLF Year-End CSV with FYE metadata and pack filtering', () => {
    const globalCsv = buildYearEndSignoffCsv({
      year: 2026,
      fiscalYearEndMonth: 3,
      over: true,
      entityName: '+Northwind Global',
      isGlobal: true,
      items: FULL_YEAR_END.items,
      labels: YEAR_LABELS,
    });
    expect(globalCsv.startsWith(CLOSE_READINESS_CSV_UTF8_BOM)).toBe(true);
    expect(globalCsv.endsWith('\r\n')).toBe(true);
    const globalLines = globalCsv.slice(1).split('\r\n').filter(Boolean);
    // 1 header + 7 Global items (cit, pit, household_return, einvoice_series filtered)
    expect(globalLines).toHaveLength(8);
    expect(globalCsv).not.toContain('"cit"');
    expect(globalCsv).not.toContain('"pit"');
    expect(globalCsv).not.toContain('"household_return"');
    expect(globalCsv).not.toContain('"einvoice_series"');
    // Vietnam statutory due date suppressed on Global pack
    expect(globalCsv).not.toContain('2027-03-31');
    // Applicable Global items: 6 (result_carried is na), 2 done (stock_count, closing_entry), 4 open -> 33.3%
    expect(globalLines[1]).toContain('2026,"03","Global","\'+Northwind Global","Ended",33.3,4');
    // Depreciation with count 0 and unregistered 2 reports openCount 2
    const depLine = globalLines.find((line) => line.includes('"depreciation"'));
    expect(depLine).toContain('"open",2');
    expect(yearEndPhaseOf('closing_entry')).toBe('closingLock');

    const vnCsv = buildYearEndSignoffCsv({
      year: 2026,
      fiscalYearEndMonth: 12,
      over: true,
      entityName: 'Công ty Minh Anh',
      isGlobal: false,
      items: FULL_YEAR_END.items,
      labels: { ...YEAR_LABELS, packLabel: 'Vietnam (TT133/TT99)' },
    });
    const vnLines = vnCsv.slice(1).split('\r\n').filter(Boolean);
    expect(vnLines).toHaveLength(12);
    expect(vnCsv).toContain('"cit"');
    expect(vnCsv).toContain('"2027-03-31"');
  });

  it('sanitizes filenames safely and handles SSR download gracefully', () => {
    expect(
      monthCloseSignoffCsvFilename({ orgSlug: '../../Acme\u202E US', month: '2026-10', isGlobal: true }),
    ).toBe('acme-us-month-close-signoff-global-2026-10.csv');
    expect(
      yearEndSignoffCsvFilename({ orgSlug: 'Công ty Đà Nẵng', year: 2026, fiscalYearEndMonth: 3, isGlobal: false }),
    ).toBe('cong-ty-da-nang-year-end-signoff-vn-fy2026-fye03.csv');
    expect(sanitizeCloseReadinessCsvFilename('CON.csv')).toBe('_con.csv');
    expect(downloadCloseReadinessCsv('test.csv', 'a,b\r\n')).toBe(false);
  });
});

describe('PeriodLockPanel fail-closed hardening, month boundary, and interactive resets (#12790)', () => {
  const harness = createScopedDomHarness();

  beforeEach(() => {
    harness.installScopedDom();
    state.qc.clear();
    state.routeSlug = 'acme-us';
    state.legalEntityId = ENTITY_A;
    state.entities = [
      { id: ENTITY_A, name: 'Acme US LLC', isDefault: true },
      { id: ENTITY_B, name: 'Acme UK Ltd', isDefault: false },
    ];
    state.org = null;
    state.periodLockState = null;
    state.monthClose = null;
    state.yearEnd = null;
    state.taxProfile = null;
    state.taxProfilePending = false;
    state.taxProfileError = null;
    state.lockMutationError = null;
    state.calledEndpoints.length = 0;
    state.mutations.length = 0;
    state.confirmDialogs.length = 0;
    setActiveLocale('en');
  });

  afterEach(async () => {
    vi.useRealTimers();
    await harness.teardownScopedDom();
  });

  it('resolves Global month boundary as min(local, Vietnam) and preserves Vietnam month for VN orgs', () => {
    const localSample = new Date(2026, 3, 30, 23, 30);
    expect(localCalendarMonth(localSample)).toBe('2026-04');
    // 2026-04-30T20:00:00Z is 2026-05-01 03:00 in Asia/Ho_Chi_Minh (Vietnam UTC+7)
    const boundaryUtc = new Date('2026-04-30T20:00:00Z');
    // VN org always uses Vietnam month (2026-05)
    expect(resolvePeriodLockCurrentMonth({ isGlobal: false, now: boundaryUtc })).toBe('2026-05');
    // Global west of UTC+7 (local 2026-04 < VN 2026-05) holds at 2026-04 so April cannot be locked early
    expect(
      resolvePeriodLockCurrentMonth({ isGlobal: true, now: boundaryUtc, localMonthOverride: '2026-04' }),
    ).toBe('2026-04');
    // Global east of UTC+7 (local 2026-05 > VN 2026-04) holds at server VN month 2026-04 to avoid PERIOD_NOT_ENDED
    const eastBoundaryUtc = new Date('2026-04-30T15:30:00Z');
    expect(
      resolvePeriodLockCurrentMonth({ isGlobal: true, now: eastBoundaryUtc, localMonthOverride: '2026-05' }),
    ).toBe('2026-04');
  });

  it('fails closed when org is pending or mismatched so periodLock.state never fires and prior owner role never leaks', async () => {
    state.routeSlug = 'acme-us';
    state.org = { slug: 'vn-shop', role: 'owner', localizationPack: 'vn', baseCurrency: 'VND' };
    state.periodLockState = {
      lockedThrough: '2026-08-31',
      nextMonth: '2026-09',
      lastMonth: '2026-08',
      unlockable: true,
      legalEntityId: ENTITY_A,
      updatedAt: null,
      updatedBy: null,
    };

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <I18nProvider>
            <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
              <PeriodLockPanel today={new Date(2026, 10, 15)} />
            </IntlProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flushQueries();

    expect(state.calledEndpoints).toContain('org.get');
    expect(state.calledEndpoints).not.toContain('periodLock.state');
    expect(container.querySelector('[data-testid="period-lock-panel"]')).toBeNull();
    expect(state.confirmDialogs).toHaveLength(0);
  });

  it('resets unlocking, reason, and idempotency keys on [slug, legalEntityId] switch and enforces >=44px controls', async () => {
    state.routeSlug = 'acme-us';
    state.org = { slug: 'acme-us', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' };
    state.periodLockState = {
      lockedThrough: '2026-08-31',
      nextMonth: '2026-09',
      lastMonth: '2026-08',
      unlockable: true,
      legalEntityId: ENTITY_A,
      updatedAt: '2026-09-02T10:00:00Z',
      updatedBy: 'Controller',
    };
    // Reject the first lock attempt so onSuccess does NOT rotate lockKey; the entity switch must rotate it.
    state.lockMutationError = new Error('transient lock error');

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    const renderPanel = async () => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.qc}>
            <I18nProvider>
              <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
                <PeriodLockPanel today={new Date(2026, 10, 15)} />
              </IntlProvider>
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      await flushQueries();
    };

    await renderPanel();
    expect(state.calledEndpoints).toContain('periodLock.state');

    const unlockBtn = container.querySelector('[data-testid="period-unlock-btn"]');
    expect(unlockBtn).not.toBeNull();
    expect(unlockBtn?.getAttribute('class') ?? '').toContain('min-h-11');

    // Open unlock form and type a reason (verifies React 19 onChange updates state)
    await act(async () => {
      clickNode(unlockBtn);
      await Promise.resolve();
    });

    const reasonInput = container.querySelector('input[aria-label="Reason for unlocking"]');
    expect(reasonInput).not.toBeNull();
    expect(reasonInput?.getAttribute('class') ?? '').toContain('min-h-11');
    const confirmUnlockBtn = container.querySelector('[data-testid="period-unlock-confirm-btn"]');
    const cancelUnlockBtn = container.querySelector('[data-testid="period-unlock-cancel-btn"]');
    expect(confirmUnlockBtn?.getAttribute('class') ?? '').toContain('min-h-11');
    expect(cancelUnlockBtn?.getAttribute('class') ?? '').toContain('min-h-11');
    expect(confirmUnlockBtn?.getAttribute('disabled')).not.toBeNull();

    await act(async () => {
      setInputValue(reasonInput, 'Fix August accrual');
      await Promise.resolve();
    });
    expect(confirmUnlockBtn?.getAttribute('disabled')).toBeNull();

    // Trigger a failing lock attempt on entity A so lockKey is NOT rotated by onSuccess
    await act(async () => {
      clickNode(container.querySelector('[data-testid="period-lock-btn"]'));
    });
    await flushQueries(3);
    const firstLockKey = (state.mutations[0]?.variables as { idempotencyKey?: string })?.idempotencyKey;
    expect(typeof firstLockKey).toBe('string');

    // Switch to legal entity B -> unlock form must close, reason cleared, and fresh lockKey generated by scope reset
    state.lockMutationError = null;
    state.legalEntityId = ENTITY_B;
    state.periodLockState = {
      ...state.periodLockState,
      legalEntityId: ENTITY_B,
    };
    await renderPanel();

    expect(container.querySelector('[data-testid="period-unlock-confirm-btn"]')).toBeNull();
    const entityBUnlockBtn = container.querySelector('[data-testid="period-unlock-btn"]');
    expect(entityBUnlockBtn).not.toBeNull();

    // Re-open unlock form on entity B and verify reason was cleared to empty string
    await act(async () => {
      clickNode(entityBUnlockBtn);
      await Promise.resolve();
    });
    const entityBReasonInput = container.querySelector('input[aria-label="Reason for unlocking"]');
    expect(entityBReasonInput?.value ?? '').toBe('');
    expect(container.querySelector('[data-testid="period-unlock-confirm-btn"]')?.getAttribute('disabled')).not.toBeNull();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="period-lock-btn"]'));
    });
    await flushQueries(3);
    const secondLockKey = (state.mutations[1]?.variables as { idempotencyKey?: string })?.idempotencyKey;
    expect(typeof secondLockKey).toBe('string');
    expect(secondLockKey).not.toBe(firstLockKey);
  });

  it('exports formula-safe Sign-Off CSV on click from MonthCloseCard and YearEndCard with aria-live announcement and fail-closed guard', async () => {
    state.routeSlug = 'acme-us';
    state.org = { slug: 'acme-us', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' };
    state.monthClose = FULL_MONTH_CLOSE;
    state.yearEnd = FULL_YEAR_END;
    state.taxProfile = { fiscalYearEndMonth: 3 };

    vi.useFakeTimers();
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const origCreateElement = document.createElement.bind(document);
    const capturedBlobs: Blob[] = [];
    const downloadedNames: string[] = [];
    const revokedUrls: string[] = [];
    let urlCounter = 0;

    const createElementSpy = vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & {
        download?: string;
        click?: () => void;
      };
      if (tag.toLowerCase() === 'a') {
        node.click = () => {
          downloadedNames.push(node.download ?? '');
        };
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);

    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      capturedBlobs.push(blob as Blob);
      const nextUrl = `blob:close-test-${urlCounter}`;
      urlCounter += 1;
      return nextUrl;
    });
    URL.revokeObjectURL = vi.fn((u: string) => {
      revokedUrls.push(u);
    });

    try {
      const container = document.createElement('div') as unknown as FakeDomNode;
      document.body.appendChild(container as unknown as Node);
      const root = createRoot(container as unknown as Element);
      harness.setMountedRoot(root);

      await act(async () => {
        root.render(
          <QueryClientProvider client={state.qc}>
            <I18nProvider>
              <OrgCurrencyProvider currency="USD">
                <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
                  <MonthCloseCard slug="acme-us" today={TODAY_MONTH} />
                  <YearEndCard slug="acme-us" today={TODAY_YEAR_FYE03} />
                </IntlProvider>
              </OrgCurrencyProvider>
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      await flushQueries();

      const mcBtn = container.querySelector('[data-testid="month-close-signoff-csv-btn"]');
      const yeBtn = container.querySelector('[data-testid="year-end-signoff-csv-btn"]');
      expect(mcBtn).not.toBeNull();
      expect(yeBtn).not.toBeNull();
      expect(mcBtn?.getAttribute('class') ?? '').toContain('min-h-11');
      expect(yeBtn?.getAttribute('class') ?? '').toContain('min-h-11');
      expect(mcBtn?.getAttribute('disabled')).toBeNull();
      expect(yeBtn?.getAttribute('disabled')).toBeNull();

      await act(async () => {
        clickNode(mcBtn);
        clickNode(yeBtn);
        await Promise.resolve();
      });

      expect(downloadedNames).toEqual([
        'acme-us-month-close-signoff-global-2026-10.csv',
        'acme-us-year-end-signoff-global-fy2026-fye03.csv',
      ]);
      expect(capturedBlobs).toHaveLength(2);
      expect(revokedUrls).toEqual([]);
      vi.advanceTimersByTime(CLOSE_READINESS_CSV_REVOKE_DELAY_MS);
      expect(revokedUrls).toEqual(['blob:close-test-0', 'blob:close-test-1']);

      const mcText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(
        new Uint8Array(await capturedBlobs[0]!.arrayBuffer()),
      );
      expect(mcText.startsWith(CLOSE_READINESS_CSV_UTF8_BOM)).toBe(true);
      expect(mcText).toContain('"Acme US LLC"');
      expect(mcText).toContain('$125.50');
      expect(mcText).not.toContain('"vat"');
      expect(mcText).not.toContain('₫');

      const yeText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(
        new Uint8Array(await capturedBlobs[1]!.arrayBuffer()),
      );
      expect(yeText.startsWith(CLOSE_READINESS_CSV_UTF8_BOM)).toBe(true);
      expect(yeText).toContain('"03"');
      expect(yeText).not.toContain('"cit"');
      expect(yeText).not.toContain('2027-03-31');

      const mcStatus = container.querySelector('[data-testid="month-close-signoff-csv-status"]');
      const yeStatus = container.querySelector('[data-testid="year-end-signoff-csv-status"]');
      expect(mcStatus?.textContent).toContain('acme-us-month-close-signoff-global-2026-10.csv');
      expect(yeStatus?.textContent).toContain('acme-us-year-end-signoff-global-fy2026-fye03.csv');
    } finally {
      createElementSpy.mockRestore();
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it('holds YearEndCard Sign-Off CSV export disabled while taxProfile is pending or failed (except household entities)', async () => {
    state.routeSlug = 'acme-us';
    state.org = { slug: 'acme-us', role: 'owner', localizationPack: 'global', baseCurrency: 'USD' };
    state.yearEnd = FULL_YEAR_END;
    state.taxProfilePending = true;

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    const renderYearEnd = async () => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.qc}>
            <I18nProvider>
              <OrgCurrencyProvider currency="USD">
                <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
                  <YearEndCard slug="acme-us" today={TODAY_YEAR} />
                </IntlProvider>
              </OrgCurrencyProvider>
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      await flushQueries();
    };

    // Pending taxProfile -> export stays disabled so FYE cannot misreport as 12
    await renderYearEnd();
    expect(container.querySelector('[data-testid="year-end-signoff-csv-btn"]')?.getAttribute('disabled')).not.toBeNull();

    // Errored taxProfile -> export stays disabled and retry control is shown
    state.qc.clear();
    state.taxProfilePending = false;
    state.taxProfileError = new Error('profile unavailable');
    await renderYearEnd();
    expect(container.querySelector('[data-testid="year-end-signoff-csv-btn"]')?.getAttribute('disabled')).not.toBeNull();
    expect(container.textContent).toContain('Try again');

    // Household entity always uses calendar FYE 12 even while taxProfile is unavailable
    state.qc.clear();
    state.taxProfileError = null;
    state.taxProfilePending = true;
    state.entities = [{ id: ENTITY_A, name: 'Household Co', isDefault: true, kind: 'household' }];
    await renderYearEnd();
    expect(container.querySelector('[data-testid="year-end-signoff-csv-btn"]')?.getAttribute('disabled')).toBeNull();
  });

  it('keeps export buttons disabled when orgMatchesSlug fails and passes WCAG 2.5.3 in EN & VI with zero coworker chat or DOS branding', () => {
    for (const locale of ['en', 'vi'] as const) {
      setActiveLocale(locale);
      const qcMatched = new QueryClient();
      qcMatched.setQueryData(['org', 'get'], {
        slug: 'vn-shop',
        role: 'owner',
        localizationPack: 'vn',
        baseCurrency: 'VND',
      });
      qcMatched.setQueryData(['financeMonthClose', 'get', { month: '2026-10', legalEntityId: ENTITY_A }], FULL_MONTH_CLOSE);
      qcMatched.setQueryData(['financeYearEnd', 'get', { year: 2026, legalEntityId: ENTITY_A }], FULL_YEAR_END);

      const matchedHtml = renderToStaticMarkup(
        <QueryClientProvider client={qcMatched}>
          <I18nProvider>
            <OrgCurrencyProvider currency="VND">
              <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
                <MonthCloseCard slug="vn-shop" today={TODAY_MONTH} />
                <YearEndCard slug="vn-shop" today={TODAY_YEAR} />
              </IntlProvider>
            </OrgCurrencyProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );
      assertWcagLabelInName(matchedHtml);
      expect(matchedHtml).not.toMatch(/Hỏi\s+Ly|Ask\s+Ly|An\s+Nhân|An\s+Nhan|\bDOS\b/i);

      // Fail-closed on slug mismatch: export buttons must render disabled
      const qcMismatch = new QueryClient();
      qcMismatch.setQueryData(['org', 'get'], {
        slug: 'other-org',
        role: 'owner',
        localizationPack: 'global',
        baseCurrency: 'USD',
      });
      const mismatchHtml = renderToStaticMarkup(
        <QueryClientProvider client={qcMismatch}>
          <I18nProvider>
            <OrgCurrencyProvider currency="VND">
              <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
                <MonthCloseCard slug="vn-shop" today={TODAY_MONTH} />
                <YearEndCard slug="vn-shop" today={TODAY_YEAR} />
              </IntlProvider>
            </OrgCurrencyProvider>
          </I18nProvider>
        </QueryClientProvider>,
      );
      expect(mismatchHtml).toMatch(/disabled=""[^>]*data-testid="month-close-signoff-csv-btn"|data-testid="month-close-signoff-csv-btn"[^>]*disabled=""/);
      expect(mismatchHtml).toMatch(/disabled=""[^>]*data-testid="year-end-signoff-csv-btn"|data-testid="year-end-signoff-csv-btn"[^>]*disabled=""/);
    }
  });

  it('maintains 1:1 EN/VI i18n parity for signoffCsv keys with matching placeholders and zero em dashes', () => {
    const collectLeaves = (obj: Record<string, unknown>, prefix = ''): Array<[string, string]> =>
      Object.entries(obj)
        .flatMap(([k, v]): Array<[string, string]> => {
          const path = prefix ? `${prefix}.${k}` : k;
          if (typeof v === 'string') return [[path, v]];
          if (v && typeof v === 'object' && !Array.isArray(v)) {
            return collectLeaves(v as Record<string, unknown>, path);
          }
          return [];
        })
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

    const placeholdersOf = (text: string): string[] =>
      Array.from(text.matchAll(/\{([a-zA-Z0-9_]+)(?:,|\})/g), (m) => m[1] ?? '').sort();

    for (const section of ['monthClose', 'yearEnd'] as const) {
      const enLeaves = collectLeaves(
        en.financeOverview[section].signoffCsv as unknown as Record<string, unknown>,
      );
      const viLeaves = collectLeaves(
        viMessages.financeOverview[section].signoffCsv as unknown as Record<string, unknown>,
      );
      expect(viLeaves.map(([k]) => k), `${section}.signoffCsv keys`).toEqual(enLeaves.map(([k]) => k));
      const viMap = new Map(viLeaves);
      for (const [key, enVal] of enLeaves) {
        const viVal = viMap.get(key) ?? '';
        expect(placeholdersOf(viVal), `${section}.signoffCsv.${key} placeholders`).toEqual(
          placeholdersOf(enVal),
        );
        expect(enVal).not.toContain('\u2014');
        expect(viVal).not.toContain('\u2014');
      }
    }
  });
});
