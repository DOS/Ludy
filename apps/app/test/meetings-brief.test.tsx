// SPDX-License-Identifier: AGPL-3.0-only
// "Chuẩn bị cho buổi họp" on a meeting's page and on the card of an upcoming calendar event (#3543): the numbered facts (decisions, open items, the customer's open deals with their stage), each linking
// to its source; no card at all with nothing to say or for a reader who did not read the previous meeting; Vy's button only when Vy can be used (absent with AI off, the reason said when paused or the
// budget is spent); and Vy's sentences shown as text with the numbers of the facts they rest on. Rendered on the server from the query cache.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { BriefAnswer, BriefFacts, BriefStatus } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: client.current, errorMessage: String };
});
vi.mock('../src/i18n/provider.tsx', () => ({ useFormat: () => ({ date: (v: string) => `date:${v.slice(0, 10)}`, aiAmount: (v: string) => `$${v}`, number: (v: number | bigint | string) => String(v), money: (v: string, currency?: string) => (currency && currency !== 'VND' ? `${currency}:${v}` : `vnd:${v}`) }) }));
vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to, params, ...rest }: { children?: ReactNode; to: string; params?: Record<string, string> } & Record<string, unknown>) =>
      createElement('a', { href: to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''), ...rest }, children),
  };
});

const { AgendaBrief, BriefResult, MeetingBrief, briefFailureKey } = await import('../src/components/meeting-brief.tsx');

const ME = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b';
const NAM = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5c';
const M1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5d';
const P1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5e';
const D1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5f';
const facts = (over: Partial<BriefFacts> = {}): BriefFacts => ({
  previous: { meetingId: M1, title: 'Giao ban tuần trước', startedAt: '2026-11-10T02:00:00.000Z' },
  decisions: ['Chốt giá gói kế toán 15.000.000 đồng'],
  items: [
    { id: 'i1', title: 'Gửi báo giá', who: 'Nam', whoUserId: NAM, assigneeSeat: null, when: 'thứ sáu', whenDate: null, assigned: true, taskStatus: 'in_progress', due: '2026-12-01T00:00:00.000Z' },
    { id: 'i2', title: 'Chưa ai nhận', who: '', whoUserId: null, assigneeSeat: null, when: '', whenDate: null, assigned: false, taskStatus: null, due: null },
  ],
  customer: { partyId: P1, name: 'Công ty Á Châu' },
  deals: [{ id: D1, title: 'Gói kế toán năm', stage: 'Báo giá', amount: '15000000', expectedClose: '2026-12-31' }],
  supplier: null,
  receivable: null,
  sign: null,
  empty: false,
  ...over,
});
const status = (over: Partial<BriefStatus> = {}): BriefStatus => ({ enabled: true, reason: null, estimate: null, ...over });
const EMPTY = facts({ previous: null, decisions: [], items: [], customer: null, deals: [], supplier: null, receivable: null, sign: null, empty: true });

