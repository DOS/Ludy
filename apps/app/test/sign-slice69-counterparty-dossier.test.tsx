// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR tests for eSign Wave 16 Package BF / Slice 69 (#8285):
// - Counterparty contract dossier aggregation across lineage, installments, deposits, and renewals
// - Exact multi-currency Decimal rollups (VND + USD never mixed, signed negative credits handled honestly)
// - Filter & sort helpers (all / expiring / overdue_payment; activity / expiring_soon / overdue_exposure)
// - Formula-safe UTF-8 CSV export, XSS-escaped printable 1-page HTML dossier & safe window.open flow
// - Deterministic 3-line brief (100% AI-off), SignCounterpartyDossierPanel & SignCounterpartyLineagePanel SSR
// - VI/EN sign.counterpartyDossier i18n key & ICU parameter parity
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi as vitest } from 'vitest';
import type {
  SignCounterpartyGroup,
  SignCounterpartyLineageResult,
  SignInstallmentPortfolioItem,
  SignInstallmentPortfolioListResult,
  SignObligationRenewalListItem,
  SignRadarDepositItem,
  SignVaultAskResult,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  DOSSIER_CSV_UTF8_BOM,
  PRINT_MAX_CONTRACT_ROWS,
  PRINT_MAX_RECEIVABLE_ROWS,
  buildCounterpartyDossierCsv,
  buildCounterpartyDossierPrintHtml,
  buildCounterpartyDossiers,
  buildDeterministicCounterpartyBrief,
  counterpartyDossierCsvFilename,
  counterpartyDossierPrintFilename,
  diffDossierYmdDays,
  escapeDossierHtml,
  filterCounterpartyDossiers,
  formatCounterpartyBriefCopyText,
  formatCurrencyTotalsInline,
  formatDossierMoney,
  getTodayYmdVietnam,
  openPrintableCounterpartyDossier,
  parseVyBriefLines,
  sanitizeDossierCsvCell,
  sortCounterpartyDossiers,
  summarizeCounterpartyPortfolio,
  verifyScopedVyBrief,
} from '../src/lib/sign-counterparty-dossier.ts';

const aiState = vitest.hoisted(() => ({
  status: 'ready' as 'ready' | 'off' | 'budgetStop',
}));

const signApiState = vitest.hoisted(() => ({
  getCounterpartyLineage: vitest.fn(),
  listPortfolioInstallments: vitest.fn(),
  listRenewalEnvelopes: vitest.fn(),
  askVault: vitest.fn(),
}));

vitest.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const wrap =
    (tag: string) =>
    ({
      children,
      className,
      ...rest
    }: { children?: ReactNode | undefined; className?: string } & Record<string, unknown>) =>
      createElement(
        tag,
        {
          ...(className ? { className } : {}),
          ...(typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : {}),
        },
        children,
      );
  return {
    Dialog: ({ open = true, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-slot': 'dialog' }, children) : null,
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
  };
});

vitest.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({
    status: aiState.status,
    resetAt: null,
    percent: null,
  }),
}));

vitest.mock('../src/lib/api-base.ts', () => ({
  apiBase: () => 'http://localhost',
  apiUrl: (path: string) => path,
  rpcUrl: () => 'http://localhost/api/rpc',
}));

vitest.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'acme',
  };
});

vitest.mock('../src/lib/sign-api.ts', () => ({
  signApi: signApiState,
}));

const { SignCounterpartyLineagePanel } = await import(
  '../src/components/sign/sign-counterparty-lineage-panel.tsx'
);
const { SignCounterpartyDossierContent, SignCounterpartyDossierPanel } = await import(
  '../src/components/sign/sign-counterparty-dossier-panel.tsx'
);

const ID_ALPHA_MASTER = '01950000-0000-7000-8000-000000000201';
const ID_ALPHA_RENEWAL = '01950000-0000-7000-8000-000000000202';
const ID_ALPHA_USD = '01950000-0000-7000-8000-000000000203';
const ID_ALPHA_CREDIT = '01950000-0000-7000-8000-000000000204';
const ID_BETA_MASTER = '01950000-0000-7000-8000-000000000301';
const ID_GAMMA_MASTER = '01950000-0000-7000-8000-000000000401';

const TODAY_YMD = '2026-12-10';

