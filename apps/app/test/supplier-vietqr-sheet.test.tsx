// SPDX-License-Identifier: AGPL-3.0-only
// UI unit tests for Wave 6C-2B Supplier Payment VietQR Scan-to-Pay Sheet & Mobile Banking Flow (issue #10712).
// Covers fail-closed RBAC (owner/admin only), MFA step-up handoff via StepUpDialog, QR SVG render + copy + fallback,
// confirmVietqrHandover flow + query invalidation, SUPPLIER_PAYMENT_ALREADY_EXPORTED confirmation, 24h hold / unsupported bank /
// non-VND error banners with reduced-motion scrollIntoView, sensitive state cleanup on close/entity switch/unmount,
// zero React Query caching of sensitive VietQR payload, finalFocus preservation, AI-off deterministic UX, and vi/en i18n parity.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupplierPayment, SupplierPaymentVietQr } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  invalidateCalls: [] as unknown[],
  vietqrCalls: [] as Array<{ paymentId: string; reexport?: boolean }>,
  vietqrHandler: null as null | ((input: { paymentId: string; reexport?: boolean }) => Promise<SupplierPaymentVietQr>),
  handoverCalls: [] as Array<{ paymentId: string; reexport?: boolean }>,
  handoverHandler: null as null | ((input: { paymentId: string; reexport?: boolean }) => Promise<{ paymentId: string; marked: true }>),
  sheetMounts: 0,
  sheetUnmounts: 0,
  sheetOpenStates: [] as boolean[],
  sheetFinalFocus: undefined as unknown,
  stepUpProps: null as null | {
    open: boolean;
    action: string;
    onVerified: () => Promise<void> | void;
    onCancel: () => void;
    returnFocus?: (() => HTMLElement | null) | undefined;
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const invalidateQueries = vi.fn(async (arg?: unknown) => {
    testState.invalidateCalls.push(arg);
  });
  Object.defineProperty(testState.queryClient, 'invalidateQueries', { value: invalidateQueries });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({
            queryKey: path,
            queryFn: () => Promise.reject(new Error('not fetched')),
            retryOnMount: false,
          });
        }
        if (prop === 'mutationOptions') return (opts?: object) => ({ mutationFn: () => Promise.resolve(), ...opts });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  const client = {
    supplierPayment: {
      vietqr: async (input: { paymentId: string; reexport?: boolean }) => {
        testState.vietqrCalls.push(input);
        if (testState.vietqrHandler) return testState.vietqrHandler(input);
        return SAMPLE_VIETQR;
      },
      confirmVietqrHandover: async (input: { paymentId: string; reexport?: boolean }) => {
        testState.handoverCalls.push(input);
        if (testState.handoverHandler) return testState.handoverHandler(input);
        return { paymentId: input.paymentId, marked: true as const };
      },
    },
  };
  return {
    orpc: node([]),
    client,
    queryClient: testState.queryClient,
    apiFetch: () => Promise.reject(new Error('not called')),
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: (e: unknown) => (e as { code?: string } | null)?.code === 'STEP_UP_REQUIRED',
  };
});

// Stand-in for @ludy/ui Sheet in FakeDomNode (Base UI portals to body).
vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement: h, useEffect } = await import('react');
  return {
    Sheet: ({ open, onOpenChange, children }: { open?: boolean; onOpenChange?: (next: boolean) => void; children?: ReactNode }) => {
      testState.sheetOpenStates.push(Boolean(open));
      useEffect(() => {
        testState.sheetMounts += 1;
        return () => {
          testState.sheetUnmounts += 1;
        };
      }, []);
      return h(
        'div',
        { 'data-mock-sheet': open ? 'open' : 'closed', 'data-has-onchange': onOpenChange ? '1' : '0' },
        open ? children : null,
      );
    },
    SheetContent: ({
      children,
      finalFocus,
      closeLabel: _closeLabel,
      ...rest
    }: { children?: ReactNode; finalFocus?: unknown; closeLabel?: string } & Record<string, unknown>) => {
      testState.sheetFinalFocus = finalFocus;
      return h('div', { role: 'dialog', 'data-testid': rest['data-testid'] }, children);
    },
    SheetHeader: ({ children }: { children?: ReactNode }) => h('div', null, children),
    SheetBody: ({ children }: { children?: ReactNode }) => h('div', { 'data-slot': 'sheet-body' }, children),
    SheetFooter: ({ children }: { children?: ReactNode }) => h('div', { 'data-slot': 'sheet-footer' }, children),
    SheetTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    SheetDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
  };
});

