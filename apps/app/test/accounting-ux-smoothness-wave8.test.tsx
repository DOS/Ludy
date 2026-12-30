// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Accounting UI/UX smoothness Wave 8 (#12516): Sales Invoice issue confirm and
// step-up currency parity (USD/EUR + VND zero-regression + fail-closed orgMatchesSlug), plus
// reveal motion, outer table containment, 44px mobile/coarse targets, forced-colors-safe focus rings,
// and WCAG 2.5.3 Label in Name in EN and VI across all 8 remaining daily Accounting routes.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cloneElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EInvoiceDraftSummary, TaxCalendarHubOut } from '@ludy/kernel-contract';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';

interface CapturedConfirm {
  title: string;
  description: string;
  confirm: string;
}

const capturedConfirms = vi.hoisted(() => [] as CapturedConfirm[]);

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

vi.mock('../src/components/confirm-dialog.tsx', () => ({
  ConfirmDialog: ({
    title,
    description,
    confirm,
    render,
    children,
  }: {
    title: string;
    description: string;
    confirm: string;
    render?: ReactElement<{ children?: ReactNode }>;
    children?: ReactNode;
  }) => {
    capturedConfirms.push({ title, description, confirm });
    const trigger = isValidElement(render) ? cloneElement(render, undefined, children) : children;
    return <span data-confirm-stub={title}>{trigger}</span>;
  },
}));

vi.mock('../src/components/two-factor.tsx', () => ({
  StepUpPrompt: ({ action }: { action: string }) => <div data-testid="step-up-stub">{action}</div>,
  StepUpDialog: () => null,
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({
    ready: true,
    legalEntityId: '0195a1b2-c3d4-7000-8000-000000000010',
    entities: [],
    chosen: null,
  }),
}));

vi.mock('../src/lib/stream-hook.ts', () => ({
  SAFETY_POLL_MS: 300_000,
  pollEvery: () => false,
  useStreamLive: () => false,
}));

vi.mock('../src/components/finance/virtual-account-panel.tsx', () => ({
  InvoiceCollectionPanel: () => null,
  PartnerVirtualAccountCard: () => null,
  isPaymentCollectionConfigured: () => true,
}));

vi.mock('../src/components/notes-panel.tsx', () => ({
  RecordNotesPanel: () => null,
  notesInstalled: () => true,
}));

