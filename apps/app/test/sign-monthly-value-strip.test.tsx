// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR DOM tests for eSign Wave 40D / Slice 120 (#12136):
// Monthly Contract Value & Deposit Rollup Strip (per-currency decimal.js).
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import type {
  SignEnvelopeSummary,
  SignObligationRenewalListItem,
  SignRadarDepositItem,
} from '../src/lib/sign-api.ts';
import {
  computeSignHomeMonthlyValueRollup,
  computeSignMonthlyValueRollup,
} from '../src/lib/sign-monthly-value-rollup.ts';

vi.mock('../src/lib/api.ts', () => ({
  orpc: {},
  queryClient: {},
  client: {},
  clientForOrg: () => ({}),
  orglessClient: {},
  getCurrentOrg: () => 'acme',
  errorMessage: (e: unknown) => String(e),
  isStepUpRequired: () => false,
  apiFetch: vi.fn(),
  fetchFile: vi.fn(),
  uploadFiles: vi.fn(),
}));

const { SignMonthlyValueStrip } = await import('../src/components/sign/SignMonthlyValueStrip.tsx');

function renderLocale(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

function makeRenewal(overrides: {
  id: string;
  status: SignEnvelopeSummary['status'];
  sourceKind?: SignObligationRenewalListItem['envelope']['sourceKind'];
  completedAt?: string | null;
  contractValue: string | null;
  currency: string;
  obligationStatus?: SignObligationRenewalListItem['obligation']['status'];
}): SignObligationRenewalListItem {
  return {
    envelope: {
      id: overrides.id,
      title: `Contract ${overrides.id}`,
      status: overrides.status,
      routingMode: 'parallel',
      sourceKind: overrides.sourceKind ?? 'standalone',
      sourceId: null,
      sourceFileId: '01900000-0000-7000-8000-000000000201',
      inspectStatus: 'passed',
      sealStatus: overrides.status === 'completed' ? 'sealed' : null,
      certificateCode: null,
      pageCount: 2,
      expiresAt: null,
      sentAt: '2026-12-01T01:00:00.000Z',
      completedAt: overrides.completedAt ?? null,
      voidedAt: null,
      expiredAt: null,
      version: 1,
      createdBy: '01900000-0000-7000-8000-000000000301',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T01:00:00.000Z',
      signerSummary: { total: 1, signed: overrides.status === 'completed' ? 1 : 0, waitingForMe: false },
    },
    obligation: {
      id: `obl-${overrides.id}`,
      orgId: '01900000-0000-7000-8000-000000000501',
      envelopeId: overrides.id,
      status: overrides.obligationStatus ?? 'confirmed',
      counterpartyName: 'Cong ty TNHH Binh An',
      effectiveDate: '2026-12-01',
      expiryDate: '2027-12-01',
      renewalNoticeDays: 30,
      autoRenew: false,
      contractValue: overrides.contractValue,
      currency: overrides.currency,
      obligations: [],
      proposal: null,
      promptVersion: null,
      confirmedBy: '01900000-0000-7000-8000-000000000301',
      confirmedAt: '2026-12-02T00:00:00.000Z',
      createdBy: '01900000-0000-7000-8000-000000000301',
      createdAt: '2026-12-02T00:00:00.000Z',
      updatedAt: '2026-12-02T00:00:00.000Z',
    },
    renewalNoticeDate: '2027-11-01',
    daysUntilNotice: 300,
    daysUntilExpiry: 330,
    pendingObligationCount: 0,
    overdueObligationCount: 0,
    nextObligationDueDate: null,
  };
}

function makeDeposit(overrides: {
  envelopeId: string;
  amount: string;
  currency: string;
}): SignRadarDepositItem {
  return {
    envelopeId: overrides.envelopeId,
    title: `Deposit ${overrides.envelopeId}`,
    amount: overrides.amount,
    currency: overrides.currency,
    memoToken: 'CK-TEST1234',
    dueDays: 5,
    dueDate: '2026-12-20',
    daysUntilDue: 5,
    completedAt: '2026-12-05T00:00:00.000Z',
    signerNoticeAt: null,
    financeBankAccount: '1121',
    signerName: 'Nguyen Van An',
  };
}

describe('sign-monthly-value-rollup (decimal.js)', () => {
  it('sums decimal strings accurately via decimal.js without floating-point drift or currency mixing', () => {
    const result = computeSignMonthlyValueRollup({
      envelopes: [
        {
          envelopeId: 'e1',
          status: 'completed',
          sourceKind: 'standalone',
          completedAt: '2026-12-05T04:00:00.000Z',
          contractValue: '0.1',
          currency: 'USD',
        },
        {
          envelopeId: 'e2',
          status: 'completed',
          sourceKind: 'standalone',
          completedAt: '2026-12-06T04:00:00.000Z',
          contractValue: '0.2',
          currency: 'USD',
        },
        {
          envelopeId: 'e3',
          status: 'completed',
          sourceKind: 'standalone',
          completedAt: '2026-11-30T17:05:00.000Z', // Dec 1 00:05 ICT
          contractValue: '150000000',
          currency: 'VND',
        },
        {
          envelopeId: 'e4',
          status: 'sent',
          sourceKind: 'standalone',
          contractValue: '45000000',
          currency: 'VND',
        },
      ],
      deposits: [
        { envelopeId: 'e3', amount: '30000000', currency: 'VND' },
        { envelopeId: 'e1', amount: '0.05', currency: 'USD' },
      ],
      now: '2026-12-15T05:00:00.000Z',
      timeZone: 'Asia/Ho_Chi_Minh',
    });

    expect(result.signedThisMonth).toEqual([
      { currency: 'VND', total: '150000000', count: 1 },
      { currency: 'USD', total: '0.3', count: 2 },
    ]);
    expect(result.awaitingSignature).toEqual([{ currency: 'VND', total: '45000000', count: 1 }]);
    expect(result.pendingDeposit).toEqual([
      { currency: 'VND', total: '30000000', count: 1 },
      { currency: 'USD', total: '0.05', count: 1 },
    ]);
  });

  it('excludes hr_contract envelopes and linked deposits using envelopeSourceKinds lookup', () => {
    const result = computeSignHomeMonthlyValueRollup({
      renewals: [
        makeRenewal({
          id: 'hr-1',
          status: 'completed',
          sourceKind: 'hr_contract',
          completedAt: '2026-12-08T05:00:00.000Z',
          contractValue: '40000000',
          currency: 'VND',
        }),
        makeRenewal({
          id: 'biz-1',
          status: 'completed',
          sourceKind: 'standalone',
          completedAt: '2026-12-08T05:00:00.000Z',
          contractValue: '120000000',
          currency: 'VND',
        }),
      ],
      deposits: [
        makeDeposit({ envelopeId: 'hr-2', amount: '10000000', currency: 'VND' }),
        makeDeposit({ envelopeId: 'biz-1', amount: '25000000', currency: 'VND' }),
      ],
      envelopes: [
        { id: 'hr-2', sourceKind: 'hr_contract' },
        { id: 'biz-1', sourceKind: 'standalone' },
      ],
      now: '2026-12-15T05:00:00.000Z',
    });

    expect(result.signedThisMonth).toEqual([{ currency: 'VND', total: '120000000', count: 1 }]);
    expect(result.pendingDeposit).toEqual([{ currency: 'VND', total: '25000000', count: 1 }]);
    expect(result.excludedHrContractCount).toBe(2);
  });
});

describe('SignMonthlyValueStrip', () => {
  it('hides gracefully when an org has zero valued commercial contracts', () => {
    const html = renderLocale(
      <SignMonthlyValueStrip
        renewals={[
          makeRenewal({
            id: 'hr-only',
            status: 'completed',
            sourceKind: 'hr_contract',
            completedAt: '2026-12-05T04:00:00.000Z',
            contractValue: '30000000',
            currency: 'VND',
          }),
        ]}
        deposits={[]}
        now="2026-12-15T05:00:00.000Z"
      />,
      'vi',
    );
    expect(html).toBe('');
  });

  it('renders responsive 3-column strip with per-currency rows and HR exclusion notice in Vietnamese', () => {
    const html = renderLocale(
      <SignMonthlyValueStrip
        renewals={[
          makeRenewal({
            id: 'biz-vnd',
            status: 'completed',
            completedAt: '2026-12-05T04:00:00.000Z',
            contractValue: '120000000',
            currency: 'VND',
          }),
          makeRenewal({
            id: 'biz-usd',
            status: 'completed',
            completedAt: '2026-12-06T04:00:00.000Z',
            contractValue: '2500.50',
            currency: 'USD',
          }),
          makeRenewal({
            id: 'await-vnd',
            status: 'sent',
            contractValue: '45000000',
            currency: 'VND',
          }),
          makeRenewal({
            id: 'hr-hidden',
            status: 'completed',
            sourceKind: 'hr_contract',
            completedAt: '2026-12-07T04:00:00.000Z',
            contractValue: '999000000',
            currency: 'VND',
          }),
        ]}
        deposits={[makeDeposit({ envelopeId: 'biz-vnd', amount: '30000000', currency: 'VND' })]}
        now="2026-12-15T05:00:00.000Z"
      />,
      'vi',
    );

    expect(html).toContain('data-testid="sign-monthly-value-strip"');
    expect(html).toContain('grid-cols-1 gap-2.5 md:grid-cols-3');
    expect(html).toContain('Giá trị hợp đồng tháng này');
    expect(html).toContain('Đã loại trừ 1 hợp đồng lao động');
    expect(html).toContain('data-testid="sign-monthly-value-signed-VND"');
    expect(html).toContain('data-testid="sign-monthly-value-signed-USD"');
    expect(html).toContain('data-testid="sign-monthly-value-awaiting-VND"');
    expect(html).toContain('data-testid="sign-monthly-value-deposits-VND"');
    // HR salary figure must never appear in commercial totals
    expect(html).not.toContain('999.000.000');
  });

  it('renders cleanly in English locale with singular/plural counts and server-aggregated monthlyValue', () => {
    const html = renderLocale(
      <SignMonthlyValueStrip
        monthlyValue={{
          monthKey: '2026-12',
          timeZone: 'Asia/Ho_Chi_Minh',
          signedThisMonth: [{ currency: 'USD', total: '1500', count: 1 }],
          awaitingSignature: [{ currency: 'VND', total: '75000000', count: 2 }],
          pendingDeposit: [{ currency: 'VND', total: '20000000', count: 1 }],
          signedThisMonthCount: 1,
          awaitingSignatureCount: 2,
          pendingDepositCount: 1,
          excludedHrContractCount: 1,
          excludedMeetingMinutesCount: 0,
          hasAnyValue: true,
        }}
        renewals={[]}
        deposits={[]}
      />,
      'en',
    );

    expect(html).toContain('Monthly contract value');
    expect(html).toContain('Excluded 1 HR contract(s)');
    expect(html).toContain('Signed this month');
    expect(html).toContain('Awaiting signature');
    expect(html).toContain('Pending deposits');
    expect(html).toContain('1 contracts');
    expect(html).toContain('2 contracts');
    expect(html).toContain('1 deposits');
    expect(html).toContain('December 2026');
    expect(html).not.toContain('November 2026');
  });
});