// Stand-in for StepUpDialog so tests can drive MFA verification and cancellation deterministically.
vi.mock('../src/components/two-factor.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    StepUpPrompt: () => null,
    StepUpDialog: (props: {
      open: boolean;
      action: string;
      onVerified: () => Promise<void> | void;
      onCancel: () => void;
      returnFocus?: (() => HTMLElement | null) | undefined;
    }) => {
      testState.stepUpProps = props;
      if (!props.open) return null;
      return h(
        'div',
        { role: 'dialog', 'data-testid': 'mock-stepup-dialog' },
        h('p', null, props.action),
        h(
          'button',
          {
            type: 'button',
            'data-testid': 'mock-stepup-verify',
            onClick: () => {
              void props.onVerified();
            },
          },
          'Verify MFA',
        ),
        h(
          'button',
          {
            type: 'button',
            'data-testid': 'mock-stepup-cancel',
            onClick: () => props.onCancel(),
          },
          'Cancel MFA',
        ),
      );
    },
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
const { SupplierPaymentsPanel } = await import('../src/components/supplier-payments-panel.tsx');
const { SupplierVietQrSheet, classifyVietQrBlockedError, copyTextWithFallback } = await import(
  '../src/components/supplier-vietqr-sheet.tsx'
);

const PARTY_ID = '00000000-0000-4000-8000-0000000000e1';
const PAYMENT_ID = '00000000-0000-4000-8000-0000000000f1';

const BASE_PAYMENT: SupplierPayment = {
  id: PAYMENT_ID,
  partyId: PARTY_ID,
  purchaseDocumentId: '00000000-0000-4000-8000-0000000000d1',
  amount: '1500000',
  currency: 'VND',
  status: 'approved',
  bankName: 'Vietcombank',
  last4: '8901',
  approvedAt: '2026-12-10T03:00:00.000Z',
  payableAfter: null,
  holdReason: null,
  confirmedAt: null,
  confirmedChannel: null,
  staleAt: null,
  cancelledAt: null,
  paidAt: null,
  exportedAt: null,
  exportCount: 0,
};

const SAMPLE_VIETQR: SupplierPaymentVietQr = {
  paymentId: PAYMENT_ID,
  supplierName: 'Công ty TNHH Ánh Dương',
  bankName: 'Vietcombank',
  bankBin: '970436',
  accountNumber: '0011001238901',
  accountHolder: 'CONG TY TNHH ANH DUONG',
  amount: '1500000',
  currency: 'VND',
  memo: 'TTHDHD00042',
  qrPayload: '00020101021238570010A00000072701270006970436011300110012389010208QRIBFTTA5303704540715000005802VN62150811TTHDHD000426304ABCD',
  invoiceNumber: 'HD-00042',
  dueDate: '2026-12-25',
};

const NAMES = new Map([[PARTY_ID, 'Công ty TNHH Ánh Dương']]);

async function flushAsync(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function renderPanelHtml(options: {
  role?: 'owner' | 'admin' | 'member' | 'viewer' | undefined;
  payments?: SupplierPayment[] | undefined;
  locale?: 'vi' | 'en' | undefined;
}): string {
  setActiveLocale(options.locale ?? 'vi');
  testState.queryClient.clear();
  if (options.role) {
    testState.queryClient.setQueryData(['org', 'get'], { role: options.role });
  }
  testState.queryClient.setQueryData(['supplierPayment', 'list'], options.payments ?? [BASE_PAYMENT]);
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.queryClient}>
      <I18nProvider>
        <SupplierPaymentsPanel names={NAMES} legalEntityId="00000000-0000-4000-8000-0000000000a1" />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe('SupplierPaymentsPanel VietQR RBAC & AI-off deterministic entry (#10712)', () => {
  beforeEach(() => {
    testState.queryClient.clear();
  });

  it('shows 44px Quét VietQR button for owner and admin on approved VND payments, with zero Ask Ly UI', () => {
    for (const role of ['owner', 'admin'] as const) {
      const html = renderPanelHtml({ role, locale: 'vi' });
      expect(html, role).toContain('data-testid="supplier-payment-vietqr"');
      expect(html, role).toContain('Quét VietQR');
      expect(html, role).toContain('aria-label="Quét VietQR cho Công ty TNHH Ánh Dương"');
      expect(html, role).toContain('min-h-11');
      expect(html, role).not.toContain('Hỏi Ly');
      expect(html, role).not.toContain('Ask Ly');
    }
  });

  it('fails closed and hides Quét VietQR for viewer, member, and undefined/loading role', () => {
    expect(renderPanelHtml({ role: 'viewer' })).not.toContain('data-testid="supplier-payment-vietqr"');
    expect(renderPanelHtml({ role: 'member' })).not.toContain('data-testid="supplier-payment-vietqr"');
    expect(renderPanelHtml({ role: undefined })).not.toContain('data-testid="supplier-payment-vietqr"');
  });

  it('hides Quét VietQR on non-VND approved supplier payments', () => {
    const usdPayment: SupplierPayment = { ...BASE_PAYMENT, currency: 'USD', amount: '500' };
    const html = renderPanelHtml({ role: 'owner', payments: [usdPayment] });
    expect(html).not.toContain('data-testid="supplier-payment-vietqr"');
  });

  it('classifies blocked VietQR error codes including backend and alias codes', () => {
    expect(classifyVietQrBlockedError({ code: 'SUPPLIER_PAYMENT_HELD' })).toBe('hold');
    expect(classifyVietQrBlockedError({ code: 'SUPPLIER_PAYMENT_BANK_HOLD' })).toBe('hold');
    expect(classifyVietQrBlockedError({ code: 'SUPPLIER_PAYMENT_VIETQR_UNSUPPORTED_BANK' })).toBe('unsupported_bank');
    expect(classifyVietQrBlockedError({ code: 'SUPPLIER_PAYMENT_VIETQR_BANK_UNSUPPORTED' })).toBe('unsupported_bank');
    expect(classifyVietQrBlockedError({ code: 'SUPPLIER_PAYMENT_CURRENCY' })).toBe('currency');
    expect(classifyVietQrBlockedError({ code: 'OTHER' })).toBeNull();
  });

  it('keeps complete vi/en i18n parity for vendors.payments.vietqr', () => {
    const viKeys = Object.keys(viMessages.vendors.payments.vietqr).sort();
    const enKeys = Object.keys(en.vendors.payments.vietqr).sort();
    expect(viKeys).toEqual(enKeys);
    for (const key of viKeys) {
      const k = key as keyof typeof viMessages.vendors.payments.vietqr;
      expect(viMessages.vendors.payments.vietqr[k], `vi.${key}`).toBeTruthy();
      expect(en.vendors.payments.vietqr[k], `en.${key}`).toBeTruthy();
    }
  });
});

describe('SupplierVietQrSheet DOM flows (#10712)', () => {
  const dom = createScopedDomHarness();

  beforeEach(() => {
    setActiveLocale('vi');
    testState.queryClient.clear();
    testState.invalidateCalls.length = 0;
    testState.vietqrCalls.length = 0;
    testState.vietqrHandler = null;
    testState.handoverCalls.length = 0;
    testState.handoverHandler = null;
    testState.sheetMounts = 0;
    testState.sheetUnmounts = 0;
    testState.sheetOpenStates.length = 0;
    testState.sheetFinalFocus = undefined;
    testState.stepUpProps = null;
    dom.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
  });

  it('renders QR SVG, supplier details, copy with Clipboard API and execCommand fallback, and confirms handover', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText } },
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onClose = vi.fn();

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <SupplierVietQrSheet
              open
              payment={BASE_PAYMENT}
              supplierName="Công ty TNHH Ánh Dương"
              legalEntityId="00000000-0000-4000-8000-0000000000a1"
              onClose={onClose}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flushAsync();

    const rootNode = container as unknown as FakeDomNode;
    expect(testState.vietqrCalls).toEqual([{ paymentId: PAYMENT_ID }]);
    // Never cached in React Query cache.
    expect(testState.queryClient.getQueryCache().getAll()).toHaveLength(0);

    const svg = rootNode.querySelector('[data-testid="supplier-vietqr-svg"]');
    expect(svg).not.toBeNull();
    expect(rootNode.querySelector('[data-testid="supplier-vietqr-supplier"]')?.textContent).toBe('Công ty TNHH Ánh Dương');
    expect(rootNode.querySelector('[data-testid="supplier-vietqr-bank"]')?.textContent).toContain('Vietcombank');
    expect(rootNode.querySelector('[data-testid="supplier-vietqr-bank"]')?.textContent).toContain('970436');
    expect(rootNode.querySelector('[data-testid="supplier-vietqr-holder"]')?.textContent).toBe('CONG TY TNHH ANH DUONG');
    expect(rootNode.querySelector('[data-testid="supplier-vietqr-amount"]')?.textContent).toContain('1.500.000');
    const acctEl = rootNode.querySelector('[data-testid="supplier-vietqr-account-number"]');
    expect(acctEl?.textContent).toBe('0011001238901');
    expect(acctEl?.className).toContain('break-all');
    expect(rootNode.querySelector('[data-testid="supplier-vietqr-memo"]')?.textContent).toBe('TTHDHD00042');
    expect(rootNode.querySelector('[data-testid="supplier-vietqr-memo-hint"]')?.textContent).toContain('tự động đối khớp');

    // Wrapping badge class for 360px mobile safety.
    const invoiceBadge = rootNode.querySelector('[data-testid="supplier-vietqr-invoice-badge"]');
    expect(invoiceBadge?.className).toContain('h-auto');
    expect(invoiceBadge?.className).toContain('max-w-full');
    expect(invoiceBadge?.className).toContain('whitespace-normal');
    expect(invoiceBadge?.className).toContain('text-left');

    // Copy account number via Clipboard API.
    const copyAcctBtn = rootNode.querySelector('[data-testid="supplier-vietqr-copy-account"]') as FakeDomNode | null;
    expect(copyAcctBtn?.className).toContain('min-h-11');
    await act(async () => {
      copyAcctBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushAsync();
    expect(writeText).toHaveBeenCalledWith('0011001238901');
    expect(rootNode.querySelector('[data-testid="supplier-vietqr-copy-account-status"]')?.textContent).toBe('Đã sao chép');

    // Copy memo via execCommand fallback when Clipboard API is unavailable.
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });
    const execCommand = vi.fn(() => true);
    (globalThis.document as unknown as Record<string, unknown>).execCommand = execCommand;
    const copyMemoBtn = rootNode.querySelector('[data-testid="supplier-vietqr-copy-memo"]') as FakeDomNode | null;
    await act(async () => {
      copyMemoBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushAsync();
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(rootNode.querySelector('[data-testid="supplier-vietqr-copy-memo-status"]')?.textContent).toBe('Đã sao chép');

    // Explicit handover confirmation calls confirmVietqrHandover and invalidates supplierPayment queries.
    const confirmBtn = rootNode.querySelector('[data-testid="supplier-vietqr-confirm-handover"]') as FakeDomNode | null;
    expect(confirmBtn).not.toBeNull();
    expect(confirmBtn?.className).toContain('min-h-11');
    await act(async () => {
      confirmBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushAsync();

    expect(testState.handoverCalls).toEqual([{ paymentId: PAYMENT_ID }]);
    expect(testState.invalidateCalls).toHaveLength(1);
    expect(rootNode.querySelector('[data-testid="supplier-vietqr-handover-done"]')?.textContent).toContain('Đã đánh dấu');
    expect(rootNode.querySelector('[data-testid="supplier-vietqr-confirm-handover"]')).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  it('hands off STEP_UP_REQUIRED (403) to StepUpDialog and automatically opens QR sheet after MFA verification', async () => {
    let attempts = 0;
    testState.vietqrHandler = async () => {
      attempts += 1;
      if (attempts === 1) {
        throw Object.assign(new Error('Cần xác thực hai lớp'), { code: 'STEP_UP_REQUIRED', status: 403 });
      }
      return SAMPLE_VIETQR;
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onClose = vi.fn();

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <SupplierVietQrSheet open payment={BASE_PAYMENT} supplierName="Công ty TNHH Ánh Dương" onClose={onClose} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flushAsync();

    const rootNode = container as unknown as FakeDomNode;
    // StepUpDialog is open and PeekSheet yielded so modals never overlap.
    expect(rootNode.querySelector('[data-testid="mock-stepup-dialog"]')).not.toBeNull();
    expect(rootNode.querySelector('[data-testid="supplier-vietqr-sheet"]')).toBeNull();

    const verifyBtn = rootNode.querySelector('[data-testid="mock-stepup-verify"]') as FakeDomNode | null;
    await act(async () => {
      verifyBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushAsync();

    expect(testState.vietqrCalls).toHaveLength(2);
    expect(rootNode.querySelector('[data-testid="mock-stepup-dialog"]')).toBeNull();
    expect(rootNode.querySelector('[data-testid="supplier-vietqr-svg"]')).not.toBeNull();

    // Handover MFA step-up retry also works seamlessly if MFA expired while scanning.
    let handoverAttempts = 0;
    testState.handoverHandler = async (input) => {
      handoverAttempts += 1;
      if (handoverAttempts === 1) {
        throw Object.assign(new Error('Cần xác thực hai lớp'), { code: 'STEP_UP_REQUIRED', status: 403 });
      }
      return { paymentId: input.paymentId, marked: true };
    };

    const confirmBtn = rootNode.querySelector('[data-testid="supplier-vietqr-confirm-handover"]') as FakeDomNode | null;
    await act(async () => {
      confirmBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushAsync();
    expect(rootNode.querySelector('[data-testid="mock-stepup-dialog"]')).not.toBeNull();

    const verifyBtn2 = rootNode.querySelector('[data-testid="mock-stepup-verify"]') as FakeDomNode | null;
    await act(async () => {
      verifyBtn2!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushAsync();
    expect(testState.handoverCalls).toHaveLength(2);
    expect(rootNode.querySelector('[data-testid="supplier-vietqr-handover-done"]')).not.toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  it('requires explicit confirmation on SUPPLIER_PAYMENT_ALREADY_EXPORTED (409) before calling with reexport: true', async () => {
    testState.vietqrHandler = async (input) => {
      if (!input.reexport) {
        throw Object.assign(new Error('Khoản chi đã xuất trước đó'), {
          code: 'SUPPLIER_PAYMENT_ALREADY_EXPORTED',
          status: 409,
          data: { paymentId: input.paymentId, exportedAt: '2026-12-19T08:00:00.000Z' },
        });
      }
      return SAMPLE_VIETQR;
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <SupplierVietQrSheet open payment={BASE_PAYMENT} supplierName="Công ty TNHH Ánh Dương" onClose={() => undefined} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flushAsync();

    const rootNode = container as unknown as FakeDomNode;
    const warning = rootNode.querySelector('[data-testid="supplier-vietqr-already-exported"]');
    expect(warning).not.toBeNull();
    expect(warning?.textContent).toContain('đã xuất/quét trước đó');
    expect(rootNode.querySelector('[data-testid="supplier-vietqr-svg"]')).toBeNull();

    const reexportBtn = rootNode.querySelector('[data-testid="supplier-vietqr-reexport-confirm"]') as FakeDomNode | null;
    expect(reexportBtn?.className).toContain('min-h-11');
    await act(async () => {
      reexportBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushAsync();

    expect(testState.vietqrCalls).toEqual([{ paymentId: PAYMENT_ID }, { paymentId: PAYMENT_ID, reexport: true }]);
    expect(rootNode.querySelector('[data-testid="supplier-vietqr-svg"]')).not.toBeNull();

    // Confirming handover after reexport carries reexport: true automatically.
    const confirmBtn = rootNode.querySelector('[data-testid="supplier-vietqr-confirm-handover"]') as FakeDomNode | null;
    await act(async () => {
      confirmBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushAsync();
    expect(testState.handoverCalls).toEqual([{ paymentId: PAYMENT_ID, reexport: true }]);

    await act(async () => {
      root.unmount();
    });
  });

  it('shows clear Vietnamese guidance banners for 24h hold, unsupported bank BIN, and non-VND currency with reduced-motion scrollIntoView', async () => {
    const scrollIntoViewMock = vi.fn();
    Object.defineProperty(FakeDomNode.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: scrollIntoViewMock,
    });
    Object.defineProperty(globalThis.window, 'matchMedia', {
      configurable: true,
      value: () => ({ matches: true, addEventListener: () => undefined, removeEventListener: () => undefined }),
    });

    const heldPayment: SupplierPayment = {
      ...BASE_PAYMENT,
      payableAfter: '2026-12-21T09:00:00.000Z',
      holdReason: 'new_account',
    };
    testState.vietqrHandler = async () => {
      throw Object.assign(new Error('Đang giữ 24 giờ'), { code: 'SUPPLIER_PAYMENT_HELD', status: 409 });
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <I18nProvider>
              <SupplierVietQrSheet open payment={heldPayment} supplierName="Công ty TNHH Ánh Dương" onClose={() => undefined} />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      await flushAsync();

      const rootNode = container as unknown as FakeDomNode;
      expect(rootNode.querySelector('[data-testid="supplier-vietqr-blocked-hold"]')?.textContent).toContain('24 giờ');
      expect(rootNode.querySelector('[data-testid="supplier-vietqr-hold-until"]')).not.toBeNull();
      expect(scrollIntoViewMock).toHaveBeenCalledWith({ behavior: 'auto', block: 'nearest' });

      // Unsupported bank BIN banner.
      testState.vietqrHandler = async () => {
        throw Object.assign(new Error('Chưa hỗ trợ BIN'), { code: 'SUPPLIER_PAYMENT_VIETQR_UNSUPPORTED_BANK', status: 422 });
      };
      const otherPayment: SupplierPayment = { ...BASE_PAYMENT, id: '00000000-0000-4000-8000-0000000000f2', bankName: 'Cake by VPBank' };
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <I18nProvider>
              <SupplierVietQrSheet open payment={otherPayment} supplierName="Công ty TNHH Ánh Dương" onClose={() => undefined} />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      await flushAsync();
      expect(rootNode.querySelector('[data-testid="supplier-vietqr-blocked-bank"]')?.textContent).toContain('Cake by VPBank');

      // Non-VND currency fails closed client-side without calling server.
      const callsBeforeUsd = testState.vietqrCalls.length;
      const usdPayment: SupplierPayment = { ...BASE_PAYMENT, id: '00000000-0000-4000-8000-0000000000f3', currency: 'USD' };
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.queryClient}>
            <I18nProvider>
              <SupplierVietQrSheet open payment={usdPayment} supplierName="Công ty TNHH Ánh Dương" onClose={() => undefined} />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      await flushAsync();
      expect(testState.vietqrCalls.length).toBe(callsBeforeUsd);
      expect(rootNode.querySelector('[data-testid="supplier-vietqr-blocked-currency"]')?.textContent).toContain('USD');
    } finally {
      delete (FakeDomNode.prototype as unknown as Record<string, unknown>).scrollIntoView;
      await act(async () => {
        root.unmount();
      });
    }
  });

  it('clears sensitive bank/QR state on close and entity switch, ignores stale in-flight replies, and preserves finalFocus', async () => {
    const triggerEl = document.createElement('button') as unknown as HTMLElement;
    const finalFocus = vi.fn(() => triggerEl);
    const onClose = vi.fn();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    // 1. Open and load VietQR.
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <SupplierVietQrSheet
              open
              payment={BASE_PAYMENT}
              supplierName="Công ty TNHH Ánh Dương"
              legalEntityId="00000000-0000-4000-8000-0000000000a1"
              onClose={onClose}
              finalFocus={finalFocus}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flushAsync();

    const rootNode = container as unknown as FakeDomNode;
    expect(rootNode.querySelector('[data-testid="supplier-vietqr-account-number"]')?.textContent).toBe('0011001238901');
    expect(testState.sheetMounts).toBe(1);
    expect(testState.sheetUnmounts).toBe(0);
    expect(typeof testState.sheetFinalFocus).toBe('function');
    const resolvedFocus = (testState.sheetFinalFocus as (reason: unknown) => unknown)('escape-key');
    expect(resolvedFocus).toBe(triggerEl);

    // 2. Close sheet: Sheet stays mounted (0 unmounts) for Base UI finalFocus lifecycle, and sensitive DOM clears immediately.
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <SupplierVietQrSheet
              open={false}
              payment={null}
              supplierName=""
              legalEntityId="00000000-0000-4000-8000-0000000000a1"
              onClose={onClose}
              finalFocus={finalFocus}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flushAsync();
    expect(testState.sheetMounts).toBe(1);
    expect(testState.sheetUnmounts).toBe(0);
    expect(rootNode.querySelector('[data-testid="supplier-vietqr-account-number"]')).toBeNull();
    expect(rootNode.querySelector('[data-testid="supplier-vietqr-svg"]')).toBeNull();

    // 3. Reopen with a slow request, then switch legal entity before it resolves -> stale response is discarded and onClose fires.
    let resolveSlow: ((v: SupplierPaymentVietQr) => void) | null = null;
    testState.vietqrHandler = () =>
      new Promise<SupplierPaymentVietQr>((resolve) => {
        resolveSlow = resolve;
      });
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <SupplierVietQrSheet
              open
              payment={BASE_PAYMENT}
              supplierName="Công ty TNHH Ánh Dương"
              legalEntityId="00000000-0000-4000-8000-0000000000a1"
              onClose={onClose}
              finalFocus={finalFocus}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flushAsync();
    expect(resolveSlow).not.toBeNull();

    // Switch legal entity.
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <SupplierVietQrSheet
              open
              payment={BASE_PAYMENT}
              supplierName="Công ty TNHH Ánh Dương"
              legalEntityId="00000000-0000-4000-8000-0000000000a2"
              onClose={onClose}
              finalFocus={finalFocus}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Late resolution from previous entity must be ignored.
    await act(async () => {
      resolveSlow?.(SAMPLE_VIETQR);
    });
    await flushAsync();
    expect(rootNode.querySelector('[data-testid="supplier-vietqr-account-number"]')).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  it('clears QR data and refreshes queries when handover fails with terminal eligibility errors (e.g. cancelled or account changed)', async () => {
    testState.handoverHandler = async () => {
      throw Object.assign(new Error('Khoản chi không còn ở trạng thái đã duyệt'), {
        code: 'SUPPLIER_PAYMENT_NOT_APPROVED',
        status: 409,
      });
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <SupplierVietQrSheet open payment={BASE_PAYMENT} supplierName="Công ty TNHH Ánh Dương" onClose={() => undefined} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flushAsync();

    const rootNode = container as unknown as FakeDomNode;
    expect(rootNode.querySelector('[data-testid="supplier-vietqr-svg"]')).not.toBeNull();

    const confirmBtn = rootNode.querySelector('[data-testid="supplier-vietqr-confirm-handover"]') as FakeDomNode | null;
    await act(async () => {
      confirmBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flushAsync();

    // Invalidated QR and bank details must be wiped immediately so user cannot scan a cancelled/changed payment.
    expect(rootNode.querySelector('[data-testid="supplier-vietqr-svg"]')).toBeNull();
    expect(rootNode.querySelector('[data-testid="supplier-vietqr-account-number"]')).toBeNull();
    expect(rootNode.querySelector('[data-testid="supplier-vietqr-error"]')?.textContent).toContain('không còn ở trạng thái đã duyệt');
    expect(testState.invalidateCalls).toHaveLength(1);

    await act(async () => {
      root.unmount();
    });
  });

  it('copyTextWithFallback returns false cleanly when both Clipboard API and execCommand are unavailable', async () => {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });
    delete (globalThis.document as unknown as Record<string, unknown>).execCommand;
    expect(await copyTextWithFallback('0011001238901')).toBe(false);
    expect(await copyTextWithFallback('')).toBe(false);
  });
});