vi.mock('../src/components/supplier-bank-panel.tsx', () => ({ SupplierBankPanel: () => null }));
vi.mock('../src/components/supplier-payable-panel.tsx', () => ({ SupplierPayablePanel: () => null }));
vi.mock('../src/components/supplier-payments-panel.tsx', () => ({ SupplierPaymentsPanel: () => null }));
vi.mock('../src/components/party-balance-confirmation-dialog.tsx', () => ({
  PartyBalanceConfirmationDialog: () => null,
}));
vi.mock('../src/components/party-edit.tsx', () => ({
  DuplicateHints: () => null,
  EditParty: () => null,
  MergeParty: () => null,
  PartyDuplicates: () => null,
  refreshParties: () => Promise.resolve(),
}));
vi.mock('../src/components/unbooked-ad-invoices-strip.tsx', () => ({ UnbookedAdInvoicesStrip: () => null }));
vi.mock('../src/components/misa-check-panel.tsx', () => ({ MisaCheckPanel: () => null }));
vi.mock('../src/components/export-template-drawer.tsx', () => ({ ExportTemplateDrawer: () => null }));
vi.mock('../src/components/voucher-print-sheet.tsx', () => ({ VoucherPrintSheet: () => null }));
vi.mock('../src/components/finance/supplier-risk-panel.tsx', () => ({ SupplierRiskPanel: () => null }));
vi.mock('../src/components/finance/cit-expense-evidence-panel.tsx', () => ({ CitExpenseEvidencePanel: () => null }));
vi.mock('../src/components/finance/legal-article-drawer.tsx', () => ({
  LegalArticleDrawer: () => null,
  LegalCitationBadge: () => null,
}));
vi.mock('../src/components/finance/decree-441-checklist-dialog.tsx', () => ({
  Decree441ChecklistDialog: () => null,
  downloadDecree441ReviewCsv: () => undefined,
  isDecree441FindingCode: () => false,
  isVnOrgForDecree441: () => true,
}));
vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({ status: 'off' }),
}));
vi.mock('../src/lib/coworker-names.ts', () => ({
  useCoworkerNames: () => ({ gm: 'Vy', finance: 'Ly' }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input === undefined ? path : [...path, opts.input],
            queryFn: () => new Promise(() => undefined),
          });
        }
        if (prop === 'infiniteOptions') {
          return (opts?: { initialPageParam?: unknown; getNextPageParam?: unknown }) => ({
            queryKey: path,
            queryFn: () => new Promise(() => undefined),
            initialPageParam: opts?.initialPageParam,
            getNextPageParam: opts?.getNextPageParam ?? (() => undefined),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    ClientError: class ClientError extends Error {},
    apiFetch: () => new Promise(() => undefined),
    client: node([]),
    orpc: node([]),
    queryClient: new QC(),
    uploadAgreement: () => Promise.resolve({}),
    uploadFiles: () => Promise.resolve({ files: [] }),
    getCurrentOrg: () => 'acme',
    isStepUpRequired: () => false,
    takeOrgLeftNotice: () => null,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

const { I18nProvider, OrgCurrencyProvider } = await import('../src/i18n/provider.tsx');
const { IssueAction } = await import('../src/routes/sales-invoices.tsx');
const { CustomersPage } = await import('../src/routes/customers.tsx');
const { VendorsPage } = await import('../src/routes/vendors.tsx');
const { VouchersPage } = await import('../src/routes/vouchers.tsx');
const { RecurringSalesInvoicesPage } = await import('../src/routes/recurring-sales-invoices.tsx');
const { ChartOfAccountsCard } = await import('../src/routes/accounts.tsx');
const { BankAccountNumbersCard } = await import('../src/routes/bank-account-numbers.tsx');
const { RiskControlView } = await import('../src/routes/risk-control.tsx');
const { TaxCalendarPage } = await import('../src/routes/tax-calendar.tsx');

const ROUTES = join(fileURLToPath(new URL('../src/', import.meta.url)), 'routes');
const read = (file: string): string => readFileSync(join(ROUTES, file), 'utf8');

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function findJsxTags(src: string, tagName: string): string[] {
  const code = stripComments(src);
  const tags: string[] = [];
  const startRe = new RegExp(`<${tagName}(?=[\\s/>])`, 'g');
  for (const match of code.matchAll(startRe)) {
    const start = match.index;
    let i = start + match[0].length;
    let braceDepth = 0;
    let quote: '"' | "'" | null = null;
    while (i < code.length) {
      const ch = code[i];
      if (quote) {
        if (ch === '\\') i += 2;
        else {
          if (ch === quote) quote = null;
          i += 1;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '{') {
        braceDepth += 1;
      } else if (ch === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
      } else if (ch === '>' && braceDepth === 0) {
        tags.push(code.slice(start, i + 1));
        break;
      }
      i += 1;
    }
  }
  return tags;
}

function renderWithProviders(
  node: ReactNode,
  opts?: { locale?: 'en' | 'vi'; currency?: string; client?: QueryClient },
): string {
  setActiveLocale(opts?.locale ?? 'vi');
  const qc = opts?.client ?? new QueryClient();
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <OrgCurrencyProvider currency={opts?.currency ?? 'VND'}>
        <I18nProvider>{node}</I18nProvider>
      </OrgCurrencyProvider>
    </QueryClientProvider>,
  );
}

function tagOf(html: string, testId: string): string {
  const at = html.indexOf(`data-testid="${testId}"`);
  expect(at, `${testId} should be rendered`).toBeGreaterThan(-1);
  return html.slice(html.lastIndexOf('<', at), html.indexOf('>', at) + 1);
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'");
}

function extractAriaLabeledControls(html: string): Array<{ tag: string; ariaLabel: string; visibleText: string }> {
  const results: Array<{ tag: string; ariaLabel: string; visibleText: string }> = [];
  const re = /<(button|a)\b[^>]*\baria-label="([^"]+)"[^>]*>([\s\S]*?)<\/\1>/g;
  for (const match of html.matchAll(re)) {
    const tag = match[1] ?? '';
    const ariaLabel = decodeHtmlEntities(match[2] ?? '').trim();
    const visibleText = decodeHtmlEntities((match[3] ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')).trim();
    if (visibleText.length > 0) {
      results.push({ tag, ariaLabel, visibleText });
    }
  }
  return results;
}

function makeDraft(overrides: Partial<EInvoiceDraftSummary> = {}): EInvoiceDraftSummary {
  return {
    id: '0195a1b2-c3d4-7000-8000-000000000099',
    state: 'draft',
    date: '2026-12-20',
    buyerName: 'Acme Corp',
    buyerIdentity: null,
    total: '1500000',
    issueCount: 0,
    issuedNumber: null,
    issuedAt: null,
    eodTransmissionState: 'not_applicable',
    eodTransmittedAt: null,
    errorCode: null,
    evidenceStored: false,
    updatedAt: '2026-12-20T00:00:00Z',
    buyerKind: 'business',
    buyerHasTaxCode: true,
    seriesSymbol: '1C26TAA',
    seriesKind: 'standard_coded',
    correction: null,
    correctedBy: null,
    replaced: false,
    ...overrides,
  };
}

beforeEach(() => {
  capturedConfirms.length = 0;
  setActiveLocale('vi');
});

afterEach(() => {
  setActiveLocale('vi');
});

describe('Sales Invoice IssueAction currency parity (#12516)', () => {
  it('formats USD invoice draft in USD instead of hardcoded VND', () => {
    renderWithProviders(<IssueAction draft={makeDraft({ total: '1250.50', currency: 'USD' })} canApprove />, {
      locale: 'en',
      currency: 'USD',
    });
    expect(capturedConfirms).toHaveLength(1);
    const title = capturedConfirms[0]?.title ?? '';
    expect(title).toContain('$');
    expect(title).toContain('1,250.50');
    expect(title).not.toContain('₫');
    expect(title).not.toContain('VND');
  });

  it('formats EUR invoice draft in EUR instead of hardcoded VND', () => {
    renderWithProviders(<IssueAction draft={makeDraft({ total: '2400.75', currency: 'EUR' })} canApprove />, {
      locale: 'en',
      currency: 'USD',
    });
    expect(capturedConfirms).toHaveLength(1);
    const title = capturedConfirms[0]?.title ?? '';
    expect(title).toContain('€');
    expect(title).toContain('2,400.75');
    expect(title).not.toContain('₫');
    expect(title).not.toContain('VND');
  });

  it('falls back to org bookCurrency when draft.currency is absent and org matches slug', () => {
    const qc = new QueryClient();
    qc.setQueryData(['org', 'get'], { slug: 'acme', baseCurrency: 'USD', role: 'owner' });
    renderWithProviders(<IssueAction draft={makeDraft({ total: '850.00' })} canApprove />, {
      locale: 'en',
      currency: 'USD',
      client: qc,
    });
    expect(capturedConfirms).toHaveLength(1);
    const title = capturedConfirms[0]?.title ?? '';
    expect(title).toContain('$');
    expect(title).toContain('850.00');
    expect(title).not.toContain('₫');
  });

  it('fails closed on orgMatchesSlug mismatch and does not leak stale previous-org currency', () => {
    const qc = new QueryClient();
    qc.setQueryData(['org', 'get'], { slug: 'other-org', baseCurrency: 'EUR', role: 'owner' });
    renderWithProviders(<IssueAction draft={makeDraft({ total: '1500000' })} canApprove bookCurrency="EUR" />, {
      locale: 'en',
      currency: 'EUR',
      client: qc,
    });
    expect(capturedConfirms).toHaveLength(1);
    const title = capturedConfirms[0]?.title ?? '';
    expect(title).not.toContain('€');
    expect(title).toContain('₫');
  });

  it('fails closed while org.get is pending and does not leak unverified context currency', () => {
    renderWithProviders(<IssueAction draft={makeDraft({ total: '1500000' })} canApprove bookCurrency="EUR" />, {
      locale: 'en',
      currency: 'EUR',
    });
    expect(capturedConfirms).toHaveLength(1);
    const title = capturedConfirms[0]?.title ?? '';
    expect(title).not.toContain('€');
    expect(title).toContain('₫');
  });

  it('preserves Vietnam VND formatting zero-regression', () => {
    const qc = new QueryClient();
    qc.setQueryData(['org', 'get'], { slug: 'acme', baseCurrency: 'VND', role: 'owner' });
    renderWithProviders(<IssueAction draft={makeDraft({ total: '1500000' })} canApprove />, {
      locale: 'vi',
      currency: 'VND',
      client: qc,
    });
    expect(capturedConfirms).toHaveLength(1);
    const title = capturedConfirms[0]?.title ?? '';
    expect(title).toMatch(/1[.,]500[.,]000/);
    expect(title).toContain('₫');
  });

  it('uses issueCurrency guarded by orgMatchesSlug in both issue confirmation and step-up prompt', () => {
    const src = read('sales-invoices.tsx');
    const issueStart = src.indexOf('export function IssueAction');
    const issueEnd = src.indexOf('function DraftNote', issueStart);
    expect(issueStart).toBeGreaterThan(-1);
    expect(issueEnd).toBeGreaterThan(issueStart);
    const issueSrc = src.slice(issueStart, issueEnd);
    expect(issueSrc).toContain('orgMatchesSlug');
    expect(issueSrc).toContain("t('issueConfirm.title', { total: f.money(draft.total, issueCurrency) })");
    expect(issueSrc).toContain("t('issueStepUp', { total: f.money(draft.total, issueCurrency) })");
    expect(issueSrc).not.toMatch(/f\.money\(draft\.total,\s*['"]VND['"]\)/);
  });
});

describe('Wave 8 loading shimmer skeletons and mounted polite live regions (#12516)', () => {
  const pending: ReadonlyArray<{ name: string; node: ReactNode; skeleton: string; live: string }> = [
    { name: 'Customers', node: <CustomersPage />, skeleton: 'customers-skeleton', live: 'customers-live-status' },
    { name: 'Vendors', node: <VendorsPage />, skeleton: 'vendors-skeleton', live: 'vendors-live-status' },
    { name: 'Vouchers', node: <VouchersPage />, skeleton: 'vouchers-skeleton', live: 'vouchers-live-status' },
    {
      name: 'Recurring Sales Invoices',
      node: <RecurringSalesInvoicesPage />,
      skeleton: 'recurring-sales-skeleton',
      live: 'recurring-sales-live-status',
    },
    {
      name: 'Chart of Accounts',
      node: <ChartOfAccountsCard canManage />,
      skeleton: 'coa-skeleton',
      live: 'coa-live-status',
    },
    {
      name: 'Bank Account Numbers',
      node: <BankAccountNumbersCard canManage />,
      skeleton: 'bank-account-numbers-skeleton',
      live: 'bank-account-numbers-live-status',
    },
    {
      name: 'Risk Control',
      node: <RiskControlView slug="acme" />,
      skeleton: 'risk-control-scope-loading',
      live: 'risk-control-live-status',
    },
    {
      name: 'Tax Calendar',
      node: <TaxCalendarPage />,
      skeleton: 'tax-calendar-org-skeleton',
      live: 'tax-calendar-live-status',
    },
  ];

  for (const { name, node, skeleton, live } of pending) {
    it(`${name} holds a busy shimmer skeleton and polite live region while pending`, () => {
      const html = renderWithProviders(node, { locale: 'vi' });
      const skelTag = tagOf(html, skeleton);
      const skelRegion = html.slice(html.indexOf(`data-testid="${skeleton}"`));
      expect(skelTag).toContain('accounting-shimmer');
      expect(skelTag.includes('aria-busy="true"') || skelRegion.includes('aria-busy="true"')).toBe(true);
      expect(skelRegion).toContain('data-slot="skeleton"');
      const liveTag = tagOf(html, live);
      expect(liveTag).toContain('role="status"');
      expect(liveTag).toContain('aria-live="polite"');
    });
  }
});

describe('WCAG 2.5.3 Label in Name across Wave 8 routes in EN and VI (#12516)', () => {
  for (const locale of ['en', 'vi'] as const) {
    it(`keeps every rendered button and link aria-label starting verbatim with visible text in ${locale}`, () => {
      const qc = new QueryClient();
      qc.setQueryData(['org', 'get'], { slug: 'acme', role: 'owner', baseCurrency: 'VND' });
      qc.setQueryData(['parties', 'customers'], {
        pages: [
          {
            items: [
              {
                id: 'c-1',
                name: 'An Phat Co',
                taxCode: '0101234567',
                address: null,
                phone: null,
                email: null,
                invoiceCount: 2,
                lastInvoiceDate: '2026-12-01',
                receivable: '1000000',
              },
            ],
            nextCursor: null,
          },
        ],
        pageParams: [undefined],
      });
      qc.setQueryData(['parties', 'vendors'], {
        pages: [
          {
            items: [
              {
                id: 'v-1',
                name: 'Sao Mai Supply',
                taxCode: '0309876543',
                address: null,
                phone: null,
                email: null,
                documentCount: 3,
                defaultAccount: '6422',
              },
            ],
            nextCursor: null,
          },
        ],
        pageParams: [undefined],
      });
      qc.setQueryData(['accounts', 'list'], [
        {
          code: '1121.VCB',
          name: 'Vietcombank',
          parentCode: '1121',
          rootCode: '112',
          custom: true,
          active: false,
        },
      ]);
      qc.setQueryData(['bankAccountNumbers', 'list'], [
        {
          id: 'bn-1',
          accountNumber: '0011001234567',
          bankAccount: '1121',
          bankCode: 'VCB',
          legalEntityId: '0195a1b2-c3d4-7000-8000-000000000010',
        },
      ]);
      qc.setQueryData(['legalEntities', 'list'], [
        {
          id: '0195a1b2-c3d4-7000-8000-000000000010',
          name: 'Acme VN',
          isDefault: true,
        },
      ]);

      const hubData: TaxCalendarHubOut = {
        legalEntityId: '0195a1b2-c3d4-7000-8000-000000000010',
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
          dueSoon7dCount: 1,
          dueSoon30dCount: 1,
          blockedCount: 0,
          attentionCount: 0,
          readyCount: 1,
          filedCount: 0,
          receiptStoredCount: 1,
          fctOpenCount: 0,
          estimatedOpenOutflowVnd: '5000000',
          estimatedFctOutflowVnd: '0',
        },
        items: [
          {
            id: 'vat-2026-Q4',
            obligation: 'vat_return',
            period: '2026-Q4',
            periodStart: '2026-10-01',
            periodEnd: '2026-12-31',
            dueDate: '2027-01-31',
            daysLeft: 42,
            overdue: false,
            legalBasis: 'Circular 80/2021',
            confirmed: true,
            readiness: 'ready',
            filingStatus: 'not_filed',
            returnKind: 'vat_01_gtgt',
            doneMarked: false,
            canMark: true,
            receipt: {
              id: '0195a1b2-c3d4-7000-8000-000000000088',
              fileId: '0195a1b2-c3d4-7000-8000-000000000089',
              receiptNumber: 'TB-01',
              submittedOn: '2026-12-19',
            },
            estimatedAmountVnd: '5000000',
            blockerCount: 0,
            attentionCount: 0,
            readinessNotes: [],
          },
        ],
        truncated: false,
      };
      qc.setQueryData(
        [
          'financeTax',
          'taxCalendarHub',
          {
            horizon: '90d',
            fctCadence: 'per_occurrence',
            legalEntityId: '0195a1b2-c3d4-7000-8000-000000000010',
          },
        ],
        hubData,
      );
      qc.setQueryData(
        [
          'financeTax',
          'taxCalendarBrief',
          {
            horizon: '90d',
            fctCadence: 'per_occurrence',
            legalEntityId: '0195a1b2-c3d4-7000-8000-000000000010',
            lang: locale,
          },
        ],
        {
          ai: 'off',
          summary: 'Summary',
          topActions: [{ obligation: 'vat_return', period: '2026-Q4', reason: 'Due soon' }],
          fallback: true,
        },
      );

      const renders: ReadonlyArray<{ screen: string; html: string; minControls: number }> = [
        { screen: 'customers', html: renderWithProviders(<CustomersPage />, { locale, client: qc }), minControls: 5 },
        { screen: 'vendors', html: renderWithProviders(<VendorsPage />, { locale, client: qc }), minControls: 5 },
        {
          screen: 'accounts',
          html: renderWithProviders(<ChartOfAccountsCard canManage />, { locale, client: qc }),
          minControls: 3,
        },
        {
          screen: 'bank-account-numbers',
          html: renderWithProviders(<BankAccountNumbersCard canManage />, { locale, client: qc }),
          minControls: 2,
        },
        {
          screen: 'tax-calendar',
          html: renderWithProviders(<TaxCalendarPage />, { locale, client: qc }),
          minControls: 4,
        },
      ];

      for (const { screen, html, minControls } of renders) {
        const controls = extractAriaLabeledControls(html);
        expect(controls.length, `${locale} ${screen} aria-labeled controls`).toBeGreaterThanOrEqual(minControls);
        for (const ctrl of controls) {
          expect(
            ctrl.ariaLabel.startsWith(ctrl.visibleText),
            `${locale} ${screen} <${ctrl.tag}> WCAG 2.5.3: aria-label "${ctrl.ariaLabel}" must start with "${ctrl.visibleText}"`,
          ).toBe(true);
        }
      }

      const msgs = catalog(locale);
      expect(msgs.vouchers.csv.exportAria.startsWith(msgs.vouchers.csv.export)).toBe(true);
      expect(msgs.vouchers.csv.exportPartialAria.startsWith(msgs.vouchers.csv.exportPartial)).toBe(true);
      expect(
        msgs.recurringSalesInvoices.csv.exportAria.startsWith(msgs.recurringSalesInvoices.csv.export),
      ).toBe(true);
      expect(
        msgs.recurringSalesInvoices.form.removeLineAria.startsWith(msgs.recurringSalesInvoices.form.removeLine),
      ).toBe(true);
      expect(
        msgs.riskControl.sections.crossAudit.decree441InspectChecklistAria.startsWith(
          msgs.riskControl.sections.crossAudit.decree441InspectChecklist,
        ),
      ).toBe(true);
    });
  }
});

describe('Wave 8 routes: reveal motion, outer containment, 44px mobile targets, and forced-colors focus (#12516)', () => {
  const routes = [
    { file: 'customers.tsx', containers: 1, stacked: 1, badge: false },
    { file: 'vendors.tsx', containers: 1, stacked: 1, badge: false },
    { file: 'vouchers.tsx', containers: 2, stacked: 1, badge: true },
    { file: 'recurring-sales-invoices.tsx', containers: 1, stacked: 1, badge: true },
    { file: 'accounts.tsx', containers: 1, stacked: 0, badge: true },
    { file: 'bank-account-numbers.tsx', containers: 1, stacked: 0, badge: false },
    { file: 'risk-control.tsx', containers: 4, stacked: 0, badge: true },
    { file: 'tax-calendar.tsx', containers: 1, stacked: 1, badge: true },
  ] as const;

  for (const { file, containers, stacked, badge } of routes) {
    it(`${file} uses shared smoothness classes, outer-only table containment, and preserves forced-colors outlines`, () => {
      const src = read(file);
      expect(src).toContain('accounting-entry-reveal');
      expect(src).toContain('accounting-panel-reveal');
      expect(src).toContain('accounting-shimmer');
      expect(src).toContain('role="status"');
      expect(src).toContain('aria-live="polite"');
      if (badge) expect(src).toContain('accounting-status-badge');
      expect(src).not.toContain('transition-all');
      expect(src).not.toContain('outline-none');
      const wrapped = src.match(/<div className="accounting-table-region[^"]*">\s*<(?:DataTable|Table|ul)\b/g) ?? [];
      expect(wrapped).toHaveLength(containers);
      expect(src.match(/accounting-table-region/g) ?? []).toHaveLength(containers);
      expect(src.match(/accounting-stacked-cv/g) ?? []).toHaveLength(stacked);
    });

    it(`${file} keeps interactive controls >= 44px on mobile/coarse pointers with forced-colors-safe focus rings`, () => {
      const src = read(file);
      for (const tag of findJsxTags(src, 'Button')) {
        expect(tag, `${file} Button mobile target`).toContain('min-h-11');
        expect(tag, `${file} Button coarse target`).toContain('pointer-coarse:min-h-11');
        expect(tag, `${file} Button forced-colors outline`).toContain('focus-visible:outline-hidden');
        expect(tag, `${file} Button focus ring`).toContain('focus-visible:ring-2');
      }
      for (const tag of findJsxTags(src, 'button')) {
        expect(tag, `${file} button mobile target`).toContain('min-h-11');
        expect(tag, `${file} button coarse target`).toContain('pointer-coarse:min-h-11');
        expect(tag, `${file} button forced-colors outline`).toContain('focus-visible:outline-hidden');
        expect(tag, `${file} button focus ring`).toContain('focus-visible:ring-2');
      }
      for (const tag of findJsxTags(src, 'Link')) {
        if (tag.includes('className={LINK_CLASS}')) {
          expect(src).toContain('const LINK_CLASS');
          const linkClassMatch = /const LINK_CLASS = '([^']+)'/.exec(src);
          const linkClass = linkClassMatch?.[1] ?? '';
          expect(linkClass).toContain('min-h-11');
          expect(linkClass).toContain('pointer-coarse:min-h-11');
          expect(linkClass).toContain('focus-visible:outline-hidden');
          expect(linkClass).toContain('focus-visible:ring-2');
          continue;
        }
        if (tag.includes('className={className}')) continue;
        expect(tag, `${file} Link mobile target`).toContain('min-h-11');
        expect(tag, `${file} Link coarse target`).toContain('pointer-coarse:min-h-11');
        expect(tag, `${file} Link forced-colors outline`).toContain('focus-visible:outline-hidden');
        expect(tag, `${file} Link focus ring`).toContain('focus-visible:ring-2');
      }
      for (const tag of findJsxTags(src, 'DomainDeepLink')) {
        expect(tag, `${file} DomainDeepLink mobile target`).toContain('min-h-11');
        expect(tag, `${file} DomainDeepLink coarse target`).toContain('pointer-coarse:min-h-11');
        expect(tag, `${file} DomainDeepLink forced-colors outline`).toContain('focus-visible:outline-hidden');
        expect(tag, `${file} DomainDeepLink focus ring`).toContain('focus-visible:ring-2');
      }
      for (const control of ['NativeSelect', 'Input', 'DateInput', 'AmountInput', 'DecimalInput']) {
        for (const tag of findJsxTags(src, control)) {
          expect(tag, `${file} ${control} mobile target`).toContain('min-h-11');
          expect(tag, `${file} ${control} coarse target`).toContain('pointer-coarse:min-h-11');
        }
      }
    });

    it(`${file} has no coworker chat control`, () => {
      const src = stripComments(read(file));
      expect(src).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)\b/i);
      expect(src).not.toMatch(/\bAsk\s+(Ly|Uy|Dy|My|Ty)\b/i);
    });
  }
});
