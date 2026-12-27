// SPDX-License-Identifier: AGPL-3.0-only
// Regression UI & static tests for strictly-VND useFormat().money callers under USD Global orgs (#11550, Refs #11184, #11177).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Tt58BooksView } from '@ludy/kernel-contract';
import { I18nProvider, OrgCurrencyProvider, useFormat } from '../src/i18n/provider.tsx';
import { activeLocale, setActiveLocale } from '../src/i18n/runtime.ts';
import { formatMoney } from '../src/lib/format.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children?: unknown; to?: string; [k: string]: unknown }) => (
    <a href={typeof to === 'string' ? to : '#'} {...rest}>
      {children as never}
    </a>
  ),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: testState.qc,
    client: { tt58: { exportBookXlsx: vi.fn() } },
    clientForOrg: () => ({}),
    orglessClient: {},
    getCurrentOrg: () => 'global-usd',
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

const { SignDepositConfigCard } = await import('../src/components/sign/sign-deposit-config-card.tsx');
const { SignCeremonyDepositCard } = await import('../src/components/sign/sign-ceremony-deposit-card.tsx');
const { Tt58BooksViewPanel } = await import('../src/components/tt58-books-panel.tsx');

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderInOrg(
  node: React.ReactElement,
  { locale = 'en', orgCurrency = 'USD' }: { locale?: 'vi' | 'en'; orgCurrency?: string } = {},
) {
  const prevLocale = activeLocale();
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={testState.qc}>
        <I18nProvider>
          <OrgCurrencyProvider currency={orgCurrency}>{node}</OrgCurrencyProvider>
        </I18nProvider>
      </QueryClientProvider>,
    );
  } finally {
    setActiveLocale(prevLocale);
  }
}

function findOneArgMoneyCalls(source: string): number[] {
  const lines: number[] = [];
  const re = /\bf\.money\(/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    let i = match.index + match[0].length;
    let depth = 1;
    let commas = 0;
    let inStr: string | null = null;
    let escaped = false;
    while (i < source.length && depth > 0) {
      const ch = source[i]!;
      if (inStr) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === inStr) inStr = null;
      } else {
        if (ch === "'" || ch === '"' || ch === '`') inStr = ch;
        else if (ch === '(' || ch === '[' || ch === '{') depth += 1;
        else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
        else if (ch === ',' && depth === 1) commas += 1;
      }
      i += 1;
    }
    if (depth === 0 && commas === 0) {
      lines.push(source.slice(0, match.index).split('\n').length);
    }
  }
  return lines;
}

function BookCurrencyProbe({ amount }: { amount: string }) {
  const f = useFormat();
  return <span data-testid="book-money">{f.money(amount)}</span>;
}

const sampleTt58View: Tt58BooksView = {
  legalEntityId: '00000000-0000-4000-8000-000000000001',
  entityName: 'Cong ty Sieu Nho',
  year: 2027,
  fiscalYearEndMonth: 12,
  period: { period: '2027', from: '2027-01-01', to: '2027-12-31' },
  draftPreview: true,
  watermark: 'DRAFT PREVIEW',
  active: true,
  reason: null,
  profile: {
    id: '00000000-0000-4000-8000-000000000002',
    effectiveFrom: '2027-01-01',
    enabled: true,
    vatMethod: 'deduction',
    citMethod: 'income',
    createdAt: '2027-01-01T00:00:00.000Z',
  },
  group: 1,
  applicableBooks: [
    {
      code: 'S1-DNSN',
      titleVi: 'So chi tiet doanh thu',
      titleEn: 'Sales revenue ledger',
      normalSide: 'credit',
      accountPrefixes: ['511'],
    },
  ],
  selectedBook: {
    code: 'S1-DNSN',
    titleVi: 'So chi tiet doanh thu',
    titleEn: 'Sales revenue ledger',
    normalSide: 'credit',
    accountPrefixes: ['511'],
    rows: [
      {
        entryId: '00000000-0000-4000-8000-000000000010',
        entryDate: '2027-03-10',
        reference: 'HD-001',
        description: 'Software service',
        accountCode: '5113',
        debit: '0',
        credit: '50000000',
        netAmount: '50000000',
        reversal: false,
      },
    ],
    totals: {
      rowCount: 1,
      totalDebit: '0',
      totalCredit: '50000000',
      netTotal: '50000000',
    },
  },
};

