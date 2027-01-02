// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for OrderPaymentPanel stale payment-reminder draft guards (#12425):
// - clears and hides reminderDraft immediately when paymentInfo transitions to paid, proposed,
//   or hasPartialCollection = true, and does not resurrect it if status later returns to unpaid;
// - drops late-resolving draftPaymentReminder responses once the order is paid, pending confirmation,
//   partially collected, or its milestone schedule was replaced/cleared, without inserting into the reply composer;
// - clears an active draft and cancels an in-flight draft request when confirmPayment succeeds or
//   syncPaymentMatches finds a match proposal;
// - hides the milestone-level draft-reminder button when the order is ineligible.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  OrderLinkCreated,
  OrderPaymentInfo,
  OrderPaymentReminderDraft,
  SalesOrderPaymentMilestone,
  SalesOrderStatus,
} from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ORDER_ID = '00000000-0000-4000-8000-000000000101';
const CONV_ID = '00000000-0000-4000-8000-000000000102';
const LINK_ID = '00000000-0000-4000-8000-000000000103';
const MS_ID_1 = '00000000-0000-4000-8000-000000000201';
const MS_ID_2 = '00000000-0000-4000-8000-000000000202';
const VALID_TOKEN = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMilestone(overrides: Partial<SalesOrderPaymentMilestone> = {}): SalesOrderPaymentMilestone {
  return {
    id: MS_ID_1,
    position: 1,
    label: 'Đặt cọc',
    percent: '50',
    amount: '500000',
    dueDate: '2027-02-01',
    paymentCode: 'LDYDHMS01AAAA',
    status: 'pending',
    proposedAt: null,
    proposedSource: null,
    proposedRefId: null,
    proposedAmount: null,
    paidAt: null,
    paidBy: null,
    paidNote: null,
    waivedAt: null,
    waivedBy: null,
    waivedNote: null,
    vietQr: null,
    ...overrides,
  };
}

function basePaymentInfo(overrides: Partial<OrderPaymentInfo> = {}): OrderPaymentInfo {
  return {
    orderId: ORDER_ID,
    orderNumber: 'DH-2027-0001',
    status: 'confirmed',
    version: 1,
    currency: 'VND',
    total: '1000000',
    paymentCode: 'LDYDHABCD2345',
    paymentStatus: 'unpaid',
    linkedQuotePaymentStatus: null,
    paymentProposedAt: null,
    paymentProposedSource: null,
    paymentProposedRefId: null,
    paymentProposedAmount: null,
    paymentPaidAt: null,
    paymentPaidSource: null,
    paymentPaidAmount: null,
    bankNote: null,
    vietQr: null,
    paymentCollection: null,
    hasPartialCollection: false,
    links: [
      {
        id: LINK_ID,
        expiresAt: '2027-06-01T00:00:00.000Z',
        createdAt: '2027-01-01T00:00:00.000Z',
        revokedAt: null,
        firstViewedAt: null,
        views: 0,
        active: true,
      },
    ],
    ...overrides,
  };
}

function milestonePaymentInfo(milestoneOverrides: Partial<SalesOrderPaymentMilestone> = {}, infoOverrides: Partial<OrderPaymentInfo> = {}): OrderPaymentInfo {
  const m1 = makeMilestone(milestoneOverrides);
  const m2 = makeMilestone({
    id: MS_ID_2,
    position: 2,
    label: 'Thanh toán cuối',
    paymentCode: 'LDYDHMS02BBBB',
  });
  return basePaymentInfo({
    milestones: [m1, m2],
    milestoneSummary: {
      count: 2,
      paidCount: 0,
      waivedCount: 0,
      pendingCount: 2,
      paidAmount: '0',
      waivedAmount: '0',
      remainingAmount: '1000000',
      nextUnpaidPosition: 1,
      overdueCount: 0,
    },
    ...infoOverrides,
  });
}

