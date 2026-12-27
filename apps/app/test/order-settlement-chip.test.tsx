// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for Wave 1B-4 payment settlement chips and Dy reminder draft reuse (Refs #9093, #9223):
// - Covers all settlement states (not_invoiced, paid, unpaid, partly_paid, overdue) with tabular-nums OKLCH badges
// - Verifies silent hiding on SIGNAL_PARTIAL_VIEW_CODE with zero amount leakage
// - Verifies strict finance-module-enabled gating (zero RPCs and null render when disabled)
// - Verifies estimate badge + InfoPopover explanation for undated customer balances
// - Verifies CS Inbox "Nháp nhắc thanh toán" reuse of finance.payment_reminder.draft with AI-off parity,
//   optional wording polish + undo, NOTHING_OVERDUE fallback, CUSTOMER_PAUSED handling, and zero auto-send
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createContext, cloneElement, isValidElement, useContext, useState, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SALES_ORDER_SETTLEMENT_ORDERS_MAX,
  SIGNAL_PARTIAL_VIEW_CODE,
  type PaymentReminderDraft,
  type PaymentReminderWording,
  type SalesOrderSettlement,
  type SalesOrderSettlementItem,
  type SalesOrderSummary,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const DEAL_ID = '00000000-0000-4000-8000-000000000010';