const SAMPLE_GROUPS: readonly SignCounterpartyGroup[] = [
  {
    counterpartyKey: 'email:alpha@example.com',
    displayName: 'Cong ty Alpha',
    email: 'alpha@example.com',
    totalContracts: 4,
    activeCount: 3,
    expiringCount: 1,
    latestActivityAt: '2026-12-08T08:00:00.000Z',
    chains: [
      {
        rootEnvelopeId: ID_ALPHA_MASTER,
        nodes: [
          {
            id: ID_ALPHA_MASTER,
            title: 'Hop dong dich vu Alpha 2026',
            status: 'completed',
            sourceKind: 'standalone',
            parentEnvelopeId: null,
            relationshipKind: null,
            depth: 0,
            createdAt: '2026-01-05T08:00:00.000Z',
            completedAt: '2026-01-06T08:00:00.000Z',
            effectiveDate: '2026-01-06',
            expiryDate: '2026-12-20',
            contractValue: '100000000',
            currency: 'VND',
            obligationStatus: 'confirmed',
            sourceFileId: '01950000-0000-7000-8000-000000000901',
          },
          {
            id: ID_ALPHA_RENEWAL,
            title: 'Gia han dich vu Alpha 2027',
            status: 'completed',
            sourceKind: 'standalone',
            parentEnvelopeId: ID_ALPHA_MASTER,
            relationshipKind: 'renewal',
            depth: 1,
            createdAt: '2026-12-01T08:00:00.000Z',
            completedAt: '2026-12-02T08:00:00.000Z',
            effectiveDate: '2026-12-21',
            expiryDate: '2026-12-25',
            contractValue: '150000000',
            currency: 'VND',
            obligationStatus: 'confirmed',
            sourceFileId: '01950000-0000-7000-8000-000000000902',
          },
        ],
        latestTerms: {
          sourceEnvelopeId: ID_ALPHA_RENEWAL,
          sourceTitle: 'Gia han dich vu Alpha 2027',
          sourceStatus: 'completed',
          relationshipKind: 'renewal',
          effectiveDate: '2026-12-21',
          expiryDate: '2026-12-25',
          contractValue: '150000000',
          currency: 'VND',
          isExpiringSoon: true,
          isExpired: false,
        },
      },
      {
        rootEnvelopeId: ID_ALPHA_USD,
        nodes: [
          {
            id: ID_ALPHA_USD,
            title: 'Consulting SLA Alpha USD',
            status: 'completed',
            sourceKind: 'standalone',
            parentEnvelopeId: null,
            relationshipKind: null,
            depth: 0,
            createdAt: '2026-06-01T08:00:00.000Z',
            completedAt: '2026-06-02T08:00:00.000Z',
            effectiveDate: '2026-06-02',
            expiryDate: '2027-06-01',
            contractValue: '1000.10',
            currency: 'USD',
            obligationStatus: 'confirmed',
            sourceFileId: '01950000-0000-7000-8000-000000000903',
          },
        ],
        latestTerms: {
          sourceEnvelopeId: ID_ALPHA_USD,
          sourceTitle: 'Consulting SLA Alpha USD',
          sourceStatus: 'completed',
          relationshipKind: null,
          effectiveDate: '2026-06-02',
          expiryDate: '2027-06-01',
          contractValue: '1000.10',
          currency: 'USD',
          isExpiringSoon: false,
          isExpired: false,
        },
      },
      {
        rootEnvelopeId: ID_ALPHA_CREDIT,
        nodes: [
          {
            id: ID_ALPHA_CREDIT,
            title: 'Phu luc giam tru cong no Alpha',
            status: 'completed',
            sourceKind: 'standalone',
            parentEnvelopeId: null,
            relationshipKind: 'addendum',
            depth: 0,
            createdAt: '2026-12-08T08:00:00.000Z',
            completedAt: '2026-12-08T08:00:00.000Z',
            effectiveDate: '2026-12-08',
            expiryDate: '2027-06-01',
            contractValue: '-25000000',
            currency: 'VND',
            obligationStatus: 'confirmed',
            sourceFileId: null,
          },
        ],
        latestTerms: {
          sourceEnvelopeId: ID_ALPHA_CREDIT,
          sourceTitle: 'Phu luc giam tru cong no Alpha',
          sourceStatus: 'completed',
          relationshipKind: 'addendum',
          effectiveDate: '2026-12-08',
          expiryDate: '2027-06-01',
          contractValue: '-25000000',
          currency: 'VND',
          isExpiringSoon: false,
          isExpired: false,
        },
      },
    ],
  },
  {
    counterpartyKey: 'email:beta@example.com',
    displayName: 'Cong ty Beta',
    email: 'beta@example.com',
    totalContracts: 1,
    activeCount: 1,
    expiringCount: 0,
    latestActivityAt: '2026-12-09T08:00:00.000Z',
    chains: [
      {
        rootEnvelopeId: ID_BETA_MASTER,
        nodes: [
          {
            id: ID_BETA_MASTER,
            title: 'Hop dong phan mem Beta',
            status: 'completed',
            sourceKind: 'standalone',
            parentEnvelopeId: null,
            relationshipKind: null,
            depth: 0,
            createdAt: '2026-03-01T08:00:00.000Z',
            completedAt: '2026-03-02T08:00:00.000Z',
            effectiveDate: '2026-03-02',
            expiryDate: '2027-09-01',
            contractValue: '80000000',
            currency: 'VND',
            obligationStatus: 'confirmed',
            sourceFileId: null,
          },
        ],
        latestTerms: {
          sourceEnvelopeId: ID_BETA_MASTER,
          sourceTitle: 'Hop dong phan mem Beta',
          sourceStatus: 'completed',
          relationshipKind: null,
          effectiveDate: '2026-03-02',
          expiryDate: '2027-09-01',
          contractValue: '80000000',
          currency: 'VND',
          isExpiringSoon: false,
          isExpired: false,
        },
      },
    ],
  },
  {
    counterpartyKey: 'email:gamma@example.com',
    displayName: 'Cong ty Gamma',
    email: 'gamma@example.com',
    totalContracts: 1,
    activeCount: 0,
    expiringCount: 0,
    latestActivityAt: '2026-11-01T08:00:00.000Z',
    chains: [
      {
        rootEnvelopeId: ID_GAMMA_MASTER,
        nodes: [
          {
            id: ID_GAMMA_MASTER,
            title: 'Hop dong thue van phong Gamma',
            status: 'expired',
            sourceKind: 'standalone',
            parentEnvelopeId: null,
            relationshipKind: null,
            depth: 0,
            createdAt: '2025-11-01T08:00:00.000Z',
            completedAt: '2025-11-02T08:00:00.000Z',
            effectiveDate: '2025-11-02',
            expiryDate: '2026-12-01',
            contractValue: '60000000',
            currency: 'VND',
            obligationStatus: 'confirmed',
            sourceFileId: null,
          },
        ],
        latestTerms: {
          sourceEnvelopeId: ID_GAMMA_MASTER,
          sourceTitle: 'Hop dong thue van phong Gamma',
          sourceStatus: 'expired',
          relationshipKind: null,
          effectiveDate: '2025-11-02',
          expiryDate: '2026-12-01',
          contractValue: '60000000',
          currency: 'VND',
          isExpiringSoon: false,
          isExpired: true,
        },
      },
    ],
  },
];

const SAMPLE_INSTALLMENTS: readonly SignInstallmentPortfolioItem[] = [
  {
    id: '01950000-0000-7000-8000-000000001001',
    envelopeId: ID_ALPHA_RENEWAL,
    envelopeTitle: 'Gia han dich vu Alpha 2027',
    envelopeStatus: 'completed',
    seq: 1,
    label: 'Dot 1 - Dat coc',
    amount: '30000000',
    currency: 'VND',
    percent: '20',
    dueDate: '2026-12-05', // 5 days overdue
    dueTrigger: null,
    paymentCode: 'CK-ALPHA01',
    status: 'pending',
    bucket: 'overdue',
    paidAt: null,
    paidNote: null,
    autoRemindEnabled: true,
    lastRemindedAt: null,
    reminderCount: 1,
    signerName: 'Cong ty Alpha',
    signerEmail: 'alpha@example.com',
  },
  {
    id: '01950000-0000-7000-8000-000000001002',
    envelopeId: ID_ALPHA_RENEWAL,
    envelopeTitle: 'Gia han dich vu Alpha 2027',
    envelopeStatus: 'completed',
    seq: 2,
    label: 'Dot 2 - Nghiem thu',
    amount: '20000000',
    currency: 'VND',
    percent: '15',
    dueDate: '2026-12-15', // due soon
    dueTrigger: null,
    paymentCode: 'CK-ALPHA02',
    status: 'pending',
    bucket: 'due_soon',
    paidAt: null,
    paidNote: null,
    autoRemindEnabled: false,
    lastRemindedAt: null,
    reminderCount: 0,
    signerName: 'Cong ty Alpha',
    signerEmail: 'alpha@example.com',
  },
  {
    id: '01950000-0000-7000-8000-000000001003',
    envelopeId: ID_ALPHA_MASTER,
    envelopeTitle: 'Hop dong dich vu Alpha 2026',
    envelopeStatus: 'completed',
    seq: 1,
    label: 'Thanh toan 2026',
    amount: '100000000',
    currency: 'VND',
    percent: '100',
    dueDate: '2026-01-15',
    dueTrigger: null,
    paymentCode: 'CK-ALPHA00',
    status: 'paid',
    bucket: 'paid',
    paidAt: '2026-01-12T08:00:00.000Z',
    paidNote: 'Da thu',
    autoRemindEnabled: false,
    lastRemindedAt: null,
    reminderCount: 0,
    signerName: 'Cong ty Alpha',
    signerEmail: 'alpha@example.com',
  },
  {
    // Matched via normalized email fallback (different envelopeId not in chain)
    id: '01950000-0000-7000-8000-000000001004',
    envelopeId: '01950000-0000-7000-8000-000000009999',
    envelopeTitle: 'Phu luc phan mem Beta',
    envelopeStatus: 'completed',
    seq: 1,
    label: 'Dot 1 Beta',
    amount: '12000000',
    currency: 'VND',
    percent: '15',
    dueDate: '2026-12-01', // 9 days overdue
    dueTrigger: null,
    paymentCode: 'CK-BETA01',
    status: 'pending',
    bucket: 'overdue',
    paidAt: null,
    paidNote: null,
    autoRemindEnabled: false,
    lastRemindedAt: null,
    reminderCount: 2,
    signerName: 'Nguoi dai dien Beta',
    signerEmail: '  BETA@EXAMPLE.COM ',
  },
];

const SAMPLE_DEPOSITS: readonly SignRadarDepositItem[] = [
  {
    // Duplicate of CK-ALPHA01 installment -> must be deduplicated
    envelopeId: ID_ALPHA_RENEWAL,
    title: 'Gia han dich vu Alpha 2027',
    amount: '30000000',
    currency: 'VND',
    memoToken: 'ck-alpha01',
    dueDays: 5,
    dueDate: '2026-12-05',
    daysUntilDue: -5,
    completedAt: '2026-12-02T08:00:00.000Z',
    signerNoticeAt: null,
    signerName: 'Cong ty Alpha',
  },
  {
    // Distinct USD deposit for Alpha -> must remain strictly separate from VND
    envelopeId: ID_ALPHA_USD,
    title: 'Consulting SLA Alpha USD',
    amount: '250.20',
    currency: 'USD',
    memoToken: 'CK-ALPHAUSD1',
    dueDays: 7,
    dueDate: '2026-12-04', // 6 days overdue
    daysUntilDue: -6,
    completedAt: '2026-06-02T08:00:00.000Z',
    signerNoticeAt: null,
    signerName: 'Cong ty Alpha',
  },
];

