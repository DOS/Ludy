// SPDX-License-Identifier: AGPL-3.0-only
// The delivery panel of a sales order (#2697, #11937, docs/plan/crm-quotes.md step Q4b & §8), rendered on the server from a seeded cache: only goods lines are listed (a note line has nothing to
// deliver), each shows delivered / remaining progress and batch history, a person who may edit gets "Đã giao" / "Giao thêm" whenever remaining quantity > 0 (including after reversal) and "Hoàn giao"
// on each active batch, a viewer only reads. Where Kế toán runs (#2818) a person who may edit sees stock state on fully delivered or reversed lines, and a clear wait note on partial deliveries.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { deliveryTotalsOf } from './order-delivery-totals.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const config = vi.hoisted(() => ({ modules: [] as string[] }));

vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: config.modules }) }));
vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'acme' }),
  Link: ({ children, ...rest }: { children?: unknown }) => <a {...(rest as object)}>{children as never}</a>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: node([]), queryClient: client.current, errorMessage: (e: unknown) => String(e), apiFetch: () => Promise.reject(new Error('not fetched')) };
});

const { DealOrders, DeliveryPanel } = await import('../src/components/deal-orders.tsx');

const ORDER_ID = '00000000-0000-4000-8000-000000000020';
const DEL_1 = '00000000-0000-4000-8000-000000000101';
const DEL_2 = '00000000-0000-4000-8000-000000000102';
const DEL_3 = '00000000-0000-4000-8000-000000000103';
const goods = (lineNo: number, description: string, quantity = '2') => ({
  lineNo,
  kind: 'item',
  description,
  unit: 'gói',
  quantity,
  unitPrice: '1500000',
  discountPercent: '0',
  vatRate: '10%',
  amount: '3000000',
  vatAmount: '300000',
  stockItemId: null,
});
type TestDelivery = { id: string; lineNo: number; quantity: string; deliveredOn: string; reversed: boolean };
const LINES = [goods(1, 'Gói kế toán năm'), goods(2, 'Gói hóa đơn'), { ...goods(3, 'Giao trong 3 ngày'), kind: 'text', unit: null, quantity: null, unitPrice: null, vatRate: null, amount: '0', vatAmount: '0' }];
const order = (deliveries: TestDelivery[]) => ({ id: ORDER_ID, number: 'DH-2026-0001', status: 'confirmed', lines: LINES, deliveries, deliveryTotals: deliveryTotalsOf(LINES, deliveries) });

function render(canEdit: boolean, deliveries: TestDelivery[], modules: string[] = [], locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  config.modules = modules;
  client.current.setQueryData(['crm', 'salesOrders', 'get'], order(deliveries));
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <I18nProvider>
        <DeliveryPanel orderId={ORDER_ID} canEdit={canEdit} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}
const count = (html: string, needle: string) => html.split(needle).length - 1;