function sampleDraft(overrides: Partial<OrderPaymentReminderDraft> = {}): OrderPaymentReminderDraft {
  return {
    ai: 'off',
    tainted: false,
    message: 'Nhắc thanh toán đơn DH-2027-0001 số tiền 1.000.000 đ.',
    orderNumber: 'DH-2027-0001',
    total: '1000000',
    currency: 'VND',
    paymentCode: 'LDYDHABCD2345',
    ...overrides,
  };
}

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  paymentInfo: null as unknown as OrderPaymentInfo,
  draftImpl: null as null | (() => Promise<OrderPaymentReminderDraft>),
  draftCalls: 0,
  createLinkCalls: 0,
  syncProposed: 0,
  allocatePaymentCodeOnCreateLink: null as string | null,
  paymentInfoImpl: null as null | (() => Promise<OrderPaymentInfo>),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['crm', 'finance'] }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { describeError } = await import('../src/lib/errors.ts');
  const { activeLocale, translator } = await import('../src/i18n/runtime.ts');
  testState.queryClient = new QC({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string | symbol) => {
        if (typeof prop === 'symbol' || prop === 'then' || prop === 'catch' || prop === 'finally') {
          return undefined;
        }
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
            queryFn: async () => {
              const route = path.join('.');
              if (route === 'crm.salesOrders.paymentInfo') {
                return testState.paymentInfoImpl ? testState.paymentInfoImpl() : testState.paymentInfo;
              }
              return {};
            },
          });
        }
        if (prop === 'key') return () => path;
        return makeApi([...path, prop]);
      },
      apply: async () => {
        const route = path.join('.');
        if (route === 'crm.salesOrders.createLink') {
          testState.createLinkCalls += 1;
          const allocatedCode = testState.allocatePaymentCodeOnCreateLink ?? testState.paymentInfo.paymentCode ?? 'LDYDHABCD2345';
          if (testState.allocatePaymentCodeOnCreateLink) {
            testState.paymentInfo = basePaymentInfo({
              ...testState.paymentInfo,
              version: testState.paymentInfo.version + 1,
              paymentCode: allocatedCode,
            });
          }
          const created: OrderLinkCreated = {
            linkId: LINK_ID,
            orderId: ORDER_ID,
            token: VALID_TOKEN,
            expiresAt: '2027-06-01T00:00:00.000Z',
            path: `/-/order#${VALID_TOKEN}`,
            paymentCode: allocatedCode,
          };
          return created;
        }
        if (route === 'crm.salesOrders.draftPaymentReminder') {
          testState.draftCalls += 1;
          if (testState.draftImpl) return testState.draftImpl();
          return sampleDraft();
        }
        if (route === 'crm.salesOrders.confirmPayment') {
          testState.paymentInfo = basePaymentInfo({
            paymentStatus: 'paid',
            paymentPaidAt: '2027-01-02T03:00:00.000Z',
          });
          return { ok: true };
        }
        if (route === 'crm.salesOrders.syncPaymentMatches') {
          if (testState.syncProposed > 0) {
            testState.paymentInfo = basePaymentInfo({
              paymentStatus: 'proposed',
              paymentProposedAt: '2027-01-02T03:00:00.000Z',
              paymentProposedSource: 'bank_feed',
              paymentProposedAmount: '1000000',
            });
          }
          return { checked: 1, proposed: testState.syncProposed, proposedOrderIds: testState.syncProposed > 0 ? [ORDER_ID] : [] };
        }
        return {};
      },
    });

  return {
    orpc: makeApi([]),
    client: makeApi([]),
    queryClient: testState.queryClient,
    errorMessage: (e: unknown) => describeError(e, translator(), activeLocale()),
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
const { OrderPaymentPanel } = await import('../src/components/order-payment-panel.tsx');
const { REPLY_INSERT_EVENT } = await import('../src/components/quote-send.tsx');

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  return root.querySelector(`[data-testid="${testId}"]`);
}

