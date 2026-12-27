// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for TK 141 return-only employee advance cash refund UI and approval flow (#11952).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ADVANCE_REFUND_COMMAND,
  type EmployeeAdvanceView,
  type InboxAdvanceRefundPreview,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  formatRefundDefaultAmount,
  isCashOrBankPayoutAccount,
  previewAdvanceRefundJournalLines,
  validateAdvanceRefundInput,
} from '../src/lib/accounting-advances.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  inboxRequestMock: vi.fn(),
  advances: [] as EmployeeAdvanceView[],
  role: 'owner' as string,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  return {
    ...actual,
    Link: ({
      children,
      className,
      to,
      params,
      ...rest
    }: {
      children?: ReactNode;
      className?: string;
      to?: string;
      params?: Record<string, string>;
      [key: string]: unknown;
    }) => (
      <a
        href={typeof to === 'string' ? to.replace('$id', params?.id ?? '') : '#'}
        className={className}
        data-testid={typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined}
      >
        {children}
      </a>
    ),
    useParams: () => ({ slug: 'demo-org' }),
  };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', ready: true }),
}));

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open: boolean; children?: ReactNode }) => (open ? <div>{children}</div> : null),
  SheetContent: ({ children, ...props }: { children?: ReactNode; [key: string]: unknown }) => (
    <div data-testid={typeof props['data-testid'] === 'string' ? props['data-testid'] : undefined}>{children}</div>
  ),
  SheetHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SheetTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  SheetDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  SheetBody: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SheetFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
            queryFn: async () => {
              const joined = path.join('.');
              if (joined === 'org.get') return { role: testState.role };
              if (joined === 'advanceRequests.list') {
                return { legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', items: testState.advances };
              }
              if (joined === 'expenseClaims.list') {
                return { legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', items: [] };
              }
              if (joined === 'booksRegime.effective') return { regime: 'tt133' };
              if (joined === 'accounts.list') return [];
              if (joined === 'parties.pick') return { items: [] };
              return [];
            },
          });
        }
        if (prop === 'mutationOptions') {
          return (opts?: object) => ({
            mutationFn: async () => ({}),
            ...opts,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      inbox: {
        request: (...args: unknown[]) => testState.inboxRequestMock(...args),
      },
    },
    queryClient: testState.qc,
    apiFetch: () => undefined,
    fetchFile: () => Promise.reject(new Error('not fetched in test')),
    uploadFiles: () => Promise.reject(new Error('not uploaded in test')),
    getCurrentOrg: () => null,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

// Install scoped DOM before loading react-dom/client so React 19 wires input/change events on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { AccountingAdvancesPage, ReturnCashRefundSheet } = await import('../src/routes/accounting-advances.tsx');
const { AdvanceRefundProposalCard } = await import('../src/components/employee-advance-proposal-cards.tsx');

const VN_DISBURSED_ADVANCE: EmployeeAdvanceView = {
  id: '11111111-1111-4111-8111-111111111111',
  legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  partyId: '22222222-2222-4222-8222-222222222222',
  partyName: 'Nguyễn Minh An',
  advanceDate: '2026-12-01',
  dueDate: '2026-12-30',
  amount: '10000000',
  settledAmount: '2500000',
  remainingAmount: '7500000',
  currency: 'VND',
  payoutAccount: '1111',
  purpose: 'Tạm ứng công tác Đà Nẵng',
  status: 'partially_settled',
  proposalId: null,
  payoutVoucherId: null,
  payoutJournalEntryId: null,
  isOverdue: false,
  lyFlags: [],
  createdBy: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const INTL_DISBURSED_ADVANCE: EmployeeAdvanceView = {
  ...VN_DISBURSED_ADVANCE,
  id: '11111111-1111-4111-8111-111111111122',
  partyName: 'Alex Rivera',
  amount: '500.00',
  settledAmount: '0',
  remainingAmount: '500.00',
  currency: 'USD',
  payoutAccount: '1000',
  purpose: 'Trade show travel advance',
  status: 'disbursed',
};

function findFirstNode(root: FakeDomNode, predicate: (node: FakeDomNode) => boolean): FakeDomNode | null {
  if (predicate(root)) return root;
  for (const child of root.childNodes) {
    const found = findFirstNode(child, predicate);
    if (found) return found;
  }
  return null;
}

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  return findFirstNode(root, (n) => n.getAttribute('data-testid') === testId);
}

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode, value: string): void {
  valueSetter.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode, value: string): void {
  for (const opt of node.options) {
    opt.selected = opt.value === value;
  }
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function submitForm(form: FakeDomNode): void {
  form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

describe('TK 141 return-only cash refund domain helpers (#11952)', () => {
  it('recognizes VN (111*/112*) and international (1000/1010) Cash/Bank receipt accounts', () => {
    expect(isCashOrBankPayoutAccount('1111')).toBe(true);
    expect(isCashOrBankPayoutAccount('1121')).toBe(true);
    expect(isCashOrBankPayoutAccount('1121.VCB', 'tt133')).toBe(true);
    expect(isCashOrBankPayoutAccount('141', 'tt133')).toBe(false);
    expect(isCashOrBankPayoutAccount('1000', 'tt133')).toBe(false);

    expect(isCashOrBankPayoutAccount('1000', 'ifrs_sme')).toBe(true);
    expect(isCashOrBankPayoutAccount('1000.1', 'ifrs_sme')).toBe(true);
    expect(isCashOrBankPayoutAccount('1010', 'us_gaap')).toBe(true);
    expect(isCashOrBankPayoutAccount('1010.USD', 'us_gaap')).toBe(true);
    expect(isCashOrBankPayoutAccount('1111', 'ifrs_sme')).toBe(false);
    expect(isCashOrBankPayoutAccount('141', 'ifrs_sme')).toBe(false);
  });

  it('formats default remaining balance without JS float drift across locales and currencies', () => {
    expect(formatRefundDefaultAmount('7500000', 'VND', 'vi')).toBe('7500000');
    expect(formatRefundDefaultAmount('7500000.0000', 'VND', 'en')).toBe('7500000');
    expect(formatRefundDefaultAmount('125.50', 'USD', 'en')).toBe('125.5');
    expect(formatRefundDefaultAmount('125.50', 'USD', 'vi')).toBe('125,5');
    expect(formatRefundDefaultAmount('123456789012.34', 'USD', 'en')).toBe('123,456,789,012.34');
    expect(formatRefundDefaultAmount('0', 'VND', 'vi')).toBe('');
  });

  it('validates decimal-string refund amounts, dates, accounts, and memo cleanly', () => {
    // Full VND refund with vi thousands separator
    expect(
      validateAdvanceRefundInput({
        refundDate: '2026-12-15',
        advanceDate: '2026-12-01',
        amount: '7.500.000',
        remainingAmount: '7500000',
        currency: 'VND',
        receiptAccount: '1111',
        note: '  Hoàn ứng\nđợt 1  ',
        locale: 'vi',
        regime: 'tt133',
      }),
    ).toEqual({
      ok: true,
      normalizedAmount: '7500000',
      trimmedNote: 'Hoàn ứng đợt 1',
    });

    // Partial USD decimal refund with no float drift and blank note omitted
    expect(
      validateAdvanceRefundInput({
        refundDate: '2026-12-15',
        advanceDate: '2026-12-01',
        amount: '125,50',
        remainingAmount: '500.00',
        currency: 'USD',
        receiptAccount: '1010',
        note: '   ',
        locale: 'vi',
        regime: 'ifrs_sme',
      }),
    ).toEqual({
      ok: true,
      normalizedAmount: '125.5',
      trimmedNote: undefined,
    });

    // Over-refund rejected
    expect(
      validateAdvanceRefundInput({
        refundDate: '2026-12-15',
        advanceDate: '2026-12-01',
        amount: '7500001',
        remainingAmount: '7500000',
        currency: 'VND',
        receiptAccount: '1111',
        note: '',
        locale: 'vi',
        regime: 'tt133',
      }),
    ).toEqual({
      ok: false,
      errors: { amount: 'refundExceedsRemaining' },
    });

    // Fractional VND, refund date before advance date, invalid account, and control chars in note rejected
    expect(
      validateAdvanceRefundInput({
        refundDate: '2026-11-30',
        advanceDate: '2026-12-01',
        amount: '100.5',
        remainingAmount: '7500000',
        currency: 'VND',
        receiptAccount: '6422',
        note: 'Bad\x07memo',
        locale: 'en',
        regime: 'tt133',
      }),
    ).toEqual({
      ok: false,
      errors: {
        refundDate: 'refundBeforeAdvance',
        amount: 'amountPositiveCurrency',
        receiptAccount: 'receiptAccountRequired',
        note: 'noteInvalid',
      },
    });
  });

  it('builds balanced Dr Cash/Bank / Cr 141 refund preview lines', () => {
    expect(previewAdvanceRefundJournalLines({ amount: '7500000', receiptAccount: '1121' })).toEqual([
      { account: '1121', debit: '7500000', credit: '0' },
      { account: '141', debit: '0', credit: '7500000' },
    ]);
  });
});

describe('ReturnCashRefundSheet mounted DOM form validation, submission, and error states (#11952)', () => {
  const harness = createScopedDomHarness();

  beforeEach(() => {
    harness.installScopedDom();
    testState.inboxRequestMock.mockReset();
    testState.qc.clear();
  });

  afterEach(async () => {
    await harness.teardownScopedDom();
  });

  it('prefills remaining balance, submits refund_approve proposal, and hands off proposalId on success', async () => {
    const proposalId = '99999999-9999-4999-8999-999999999991';
    testState.inboxRequestMock.mockResolvedValue({ proposalId });

    const onOpenChange = vi.fn();
    const onCompleted = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.qc}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <ReturnCashRefundSheet
              open
              onOpenChange={onOpenChange}
              advance={VN_DISBURSED_ADVANCE}
              cashBankAccounts={[
                { code: '1111', name: 'Tiền Việt Nam' },
                { code: '1121', name: 'Tiền gửi ngân hàng VND' },
              ]}
              regime="tt133"
              defaultDate="2026-12-20"
              onCompleted={onCompleted}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const amountInput = findByTestId(container as unknown as FakeDomNode, 'refund-amount-input')!;
    const accountSelect = findByTestId(container as unknown as FakeDomNode, 'refund-receipt-account-select')!;
    const noteInput = findByTestId(container as unknown as FakeDomNode, 'refund-note-input')!;
    const preview = findByTestId(container as unknown as FakeDomNode, 'refund-journal-preview');
    expect(amountInput.value).toBe('7500000');
    expect(preview).not.toBeNull();

    await act(async () => {
      setSelectValue(accountSelect, '1121');
      setInputValue(amountInput, '3000000');
      setInputValue(noteInput, 'Hoàn ứng tiền dư chuyển khoản');
    });

    const form = findFirstNode(container as unknown as FakeDomNode, (n) => n.tagName === 'FORM')!;
    await act(async () => {
      submitForm(form);
    });

    expect(testState.inboxRequestMock).toHaveBeenCalledTimes(1);
    const callArg = testState.inboxRequestMock.mock.calls[0]?.[0] as {
      command: string;
      input: Record<string, unknown>;
      idempotencyKey: string;
    };
    expect(callArg.command).toBe(ADVANCE_REFUND_COMMAND);
    expect(callArg.input).toEqual({
      advanceId: VN_DISBURSED_ADVANCE.id,
      refundDate: '2026-12-20',
      amount: '3000000',
      receiptAccount: '1121',
      note: 'Hoàn ứng tiền dư chuyển khoản',
    });
    expect(callArg.idempotencyKey).toBeTruthy();
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onCompleted).toHaveBeenCalledWith({
      advanceId: VN_DISBURSED_ADVANCE.id,
      proposalId,
      remainingAmount: VN_DISBURSED_ADVANCE.remainingAmount,
      message: expect.any(String),
    });

    await act(async () => {
      root.unmount();
    });
  });

  it('re-resolves default receipt account to sub-account (1121.VCB) once chart finishes loading and blocks submit while loading', async () => {
    const subAccountAdvance: EmployeeAdvanceView = {
      ...VN_DISBURSED_ADVANCE,
      payoutAccount: '1121.VCB',
    };
    const proposalId = '99999999-9999-4999-8999-999999999993';
    testState.inboxRequestMock.mockResolvedValue({ proposalId });

    const onOpenChange = vi.fn();
    const onCompleted = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);

    // Initial render while accountsQuery is pending: only fallback 1111/1121 exist
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.qc}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <ReturnCashRefundSheet
              open
              onOpenChange={onOpenChange}
              advance={subAccountAdvance}
              cashBankAccounts={[
                { code: '1111', name: 'Tiền Việt Nam' },
                { code: '1121', name: 'Tiền gửi ngân hàng VND' },
              ]}
              accountsLoading
              regime="tt133"
              defaultDate="2026-12-20"
              onCompleted={onCompleted}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const submitBtnWhileLoading = findByTestId(container as unknown as FakeDomNode, 'refund-submit-approval')!;
    expect(submitBtnWhileLoading.disabled).toBe(true);

    // Real chart arrives with 1121.VCB: receipt account must update from fallback 1111 to 1121.VCB
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.qc}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <ReturnCashRefundSheet
              open
              onOpenChange={onOpenChange}
              advance={subAccountAdvance}
              cashBankAccounts={[
                { code: '1111', name: 'Tiền Việt Nam' },
                { code: '1121', name: 'Tiền gửi ngân hàng VND' },
                { code: '1121.VCB', name: 'Vietcombank VND' },
              ]}
              accountsLoading={false}
              regime="tt133"
              defaultDate="2026-12-20"
              onCompleted={onCompleted}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const form = findFirstNode(container as unknown as FakeDomNode, (n) => n.tagName === 'FORM')!;
    await act(async () => {
      submitForm(form);
    });

    expect(testState.inboxRequestMock).toHaveBeenCalledTimes(1);
    const callArg = testState.inboxRequestMock.mock.calls[0]?.[0] as {
      input: Record<string, unknown>;
    };
    expect(callArg.input.receiptAccount).toBe('1121.VCB');

    await act(async () => {
      root.unmount();
    });
  });

  it('supports international regime Cash/Bank accounts and decimal amounts without float drift', async () => {
    const proposalId = '99999999-9999-4999-8999-999999999992';
    testState.inboxRequestMock.mockResolvedValue({ proposalId });

    const onOpenChange = vi.fn();
    const onCompleted = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.qc}>
          <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
            <ReturnCashRefundSheet
              open
              onOpenChange={onOpenChange}
              advance={INTL_DISBURSED_ADVANCE}
              cashBankAccounts={[
                { code: '1000', name: 'Cash on hand' },
                { code: '1010', name: 'Operating bank' },
              ]}
              regime="ifrs_sme"
              defaultDate="2026-12-20"
              onCompleted={onCompleted}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const amountInput = findByTestId(container as unknown as FakeDomNode, 'refund-amount-input')!;
    const accountSelect = findByTestId(container as unknown as FakeDomNode, 'refund-receipt-account-select')!;

    await act(async () => {
      setSelectValue(accountSelect, '1010');
      setInputValue(amountInput, '125.50');
    });

    const form = findFirstNode(container as unknown as FakeDomNode, (n) => n.tagName === 'FORM')!;
    await act(async () => {
      submitForm(form);
    });

    expect(testState.inboxRequestMock).toHaveBeenCalledTimes(1);
    const callArg = testState.inboxRequestMock.mock.calls[0]?.[0] as {
      command: string;
      input: Record<string, unknown>;
    };
    expect(callArg.command).toBe(ADVANCE_REFUND_COMMAND);
    expect(callArg.input).toEqual({
      advanceId: INTL_DISBURSED_ADVANCE.id,
      refundDate: '2026-12-20',
      amount: '125.5',
      receiptAccount: '1010',
    });

    await act(async () => {
      root.unmount();
    });
  });

  it('blocks over-refunds with accessible role="alert" validation and surfaces server errors without closing sheet', async () => {
    const onOpenChange = vi.fn();
    const onCompleted = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.qc}>
          <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
            <ReturnCashRefundSheet
              open
              onOpenChange={onOpenChange}
              advance={VN_DISBURSED_ADVANCE}
              cashBankAccounts={[{ code: '1111', name: 'VND Cash on hand' }]}
              regime="tt133"
              defaultDate="2026-12-20"
              onCompleted={onCompleted}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const amountInput = findByTestId(container as unknown as FakeDomNode, 'refund-amount-input')!;
    const form = findFirstNode(container as unknown as FakeDomNode, (n) => n.tagName === 'FORM')!;

    await act(async () => {
      setInputValue(amountInput, '9000000');
    });
    await act(async () => {
      submitForm(form);
    });

    expect(testState.inboxRequestMock).not.toHaveBeenCalled();
    expect(amountInput.getAttribute('aria-invalid')).toBe('true');
    const alertNode = findFirstNode(container as unknown as FakeDomNode, (n) => n.getAttribute('role') === 'alert');
    expect(alertNode).not.toBeNull();

    // Now enter a valid amount and simulate server rejection (e.g. concurrent pending settlement)
    testState.inboxRequestMock.mockRejectedValue(new Error('ADVANCE_SETTLEMENT_PENDING'));
    await act(async () => {
      setInputValue(amountInput, '2000000');
    });
    await act(async () => {
      submitForm(form);
    });

    expect(testState.inboxRequestMock).toHaveBeenCalledTimes(1);
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect((container as unknown as FakeDomNode).textContent).toContain('ADVANCE_SETTLEMENT_PENDING');

    await act(async () => {
      root.unmount();
    });
  });
});