describe('the delivery panel of an order (#2697, #11937)', () => {
  beforeEach(() => client.current.clear());

  it('lists the goods lines only, and offers "Đã giao" for each line not delivered', () => {
    const html = render(true, []);
    expect(count(html, 'data-testid="order-delivery-line"')).toBe(2);
    expect(html).not.toContain('Giao trong 3 ngày');
    expect(count(html, 'data-testid="order-delivery-mark"')).toBe(2);
    expect(count(html, 'data-testid="order-delivery-undo"')).toBe(0);
    expect(count(html, 'Chưa giao')).toBe(2);
  });

  it('shows a full live delivery with "Hoàn giao" and a reversed line with "Đã giao" ready for re-delivery; without Kế toán there is no word of stock', () => {
    const html = render(true, [
      { id: DEL_1, lineNo: 1, quantity: '2', deliveredOn: '2026-11-15', reversed: false },
      { id: DEL_2, lineNo: 2, quantity: '2', deliveredOn: '2026-11-14', reversed: true },
    ]);
    // Line 1 is fully delivered (0 remaining); line 2 was reversed (2 remaining -> can be re-delivered).
    expect(count(html, 'data-testid="order-delivery-mark"')).toBe(1);
    expect(count(html, 'data-testid="order-delivery-undo"')).toBe(1);
    expect(html).toContain('Đã hoàn giao');
    expect(count(html, 'data-testid="order-delivery-stock"')).toBe(0);
    expect(html).not.toContain('ghi kho');
  });

  it('shows partial delivery progress, batch history, "Giao thêm", and stock notes with Kế toán (#11937)', () => {
    const html = render(
      true,
      [
        { id: DEL_1, lineNo: 1, quantity: '0.5', deliveredOn: '2026-11-14', reversed: false },
        { id: DEL_2, lineNo: 1, quantity: '0.5', deliveredOn: '2026-11-15', reversed: false },
        { id: DEL_3, lineNo: 1, quantity: '1', deliveredOn: '2026-11-13', reversed: true },
        { id: '00000000-0000-4000-8000-000000000014', lineNo: 2, quantity: '0.5', deliveredOn: '2026-11-15', reversed: false },
      ],
      ['finance'],
    );
    expect(html).toContain('Giao một phần 1/2');
    expect(html).toContain('Đã giao 1/2 gói (còn 1)');
    expect(html).toContain('Giao thêm');
    expect(count(html, 'data-testid="order-delivery-batch"')).toBe(4);
    expect(count(html, 'data-testid="order-delivery-undo"')).toBe(3);
    expect(count(html, 'data-testid="order-delivery-stock-partial"')).toBe(1);
    expect(html).toContain(viMessages.quotes.orders.delivery.stockWaitFull);
    expect(count(html, 'data-testid="order-delivery-stock-partial-undo"')).toBe(1);
    expect(html).toContain(viMessages.quotes.orders.delivery.stockPartialUndoManual);
    expect(count(html, 'data-testid="order-delivery-stock"')).toBe(0);
  });

  it('reads quantities from the totals, not from the listed batches, and says when older batches are not listed (#12061)', () => {
    const listed = [{ id: DEL_1, lineNo: 1, quantity: '0.5', deliveredOn: '2026-11-15', reversed: false }];
    const seeded = order(listed);
    const [first, ...rest] = seeded.deliveryTotals;
    setActiveLocale('vi');
    config.modules = [];
    client.current.setQueryData(['crm', 'salesOrders', 'get'], { ...seeded, deliveryTotals: [{ ...first!, deliveredQuantity: '1.5', remainingQuantity: '0.5', deliveryCount: 23 }, ...rest] });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client.current}>
        <I18nProvider>
          <DeliveryPanel orderId={ORDER_ID} canEdit />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('Giao một phần 1.5/2');
    expect(count(html, 'data-testid="order-delivery-batch"')).toBe(1);
    expect(count(html, 'data-testid="order-delivery-batches-shown"')).toBe(1);
    expect(html).toContain('1 / 23');
    expect(count(render(true, listed), 'data-testid="order-delivery-batches-shown"')).toBe(0);
  });

  it('with Kế toán, a person who may edit sees the stock state of each fully delivered or reversed line and a button to record it, asked again safely', () => {
    const html = render(
      true,
      [
        { id: DEL_1, lineNo: 1, quantity: '2', deliveredOn: '2026-11-15', reversed: false },
        { id: DEL_2, lineNo: 2, quantity: '2', deliveredOn: '2026-11-14', reversed: true },
      ],
      ['finance'],
    );
    expect(count(html, 'data-testid="order-delivery-stock"')).toBe(2);
    expect(count(html, 'data-testid="order-delivery-stock-retry"')).toBe(2);
    expect(html).toContain('Ghi kho');
    expect(html).toContain('Ghi hoàn kho');
    expect(html).toContain('Chưa biết kho đã ghi chưa; bấm Ghi kho.');
    expect(count(html, 'data-testid="order-delivery-stock-teach"')).toBe(0);
  });

  it('a line not delivered has no stock state even with Kế toán', () => {
    const html = render(true, [], ['finance']);
    expect(count(html, 'data-testid="order-delivery-stock"')).toBe(0);
  });

  it('is read only for a viewer: the state of each line, no button', () => {
    const html = render(false, [{ id: DEL_1, lineNo: 1, quantity: '2', deliveredOn: '2026-11-15', reversed: false }], ['finance']);
    expect(count(html, 'data-testid="order-delivery-line"')).toBe(2);
    expect(count(html, 'data-testid="order-delivery-stock"')).toBe(0);
    expect(count(html, 'data-testid="order-delivery-mark"')).toBe(0);
    expect(count(html, 'data-testid="order-delivery-undo"')).toBe(0);
    expect(html).toContain('Chưa giao');
  });

  it('gives delivery buttons 44 px touch targets and line-specific accessible labels, keeping confirmation closed until clicked (#2848, #11937)', () => {
    const viHtml = render(true, [], ['finance'], 'vi');
    expect(count(viHtml, 'data-testid="order-delivery-confirm"')).toBe(0);
    expect(count(viHtml, 'aria-expanded="false"')).toBeGreaterThanOrEqual(2);
    expect(viHtml).toContain('aria-label="Đã giao dòng 1: Gói kế toán năm"');
    expect(viHtml).toContain('min-h-11');

    const enHtml = render(true, [{ id: DEL_1, lineNo: 1, quantity: '2', deliveredOn: '2026-11-15', reversed: false }], ['finance'], 'en');
    expect(enHtml).toContain('aria-label="Take back line 1: Gói kế toán năm"');
    expect(enHtml).toContain('aria-label="Delivered line 2: Gói hóa đơn"');
    expect(enHtml).toContain('min-h-11');

    // Bilingual confirmation messages clearly explain partial delivery and reversal without color-only reliance or internal codes.
    expect(viMessages.quotes.orders.delivery.confirmPartialHint).toContain('hoàn giao từng lần');
    expect(viMessages.quotes.orders.delivery.confirmPartialHint).toContain('giao lại');
    expect(en.quotes.orders.delivery.confirmPartialHint).toContain('reverse a specific delivery batch');
    expect(en.quotes.orders.delivery.confirmPartialHint).toContain('re-deliver');
  });
});