const PARTY_ID = '00000000-0000-4000-8000-000000000020';
const CONVERSATION_ID = '00000000-0000-4000-8000-000000000030';
const ORDER_1 = '00000000-0000-4000-8000-000000000101';
const ORDER_2 = '00000000-0000-4000-8000-000000000102';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  modules: ['kernel', 'crm', 'finance'] as string[],
  aiMeter: { aiOn: true, state: 'ok', resetAt: null as string | null, percent: 10 as number | null },
  dealOrders: [] as SalesOrderSummary[],
  dealOrdersHasMore: false,
  contactOrders: [] as SalesOrderSummary[],
  contactOrdersNext: null as { createdAt: string; id: string } | null,
  contactOrdersPages: null as Record<string, { items: SalesOrderSummary[]; next: { createdAt: string; id: string } | null }> | null,
  contactOrdersError: null as unknown,
  settlementResult: { items: [] } as SalesOrderSettlement,
  settlementByOrderId: null as Map<string, SalesOrderSettlementItem> | null,
  settlementError: null as unknown,
  settlementCalls: [] as Array<{ orderIds: string[] }>,
  contactOrdersCalls: [] as Array<{ partyId?: string }>,
  reminderDraftResult: null as PaymentReminderDraft | null,
  reminderDraftError: null as unknown,
  reminderDraftCalls: [] as Array<{ partyId: string }>,
  customerCollectionResult: { partyId: '00000000-0000-4000-8000-000000000020', termsDays: null as number | null, effectiveTermsDays: 30, pausedUntil: null as string | null },
  reminderWordingResult: { ai: 'off', words: null } as PaymentReminderWording,
  reminderWordingCalls: [] as Array<{ partyId: string; stage?: string; channel?: string }>,
  reminderSendCalls: [] as unknown[],
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: testState.modules, aiEnabled: testState.aiMeter.aiOn }),
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'acme' }),
  Link: ({ children, to, ...rest }: { children?: ReactNode; to: string } & Record<string, unknown>) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock('@ludy/ui/components/popover', () => {
  const PopoverCtx = createContext<{ open: boolean; setOpen: (v: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });
  return {
    Popover: ({ children }: { children?: ReactNode }) => {
      const [open, setOpen] = useState(false);
      return <PopoverCtx.Provider value={{ open, setOpen }}>{children}</PopoverCtx.Provider>;
    },
    PopoverTrigger: ({ render, children, ...rest }: { render?: ReactNode; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      const onClick = () => ctx.setOpen(!ctx.open);
      if (isValidElement(render)) {
        return cloneElement(render as React.ReactElement<Record<string, unknown>>, { ...rest, onClick }, children);
      }
      return (
        <button type="button" onClick={onClick} {...rest}>
          {children}
        </button>
      );
    },
    PopoverContent: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(PopoverCtx);
      return ctx.open ? <div {...rest}>{children}</div> : null;
    },
    PopoverTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => <div {...rest}>{children}</div>,
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => {
            const route = path.join('.');
            return {
              queryKey: args?.input !== undefined ? [...path, args.input] : path,
              queryFn: async () => {
                if (route === 'crm.salesOrders.byDeal') return testState.dealOrders;
                if (route === 'crm.salesOrders.list') {
                  const input = (args?.input ?? {}) as { partyId?: string; dealId?: string; limit?: number };
                  if (input.dealId) {
                    const confirmed = testState.dealOrders.filter((o) => o.status === 'confirmed');
                    const cap = input.limit ?? SALES_ORDER_SETTLEMENT_ORDERS_MAX;
                    const items = confirmed.slice(0, cap);
                    return {
                      items,
                      next:
                        testState.dealOrdersHasMore || confirmed.length > cap
                          ? { createdAt: '2026-12-01T00:00:00.000Z', id: items.at(-1)?.id ?? '00000000-0000-4000-8000-000000000001' }
                          : null,
                    };
                  }
                  testState.contactOrdersCalls.push(input);
                  if (testState.contactOrdersError) throw testState.contactOrdersError;
                  if (testState.contactOrdersPages) {
                    const cursor = (args?.input as { cursor?: { id?: string } } | undefined)?.cursor;
                    const pageKey = cursor?.id ?? 'first';
                    return testState.contactOrdersPages[pageKey] ?? { items: [], next: null };
                  }
                  return { items: testState.contactOrders, next: testState.contactOrdersNext };
                }
                if (route === 'financeSalesOrders.settlement') {
                  const input = (args?.input ?? { orderIds: [] }) as { orderIds: string[] };
                  testState.settlementCalls.push(input);
                  if (testState.settlementError) throw testState.settlementError;
                  if (testState.settlementByOrderId) {
                    return {
                      items: input.orderIds
                        .map((id) => testState.settlementByOrderId?.get(id))
                        .filter((item): item is SalesOrderSettlementItem => Boolean(item)),
                    };
                  }
                  return testState.settlementResult;
                }
                if (route === 'crm.salesOrders.get') return { lines: [], deliveries: [], deliveryTotals: [] };
                if (route === 'crm.salesOrders.handoff') return { lines: [] };
                if (route === 'einvoice.drafts.orderLines') return { orders: [] };
                if (route === 'sign.app.status') return { enabled: false };
                if (route === 'sign.envelope.by_source') return { items: [] };
                if (route === 'crm.reviewAsks.list') return { items: [], reviewLinks: [] };
                if (route === 'ai.meter') return testState.aiMeter;
                if (route === 'chart.get') return { agents: [] };
                if (route === 'chart.templates') return [];
                return {};
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => ({
            mutationFn: async () => ({}),
            ...opts,
          });
        }
        if (prop === 'key') return () => path;
        return makeApi([...path, prop]);
      },
    });

  return {
    orpc: makeApi([]),
    client: {
      paymentReminders: {
        draft: async (input: { partyId: string }) => {
          testState.reminderDraftCalls.push(input);
          if (testState.reminderDraftError) throw testState.reminderDraftError;
          return testState.reminderDraftResult;
        },
        customer: {
          get: async () => testState.customerCollectionResult,
        },
        wording: async (input: { partyId: string; stage?: string; channel?: string }) => {
          testState.reminderWordingCalls.push(input);
          return testState.reminderWordingResult;
        },
        send: async (input: unknown) => {
          testState.reminderSendCalls.push(input);
          return {};
        },
      },
    },
    queryClient: testState.qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

// Install scoped DOM before importing react-dom/client so React 19 registers event listeners cleanly.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  ContactOrderSettlementSection,
  DealSettlementSummary,
  OrderSettlementChip,
  aggregateOrderSettlements,
  canShowVerifiedSettlement,
  errorCodeOf,
  financeModuleEnabled,
  formatChipFallbackReminderText,
  formatPaymentReminderDraftText,
  hasPositiveDecimal,
  isPartialViewError,
  overdueDaysOf,
  reminderWordingChannelForKind,
} = await import('../src/components/order-settlement-chip.tsx');
const { DealOrders } = await import('../src/components/deal-orders.tsx');
const { REPLY_INSERT_EVENT } = await import('../src/components/quote-send.tsx');
const { currentToasts, dismissToast } = await import('../src/lib/toast.ts');

const normalize = (value: string) => value.replace(/\u00a0/g, ' ');

function makeOrder(id: string, number: string, status: 'confirmed' | 'cancelled' = 'confirmed'): SalesOrderSummary {
  return {
    id,
    number,
    quoteId: '00000000-0000-4000-8000-000000000201',
    quoteNumber: 'BG-2026-0001',
    dealId: DEAL_ID,
    dealTitle: 'Gói phần mềm năm',
    partyId: PARTY_ID,
    buyerName: 'Công ty An Phát',
    orderDate: '2026-11-10',
    status,
    subtotal: '10000000',
    vatAmount: '1000000',
    total: '11000000',
    lineCount: 1,
    version: 1,
    confirmedAt: '2026-11-10T09:00:00.000Z',
    cancelledAt: null,
  };
}

function makeSettlement(over: Partial<SalesOrderSettlementItem> = {}): SalesOrderSettlementItem {
  return {
    orderId: ORDER_1,
    invoiced: 'issued',
    issuedTotal: '12000000',
    openAmount: '12000000',
    state: 'unpaid',
    dueDate: '2026-12-25',
    ...over,
  };
}

function makeReminderDraft(over: Partial<PaymentReminderDraft> = {}): PaymentReminderDraft {
  return {
    partyId: PARTY_ID,
    name: 'Công ty An Phát',
    email: 'anphat@example.test',
    currency: 'VND',
    org: 'Công ty TNHH Minh Quang',
    termsDays: 30,
    orgTermsDays: 30,
    ownTermsDays: null,
    invoiceKey: 'a'.repeat(64),
    level: 1,
    stage: 'overdue',
    noticeLevel: 1,
    defaultChannel: 'email',
    zaloAvailable: true,
    zaloUnavailableReason: null,
    lang: 'vi',
    invoices: [
      {
        id: '00000000-0000-4000-8000-000000000301',
        series: '1C26TAA',
        number: '0000042',
        date: '2026-11-10',
        dueDate: '2026-12-10',
        daysOverdue: 6,
        amountDue: '12000000',
        currency: 'VND',
        foreignTotal: null,
        foreignAmountDue: null,
        transferTag: 'LDY 1C26TAA-0000042',
      },
    ],
    total: '12000000',
    foreignTotals: [],
    hasForeignCurrency: false,
    allForeignAmounts: false,
    other: '0',
    lastReminder: null,
    words: {
      subject: 'Nhắc thanh toán hóa đơn đến hạn, Công ty TNHH Minh Quang',
      greeting: 'Kính gửi Quý khách Công ty An Phát,',
      lead: 'Cảm ơn Quý khách đã đồng hành cùng chúng tôi. Các hóa đơn sau đã đến hạn thanh toán.',
      closing: 'Nếu Quý khách đã chuyển khoản, xin vui lòng bỏ qua thông báo này.',
    },
    payTo: [
      {
        id: '00000000-0000-4000-8000-000000000401',
        bank: 'Vietcombank',
        number: '0123456789',
        holder: 'CONG TY TNHH MINH QUANG',
        qr: null,
      },
    ],
    memo: 'LN12345678',
    ...over,
  };
}

function renderSsr(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return normalize(
    renderToStaticMarkup(
      <QueryClientProvider client={testState.qc}>
        <IntlProvider locale={locale} messages={catalog(locale)}>
          {node}
        </IntlProvider>
      </QueryClientProvider>,
    ),
  );
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 60): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

describe('order-settlement-chip pure helpers', () => {
  it('computes overdue days cleanly in UTC and returns null when not overdue', () => {
    expect(overdueDaysOf('2026-12-10', '2026-12-15')).toBe(5);
    expect(overdueDaysOf('2026-12-15', '2026-12-15')).toBeNull();
    expect(overdueDaysOf('2026-12-20', '2026-12-15')).toBeNull();
    expect(overdueDaysOf(null, '2026-12-15')).toBeNull();
  });

  it('aggregates multiple orders using decimal.js without floating point errors', () => {
    expect(aggregateOrderSettlements([makeSettlement({ invoiced: 'none', issuedTotal: '0', openAmount: '0', state: 'not_invoiced', dueDate: null })])).toBeNull();

    const combined = aggregateOrderSettlements([
      makeSettlement({ orderId: ORDER_1, issuedTotal: '5000000', openAmount: '0', state: 'paid', dueDate: null }),
      makeSettlement({ orderId: ORDER_2, issuedTotal: '7500000.5', openAmount: '2500000.5', state: 'overdue', dueDate: '2026-12-11' }),
    ]);
    expect(combined).not.toBeNull();
    expect(combined?.item.state).toBe('overdue');
    expect(combined?.item.issuedTotal).toBe('12500000.5');
    expect(combined?.item.openAmount).toBe('2500000.5');
    expect(combined?.item.dueDate).toBe('2026-12-11');
    expect(combined?.invoicedCount).toBe(2);
    expect(combined?.estimated).toBe(false);

    const withUndated = aggregateOrderSettlements([makeSettlement()], { undatedAmount: '500000' });
    expect(withUndated?.estimated).toBe(true);
    expect(withUndated?.undatedAmount).toBe('500000');

    const fromItem = aggregateOrderSettlements([makeSettlement({ estimated: true, undatedAmount: '750000' })]);
    expect(fromItem?.estimated).toBe(true);
    expect(fromItem?.undatedAmount).toBe('750000');
  });

  it('detects SIGNAL_PARTIAL_VIEW_CODE and positive decimal amounts safely', () => {
    expect(errorCodeOf({ code: SIGNAL_PARTIAL_VIEW_CODE })).toBe(SIGNAL_PARTIAL_VIEW_CODE);
    expect(errorCodeOf({ data: { code: SIGNAL_PARTIAL_VIEW_CODE } })).toBe(SIGNAL_PARTIAL_VIEW_CODE);
    expect(isPartialViewError({ code: SIGNAL_PARTIAL_VIEW_CODE })).toBe(true);
    expect(isPartialViewError({ code: 'FORBIDDEN' })).toBe(false);
    expect(hasPositiveDecimal('0')).toBe(false);
    expect(hasPositiveDecimal('100')).toBe(true);
  });
});

describe('OrderSettlementChip SSR states & bilingual copy', () => {
  beforeEach(() => {
    testState.qc.clear();
    testState.modules = ['kernel', 'crm', 'finance'];
  });

  it('hides silently for not_invoiced and null settlement', () => {
    expect(renderSsr(<OrderSettlementChip settlement={makeSettlement({ invoiced: 'none', issuedTotal: '0', openAmount: '0', state: 'not_invoiced', dueDate: null })} />)).toBe('');
    expect(renderSsr(<OrderSettlementChip settlement={null} />)).toBe('');
  });

  it('renders paid, unpaid, partly_paid, and overdue badges with OKLCH tokens and tabular-nums', () => {
    const paidHtml = renderSsr(<OrderSettlementChip settlement={makeSettlement({ openAmount: '0', state: 'paid', dueDate: null })} />);
    expect(paidHtml).toContain('Đã thu');
    expect(paidHtml).toContain('tabular-nums');
    expect(paidHtml).toContain('text-success');
    expect(renderSsr(<OrderSettlementChip settlement={makeSettlement({ openAmount: '0', state: 'paid', dueDate: null })} />, 'en')).toContain('Paid');

    const unpaidHtml = renderSsr(<OrderSettlementChip settlement={makeSettlement({ openAmount: '12000000', state: 'unpaid' })} />);
    expect(unpaidHtml).toContain('Còn nợ 12.000.000 ₫');
    expect(unpaidHtml).toContain('text-warning');
    expect(unpaidHtml).toContain('tabular-nums');
    expect(renderSsr(<OrderSettlementChip settlement={makeSettlement({ openAmount: '12000000', state: 'unpaid' })} />, 'en')).toContain('Owed ₫12,000,000');

    const partlyHtml = renderSsr(<OrderSettlementChip settlement={makeSettlement({ openAmount: '4500000', state: 'partly_paid' })} />);
    expect(partlyHtml).toContain('Còn nợ 4.500.000 ₫');
    expect(partlyHtml).toContain('text-warning');

    const overdueHtml = renderSsr(
      <OrderSettlementChip settlement={makeSettlement({ state: 'overdue', dueDate: '2026-12-10' })} today="2026-12-15" />,
    );
    expect(overdueHtml).toContain('Quá hạn 5 ngày');
    expect(overdueHtml).toContain('text-destructive');
    expect(overdueHtml).toContain('tabular-nums');
    expect(
      renderSsr(<OrderSettlementChip settlement={makeSettlement({ state: 'overdue', dueDate: '2026-12-10' })} today="2026-12-15" />, 'en'),
    ).toContain('Overdue 5d');
  });

  it('renders estimate indicator when customer balance has undated amounts', () => {
    const viHtml = renderSsr(<OrderSettlementChip settlement={makeSettlement()} estimated />);
    expect(viHtml).toContain('data-testid="order-settlement-estimate"');
    expect(viHtml).toContain('Ước tính');

    const enHtml = renderSsr(<OrderSettlementChip settlement={makeSettlement()} undatedAmount="1500000" />, 'en');
    expect(enHtml).toContain('data-testid="order-settlement-estimate"');
    expect(enHtml).toContain('Estimate');

    const itemHtml = renderSsr(<OrderSettlementChip settlement={makeSettlement({ estimated: true, undatedAmount: '1500000' })} />, 'vi');
    expect(itemHtml).toContain('data-testid="order-settlement-estimate"');
    expect(itemHtml).toContain('Ước tính');
  });

  it('requires verified recipient and non-grant contact link before enabling CS settlement UI', () => {
    expect(canShowVerifiedSettlement({ partyLinkedBy: 'grant', conversationKind: 'direct', senderUnverified: false })).toBe(false);
    expect(canShowVerifiedSettlement({ partyLinkedBy: 'person', conversationKind: 'direct', senderUnverified: true })).toBe(false);
    expect(canShowVerifiedSettlement({ partyLinkedBy: 'person', conversationKind: 'lead', senderUnverified: false })).toBe(false);
    expect(canShowVerifiedSettlement({ partyLinkedBy: 'person', conversationKind: 'email', senderUnverified: undefined })).toBe(false);
    expect(canShowVerifiedSettlement({ partyLinkedBy: 'person', conversationKind: 'email', senderUnverified: true })).toBe(false);
    expect(canShowVerifiedSettlement({ partyLinkedBy: 'person', conversationKind: 'email', senderUnverified: false })).toBe(true);
    expect(canShowVerifiedSettlement({ partyLinkedBy: 'person', conversationKind: 'direct', senderUnverified: false })).toBe(true);
    expect(canShowVerifiedSettlement({ conversationKind: 'direct' })).toBe(true);
  });
});

describe('OrderSettlementChip mounted DOM: finance gating, partial scope, InfoPopover, and Dy reminder reuse', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.qc.clear();
    testState.modules = ['kernel', 'crm', 'finance'];
    testState.aiMeter = { aiOn: true, state: 'ok', resetAt: null, percent: 10 };
    testState.dealOrders = [makeOrder(ORDER_1, 'DH-2026-0001')];
    testState.dealOrdersHasMore = false;
    testState.contactOrders = [makeOrder(ORDER_1, 'DH-2026-0001')];
    testState.contactOrdersNext = null;
    testState.contactOrdersPages = null;
    testState.contactOrdersError = null;
    testState.settlementResult = { items: [makeSettlement({ state: 'overdue', dueDate: '2026-12-10' })] };
    testState.settlementByOrderId = null;
    testState.settlementError = null;
    testState.settlementCalls = [];
    testState.contactOrdersCalls = [];
    testState.reminderDraftResult = makeReminderDraft();
    testState.reminderDraftError = null;
    testState.reminderDraftCalls = [];
    testState.customerCollectionResult = { partyId: PARTY_ID, termsDays: null, effectiveTermsDays: 30, pausedUntil: null };
    testState.reminderWordingResult = {
      ai: 'used',
      words: {
        lead: 'Kính mong Quý khách kiểm tra và hoàn tất thanh toán các hóa đơn bên dưới.',
        closing: 'Xin cảm ơn Quý khách rất nhiều.',
      },
    };
    testState.reminderWordingCalls = [];
    testState.reminderSendCalls = [];
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
  });

  async function mountNode(node: ReactNode, locale: 'vi' | 'en' = 'vi'): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.qc}>
          <IntlProvider locale={locale} messages={catalog(locale)}>
            {node}
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    return container;
  }

  function click(node: FakeDomNode | null): void {
    expect(node).not.toBeNull();
    node!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
  }

  // React 19 initTextarea writes initial controlled <textarea> text to defaultValue on FakeDomNode
  // and writes subsequent updates to value.
  function readTextareaValue(node: FakeDomNode | null): string {
    if (!node) return '';
    return node.value || ((node as unknown as { defaultValue?: string }).defaultValue ?? '');
  }

  it('opens InfoPopover with estimate explanation when customer has undated balance', async () => {
    const container = await mountNode(
      <OrderSettlementChip
        settlement={makeSettlement({ state: 'unpaid', openAmount: '12000000', dueDate: '2026-12-25' })}
        undatedAmount="2000000"
      />,
    );

    const trigger = container.querySelector('[data-slot="info-popover-trigger"]');
    expect(trigger).not.toBeNull();
    await act(async () => {
      click(trigger);
    });

    const text = normalize(container.textContent);
    expect(text).toContain('Tình trạng thu tiền từ Kế toán');
    expect(text).toContain('Còn phải thu: 12.000.000 ₫');
    expect(text).toContain('Số dư chưa gắn hóa đơn: 2.000.000 ₫');
    expect(container.querySelector('[data-testid="order-settlement-estimate-note"]')).not.toBeNull();
  });

  it('mounts chips in DealOrders and DealSettlementSummary, bounds to 100 orders, and hides silently on SIGNAL_PARTIAL_VIEW_CODE or finance off', async () => {
    const container = await mountNode(
      <>
        <DealSettlementSummary dealId={DEAL_ID} />
        <DealOrders dealId={DEAL_ID} canEdit />
      </>,
    );

    await waitUntil(() => container.querySelector('[data-testid="deal-settlement-chip"]') !== null, 'deal chip rendered');
    expect(normalize(container.textContent)).toContain('Quá hạn');
    expect(testState.settlementCalls.length).toBeGreaterThan(0);

    // Partial books scope: must hide silently with zero amounts and zero error text leaked.
    await domHarness.teardownScopedDom();
    testState.qc.clear();
    testState.settlementCalls = [];
    testState.settlementError = Object.assign(new Error('partial scope 999999'), { code: SIGNAL_PARTIAL_VIEW_CODE, status: 403 });
    const partialContainer = await mountNode(
      <>
        <DealSettlementSummary dealId={DEAL_ID} />
        <DealOrders dealId={DEAL_ID} canEdit />
      </>,
    );
    await waitUntil(() => testState.settlementCalls.length > 0, 'settlement query attempted');
    expect(partialContainer.querySelector('[data-testid="deal-settlement-chip"]')).toBeNull();
    expect(partialContainer.querySelector('[data-testid="order-settlement-chip"]')).toBeNull();
    expect(partialContainer.textContent).not.toContain('999999');
    expect(partialContainer.textContent).not.toContain('12.000.000');

    // Finance module disabled: zero settlement calls fire and no chip renders.
    await domHarness.teardownScopedDom();
    testState.qc.clear();
    testState.modules = ['kernel', 'crm'];
    testState.settlementError = null;
    testState.settlementCalls = [];
    expect(financeModuleEnabled()).toBe(false);
    const noFinanceContainer = await mountNode(<DealSettlementSummary dealId={DEAL_ID} />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(testState.settlementCalls).toEqual([]);
    expect(noFinanceContainer.textContent).toBe('');

    // Bounding to SALES_ORDER_SETTLEMENT_ORDERS_MAX (100) and flagging truncated deal order sets honestly.
    await domHarness.teardownScopedDom();
    testState.qc.clear();
    testState.modules = ['kernel', 'crm', 'finance'];
    testState.settlementCalls = [];
    testState.dealOrders = Array.from({ length: SALES_ORDER_SETTLEMENT_ORDERS_MAX + 5 }, (_, idx) =>
      makeOrder(`00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`, `DH-${idx + 1}`),
    );
    testState.settlementResult = {
      items: testState.dealOrders.slice(0, SALES_ORDER_SETTLEMENT_ORDERS_MAX).map((o, idx) =>
        makeSettlement({
          orderId: o.id,
          state: idx === 0 ? 'overdue' : 'paid',
          openAmount: idx === 0 ? '12000000' : '0',
          dueDate: idx === 0 ? '2026-12-10' : null,
        }),
      ),
    };
    const boundedContainer = await mountNode(
      <>
        <DealSettlementSummary dealId={DEAL_ID} />
        <DealOrders dealId={DEAL_ID} canEdit />
      </>,
    );
    await waitUntil(() => testState.settlementCalls.length > 0, 'bounded settlement query called');
    expect(testState.settlementCalls[0]?.orderIds).toHaveLength(SALES_ORDER_SETTLEMENT_ORDERS_MAX);
    expect(boundedContainer.querySelector('[data-testid="order-settlement-truncated"]')?.textContent).toContain('100/105');

    // Exact 100 paid orders (no omitted rows beyond cap) renders clean "Đã thu" without false truncation.
    await domHarness.teardownScopedDom();
    testState.qc.clear();
    testState.dealOrdersHasMore = false;
    testState.dealOrders = Array.from({ length: SALES_ORDER_SETTLEMENT_ORDERS_MAX }, (_, idx) =>
      makeOrder(`00000000-0000-4000-8000-${String(idx + 1000).padStart(12, '0')}`, `DH-P-${idx + 1}`),
    );
    testState.settlementResult = {
      items: testState.dealOrders.map((o) => makeSettlement({ orderId: o.id, state: 'paid', openAmount: '0', dueDate: null })),
    };
    const exactCapPaidContainer = await mountNode(<DealSettlementSummary dealId={DEAL_ID} />);
    await waitUntil(() => exactCapPaidContainer.querySelector('[data-testid="deal-settlement-chip"]') !== null, 'exact 100 deal paid rendered');
    expect(exactCapPaidContainer.querySelector('[data-testid="order-settlement-badge"]')?.textContent).toBe('Đã thu');
    expect(exactCapPaidContainer.querySelector('[data-testid="order-settlement-truncated"]')).toBeNull();

    // Never display bare "Đã thu" when crm.salesOrders.list confirms older rows exist beyond byDeal's 100-row cap.
    await domHarness.teardownScopedDom();
    testState.qc.clear();
    testState.dealOrdersHasMore = true;
    const cappedPaidContainer = await mountNode(<DealSettlementSummary dealId={DEAL_ID} />);
    await waitUntil(() => cappedPaidContainer.querySelector('[data-testid="deal-settlement-chip"]') !== null, 'capped deal paid rendered');
    expect(cappedPaidContainer.textContent).toContain('Đã thu 100 đơn gần nhất');
    testState.dealOrdersHasMore = false;

    // Mixed 95 confirmed + 5 cancelled orders hitting byDeal's 100-row cap with next === null
    // renders clean "Đã thu" without false truncation.
    await domHarness.teardownScopedDom();
    testState.qc.clear();
    testState.dealOrders = Array.from({ length: SALES_ORDER_SETTLEMENT_ORDERS_MAX }, (_, idx) =>
      makeOrder(`00000000-0000-4000-8000-${String(idx + 2000).padStart(12, '0')}`, `DH-M-${idx + 1}`, idx >= 95 ? 'cancelled' : 'confirmed'),
    );
    testState.settlementResult = {
      items: testState.dealOrders.slice(0, 95).map((o) => makeSettlement({ orderId: o.id, state: 'paid', openAmount: '0', dueDate: null })),
    };
    const mixedCapPaidContainer = await mountNode(<DealSettlementSummary dealId={DEAL_ID} />);
    await waitUntil(() => mixedCapPaidContainer.querySelector('[data-testid="deal-settlement-chip"]') !== null, 'mixed 100 deal paid rendered');
    expect(mixedCapPaidContainer.querySelector('[data-testid="order-settlement-badge"]')?.textContent).toBe('Đã thu');
    expect(mixedCapPaidContainer.querySelector('[data-testid="order-settlement-truncated"]')).toBeNull();
  });

  it('drafts polite payment reminder in CS Inbox via finance.payment_reminder.draft with AI off, inserts into reply on person click, and never auto-sends', async () => {
    testState.aiMeter = { aiOn: false, state: 'off', resetAt: null, percent: null };
    testState.reminderDraftResult = makeReminderDraft({ other: '1500000' });

    const dispatched: CustomEvent[] = [];
    const globalTarget = globalThis as unknown as { dispatchEvent?: (ev: Event) => boolean };
    const previousDispatchEvent = globalTarget.dispatchEvent;
    globalTarget.dispatchEvent = (ev: Event) => {
      dispatched.push(ev as CustomEvent);
      return true;
    };

    try {
      const container = await mountNode(
        <ContactOrderSettlementSection
          conversationId={CONVERSATION_ID}
          partyId={PARTY_ID}
          partyName="Công ty An Phát"
          conversationKind="direct"
          canWrite
          canReply
        />,
      );

      await waitUntil(() => container.querySelector('[data-testid="contact-payment-reminder-draft"]') !== null, 'draft button rendered');
      expect(testState.reminderDraftCalls).toEqual([]);
      expect(testState.reminderSendCalls).toEqual([]);

      await act(async () => {
        click(container.querySelector('[data-testid="contact-payment-reminder-draft"]'));
      });

      await waitUntil(() => container.querySelector('[data-testid="contact-payment-reminder-box"]') !== null, 'draft box rendered');
      expect(testState.reminderDraftCalls).toEqual([{ partyId: PARTY_ID }]);
      expect(testState.reminderSendCalls).toEqual([]);
      expect(container.querySelector('[data-testid="contact-payment-reminder-wording"]')).toBeNull();
      // Undated balance on draft (`other: '1500000'`) marks the chip as an estimate.
      expect(container.querySelector('[data-testid="order-settlement-estimate"]')).not.toBeNull();

      const textarea = container.querySelector('[data-testid="contact-payment-reminder-text"]')!;
      const initialDraftText = readTextareaValue(textarea);
      expect(normalize(initialDraftText)).toContain('12.000.000 ₫');
      expect(initialDraftText).toContain('LDY 1C26TAA-0000042');
      expect(normalize(container.textContent)).toContain('AI đang tắt');

      await act(async () => {
        click(container.querySelector('[data-testid="contact-payment-reminder-insert"]'));
      });
      expect(testState.reminderSendCalls).toEqual([]);
      const insertEvent = dispatched.find((e) => e.type === REPLY_INSERT_EVENT);
      expect(insertEvent?.detail).toEqual({
        conversationId: CONVERSATION_ID,
        text: initialDraftText,
      });
      expect(container.querySelector('[data-testid="contact-payment-reminder-inserted"]')).not.toBeNull();
    } finally {
      if (previousDispatchEvent === undefined) delete globalTarget.dispatchEvent;
      else globalTarget.dispatchEvent = previousDispatchEvent;
    }
  });

  it('supports optional AI wording polish and undo when AI is on, blocks reply insert on public comments, and handles NOTHING_OVERDUE and CUSTOMER_PAUSED', async () => {
    const container = await mountNode(
      <ContactOrderSettlementSection
        conversationId={CONVERSATION_ID}
        partyId={PARTY_ID}
        partyName="Công ty An Phát"
        conversationKind="comment_thread"
        canWrite
        canReply
      />,
    );

    await waitUntil(() => container.querySelector('[data-testid="contact-payment-reminder-draft"]') !== null, 'draft button rendered');
    await act(async () => {
      click(container.querySelector('[data-testid="contact-payment-reminder-draft"]'));
    });
    await waitUntil(() => container.querySelector('[data-testid="contact-payment-reminder-wording"]') !== null, 'wording button rendered');

    // Public comment thread must never offer direct reply insertion of private payment details.
    expect(container.querySelector('[data-testid="contact-payment-reminder-insert"]')).toBeNull();

    const original = readTextareaValue(container.querySelector('[data-testid="contact-payment-reminder-text"]'));
    await act(async () => {
      click(container.querySelector('[data-testid="contact-payment-reminder-wording"]'));
    });
    await waitUntil(() => container.querySelector('[data-testid="contact-payment-reminder-undo"]') !== null, 'undo rendered');
    expect(testState.reminderWordingCalls).toHaveLength(1);
    const polished = readTextareaValue(container.querySelector('[data-testid="contact-payment-reminder-text"]'));
    expect(polished).toContain('Kính mong Quý khách kiểm tra');
    expect(normalize(polished)).toContain('12.000.000 ₫');
    expect(normalize(container.textContent)).toContain('Dy soạn lời nhắc');
    expect(normalize(container.querySelector('[data-testid="contact-payment-reminder-wording-state"]')?.textContent ?? '')).toContain('Dy đã viết lại lời mở và kết');

    await act(async () => {
      click(container.querySelector('[data-testid="contact-payment-reminder-undo"]'));
    });
    expect(readTextareaValue(container.querySelector('[data-testid="contact-payment-reminder-text"]'))).toBe(original);
    expect(container.querySelector('[data-testid="contact-payment-reminder-wording-state"]')).toBeNull();

    // Member with CRM write but without direct thread reply permission cannot insert into ReplyBox.
    await domHarness.teardownScopedDom();
    testState.qc.clear();
    const noDirectContainer = await mountNode(
      <ContactOrderSettlementSection
        conversationId={CONVERSATION_ID}
        partyId={PARTY_ID}
        partyName="Công ty An Phát"
        conversationKind="direct"
        canWrite
        canWriteThread={false}
        canReply
      />,
    );
    await waitUntil(() => noDirectContainer.querySelector('[data-testid="contact-payment-reminder-draft"]') !== null, 'draft btn no direct');
    await act(async () => {
      click(noDirectContainer.querySelector('[data-testid="contact-payment-reminder-draft"]'));
    });
    await waitUntil(() => noDirectContainer.querySelector('[data-testid="contact-payment-reminder-box"]') !== null, 'draft box no direct');
    expect(noDirectContainer.querySelector('[data-testid="contact-payment-reminder-insert"]')).toBeNull();
    expect(noDirectContainer.querySelector('[data-testid="contact-payment-reminder-copy"]')).not.toBeNull();
    expect(noDirectContainer.textContent).toContain('Bạn chưa có quyền nhắn trực tiếp trong hội thoại này');

    // NOTHING_OVERDUE fallback on unpaid invoice not yet in reminder window.
    await domHarness.teardownScopedDom();
    testState.qc.clear();
    testState.settlementResult = { items: [makeSettlement({ state: 'unpaid', dueDate: '2027-01-15' })] };
    testState.reminderDraftError = Object.assign(new Error('not overdue'), { code: 'NOTHING_OVERDUE', status: 409 });
    const fallbackContainer = await mountNode(
      <ContactOrderSettlementSection
        conversationId={CONVERSATION_ID}
        partyId={PARTY_ID}
        partyName="Công ty An Phát"
        conversationKind="direct"
        canWrite
        canReply
      />,
    );
    await waitUntil(() => fallbackContainer.querySelector('[data-testid="contact-payment-reminder-draft"]') !== null, 'unpaid draft button');
    await act(async () => {
      click(fallbackContainer.querySelector('[data-testid="contact-payment-reminder-draft"]'));
    });
    await waitUntil(
      () => fallbackContainer.querySelector('[data-testid="contact-payment-reminder-fallback-note"]') !== null,
      'fallback note rendered',
    );
    expect(normalize(readTextareaValue(fallbackContainer.querySelector('[data-testid="contact-payment-reminder-text"]')))).toContain('DH-2026-0001');

    // CUSTOMER_PAUSED via customer collection pause blocks chip fallback even if draft API returned NOTHING_OVERDUE.
    await domHarness.teardownScopedDom();
    testState.qc.clear();
    testState.reminderDraftCalls = [];
    testState.reminderDraftError = Object.assign(new Error('not overdue'), { code: 'NOTHING_OVERDUE', status: 409 });
    testState.customerCollectionResult = { partyId: PARTY_ID, termsDays: null, effectiveTermsDays: 30, pausedUntil: '2099-12-31' };
    const pausedFallbackContainer = await mountNode(
      <ContactOrderSettlementSection
        conversationId={CONVERSATION_ID}
        partyId={PARTY_ID}
        partyName="Công ty An Phát"
        conversationKind="direct"
        canWrite
        canReply
      />,
    );
    await waitUntil(
      () => pausedFallbackContainer.querySelector('[data-testid="contact-payment-reminder-draft"]') !== null,
      'paused fallback draft button',
    );
    await act(async () => {
      click(pausedFallbackContainer.querySelector('[data-testid="contact-payment-reminder-draft"]'));
    });
    await waitUntil(
      () => pausedFallbackContainer.querySelector('[data-testid="contact-payment-reminder-paused"]') !== null,
      'paused fallback notice rendered',
    );
    expect(pausedFallbackContainer.querySelector('[data-testid="contact-payment-reminder-box"]')).toBeNull();
    expect(testState.reminderDraftCalls).toEqual([]);
    testState.customerCollectionResult = { partyId: PARTY_ID, termsDays: null, effectiveTermsDays: 30, pausedUntil: null };

    // CUSTOMER_PAUSED direct API refusal notice.
    await domHarness.teardownScopedDom();
    testState.qc.clear();
    testState.reminderDraftError = Object.assign(new Error('paused'), { code: 'CUSTOMER_PAUSED', status: 409 });
    const pausedContainer = await mountNode(
      <ContactOrderSettlementSection
        conversationId={CONVERSATION_ID}
        partyId={PARTY_ID}
        partyName="Công ty An Phát"
        conversationKind="direct"
        canWrite
        canReply
      />,
    );
    await waitUntil(() => pausedContainer.querySelector('[data-testid="contact-payment-reminder-draft"]') !== null, 'paused draft button');
    await act(async () => {
      click(pausedContainer.querySelector('[data-testid="contact-payment-reminder-draft"]'));
    });
    await waitUntil(() => pausedContainer.querySelector('[data-testid="contact-payment-reminder-paused"]') !== null, 'paused notice rendered');
  });

  it('hides ContactOrderSettlementSection silently on SIGNAL_PARTIAL_VIEW_CODE or when finance module is disabled', async () => {
    testState.settlementError = Object.assign(new Error('partial secret 888888'), { code: SIGNAL_PARTIAL_VIEW_CODE, status: 403 });
    const partialContainer = await mountNode(
      <ContactOrderSettlementSection
        conversationId={CONVERSATION_ID}
        partyId={PARTY_ID}
        partyName="Công ty An Phát"
        conversationKind="direct"
        canWrite
        canReply
      />,
    );
    await waitUntil(() => testState.settlementCalls.length > 0, 'contact settlement queried');
    expect(partialContainer.querySelector('[data-testid="contact-order-settlement"]')).toBeNull();
    expect(partialContainer.textContent).not.toContain('888888');

    await domHarness.teardownScopedDom();
    testState.qc.clear();
    testState.modules = ['kernel', 'crm'];
    testState.contactOrdersCalls = [];
    testState.settlementCalls = [];
    const disabledContainer = await mountNode(
      <ContactOrderSettlementSection
        conversationId={CONVERSATION_ID}
        partyId={PARTY_ID}
        partyName="Công ty An Phát"
        conversationKind="direct"
        canWrite
        canReply
      />,
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(testState.contactOrdersCalls).toEqual([]);
    expect(testState.settlementCalls).toEqual([]);
    expect(disabledContainer.textContent).toBe('');

    // Transient non-partial 500 error keeps ContactOrderSettlementSection and reminder drafting usable.
    await domHarness.teardownScopedDom();
    testState.qc.clear();
    testState.modules = ['kernel', 'crm', 'finance'];
    testState.settlementError = Object.assign(new Error('upstream timeout'), { code: 'INTERNAL_SERVER_ERROR', status: 500 });
    const transientContainer = await mountNode(
      <ContactOrderSettlementSection
        conversationId={CONVERSATION_ID}
        partyId={PARTY_ID}
        partyName="Công ty An Phát"
        conversationKind="direct"
        canWrite
        canReply
      />,
    );
    await waitUntil(
      () => transientContainer.querySelector('[data-testid="contact-order-settlement-unavailable"]') !== null,
      'transient unavailable notice rendered',
    );
    expect(transientContainer.querySelector('[data-testid="contact-payment-reminder-draft"]')).not.toBeNull();
    testState.reminderDraftError = null;
    testState.reminderDraftResult = makeReminderDraft();
    await act(async () => {
      click(transientContainer.querySelector('[data-testid="contact-payment-reminder-draft"]'));
    });
    await waitUntil(
      () => transientContainer.querySelector('[data-testid="contact-payment-reminder-box"]') !== null,
      'reminder draft still succeeds when settlement query transiently fails',
    );

    // NOTHING_OVERDUE when no aggregated chip exists shows clear no-overdue status notice.
    testState.reminderDraftError = Object.assign(new Error('not overdue'), { code: 'NOTHING_OVERDUE', status: 409 });
    await act(async () => {
      click(transientContainer.querySelector('[data-testid="contact-payment-reminder-draft"]'));
    });
    await waitUntil(
      () => transientContainer.querySelector('[data-testid="contact-payment-reminder-no-overdue"]') !== null,
      'no-overdue hint rendered',
    );

    // Mid-session CRM module disable (`MODULE_OFF` with data.module = 'crm') hides ContactOrderSettlementSection silently.
    await domHarness.teardownScopedDom();
    testState.qc.clear();
    testState.settlementError = null;
    testState.contactOrdersCalls = [];
    testState.contactOrdersError = Object.assign(new Error('module off'), { code: 'MODULE_OFF', status: 404, data: { module: 'crm' } });
    const crmOffContainer = await mountNode(
      <ContactOrderSettlementSection
        conversationId={CONVERSATION_ID}
        partyId={PARTY_ID}
        partyName="Công ty An Phát"
        conversationKind="direct"
        canWrite
        canReply
      />,
    );
    await waitUntil(() => testState.contactOrdersCalls.length > 0, 'contact orders queried');
    expect(crmOffContainer.querySelector('[data-testid="contact-order-settlement"]')).toBeNull();
    expect(crmOffContainer.textContent).toBe('');
    testState.contactOrdersError = null;

    // Stale cached unpaid balance settled concurrently before click: NOTHING_OVERDUE must re-read live
    // balances and refuse creating a stale chip_fallback reminder once settled.
    await domHarness.teardownScopedDom();
    testState.qc.clear();
    testState.settlementError = null;
    testState.settlementResult = { items: [makeSettlement({ state: 'unpaid', openAmount: '12000000', dueDate: '2027-01-15' })] };
    testState.reminderDraftError = Object.assign(new Error('not overdue'), { code: 'NOTHING_OVERDUE', status: 409 });
    const raceContainer = await mountNode(
      <ContactOrderSettlementSection
        conversationId={CONVERSATION_ID}
        partyId={PARTY_ID}
        partyName="Công ty An Phát"
        conversationKind="direct"
        canWrite
        canReply
      />,
    );
    await waitUntil(() => raceContainer.querySelector('[data-testid="contact-payment-reminder-draft"]') !== null, 'race unpaid chip mounted');
    expect(normalize(raceContainer.textContent)).toContain('12.000.000');

    // Customer settles invoice after initial cache load and before clicking Draft reminder.
    testState.settlementCalls = [];
    testState.settlementResult = { items: [makeSettlement({ state: 'paid', openAmount: '0', dueDate: null })] };
    await act(async () => {
      click(raceContainer.querySelector('[data-testid="contact-payment-reminder-draft"]'));
    });
    await waitUntil(
      () => raceContainer.querySelector('[data-testid="contact-payment-reminder-no-overdue"]') !== null,
      'stale cache re-read switched to no-overdue notice',
    );
    expect(testState.settlementCalls.length).toBeGreaterThan(0);
    expect(raceContainer.querySelector('[data-testid="contact-payment-reminder-box"]')).toBeNull();
    expect(raceContainer.textContent).toContain('Đã thu');

    // Unconfirmed grant link (`partyLinkedBy: 'grant'`) and unverified sender (`senderUnverified: true`)
    // must fire zero CRM/finance/reminder calls and render empty.
    await domHarness.teardownScopedDom();
    testState.qc.clear();
    testState.modules = ['kernel', 'crm', 'finance'];
    testState.contactOrdersCalls = [];
    testState.settlementCalls = [];
    const grantLinkContainer = await mountNode(
      <ContactOrderSettlementSection
        conversationId={CONVERSATION_ID}
        partyId={PARTY_ID}
        partyName="Công ty An Phát"
        conversationKind="direct"
        partyLinkedBy="grant"
        senderUnverified={false}
        canWrite
        canReply
      />,
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(testState.contactOrdersCalls).toEqual([]);
    expect(testState.settlementCalls).toEqual([]);
    expect(grantLinkContainer.textContent).toBe('');

    await domHarness.teardownScopedDom();
    testState.qc.clear();
    const unverifiedEmailContainer = await mountNode(
      <ContactOrderSettlementSection
        conversationId={CONVERSATION_ID}
        partyId={PARTY_ID}
        partyName="Công ty An Phát"
        conversationKind="email"
        partyLinkedBy="person"
        canWrite
        canReply
      />,
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(testState.contactOrdersCalls).toEqual([]);
    expect(testState.settlementCalls).toEqual([]);
    expect(unverifiedEmailContainer.textContent).toBe('');

    // Cursor `next !== null` on paid recent orders shows partial paid status and keeps draft reminder button available.
    await domHarness.teardownScopedDom();
    testState.qc.clear();
    testState.settlementError = null;
    testState.settlementResult = { items: [makeSettlement({ state: 'paid', openAmount: '0', dueDate: null })] };
    testState.contactOrdersNext = { createdAt: '2026-10-01T00:00:00.000Z', id: ORDER_1 };
    const pagedContainer = await mountNode(
      <ContactOrderSettlementSection
        conversationId={CONVERSATION_ID}
        partyId={PARTY_ID}
        partyName="Công ty An Phát"
        conversationKind="direct"
        canWrite
        canReply
      />,
    );
    await waitUntil(
      () => pagedContainer.querySelector('[data-testid="contact-settlement-chip"]') !== null,
      'paged contact chip rendered',
    );
    expect(pagedContainer.textContent).toContain('Đã thu 1 đơn gần nhất');
    expect(pagedContainer.querySelector('[data-testid="contact-payment-reminder-draft"]')).not.toBeNull();
  });

  it('formats deterministic reminder text helpers directly in vi and en', () => {
    type TranslatorArg = Parameters<typeof formatPaymentReminderDraftText>[2];
    const tVi = ((key: string, values?: Record<string, unknown>) => {
      const entry = (catalog('vi').quotes.orders.settlement as Record<string, unknown>)[key] as string;
      return Object.entries(values ?? {}).reduce((acc, [k, v]) => acc.replaceAll(`{${k}}`, String(v)), entry);
    }) as unknown as TranslatorArg;
    const tEn = ((key: string, values?: Record<string, unknown>) => {
      const entry = (catalog('en').quotes.orders.settlement as Record<string, unknown>)[key] as string;
      return Object.entries(values ?? {}).reduce((acc, [k, v]) => acc.replaceAll(`{${k}}`, String(v)), entry);
    }) as unknown as TranslatorArg;

    const viText = normalize(formatPaymentReminderDraftText(makeReminderDraft(), 'vi', tVi));
    expect(viText).toContain('1C26TAA-0000042');
    expect(viText).toContain('12.000.000 ₫');
    expect(viText).toContain('Vietcombank');
    expect(viText).toContain('LDY 1C26TAA-0000042');

    const manyInvoices = Array.from({ length: 12 }, (_, idx) => ({
      id: `00000000-0000-4000-8000-${String(500 + idx).padStart(12, '0')}`,
      series: idx === 0 ? '' : '1C26TAA',
      number: `000010${idx}`,
      date: '2026-11-10',
      dueDate: '2026-12-10',
      daysOverdue: 6,
      amountDue: '1000000',
      currency: 'VND',
      foreignTotal: null,
      foreignAmountDue: null,
      ...(idx === 0 ? { opening: true } : {}),
    }));
    const overflowText = normalize(formatPaymentReminderDraftText(makeReminderDraft({ invoices: manyInvoices }), 'vi', tVi));
    expect(overflowText).toContain('Số dư đầu kỳ #0000100');
    expect(overflowText).toContain('...và 2 hóa đơn khác.');

    const enFallback = normalize(
      formatChipFallbackReminderText(
        {
          partyName: 'An Phat Co',
          orders: [makeOrder(ORDER_1, 'DH-2026-0001')],
          settlementsByOrderId: new Map([[ORDER_1, makeSettlement({ openAmount: '8500000', dueDate: '2026-12-30' })]]),
          totalOpenAmount: '8500000',
        },
        'en',
        tEn,
      ),
    );
    expect(enFallback).toContain('Dear An Phat Co');
    expect(enFallback).toContain('DH-2026-0001');

    // Truncated fallback reminder clearly signals listed-order scope instead of asserting full total.
    const manyOrders = Array.from({ length: 12 }, (_, idx) =>
      makeOrder(`00000000-0000-4000-8000-${String(900 + idx).padStart(12, '0')}`, `DH-T-${idx + 1}`),
    );
    const manySettlements = new Map(
      manyOrders.map((o) => [o.id, makeSettlement({ orderId: o.id, openAmount: '1000000', dueDate: '2027-01-15' })]),
    );
    const truncatedVi = normalize(
      formatChipFallbackReminderText(
        {
          partyName: 'Công ty An Phát',
          orders: manyOrders,
          settlementsByOrderId: manySettlements,
          totalOpenAmount: '12000000',
          truncated: true,
          listedOrderCount: 100,
        },
        'vi',
        tVi,
      ),
    );
    expect(truncatedVi).toContain('...và 2 đơn còn nợ khác.');
    expect(truncatedVi).toContain('mới kiểm tra 100 đơn xác nhận gần nhất');
    expect(truncatedVi).toContain('Tổng tạm tính (100 đơn gần nhất): 12.000.000 ₫');
    expect(truncatedVi).not.toContain('Tổng còn phải thu:');

    const truncatedEn = normalize(
      formatChipFallbackReminderText(
        {
          partyName: 'An Phat Co',
          orders: manyOrders.slice(0, 2),
          settlementsByOrderId: manySettlements,
          totalOpenAmount: '2000000',
          truncated: true,
          listedOrderCount: 100,
        },
        'en',
        tEn,
      ),
    );
    expect(truncatedEn).toContain('Only the latest 100 confirmed orders were checked');
    expect(truncatedEn).toContain('Subtotal (latest 100 orders): ₫2,000,000');
    expect(truncatedEn).not.toContain('Total open balance:');
  });

  it('paginates NOTHING_OVERDUE fallback past page 1 and signals truncation when orders exceed page cap (#9334)', async () => {
    // Page 1 has 100 paid confirmed orders + next cursor; page 2 has 2 unpaid orders.
    const page1Orders = Array.from({ length: SALES_ORDER_SETTLEMENT_ORDERS_MAX }, (_, idx) =>
      makeOrder(`00000000-0000-4000-8000-${String(3000 + idx).padStart(12, '0')}`, `DH-P1-${idx + 1}`),
    );
    const page2OrderA = makeOrder('00000000-0000-4000-8000-000000004001', 'DH-P2-1');
    const page2OrderB = makeOrder('00000000-0000-4000-8000-000000004002', 'DH-P2-2');
    const cursor1 = { createdAt: '2026-11-01T00:00:00.000Z', id: page1Orders.at(-1)!.id };
    testState.contactOrdersPages = {
      first: { items: page1Orders, next: cursor1 },
      [cursor1.id]: { items: [page2OrderA, page2OrderB], next: null },
    };
    const byId = new Map<string, SalesOrderSettlementItem>();
    for (const o of page1Orders) {
      byId.set(o.id, makeSettlement({ orderId: o.id, state: 'paid', openAmount: '0', dueDate: null }));
    }
    byId.set(page2OrderA.id, makeSettlement({ orderId: page2OrderA.id, state: 'unpaid', openAmount: '3000000', dueDate: '2027-01-20' }));
    byId.set(page2OrderB.id, makeSettlement({ orderId: page2OrderB.id, state: 'unpaid', openAmount: '4500000', dueDate: '2027-01-25' }));
    testState.settlementByOrderId = byId;
    testState.reminderDraftError = Object.assign(new Error('not overdue'), { code: 'NOTHING_OVERDUE', status: 409 });

    const pagedFallbackContainer = await mountNode(
      <ContactOrderSettlementSection
        conversationId={CONVERSATION_ID}
        partyId={PARTY_ID}
        partyName="Công ty An Phát"
        conversationKind="direct"
        canWrite
        canReply
      />,
    );
    await waitUntil(
      () => pagedFallbackContainer.querySelector('[data-testid="contact-payment-reminder-draft"]') !== null,
      'paged draft button ready',
    );
    await act(async () => {
      click(pagedFallbackContainer.querySelector('[data-testid="contact-payment-reminder-draft"]'));
    });
    await waitUntil(
      () => pagedFallbackContainer.querySelector('[data-testid="contact-payment-reminder-box"]') !== null,
      'paged fallback reminder box rendered',
    );
    const pagedText = normalize(readTextareaValue(pagedFallbackContainer.querySelector('[data-testid="contact-payment-reminder-text"]')));
    expect(pagedText).toContain('DH-P2-1');
    expect(pagedText).toContain('DH-P2-2');
    expect(pagedText).toContain('Tổng còn phải thu: 7.500.000 ₫');
    expect(pagedText).not.toContain('Tổng tạm tính');

    // Paying an order on page 2 must invalidate the multi-page fallback draft even though page 1 stayed paid.
    byId.set(page2OrderA.id, makeSettlement({ orderId: page2OrderA.id, state: 'paid', openAmount: '0', dueDate: null }));
    await act(async () => {
      await testState.qc.invalidateQueries({ queryKey: ['financeSalesOrders', 'settlement'] });
    });
    await waitUntil(
      () => pagedFallbackContainer.querySelector('[data-testid="contact-payment-reminder-stale"]') !== null,
      'page 2 partial payment invalidated fallback draft',
    );
    expect(pagedFallbackContainer.querySelector('[data-testid="contact-payment-reminder-copy"]')?.hasAttribute('disabled')).toBe(true);
    expect(pagedFallbackContainer.querySelector('[data-testid="contact-payment-reminder-insert"]')?.hasAttribute('disabled')).toBe(true);

    // Paying the last remaining order on page 2 keeps the stale lock latched after refetch.
    const callsBeforeFinalPay = testState.settlementCalls.length;
    byId.set(page2OrderB.id, makeSettlement({ orderId: page2OrderB.id, state: 'paid', openAmount: '0', dueDate: null }));
    await act(async () => {
      await testState.qc.invalidateQueries({ queryKey: ['financeSalesOrders', 'settlement'] });
    });
    await waitUntil(() => testState.settlementCalls.length > callsBeforeFinalPay, 'page 2 full settlement refetched');
    expect(pagedFallbackContainer.querySelector('[data-testid="contact-payment-reminder-stale"]')).not.toBeNull();
    expect(pagedFallbackContainer.querySelector('[data-testid="contact-payment-reminder-copy"]')?.hasAttribute('disabled')).toBe(true);

    // When cursor remains non-null (still truncated after page cap), fallback explicitly states partial scope.
    await domHarness.teardownScopedDom();
    testState.qc.clear();
    testState.contactOrdersPages = null;
    testState.settlementByOrderId = null;
    testState.contactOrders = [makeOrder(ORDER_1, 'DH-TRUNC-1')];
    testState.contactOrdersNext = { createdAt: '2026-10-01T00:00:00.000Z', id: ORDER_1 };
    testState.settlementResult = {
      items: [makeSettlement({ orderId: ORDER_1, state: 'unpaid', openAmount: '9000000', dueDate: '2027-01-20' })],
    };
    const truncatedContainer = await mountNode(
      <ContactOrderSettlementSection
        conversationId={CONVERSATION_ID}
        partyId={PARTY_ID}
        partyName="Công ty An Phát"
        conversationKind="direct"
        canWrite
        canReply
      />,
    );
    await waitUntil(
      () => truncatedContainer.querySelector('[data-testid="contact-payment-reminder-draft"]') !== null,
      'truncated fallback draft button ready',
    );
    await act(async () => {
      click(truncatedContainer.querySelector('[data-testid="contact-payment-reminder-draft"]'));
    });
    await waitUntil(
      () => truncatedContainer.querySelector('[data-testid="contact-payment-reminder-fallback-note"]') !== null,
      'truncated fallback note rendered',
    );
    expect(
      normalize(truncatedContainer.querySelector('[data-testid="contact-payment-reminder-fallback-note"]')?.textContent ?? ''),
    ).toContain('còn đơn cũ hơn chưa liệt kê');
    const truncatedText = normalize(readTextareaValue(truncatedContainer.querySelector('[data-testid="contact-payment-reminder-text"]')));
    expect(truncatedText).toContain('Tổng tạm tính (1 đơn gần nhất): 9.000.000 ₫');
    expect(truncatedText).toContain('vẫn còn các đơn cũ hơn chưa được liệt kê');

    // Empty tail page with next === null clears cursor so fallback does not falsely claim truncation.
    await domHarness.teardownScopedDom();
    testState.qc.clear();
    const emptyTailCursor = { createdAt: '2026-10-15T00:00:00.000Z', id: ORDER_1 };
    testState.contactOrdersNext = null;
    testState.contactOrdersPages = {
      first: { items: [makeOrder(ORDER_1, 'DH-TAIL-1')], next: emptyTailCursor },
      [emptyTailCursor.id]: { items: [], next: null },
    };
    testState.settlementResult = {
      items: [makeSettlement({ orderId: ORDER_1, state: 'unpaid', openAmount: '4000000', dueDate: '2027-01-20' })],
    };
    const tailContainer = await mountNode(
      <ContactOrderSettlementSection
        conversationId={CONVERSATION_ID}
        partyId={PARTY_ID}
        partyName="Công ty An Phát"
        conversationKind="direct"
        canWrite
        canReply
      />,
    );
    await waitUntil(() => tailContainer.querySelector('[data-testid="contact-payment-reminder-draft"]') !== null, 'empty tail draft ready');
    await act(async () => {
      click(tailContainer.querySelector('[data-testid="contact-payment-reminder-draft"]'));
    });
    await waitUntil(() => tailContainer.querySelector('[data-testid="contact-payment-reminder-box"]') !== null, 'empty tail box open');
    const tailText = normalize(readTextareaValue(tailContainer.querySelector('[data-testid="contact-payment-reminder-text"]')));
    expect(tailText).toContain('Tổng còn phải thu: 4.000.000 ₫');
    expect(tailText).not.toContain('Tổng tạm tính');
  });

  it('invalidates stale drafts when hasOpenDebt turns false or payment amounts change (#9334)', async () => {
    const dispatched: CustomEvent[] = [];
    const globalTarget = globalThis as unknown as { dispatchEvent?: (ev: Event) => boolean };
    const previousDispatchEvent = globalTarget.dispatchEvent;
    globalTarget.dispatchEvent = (ev: Event) => {
      dispatched.push(ev as CustomEvent);
      return true;
    };

    try {
      const container = await mountNode(
        <ContactOrderSettlementSection
          conversationId={CONVERSATION_ID}
          partyId={PARTY_ID}
          partyName="Công ty An Phát"
          conversationKind="direct"
          canWrite
          canReply
        />,
      );
      await waitUntil(() => container.querySelector('[data-testid="contact-payment-reminder-draft"]') !== null, 'draft btn ready');
      await act(async () => {
        click(container.querySelector('[data-testid="contact-payment-reminder-draft"]'));
      });
      await waitUntil(() => container.querySelector('[data-testid="contact-payment-reminder-box"]') !== null, 'draft box open');

      const insertBtn = () => container.querySelector('[data-testid="contact-payment-reminder-insert"]');
      const copyBtn = () => container.querySelector('[data-testid="contact-payment-reminder-copy"]');
      expect(insertBtn()?.hasAttribute('disabled')).toBe(false);
      expect(copyBtn()?.hasAttribute('disabled')).toBe(false);

      // Partial payment reduces openAmount from 12,000,000 -> 5,000,000: draft becomes stale with Insert & Copy disabled.
      testState.settlementResult = {
        items: [makeSettlement({ state: 'partly_paid', openAmount: '5000000', dueDate: '2026-12-10' })],
      };
      await act(async () => {
        await testState.qc.invalidateQueries({ queryKey: ['financeSalesOrders', 'settlement'] });
      });
      await waitUntil(() => container.querySelector('[data-testid="contact-payment-reminder-stale"]') !== null, 'changed stale warning rendered');
      expect(insertBtn()?.hasAttribute('disabled')).toBe(true);
      expect(copyBtn()?.hasAttribute('disabled')).toBe(true);
      expect(container.querySelector('[data-testid="contact-payment-reminder-wording"]')?.hasAttribute('disabled')).toBe(true);

      // Clicking disabled Insert/Copy does not dispatch reply insert event.
      await act(async () => {
        click(insertBtn());
      });
      expect(dispatched.some((e) => e.type === REPLY_INSERT_EVENT)).toBe(false);

      // Regenerating draft after partial payment clears stale state and enables Insert/Copy again.
      testState.reminderDraftResult = makeReminderDraft({
        total: '5000000',
        invoices: [
          {
            ...makeReminderDraft().invoices[0]!,
            amountDue: '5000000',
          },
        ],
      });
      await act(async () => {
        click(container.querySelector('[data-testid="contact-payment-reminder-draft"]'));
      });
      await waitUntil(() => container.querySelector('[data-testid="contact-payment-reminder-stale"]') === null, 'regenerated draft clears stale');
      expect(insertBtn()?.hasAttribute('disabled')).toBe(false);
      expect(copyBtn()?.hasAttribute('disabled')).toBe(false);

      // Full payment updates hasOpenDebt to false (state='paid'): draft is marked settled/stale and cannot be copied or inserted.
      testState.settlementResult = {
        items: [makeSettlement({ state: 'paid', openAmount: '0', dueDate: null })],
      };
      await act(async () => {
        await testState.qc.invalidateQueries({ queryKey: ['financeSalesOrders', 'settlement'] });
      });
      await waitUntil(() => container.querySelector('[data-testid="contact-payment-reminder-stale"]') !== null, 'settled stale warning rendered');
      expect(normalize(container.querySelector('[data-testid="contact-payment-reminder-stale"]')?.textContent ?? '')).toContain('Đã thu');
      expect(insertBtn()?.hasAttribute('disabled')).toBe(true);
      expect(copyBtn()?.hasAttribute('disabled')).toBe(true);
      expect(container.querySelector('[data-testid="contact-payment-reminder-draft"]')).toBeNull();

      // Subsequent transient query error must keep stale lock intact rather than re-enabling Copy/Insert.
      testState.settlementError = Object.assign(new Error('transient outage'), { code: 'INTERNAL_SERVER_ERROR', status: 500 });
      await act(async () => {
        await testState.qc.invalidateQueries({ queryKey: ['financeSalesOrders', 'settlement'] });
      });
      await waitUntil(() => container.querySelector('[data-testid="contact-order-settlement-unavailable"]') !== null, 'transient error after stale');
      expect(container.querySelector('[data-testid="contact-payment-reminder-stale"]')).not.toBeNull();
      expect(insertBtn()?.hasAttribute('disabled')).toBe(true);
      expect(copyBtn()?.hasAttribute('disabled')).toBe(true);
      testState.settlementError = null;

      // Overdue invoice paid when non-overdue invoice remains: openAmount drops to draft.total (10M -> 5M), must still mark stale.
      await domHarness.teardownScopedDom();
      testState.qc.clear();
      testState.contactOrders = [makeOrder(ORDER_1, 'DH-1')];
      testState.settlementResult = {
        items: [makeSettlement({ orderId: ORDER_1, state: 'overdue', openAmount: '10000000', dueDate: '2026-12-10' })],
      };
      testState.reminderDraftResult = makeReminderDraft({ total: '5000000' });
      const mixedContainer = await mountNode(
        <ContactOrderSettlementSection
          conversationId={CONVERSATION_ID}
          partyId={PARTY_ID}
          partyName="Công ty An Phát"
          conversationKind="direct"
          canWrite
          canReply
        />,
      );
      await waitUntil(() => mixedContainer.querySelector('[data-testid="contact-payment-reminder-draft"]') !== null, 'mixed draft btn');
      await act(async () => {
        click(mixedContainer.querySelector('[data-testid="contact-payment-reminder-draft"]'));
      });
      await waitUntil(() => mixedContainer.querySelector('[data-testid="contact-payment-reminder-box"]') !== null, 'mixed box open');
      testState.settlementResult = {
        items: [makeSettlement({ orderId: ORDER_1, state: 'partly_paid', openAmount: '5000000', dueDate: '2027-01-20' })],
      };
      await act(async () => {
        await testState.qc.invalidateQueries({ queryKey: ['financeSalesOrders', 'settlement'] });
      });
      await waitUntil(() => mixedContainer.querySelector('[data-testid="contact-payment-reminder-stale"]') !== null, 'mixed invoice payment marked stale');
      expect(mixedContainer.querySelector('[data-testid="contact-payment-reminder-insert"]')?.hasAttribute('disabled')).toBe(true);

      // Drafted during transient settlement 500, then recovered with lower openAmount (12M -> 5M): marks stale.
      await domHarness.teardownScopedDom();
      testState.qc.clear();
      testState.settlementError = Object.assign(new Error('upstream timeout'), { code: 'INTERNAL_SERVER_ERROR', status: 500 });
      testState.reminderDraftResult = makeReminderDraft({ total: '12000000' });
      const recoverContainer = await mountNode(
        <ContactOrderSettlementSection
          conversationId={CONVERSATION_ID}
          partyId={PARTY_ID}
          partyName="Công ty An Phát"
          conversationKind="direct"
          canWrite
          canReply
        />,
      );
      await waitUntil(() => recoverContainer.querySelector('[data-testid="contact-payment-reminder-draft"]') !== null, 'transient recovery draft btn');
      await act(async () => {
        click(recoverContainer.querySelector('[data-testid="contact-payment-reminder-draft"]'));
      });
      await waitUntil(() => recoverContainer.querySelector('[data-testid="contact-payment-reminder-box"]') !== null, 'transient recovery box open');
      testState.settlementError = null;
      testState.settlementResult = {
        items: [makeSettlement({ orderId: ORDER_1, state: 'partly_paid', openAmount: '5000000', dueDate: '2026-12-10' })],
      };
      await act(async () => {
        await testState.qc.invalidateQueries({ queryKey: ['financeSalesOrders', 'settlement'] });
      });
      await waitUntil(() => recoverContainer.querySelector('[data-testid="contact-payment-reminder-stale"]') !== null, 'recovered partial payment marked stale');
      expect(recoverContainer.querySelector('[data-testid="contact-payment-reminder-copy"]')?.hasAttribute('disabled')).toBe(true);

      // Opening-balance / non-CRM overdue draft stays valid when unrelated CRM order settles, and checks Finance on subsequent refreshes without requiring a CRM status change.
      await domHarness.teardownScopedDom();
      testState.qc.clear();
      testState.settlementError = null;
      testState.reminderDraftError = null;
      testState.contactOrders = [makeOrder(ORDER_1, 'DH-1')];
      testState.settlementResult = {
        items: [makeSettlement({ orderId: ORDER_1, state: 'unpaid', openAmount: '5000000', dueDate: '2027-02-01' })],
      };
      const openingInv = { ...makeReminderDraft().invoices[0]!, opening: true, amountDue: '10000000' };
      testState.reminderDraftResult = makeReminderDraft({
        invoiceKey: 'b'.repeat(64),
        total: '10000000',
        invoices: [openingInv],
      });
      const openingContainer = await mountNode(
        <ContactOrderSettlementSection
          conversationId={CONVERSATION_ID}
          partyId={PARTY_ID}
          partyName="Công ty An Phát"
          conversationKind="direct"
          canWrite
          canReply
        />,
      );
      await waitUntil(() => openingContainer.querySelector('[data-testid="contact-payment-reminder-draft"]') !== null, 'opening draft btn');
      await act(async () => {
        click(openingContainer.querySelector('[data-testid="contact-payment-reminder-draft"]'));
      });
      await waitUntil(() => openingContainer.querySelector('[data-testid="contact-payment-reminder-box"]') !== null, 'opening box open');

      // Settling CRM order DH-1 must NOT falsely lock the opening-balance draft when Finance still holds that draft.
      testState.reminderDraftCalls = [];
      testState.settlementResult = {
        items: [makeSettlement({ orderId: ORDER_1, state: 'paid', openAmount: '0', dueDate: null })],
      };
      await act(async () => {
        await testState.qc.invalidateQueries({ queryKey: ['financeSalesOrders', 'settlement'] });
      });
      await waitUntil(() => testState.reminderDraftCalls.length >= 1, 'finance draft re-verified on CRM settle');
      expect(openingContainer.querySelector('[data-testid="contact-payment-reminder-stale"]')).toBeNull();
      expect(openingContainer.querySelector('[data-testid="contact-payment-reminder-insert"]')?.hasAttribute('disabled')).toBe(false);
      expect(openingContainer.querySelector('[data-testid="contact-payment-reminder-draft"]')).not.toBeNull();

      // After a transient Finance re-verify failure, unrelated UI re-renders (AI polish/undo) must not cancel or loop draft re-verification,
      // and clearing CRM orders must keep the active opening-balance draft visible.
      await new Promise((resolve) => setTimeout(resolve, 5));
      testState.reminderDraftCalls = [];
      testState.reminderDraftError = Object.assign(new Error('transient finance error'), { code: 'INTERNAL_SERVER_ERROR', status: 500 });
      testState.contactOrders = [];
      await act(async () => {
        await testState.qc.invalidateQueries({ queryKey: ['crm', 'salesOrders', 'list'] });
      });
      await waitUntil(() => testState.reminderDraftCalls.length === 1, 'single re-verify attempt after clearing orders');
      await act(async () => {
        click(openingContainer.querySelector('[data-testid="contact-payment-reminder-wording"]'));
      });
      await waitUntil(() => openingContainer.querySelector('[data-testid="contact-payment-reminder-undo"]') !== null, 'opening polish applied cleanly');
      await act(async () => {
        click(openingContainer.querySelector('[data-testid="contact-payment-reminder-undo"]'));
      });
      expect(testState.reminderDraftCalls).toHaveLength(1);
      expect(openingContainer.querySelector('[data-testid="contact-payment-reminder-box"]')).not.toBeNull();

      // Subsequent poll/refresh with no CRM status change still detects Finance NOTHING_OVERDUE and latches settled.
      await new Promise((resolve) => setTimeout(resolve, 5));
      testState.contactOrders = [makeOrder(ORDER_1, 'DH-1')];
      testState.reminderDraftError = Object.assign(new Error('not overdue'), { code: 'NOTHING_OVERDUE', status: 409 });
      await act(async () => {
        await testState.qc.invalidateQueries({ queryKey: ['crm', 'salesOrders', 'list'] });
      });
      await waitUntil(() => openingContainer.querySelector('[data-testid="contact-payment-reminder-stale"]') !== null, 'opening draft latched settled via Finance NOTHING_OVERDUE');
      expect(openingContainer.querySelector('[data-testid="contact-payment-reminder-copy"]')?.hasAttribute('disabled')).toBe(true);
      expect(openingContainer.querySelector('[data-testid="contact-payment-reminder-draft"]')).toBeNull();
      testState.reminderDraftError = null;
    } finally {
      if (previousDispatchEvent === undefined) delete globalTarget.dispatchEvent;
      else globalTarget.dispatchEvent = previousDispatchEvent;
    }
  });

  it('derives wording channel from conversationKind instead of canInsertReply (#9334)', async () => {
    expect(reminderWordingChannelForKind('direct')).toBe('zalo_oa');
    expect(reminderWordingChannelForKind('email')).toBe('email');
    expect(reminderWordingChannelForKind('comment_thread')).toBe('email');
    expect(reminderWordingChannelForKind('lead')).toBe('email');

    // Verified email thread with full reply permission must still send channel: 'email' (not 'zalo_oa').
    const emailContainer = await mountNode(
      <ContactOrderSettlementSection
        conversationId={CONVERSATION_ID}
        partyId={PARTY_ID}
        partyName="Công ty An Phát"
        conversationKind="email"
        partyLinkedBy="person"
        senderUnverified={false}
        canWrite
        canWriteThread
        canReply
      />,
    );
    await waitUntil(() => emailContainer.querySelector('[data-testid="contact-payment-reminder-draft"]') !== null, 'email draft btn');
    await act(async () => {
      click(emailContainer.querySelector('[data-testid="contact-payment-reminder-draft"]'));
    });
    await waitUntil(() => emailContainer.querySelector('[data-testid="contact-payment-reminder-wording"]') !== null, 'email wording btn');
    await act(async () => {
      click(emailContainer.querySelector('[data-testid="contact-payment-reminder-wording"]'));
    });
    await waitUntil(() => testState.reminderWordingCalls.length === 1, 'email wording called');
    expect(testState.reminderWordingCalls[0]).toEqual({ partyId: PARTY_ID, stage: 'overdue', channel: 'email' });

    // Direct thread with closed reply window (canInsertReply === false) still sends channel: 'zalo_oa'.
    await domHarness.teardownScopedDom();
    testState.qc.clear();
    testState.reminderWordingCalls = [];
    const directClosedContainer = await mountNode(
      <ContactOrderSettlementSection
        conversationId={CONVERSATION_ID}
        partyId={PARTY_ID}
        partyName="Công ty An Phát"
        conversationKind="direct"
        canWrite
        canWriteThread
        canReply={false}
      />,
    );
    await waitUntil(() => directClosedContainer.querySelector('[data-testid="contact-payment-reminder-draft"]') !== null, 'direct closed draft btn');
    await act(async () => {
      click(directClosedContainer.querySelector('[data-testid="contact-payment-reminder-draft"]'));
    });
    await waitUntil(() => directClosedContainer.querySelector('[data-testid="contact-payment-reminder-wording"]') !== null, 'direct closed wording btn');
    await act(async () => {
      click(directClosedContainer.querySelector('[data-testid="contact-payment-reminder-wording"]'));
    });
    await waitUntil(() => testState.reminderWordingCalls.length === 1, 'direct closed wording called');
    expect(testState.reminderWordingCalls[0]).toEqual({ partyId: PARTY_ID, stage: 'overdue', channel: 'zalo_oa' });
  });

  it('uses copyText helper and shows common.copy_failed error toast when clipboard copy fails (#9826)', async () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const clearAllToasts = () => {
      for (const item of currentToasts()) dismissToast(item.id);
    };
    clearAllToasts();

    const setNavigatorClipboard = (writeText: (text: string) => Promise<void>) => {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { clipboard: { writeText } },
      });
    };

    try {
      setNavigatorClipboard(async () => {
        throw new Error('Clipboard permission denied');
      });

      const container = await mountNode(
        <ContactOrderSettlementSection
          conversationId={CONVERSATION_ID}
          partyId={PARTY_ID}
          partyName="Công ty An Phát"
          conversationKind="direct"
          canWrite
          canReply
        />,
      );

      await waitUntil(() => container.querySelector('[data-testid="contact-payment-reminder-draft"]') !== null, 'draft button rendered');
      await act(async () => {
        click(container.querySelector('[data-testid="contact-payment-reminder-draft"]'));
      });
      await waitUntil(() => container.querySelector('[data-testid="contact-payment-reminder-copy"]') !== null, 'copy button rendered');

      await act(async () => {
        click(container.querySelector('[data-testid="contact-payment-reminder-copy"]'));
      });
      await waitUntil(() => currentToasts().some((t) => t.tone === 'error'), 'copy_failed error toast emitted');
      expect(currentToasts().some((t) => t.tone === 'error' && t.message === catalog('vi').common.copy_failed)).toBe(true);
      expect(container.querySelector('[data-testid="contact-payment-reminder-copy"]')?.textContent).toBe(
        catalog('vi').quotes.orders.settlement.copy,
      );

      clearAllToasts();
      const copiedTexts: string[] = [];
      setNavigatorClipboard(async (text) => {
        copiedTexts.push(text);
      });
      await act(async () => {
        click(container.querySelector('[data-testid="contact-payment-reminder-copy"]'));
      });
      await waitUntil(
        () =>
          container.querySelector('[data-testid="contact-payment-reminder-copy"]')?.textContent ===
          catalog('vi').quotes.orders.settlement.copied,
        'copy button shows copied state',
      );
      expect(copiedTexts).toHaveLength(1);
      expect(currentToasts()).toEqual([]);
    } finally {
      clearAllToasts();
      if (originalDescriptor) {
        Object.defineProperty(globalThis, 'navigator', originalDescriptor);
      } else {
        delete (globalThis as { navigator?: unknown }).navigator;
      }
    }
  });
});