describe('SSR rendering & guardrails for TK 141 cash refund flow (#11952)', () => {
  it('renders AdvanceRefundProposalCard in vi and en with Dr Cash/Bank / Cr 141', () => {
    const refund: InboxAdvanceRefundPreview = {
      advanceId: VN_DISBURSED_ADVANCE.id,
      legalEntityId: VN_DISBURSED_ADVANCE.legalEntityId,
      partyId: VN_DISBURSED_ADVANCE.partyId,
      partyName: 'Nguyễn Minh An',
      date: '2026-12-20',
      amount: '7500000',
      total: '7500000',
      currency: 'VND',
      receiptAccount: '1121',
      note: 'Thu hoàn ứng tiền dư',
    };
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const htmlVi = renderToString(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <AdvanceRefundProposalCard
            refund={refund}
            slug="demo-org"
            accountName={(code) => (code === '141' ? 'Tạm ứng' : 'Tiền gửi ngân hàng')}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(htmlVi).toContain('data-testid="advance-refund-proposal-card"');
    expect(htmlVi).toContain('1121');
    expect(htmlVi).toContain('141');
    expect(htmlVi).not.toMatch(/Hỏi Ly|Ask Ly/i);
  });

  it('shows advance-refund-btn only on disbursed and partially_settled rows and obeys #1210 and AGPL neutrality', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const settledAdvance: EmployeeAdvanceView = {
      ...VN_DISBURSED_ADVANCE,
      id: '11111111-1111-4111-8111-111111111133',
      partyName: 'Lê Văn Bình',
      remainingAmount: '0',
      settledAmount: '10000000',
      status: 'settled',
    };
    const draftAdvance: EmployeeAdvanceView = {
      ...VN_DISBURSED_ADVANCE,
      id: '11111111-1111-4111-8111-111111111144',
      partyName: 'Phạm Thị Cúc',
      settledAmount: '0',
      remainingAmount: '10000000',
      status: 'draft',
    };

    qc.setQueryData(['org', 'get'], { role: 'owner' });
    qc.setQueryData(
      ['advanceRequests', 'list', { legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', limit: 200 }],
      {
        legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        items: [VN_DISBURSED_ADVANCE, INTL_DISBURSED_ADVANCE, settledAdvance, draftAdvance],
      },
    );
    qc.setQueryData(
      ['expenseClaims', 'list', { legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', limit: 200 }],
      { legalEntityId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', items: [] },
    );

    const html = renderToString(
      <QueryClientProvider client={qc}>
        <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
          <AccountingAdvancesPage />
        </IntlProvider>
      </QueryClientProvider>,
    );

    const refundBtnMatches = html.match(/data-testid="advance-refund-btn"/g) ?? [];
    expect(refundBtnMatches).toHaveLength(2);
    expect(html).toContain('Return cash refund: Nguyễn Minh An');
    expect(html).toContain('Return cash refund: Alex Rivera');
    expect(html).not.toContain('Return cash refund: Lê Văn Bình');
    expect(html).not.toContain('Return cash refund: Phạm Thị Cúc');

    const source = readFileSync(
      resolve(import.meta.dirname, '../src/routes/accounting-advances.tsx'),
      'utf8',
    );
    expect(source).not.toMatch(/Hỏi Ly|Ask Ly|An Nhan|An Nhân|\bDOS\b/i);
  });
});