const summary = { id: ORDER_ID, number: 'DH-2026-0001', status: 'confirmed', version: 1, orderDate: '2026-11-08', lineCount: 3, total: '6600000', quoteNumber: null };
const hLine = (lineNo: number, discountPercent: string) => ({ lineNo, kind: 'item', discountPercent });
function renderOrders(canEdit: boolean, modules: string[], handoffLines: unknown[]): string {
  setActiveLocale('vi');
  config.modules = modules;
  client.current.setQueryData(['crm', 'salesOrders', 'byDeal'], [summary]);
  client.current.setQueryData(['crm', 'salesOrders', 'handoff'], { lines: handoffLines });
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <I18nProvider>
        <DealOrders dealId="00000000-0000-4000-8000-000000000040" canEdit={canEdit} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe('"Lập hóa đơn" on an order (#2818)', () => {
  beforeEach(() => client.current.clear());

  it('shows the button only where Kế toán runs and the person may edit', () => {
    expect(count(renderOrders(true, ['finance'], [hLine(1, '0')]), 'data-testid="order-invoice"')).toBe(1);
    expect(count(renderOrders(true, [], [hLine(1, '0')]), 'data-testid="order-invoice"')).toBe(0);
    expect(count(renderOrders(false, ['finance'], [hLine(1, '0')]), 'data-testid="order-invoice"')).toBe(0);
  });

  it('names a discounted line that is left out, and turns the button off when every goods line has a discount', () => {
    const some = renderOrders(true, ['finance'], [hLine(1, '0'), hLine(2, '10')]);
    expect(some).toContain('Dòng 2 có chiết khấu');
    expect(some).not.toContain('disabled=""');
    const all = renderOrders(true, ['finance'], [hLine(1, '5'), hLine(2, '10')]);
    expect(all).toContain('Mọi dòng hàng đều có chiết khấu');
    expect(all).toContain('disabled=""');
  });
});
