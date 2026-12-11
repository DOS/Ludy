// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for Wave 9 / Package AD / Slice 47 (#8020):
// - Strict Decimal summation (sumInstallmentsDecimal) excluding waived rows
// - Multi-line combined draft Finance e-invoice builder (buildCombinedInstallmentsEInvoiceDraftSaveInput)
// - InstallmentScheduleCard multi-select checkboxes, quick-select pills, and combined draft gating
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi as vitest } from 'vitest';
import { zEInvoiceDraftSave } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildCombinedInstallmentsEInvoiceDraftSaveInput,
  sumInstallmentsDecimal,
} from '../src/lib/sign-installment-invoice.ts';
import type { SignEnvelopeInstallmentRecordContract } from '../src/lib/sign-api.ts';

const testState = vitest.hoisted(() => ({
  qc: null as unknown as QueryClient,
  modules: ['sign', 'crm', 'finance'] as string[],
}));

vitest.mock('../src/lib/api-base.ts', () => ({
  apiBaseUrl: () => '',
  apiUrl: (path: string) => path,
}));

vitest.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: testState.modules }),
}));

vitest.mock('../src/lib/org-modules.ts', async () => {
  const actual = await vitest.importActual<typeof import('../src/lib/org-modules.ts')>('../src/lib/org-modules.ts');
  return {
    ...actual,
    installedModules: () => testState.modules,
  };
});

vitest.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'acme' }),
  useNavigate: () => vitest.fn(),
  Link: ({
    children,
    to,
    params,
    ...rest
  }: {
    children?: unknown;
    to: string;
    params?: Record<string, string>;
    [k: string]: unknown;
  }) => {
    const href = to.replace(/\$(\w+)/g, (_m, k: string) => params?.[k] ?? '');
    return (
      <a href={href} {...rest}>
        {children as never}
      </a>
    );
  },
}));

vitest.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: args?.input === undefined ? path : [...path, args.input],
            queryFn: () => Promise.reject(new Error(`unexpected query ${path.join('.')}`)),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  const makeRpcClient = () => ({
    einvoice: {
      drafts: {
        save: async () => ({ id: '01900000-0000-7000-8000-000000004799' }),
      },
    },
  });
  return {
    orpc: node([]),
    queryClient: testState.qc,
    client: makeRpcClient(),
    clientForOrg: () => makeRpcClient(),
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => String(e),
  };
});

vitest.mock('../src/lib/sign-api.ts', () => ({
  signApi: {
    listInstallments: async () => ({
      envelopeId: '01900000-0000-7000-8000-000000004701',
      items: [],
      totalAmount: '0',
      paidAmount: '0',
      pendingAmount: '0',
      waivedAmount: '0',
      bank: null,
    }),
    replaceInstallments: vitest.fn(),
    markInstallmentPaid: vitest.fn(),
    waiveInstallment: vitest.fn(),
    setInstallmentAutoRemind: vitest.fn(),
    extractInstallments: vitest.fn(),
  },
}));

const { InstallmentScheduleCard, installmentsQueryKey } = await import(
  '../src/components/sign/installment-schedule-card.tsx'
);

const ORG_ID = '01900000-0000-7000-8000-000000004700';
const ENVELOPE_ID = '01900000-0000-7000-8000-000000004701';
const SERIES_ID = '01900000-0000-7000-8000-000000004711';
const ENTITY_ID = '01900000-0000-7000-8000-000000004712';
const PARTY_ID = '01900000-0000-7000-8000-000000004713';
const EXISTING_DRAFT_ID = '01900000-0000-7000-8000-000000004714';

function makeInstallment(
  overrides: Partial<SignEnvelopeInstallmentRecordContract> & { id: string; seq: number; label: string; amount: string },
): SignEnvelopeInstallmentRecordContract {
  return {
    orgId: ORG_ID,
    envelopeId: ENVELOPE_ID,
    currency: 'VND',
    percent: null,
    dueDate: null,
    dueTrigger: null,
    paymentCode: `CK-000${String(overrides.seq)}`,
    status: 'pending',
    paidAt: null,
    paidBy: null,
    paidNote: null,
    autoRemindEnabled: false,
    preDueRemindedAt: null,
    overdueRemindedAt: null,
    lastRemindedAt: null,
    reminderCount: 0,
    emvcoPayload: null,
    createdBy: null,
    updatedBy: null,
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    ...overrides,
  };
}