describe('OrderPaymentPanel stale reminderDraft guards (#12425)', () => {
  let dom: ReturnType<typeof createScopedDomHarness>;
  let container: FakeDomNode;
  let root: ReturnType<typeof createRoot>;
  let replyInsertEvents: unknown[];
  let origDispatchEvent: typeof window.dispatchEvent | undefined;
  let origLocation: PropertyDescriptor | undefined;

  beforeEach(() => {
    testState.paymentInfo = basePaymentInfo();
    testState.draftImpl = null;
    testState.draftCalls = 0;
    testState.createLinkCalls = 0;
    testState.syncProposed = 0;
    testState.allocatePaymentCodeOnCreateLink = null;
    testState.paymentInfoImpl = null;
    testState.queryClient.clear();
    replyInsertEvents = [];
    setActiveLocale('vi');
    dom = createScopedDomHarness();
    const body = dom.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    origLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      writable: true,
      value: { origin: 'https://app.ludy.test' },
    });
    origDispatchEvent = globalThis.window.dispatchEvent;
    globalThis.window.dispatchEvent = ((ev: Event) => {
      if (ev.type === REPLY_INSERT_EVENT) replyInsertEvents.push((ev as CustomEvent).detail);
      return origDispatchEvent ? origDispatchEvent.call(globalThis.window, ev) : true;
    }) as typeof window.dispatchEvent;
    container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);
  });

  afterEach(async () => {
    if (origDispatchEvent && globalThis.window) {
      globalThis.window.dispatchEvent = origDispatchEvent;
    }
    if (origLocation) {
      Object.defineProperty(globalThis, 'location', origLocation);
    } else {
      Reflect.deleteProperty(globalThis, 'location');
    }
    await dom.teardownScopedDom();
  });

  async function mount(node: ReactNode): Promise<void> {
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>{node}</I18nProvider>
        </QueryClientProvider>,
      );
      await flushAsync();
    });
  }

  async function renderPanel(orderStatus: SalesOrderStatus = 'confirmed', conversationId: string | null = CONV_ID): Promise<void> {
    await mount(
      <OrderPaymentPanel
        orderId={ORDER_ID}
        orderNumber="DH-2027-0001"
        orderStatus={orderStatus}
        version={1}
        canEdit={true}
        conversationId={conversationId}
      />,
    );
  }

  async function invalidatePaymentInfo(next: OrderPaymentInfo): Promise<void> {
    testState.paymentInfo = next;
    await act(async () => {
      await testState.queryClient.invalidateQueries({ queryKey: ['crm', 'salesOrders'] });
      await flushAsync();
    });
  }

  const ineligibleCases: Array<[string, OrderPaymentInfo]> = [
    ['paid', basePaymentInfo({ paymentStatus: 'paid', paymentPaidAt: '2027-01-02T03:00:00.000Z' })],
    [
      'proposed (pending confirmation)',
      basePaymentInfo({
        paymentStatus: 'proposed',
        paymentProposedAt: '2027-01-02T03:00:00.000Z',
        paymentProposedSource: 'bank_feed',
        paymentProposedAmount: '1000000',
      }),
    ],
    ['partially collected', basePaymentInfo({ hasPartialCollection: true })],
    ['order pending_confirmation', basePaymentInfo({ status: 'pending_confirmation' })],
  ];

  it.each(ineligibleCases)(
    'clears and hides reminderDraft when order becomes %s and keeps it cleared if reverted to unpaid',
    async (_label, nextInfo) => {
      await renderPanel();

      const draftBtn = findByTestId(container, 'order-draft-reminder');
      expect(draftBtn).not.toBeNull();
      await act(async () => {
        clickNode(draftBtn!);
        await flushAsync();
      });
      expect(testState.draftCalls).toBe(1);
      expect(findByTestId(container, 'order-reminder-draft')).not.toBeNull();

      await invalidatePaymentInfo(nextInfo);
      expect(findByTestId(container, 'order-reminder-draft')).toBeNull();
      expect(findByTestId(container, 'order-draft-reminder')).toBeNull();

      // Reverting to unpaid (e.g. dismissing a bank proposal) must not resurrect the old stale draft.
      await invalidatePaymentInfo(basePaymentInfo());
      expect(findByTestId(container, 'order-reminder-draft')).toBeNull();
    },
  );

  it.each(ineligibleCases)(
    'drops a late-resolving draftPaymentReminder response once order becomes %s',
    async (_label, nextInfo) => {
      const pendingDraft = createDeferred<OrderPaymentReminderDraft>();
      testState.draftImpl = () => pendingDraft.promise;

      await renderPanel();
      await act(async () => {
        clickNode(findByTestId(container, 'order-draft-reminder')!);
        await flushAsync();
      });
      expect(testState.draftCalls).toBe(1);

      await invalidatePaymentInfo(nextInfo);

      await act(async () => {
        pendingDraft.resolve(sampleDraft());
        await flushAsync();
      });

      expect(findByTestId(container, 'order-reminder-draft')).toBeNull();
      expect(replyInsertEvents).toHaveLength(0);
    },
  );

  it('clears an active draft and cancels an in-flight draft when syncPaymentMatches proposes a match', async () => {
    await renderPanel();
    await act(async () => {
      clickNode(findByTestId(container, 'order-draft-reminder')!);
      await flushAsync();
    });
    expect(findByTestId(container, 'order-reminder-draft')).not.toBeNull();

    const pendingDraft = createDeferred<OrderPaymentReminderDraft>();
    testState.draftImpl = () => pendingDraft.promise;
    testState.syncProposed = 1;

    await act(async () => {
      clickNode(findByTestId(container, 'order-draft-reminder')!);
      await flushAsync();
    });
    expect(testState.draftCalls).toBe(2);

    await act(async () => {
      clickNode(findByTestId(container, 'order-check-bank-match')!);
      await flushAsync();
    });
    expect(findByTestId(container, 'order-reminder-draft')).toBeNull();

    replyInsertEvents = [];
    await act(async () => {
      pendingDraft.resolve(sampleDraft());
      await flushAsync();
    });

    expect(findByTestId(container, 'order-reminder-draft')).toBeNull();
    expect(replyInsertEvents).toHaveLength(0);
  });

  it('clears an active draft and cancels an in-flight draft when confirmPayment succeeds', async () => {
    await renderPanel();
    await act(async () => {
      clickNode(findByTestId(container, 'order-draft-reminder')!);
      await flushAsync();
    });
    expect(findByTestId(container, 'order-reminder-draft')).not.toBeNull();

    const pendingDraft = createDeferred<OrderPaymentReminderDraft>();
    testState.draftImpl = () => pendingDraft.promise;
    await act(async () => {
      clickNode(findByTestId(container, 'order-draft-reminder')!);
      await flushAsync();
    });
    expect(testState.draftCalls).toBe(2);

    await act(async () => {
      clickNode(findByTestId(container, 'order-mark-manual-paid-open')!);
      await flushAsync();
    });
    await act(async () => {
      clickNode(findByTestId(container, 'order-mark-manual-paid-confirm')!);
      await flushAsync();
    });
    expect(findByTestId(container, 'order-reminder-draft')).toBeNull();

    replyInsertEvents = [];
    await act(async () => {
      pendingDraft.resolve(sampleDraft());
      await flushAsync();
    });
    expect(findByTestId(container, 'order-reminder-draft')).toBeNull();
    expect(replyInsertEvents).toHaveLength(0);
  });

  it('drops a late milestone draft when the schedule is replaced at the same position or cleared, and hides the milestone button when ineligible', async () => {
    testState.paymentInfo = milestonePaymentInfo();
    const pendingDraft = createDeferred<OrderPaymentReminderDraft>();
    testState.draftImpl = () => pendingDraft.promise;

    await renderPanel();
    const msBtn = findByTestId(container, 'order-milestone-draft-reminder-1');
    expect(msBtn).not.toBeNull();
    await act(async () => {
      clickNode(msBtn!);
      await flushAsync();
    });
    expect(testState.draftCalls).toBe(1);

    // Replace milestone #1 with a new row (new id, amount, paymentCode) at the same position.
    await invalidatePaymentInfo(
      milestonePaymentInfo({
        id: '00000000-0000-4000-8000-000000000299',
        amount: '600000',
        paymentCode: 'LDYDHMS01NEWW',
      }),
    );

    await act(async () => {
      pendingDraft.resolve(sampleDraft({ milestonePosition: 1, paymentCode: 'LDYDHMS01AAAA' }));
      await flushAsync();
    });
    expect(findByTestId(container, 'order-reminder-draft')).toBeNull();
    expect(replyInsertEvents).toHaveLength(0);

    // Milestone draft button must hide when order becomes partially collected.
    await invalidatePaymentInfo(milestonePaymentInfo({}, { hasPartialCollection: true }));
    expect(findByTestId(container, 'order-milestone-draft-reminder-1')).toBeNull();
  });

  it('keeps the first reminder draft on a legacy VND order when createLink allocates paymentCode from null and refetch lags behind', async () => {
    const initialInfo = basePaymentInfo({ paymentCode: null, links: [] });
    testState.paymentInfo = initialInfo;
    testState.allocatePaymentCodeOnCreateLink = 'LDYDHNEW12345';
    let infoCallCount = 0;
    const laggedRefetch = createDeferred<OrderPaymentInfo>();
    testState.paymentInfoImpl = () => {
      infoCallCount += 1;
      return infoCallCount === 1 ? Promise.resolve(initialInfo) : laggedRefetch.promise;
    };
    testState.draftImpl = async () => sampleDraft({ paymentCode: 'LDYDHNEW12345' });

    await renderPanel();
    await act(async () => {
      clickNode(findByTestId(container, 'order-draft-reminder')!);
      await flushAsync();
    });

    // Draft resolves while paymentInfo refetch is still pending (info.paymentCode === null).
    expect(testState.draftCalls).toBe(1);
    expect(findByTestId(container, 'order-reminder-draft')).not.toBeNull();
    expect(replyInsertEvents).toHaveLength(1);

    // Once refetch lands with the newly allocated paymentCode, the draft remains visible.
    await act(async () => {
      laggedRefetch.resolve(basePaymentInfo({ ...initialInfo, version: 2, paymentCode: 'LDYDHNEW12345' }));
      await flushAsync();
    });
    expect(findByTestId(container, 'order-reminder-draft')).not.toBeNull();
  });

  it.each([
    [
      'partial gift card application',
      basePaymentInfo({ version: 2, giftCardCode: 'GC-PARTIAL', giftCardAppliedAmount: '400000', amountDue: '600000' }),
      true,
    ],
    [
      'full gift card application',
      basePaymentInfo({ version: 2, giftCardCode: 'GC-FULL', giftCardAppliedAmount: '1000000', amountDue: '0' }),
      false,
    ],
  ] as Array<[string, OrderPaymentInfo, boolean]>)(
    'clears a visible draft and drops an in-flight draft after %s changes amountDue',
    async (_label, nextInfo, shouldKeepButton) => {
      await renderPanel();

      // 1. Visible draft is cleared when amountDue changes.
      await act(async () => {
        clickNode(findByTestId(container, 'order-draft-reminder')!);
        await flushAsync();
      });
      expect(testState.draftCalls).toBe(1);
      expect(findByTestId(container, 'order-reminder-draft')).not.toBeNull();

      await invalidatePaymentInfo(nextInfo);
      expect(findByTestId(container, 'order-reminder-draft')).toBeNull();
      expect(findByTestId(container, 'order-draft-reminder') !== null).toBe(shouldKeepButton);

      // 2. In-flight draft is dropped when amountDue changes before resolving.
      testState.paymentInfo = basePaymentInfo();
      await invalidatePaymentInfo(basePaymentInfo());
      replyInsertEvents = [];
      const pendingDraft = createDeferred<OrderPaymentReminderDraft>();
      testState.draftImpl = () => pendingDraft.promise;

      await act(async () => {
        clickNode(findByTestId(container, 'order-draft-reminder')!);
        await flushAsync();
      });
      expect(testState.draftCalls).toBe(2);

      await invalidatePaymentInfo(nextInfo);
      await act(async () => {
        pendingDraft.resolve(sampleDraft());
        await flushAsync();
      });
      expect(findByTestId(container, 'order-reminder-draft')).toBeNull();
      expect(replyInsertEvents).toHaveLength(0);
    },
  );

  it('keeps the first reminder draft when clicked before initial paymentInfo loads on a legacy null-code order', async () => {
    const initialLoad = createDeferred<OrderPaymentInfo>();
    const laggedRefetch = createDeferred<OrderPaymentInfo>();
    let infoCallCount = 0;
    testState.paymentInfo = basePaymentInfo({ paymentCode: null, links: [] });
    testState.allocatePaymentCodeOnCreateLink = 'LDYDHNEW12345';
    testState.paymentInfoImpl = () => {
      infoCallCount += 1;
      return infoCallCount === 1 ? initialLoad.promise : laggedRefetch.promise;
    };
    testState.draftImpl = async () => sampleDraft({ paymentCode: 'LDYDHNEW12345' });

    await renderPanel();
    await act(async () => {
      clickNode(findByTestId(container, 'order-draft-reminder')!);
      // Initial paymentInfo resolves with null paymentCode before the post-createLink refetch lands.
      initialLoad.resolve(basePaymentInfo({ paymentCode: null, links: [] }));
      await flushAsync();
    });

    expect(testState.draftCalls).toBe(1);
    expect(findByTestId(container, 'order-reminder-draft')).not.toBeNull();
    expect(replyInsertEvents).toHaveLength(1);

    await act(async () => {
      laggedRefetch.resolve(basePaymentInfo({ version: 2, paymentCode: 'LDYDHNEW12345' }));
      await flushAsync();
    });
    expect(findByTestId(container, 'order-reminder-draft')).not.toBeNull();
  });

  it('drops a reminder draft started before initial paymentInfo loads when amountDue drops with the same paymentCode', async () => {
    const initialLoad = createDeferred<OrderPaymentInfo>();
    testState.paymentInfoImpl = () => initialLoad.promise;
    testState.draftImpl = async () => sampleDraft({ total: '1000000', paymentCode: 'LDYDH0001' });

    await renderPanel();
    await act(async () => {
      clickNode(findByTestId(container, 'order-draft-reminder')!);
      await flushAsync();
    });
    expect(testState.draftCalls).toBe(1);
    expect(findByTestId(container, 'order-reminder-draft')).not.toBeNull();

    // A partial gift card landed with the same paymentCode before initial paymentInfo resolved.
    await act(async () => {
      initialLoad.resolve(
        basePaymentInfo({
          version: 2,
          paymentCode: 'LDYDH0001',
          giftCardCode: 'GC-PARTIAL',
          giftCardAppliedAmount: '400000',
          amountDue: '600000',
        }),
      );
      await flushAsync();
    });
    expect(findByTestId(container, 'order-reminder-draft')).toBeNull();
  });

  it('drops a reminder draft started before initial paymentInfo loads when a milestone amount changed', async () => {
    const initialLoad = createDeferred<OrderPaymentInfo>();
    testState.paymentInfoImpl = () => initialLoad.promise;
    testState.draftImpl = async () =>
      sampleDraft({
        total: '500000',
        paymentCode: 'LDYDHMS01AAAA',
        milestonePosition: 1,
      });

    await renderPanel();
    await act(async () => {
      clickNode(findByTestId(container, 'order-draft-reminder')!);
      await flushAsync();
    });
    expect(findByTestId(container, 'order-reminder-draft')).not.toBeNull();

    await act(async () => {
      initialLoad.resolve(milestonePaymentInfo({ amount: '300000' }, { version: 2 }));
      await flushAsync();
    });
    expect(findByTestId(container, 'order-reminder-draft')).toBeNull();
  });

  it('refreshes paymentInfo and shows a retry note when a newer milestone draft mismatches cached paymentInfo with an active freshLink (#14447)', async () => {
    testState.paymentInfo = milestonePaymentInfo();
    let paymentInfoFetches = 0;
    testState.paymentInfoImpl = async () => {
      paymentInfoFetches += 1;
      return testState.paymentInfo;
    };
    testState.draftImpl = async () =>
      sampleDraft({
        total: '500000',
        paymentCode: 'LDYDHMS01AAAA',
        milestonePosition: 1,
      });

    await renderPanel();
    expect(paymentInfoFetches).toBe(1);

    // First click creates and caches freshLink while displaying the initial 500,000 draft.
    await act(async () => {
      clickNode(findByTestId(container, 'order-milestone-draft-reminder-1')!);
      await flushAsync();
    });
    expect(testState.createLinkCalls).toBe(1);
    expect(paymentInfoFetches).toBe(2);
    expect(findByTestId(container, 'order-reminder-draft')).not.toBeNull();
    expect(replyInsertEvents).toHaveLength(1);

    // Another user updates milestone #1 amount on the server while this panel keeps cached paymentInfo and freshLink.
    testState.paymentInfo = milestonePaymentInfo({ amount: '600000' }, { version: 2 });
    testState.draftImpl = async () =>
      sampleDraft({
        total: '600000',
        paymentCode: 'LDYDHMS01AAAA',
        milestonePosition: 1,
        message: 'Nhắc thanh toán đợt 1 đơn DH-2027-0001 số tiền 600.000 đ.',
      });
    replyInsertEvents = [];

    await act(async () => {
      clickNode(findByTestId(container, 'order-milestone-draft-reminder-1')!);
      await flushAsync();
      await flushAsync();
    });

    // Reused freshLink (no second createLink), dropped mismatched draft, cleared stale draft, refreshed once, showed status hint.
    expect(testState.createLinkCalls).toBe(1);
    expect(testState.draftCalls).toBe(2);
    expect(paymentInfoFetches).toBe(3);
    expect(findByTestId(container, 'order-reminder-draft')).toBeNull();
    expect(replyInsertEvents).toHaveLength(0);
    const statusNote = findByTestId(container, 'order-payment-status-note');
    expect(statusNote).not.toBeNull();
    expect(statusNote!.textContent).toContain('thay đổi');

    // Retrying after refresh succeeds with the updated 600,000 milestone amount and triggers no further refresh.
    await act(async () => {
      clickNode(findByTestId(container, 'order-milestone-draft-reminder-1')!);
      await flushAsync();
    });
    expect(testState.draftCalls).toBe(3);
    expect(paymentInfoFetches).toBe(3);
    expect(findByTestId(container, 'order-reminder-draft')).not.toBeNull();
    expect(replyInsertEvents).toHaveLength(1);
  });

  it('drops and refreshes when a newer non-milestone draft mismatches cached amountDue with an active freshLink (#14447)', async () => {
    let paymentInfoFetches = 0;
    testState.paymentInfoImpl = async () => {
      paymentInfoFetches += 1;
      return testState.paymentInfo;
    };

    await renderPanel();
    expect(paymentInfoFetches).toBe(1);

    await act(async () => {
      clickNode(findByTestId(container, 'order-draft-reminder')!);
      await flushAsync();
    });
    expect(testState.createLinkCalls).toBe(1);
    expect(paymentInfoFetches).toBe(2);
    expect(findByTestId(container, 'order-reminder-draft')).not.toBeNull();

    // Another user applies a partial gift card on the server, dropping amountDue to 600,000.
    testState.paymentInfo = basePaymentInfo({
      version: 2,
      giftCardCode: 'GC-PARTIAL',
      giftCardAppliedAmount: '400000',
      amountDue: '600000',
    });
    testState.draftImpl = async () =>
      sampleDraft({
        total: '600000',
        message: 'Nhắc thanh toán đơn DH-2027-0001 số tiền 600.000 đ.',
      });
    replyInsertEvents = [];

    await act(async () => {
      clickNode(findByTestId(container, 'order-draft-reminder')!);
      await flushAsync();
      await flushAsync();
    });

    expect(testState.createLinkCalls).toBe(1);
    expect(paymentInfoFetches).toBe(3);
    expect(findByTestId(container, 'order-reminder-draft')).toBeNull();
    expect(replyInsertEvents).toHaveLength(0);
    expect(findByTestId(container, 'order-payment-status-note')?.textContent).toContain('thay đổi');

    // Retrying after refresh succeeds cleanly with the new 600,000 amountDue.
    await act(async () => {
      clickNode(findByTestId(container, 'order-draft-reminder')!);
      await flushAsync();
    });
    expect(paymentInfoFetches).toBe(3);
    expect(findByTestId(container, 'order-reminder-draft')).not.toBeNull();
    expect(replyInsertEvents).toHaveLength(1);
  });

  it('drops and refreshes when another user settles milestone #1 on a 50/50 split and the server drafts milestone #2 with the same amount (#14447)', async () => {
    testState.paymentInfo = milestonePaymentInfo();
    let paymentInfoFetches = 0;
    testState.paymentInfoImpl = async () => {
      paymentInfoFetches += 1;
      return testState.paymentInfo;
    };
    testState.draftImpl = async () =>
      sampleDraft({
        total: '500000',
        paymentCode: 'LDYDHMS01AAAA',
        milestonePosition: 1,
      });

    await renderPanel();
    await act(async () => {
      clickNode(findByTestId(container, 'order-draft-reminder')!);
      await flushAsync();
    });
    expect(testState.createLinkCalls).toBe(1);
    expect(paymentInfoFetches).toBe(2);
    expect(findByTestId(container, 'order-reminder-draft')).not.toBeNull();

    // Server marks milestone #1 paid; next unpaid tranche is now #2 (same 500,000 amount, different position/code).
    testState.paymentInfo = milestonePaymentInfo(
      { status: 'paid', paidAt: '2027-01-02T03:00:00.000Z' },
      {
        version: 2,
        milestoneSummary: {
          count: 2,
          paidCount: 1,
          waivedCount: 0,
          pendingCount: 1,
          paidAmount: '500000',
          waivedAmount: '0',
          remainingAmount: '500000',
          nextUnpaidPosition: 2,
          overdueCount: 0,
        },
      },
    );
    testState.draftImpl = async () =>
      sampleDraft({
        total: '500000',
        paymentCode: 'LDYDHMS02BBBB',
        milestonePosition: 2,
      });
    replyInsertEvents = [];

    await act(async () => {
      clickNode(findByTestId(container, 'order-draft-reminder')!);
      await flushAsync();
      await flushAsync();
    });

    expect(testState.createLinkCalls).toBe(1);
    expect(paymentInfoFetches).toBe(3);
    expect(findByTestId(container, 'order-reminder-draft')).toBeNull();
    expect(replyInsertEvents).toHaveLength(0);
    expect(findByTestId(container, 'order-payment-status-note')?.textContent).toContain('thay đổi');

    // Retrying after refresh succeeds for milestone #2.
    await act(async () => {
      clickNode(findByTestId(container, 'order-draft-reminder')!);
      await flushAsync();
    });
    expect(paymentInfoFetches).toBe(3);
    expect(findByTestId(container, 'order-reminder-draft')).not.toBeNull();
    expect(replyInsertEvents).toHaveLength(1);
  });

  it('does not trigger refresh or show a retry note when a late mismatched draft belongs to a superseded sequence (#14447)', async () => {
    let paymentInfoFetches = 0;
    testState.paymentInfoImpl = async () => {
      paymentInfoFetches += 1;
      return testState.paymentInfo;
    };
    const pendingDraft = createDeferred<OrderPaymentReminderDraft>();
    testState.draftImpl = () => pendingDraft.promise;

    await renderPanel();
    await act(async () => {
      clickNode(findByTestId(container, 'order-draft-reminder')!);
      await flushAsync();
    });
    expect(testState.draftCalls).toBe(1);

    // Order becomes paid while draft is in flight, incrementing reminderSeqRef and disabling drafting.
    await invalidatePaymentInfo(basePaymentInfo({ paymentStatus: 'paid', paymentPaidAt: '2027-01-02T03:00:00.000Z' }));
    const fetchesAfterPaid = paymentInfoFetches;

    await act(async () => {
      pendingDraft.resolve(sampleDraft({ total: '600000' }));
      await flushAsync();
      await flushAsync();
    });

    expect(paymentInfoFetches).toBe(fetchesAfterPaid);
    expect(findByTestId(container, 'order-reminder-draft')).toBeNull();
    expect(findByTestId(container, 'order-payment-status-note')).toBeNull();
    expect(replyInsertEvents).toHaveLength(0);
  });

  it('clears stale draft and refreshes paymentInfo when draftPaymentReminder rejects with MILESTONE_ALREADY_SETTLED while freshLink is active (#14447)', async () => {
    testState.paymentInfo = milestonePaymentInfo();
    let paymentInfoFetches = 0;
    testState.paymentInfoImpl = async () => {
      paymentInfoFetches += 1;
      return testState.paymentInfo;
    };
    testState.draftImpl = async () =>
      sampleDraft({
        total: '500000',
        paymentCode: 'LDYDHMS01AAAA',
        milestonePosition: 1,
      });

    await renderPanel();
    await act(async () => {
      clickNode(findByTestId(container, 'order-milestone-draft-reminder-1')!);
      await flushAsync();
    });
    expect(testState.createLinkCalls).toBe(1);
    expect(paymentInfoFetches).toBe(2);
    expect(findByTestId(container, 'order-reminder-draft')).not.toBeNull();
    expect(findByTestId(container, 'order-payment-status-note')).not.toBeNull();

    // Another user settles milestone #1 on the server while this panel still holds cached paymentInfo and freshLink.
    testState.paymentInfo = milestonePaymentInfo(
      { status: 'paid', paidAt: '2027-01-02T03:00:00.000Z' },
      {
        version: 2,
        milestoneSummary: {
          count: 2,
          paidCount: 1,
          waivedCount: 0,
          pendingCount: 1,
          paidAmount: '500000',
          waivedAmount: '0',
          remainingAmount: '500000',
          nextUnpaidPosition: 2,
          overdueCount: 0,
        },
      },
    );
    testState.draftImpl = async () => {
      throw Object.assign(new Error('Đợt thanh toán này đã được xử lý trước đó'), {
        code: 'MILESTONE_ALREADY_SETTLED',
      });
    };
    replyInsertEvents = [];

    await act(async () => {
      clickNode(findByTestId(container, 'order-milestone-draft-reminder-1')!);
      await flushAsync();
      await flushAsync();
    });

    expect(testState.createLinkCalls).toBe(1);
    expect(paymentInfoFetches).toBe(3);
    expect(findByTestId(container, 'order-reminder-draft')).toBeNull();
    expect(findByTestId(container, 'order-payment-status-note')).toBeNull();
    expect(replyInsertEvents).toHaveLength(0);
    expect(container.textContent).toContain('Đợt thanh toán này đã được xử lý trước đó');
    expect(findByTestId(container, 'order-milestone-draft-reminder-1')).toBeNull();
    expect(findByTestId(container, 'order-milestone-draft-reminder-2')).not.toBeNull();
  });
});
