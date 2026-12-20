// SPDX-License-Identifier: AGPL-3.0-only
// UI unit tests for Wave 6B-2 Net-of-Fee Bank Settlement 1-click dialog, candidate banner,
// AI-off deterministic fallback, RBAC gating, and Inbox VoucherCard preview (issue #10433).
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BankFeeSettlementCandidate, BankMatchWithFeeResult, CashVoucherProposal } from '@ludy/kernel-contract';
import type { ChartAccount } from '../src/lib/accounts.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  invalidateCalls: 0,
  matchWithFeeCalls: [] as Array<Record<string, unknown>>,
  matchWithFeeError: null as unknown,
  matchWithFeeResult: null as BankMatchWithFeeResult | null,
  dialogMounts: 0,
  dialogUnmounts: 0,
  dialogOpenStates: [] as boolean[],
  dialogFinalFocus: undefined as unknown,
  dialogOnOpenChangeComplete: undefined as ((open: boolean) => void) | undefined,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children?: ReactNode; to: string } & Record<string, unknown>) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const invalidateQueries = vi.fn(async () => {
    testState.invalidateCalls += 1;
  });
  Object.defineProperty(testState.queryClient, 'invalidateQueries', { value: invalidateQueries });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  const client = {
    bank: {
      matchWithFee: async (input: Record<string, unknown>) => {
        testState.matchWithFeeCalls.push(input);
        if (testState.matchWithFeeError) throw testState.matchWithFeeError;
        return (
          testState.matchWithFeeResult ?? {
            proposalId: '00000000-0000-4000-8000-000000000999',
            direction: 'ar_net_of_fee',
            bankLineId: String(input.bankLineId),
            documentId: String(input.documentId),
            partyId: '00000000-0000-4000-8000-0000000000p1',
            cashAccount: '1121',
            controlAccount: '131',
            feeAccount: String(input.feeAccount ?? '6425'),
            feeAccountSource: 'explicit',
            bankAmount: '9989000',
            invoiceOpenAmount: '10000000',
            feeAmount: '11000',
            remainingOpenAmount: '0',
          }
        );
      },
    },
  };
  return {
    orpc: node([]),
    client,
    queryClient: testState.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    fetchFile: vi.fn(),
    isStepUpRequired: () => false,
  };
});