const MULTI_INSTALLMENTS: SignEnvelopeInstallmentRecordContract[] = [
  makeInstallment({
    id: '01900000-0000-7000-8000-000000004721',
    seq: 1,
    label: 'Dot 1 - Dat coc',
    amount: '3000000',
    percent: '30',
    paymentCode: 'CK-AA11BB22',
    status: 'paid',
    paidAt: '2026-12-10T09:00:00.000Z',
  }),
  makeInstallment({
    id: '01900000-0000-7000-8000-000000004722',
    seq: 2,
    label: 'Dot 2 - Ban giao',
    amount: '4000000',
    percent: '40',
    paymentCode: 'CK-CC33DD44',
    status: 'paid',
    paidAt: '2026-12-11T09:00:00.000Z',
  }),
  makeInstallment({
    id: '01900000-0000-7000-8000-000000004723',
    seq: 3,
    label: 'Dot 3 - Nghiem thu',
    amount: '3000000',
    percent: '30',
    paymentCode: 'CK-EE55FF66',
    status: 'pending',
  }),
  makeInstallment({
    id: '01900000-0000-7000-8000-000000004724',
    seq: 4,
    label: 'Dot 4 - Mien phi',
    amount: '500000',
    percent: '5',
    paymentCode: 'CK-GG77HH88',
    status: 'waived',
  }),
];

function renderWithIntl(node: React.ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  testState.modules = ['sign', 'crm', 'finance'];
  testState.qc.clear();
});

afterEach(() => {
  testState.qc.clear();
  vitest.restoreAllMocks();
});

