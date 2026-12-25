// SPDX-License-Identifier: AGPL-3.0-only
// Periodic Operations and Tax Compliance Calendar in Vietnamese and Global orgs (#12743): account labels, book currency,
// planning milestones, formula-safe CSV, tenant switch and Label in Name.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FinancePeriodicChecklist, TaxCalendarHubItem, TaxCalendarHubOut } from '@ludy/kernel-contract';
import { setActiveLocale } from '../src/i18n/runtime.ts';

const ENTITY_ID = '0195a1b2-c3d4-7000-8000-000000000010';

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    className,
    'aria-label': ariaLabel,
    'data-testid': testId,
  }: {
    children?: ReactNode;
    className?: string;
    'aria-label'?: string;
    'data-testid'?: string;
  }) => (
    <a href="#" className={className} aria-label={ariaLabel} data-testid={testId}>
      {children}
    </a>
  ),
  useLocation: () => ({ hash: '', pathname: '/acme/accounting', searchStr: '' }),
  useNavigate: () => () => Promise.resolve(),
  useParams: () => ({ slug: 'acme' }),
  useSearch: () => ({}),
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ ready: true, legalEntityId: ENTITY_ID, entities: [], chosen: null }),
}));

vi.mock('../src/lib/stream-hook.ts', () => ({
  SAFETY_POLL_MS: 300_000,
  pollEvery: () => false,
  useStreamLive: () => false,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({ queryKey: path, queryFn: () => new Promise(() => undefined) });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    ClientError: class ClientError extends Error {},
    apiFetch: () => new Promise(() => undefined),
    getCurrentOrg: () => 'acme',
    isStepUpRequired: () => false,
    client: node([]),
    orpc: node([]),
    queryClient: new QC(),
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

const { I18nProvider, OrgCurrencyProvider } = await import('../src/i18n/provider.tsx');
const { PeriodicOpsPanel } = await import('../src/components/periodic-ops-panel.tsx');
const { InternationalTaxCalendarView, TaxCalendarPage } = await import('../src/routes/tax-calendar.tsx');
const { buildGlobalMilestonesCsv, buildPeriodicOpsCsv, buildTaxCalendarCsv, complianceCsvFilename, computeGlobalComplianceMilestones, localCalendarDate } =
  await import('../src/lib/tax-calendar-csv.ts');

const VN_ORG = { slug: 'acme', role: 'owner', baseCurrency: 'VND', localizationPack: 'vn' };
const GLOBAL_ORG = { slug: 'acme', role: 'owner', baseCurrency: 'USD', localizationPack: 'global' };

const CHECKLIST: FinancePeriodicChecklist = {
  month: '2026-12',
  legalEntityId: ENTITY_ID,
  steps: [
    { key: 'depreciation_fixed_assets', status: 'action_needed', count: 3, estimatedAmount: '1250.5' },
    { key: 'allocation_prepaid_tools', status: 'done', count: 1, estimatedAmount: '99.25' },
    { key: 'recurring_expenses', status: 'not_applicable', count: 0, estimatedAmount: null },
    { key: 'bank_and_fx_review', status: 'done', count: 0, estimatedAmount: null },
  ],
  doneCount: 2,
  actionNeededCount: 1,
  canRunBatch: true,
  canPrepareDepreciation: true,
  canGenerateRecurring: false,
  depreciationPendingProposalId: null,
};

const ITEM: TaxCalendarHubItem = {
  id: 'vat-2026-Q4',
  obligation: 'vat_return',
  period: '2026-Q4',
  periodStart: '2026-10-01',
  periodEnd: '2026-12-31',
  dueDate: '2027-01-31',
  daysLeft: -3,
  overdue: false,
  legalBasis: 'Circular 80/2021',
  confirmed: true,
  readiness: 'ready',
  filingStatus: 'not_filed',
  returnKind: 'vat_01_gtgt',
  doneMarked: false,
  canMark: true,
  receipt: null,
  estimatedAmountVnd: '5000000',
  blockerCount: 0,
  attentionCount: 0,
  readinessNotes: [],
};

const HUB: TaxCalendarHubOut = {
  legalEntityId: ENTITY_ID,
  entityKind: 'company',
  today: '2026-12-20',
  horizon: '90d',
  year: 2026,
  from: '2026-12-01',
  to: '2027-03-01',
  fctCadence: 'per_occurrence',
  vatFilingPeriod: 'quarter',
  pitFilingPeriod: 'quarter',
  fiscalYearEndMonth: 12,
  summary: {
    totalItems: 1,
    overdueCount: 0,
    dueSoon7dCount: 0,
    dueSoon30dCount: 0,
    blockedCount: 0,
    attentionCount: 0,
    readyCount: 1,
    filedCount: 0,
    receiptStoredCount: 0,
    fctOpenCount: 1,
    estimatedOpenOutflowVnd: '5000000',
    estimatedFctOutflowVnd: '120000',
  },
  items: [ITEM],
  truncated: false,
};

function render(node: ReactNode, opts: { locale: 'en' | 'vi'; org?: unknown; currency?: string }): string {
  setActiveLocale(opts.locale);
  const qc = new QueryClient();
  if (opts.org) qc.setQueryData(['org', 'get'], opts.org);
  qc.setQueryData(['financePeriodic', 'checklist'], CHECKLIST);
  qc.setQueryData(['financeTax', 'taxCalendarHub'], HUB);
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <OrgCurrencyProvider currency={opts.currency ?? 'VND'}>
        <I18nProvider>{node}</I18nProvider>
      </OrgCurrencyProvider>
    </QueryClientProvider>,
  );
}

const panel = <PeriodicOpsPanel month="2026-12" legalEntityId={ENTITY_ID} slug="acme" canRun />;
const textOf = (html: string): string => html.replace(/<[^>]+>/g, ' ').replaceAll('&amp;', '&');

afterEach(() => setActiveLocale('vi'));

describe('PeriodicOpsPanel (#12743)', () => {
  it.each(['en', 'vi'] as const)('names the Global accounts and the book currency for a Global org in %s', (locale) => {
    // The context currency lags behind a switch on purpose: the org's own currency wins.
    const text = textOf(render(panel, { locale, org: GLOBAL_ORG, currency: 'VND' }));
    expect(text).toContain('1510 / 1610');
    expect(text).toContain('(1300)');
    expect(text).not.toContain('công cụ dụng cụ');
    expect(text).not.toMatch(/\b(?:214|242)\b|VND|₫/);
    expect(text).toContain('$');
  });

  it('keeps TK 214 and TK 242 for a Vietnamese org', () => {
    const text = textOf(render(panel, { locale: 'vi', org: VN_ORG }));
    expect(text).toContain('(TK 214)');
    expect(text).toContain('(TK 242)');
    expect(text).not.toMatch(/\b(?:1510|1610|1300)\b/);
  });

  it.each([undefined, { ...GLOBAL_ORG, slug: 'other-org' }])('shows no checklist, export or run button until the org matches the slug', (org) => {
    const html = render(panel, { locale: 'en', org });
    expect(html).toContain('data-testid="periodic-ops-panel"');
    expect(html).not.toContain('data-testid="periodic-ops-steps"');
    expect(html).not.toContain('data-testid="periodic-ops-export-csv"');
    expect(html).not.toContain('data-testid="periodic-ops-run-batch"');
  });
});

describe('Tax Compliance Calendar (#12743)', () => {
  // The vn pack requires a VND book and a Global org gets the other view, so VND is the only currency reachable here.
  it('shows a Vietnamese org its amounts in the VND book currency', () => {
    const text = textOf(render(<TaxCalendarPage />, { locale: 'en', org: VN_ORG }));
    expect(text).toContain('5,000,000');
    expect(text).toMatch(/VND|₫/);
  });

  it.each(['en', 'vi'] as const)('labels every Global milestone as a reminder in %s', (locale) => {
    const html = render(
      <InternationalTaxCalendarView slug="acme" countryCode="GB" baseCurrency="GBP" regime="uk_gaap" fiscalYearEndMonth={3} />,
      { locale, org: GLOBAL_ORG },
    );
    for (const id of ['quarter_close', 'year_end_cutoff', 'statements_draft', 'adviser_handoff', 'gb_corporation_tax_payment', 'gb_companies_house_accounts', 'gb_ct600']) {
      expect(html).toContain(`data-testid="intl-tax-milestone-${id}"`);
    }
    expect(html).not.toContain('intl-tax-milestone-us_');
    const text = textOf(html);
    expect(text).toContain(locale === 'en' ? 'not confirmed filing deadlines' : 'không phải hạn nộp chính thức');
    expect(text).not.toMatch(/VND|₫/);
  });

  it.each(['en', 'vi'] as const)('starts each export aria-label with its visible text and keeps a 44px target in %s', (locale) => {
    const html = [
      render(panel, { locale, org: VN_ORG }),
      render(<TaxCalendarPage />, { locale, org: VN_ORG }),
      render(<InternationalTaxCalendarView slug="acme" countryCode="US" regime="us_gaap" fiscalYearEndMonth={12} />, { locale, org: GLOBAL_ORG }),
    ].join('');
    const buttons = [...html.matchAll(/<button\b[^>]*data-testid="[^"]*export-csv"[^>]*>[\s\S]*?<\/button>/g)].map((m) => m[0]);
    expect(buttons).toHaveLength(3);
    for (const button of buttons) {
      const label = /aria-label="([^"]+)"/.exec(button)?.[1] ?? '';
      expect(label.startsWith(textOf(button).trim())).toBe(true);
      expect(button).toContain('min-h-11');
    }
  });
});

describe('computeGlobalComplianceMilestones (#12743)', () => {
  const datesOf = (countryCode: string | null, fiscalYearEndMonth: number, todayIso: string): Record<string, string> =>
    Object.fromEntries(computeGlobalComplianceMilestones({ countryCode, fiscalYearEndMonth, todayIso }).map((m) => [m.id, m.date]));

  it('counts from a December year end for a US company', () => {
    expect(datesOf('US', 12, '2026-12-25')).toEqual({
      quarter_close: '2027-03-31',
      year_end_cutoff: '2026-12-31',
      statements_draft: '2027-01-31',
      adviser_handoff: '2027-02-28',
      us_estimated_tax: '2027-04-15',
      us_form_1120: '2027-04-15',
    });
  });

  it('counts from non-December year ends', () => {
    expect(datesOf('GB', 3, '2026-12-25')).toMatchObject({
      quarter_close: '2026-12-31',
      year_end_cutoff: '2027-03-31',
      gb_companies_house_accounts: '2026-12-31',
      gb_corporation_tax_payment: '2027-01-01',
      gb_ct600: '2027-03-31',
    });
    expect(datesOf('SG', 6, '2026-12-25')).toMatchObject({ sg_eci: '2027-09-30', sg_annual_return: '2027-01-31', sg_form_c: '2027-11-30' });
    expect(datesOf('AU', 6, '2026-12-25')).toMatchObject({ year_end_cutoff: '2027-06-30', au_bas: '2027-02-28' });
    // The June special case ends with years that began before 2026.
    expect(datesOf('US', 6, '2026-08-01').us_form_1120).toBe('2026-09-15');
    expect(datesOf('US', 6, '2027-08-01').us_form_1120).toBe('2027-10-15');
  });

  it('handles leap years, includes today, and is sorted', () => {
    expect(datesOf(null, 2, '2028-02-29').year_end_cutoff).toBe('2028-02-29');
    expect(datesOf(null, 2, '2028-03-01').year_end_cutoff).toBe('2029-02-28');
    const dates = computeGlobalComplianceMilestones({ countryCode: 'SG', fiscalYearEndMonth: 9, todayIso: '2026-12-25' }).map((m) => m.date);
    expect(dates).toEqual(dates.toSorted());
    expect(dates.every((d) => d >= '2026-12-25')).toBe(true);
  });

  it('takes today from the local calendar at both ends of the day', () => {
    expect(localCalendarDate(new Date(2027, 3, 15, 23, 59))).toBe('2027-04-15');
    expect(localCalendarDate(new Date(2027, 0, 1, 0, 1))).toBe('2027-01-01');
  });

  it('makes up no local filing date for the EU, an unknown country or a bad month', () => {
    for (const country of ['DE', 'FR', 'ZZ', '', null]) {
      const list = computeGlobalComplianceMilestones({ countryCode: country, fiscalYearEndMonth: 13, todayIso: '2026-12-25' });
      expect(list).toHaveLength(4);
      expect(list.every((m) => m.basis === 'internal')).toBe(true);
      expect(list.find((m) => m.id === 'year_end_cutoff')?.date).toBe('2026-12-31');
    }
  });
});

describe('CSV exports (#12743)', () => {
  const calendarLabels = {
    headers: {
      dueDate: 'Due', daysLeft: 'Days', obligation: 'Obligation', period: 'Period', legalBasis: 'Basis', deadlineCheck: 'Check', estimatedPayable: 'Amount',
      currency: 'Currency', readiness: 'Readiness', filingStatus: 'Filing', blockers: 'Blockers', warnings: 'Warnings', receiptNumber: 'Receipt', notes: 'Notes',
    },
    obligation: () => 'VAT return',
    period: () => 'Q4 2026',
    readiness: () => 'Ready',
    filingStatus: () => 'Not filed',
    unconfirmed: 'Not confirmed',
  };

  it.each(['=1+1', '+1', '-cmd', '@SUM(A1)', '\t=1', '\r=1', '\u200b=1', '\u202e@x', '\ufeff+1'])('neutralizes %j in a text cell', (payload) => {
    const csv = buildTaxCalendarCsv({
      items: [{ ...ITEM, receipt: { id: ENTITY_ID, fileId: ENTITY_ID, receiptNumber: payload, submittedOn: '2027-01-10' } }],
      bookCurrency: 'VND',
      labels: calendarLabels,
    });
    expect(csv).toContain(`'${payload}`);
  });

  it('writes a BOM, CRLF rows, plain decimals and the book currency', () => {
    const csv = buildTaxCalendarCsv({ items: [{ ...ITEM, estimatedAmountVnd: '5000.75' }, { ...ITEM, confirmed: false, estimatedAmountVnd: null }], bookCurrency: 'USD', labels: calendarLabels });
    expect(csv.startsWith('\uFEFFDue,Days,')).toBe(true);
    const lines = csv.split('\r\n');
    expect(lines[1]).toBe('2027-01-31,-3,VAT return,Q4 2026,Circular 80/2021,,5000.75,USD,Ready,Not filed,0,0,,');
    expect(lines[2]).toBe('2027-01-31,-3,VAT return,Q4 2026,Circular 80/2021,Not confirmed,,,Ready,Not filed,0,0,,');
    expect(lines[3]).toBe('');
  });

  it('writes the periodic operations and the milestones', () => {
    const periodic = buildPeriodicOpsCsv({
      month: '2026-12',
      steps: CHECKLIST.steps,
      bookCurrency: 'USD',
      labels: {
        headers: { month: 'Month', operation: 'Operation', status: 'Status', items: 'Items', estimatedAmount: 'Amount', currency: 'Currency' },
        title: (step) => step.key,
        status: (step) => step.status,
      },
    });
    expect(periodic.split('\r\n')[1]).toBe('2026-12,depreciation_fixed_assets,action_needed,3,1250.5,USD');
    expect(periodic.split('\r\n')[3]).toBe('2026-12,recurring_expenses,not_applicable,0,,');

    const milestones = buildGlobalMilestonesCsv({
      milestones: computeGlobalComplianceMilestones({ countryCode: 'AU', fiscalYearEndMonth: 6, todayIso: '2026-12-25' }),
      countryCode: 'AU',
      labels: {
        headers: { date: 'Date', milestone: 'Milestone', basis: 'Type', fiscalYearEnd: 'FYE', country: 'Country', note: 'Note' },
        title: (id) => id,
        note: () => '=note, "quoted"',
        basis: (basis) => basis,
      },
    });
    expect(milestones).toContain('2027-02-28,au_bas,typical,,AU,"\'=note, ""quoted"""');
  });

  it('builds a safe filename', () => {
    expect(complianceCsvFilename('../Acme Ltd', 'tax-calendar', '2026-12-25')).toBe('acme-ltd-tax-calendar-2026-12-25.csv');
  });
});