afterEach(() => {
  aiState.status = 'ready';
  vitest.restoreAllMocks();
});

describe('sign-counterparty-dossier engine (#8285)', () => {
  it('computes currency-separated Decimal rollups with signed negative credits and deduplicates deposits', () => {
    const dossiers = buildCounterpartyDossiers({
      groups: SAMPLE_GROUPS,
      installments: SAMPLE_INSTALLMENTS,
      deposits: SAMPLE_DEPOSITS,
      todayYmd: TODAY_YMD,
    });

    expect(dossiers).toHaveLength(3);
    const alpha = dossiers.find((d) => d.counterpartyKey === 'email:alpha@example.com')!;
    expect(alpha).toBeDefined();

    // Contract values: 150,000,000 + (-25,000,000) = 125,000,000 VND; 1,000.10 USD kept strictly separate
    expect(alpha.contractValuesByCurrency.map((c) => [c.currency, c.total])).toEqual([
      ['VND', '125000000'],
      ['USD', '1000.10'],
    ]);

    // Outstanding VietQR: VND = 30,000,000 (overdue) + 20,000,000 (due soon) = 50,000,000 (duplicate deposit skipped); USD = 250.20
    expect(alpha.outstandingReceivablesByCurrency.map((c) => [c.currency, c.total])).toEqual([
      ['VND', '50000000'],
      ['USD', '250.20'],
    ]);

    // Overdue VietQR: VND = 30,000,000; USD = 250.20
    expect(alpha.overdueReceivablesByCurrency.map((c) => [c.currency, c.total])).toEqual([
      ['VND', '30000000'],
      ['USD', '250.20'],
    ]);
    expect(alpha.overdueItemCount).toBe(2);
    expect(alpha.maxDaysOverdue).toBe(6);

    // Paid VietQR: 100,000,000 VND
    expect(alpha.paidReceivablesByCurrency.map((c) => [c.currency, c.total])).toEqual([
      ['VND', '100000000'],
    ]);

    // Beta matched installment via normalized email fallback
    const beta = dossiers.find((d) => d.counterpartyKey === 'email:beta@example.com')!;
    expect(beta.overdueItemCount).toBe(1);
    expect(beta.maxDaysOverdue).toBe(9);
    expect(beta.overdueReceivablesByCurrency.map((c) => [c.currency, c.total])).toEqual([
      ['VND', '12000000'],
    ]);

    // Portfolio summary aggregates across counterparties while preserving currency separation
    const portfolio = summarizeCounterpartyPortfolio(dossiers);
    expect(portfolio.totalCounterparties).toBe(3);
    expect(portfolio.expiringCounterparties).toBe(1); // Alpha expiring soon; Gamma is already expired
    expect(portfolio.overduePaymentCounterparties).toBe(2); // Alpha + Beta
    expect(portfolio.contractValuesByCurrency.map((c) => [c.currency, c.total])).toEqual([
      ['VND', '265000000'],
      ['USD', '1000.10'],
    ]);
    expect(portfolio.overdueReceivablesByCurrency.map((c) => [c.currency, c.total])).toEqual([
      ['VND', '42000000'],
      ['USD', '250.20'],
    ]);
  });

  it('preserves Decimal precision (0.10 + 0.20 = 0.30, 18-digit VND, negative credit balance)', () => {
    const precisionGroup: SignCounterpartyGroup = {
      counterpartyKey: 'email:precision@example.com',
      displayName: 'Precision Co',
      email: 'precision@example.com',
      totalContracts: 2,
      activeCount: 2,
      expiringCount: 0,
      latestActivityAt: '2026-12-10T00:00:00.000Z',
      chains: [
        {
          rootEnvelopeId: '01950000-0000-7000-8000-000000000501',
          nodes: [
            {
              id: '01950000-0000-7000-8000-000000000501',
              title: 'Large VND Contract',
              status: 'completed',
              sourceKind: 'standalone',
              parentEnvelopeId: null,
              relationshipKind: null,
              depth: 0,
              createdAt: '2026-12-01T00:00:00.000Z',
              completedAt: '2026-12-01T00:00:00.000Z',
              effectiveDate: '2026-12-01',
              expiryDate: null,
              contractValue: '100000000000000001',
              currency: 'VND',
              obligationStatus: 'confirmed',
              sourceFileId: null,
            },
          ],
          latestTerms: {
            sourceEnvelopeId: '01950000-0000-7000-8000-000000000501',
            sourceTitle: 'Large VND Contract',
            sourceStatus: 'completed',
            relationshipKind: null,
            effectiveDate: '2026-12-01',
            expiryDate: null,
            contractValue: '100000000000000001',
            currency: 'VND',
            isExpiringSoon: false,
            isExpired: false,
          },
        },
        {
          rootEnvelopeId: '01950000-0000-7000-8000-000000000502',
          nodes: [
            {
              id: '01950000-0000-7000-8000-000000000502',
              title: 'USD Retainer A',
              status: 'completed',
              sourceKind: 'standalone',
              parentEnvelopeId: null,
              relationshipKind: null,
              depth: 0,
              createdAt: '2026-12-02T00:00:00.000Z',
              completedAt: '2026-12-02T00:00:00.000Z',
              effectiveDate: '2026-12-02',
              expiryDate: null,
              contractValue: '0.10',
              currency: 'USD',
              obligationStatus: 'confirmed',
              sourceFileId: null,
            },
          ],
          latestTerms: {
            sourceEnvelopeId: '01950000-0000-7000-8000-000000000502',
            sourceTitle: 'USD Retainer A',
            sourceStatus: 'completed',
            relationshipKind: null,
            effectiveDate: '2026-12-02',
            expiryDate: null,
            contractValue: '0.10',
            currency: 'USD',
            isExpiringSoon: false,
            isExpired: false,
          },
        },
        {
          rootEnvelopeId: '01950000-0000-7000-8000-000000000503',
          nodes: [
            {
              id: '01950000-0000-7000-8000-000000000503',
              title: 'USD Retainer B',
              status: 'completed',
              sourceKind: 'standalone',
              parentEnvelopeId: null,
              relationshipKind: null,
              depth: 0,
              createdAt: '2026-12-03T00:00:00.000Z',
              completedAt: '2026-12-03T00:00:00.000Z',
              effectiveDate: '2026-12-03',
              expiryDate: null,
              contractValue: '0.20',
              currency: 'USD',
              obligationStatus: 'confirmed',
              sourceFileId: null,
            },
          ],
          latestTerms: {
            sourceEnvelopeId: '01950000-0000-7000-8000-000000000503',
            sourceTitle: 'USD Retainer B',
            sourceStatus: 'completed',
            relationshipKind: null,
            effectiveDate: '2026-12-03',
            expiryDate: null,
            contractValue: '0.20',
            currency: 'USD',
            isExpiringSoon: false,
            isExpired: false,
          },
        },
        {
          rootEnvelopeId: '01950000-0000-7000-8000-000000000504',
          nodes: [
            {
              id: '01950000-0000-7000-8000-000000000504',
              title: 'EUR Credit Note',
              status: 'completed',
              sourceKind: 'standalone',
              parentEnvelopeId: null,
              relationshipKind: 'addendum',
              depth: 0,
              createdAt: '2026-12-04T00:00:00.000Z',
              completedAt: '2026-12-04T00:00:00.000Z',
              effectiveDate: '2026-12-04',
              expiryDate: null,
              contractValue: '-125.50',
              currency: 'EUR',
              obligationStatus: 'confirmed',
              sourceFileId: null,
            },
          ],
          latestTerms: {
            sourceEnvelopeId: '01950000-0000-7000-8000-000000000504',
            sourceTitle: 'EUR Credit Note',
            sourceStatus: 'completed',
            relationshipKind: 'addendum',
            effectiveDate: '2026-12-04',
            expiryDate: null,
            contractValue: '-125.50',
            currency: 'EUR',
            isExpiringSoon: false,
            isExpired: false,
          },
        },
      ],
    };

    const [dossier] = buildCounterpartyDossiers({
      groups: [precisionGroup],
      todayYmd: TODAY_YMD,
    });
    expect(dossier!.contractValuesByCurrency.map((c) => [c.currency, c.total])).toEqual([
      ['VND', '100000000000000001'],
      ['EUR', '-125.50'],
      ['USD', '0.30'],
    ]);
    expect(formatDossierMoney('-125.50', 'EUR', 'en')).toBe('-125.50 EUR');
    expect(formatDossierMoney('-2500000', 'VND', 'vi')).toBe('-2.500.000 VND');
    expect(formatDossierMoney('-0', 'VND', 'vi')).toBe('0 VND');
    expect(formatCurrencyTotalsInline(dossier!.contractValuesByCurrency, 'en')).toBe(
      '100,000,000,000,000,001 VND | -125.50 EUR | 0.30 USD',
    );
    expect(diffDossierYmdDays('2026-02-30', TODAY_YMD)).toBeNull();
    expect(getTodayYmdVietnam(new Date('2026-12-09T18:30:00.000Z'))).toBe('2026-12-10');
  });

  it('filters and sorts counterparties accurately across activity, expiring_soon, and overdue_exposure', () => {
    const renewalItems: readonly SignObligationRenewalListItem[] = [
      {
        envelope: {
          id: ID_ALPHA_RENEWAL,
          title: 'Gia han dich vu Alpha 2027',
          status: 'completed',
          routingMode: 'parallel',
          sourceKind: 'standalone',
          sourceId: null,
          sourceFileId: null,
          inspectStatus: 'passed',
          sealStatus: 'sealed',
          certificateCode: 'CERT-1',
          pageCount: 2,
          expiresAt: null,
          sentAt: null,
          completedAt: '2026-12-02T08:00:00.000Z',
          voidedAt: null,
          expiredAt: null,
          version: 1,
          createdBy: '01950000-0000-7000-8000-000000000001',
          createdAt: '2026-12-01T08:00:00.000Z',
          updatedAt: '2026-12-02T08:00:00.000Z',
          signerSummary: { total: 1, signed: 1, waitingForMe: false },
        },
        obligation: {
          id: '01950000-0000-7000-8000-000000008001',
          orgId: '01950000-0000-7000-8000-000000000010',
          envelopeId: ID_ALPHA_RENEWAL,
          status: 'confirmed',
          effectiveDate: '2026-12-21',
          expiryDate: '2026-12-25',
          renewalNoticeDays: 15,
          autoRenew: false,
          contractValue: '150000000',
          currency: 'VND',
          counterpartyName: 'Cong ty Alpha',
          obligations: [],
          proposal: null,
          promptVersion: null,
          confirmedAt: '2026-12-02T08:00:00.000Z',
          confirmedBy: null,
          createdBy: null,
          createdAt: '2026-12-02T08:00:00.000Z',
          updatedAt: '2026-12-02T08:00:00.000Z',
        },
        renewalNoticeDate: '2026-12-10',
        daysUntilNotice: 0,
        daysUntilExpiry: 15,
        pendingObligationCount: 2,
        overdueObligationCount: 1,
        nextObligationDueDate: '2026-12-15',
      },
    ];

    const dossiers = buildCounterpartyDossiers({
      groups: SAMPLE_GROUPS,
      installments: SAMPLE_INSTALLMENTS,
      deposits: SAMPLE_DEPOSITS,
      renewalItems,
      todayYmd: TODAY_YMD,
    });

    expect(filterCounterpartyDossiers(dossiers, 'all')).toHaveLength(3);
    // Already-expired Gamma must not be grouped under "Expiring soon"
    expect(
      filterCounterpartyDossiers(dossiers, 'expiring').map((d) => d.counterpartyKey),
    ).toEqual(['email:alpha@example.com']);
    expect(
      filterCounterpartyDossiers(dossiers, 'overdue_payment').map((d) => d.counterpartyKey),
    ).toEqual(['email:alpha@example.com', 'email:beta@example.com']);

    expect(
      sortCounterpartyDossiers(dossiers, 'activity').map((d) => d.counterpartyKey),
    ).toEqual(['email:beta@example.com', 'email:alpha@example.com', 'email:gamma@example.com']);

    // Alpha is expiring soon (15d), Beta has future expiry (2027-09-01), Gamma is already expired
    expect(
      sortCounterpartyDossiers(dossiers, 'expiring_soon').map((d) => d.counterpartyKey),
    ).toEqual(['email:alpha@example.com', 'email:beta@example.com', 'email:gamma@example.com']);

    // Beta has maxDaysOverdue=9 > Alpha maxDaysOverdue=6 > Gamma 0
    expect(
      sortCounterpartyDossiers(dossiers, 'overdue_exposure').map((d) => d.counterpartyKey),
    ).toEqual(['email:beta@example.com', 'email:alpha@example.com', 'email:gamma@example.com']);
  });

  it('prevents cross-partner attribution, handles reported_paid deposits, preserves paid on voided envelopes, and guards closed chains', () => {
    const terminatedGroup: SignCounterpartyGroup = {
      counterpartyKey: 'email:terminated@example.com',
      displayName: 'Cong ty Alpha', // Same name as Alpha, different email!
      email: 'terminated@example.com',
      totalContracts: 1,
      activeCount: 0,
      expiringCount: 1, // Stale count should be overridden by closed/terminated chain check
      latestActivityAt: '2026-12-09T00:00:00.000Z',
      chains: [
        {
          rootEnvelopeId: '01950000-0000-7000-8000-000000000701',
          nodes: [
            {
              id: '01950000-0000-7000-8000-000000000701',
              title: 'Bien ban thanh ly Alpha',
              status: 'completed',
              sourceKind: 'standalone',
              parentEnvelopeId: null,
              relationshipKind: 'termination',
              depth: 0,
              createdAt: '2026-12-01T00:00:00.000Z',
              completedAt: '2026-12-02T00:00:00.000Z',
              effectiveDate: '2026-12-02',
              expiryDate: '2026-12-15',
              contractValue: '50000000',
              currency: 'VND',
              obligationStatus: 'confirmed',
              sourceFileId: null,
            },
          ],
          latestTerms: {
            sourceEnvelopeId: '01950000-0000-7000-8000-000000000701',
            sourceTitle: 'Bien ban thanh ly Alpha',
            sourceStatus: 'completed',
            relationshipKind: 'termination',
            effectiveDate: '2026-12-02',
            expiryDate: '2026-12-15',
            contractValue: '50000000',
            currency: 'VND',
            isExpiringSoon: true,
            isExpired: false,
          },
        },
      ],
    };

    const crossPartnerInstallments: readonly SignInstallmentPortfolioItem[] = [
      {
        // Different email with same display name -> MUST NOT attach to Alpha even when searching for Alpha only
        id: '01950000-0000-7000-8000-000000002001',
        envelopeId: '01950000-0000-7000-8000-000000009888',
        envelopeTitle: 'Other Partner Contract',
        envelopeStatus: 'completed',
        seq: 1,
        label: 'Dot 1 Other',
        amount: '99000000',
        currency: 'VND',
        percent: '50',
        dueDate: '2026-12-01',
        dueTrigger: null,
        paymentCode: 'CK-OTHER1',
        status: 'pending',
        bucket: 'overdue',
        paidAt: null,
        paidNote: null,
        autoRemindEnabled: false,
        lastRemindedAt: null,
        reminderCount: 0,
        signerName: 'Cong ty Alpha',
        signerEmail: 'other-alpha@example.com',
      },
      {
        // Paid installment on voided envelope -> MUST be retained in collected totals
        id: '01950000-0000-7000-8000-000000002002',
        envelopeId: ID_ALPHA_MASTER,
        envelopeTitle: 'Hop dong bi huy sau khi thu dot 1',
        envelopeStatus: 'voided',
        seq: 1,
        label: 'Dot 1 da thu',
        amount: '15000000',
        currency: 'VND',
        percent: '10',
        dueDate: '2026-05-01',
        dueTrigger: null,
        paymentCode: 'CK-VOID-PAID',
        status: 'paid',
        bucket: 'paid',
        paidAt: '2026-05-01T08:00:00.000Z',
        paidNote: 'Da thu',
        autoRemindEnabled: false,
        lastRemindedAt: null,
        reminderCount: 0,
        signerName: 'Cong ty Alpha',
        signerEmail: 'alpha@example.com',
      },
      {
        // Unpaid installment on voided envelope -> MUST be excluded
        id: '01950000-0000-7000-8000-000000002003',
        envelopeId: ID_ALPHA_MASTER,
        envelopeTitle: 'Hop dong bi huy sau khi thu dot 1',
        envelopeStatus: 'voided',
        seq: 2,
        label: 'Dot 2 chua thu',
        amount: '45000000',
        currency: 'VND',
        percent: '30',
        dueDate: '2026-12-01',
        dueTrigger: null,
        paymentCode: 'CK-VOID-OPEN',
        status: 'pending',
        bucket: 'overdue',
        paidAt: null,
        paidNote: null,
        autoRemindEnabled: false,
        lastRemindedAt: null,
        reminderCount: 0,
        signerName: 'Cong ty Alpha',
        signerEmail: 'alpha@example.com',
      },
      {
        // Same signerEmail on an envelope OUTSIDE Alpha's loaded chains -> MUST NOT attach when allowIdentityFallback is false
        id: '01950000-0000-7000-8000-000000002004',
        envelopeId: '01950000-0000-7000-8000-000000009666',
        envelopeTitle: 'Other Chain Addendum Signed By Alpha Contact',
        envelopeStatus: 'completed',
        seq: 1,
        label: 'Dot 1 Cross-Chain',
        amount: '88000000',
        currency: 'VND',
        percent: '40',
        dueDate: '2026-12-01',
        dueTrigger: null,
        paymentCode: 'CK-CROSS-CHAIN',
        status: 'pending',
        bucket: 'overdue',
        paidAt: null,
        paidNote: null,
        autoRemindEnabled: false,
        lastRemindedAt: null,
        reminderCount: 0,
        signerName: 'Cong ty Alpha',
        signerEmail: 'alpha@example.com',
      },
    ];

    const depositsWithReported: readonly SignRadarDepositItem[] = [
      {
        // Deposit with signerNoticeAt -> reported_paid (outstanding, NOT overdue)
        envelopeId: ID_ALPHA_RENEWAL,
        title: 'Gia han dich vu Alpha 2027',
        amount: '10000000',
        currency: 'VND',
        memoToken: 'CK-REPORTED-1',
        dueDays: 5,
        dueDate: '2026-12-01',
        daysUntilDue: -9,
        completedAt: '2026-12-02T08:00:00.000Z',
        signerNoticeAt: '2026-12-03T10:00:00.000Z',
        signerName: 'Cong ty Alpha',
      },
      {
        // Unmatched deposit by name when allowIdentityFallback is false -> MUST NOT attach
        envelopeId: '01950000-0000-7000-8000-000000009777',
        title: 'Other Alpha Deposit',
        amount: '77000000',
        currency: 'VND',
        memoToken: 'CK-NAME-LEAK',
        dueDays: 5,
        dueDate: '2026-12-01',
        daysUntilDue: -9,
        completedAt: '2026-12-02T08:00:00.000Z',
        signerNoticeAt: null,
        signerName: 'Cong ty Alpha',
      },
    ];

    const [alphaFiltered] = buildCounterpartyDossiers({
      groups: [SAMPLE_GROUPS[0]!],
      installments: crossPartnerInstallments,
      deposits: depositsWithReported,
      todayYmd: TODAY_YMD,
      allowIdentityFallback: false,
      receivablesState: 'ready',
    });

    // Neither CK-OTHER1 (mismatched email) nor CK-NAME-LEAK (name fallback disabled) nor CK-VOID-OPEN leaked in
    expect(alphaFiltered!.overdueItemCount).toBe(0);
    expect(alphaFiltered!.reportedPaidCount).toBe(1);
    expect(alphaFiltered!.reportedPaidReceivablesByCurrency.map((c) => [c.currency, c.total])).toEqual([
      ['VND', '10000000'],
    ]);
    expect(alphaFiltered!.outstandingReceivablesByCurrency.map((c) => [c.currency, c.total])).toEqual([
      ['VND', '10000000'],
    ]);
    expect(alphaFiltered!.paidReceivablesByCurrency.map((c) => [c.currency, c.total])).toEqual([
      ['VND', '15000000'],
    ]);

    const [terminated] = buildCounterpartyDossiers({
      groups: [terminatedGroup],
      todayYmd: TODAY_YMD,
      receivablesState: 'ready',
    });
    expect(terminated!.expiringCount).toBe(0);
    expect(terminated!.expiredCount).toBe(0);
    expect(terminated!.nearestExpiryDate).toBeNull();
  });

  it('maintains strict weak ordering for multi-currency overdue_exposure sort and validates scoped Vy briefs', () => {
    const makeOverdueDossier = (key: string, name: string, amount: string, currency: string) => {
      const envId = `01950000-0000-7000-8000-00000000${key.slice(-4)}`;
      const group: SignCounterpartyGroup = {
        counterpartyKey: key,
        displayName: name,
        email: `${name.toLowerCase()}@example.com`,
        totalContracts: 1,
        activeCount: 1,
        expiringCount: 0,
        latestActivityAt: '2026-12-05T00:00:00.000Z',
        chains: [
          {
            rootEnvelopeId: envId,
            nodes: [
              {
                id: envId,
                title: `Contract ${name}`,
                status: 'completed',
                sourceKind: 'standalone',
                parentEnvelopeId: null,
                relationshipKind: null,
                depth: 0,
                createdAt: '2026-12-01T00:00:00.000Z',
                completedAt: '2026-12-02T00:00:00.000Z',
                effectiveDate: '2026-12-02',
                expiryDate: null,
                contractValue: amount,
                currency,
                obligationStatus: 'confirmed',
                sourceFileId: null,
              },
            ],
            latestTerms: {
              sourceEnvelopeId: envId,
              sourceTitle: `Contract ${name}`,
              sourceStatus: 'completed',
              relationshipKind: null,
              effectiveDate: '2026-12-02',
              expiryDate: null,
              contractValue: amount,
              currency,
              isExpiringSoon: false,
              isExpired: false,
            },
          },
        ],
      };
      const installment: SignInstallmentPortfolioItem = {
        id: `01950000-0000-7000-8000-10000000${key.slice(-4)}`,
        envelopeId: envId,
        envelopeTitle: `Contract ${name}`,
        envelopeStatus: 'completed',
        seq: 1,
        label: 'Dot 1',
        amount,
        currency,
        percent: '100',
        dueDate: '2026-12-01', // Same 9 days overdue across all 3
        dueTrigger: null,
        paymentCode: `CK-${key.slice(-4)}`,
        status: 'pending',
        bucket: 'overdue',
        paidAt: null,
        paidNote: null,
        autoRemindEnabled: false,
        lastRemindedAt: null,
        reminderCount: 0,
        signerName: name,
        signerEmail: `${name.toLowerCase()}@example.com`,
      };
      return { group, installment };
    };

    const p1 = makeOverdueDossier('email:0001', 'PartnerA', '10000000', 'VND');
    const p2 = makeOverdueDossier('email:0002', 'PartnerB', '500.00', 'USD');
    const p3 = makeOverdueDossier('email:0003', 'PartnerC', '50000000', 'VND');

    const dossiers = buildCounterpartyDossiers({
      groups: [p1.group, p2.group, p3.group],
      installments: [p1.installment, p2.installment, p3.installment],
      todayYmd: TODAY_YMD,
    });

    // Strict weak ordering: VND grouped before USD; within VND, 50M before 10M regardless of input order
    const forward = sortCounterpartyDossiers(dossiers, 'overdue_exposure').map((d) => d.displayName);
    const reversed = sortCounterpartyDossiers([...dossiers].reverse(), 'overdue_exposure').map(
      (d) => d.displayName,
    );
    expect(forward).toEqual(['PartnerC', 'PartnerA', 'PartnerB']);
    expect(reversed).toEqual(['PartnerC', 'PartnerA', 'PartnerB']);

    // parseVyBriefLines preserves leading numbers and splits single-line server-normalized responses
    expect(
      parseVyBriefLines('1. 150.000.000 VND dang hieu luc\n- 250.20 USD qua han\n125.000.000 VND tong gia tri'),
    ).toEqual([
      '150.000.000 VND dang hieu luc',
      '250.20 USD qua han',
      '125.000.000 VND tong gia tri',
    ]);
    expect(
      parseVyBriefLines(
        '1) 150.000.000 VND dang hieu luc. 2) Gia han truoc 25/12/2026. 3) Can doi soat 2 khoan.',
      ),
    ).toEqual([
      '150.000.000 VND dang hieu luc.',
      'Gia han truoc 25/12/2026.',
      'Can doi soat 2 khoan.',
    ]);

    // verifyScopedVyBrief accepts strictly in-scope citations/items and rejects out-of-scope leaks
    const scopedIds = new Set([ID_ALPHA_MASTER, ID_ALPHA_RENEWAL]);
    const validRes: SignVaultAskResult = {
      ai: 'used',
      items: [
        {
          envelopeId: ID_ALPHA_RENEWAL,
          title: 'Gia han dich vu Alpha 2027',
          status: 'completed',
          sourceKind: 'standalone',
          pageCount: 2,
          completedAt: '2026-12-02T08:00:00.000Z',
          updatedAt: '2026-12-02T08:00:00.000Z',
          counterpartyName: 'Cong ty Alpha',
          effectiveDate: '2026-12-21',
          expiryDate: '2026-12-25',
          renewalNoticeDays: 15,
          autoRenew: false,
          contractValue: '150000000',
          currency: 'VND',
          score: 10,
          snippets: [],
        },
      ],
      summary: {
        answer: '- 150.000.000 VND dang hieu luc',
        proposedByAi: true,
        citations: [
          {
            envelopeId: ID_ALPHA_RENEWAL,
            envelopeTitle: 'Gia han dich vu Alpha 2027',
            pageNumber: 1,
            quoteExcerpt: '150.000.000 VND',
          },
        ],
      },
    };
    expect(verifyScopedVyBrief(validRes, scopedIds)).toEqual({
      status: 'ok',
      lines: ['150.000.000 VND dang hieu luc'],
    });

    const leakedRes: SignVaultAskResult = {
      ...validRes,
      items: [
        ...validRes.items,
        {
          ...validRes.items[0]!,
          envelopeId: ID_BETA_MASTER,
          title: 'Hop dong phan mem Beta',
          counterpartyName: 'Cong ty Beta',
        },
      ],
    };
    expect(verifyScopedVyBrief(leakedRes, scopedIds)).toEqual({ status: 'out_of_scope' });
  });

  it('reports loading/unavailable/partial receivables honestly and caps 1-page print rows', () => {
    const [unavailableDossier] = buildCounterpartyDossiers({
      groups: [SAMPLE_GROUPS[0]!],
      todayYmd: TODAY_YMD,
      receivablesState: 'unavailable',
    });
    const briefUnavailable = buildDeterministicCounterpartyBrief(unavailableDossier!, 'en');
    expect(briefUnavailable[2]).toContain('could not be loaded');

    const csvUnavailable = buildCounterpartyDossierCsv([unavailableDossier!], 'en');
    expect(csvUnavailable).toContain('Receivables coverage');
    expect(csvUnavailable).toContain('Unavailable');

    // Create > 8 contracts and > 8 receivables to verify 1-page print cap while retaining full KPI totals
    const manyNodes = Array.from({ length: PRINT_MAX_CONTRACT_ROWS + 3 }, (_, idx) => ({
      id: `01950000-0000-7000-8000-2000000000${String(idx + 10)}`,
      title: `Contract Item #${String(idx + 1)}`,
      status: 'completed' as const,
      sourceKind: 'standalone' as const,
      parentEnvelopeId: null,
      relationshipKind: null,
      depth: 0,
      createdAt: `2026-10-${String(idx + 10)}T00:00:00.000Z`,
      completedAt: `2026-10-${String(idx + 10)}T00:00:00.000Z`,
      effectiveDate: '2026-10-01',
      expiryDate: '2027-10-01',
      contractValue: '1000000',
      currency: 'VND',
      obligationStatus: 'confirmed' as const,
      sourceFileId: null,
    }));
    const bigGroup: SignCounterpartyGroup = {
      counterpartyKey: 'email:big@example.com',
      displayName: 'Big Corp',
      email: 'big@example.com',
      totalContracts: manyNodes.length,
      activeCount: manyNodes.length,
      expiringCount: 0,
      latestActivityAt: '2026-12-10T00:00:00.000Z',
      chains: manyNodes.map((node) => ({
        rootEnvelopeId: node.id,
        nodes: [node],
        latestTerms: {
          sourceEnvelopeId: node.id,
          sourceTitle: node.title,
          sourceStatus: node.status,
          relationshipKind: null,
          effectiveDate: node.effectiveDate,
          expiryDate: node.expiryDate,
          contractValue: node.contractValue,
          currency: node.currency,
          isExpiringSoon: false,
          isExpired: false,
        },
      })),
    };
    const manyInstallments: SignInstallmentPortfolioItem[] = Array.from(
      { length: PRINT_MAX_RECEIVABLE_ROWS + 2 },
      (_, idx) => ({
        id: `01950000-0000-7000-8000-3000000000${String(idx + 10)}`,
        envelopeId: manyNodes[0]!.id,
        envelopeTitle: manyNodes[0]!.title,
        envelopeStatus: 'completed',
        seq: idx + 1,
        label: `Dot ${String(idx + 1)}`,
        amount: '1000000',
        currency: 'VND',
        percent: '10',
        dueDate: '2026-12-20',
        dueTrigger: null,
        paymentCode: `CK-BIG${String(idx + 1)}`,
        status: 'pending',
        bucket: 'pending',
        paidAt: null,
        paidNote: null,
        autoRemindEnabled: false,
        lastRemindedAt: null,
        reminderCount: 0,
        signerName: 'Big Corp',
        signerEmail: 'big@example.com',
      }),
    );

    const [bigDossier] = buildCounterpartyDossiers({
      groups: [bigGroup],
      installments: manyInstallments,
      todayYmd: TODAY_YMD,
      lineageTruncated: true,
      receivablesState: 'partial',
    });
    const bigBriefEn = buildDeterministicCounterpartyBrief(bigDossier!, 'en');
    expect(bigBriefEn[0]).toContain('latest 250 contracts scanned');
    expect(bigBriefEn[2]).toContain('partial coverage');
    const bigBriefVi = buildDeterministicCounterpartyBrief(bigDossier!, 'vi');
    expect(bigBriefVi[0]).toContain('250 hồ sơ gần nhất');
    expect(bigBriefVi[2]).toContain('dữ liệu một phần');

    const copiedPartial = formatCounterpartyBriefCopyText(bigDossier!, bigBriefEn, 'en', 'deterministic');
    expect(copiedPartial).toContain('latest 250 envelopes scanned');
    expect(copiedPartial).toContain('Partial VietQR receivables snapshot');

    const bigCsv = buildCounterpartyDossierCsv([bigDossier!], 'en');
    expect(bigCsv).toContain('Contracts coverage');
    expect(bigCsv).toContain('Partial (latest 250)');
    expect(bigCsv).toContain('Partial snapshot');

    const printHtml = buildCounterpartyDossierPrintHtml({
      dossier: bigDossier!,
      orgLabel: 'Acme VN',
      locale: 'en',
      generatedAtIso: '2026-12-10T00:00:00.000Z',
      receivablesCoverageNote: 'Partial snapshot notice',
    });
    expect(printHtml).toContain('Partial snapshot notice');
    expect(printHtml).toContain('latest 250 envelopes scanned');
    expect(printHtml).toContain('+ 3 additional contract(s)');
    expect(printHtml).toContain('+ 2 additional receivable item(s)');
    expect(printHtml).toContain('open this partner dossier in Contract Vault');
    expect(printHtml).not.toContain('export CSV for');
  });

  it('neutralizes CSV formula payloads even after leading whitespace and emits UTF-8 BOM + CRLF', () => {
    expect(sanitizeDossierCsvCell('=SUM(A1:A5)')).toBe("'=SUM(A1:A5)");
    expect(sanitizeDossierCsvCell('+1+1')).toBe("'+1+1");
    expect(sanitizeDossierCsvCell('-500000')).toBe("'-500000");
    expect(sanitizeDossierCsvCell('@cmd')).toBe("'@cmd");
    expect(sanitizeDossierCsvCell('  =1+1')).toBe("'  =1+1");
    expect(sanitizeDossierCsvCell('\t+cmd')).toBe("'\t+cmd");
    expect(sanitizeDossierCsvCell('\r=1+1')).toBe(`"'\r=1+1"`);
    expect(sanitizeDossierCsvCell('Acme, "Vietnam"')).toBe('"Acme, ""Vietnam"""');

    const hostileGroup: SignCounterpartyGroup = {
      ...SAMPLE_GROUPS[0]!,
      displayName: '  =HYPERLINK("https://evil.example","Click")',
      email: '+admin@example.com',
    };
    const dossiers = buildCounterpartyDossiers({
      groups: [hostileGroup],
      installments: SAMPLE_INSTALLMENTS,
      deposits: SAMPLE_DEPOSITS,
      todayYmd: TODAY_YMD,
    });
    const csv = buildCounterpartyDossierCsv(dossiers, 'en');
    expect(csv.startsWith(DOSSIER_CSV_UTF8_BOM)).toBe(true);
    expect(csv).toContain('\r\n');
    expect(csv).toContain(`"'  =HYPERLINK(""https://evil.example"",""Click"")"`);
    expect(csv).toContain("'+admin@example.com");
    expect(csv).toContain('125,000,000 VND | 1,000.10 USD');
    expect(counterpartyDossierCsvFilename(TODAY_YMD)).toBe(
      'ludy-sign-counterparty-dossiers-2026-12-10.csv',
    );
    expect(counterpartyDossierPrintFilename(TODAY_YMD, 'Cong ty Alpha')).toBe(
      'ludy-sign-dossier-cong-ty-alpha-2026-12-10.html',
    );
  });

  it('builds XSS-escaped 1-page printable HTML dossier and handles safe window.open + popup-blocked fallback', () => {
    expect(escapeDossierHtml(`<script>alert("x&'1'")</script>`)).toBe(
      '&lt;script&gt;alert(&quot;x&amp;&#39;1&#39;&quot;)&lt;/script&gt;',
    );

    const xssGroup: SignCounterpartyGroup = {
      ...SAMPLE_GROUPS[0]!,
      displayName: 'Partner <script>alert(1)</script> & "Co"',
      email: 'xss@example.com',
    };
    const [dossier] = buildCounterpartyDossiers({
      groups: [xssGroup],
      installments: SAMPLE_INSTALLMENTS,
      deposits: SAMPLE_DEPOSITS,
      todayYmd: TODAY_YMD,
    });

    const htmlVi = buildCounterpartyDossierPrintHtml({
      dossier: dossier!,
      orgLabel: 'Org <b>Demo</b>',
      locale: 'vi',
      generatedAtIso: '2026-12-10T09:00:00.000Z',
    });
    expect(htmlVi).toContain('<!DOCTYPE html>');
    expect(htmlVi).not.toContain('<script>alert(1)</script>');
    expect(htmlVi).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(htmlVi).toContain('Org &lt;b&gt;Demo&lt;/b&gt;');
    expect(htmlVi).toContain('125.000.000 VND | 1.000,10 USD');
    expect(htmlVi).not.toMatch(/[\u2013\u2014]/);

    // Deterministic brief works 100% with AI off
    const briefVi = buildDeterministicCounterpartyBrief(dossier!, 'vi');
    const briefEn = buildDeterministicCounterpartyBrief(dossier!, 'en');
    expect(briefVi).toHaveLength(3);
    expect(briefEn).toHaveLength(3);
    for (const line of [...briefVi, ...briefEn]) {
      expect(line).not.toMatch(/[\u2013\u2014]/);
      expect(line.toLowerCase()).not.toContain('trợ lý');
      expect(line.toLowerCase()).not.toContain('assistant');
      expect(line.toLowerCase()).not.toContain('crove');
    }
    const copyText = formatCounterpartyBriefCopyText(dossier!, briefEn, 'en', 'deterministic');
    expect(copyText).toContain('Counterparty dossier:');
    expect(copyText).toContain('1. ');

    // Verify safe popup open flow (window.open('', '_blank') + win.opener = null + win.location.replace(url) + 60s revoke)
    const replaceSpy = vitest.fn();
    const fakeWin = { opener: { leaked: true } as unknown, location: { replace: replaceSpy } };
    const openSpy = vitest.fn(() => fakeWin);
    const createObjectUrlSpy = vitest.fn(() => 'blob:mock-dossier-url');
    const revokeObjectUrlSpy = vitest.fn();
    const origWindow = globalThis.window;
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;

    vitest.useFakeTimers();
    try {
      Object.defineProperty(globalThis, 'window', {
        value: { open: openSpy },
        configurable: true,
      });
      URL.createObjectURL = createObjectUrlSpy;
      URL.revokeObjectURL = revokeObjectUrlSpy;

      const opened = openPrintableCounterpartyDossier(htmlVi, 'dossier.html');
      expect(opened).toBe(true);
      expect(openSpy).toHaveBeenCalledWith('', '_blank');
      expect(fakeWin.opener).toBeNull();
      expect(replaceSpy).toHaveBeenCalledWith('blob:mock-dossier-url');
      expect(revokeObjectUrlSpy).not.toHaveBeenCalled();
      vitest.advanceTimersByTime(60_000);
      expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:mock-dossier-url');

      // Verify popup-blocked fallback downloads via <a download> and revokes after 1s
      openSpy.mockReturnValueOnce(null as unknown as typeof fakeWin);
      revokeObjectUrlSpy.mockClear();
      const clickSpy = vitest.fn();
      const removeSpy = vitest.fn();
      const appendSpy = vitest.fn();
      const origDocument = globalThis.document;
      const fakeAnchor = {
        href: '',
        download: '',
        style: { display: '' },
        click: clickSpy,
        remove: removeSpy,
      };
      try {
        Object.defineProperty(globalThis, 'document', {
          value: {
            createElement: vitest.fn(() => fakeAnchor),
            body: { append: appendSpy },
          },
          configurable: true,
        });
        const fallbackOpened = openPrintableCounterpartyDossier(htmlVi, 'fallback-dossier.html');
        expect(fallbackOpened).toBe(false);
        expect(fakeAnchor.href).toBe('blob:mock-dossier-url');
        expect(fakeAnchor.download).toBe('fallback-dossier.html');
        expect(appendSpy).toHaveBeenCalledWith(fakeAnchor);
        expect(clickSpy).toHaveBeenCalledTimes(1);
        expect(removeSpy).toHaveBeenCalledTimes(1);
        vitest.advanceTimersByTime(1000);
        expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:mock-dossier-url');
      } finally {
        Object.defineProperty(globalThis, 'document', {
          value: origDocument,
          configurable: true,
        });
      }
    } finally {
      vitest.useRealTimers();
      Object.defineProperty(globalThis, 'window', {
        value: origWindow,
        configurable: true,
      });
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });
});

describe('SignCounterpartyLineagePanel & SignCounterpartyDossierPanel SSR + i18n (#8285)', () => {
  it('renders SignCounterpartyLineagePanel with dossier toolbar, currency rollup, 44px targets, and Slice 37 invariants', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const lineageData: SignCounterpartyLineageResult = {
      groups: [...SAMPLE_GROUPS],
      totalGroups: SAMPLE_GROUPS.length,
      truncated: false,
    };
    const installmentsData: SignInstallmentPortfolioListResult = {
      items: [...SAMPLE_INSTALLMENTS],
      totalMatched: SAMPLE_INSTALLMENTS.length,
      summary: {
        overdueTotal: '42000000',
        overdueCount: 2,
        dueSoonTotal: '20000000',
        dueSoonCount: 1,
        pendingTotal: '0',
        pendingCount: 0,
        paidTotal: '100000000',
        paidCount: 1,
        waivedTotal: '0',
        waivedCount: 0,
      },
      orgName: 'Acme VN',
      todayYmd: TODAY_YMD,
    };
    qc.setQueryData(['sign', 'counterparty-lineage', 'acme', ''], lineageData);
    qc.setQueryData(['sign', 'counterparty-dossier-installments', 'acme'], installmentsData);
    qc.setQueryData(['sign', 'renewals', 'acme'], {
      items: [],
      deposits: [...SAMPLE_DEPOSITS],
    });

    const htmlVi = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <SignCounterpartyLineagePanel
            slug="acme"
            canCreateFollowupFor={(item) => item.status === 'completed'}
            onOpenEnvelope={vitest.fn()}
            onCreateFollowup={vitest.fn()}
            onCompareVersions={vitest.fn()}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(htmlVi).toContain('sign-counterparty-dossier-toolbar');
    expect(htmlVi).toContain('Xuất CSV tổng hợp');
    expect(htmlVi).toContain('Mở hồ sơ đối tác');
    expect(htmlVi).toContain('In hồ sơ');
    expect(htmlVi).toContain('Hiệu lực mới nhất');
    expect(htmlVi).toContain('150.000.000 VND');
    expect(htmlVi).toContain('1.000,10 USD');
    expect(htmlVi).toContain('min-h-11');
    expect(htmlVi).not.toContain('text-[10px]');
    expect(htmlVi).not.toContain('text-[11px]');
    expect(htmlVi).not.toContain('VND VND');
  });

  it('renders SignCounterpartyDossierPanel & Content in VI/EN with deterministic brief and AI-off Vy fallback', () => {
    const dossiers = buildCounterpartyDossiers({
      groups: SAMPLE_GROUPS,
      installments: SAMPLE_INSTALLMENTS,
      deposits: SAMPLE_DEPOSITS,
      todayYmd: TODAY_YMD,
    });
    const alpha = dossiers[0]!;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    aiState.status = 'off';
    const htmlViOff = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <SignCounterpartyDossierPanel
            open={true}
            onOpenChange={vitest.fn()}
            dossier={alpha}
            orgLabel="Acme VN"
            todayYmd={TODAY_YMD}
            canCreateFollowupFor={(item) => item.status === 'completed'}
            onOpenEnvelope={vitest.fn()}
            onCreateFollowup={vitest.fn()}
            onCompareVersions={vitest.fn()}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(htmlViOff).toContain('Hồ sơ đối tác: Cong ty Alpha');
    expect(htmlViOff).toContain('Tổng hợp tài chính (tách theo tiền tệ)');
    expect(htmlViOff).toContain('125.000.000 VND');
    expect(htmlViOff).toContain('1.000,10 USD');
    expect(htmlViOff).toContain('counterparty-dossier-ask-vy');
    expect(htmlViOff).toContain('counterparty-dossier-ai-off-hint');
    expect(htmlViOff).toContain('Tổng hợp tự động');
    expect(htmlViOff).toContain('CK-ALPHA01');
    expect(htmlViOff).not.toContain('text-[10px]');
    expect(htmlViOff).not.toContain('text-[11px]');

    aiState.status = 'ready';
    const htmlEn = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="en" messages={catalog('en')}>
          <SignCounterpartyDossierContent
            dossier={alpha}
            orgLabel="Acme VN"
            todayYmd={TODAY_YMD}
            canCreateFollowupFor={(item) => item.status === 'completed'}
            onOpenEnvelope={vitest.fn()}
            onCreateFollowup={vitest.fn()}
            onCompareVersions={vitest.fn()}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(htmlEn).toContain('Financial rollup (by currency)');
    expect(htmlEn).toContain('125,000,000 VND');
    expect(htmlEn).toContain('1,000.10 USD');
    expect(htmlEn).toContain('Due date');
    expect(htmlEn).toContain('Amount');
    expect(htmlEn).toContain('Ask Vy to summarize');
    expect(htmlEn).toContain('Standard summary');
    expect(htmlEn).not.toContain('counterparty-dossier-ai-off-hint');
  });

  it('keeps vi and en sign.counterpartyDossier keys, ICU parameters, and copy hygiene in exact parity', () => {
    const viSection = viCatalog.sign.counterpartyDossier;
    const enSection = en.sign.counterpartyDossier;
    const viKeys = Object.keys(viSection).sort();
    const enKeys = Object.keys(enSection).sort();
    expect(viKeys).toEqual(enKeys);

    const extractParams = (str: string): string[] =>
      Array.from(str.matchAll(/\{([a-zA-Z0-9_]+)\}/g))
        .map((m) => m[1]!)
        .sort();

    for (const key of viKeys) {
      const viVal = viSection[key as keyof typeof viSection];
      const enVal = enSection[key as keyof typeof enSection];
      expect(extractParams(viVal)).toEqual(extractParams(enVal));
      expect(viVal.length).toBeLessThanOrEqual(140);
      expect(enVal.length).toBeLessThanOrEqual(140);
      for (const text of [viVal, enVal]) {
        expect(text).not.toMatch(/[\u2013\u2014]/);
        expect(text.toLowerCase()).not.toContain('trợ lý');
        expect(text.toLowerCase()).not.toContain('assistant');
        expect(text.toLowerCase()).not.toContain('crove');
        expect(text.toLowerCase()).not.toContain('decimal.js');
        expect(text).not.toMatch(/#\d{3,5}\b/);
      }
    }
  });
});
