// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR/DOM tests for Wave 51A (Slice 174, #12914): Quarterly Accountant Pack Preview
// & Printable Index Sheet (A4). Covers ICT quarter date ranges, per-currency Decimal totals
// (decimal.js), missing-MST row flags, XSS-escaped A4 HTML generation, QuarterlyPackPreviewCard
// SSR rendering (VI/EN, min-h-11, overflow-wrap:anywhere), MonthlyContractRegisterDrawer wiring,
// and EN/VI i18n key parity + <= 140 char + zero em/en dash hygiene.
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { enterpriseCheckDigit } from '@ludy/l10n-vn';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi as vitest } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignEnvelopeSummary, SignObligationRenewalListItem } from '../src/lib/sign-api.ts';
import {
  buildQuarterlyPackIndexHtml,
  buildQuarterlyPackSummary,
  escapeQuarterlyPackHtml,
  extractCounterpartyMstFromSigners,
  fetchQuarterEnvelopeMsts,
  formatQuarterlyPackMoney,
  getCurrentVietnamQuarter,
  getQuarterlyPackDateRange,
  quarterlyPackHtmlFilename,
  resolveQuarterFromRegisterPeriod,
} from '../src/features/sign/quarterly-pack-index.ts';

vitest.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ children }: { children?: ReactNode }) => createElement('div', { 'data-mock': 'sheet' }, children),
  SheetContent: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
    createElement('div', { 'data-mock': 'sheet-content', 'data-testid': rest['data-testid'] }, children),
  SheetHeader: ({ children }: { children?: ReactNode }) => createElement('header', null, children),
  SheetTitle: ({ children }: { children?: ReactNode }) => createElement('h1', null, children),
  SheetDescription: ({ children }: { children?: ReactNode }) => createElement('p', null, children),
  SheetBody: ({ children }: { children?: ReactNode }) => createElement('div', { 'data-mock': 'sheet-body' }, children),
}));

vitest.mock('@tanstack/react-router', () => ({
  Link: ({ children, className, 'data-testid': testId }: { children?: ReactNode; className?: string; 'data-testid'?: string }) =>
    createElement('a', { className, 'data-testid': testId }, children),
}));

vitest.mock('../src/lib/api.ts', async () => {
  const { QueryClient: Client } = await import('@tanstack/react-query');
  return {
    queryClient: new Client({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'demo',
    orpc: {},
  };
});

vitest.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({ status: 'off' as const, reason: 'ai_off' }),
}));

vitest.mock('../src/lib/coworker-names.ts', () => ({
  useCoworkerNames: () => ({
    gm: 'Vy',
    finance: 'Ly',
    sales: 'Uy',
    marketing: 'Dy',
    analytics: 'Ty',
  }),
}));

vitest.mock('../src/components/ai-action-button.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    AiActionButton: ({
      children,
      'data-testid': testId,
      disabled,
    }: {
      children?: ReactNode;
      'data-testid'?: string;
      disabled?: boolean;
    }) => h('button', { type: 'button', 'data-testid': testId, disabled }, children),
  };
});

import { QuarterlyPackPreviewCard } from '../src/components/sign/quarterly-pack-preview.tsx';
import { MonthlyContractRegisterDrawer } from '../src/components/sign/monthly-contract-register.tsx';

// Synthesize checksum-valid codes at runtime so no literal 10-digit MST appears in test source (Plan §8.7).
const SYNTHETIC_MST_PREFIX = '990000001';
const VALID_MST_10 = `${SYNTHETIC_MST_PREFIX}${enterpriseCheckDigit(SYNTHETIC_MST_PREFIX)}`;
const VALID_MST_BRANCH = `${VALID_MST_10}-001`;
const VALID_MST_DOTTED_BRANCH = `${VALID_MST_10.slice(0, 4)}.${VALID_MST_10.slice(4, 7)}.${VALID_MST_10.slice(7)}-001`;
const PHONE_PASSING_CHECKSUM = `090123456${enterpriseCheckDigit('090123456')}`;
const PHONE_FAILING_CHECKSUM = `091234567${((enterpriseCheckDigit('091234567') ?? 0) + 1) % 10}`;