// Stand-in for @ludy/ui Dialog in FakeDomNode (the real Base UI dialog portals to body).
vi.mock('@ludy/ui/components/dialog', async () => {
  const { cloneElement, createElement: h, isValidElement, useEffect } = await import('react');
  return {
    Dialog: ({
      open,
      onOpenChangeComplete,
      children,
    }: {
      open?: boolean;
      onOpenChangeComplete?: (open: boolean) => void;
      children?: ReactNode;
    }) => {
      testState.dialogOpenStates.push(Boolean(open));
      testState.dialogOnOpenChangeComplete = onOpenChangeComplete;
      useEffect(() => {
        testState.dialogMounts += 1;
        return () => {
          testState.dialogUnmounts += 1;
        };
      }, []);
      return h('div', { 'data-mock-dialog': open ? 'open' : 'closed' }, open ? children : null);
    },
    DialogContent: ({ children, finalFocus, ...rest }: { children?: ReactNode; finalFocus?: unknown } & Record<string, unknown>) => {
      testState.dialogFinalFocus = finalFocus;
      return h('div', { role: 'dialog', 'data-testid': rest['data-testid'] }, children);
    },
    DialogHeader: ({ children }: { children?: ReactNode }) => h('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => h('div', null, children),
    DialogClose: ({ render, children }: { render?: ReactElement; children?: ReactNode }) =>
      isValidElement(render) ? cloneElement(render, {}, children) : h('button', { type: 'button' }, children),
    DialogTrigger: ({ children }: { children?: ReactNode }) => h('span', null, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { previewVoucherJournal } = await import('../src/lib/vouchers.ts');
const {
  allowedFeeAccounts,
  BankFeeSettlementBanner,
  BankFeeSettlementDialog,
  buildFeePreviewLines,
} = await import('../src/components/bank-fee-settlement-dialog.tsx');
const { VoucherCard } = await import('../src/components/proposal-detail.tsx');

const ACCOUNTS: ChartAccount[] = [
  { code: '1121', name: 'Tiền Việt Nam', parentCode: '112', rootCode: '1121', active: true, custom: false },
  { code: '131', name: 'Phải thu của khách hàng', parentCode: null, rootCode: '131', active: true, custom: false },
  { code: '331', name: 'Phải trả cho người bán', parentCode: null, rootCode: '331', active: true, custom: false },
  { code: '6421', name: 'Chi phí bán hàng', parentCode: '642', rootCode: '6421', active: true, custom: false },
  { code: '6422', name: 'Chi phí quản lý doanh nghiệp', parentCode: '642', rootCode: '6422', active: true, custom: false },
  { code: '6425', name: 'Thuế, phí và lệ phí', parentCode: '642', rootCode: '6425', active: true, custom: false },
  { code: '6425.1', name: 'Phí cổng thanh toán VNPay', parentCode: '6425', rootCode: '6425', active: true, custom: true },
  { code: '6427', name: 'Chi phí dịch vụ mua ngoài', parentCode: '642', rootCode: '6427', active: false, custom: false },
  { code: '635', name: 'Chi phí tài chính', parentCode: null, rootCode: '635', active: true, custom: false },
];

const AR_CANDIDATE: BankFeeSettlementCandidate = {
  bankLineId: '00000000-0000-4000-8000-0000000000a1',
  bankAccount: '1121',
  date: '2026-12-15',
  bankDescription: 'VNPAY thanh toan HD 00042 tru phi',
  bankAmount: '9989000',
  direction: 'ar_net_of_fee',
  documentId: '00000000-0000-4000-8000-0000000000d1',
  invoiceSeries: '1C26T',
  invoiceNumber: '00042',
  invoiceDate: '2026-12-10',
  partyId: '00000000-0000-4000-8000-0000000000p1',
  partyName: 'Công ty TNHH An Phát',
  invoiceOpenAmount: '10000000',
  feeAmount: '11000',
  feeRatePct: '0.11',
  toleranceMax: '200000',
  suggestedFeeAccount: '6425',
  feeAccountSource: 'learned',
  controlAccount: '131',
  confidence: 'high',
  confidenceReasons: ['invoice_ref', 'gateway_hint'],
  journalPreview: [
    { lineNo: 1, accountCode: '1121', debit: '9989000', credit: '0', partyLine: false, memo: 'Thu tiền HĐ 1C26T/00042' },
    { lineNo: 2, accountCode: '6425', debit: '11000', credit: '0', partyLine: false, memo: 'Phí ngân hàng / cổng thanh toán HĐ 1C26T/00042' },
    { lineNo: 3, accountCode: '131', debit: '0', credit: '10000000', partyLine: true, memo: 'Tất toán công nợ phải thu HĐ 1C26T/00042' },
  ],
};

const AP_CANDIDATE: BankFeeSettlementCandidate = {
  bankLineId: '00000000-0000-4000-8000-0000000000a2',
  bankAccount: '1121',
  date: '2026-12-16',
  bankDescription: 'CK tra NCC HD 00099 kem phi',
  bankAmount: '5022000',
  direction: 'ap_plus_fee',
  documentId: '00000000-0000-4000-8000-0000000000d2',
  invoiceSeries: '1C26M',
  invoiceNumber: '00099',
  invoiceDate: '2026-12-12',
  partyId: '00000000-0000-4000-8000-0000000000p2',
  partyName: 'Công ty CP Minh Long',
  invoiceOpenAmount: '5000000',
  feeAmount: '22000',
  feeRatePct: '0.44',
  toleranceMax: '100000',
  suggestedFeeAccount: '6425',
  feeAccountSource: 'default',
  controlAccount: '331',
  confidence: 'medium',
  confidenceReasons: ['party_name'],
  journalPreview: [
    { lineNo: 1, accountCode: '331', debit: '5000000', credit: '0', partyLine: true, memo: 'Tất toán công nợ phải trả HĐ 1C26M/00099' },
    { lineNo: 2, accountCode: '6425', debit: '22000', credit: '0', partyLine: false, memo: 'Phí ngân hàng / cổng thanh toán HĐ 1C26M/00099' },
    { lineNo: 3, accountCode: '1121', debit: '0', credit: '5022000', partyLine: false, memo: 'Chi thanh toán HĐ 1C26M/00099' },
  ],
};

async function flushAsync(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('Wave 6B-2 net-of-fee helpers and journal preview (#10433)', () => {
  it('filters fee account options strictly to active allowlist roots and sub-accounts', () => {
    const options = allowedFeeAccounts(ACCOUNTS, '6425');
    expect(options.map((a) => a.code)).toEqual(['6422', '6425', '6425.1', '635']);
    expect(allowedFeeAccounts([], '6425').map((a) => a.code)).toEqual(['6425']);
  });

  it('updates only the fee debit line when overriding the fee account in preview', () => {
    const updated = buildFeePreviewLines(AR_CANDIDATE, '6422');
    expect(updated.map((l) => [l.accountCode, l.debit, l.credit])).toEqual([
      ['1121', '9989000', '0'],
      ['6422', '11000', '0'],
      ['131', '0', '10000000'],
    ]);
  });

  it('builds balanced 3-line journal preview for AR and AP feeSettlement vouchers', () => {
    const ar = previewVoucherJournal({
      type: 'bank_credit',
      cashAccount: '1121',
      lines: [{ account: '131', amount: '9989000', memo: 'Tất toán HĐ 1C26T/00042' }],
      feeSettlement: {
        documentId: AR_CANDIDATE.documentId,
        feeAccount: '6425',
        feeAmount: '11000',
        invoiceOpenAmount: '10000000',
      },
    });
    expect(ar).toEqual([
      { accountCode: '1121', debit: '9989000', credit: '0' },
      { accountCode: '6425', debit: '11000', credit: '0', memo: 'Phí ngân hàng / cổng thanh toán' },
      { accountCode: '131', debit: '0', credit: '10000000', memo: 'Tất toán HĐ 1C26T/00042' },
    ]);

    const ap = previewVoucherJournal({
      type: 'bank_debit',
      cashAccount: '1121',
      lines: [{ account: '331', amount: '5022000', memo: 'Tất toán HĐ 1C26M/00099' }],
      feeSettlement: {
        documentId: AP_CANDIDATE.documentId,
        feeAccount: '6422',
        feeAmount: '22000',
        invoiceOpenAmount: '5000000',
      },
    });
    expect(ap).toEqual([
      { accountCode: '331', debit: '5000000', credit: '0', memo: 'Tất toán HĐ 1C26M/00099' },
      { accountCode: '6422', debit: '22000', credit: '0', memo: 'Phí ngân hàng / cổng thanh toán' },
      { accountCode: '1121', debit: '0', credit: '5022000' },
    ]);
  });
});

describe('BankFeeSettlementBanner (#10433)', () => {
  beforeEach(() => {
    setActiveLocale('vi');
  });

  it('renders candidate badge, 1-click button with 44px touch target, and read-only Ly badge when AI is on (zero Ask Ly UI)', () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={testState.queryClient}>
        <I18nProvider>
          <BankFeeSettlementBanner candidates={[AR_CANDIDATE]} canMatch aiEnabled onSelect={() => undefined} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="bank-fee-settlement-badge"');
    expect(html).toContain('h-auto max-w-full whitespace-normal text-left');
    expect(html).toContain('Chênh lệch phí');
    expect(html).toContain('11.000');
    expect(html).toContain('TK 6425');
    expect(html).toContain('1C26T/00042');
    expect(html).toContain('Công ty TNHH An Phát');
    expect(html).toContain('data-testid="bank-fee-settlement-open"');
    expect(html).toContain('Khớp &amp; tách phí');
    expect(html).toContain('min-h-11');
    expect(html).toContain('data-testid="bank-fee-settlement-ly-badge"');
    expect(html).not.toContain('Hỏi Ly');
    expect(html).not.toContain('Ask Ly');
  });

  it('works 100% deterministically with AI off (omits Ly badge, keeps badge and 1-click button)', () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={testState.queryClient}>
        <I18nProvider>
          <BankFeeSettlementBanner candidates={[AR_CANDIDATE]} canMatch aiEnabled={false} onSelect={() => undefined} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="bank-fee-settlement-badge"');
    expect(html).toContain('data-testid="bank-fee-settlement-open"');
    expect(html).not.toContain('data-testid="bank-fee-settlement-ly-badge"');
  });

  it('hides the 1-click button when viewer lacks match permission (RBAC)', () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={testState.queryClient}>
        <I18nProvider>
          <BankFeeSettlementBanner candidates={[AR_CANDIDATE]} canMatch={false} aiEnabled={false} onSelect={() => undefined} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="bank-fee-settlement-badge"');
    expect(html).not.toContain('data-testid="bank-fee-settlement-open"');
  });
});

describe('BankFeeSettlementDialog DOM interactions (#10433)', () => {
  const dom = createScopedDomHarness();

  beforeEach(() => {
    setActiveLocale('vi');
    testState.invalidateCalls = 0;
    testState.matchWithFeeCalls.length = 0;
    testState.matchWithFeeError = null;
    testState.matchWithFeeResult = null;
    testState.dialogMounts = 0;
    testState.dialogUnmounts = 0;
    testState.dialogOpenStates.length = 0;
    testState.dialogFinalFocus = undefined;
    testState.dialogOnOpenChangeComplete = undefined;
    dom.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
  });

  it('displays AR Debit/Credit breakdown, supports fee account override, submits RPC, and invalidates queries', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onSuccess = vi.fn();
    const onOpenChange = vi.fn();

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <BankFeeSettlementDialog
              candidate={AR_CANDIDATE}
              accounts={ACCOUNTS}
              legalEntityId="00000000-0000-4000-8000-0000000000e1"
              open
              onOpenChange={onOpenChange}
              onSuccess={onSuccess}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    const rootNode = container as unknown as FakeDomNode;
    const formula = rootNode.querySelector('[data-testid="bank-fee-dialog-formula"]');
    expect(formula?.textContent).toBe('Nợ 1121 + Nợ 6425 / Có 131');
    expect(formula?.className).toContain('h-auto');
    expect(formula?.className).toContain('max-w-full');
    expect(formula?.className).toContain('whitespace-normal');
    expect(formula?.className).toContain('text-left');

    const selectWrapper = rootNode.querySelector('[data-slot="native-select-wrapper"]');
    expect(selectWrapper?.className).toContain('[&_select]:min-h-11');
    expect(selectWrapper?.className).not.toMatch(/(?:^|\s)min-h-11(?:\s|$)/);

    const select = rootNode.querySelector('[data-testid="bank-fee-account-select"]') as FakeDomNode | null;
    expect(select).not.toBeNull();
    await act(async () => {
      select!.value = '6422';
      select!.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });

    expect(rootNode.querySelector('[data-testid="bank-fee-dialog-formula"]')?.textContent).toBe('Nợ 1121 + Nợ 6422 / Có 131');

    const confirmBtn = rootNode.querySelector('[data-testid="bank-fee-settlement-confirm"]') as FakeDomNode | null;
    expect(confirmBtn).not.toBeNull();
    await act(async () => {
      confirmBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushAsync();

    expect(testState.matchWithFeeCalls).toHaveLength(1);
    expect(testState.matchWithFeeCalls[0]).toMatchObject({
      bankLineId: AR_CANDIDATE.bankLineId,
      documentId: AR_CANDIDATE.documentId,
      feeAccount: '6422',
      legalEntityId: '00000000-0000-4000-8000-0000000000e1',
    });
    expect(testState.invalidateCalls).toBe(6);
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);

    await act(async () => {
      root.unmount();
    });
  });

  it('shows accessible error banner inside open dialog on RPC refusal and rotates idempotency key for retry', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onSuccess = vi.fn();
    const onOpenChange = vi.fn();
    testState.matchWithFeeError = Object.assign(new Error('Kỳ kế toán đã khóa'), { status: 422, code: 'PERIOD_LOCKED' });

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <BankFeeSettlementDialog
              candidate={AP_CANDIDATE}
              accounts={ACCOUNTS}
              open
              onOpenChange={onOpenChange}
              onSuccess={onSuccess}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    const rootNode = container as unknown as FakeDomNode;
    expect(rootNode.querySelector('[data-testid="bank-fee-dialog-formula"]')?.textContent).toBe('Nợ 331 + Nợ 6425 / Có 1121');

    const confirmBtn = rootNode.querySelector('[data-testid="bank-fee-settlement-confirm"]') as FakeDomNode | null;
    await act(async () => {
      confirmBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushAsync();

    const errBanner = rootNode.querySelector('[data-testid="bank-fee-settlement-error"]');
    expect(errBanner).not.toBeNull();
    expect(errBanner?.textContent).toContain('Kỳ kế toán đã khóa');
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(onSuccess).not.toHaveBeenCalled();

    // Retry succeeds with a freshly rotated idempotency key.
    const firstKey = testState.matchWithFeeCalls[0]?.idempotencyKey;
    testState.matchWithFeeError = null;
    await act(async () => {
      confirmBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushAsync();

    expect(testState.matchWithFeeCalls).toHaveLength(2);
    expect(testState.matchWithFeeCalls[1]?.idempotencyKey).not.toBe(firstKey);
    expect(onSuccess).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
  });

  it('keeps Dialog mounted with finalFocus when candidate clears to null on close (P1-7, #10570)', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const triggerEl = document.createElement('button');
    document.body.appendChild(triggerEl);
    const finalFocus = vi.fn(() => triggerEl);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <BankFeeSettlementDialog
              candidate={AR_CANDIDATE}
              accounts={ACCOUNTS}
              open
              onOpenChange={() => undefined}
              finalFocus={finalFocus}
              onSuccess={() => undefined}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    expect(testState.dialogMounts).toBe(1);
    expect(testState.dialogUnmounts).toBe(0);
    expect(testState.dialogFinalFocus).toBe(finalFocus);

    // Parent clears candidate to null and sets open=false on close: Dialog must stay mounted
    // so Base UI can run its close lifecycle and invoke finalFocus.
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <BankFeeSettlementDialog
              candidate={null}
              accounts={ACCOUNTS}
              open={false}
              onOpenChange={() => undefined}
              finalFocus={finalFocus}
              onSuccess={() => undefined}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    expect(testState.dialogMounts).toBe(1);
    expect(testState.dialogUnmounts).toBe(0);
    expect(testState.dialogOpenStates.at(-1)).toBe(false);
    expect(typeof testState.dialogOnOpenChangeComplete).toBe('function');

    await act(async () => {
      testState.dialogOnOpenChangeComplete?.(false);
    });

    expect(testState.dialogMounts).toBe(1);
    expect(testState.dialogUnmounts).toBe(0);

    await act(async () => {
      root.unmount();
    });
  });
});

describe('Inbox VoucherCard net-of-fee preview (#10433)', () => {
  const accountName = (code: string) => ACCOUNTS.find((a) => a.code === code)?.name ?? '';

  beforeEach(() => {
    setActiveLocale('vi');
  });

  it('renders AR net-of-fee Debit/Credit preview card and balanced 3-line journal', () => {
    const voucher: CashVoucherProposal = {
      type: 'bank_credit',
      date: '2026-12-15',
      cashAccount: '1121',
      party: { id: AR_CANDIDATE.partyId, name: AR_CANDIDATE.partyName, taxCode: '0312345678' },
      personName: null,
      description: 'Thu tiền HĐ 1C26T/00042 (trừ phí ngân hàng 11000 đ)',
      lines: [{ account: '131', amount: '9989000', memo: 'Tất toán công nợ phải thu HĐ 1C26T/00042' }],
      total: '9989000',
      bankLineId: AR_CANDIDATE.bankLineId,
      feeSettlement: {
        documentId: AR_CANDIDATE.documentId,
        feeAccount: '6425',
        feeAmount: '11000',
        invoiceOpenAmount: '10000000',
      },
    };
    const html = renderToStaticMarkup(
      <QueryClientProvider client={testState.queryClient}>
        <I18nProvider>
          <VoucherCard voucher={voucher} code={null} slug="acme" accountName={accountName} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="voucher-fee-settlement"');
    expect(html).toContain('h-auto max-w-full whitespace-normal text-left');
    expect(html).toContain('Nợ 1121 + Nợ 6425 / Có 131');
    expect(html).toContain('11.000');
    expect(html).toContain('10.000.000');
    expect(html).toContain('9.989.000');
    expect(html).toContain('Tất toán công nợ phải thu HĐ 1C26T/00042');
  });

  it('renders AP gross-of-fee Debit/Credit preview card and balanced 3-line journal', () => {
    const voucher: CashVoucherProposal = {
      type: 'bank_debit',
      date: '2026-12-16',
      cashAccount: '1121',
      party: { id: AP_CANDIDATE.partyId, name: AP_CANDIDATE.partyName, taxCode: null },
      personName: null,
      description: 'Chi thanh toán HĐ 1C26M/00099 (kèm phí ngân hàng 22000 đ)',
      lines: [{ account: '331', amount: '5022000', memo: 'Tất toán công nợ phải trả HĐ 1C26M/00099' }],
      total: '5022000',
      bankLineId: AP_CANDIDATE.bankLineId,
      feeSettlement: {
        documentId: AP_CANDIDATE.documentId,
        feeAccount: '6425',
        feeAmount: '22000',
        invoiceOpenAmount: '5000000',
      },
    };
    const html = renderToStaticMarkup(
      <QueryClientProvider client={testState.queryClient}>
        <I18nProvider>
          <VoucherCard voucher={voucher} code={null} slug="acme" accountName={accountName} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="voucher-fee-settlement"');
    expect(html).toContain('Nợ 331 + Nợ 6425 / Có 1121');
    expect(html).toContain('22.000');
    expect(html).toContain('5.000.000');
    expect(html).toContain('5.022.000');
  });
});