function render(data: BriefFacts | undefined, opts: { status?: BriefStatus; meter?: { aiOn: boolean; state: 'none' | 'ok' | 'warn' | 'stop' }; locale?: 'en' | 'vi'; node?: ReactNode } = {}) {
  client.current.clear();
  if (data) client.current.setQueryData(['meetings', 'brief', 'facts'], data);
  if (opts.status) client.current.setQueryData(['meetings', 'brief', 'status'], opts.status);
  client.current.setQueryData(['ai', 'meter'], opts.meter ?? { aiOn: true, state: 'ok', percent: 10 });
  client.current.setQueryData(['org', 'get'], { role: 'member', members: [{ userId: ME, email: 'me@example.com', displayName: 'Tôi', role: 'member' }, { userId: NAM, email: 'nam@example.com', displayName: 'Anh Nam', role: 'member' }] });
  client.current.setQueryData(['me', 'get'], { userId: ME });
  const locale = opts.locale ?? 'en';
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {opts.node ?? <MeetingBrief slug="acme" meetingId="m2" />}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('the brief before a meeting', () => {
  it('lists the numbered facts and links each to its source: the previous meeting, the deal', () => {
    const html = render(facts(), { status: status() });
    expect(html).toContain('data-testid="meeting-brief"');
    expect(html).toContain(en.meetings.brief.title);
    expect(html).toContain('Giao ban tuần trước');
    expect(html).toContain('href="/o/acme/meetings/' + M1 + '"');
    expect(html).toContain('Chốt giá gói kế toán 15.000.000 đồng');
    expect(html).toContain('Gửi báo giá');
    expect(html).toContain('Anh Nam');
    expect(html).toContain(en.meetings.series.status.in_progress);
    expect(html).toContain(en.meetings.series.unassigned);
    expect(html).toContain('Gói kế toán năm');
    expect(html).toContain('Báo giá');
    expect(html).toContain('vnd:15000000');
    expect(html).toContain('href="/o/acme/deals"');
    // Four facts, numbered 1 to 4 in the order the model is given them.
    expect(html.match(/data-testid="brief-fact"/g)).toHaveLength(4);
    // The number is the text of the circle (it has no `aria-label` of its own: a name on a plain span is not allowed by ARIA, #4055).
    expect(html).toMatch(/<span class="inline-flex h-5[^"]*">1<\/span>[\s\S]*<span class="inline-flex h-5[^"]*">4<\/span>/);
  });

  it('says what the caps left out of a brief, and nothing when nothing was left out (#7309)', () => {
    const cut = render(facts({ omitted: { decisions: 3, items: 2, moreDeals: true } }), { status: status() });
    expect(cut).toContain('data-testid="brief-more-decisions"');
    expect(cut).toContain('data-testid="brief-more-items"');
    expect(cut).toContain('data-testid="brief-more-deals"');
    expect(cut).toContain('And 3 more.');
    expect(cut).toContain('And 2 more.');
    expect(cut).toContain(en.meetings.brief.moreDeals);
    const whole = render(facts(), { status: status() });
    expect(whole).not.toContain('brief-more-');
    expect(render(facts({ omitted: { decisions: 0, items: 0, moreDeals: false } }), { status: status() })).not.toContain('brief-more-');
  });

  it('shows no card at all with nothing to say, or while the facts are not here yet (a reader of nothing is told nothing)', () => {
    expect(render(EMPTY, { status: status() })).toBe('');
    expect(render(undefined, { status: status() })).toBe('');
  });

  it('shows Vy\'s button when Vy can be used, and nothing about Vy with AI off', () => {
    expect(render(facts(), { status: status() })).toContain('data-testid="brief-write"');
    expect(render(facts(), { status: status({ enabled: false, reason: 'off' }) })).not.toContain('data-testid="brief-vy"');
    expect(render(facts(), { status: status(), meter: { aiOn: false, state: 'none' } })).not.toContain('data-testid="brief-vy"');
    // The facts are there all the same.
    expect(render(facts(), { status: status({ enabled: false, reason: 'off' }) })).toContain('data-testid="brief-decisions"');
  });

  it('says why Vy cannot be used when it is paused or the budget is spent, with the button off', () => {
    const paused = render(facts(), { status: status({ enabled: false, reason: 'paused' }) });
    expect(paused).toContain(en.meetings.ask.blocked.paused);
    expect(paused).toMatch(/<button[^>]*disabled[^>]*data-testid="brief-write"|data-testid="brief-write"[^>]*disabled/);
    expect(render(facts(), { status: status(), meter: { aiOn: true, state: 'stop' } })).toContain(en.meetings.ask.blocked.budget.replaceAll("'", '&#x27;'));
  });

  it('shows the cost of one brief before the click', () => {
    expect(render(facts(), { status: status({ estimate: { inputTokens: 1800, outputTokens: 300, cost: '0.000123' } }) })).toContain('Each one costs about $0.000123.');
  });

  it('opens an upcoming event\'s brief only on a click (the closed card reads nothing)', () => {
    const html = render(undefined, { node: <AgendaBrief slug="acme" agendaId="a1" /> });
    expect(html).toContain('data-testid="agenda-brief"');
    expect(html).toContain(en.meetings.brief.show);
    expect(html).not.toContain('data-testid="meeting-brief"');
  });

  it('shows a task\'s due day as the Vietnam day, the same date the facts give the model, and the header day too', () => {
    const html = render(facts({ items: [{ ...facts().items[0]!, due: '2026-12-07T17:00:00.000Z', whenDate: '2026-12-05' }], previous: { meetingId: M1, title: 'Giao ban', startedAt: '2026-11-09T23:30:00.000Z' } }), { status: status() });
    expect(html).toContain('Due 2026-12-08');
    expect(html).not.toContain('2026-12-07');
    expect(html).toContain('on 2026-11-10');
  });

  it('says in one line that there is nothing to prepare when an upcoming event\'s brief is opened and is empty', () => {
    const opened = render(EMPTY, { node: <MeetingBrief slug="acme" agendaId="a1" emptyNote /> });
    expect(opened).toContain('data-testid="brief-nothing"');
    expect(opened).toContain(en.meetings.brief.nothing);
    expect(render(EMPTY, { node: <MeetingBrief slug="acme" meetingId="m2" /> })).toBe('');
  });

  it('has the words in Vietnamese too', () => {
    const html = render(facts(), { status: status(), locale: 'vi' });
    expect(html).toContain(viMessages.meetings.brief.title);
    expect(html).toContain(viMessages.meetings.brief.submit);
    expect(html).toContain(viMessages.meetings.brief.decisions);
  });
});

describe('the answer of Vy', () => {
  const answer = (over: Partial<BriefAnswer> = {}): BriefAnswer => ({ state: 'written', errorCode: null, sentences: [{ text: 'Buổi trước chốt giá 15.000.000 đồng.', facts: [1, 4] }], dropped: 0, ...over });
  const show = (a: BriefAnswer, pageKey?: string) => render(undefined, { node: <BriefResult answer={a} {...(pageKey === undefined ? {} : { pageKey })} /> });

  // #7311: the answer carries the key of the facts it was written from; the page compares it with the key of the lines it shows.
  it('says so when the facts changed since the page read them, even if there are as many of them', () => {
    expect(show(answer({ factsKey: '0123456789abcdef' }), '0123456789abcdef')).not.toContain('data-testid="brief-stale"');
    const stale = show(answer({ factsKey: '0123456789abcdef' }), 'fedcba9876543210');
    expect(stale).toContain('data-testid="brief-stale"');
    expect(stale).toContain(en.meetings.brief.stale);
    // An answer with no key, or a page that has none to compare, says nothing.
    expect(show(answer({}), 'fedcba9876543210')).not.toContain('data-testid="brief-stale"');
    expect(show(answer({ factsKey: '0123456789abcdef' }))).not.toContain('data-testid="brief-stale"');
  });

  it('shows each sentence as text with the numbers of the facts it rests on, and that it is not stored', () => {
    const html = show(answer({ sentences: [{ text: 'Đọc <b>kỹ</b> trước khi họp.', facts: [1, 4] }], dropped: 2 }));
    expect(html).toContain('data-testid="brief-answer"');
    expect(html).toContain('Based on: 1, 4');
    expect(html).toContain('Left out 2 sentence(s)');
    expect(html).toContain(en.meetings.brief.private);
    // Text only: markup in a sentence is escaped, never a tag or a link.
    expect(html).not.toContain('<b>');
    expect(html).toContain('&lt;b&gt;');
  });

  it('says plainly when there is nothing to add, and names a failure by its fixed words', () => {
    expect(show(answer({ state: 'none', sentences: [] }))).toContain(en.meetings.brief.none);
    const failed = show(answer({ state: 'failed', errorCode: 'BRIEF_TIMEOUT', sentences: [] }));
    expect(failed).toContain(en.meetings.brief.failed);
    expect(failed).toContain(en.meetings.brief.codes.BRIEF_TIMEOUT);
    expect(briefFailureKey('SOMETHING_ELSE')).toBe('default');
    expect(briefFailureKey('AI_STOPPED')).toBe('AI_STOPPED');
  });

  it('renders supplier payables and the last 3 bills with a link to vendors in Vietnamese and English, and omits the section when absent', () => {
    expect(render(facts(), { status: status() })).not.toContain('data-testid="brief-supplier"');

    const supplierData = facts({
      previous: null,
      decisions: [],
      items: [],
      deals: [],
      customer: { partyId: P1, name: 'Công ty Vật tư Nam Hải' },
      supplier: {
        partyId: P1,
        payableCount: 2,
        payableTotals: [
          { currency: 'VND', amount: '35000000' },
          { currency: 'USD', amount: '500' },
        ],
        omittedCurrencyCount: 0,
        oldestPayableDate: '2026-10-12',
        recentBills: [
          { id: D1, number: 'HD-103', date: '2026-11-28', total: '20000000', currency: 'VND', paid: false },
          { id: ME, number: 'HD-102', date: '2026-10-12', total: '500', currency: 'USD', paid: false },
          { id: M1, number: 'HD-101', date: '2026-09-30', total: '9000000', currency: 'VND', paid: true },
        ],
      },
    });

    const viHtml = render(supplierData, { status: status(), locale: 'vi' });
    expect(viHtml).toContain('data-testid="brief-supplier"');
    expect(viHtml).toContain('href="/o/acme/vendors"');
    expect(viHtml).toContain('Công nợ và 3 hóa đơn gần nhất của Công ty Vật tư Nam Hải');
    expect(viHtml).toContain('vnd:35000000');
    expect(viHtml).toContain('USD:500');
    expect(viHtml).toContain('date:2026-10-12');
    expect(viHtml).toContain('HD-103');
    expect(viHtml).toContain(viMessages.meetings.brief.billUnpaid);
    expect(viHtml).toContain(viMessages.meetings.brief.billPaid);
    expect(viHtml).not.toContain('data-testid="brief-supplier-omitted-currencies"');

    const enHtml = render(supplierData, { status: status(), locale: 'en' });
    expect(enHtml).toContain('Payables and last 3 bills of Công ty Vật tư Nam Hải');
    expect(enHtml).toContain(en.meetings.brief.openVendors);
    expect(enHtml).toContain(en.meetings.brief.billUnpaid);
    expect(enHtml).toContain(en.meetings.brief.billPaid);
    expect(enHtml).not.toContain('data-testid="brief-supplier-omitted-currencies"');

    const overflowData = facts({
      previous: null,
      decisions: [],
      items: [],
      deals: [],
      customer: { partyId: P1, name: 'Công ty Vật tư Nam Hải' },
      supplier: {
        partyId: P1,
        payableCount: 7,
        payableTotals: [
          { currency: 'VND', amount: '35000000' },
          { currency: 'AUD', amount: '100' },
          { currency: 'EUR', amount: '200' },
          { currency: 'JPY', amount: '3000' },
          { currency: 'SGD', amount: '400' },
        ],
        omittedCurrencyCount: 2,
        oldestPayableDate: '2026-09-01',
        recentBills: [{ id: D1, number: 'HD-107', date: '2026-11-28', total: '400', currency: 'SGD', paid: false }],
      },
    });
    const enOverflow = render(overflowData, { status: status(), locale: 'en' });
    expect(enOverflow).toContain('data-testid="brief-supplier-omitted-currencies"');
    expect(enOverflow).toContain('+2 other currencies');
    const viOverflow = render(overflowData, { status: status(), locale: 'vi' });
    expect(viOverflow).toContain('data-testid="brief-supplier-omitted-currencies"');
    expect(viOverflow).toContain('+2 loại tiền tệ khác');
    const enSingleOverflow = render(
      facts({
        ...overflowData,
        supplier: { ...overflowData.supplier!, payableCount: 6, omittedCurrencyCount: 1 },
      }),
      { status: status(), locale: 'en' },
    );
    expect(enSingleOverflow).toContain('+1 other currency');

    const paidOnlyHtml = render(
      facts({
        previous: null,
        decisions: [],
        items: [],
        deals: [],
        customer: { partyId: P1, name: 'Công ty Vật tư Nam Hải' },
        supplier: {
          partyId: P1,
          payableCount: 0,
          payableTotals: [],
          omittedCurrencyCount: 0,
          oldestPayableDate: null,
          recentBills: [{ id: M1, number: 'HD-101', date: '2026-09-30', total: '9000000', currency: 'VND', paid: true }],
        },
      }),
      { status: status(), locale: 'vi' },
    );
    expect(paidOnlyHtml).toContain('data-testid="brief-supplier-settled"');
    expect(paidOnlyHtml).toContain(viMessages.meetings.brief.supplierNoPayable);
  });

  it('renders customer receivables independently of supplier payables (including dual-role parties, overdue badges, and settled state)', () => {
    expect(render(facts(), { status: status() })).not.toContain('data-testid="brief-receivable"');

    const dualData = facts({
      previous: null,
      decisions: [],
      items: [],
      deals: [],
      customer: { partyId: P1, name: 'Công ty Đối tác Sao Mai' },
      supplier: {
        partyId: P1,
        payableCount: 1,
        payableTotals: [{ currency: 'VND', amount: '12000000' }],
        omittedCurrencyCount: 0,
        oldestPayableDate: '2026-10-20',
        recentBills: [{ id: D1, number: 'PM-201', date: '2026-10-20', total: '12000000', currency: 'VND', paid: false }],
      },
      receivable: {
        partyId: P1,
        openCount: 2,
        overdueCount: 1,
        openTotals: [
          { currency: 'VND', amount: '25000000' },
          { currency: 'USD', amount: '800' },
        ],
        overdueTotals: [{ currency: 'VND', amount: '15000000' }],
        omittedCurrencyCount: 2,
        oldestOverdueDate: '2026-10-10',
        lastPaidDate: '2026-11-02',
        recentInvoices: [
          { id: D1, number: 'BH-303', issuedOn: '2026-11-25', dueOn: '2026-12-25', total: '800', currency: 'USD', status: 'open' },
          { id: ME, number: 'BH-302', issuedOn: '2026-09-10', dueOn: '2026-10-10', total: '15000000', currency: 'VND', status: 'overdue' },
          { id: M1, number: 'BH-301', issuedOn: '2026-08-05', dueOn: '2026-09-04', total: '9000000', currency: 'VND', status: 'paid' },
        ],
      },
    });

    const viHtml = render(dualData, { status: status(), locale: 'vi' });
    expect(viHtml).toContain('data-testid="brief-supplier"');
    expect(viHtml).toContain('data-testid="brief-receivable"');
    expect(viHtml).toContain('href="/o/acme/vendors"');
    expect(viHtml).toContain('href="/o/acme/customers"');
    expect(viHtml).toContain('href="/o/acme/documents"');
    expect(viHtml).toContain('Công nợ phải thu và 3 hóa đơn bán ra gần nhất của Công ty Đối tác Sao Mai');
    expect(viHtml).toContain('vnd:25000000');
    expect(viHtml).toContain('USD:800');
    expect(viHtml).toContain('data-testid="brief-receivable-overdue"');
    expect(viHtml).toContain('vnd:15000000');
    expect(viHtml).toContain('data-testid="brief-receivable-omitted-currencies"');
    expect(viHtml).toContain('+2 loại tiền tệ khác');
    expect(viHtml).toContain('date:2026-10-10');
    expect(viHtml).toContain('date:2026-11-02');
    expect(viHtml).toContain('BH-303');
    expect(viHtml).toContain(viMessages.meetings.brief.invoiceOverdue);
    expect(viHtml).toContain(viMessages.meetings.brief.invoiceOpen);
    expect(viHtml).toContain(viMessages.meetings.brief.invoicePaid);

    const enHtml = render(dualData, { status: status(), locale: 'en' });
    expect(enHtml).toContain('Receivables and last 3 sales invoices of Công ty Đối tác Sao Mai');
    expect(enHtml).toContain(en.meetings.brief.openCustomers);
    expect(enHtml).toContain('+2 other currencies');
    expect(enHtml).toContain(en.meetings.brief.invoiceOverdue);
    expect(enHtml).toContain(en.meetings.brief.invoiceOpen);
    expect(enHtml).toContain(en.meetings.brief.invoicePaid);

    const settledHtml = render(
      facts({
        previous: null,
        decisions: [],
        items: [],
        deals: [],
        customer: { partyId: P1, name: 'Công ty Khách X' },
        receivable: {
          partyId: P1,
          openCount: 0,
          overdueCount: 0,
          openTotals: [],
          overdueTotals: [],
          omittedCurrencyCount: 0,
          oldestOverdueDate: null,
          lastPaidDate: '2026-11-15',
          recentInvoices: [
            { id: M1, number: 'BH-101', issuedOn: '2026-10-01', dueOn: '2026-10-31', total: '5000000', currency: 'VND', status: 'paid' },
          ],
        },
      }),
      { status: status(), locale: 'vi' },
    );
    expect(settledHtml).not.toContain('data-testid="brief-supplier"');
    expect(settledHtml).toContain('data-testid="brief-receivable-settled"');
    expect(settledHtml).toContain(viMessages.meetings.brief.receivableNoOpen);
    expect(settledHtml).toContain('date:2026-11-15');
  });

  it('renders eSign contracts and confirmed obligations with envelope links in Vietnamese and English, and hides fallback customer link when only sign exists', () => {
    expect(render(facts(), { status: status() })).not.toContain('data-testid="brief-sign"');

    const signOnlyData = facts({
      previous: null,
      decisions: [],
      items: [],
      deals: [],
      customer: { partyId: P1, name: 'Công ty Ký Kết' },
      sign: {
        partyId: P1,
        contracts: [
          {
            id: D1,
            title: 'Hợp đồng dịch vụ 2026',
            status: 'in_progress',
            signedCount: 1,
            signerCount: 2,
            expiresAt: '2026-12-20T09:00:00.000Z',
            completedAt: null,
          },
          {
            id: M1,
            title: 'Phụ lục bảo trì',
            status: 'completed',
            signedCount: 2,
            signerCount: 2,
            expiresAt: null,
            completedAt: '2026-11-15T10:00:00.000Z',
          },
        ],
        obligations: [
          {
            envelopeId: ME,
            title: 'Hợp đồng thuê văn phòng',
            expiryDate: '2027-01-31',
            renewalNoticeDate: '2027-01-01',
            autoRenew: true,
            contractValue: '120000000',
            currency: 'VND',
            pendingCount: 2,
            overdueCount: 1,
            pendingItems: [
              { id: 'o1', title: 'Nộp bảo lãnh', dueDate: '2026-11-25', overdue: true },
            ],
          },
        ],
      },
    });

    const viHtml = render(signOnlyData, { status: status(), locale: 'vi' });
    expect(viHtml).toContain('data-testid="brief-sign"');
    expect(viHtml).not.toContain('data-testid="brief-customer-link"');
    expect(viHtml).toContain('href="/o/acme/sign/envelopes"');
    expect(viHtml).toContain(`href="/o/acme/sign/envelopes/${D1}"`);
    expect(viHtml).toContain(`href="/o/acme/sign/envelopes/${ME}"`);
    expect(viHtml).toContain('Hợp đồng ký kết và nghĩa vụ của Công ty Ký Kết');
    expect(viHtml).toContain('Hợp đồng dịch vụ 2026');
    expect(viHtml).toContain('Đã ký 1/2');
    expect(viHtml).toContain('vnd:120000000');
    expect(viHtml).toContain('date:2027-01-31');
    expect(viHtml).toContain('date:2027-01-01');
    expect(viHtml).toContain(viMessages.meetings.brief.signAutoRenew);
    expect(viHtml).toContain('Nộp bảo lãnh');

    const enHtml = render(signOnlyData, { status: status(), locale: 'en' });
    expect(enHtml).toContain('eSign contracts and obligations of Công ty Ký Kết');
    expect(enHtml).toContain(en.meetings.brief.openSign);
    expect(enHtml).toContain('1/2 signed');
    expect(enHtml).toContain(en.meetings.brief.signAutoRenew);
    expect(enHtml).toContain('2 pending obligations (1 overdue)');
  });
});