describe('Strictly-VND useFormat().money callers in USD Global orgs (#11550)', () => {
  it('renders SignDepositConfigCard frozen deposit amount in VND (never $) inside a USD Global org', () => {
    const html = renderInOrg(
      <SignDepositConfigCard
        slug="global-org"
        envelopeId="01900000-0000-7000-8000-000000000012"
        envelopeStatus="completed"
        sourceKind="standalone"
        canEditDraft={false}
        deposit={{
          id: '01900000-0000-7000-8000-000000000099',
          orgId: '01900000-0000-7000-8000-000000000001',
          envelopeId: '01900000-0000-7000-8000-000000000012',
          amountMode: 'fixed',
          amount: '500000',
          formulaFieldKey: null,
          depositPercent: null,
          currency: 'VND',
          memoToken: 'CK-ABC999',
          dueDays: 3,
          depositProfileId: '01900000-0000-7000-8000-000000000050',
          note: 'Deposit in VND',
          snapshotFrozenAt: '2026-11-24T10:00:00.000Z',
          snapshotBankCode: 'vcb',
          snapshotBankName: 'Vietcombank',
          snapshotAccountNumber: '0123456789',
          snapshotAccountHolder: 'CONG TY TNHH TEST',
          snapshotFinanceBankAccount: '1121',
          snapshotVietqrFileId: null,
          snapshotEmvcoPayload: null,
          signerNoticeAt: null,
          signerNoticeNote: null,
          signerProofFileId: null,
          signerProofFilename: null,
          signerProofSha256: null,
          createdBy: '01900000-0000-7000-8000-000000000002',
          updatedBy: '01900000-0000-7000-8000-000000000002',
          createdAt: '2026-11-24T09:00:00.000Z',
          updatedAt: '2026-11-24T10:00:00.000Z',
        }}
      />,
      { locale: 'en', orgCurrency: 'USD' },
    );

    const expectedVnd = formatMoney('500000', 'en', 'VND');
    expect(html).toContain(expectedVnd);
    expect(html).not.toContain('$500,000');
    expect(html).not.toContain('USD');
  });

  it('renders SignCeremonyDepositCard amount in VND (never $) inside a USD Global org', () => {
    const html = renderInOrg(
      <SignCeremonyDepositCard
        token="raw-public-token-placeholder"
        deposit={{
          amount: '500000',
          currency: 'VND',
          memoToken: 'CK-QRS456',
          dueDays: 5,
          note: 'Optional advance deposit',
          bankCode: 'vcb',
          bankName: 'Vietcombank',
          accountNumber: '0123456789',
          accountHolder: 'CONG TY TNHH TEST',
          hasQrPng: false,
          emvcoPayload: null,
          signerNoticeAt: null,
          signerNoticeNote: null,
          signerProofFilename: null,
          signerProofSha256: null,
        }}
      />,
      { locale: 'en', orgCurrency: 'USD' },
    );

    const expectedVnd = formatMoney('500000', 'en', 'VND');
    expect(html).toContain(expectedVnd);
    expect(html).not.toContain('$500,000');
    expect(html).not.toContain('USD');
  });

  it('renders Tt58BooksViewPanel Vietnam statutory book amounts in VND (never $) inside a USD Global org', () => {
    const html = renderInOrg(
      <Tt58BooksViewPanel data={sampleTt58View} legalEntityId={sampleTt58View.legalEntityId} />,
      { locale: 'en', orgCurrency: 'USD' },
    );

    const expectedVnd = formatMoney('50000000', 'en', 'VND');
    expect(html).toContain(expectedVnd);
    expect(html).not.toContain('$50,000,000');
    expect(html).not.toContain('USD');
  });

  it('keeps multi-currency Finance default useFormat().money() rendering in USD for a USD Global org', () => {
    const html = renderInOrg(<BookCurrencyProbe amount="1250.50" />, { locale: 'en', orgCurrency: 'USD' });
    expect(html).toContain(formatMoney('1250.50', 'en', 'USD'));
    expect(html).toContain('$1,250.50');
  });

  it('pins zero 1-argument f.money() calls across all strictly-VND screens', () => {
    const appSrc = resolve(import.meta.dirname, '..', 'src');
    const strictlyVndFiles = [
      'components/sign/sign-deposit-config-card.tsx',
      'components/sign/sign-ceremony-deposit-card.tsx',
      'components/sign/envelope-obligations-card.tsx',
      'components/sign/acceptance-liquidation-dialog.tsx',
      'components/bank-sign-deposit-line.tsx',
      // components/bank-payroll-line.tsx moved to org book currency in #12693 (Global Payroll parity).
      'components/hr-stage6c-panels.tsx',
      'components/tt58-books-panel.tsx',
      'components/tt58-statements-panel.tsx',
      'routes/fct.tsx',
      'routes/tax-calendar.tsx',
      'routes/household.tsx',
      'routes/household-calendar-card.tsx',
      'routes/form-01-tndn.tsx',
      'routes/vat.tsx',
      'routes/cit-estimate-card.tsx',
    ];
    for (const rel of strictlyVndFiles) {
      const source = readFileSync(resolve(appSrc, rel), 'utf8');
      const oneArgLines = findOneArgMoneyCalls(source);
      expect(oneArgLines, `${rel} must pass explicit currency on strictly-VND f.money() calls`).toEqual([]);
    }
  });
});