describe('Slice 47 multi-installment combined draft Finance invoice (#8020)', () => {
  it('sums non-waived installment amounts strictly via Decimal and excludes waived or invalid entries', () => {
    expect(sumInstallmentsDecimal(MULTI_INSTALLMENTS)).toBe('10000000');
    expect(
      sumInstallmentsDecimal([
        { amount: '100.1', status: 'paid' },
        { amount: '200.2', status: 'pending' },
        { amount: '999.9', status: 'waived' },
      ]),
    ).toBe('300.3');
    expect(
      sumInstallmentsDecimal([
        { amount: '1,250,000.50' },
        { amount: '2,750,000.50' },
        { amount: '-500' },
        { amount: 'not-a-number' },
      ]),
    ).toBe('4000001');
    expect(sumInstallmentsDecimal([{ amount: '500000', status: 'waived' }])).toBe('0');
    expect(sumInstallmentsDecimal([])).toBe('0');
  });

  it('builds a strict sorted, deduped multi-line zEInvoiceDraftSave payload with zero computed totals', () => {
    // Intentionally pass out-of-order, with a duplicate seq and a waived row.
    const payload = buildCombinedInstallmentsEInvoiceDraftSaveInput({
      installments: [
        MULTI_INSTALLMENTS[2]!,
        MULTI_INSTALLMENTS[3]!, // waived - must be excluded
        MULTI_INSTALLMENTS[0]!,
        MULTI_INSTALLMENTS[0]!, // duplicate seq 1 - must be deduped
        MULTI_INSTALLMENTS[1]!,
      ],
      envelopeTitle: 'Hop dong thiet ke website',
      seriesId: SERIES_ID,
      legalEntityId: ENTITY_ID,
      buyerName: 'Cong ty TNHH Minh Anh',
      buyerTaxCode: '0312345678',
      buyerEmail: 'ketoan@minhanh.example',
      buyerAddress: '123 Le Loi, Quan 1, TP HCM',
      buyerPartyId: PARTY_ID,
      date: '2026-12-11',
    });

    expect(zEInvoiceDraftSave.safeParse(payload).success).toBe(true);
    expect(payload.draftId).toBeNull();
    expect(payload.buyer.kind).toBe('business');
    expect(payload.lines).toHaveLength(3);
    expect('subtotal' in payload).toBe(false);
    expect('vatAmount' in payload).toBe(false);
    expect('total' in payload).toBe(false);

    expect(payload.lines[0]!.description).toBe('Hop dong thiet ke website - #1 Dot 1 - Dat coc (30%) [CK-AA11BB22]');
    expect(payload.lines[0]!.quantity).toBe('1');
    expect(payload.lines[0]!.unitPrice).toBe('3000000');
    expect(payload.lines[0]!.vatRate).toBe('10%');
    expect('amount' in payload.lines[0]!).toBe(false);
    expect('vatAmount' in payload.lines[0]!).toBe(false);

    expect(payload.lines[1]!.description).toContain('#2 Dot 2 - Ban giao (40%) [CK-CC33DD44]');
    expect(payload.lines[1]!.unitPrice).toBe('4000000');

    expect(payload.lines[2]!.description).toContain('#3 Dot 3 - Nghiem thu (30%) [CK-EE55FF66]');
    expect(payload.lines[2]!.unitPrice).toBe('3000000');

    // Re-saving with existing draftId preserves it and preserves Decimal precision.
    const updatedPayload = buildCombinedInstallmentsEInvoiceDraftSaveInput({
      installments: [
        { seq: 2, label: 'Dot 2', amount: '123456.7800', status: 'paid' },
        { seq: 1, label: 'Dot 1', amount: '654321.1250', status: 'paid' },
      ],
      seriesId: SERIES_ID,
      legalEntityId: ENTITY_ID,
      buyerName: 'Nguyen Van A',
      vatRate: '8%',
      draftId: EXISTING_DRAFT_ID,
      date: '2026-12-11',
    });
    expect(zEInvoiceDraftSave.safeParse(updatedPayload).success).toBe(true);
    expect(updatedPayload.draftId).toBe(EXISTING_DRAFT_ID);
    expect(updatedPayload.buyer.kind).toBe('individual');
    expect(updatedPayload.lines[0]!.unitPrice).toBe('654321.125');
    expect(updatedPayload.lines[1]!.unitPrice).toBe('123456.78');
    expect(updatedPayload.lines[0]!.vatRate).toBe('8%');
  });

  it('throws when fewer than 2 non-waived unique installments are provided', () => {
    const base = {
      seriesId: SERIES_ID,
      legalEntityId: ENTITY_ID,
      buyerName: 'Cong ty TNHH Minh Anh',
      date: '2026-12-11',
    };

    expect(() =>
      buildCombinedInstallmentsEInvoiceDraftSaveInput({
        ...base,
        installments: [],
      }),
    ).toThrow();

    expect(() =>
      buildCombinedInstallmentsEInvoiceDraftSaveInput({
        ...base,
        installments: [MULTI_INSTALLMENTS[0]!],
      }),
    ).toThrow();

    expect(() =>
      buildCombinedInstallmentsEInvoiceDraftSaveInput({
        ...base,
        installments: [MULTI_INSTALLMENTS[0]!, MULTI_INSTALLMENTS[3]!],
      }),
    ).toThrow();

    expect(() =>
      buildCombinedInstallmentsEInvoiceDraftSaveInput({
        ...base,
        installments: [MULTI_INSTALLMENTS[0]!, MULTI_INSTALLMENTS[0]!],
      }),
    ).toThrow();
  });

  it('renders per-row checkboxes and quick-select pills only when Finance is on, editable, open, and >= 2 non-waived rows', () => {
    testState.qc.setQueryData(installmentsQueryKey(ENVELOPE_ID), {
      envelopeId: ENVELOPE_ID,
      items: MULTI_INSTALLMENTS,
      totalAmount: '10000000',
      paidAmount: '7000000',
      pendingAmount: '3000000',
      bank: null,
    });

    testState.modules = ['sign', 'crm', 'finance'];
    const htmlFinanceOn = renderWithIntl(
      <InstallmentScheduleCard
        slug="acme"
        envelopeId={ENVELOPE_ID}
        envelopeTitle="Hop dong thiet ke"
        envelopeStatus="sent"
        sourceKind="direct"
        canEdit={true}
      />,
      'vi',
    );
    expect(htmlFinanceOn).toContain('data-testid="sign-installments-select-paid"');
    expect(htmlFinanceOn).toContain('Chọn các đợt đã thu');
    expect(htmlFinanceOn).toContain('data-testid="sign-installments-select-all"');
    expect(htmlFinanceOn).toContain('Chọn tất cả đợt');
    expect(htmlFinanceOn).toContain('data-testid="sign-installment-select-1"');
    expect(htmlFinanceOn).toContain('data-testid="sign-installment-select-2"');
    expect(htmlFinanceOn).toContain('data-testid="sign-installment-select-3"');
    // Waived row (#4) must not be selectable.
    expect(htmlFinanceOn).not.toContain('data-testid="sign-installment-select-4"');
    // Combined button stays hidden until 2+ rows are selected.
    expect(htmlFinanceOn).not.toContain('data-testid="sign-installments-combined-draft-btn"');
    // Existing Slice 41 single-row button preserved.
    expect(htmlFinanceOn).toContain('data-testid="sign-installment-draft-invoice-1"');

    // Finance off: all combined controls hidden.
    testState.modules = ['sign', 'crm'];
    const htmlFinanceOff = renderWithIntl(
      <InstallmentScheduleCard
        slug="acme"
        envelopeId={ENVELOPE_ID}
        envelopeTitle="Hop dong thiet ke"
        envelopeStatus="sent"
        sourceKind="direct"
        canEdit={true}
      />,
      'vi',
    );
    expect(htmlFinanceOff).not.toContain('data-testid="sign-installments-select-paid"');
    expect(htmlFinanceOff).not.toContain('data-testid="sign-installments-select-all"');
    expect(htmlFinanceOff).not.toContain('data-testid="sign-installment-select-1"');
    expect(htmlFinanceOff).not.toContain('data-testid="sign-installments-combined-draft-btn"');
    expect(htmlFinanceOff).toContain('data-testid="sign-installments-finance-hint"');

    // Read-only or closed envelope: all combined controls hidden even when Finance is on.
    testState.modules = ['sign', 'crm', 'finance'];
    const htmlReadOnly = renderWithIntl(
      <InstallmentScheduleCard
        slug="acme"
        envelopeId={ENVELOPE_ID}
        envelopeTitle="Hop dong thiet ke"
        envelopeStatus="sent"
        sourceKind="direct"
        canEdit={false}
      />,
      'en',
    );
    expect(htmlReadOnly).not.toContain('data-testid="sign-installments-select-paid"');
    expect(htmlReadOnly).not.toContain('data-testid="sign-installment-select-1"');

    const htmlClosed = renderWithIntl(
      <InstallmentScheduleCard
        slug="acme"
        envelopeId={ENVELOPE_ID}
        envelopeTitle="Hop dong thiet ke"
        envelopeStatus="voided"
        sourceKind="direct"
        canEdit={true}
      />,
      'en',
    );
    expect(htmlClosed).not.toContain('data-testid="sign-installments-select-paid"');
    expect(htmlClosed).not.toContain('data-testid="sign-installment-select-1"');

    // Fewer than 2 non-waived items: combined controls hidden.
    testState.qc.setQueryData(installmentsQueryKey(ENVELOPE_ID), {
      envelopeId: ENVELOPE_ID,
      items: [MULTI_INSTALLMENTS[0]!, MULTI_INSTALLMENTS[3]!],
      totalAmount: '3000000',
      paidAmount: '3000000',
      pendingAmount: '0',
      bank: null,
    });
    const htmlSingleEligible = renderWithIntl(
      <InstallmentScheduleCard
        slug="acme"
        envelopeId={ENVELOPE_ID}
        envelopeTitle="Hop dong thiet ke"
        envelopeStatus="sent"
        sourceKind="direct"
        canEdit={true}
      />,
      'vi',
    );
    expect(htmlSingleEligible).not.toContain('data-testid="sign-installments-select-paid"');
    expect(htmlSingleEligible).not.toContain('data-testid="sign-installment-select-1"');
  });

  it('maintains VI/EN key parity for sign.installments with zero em dashes and zero forbidden copy', () => {
    expect(Object.keys(vi.sign.installments).sort()).toEqual(Object.keys(en.sign.installments).sort());
    const combined = JSON.stringify(vi.sign.installments) + JSON.stringify(en.sign.installments);
    expect(combined).not.toMatch(/[\u2014]/);
    expect(JSON.stringify(en.sign.installments)).not.toContain('Insert into');
  });
});