function makeEnvelope(overrides: Partial<SignEnvelopeSummary> = {}): SignEnvelopeSummary {
  return {
    id: '00000000-0000-7000-8000-000000000101',
    title: 'Hợp đồng cung cấp dịch vụ Q4/2026',
    status: 'completed',
    routingMode: 'parallel',
    sourceKind: 'crm_order',
    sourceId: null,
    sourceFileId: null,
    inspectStatus: 'passed',
    sealStatus: 'sealed',
    certificateCode: 'CS-2026-0101',
    pageCount: 4,
    expiresAt: null,
    sentAt: '2026-10-10T02:00:00.000Z',
    completedAt: '2026-10-15T04:00:00.000Z',
    voidedAt: null,
    expiredAt: null,
    version: 1,
    createdBy: 'user-owner',
    createdAt: '2026-10-10T01:55:00.000Z',
    updatedAt: '2026-10-15T04:00:00.000Z',
    signerSummary: { total: 2, signed: 2, waitingForMe: false },
    folderName: '2026 - Q4',
    recipients: [
      {
        displayName: `Công ty TNHH Minh An (MST ${VALID_MST_10})`,
        initials: 'MA',
        status: 'signed',
        signerRole: 'signer',
      },
    ],
    ...overrides,
  };
}

function makeRenewal(
  envelope: SignEnvelopeSummary,
  contractValue: string | null,
  currency: string,
  status: SignObligationRenewalListItem['obligation']['status'] = 'confirmed',
): SignObligationRenewalListItem {
  return {
    envelope: {
      ...envelope,
      sourceKind: envelope.sourceKind as SignObligationRenewalListItem['envelope']['sourceKind'],
      createdBy: envelope.createdBy ?? 'user-owner',
    },
    obligation: {
      id: `obl-${envelope.id}`,
      orgId: '01900000-0000-7000-8000-000000000501',
      envelopeId: envelope.id,
      status,
      counterpartyName: 'Công ty TNHH Minh An',
      effectiveDate: '2026-10-01',
      expiryDate: '2027-10-01',
      renewalNoticeDays: 30,
      autoRenew: false,
      contractValue,
      currency,
      obligations: [],
      proposal: null,
      promptVersion: null,
      confirmedBy: 'user-owner',
      confirmedAt: '2026-10-16T00:00:00.000Z',
      createdBy: 'user-owner',
      createdAt: '2026-10-16T00:00:00.000Z',
      updatedAt: '2026-10-16T00:00:00.000Z',
    },
    renewalNoticeDate: '2027-09-01',
    daysUntilNotice: 300,
    daysUntilExpiry: 330,
    pendingObligationCount: 0,
    overdueObligationCount: 0,
    nextObligationDueDate: null,
  };
}

function renderWithIntl(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('quarterly-pack-index pure helper', () => {
  it('computes ICT quarter date ranges accurately across Q1-Q4 and UTC midnight boundaries', () => {
    expect(getQuarterlyPackDateRange(2026, 1, 'vi')).toMatchObject({
      key: '2026-Q1',
      label: 'Quý 1/2026',
      dateFrom: '2026-01-01',
      dateTo: '2026-03-31',
    });
    expect(getQuarterlyPackDateRange(2026, 2, 'en')).toMatchObject({
      key: '2026-Q2',
      label: 'Q2 2026',
      dateFrom: '2026-04-01',
      dateTo: '2026-06-30',
    });
    expect(getQuarterlyPackDateRange(2026, 4, 'vi')).toMatchObject({
      key: '2026-Q4',
      label: 'Quý 4/2026',
      dateFrom: '2026-10-01',
      dateTo: '2026-12-31',
    });

    // 2026-09-30T17:30:00Z is 2026-10-01 00:30 ICT -> Q4 2026
    expect(getCurrentVietnamQuarter(new Date('2026-09-30T17:30:00.000Z'))).toEqual({
      year: 2026,
      quarter: 4,
    });
    // 2026-12-31T17:00:00Z is 2027-01-01 00:00 ICT -> Q1 2027
    expect(getCurrentVietnamQuarter(new Date('2026-12-31T17:00:00.000Z'))).toEqual({
      year: 2027,
      quarter: 1,
    });

    expect(
      resolveQuarterFromRegisterPeriod({ mode: 'month', year: 2026, month: 11, quarter: 4 }),
    ).toEqual({ year: 2026, quarter: 4 });
  });

  it('computes exact per-currency Decimal totals via decimal.js without float precision loss', () => {
    const envVnd1 = makeEnvelope({
      id: 'env-vnd-1',
      title: 'HD VND 1',
      completedAt: '2026-09-30T17:30:00.000Z', // 2026-10-01 ICT -> Q4
    });
    const envVnd2 = makeEnvelope({
      id: 'env-vnd-2',
      title: 'HD VND 2',
      completedAt: '2026-12-31T16:59:59.000Z', // 2026-12-31 ICT -> Q4
    });
    const envUsd1 = makeEnvelope({
      id: 'env-usd-1',
      title: 'HD USD 1',
      completedAt: '2026-11-10T03:00:00.000Z',
    });
    const envUsd2 = makeEnvelope({
      id: 'env-usd-2',
      title: 'HD USD 2',
      completedAt: '2026-11-12T03:00:00.000Z',
    });
    const envDismissed = makeEnvelope({
      id: 'env-dismissed',
      title: 'HD Dismissed Obligation',
      completedAt: '2026-11-15T03:00:00.000Z',
    });
    const envNextYear = makeEnvelope({
      id: 'env-next-year',
      title: 'HD Q1 2027',
      completedAt: '2026-12-31T17:00:00.000Z', // 2027-01-01 ICT -> excluded from Q4 2026
    });
    const envDraft = makeEnvelope({
      id: 'env-draft',
      title: 'Draft',
      status: 'draft',
      completedAt: '2026-11-15T03:00:00.000Z',
    });

    const summary = buildQuarterlyPackSummary({
      envelopes: [envVnd1, envVnd2, envUsd1, envUsd2, envDismissed, envNextYear, envDraft],
      year: 2026,
      quarter: 4,
      locale: 'en',
      renewals: [
        makeRenewal(envVnd1, '999999999999.50', 'VND'),
        makeRenewal(envVnd2, '0.50', 'vnd'),
        makeRenewal(envUsd1, '0.1', 'USD'),
        makeRenewal(envUsd2, '0.2', 'USD'),
        makeRenewal(envDismissed, '50000000', 'VND', 'dismissed'),
      ],
    });

    expect(summary.totalDocuments).toBe(5);
    expect(summary.valuedDocuments).toBe(4);
    expect(summary.unvaluedDocuments).toBe(1);
    expect(summary.currencyTotals).toEqual([
      {
        currency: 'VND',
        total: '1000000000000',
        formatted: '1,000,000,000,000 VND',
        documentCount: 2,
      },
      {
        currency: 'USD',
        total: '0.3',
        formatted: '0.3 USD',
        documentCount: 2,
      },
    ]);
    expect(formatQuarterlyPackMoney('150000000.25', 'VND', 'vi')).toBe('150.000.000,25 VND');
    expect(formatQuarterlyPackMoney('150000000.25', 'VND', 'en')).toBe('150,000,000.25 VND');
  });

  it('detects MST from signer roleLabel & labeled text, rejects checksum-passing phones, skips own org MST, and excludes hr_contract', async () => {
    const withEnterpriseMst = makeEnvelope({
      id: 'mst-10',
      title: 'HD 10-digit',
      recipients: [
        { displayName: `Cong ty A - MST ${VALID_MST_10}`, initials: 'CA', status: 'signed', signerRole: 'signer' },
      ],
    });
    const withBranchMst = makeEnvelope({
      id: 'mst-13',
      title: `HD Branch MST ${VALID_MST_DOTTED_BRANCH}`,
      recipients: [
        { displayName: 'Chi nhanh B', initials: 'CB', status: 'signed', signerRole: 'signer' },
      ],
    });
    const phoneOnlyEnv = makeEnvelope({
      id: 'mst-phone',
      // Phone passing mod-11 by coincidence has no MST label so it must be rejected.
      title: `HD Lien He ${PHONE_PASSING_CHECKSUM} va ${PHONE_FAILING_CHECKSUM}`,
      recipients: [
        { displayName: 'Nguyen Van C', initials: 'NC', status: 'signed', signerRole: 'signer' },
      ],
    });
    const roleLabelOnlyEnv = makeEnvelope({
      id: 'mst-role-label',
      title: 'HD Khong Ghi MST Tren Tieu De',
      recipients: [
        { displayName: 'Cong ty Doi Tac D', initials: 'CD', status: 'signed', signerRole: 'signer' },
      ],
    });
    const ownOrgOnlyEnv = makeEnvelope({
      id: 'mst-own-org',
      title: `HD Chi Co MST Cong Ty Minh - MST ${VALID_MST_10}`,
      recipients: [
        { displayName: 'Giam doc noi bo', initials: 'GD', status: 'signed', signerRole: 'signer' },
      ],
    });
    const hrEnv = makeEnvelope({
      id: 'hr-1',
      title: 'HDLD Nhan vien A',
      sourceKind: 'hr_contract',
      recipients: [
        { displayName: 'Nhan vien A', initials: 'NA', status: 'signed', signerRole: 'signer' },
      ],
    });

    const fetched = await fetchQuarterEnvelopeMsts(
      ['mst-role-label'],
      async () => ({
        signers: [
          { signerRole: 'signer', name: 'Giam doc noi bo', roleLabel: `Giam doc (MST ${VALID_MST_10})` },
          { signerRole: 'signer', name: 'Dai dien Doi Tac D', roleLabel: `Dai dien khach hang (MST ${VALID_MST_BRANCH})` },
        ],
      }),
      { orgTaxCode: VALID_MST_10 },
    );
    expect(fetched.mstByEnvelopeId['mst-role-label']).toBe(VALID_MST_BRANCH);
    expect(
      extractCounterpartyMstFromSigners(
        [{ signerRole: 'signer', name: 'Noi bo', roleLabel: `Giam doc (MST ${VALID_MST_10})` }],
        VALID_MST_10,
      ),
    ).toBeNull();
    // Unlabeled phone number in roleLabel must NOT be misclassified as MST
    expect(
      extractCounterpartyMstFromSigners(
        [{ signerRole: 'signer', name: 'Khach hang', roleLabel: `Giam doc ${PHONE_FAILING_CHECKSUM}` }],
        null,
      ),
    ).toBeNull();

    // >50 envelopes all looked up + failed lookup tracked in failedEnvelopeIds as not_checked
    const manyIds = Array.from({ length: 55 }, (_, i) => `bulk-${i + 1}`);
    const bulkResult = await fetchQuarterEnvelopeMsts(
      manyIds,
      async (id) => {
        if (id === 'bulk-55') {
          throw new Error('network failure');
        }
        return {
          signers: [{ signerRole: 'signer', name: 'Doi tac', roleLabel: `Dai dien (MST ${VALID_MST_BRANCH})` }],
        };
      },
      { concurrency: 4, sleep: async () => {} },
    );
    expect(Object.keys(bulkResult.mstByEnvelopeId)).toHaveLength(54);
    expect(bulkResult.mstByEnvelopeId['bulk-54']).toBe(VALID_MST_BRANCH);
    expect(bulkResult.failedEnvelopeIds).toEqual(['bulk-55']);

    const uncheckedSummary = buildQuarterlyPackSummary({
      envelopes: [phoneOnlyEnv],
      year: 2026,
      quarter: 4,
      locale: 'en',
      uncheckedMstIds: ['mst-phone'],
    });
    expect(uncheckedSummary.missingMstCount).toBe(0);
    expect(uncheckedSummary.uncheckedMstCount).toBe(1);
    expect(uncheckedSummary.rows[0]).toMatchObject({ mstStatus: 'not_checked', missingMst: false });
    const uncheckedHtml = buildQuarterlyPackIndexHtml({
      summary: uncheckedSummary,
      locale: 'en',
      generatedAtLabel: '25/12/2026 10:00',
    });
    expect(uncheckedHtml).toContain('MST not checked');
    expect(uncheckedHtml).not.toContain('Missing MST');

    // Greedy regex regression: trailing date or space-separated digits must NOT corrupt MST
    const trailingDateEnv = makeEnvelope({
      id: 'mst-trailing-date',
      title: `HD MST ${VALID_MST_10} 10/2026`,
      recipients: [],
    });
    const trailingDigitsEnv = makeEnvelope({
      id: 'mst-trailing-digits',
      title: `MST ${VALID_MST_10} 123`,
      recipients: [],
    });
    const regexSummary = buildQuarterlyPackSummary({
      envelopes: [trailingDateEnv, trailingDigitsEnv],
      year: 2026,
      quarter: 4,
      locale: 'vi',
    });
    const regexMap = new Map(regexSummary.rows.map((r) => [r.envelopeId, r]));
    expect(regexMap.get('mst-trailing-date')).toMatchObject({ mst: VALID_MST_10, mstStatus: 'found' });
    expect(regexMap.get('mst-trailing-digits')).toMatchObject({ mst: VALID_MST_10, mstStatus: 'found' });

    // Unknown org tax code (unset or org.get error) marks rows not_checked instead of printing own MST
    const orgUnknownSummary = buildQuarterlyPackSummary({
      envelopes: [withEnterpriseMst],
      year: 2026,
      quarter: 4,
      locale: 'en',
      orgTaxCode: null,
      orgTaxCodeUnknown: true,
    });
    expect(orgUnknownSummary.orgTaxCodeUnknown).toBe(true);
    expect(orgUnknownSummary.missingMstCount).toBe(0);
    expect(orgUnknownSummary.uncheckedMstCount).toBe(1);
    expect(orgUnknownSummary.rows[0]).toMatchObject({ mst: null, mstStatus: 'not_checked', missingMst: false });
    const orgUnknownHtml = buildQuarterlyPackIndexHtml({
      summary: orgUnknownSummary,
      locale: 'en',
      generatedAtLabel: '25/12/2026 10:00',
      valuesStatus: 'partial',
    });
    expect(orgUnknownHtml).toContain('Organization tax code (MST) is unset or failed to load');
    expect(orgUnknownHtml).toContain('No contract values found in the 100 loaded obligation records');
    expect(orgUnknownHtml).not.toContain('No contract values recorded for this quarter.');

    // AbortSignal stops fetchQuarterEnvelopeMsts cleanly between chunks
    const controller = new AbortController();
    let calls = 0;
    const aborted = await fetchQuarterEnvelopeMsts(
      ['a1', 'a2', 'a3', 'a4'],
      async () => {
        calls += 1;
        controller.abort();
        return { signers: [] };
      },
      { concurrency: 1, signal: controller.signal },
    );
    expect(calls).toBe(1);
    expect(aborted.failedEnvelopeIds).toEqual(['a2', 'a3', 'a4']);

    const summary = buildQuarterlyPackSummary({
      envelopes: [withEnterpriseMst, withBranchMst, phoneOnlyEnv, roleLabelOnlyEnv, ownOrgOnlyEnv, hrEnv],
      year: 2026,
      quarter: 4,
      locale: 'vi',
      mstByEnvelopeId: fetched.mstByEnvelopeId,
      orgTaxCode: VALID_MST_10,
    });

    const byId = new Map(summary.rows.map((r) => [r.envelopeId, r]));
    // VALID_MST_10 matches orgTaxCode so it is skipped on ownOrgOnlyEnv and withEnterpriseMst
    expect(byId.get('mst-13')).toMatchObject({ mst: VALID_MST_BRANCH, missingMst: false });
    expect(byId.get('mst-role-label')).toMatchObject({ mst: VALID_MST_BRANCH, missingMst: false });
    expect(byId.get('mst-phone')).toMatchObject({ mst: null, missingMst: true });
    expect(byId.get('mst-own-org')).toMatchObject({ mst: null, missingMst: true });
    expect(byId.has('hr-1')).toBe(false);
    expect(summary.excludedHrCount).toBe(1);
    expect(summary.missingMstCount).toBe(3);

    const errorHtml = buildQuarterlyPackIndexHtml({
      summary: buildQuarterlyPackSummary({
        envelopes: [phoneOnlyEnv],
        year: 2026,
        quarter: 4,
        locale: 'en',
      }),
      locale: 'en',
      generatedAtLabel: '25/12/2026 10:00',
      valuesStatus: 'error',
    });
    expect(errorHtml).toContain('Contract value totals are unavailable');
    expect(errorHtml).not.toContain('No contract values recorded for this quarter.');
  });

  it('generates strictly XSS-escaped printable A4 index sheet HTML', () => {
    const xssTitle = '<script>alert("xss")</script> & "\' onclick=evil()';
    const env = makeEnvelope({
      id: 'xss-1',
      title: xssTitle,
      certificateCode: 'CERT"><img src=x onerror=alert(1)>',
      recipients: [
        { displayName: '<b>Evil Corp</b>', initials: 'EC', status: 'signed', signerRole: 'signer' },
      ],
    });
    const summary = buildQuarterlyPackSummary({
      envelopes: [env],
      year: 2026,
      quarter: 4,
      locale: 'vi',
      valueByEnvelopeId: {
        'xss-1': { contractValue: '25000000', currency: 'VND' },
      },
    });

    const html = buildQuarterlyPackIndexHtml({
      summary,
      locale: 'vi',
      orgName: '<svg onload=alert(1)>ACME VN',
      generatedAtLabel: '25/12/2026 10:00',
      truncated: true,
    });

    expect(html).toContain('@page { size: A4 landscape; margin: 10mm; }');
    expect(html).toContain('Bản kê chứng từ hợp đồng quý (A4)');
    expect(html).toContain('25.000.000 VND');
    expect(html).toContain('Thiếu MST');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<svg onload=');
    expect(html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
    expect(escapeQuarterlyPackHtml(`<&>"'\``)).toBe('&lt;&amp;&gt;&quot;&#39;&#96;');
    expect(quarterlyPackHtmlFilename('2026-Q4', '2026-12-25', false)).toBe(
      'ludy-quarterly-pack-index-2026-Q4-2026-12-25.html',
    );
    expect(quarterlyPackHtmlFilename('2026-Q4', '2026-12-25', true)).toBe(
      'ludy-quarterly-pack-index-2026-Q4-partial-2026-12-25.html',
    );
  });
});

describe('QuarterlyPackPreviewCard SSR/DOM & MonthlyContractRegisterDrawer wiring', () => {
  it('renders totals, missing-MST alert, min-h-11 buttons, and overflow-wrap:anywhere in VI and EN', () => {
    const envWithMst = makeEnvelope({
      id: 'q-1',
      title: 'Hợp đồng thiết kế website 2026',
      completedAt: '2026-10-20T04:00:00.000Z',
    });
    const envMissingMst = makeEnvelope({
      id: 'q-2',
      title: 'Hợp đồng tư vấn không ghi mã số thuế đối tác siêu dài 2026',
      completedAt: '2026-11-05T04:00:00.000Z',
      recipients: [
        { displayName: 'Khách hàng lẻ', initials: 'KL', status: 'signed', signerRole: 'signer' },
      ],
    });
    const renewals = [
      makeRenewal(envWithMst, '120000000', 'VND'),
      makeRenewal(envMissingMst, '1500.5', 'USD'),
    ];
    const period = { mode: 'quarter' as const, year: 2026, month: 10, quarter: 4 as const };

    const viHtml = renderWithIntl(
      <QuarterlyPackPreviewCard
        envelopes={[envWithMst, envMissingMst]}
        period={period}
        locale="vi"
        orgName="Công ty TNHH Ludy"
        renewals={renewals}
      />,
      'vi',
    );

    expect(viHtml).toContain('data-testid="sign-quarterly-pack-preview"');
    expect(viHtml).toContain('Quý 4/2026');
    expect(viHtml).toContain('120.000.000 VND');
    expect(viHtml).toContain('1.500,5 USD');
    expect(viHtml).toContain('data-testid="sign-quarterly-pack-missing-mst-alert"');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('[overflow-wrap:anywhere]');
    expect(viHtml).toContain('data-testid="sign-quarterly-pack-print-btn"');
    expect(viHtml).toContain('data-testid="sign-quarterly-pack-download-btn"');

    const enHtml = renderWithIntl(
      <QuarterlyPackPreviewCard
        envelopes={[envWithMst, envMissingMst]}
        period={period}
        locale="en"
        orgName="Ludy Ltd"
        renewals={renewals}
      />,
      'en',
    );
    expect(enHtml).toContain('Q4 2026');
    expect(enHtml).toContain('120,000,000 VND');
    expect(enHtml).toContain('1,500.5 USD');
    expect(enHtml).toContain('Print A4 index sheet');
    expect(enHtml).toContain('Download HTML');
  });

  it('renders cleanly inside MonthlyContractRegisterDrawer and disables actions when quarter is empty or orgTaxCodeLoading', () => {
    vitest.useFakeTimers({ now: new Date('2026-12-15T03:00:00.000Z'), toFake: ['Date'] });
    try {
      const emptyHtml = renderWithIntl(
        <MonthlyContractRegisterDrawer
          open
          onOpenChange={() => {}}
          envelopes={[]}
          slug="demo"
          orgName="Demo Co"
          orgTaxCode={VALID_MST_10}
        />,
        'vi',
      );

      expect(emptyHtml).toContain('data-testid="sign-monthly-register-drawer"');
      expect(emptyHtml).toContain('data-testid="sign-quarterly-pack-preview"');
      expect(emptyHtml).toMatch(/data-testid="sign-quarterly-pack-print-btn"[^>]*disabled/);
      expect(emptyHtml).toMatch(/data-testid="sign-quarterly-pack-download-btn"[^>]*disabled/);

      const loadingOrgHtml = renderWithIntl(
        <MonthlyContractRegisterDrawer
          open
          onOpenChange={() => {}}
          envelopes={[makeEnvelope({ id: 'org-load-1' })]}
          slug="demo"
          orgName="Demo Co"
          orgTaxCodeLoading
        />,
        'vi',
      );
      expect(loadingOrgHtml).toMatch(/data-testid="sign-quarterly-pack-print-btn"[^>]*disabled/);
      expect(loadingOrgHtml).toMatch(/data-testid="sign-quarterly-pack-download-btn"[^>]*disabled/);

      const unknownOrgHtml = renderWithIntl(
        <MonthlyContractRegisterDrawer
          open
          onOpenChange={() => {}}
          envelopes={[makeEnvelope({ id: 'org-unknown-1' })]}
          slug="demo"
          orgName="Demo Co"
          orgTaxCode={null}
          orgTaxCodeUnknown
        />,
        'en',
      );
      expect(unknownOrgHtml).toContain('data-testid="sign-quarterly-pack-unchecked-mst-alert"');
      expect(unknownOrgHtml).toContain('Set your organization MST in Settings or reload');
    } finally {
      vitest.useRealTimers();
    }
  });

  it('maintains exact EN/VI i18n key parity, <= 140 chars per key, and zero em/en dashes', () => {
    const enKeys = Object.keys(en.sign.quarterlyPack).sort();
    const viKeys = Object.keys(vi.sign.quarterlyPack).sort();
    expect(viKeys).toEqual(enKeys);

    for (const key of enKeys) {
      const enVal = en.sign.quarterlyPack[key as keyof typeof en.sign.quarterlyPack];
      const viVal = vi.sign.quarterlyPack[key as keyof typeof vi.sign.quarterlyPack];
      expect(enVal.length, `en.sign.quarterlyPack.${key} exceeds 140 chars`).toBeLessThanOrEqual(140);
      expect(viVal.length, `vi.sign.quarterlyPack.${key} exceeds 140 chars`).toBeLessThanOrEqual(140);
      expect(enVal, `en.sign.quarterlyPack.${key} contains em/en dash`).not.toMatch(/[\u2013\u2014]/);
      expect(viVal, `vi.sign.quarterlyPack.${key} contains em/en dash`).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
