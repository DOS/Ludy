// SPDX-License-Identifier: AGPL-3.0-only
// The household books screen (#2517), rendered on the server with the API's answers seeded in the cache: the profile with its books and the notice that the rules wait for the accountant, the
// S1a table with its total only for a method that keeps S1a, the profile button for owners and admins only, the empty state with no household entity, and the quarterly worksheet 01/CNKD (#2518)
// for the percentage method and, with its provisional PIT held, the income method (#6784): its provisional label while a rule is unconfirmed (on every figure that depends on a rule, the Excel still offered), the totals held back while revenue has no trade, the split inputs of a household with several trades.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HouseholdCnkd, HouseholdProfileView, HouseholdS1a } from '@ludy/kernel-contract';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: {}, apiFetch: () => Promise.reject(new Error('not fetched')), getCurrentOrg: () => 'acme', queryClient: cache.current, errorMessage: (e: unknown) => String(e) };
});

const { CnkdReturn, HouseholdPage } = await import('../src/routes/household.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const profile = (over: Partial<HouseholdProfileView> = {}): HouseholdProfileView => ({
  date: '2026-11-09',
  profile: { effectiveFrom: '2026-01-01', taxGroup: 1, pitMethod: null, trades: ['goods'], einvoiceRegistered: false, representativeName: 'Nguyễn Văn A', vatCutEligible: null },
  books: [{ book: 'S1a', version: '2026.1', name: 'Sổ doanh thu bán hàng hóa, dịch vụ (S1a-HKD)', status: 'commentary' }],
  commentary: true,
  ...over,
});
const s1a: HouseholdS1a = {
  period: { period: '2026-11', from: '2026-11-01', to: '2026-11-30' },
  household: { name: 'Hộ kinh doanh Nguyễn Văn A', taxCode: null, representativeName: 'Nguyễn Văn A', openedOn: '2026-01-01' },
  form: { book: 'S1a', version: '2026.1', name: 'Sổ doanh thu bán hàng hóa, dịch vụ (S1a-HKD)', status: 'commentary' },
  rows: [{ entryId: '00000000-0000-4000-8000-000000000001', date: '2026-11-03', reference: '1C26TAA-00000042', description: 'Bán có hóa đơn', amount: '100000', reversal: false }],
  total: '100000',
};
// The attribute, not the class text (the button's classes mention `disabled:`).
const DOWNLOAD_DISABLED = /<button[^>]*data-testid="household-cnkd-download"[^>]*\sdisabled=""|<button[^>]*\sdisabled=""[^>]*data-testid="household-cnkd-download"/;
const cnkd = (over: Partial<HouseholdCnkd> = {}): HouseholdCnkd => ({
  // A quarter that has ended (Q3 of 2026): the Excel is offered for it; the quarter still running has its own tests below (#3217).
  period: { year: 2026, quarter: 3, from: '2026-07-01', to: '2026-09-30' },
  household: { name: 'Hộ kinh doanh Nguyễn Văn A', taxCode: null, representativeName: 'Nguyễn Văn A' },
  form: { form: '01/CNKD', version: '2026.1', name: 'Tờ khai 01/CNKD', status: 'commentary' },
  revenue: '1600000',
  lines: [{ trade: 'goods', revenue: '1600000', vatPercent: '1', pitPercent: '0.5', vat: '16000', pit: '8000' }],
  unassigned: '0',
  totals: { revenue: '1600000', vat: '16000', pit: '8000', tax: '24000' },
  vatCut: { answer: 'no', percent: '20.0000', applied: false, lines: [], total: null, ifEligible: null },
  yearToDate: { year: 2026, revenueToDate: '1500000', revenueBefore: '0', threshold: { amount: '1000000000', effectiveFrom: '2026-01-01', status: 'confirmed' }, crossed: false, deductionTrade: null, deductionAllocation: [], deductionMode: null, deductionNeeded: false, deductionShort: false, payable: { vatBefore: '0', vatCut: '0', vat: '0', pitBefore: '0', pitCut: '0', pit: '0' }, pitCut: null },
  withheld: { total: '4200', settlements: [{ id: '00000000-0000-4000-8000-0000000000a1', platform: 'shopee', periodStart: '2026-07-01', periodEnd: '2026-07-15', taxWithheld: '4200' }] },
  platformWithheldRevenue: '0',
  exempt: '0',
  due: '19800',
  overpaid: '0',
  unconfirmed: [
    { kind: 'form', key: '01/CNKD 2026.1', effectiveFrom: '2026-01-01' },
    { kind: 'rate', key: 'goods', effectiveFrom: '2026-01-01' },
  ],
  commentary: true,
  ...over,
});
const percentage = (trades: Array<'goods' | 'services'> = ['goods']): HouseholdProfileView =>
  profile({
    profile: { effectiveFrom: '2026-01-01', taxGroup: 2, pitMethod: 'percentage', trades, einvoiceRegistered: false, representativeName: 'Nguyễn Văn A', vatCutEligible: null },
    books: [{ book: 'S2a', version: '2026.1', name: 'Sổ doanh thu bán hàng hóa, dịch vụ (S2a-HKD)', status: 'commentary' }],
  });
const entity = { id: '00000000-0000-4000-8000-0000000000e1', name: 'Hộ kinh doanh Nguyễn Văn A', kind: 'household', taxCode: null, isDefault: false };

function page(role: 'owner' | 'admin' | 'member' | 'viewer', seed: { entities?: unknown[]; profile?: HouseholdProfileView; cnkd?: HouseholdCnkd } = {}, locale: 'vi' | 'en' = 'en'): string {
  setActiveLocale(locale);
  const qc = cache.current;
  qc.setQueryData(['org', 'get'], { role });
  qc.setQueryData(['bookEntities', 'list'], seed.entities ?? [entity]);
  qc.setQueryData(['household', 'profile'], seed.profile ?? profile());
  qc.setQueryData(['household', 's1a'], s1a);
  qc.setQueryData(['household', 'cnkd'], seed.cnkd ?? cnkd());
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <I18nProvider>
        <HouseholdPage />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe('the household books screen (#2517)', () => {
  beforeEach(() => cache.current.clear());

  it('shows the profile, its books, the notice about the rules and the S1a table with its total', () => {
    const html = page('owner');
    expect(html).toContain('data-testid="household-profile"');
    expect(html).toContain('Group 1: no VAT, no personal income tax');
    expect(html).toContain('data-testid="household-books"');
    expect(html).toContain('S1a-HKD');
    expect(html).toContain('data-testid="household-commentary"');
    expect(html).toContain('data-testid="household-s1a"');
    expect(html).toContain('1C26TAA-00000042');
    expect(html).toContain('data-testid="household-s1a-total"');
    expect(html).toContain('data-testid="household-profile-edit"');
  });

  it('offers the profile button to owners and admins only', () => {
    expect(page('admin')).toContain('data-testid="household-profile-edit"');
    for (const role of ['member', 'viewer'] as const) {
      cache.current.clear();
      const html = page(role);
      expect(html).not.toContain('data-testid="household-profile-edit"');
      expect(html).toContain('data-testid="household-s1a"');
    }
  });

  it('shows no S1a for a method that keeps other books, and says the others are not built yet', () => {
    const html = page('owner', {
      profile: profile({
        profile: { effectiveFrom: '2026-01-01', taxGroup: 3, pitMethod: 'income', trades: ['goods', 'services'], einvoiceRegistered: true, representativeName: null, vatCutEligible: null },
        books: [{ book: 'S3a', version: '2026.1', name: 'Sổ theo dõi nghĩa vụ thuế khác (S3a-HKD)', status: 'commentary' }],
      }),
    });
    expect(html).not.toContain('data-testid="household-s1a"');
    expect(html).toContain('S3a-HKD');
    expect(html).toContain('(not built yet)');
    expect(html).toContain('Goods, Services');
  });

  it('asks to set a profile when there is none, and shows the empty state with no household entity', () => {
    expect(page('owner', { profile: profile({ profile: null, books: [], commentary: false }) })).toContain('No profile yet');
    cache.current.clear();
    const html = page('owner', { entities: [{ ...entity, kind: 'company' }] });
    expect(html).toContain('No household business yet');
    expect(html).not.toContain('data-testid="household-profile"');
  });

  it('is in Vietnamese too', () => {
    const html = page('owner', {}, 'vi');
    expect(html).toContain('Sổ hộ kinh doanh');
    expect(html).toContain('Nhóm 1: không nộp thuế GTGT, thuế TNCN');
  });

  describe('the 01/CNKD quarterly worksheet (#2518)', () => {
    it('shows revenue by trade, the totals, the withheld tax and what is left to pay, as provisional figures while a rule is unconfirmed', () => {
      const html = page('owner', { profile: percentage() });
      expect(html).toContain('data-testid="household-cnkd"');
      expect(html).toContain('01/CNKD: quarterly return worksheet');
      // It says it files nothing, and the brand placeholder is filled.
      expect(html).toContain('data-testid="household-cnkd-notice"');
      expect(html).toContain('does not file the return');
      expect(html).not.toContain('{brand}');
      expect(html).toContain('data-testid="household-cnkd-draft"');
      expect(html).toContain('The form 01/CNKD 2026.1');
      expect(html).toContain('The percentages for Goods');
      expect(html).toContain('data-testid="household-cnkd-tax"');
      expect(html).toContain('data-testid="household-cnkd-due"');
      expect(html).toContain('shopee');
      // The Excel is offered while the rules are unconfirmed: the figures carry the label instead.
      expect(html).not.toMatch(DOWNLOAD_DISABLED);
      // One trade has nothing to split.
      expect(html).not.toContain('data-testid="household-cnkd-split"');
    });

    it('puts the provisional label on every figure that depends on a rule: each trade, the tax, what is left to pay, and a tax paid too much', () => {
      const labels = (html: string) => html.match(/data-testid="household-cnkd-provisional"/g)?.length ?? 0;
      // One trade, tax and what is left to pay: three figures, and two more under the period's VAT and PIT payable of the yearly section.
      const html = page('owner', { profile: percentage() }, 'vi');
      expect(labels(html)).toBe(5);
      expect(html).toContain('Số liệu tạm, kế toán chưa xác nhận tỷ lệ');
      // The same words for a screen reader in the VAT and PIT cells of the trade line (hidden from the eye).
      expect(html.match(/<span class="sr-only">Số liệu tạm, kế toán chưa xác nhận tỷ lệ<\/span>/g)?.length).toBe(2);
      // The tax the platforms withheld comes from the settlements, not from a rule: no label on it.
      expect(html).toMatch(/data-testid="household-cnkd-withheld">[^<]*<\/dd>/);
      // Two trades and a tax paid too much: two lines, the tax, what is left to pay and the overpaid amount, plus the two figures of the yearly section.
      const more = page('owner', {
        profile: percentage(['goods', 'services']),
        cnkd: cnkd({
          overpaid: '500',
          lines: [
            { trade: 'goods', revenue: '800000', vatPercent: '1', pitPercent: '0.5', vat: '8000', pit: '4000' },
            { trade: 'services', revenue: '800000', vatPercent: '5', pitPercent: '2', vat: '40000', pit: '16000' },
          ],
        }),
      }, 'en');
      expect(labels(more)).toBe(7);
      expect(more).toContain('Provisional figures: the accountant has not confirmed the percentages yet');
    });

    it('opens on the last quarter that has ended, so the file of a quarter still running is not the first thing asked for (#6872)', () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        // 15 November 2026 (Vietnam): Q4 is running, Q3 is the last that has ended.
        vi.setSystemTime(new Date('2026-11-15T05:00:00Z'));
        const mid = page('owner', { profile: percentage() });
        expect(mid).toMatch(/id="cnkd-year"[^>]*value="2026"/);
        expect(mid).toMatch(/<option[^>]*value="3"[^>]*selected/);
        // 10 January 2027: the last that has ended is Q4 of the year before.
        vi.setSystemTime(new Date('2027-01-10T05:00:00Z'));
        const next = page('owner', { profile: percentage() });
        expect(next).toMatch(/id="cnkd-year"[^>]*value="2026"/);
        expect(next).toMatch(/<option[^>]*value="4"[^>]*selected/);
      } finally {
        vi.useRealTimers();
      }
    });

    it('offers the download once every row is confirmed and shows no draft banner or label', () => {
      const html = page('owner', { profile: percentage(), cnkd: cnkd({ commentary: false, unconfirmed: [], form: { form: '01/CNKD', version: '2026.2', name: 'Tờ khai 01/CNKD', status: 'confirmed' } }) });
      expect(html).not.toContain('data-testid="household-cnkd-draft"');
      expect(html).not.toContain('data-testid="household-cnkd-provisional"');
      expect(html).toContain('data-testid="household-cnkd-download"');
      expect(html).not.toMatch(DOWNLOAD_DISABLED);
    });

    it('keeps the running figures of a quarter that has not ended as a preview, says from which day the file opens and holds the download back (#3217)', () => {
      // 2099 never ends on any day the tests run, so the quarter is still running.
      const running = cnkd({ period: { year: 2099, quarter: 3, from: '2099-07-01', to: '2099-09-30' } });
      const en = page('owner', { profile: percentage(), cnkd: running }, 'en');
      expect(en).toContain('data-testid="household-cnkd-open"');
      expect(en).toContain('This quarter has not ended, so these are running figures and not final. The 01/CNKD file is available from');
      // The day after the last day (1 October 2099), in the screen's own date format.
      expect(en).toMatch(/available from[^<]*2099/);
      // The preview stays: the figures and the totals are on screen, and the download waits, tied to the note.
      expect(en).toContain('data-testid="household-cnkd-tax"');
      expect(en).toMatch(DOWNLOAD_DISABLED);
      expect(en).toContain('aria-describedby="household-cnkd-open-note"');
      expect(en).toContain('id="household-cnkd-open-note"');
      const vi = page('owner', { profile: percentage(), cnkd: running }, 'vi');
      expect(vi).toContain('Quý này chưa kết thúc nên đây là số liệu đang chạy, chưa phải số cuối.');
      // An ended quarter has no such note, and the download is offered.
      const ended = page('owner', { profile: percentage(), cnkd: cnkd() }, 'en');
      expect(ended).not.toContain('household-cnkd-open');
      expect(ended).not.toMatch(DOWNLOAD_DISABLED);
    });

    it('asks a household with several trades for the split and holds the totals back while revenue has no trade', () => {
      const html = page('owner', {
        profile: percentage(['goods', 'services']),
        cnkd: cnkd({
          unassigned: '1600000',
          totals: null,
          due: null,
          lines: [
            { trade: 'goods', revenue: '0', vatPercent: '1', pitPercent: '0.5', vat: '0', pit: '0' },
            { trade: 'services', revenue: '0', vatPercent: '5', pitPercent: '2', vat: '0', pit: '0' },
          ],
        }),
      });
      expect(html).toContain('data-testid="household-cnkd-split"');
      expect(html).toContain('data-testid="household-cnkd-unassigned"');
      expect(html).not.toContain('data-testid="household-cnkd-totals"');
      // Whole revenue first: no file while a dong has no trade, label or not.
      expect(html).toMatch(DOWNLOAD_DISABLED);
    });

    it('does not warn about the split before anything is typed', () => {
      const html = page('owner', { profile: percentage(['goods', 'services']) });
      expect(html).not.toContain('data-testid="household-cnkd-split-invalid"');
    });

    it('shows no worksheet for group 1, and every role reads it', () => {
      expect(page('owner')).not.toContain('data-testid="household-cnkd"');
      for (const role of ['admin', 'member', 'viewer'] as const) {
        cache.current.clear();
        expect(page(role, { profile: percentage() })).toContain('data-testid="household-cnkd"');
      }
    });

    // The income method files the same quarterly return (#6784): VAT per trade, no PIT columns, the provisional PIT held with its reason and its unconfirmed rule, and no Excel.
    describe('on the income method', () => {
      const income = () =>
        profile({ profile: { effectiveFrom: '2026-01-01', taxGroup: 3, pitMethod: 'income', trades: ['goods'], einvoiceRegistered: false, representativeName: null, vatCutEligible: null }, books: [] });
      const sheet = () =>
        cnkd({
          method: 'income',
          pitHeld: true,
          lines: [{ trade: 'goods', revenue: '1600000', vatPercent: '1', pitPercent: '0', vat: '16000', pit: '0' }],
          totals: { revenue: '1600000', vat: '16000', pit: '0', tax: '16000' },
          exempt: null,
          due: null,
          overpaid: null,
          unconfirmed: [
            { kind: 'form', key: '01/CNKD 2026.1', effectiveFrom: '2026-01-01' },
            { kind: 'rate', key: 'goods', effectiveFrom: '2026-01-01' },
            { kind: 'rule', key: 'income_method_provisional_pit', effectiveFrom: '2026-01-01' },
          ],
        });

      it('shows the worksheet with the VAT, the held provisional PIT and its unconfirmed rule, and no PIT column or Excel', () => {
        const html = page('owner', { profile: income(), cnkd: sheet() });
        expect(html).toContain('data-testid="household-cnkd"');
        expect(html).toContain('data-testid="household-cnkd-pit-held"');
        expect(html).toContain('The provisional personal income tax of this quarter is held');
        expect(html).toContain('The formula of the provisional personal income tax of the income method');
        expect(html).toContain('Waiting for the personal income tax');
        expect(html).toContain('VAT by percentage on the revenue of the period');
        expect(html).not.toContain('Personal income tax %');
        expect(html).toMatch(DOWNLOAD_DISABLED);
        // The percentage worksheet has none of these.
        cache.current.clear();
        const percentageHtml = page('owner', { profile: percentage() });
        expect(percentageHtml).toContain('Personal income tax %');
        expect(percentageHtml).not.toContain('data-testid="household-cnkd-pit-held"');
        expect(percentageHtml).not.toMatch(DOWNLOAD_DISABLED);
      });

      it('follows the sheet of the quarter, not the method of today: a quarter before a change of method keeps its own columns and its own Excel button', () => {
        // Income today, a percentage sheet for a past quarter: the PIT columns and the file stay.
        const past = page('owner', { profile: income(), cnkd: cnkd() });
        expect(past).toContain('Personal income tax %');
        expect(past).not.toMatch(DOWNLOAD_DISABLED);
        expect(past).not.toContain('data-testid="household-cnkd-pit-held"');
        // The hint follows the sheet too.
        expect(past).toContain('VAT and personal income tax by the percentages in force');
        // Percentage today, an income sheet for a past quarter: no PIT columns, the held notice, no file.
        cache.current.clear();
        const other = page('owner', { profile: percentage(), cnkd: sheet() });
        expect(other).not.toContain('Personal income tax %');
        expect(other).toContain('data-testid="household-cnkd-pit-held"');
        expect(other).toMatch(DOWNLOAD_DISABLED);
        expect(other).toContain('is not worked out here yet');
      });

      it('is in Vietnamese too', () => {
        const html = page('owner', { profile: income(), cnkd: sheet() }, 'vi');
        expect(html).toContain('Thuế thu nhập cá nhân tạm nộp của quý này đang được giữ lại');
        expect(html).toContain('Chờ thuế thu nhập cá nhân');
      });
    });

    it('is in Vietnamese too', () => {
      const html = page('owner', { profile: percentage() }, 'vi');
      expect(html).toContain('01/CNKD: bảng tính tờ khai theo quý');
      expect(html).toContain('không nộp tờ khai');
      expect(html).toContain('Còn phải nộp');
    });
  });
});

describe('the Decree 174 VAT cut on the 01/CNKD screen and in the profile (#3710 slice 2)', () => {
  beforeEach(() => cache.current.clear());
  const text = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');

  it('shows the cut and the VAT to pay after it when the profile answered yes', () => {
    const html = page('owner', {
      profile: percentage(),
      cnkd: cnkd({ vatCut: { answer: 'yes', percent: '20.0000', applied: true, lines: [{ trade: 'goods', cut: '3200', vatPayable: '12800' }], total: { cut: '3200', vatPayable: '12800' }, ifEligible: null } }),
    });
    expect(html).toContain('data-testid="household-cnkd-vatcut"');
    expect(text(html)).toContain('VAT cut 20.0000% (Decree 174, period percentage, for reference) ₫3,200');
    expect(text(html)).toContain('VAT after the cut at the period percentage (for reference) ₫12,800');
  });

  it('says what the VAT would be if eligible when the profile has not answered', () => {
    const html = page('owner', {
      profile: percentage(),
      cnkd: cnkd({ vatCut: { answer: null, percent: '20.0000', applied: false, lines: [], total: { cut: '0', vatPayable: '16000' }, ifEligible: { cut: '3200', vatPayable: '12800' } } }),
    });
    expect(html).toContain('data-testid="household-cnkd-vatcut-ask"');
    expect(text(html)).toContain('If the household is eligible, the VAT would be ₫12,800 (cut by ₫3,200)');
  });

  it('shows the profile answer on the profile card, in each state', () => {
    const p = (answer: 'yes' | 'no' | null) => profile({ profile: { effectiveFrom: '2026-01-01', taxGroup: 2, pitMethod: 'percentage', trades: ['goods'], einvoiceRegistered: false, representativeName: null, vatCutEligible: answer } });
    expect(text(page('owner', { profile: p('yes') }))).toContain('VAT cut (Decree 174) Yes, eligible for the cut');
    expect(text(page('owner', { profile: p('no') }))).toContain('VAT cut (Decree 174) No, not eligible');
    expect(text(page('owner', { profile: p(null) }))).toContain('VAT cut (Decree 174) Not answered');
  });
});


describe('the yearly threshold on the 01/CNKD screen (#3710 slice 3)', () => {
  beforeEach(() => cache.current.clear());
  const text = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
  const base = cnkd().yearToDate;

  it('says nothing is owed yet below the threshold', () => {
    const html = page('owner', { profile: percentage() });
    expect(html).toContain('data-testid="household-cnkd-ytd"');
    expect(text(html)).toContain('has not passed the threshold, so no tax is owed yet');
  });

  it('shows the VAT payable, PIT before the Decree 398 cut on 01/CNKD, and the PIT cut as a separate line once the threshold is crossed (#6781)', () => {
    const html = page('owner', {
      profile: percentage(),
      cnkd: cnkd({ yearToDate: { ...base, revenueToDate: '1200000000', revenueBefore: '0', crossed: true, payable: { vatBefore: '12000000', vatCut: '2400000', vat: '9600000', pitBefore: '1000000', pitCut: '300000', pit: '700000' }, pitCut: { percent: '30.0000', ceiling: '3000000000', applied: true } } }),
    });
    const t = text(html);
    expect(t).toContain('VAT to pay for the period ₫9,600,000');
    expect(t).toContain('PIT to pay for the period on 01/CNKD (before cut) ₫1,000,000');
    expect(t).toContain('PIT cut 30.0000% (claimed separately on the Decree 398/2026 form, not deducted on 01/CNKD) ₫300,000');
  });

  it('shows the 50,000 VND exemption row on 01/CNKD when exempt and omits it when payable (#6781)', () => {
    const exemptHtml = page('owner', { profile: percentage(), cnkd: cnkd({ exempt: '50000', due: '0' }) });
    expect(exemptHtml).toContain('data-testid="household-cnkd-exempt"');
    expect(text(exemptHtml)).toContain('Tax exempt (50,000 VND or less) ₫50,000');
    const payableHtml = page('owner', { profile: percentage(), cnkd: cnkd({ exempt: '0', due: '50001' }) });
    expect(payableHtml).not.toContain('data-testid="household-cnkd-exempt"');
  });

  it('shows platform-withheld revenue as a separate memo line on 01/CNKD when non-zero (#6785)', () => {
    const withPlatform = page('owner', { profile: percentage(), cnkd: cnkd({ platformWithheldRevenue: '280000' }) });
    expect(withPlatform).toContain('data-testid="household-cnkd-platform-revenue"');
    expect(text(withPlatform)).toContain('Platform-withheld revenue (memo line) ₫280,000');
    const withoutPlatform = page('owner', { profile: percentage(), cnkd: cnkd({ platformWithheldRevenue: '0' }) });
    expect(withoutPlatform).not.toContain('data-testid="household-cnkd-platform-revenue"');
  });

  it('shows per-trade deduction allocation with optimal default pre-selected, Ly note, and revenue before the quarter (#6783)', () => {
    const html = page('owner', {
      profile: percentage(['goods', 'services']),
      cnkd: cnkd({
        yearToDate: {
          ...base,
          revenueToDate: '1300000000',
          revenueBefore: '1100000000',
          crossed: true,
          deductionTrade: null,
          deductionAllocation: [
            { trade: 'services', amount: '700000000' },
            { trade: 'goods', amount: '300000000' },
          ],
          deductionMode: 'default',
          deductionNeeded: false,
          deductionShort: false,
          payable: { vatBefore: '41000000', vatCut: '0', vat: '41000000', pitBefore: '1500000', pitCut: '450000', pit: '1050000' },
        },
      }),
    });
    expect(html).toContain('data-testid="household-cnkd-ytd-deduction"');
    expect(html).toContain('data-testid="household-cnkd-ytd-deduction-input-services"');
    expect(html).toContain('data-testid="household-cnkd-ytd-deduction-input-goods"');
    expect(html).toContain('data-testid="household-cnkd-ytd-deduction-summary"');
    expect(html).toContain('data-testid="household-cnkd-ytd-ly-note"');
    expect(html).toContain('data-testid="household-cnkd-split-before"');
    expect(text(html)).toContain('Optimal default');
    expect(text(html)).toContain('had ₫1,100,000,000 of revenue');
    expect(html).toContain('household-cnkd-ytd-pit"');
  });

  it('shows "Not worked out yet" and not a zero when the amount due is not known', () => {
    const html = page('owner', {
      profile: percentage(['goods', 'services']),
      cnkd: cnkd({ exempt: null, due: null, overpaid: null, yearToDate: { ...base, revenueToDate: '1200000000', revenueBefore: '0', crossed: true, deductionNeeded: true, deductionShort: false, payable: null } }),
    });
    const t = text(html);
    expect(t).toContain('Left to pay Not worked out yet');
    expect(t).not.toContain('Left to pay ₫0');
  });

  it('shows the VAT cut and a reversed PIT cut that the payable used', () => {
    const html = page('owner', {
      profile: percentage(['goods', 'services']),
      cnkd: cnkd({ yearToDate: { ...base, revenueToDate: '1300000000', crossed: true, deductionTrade: 'goods', deductionNeeded: false, payable: { vatBefore: '13000000', vatCut: '2600000', vat: '10400000', pitBefore: '1500000', pitCut: '-150000', pit: '1650000' }, pitCut: { percent: '30.0000', ceiling: '10000000000', applied: true } } }),
    });
    const t = text(html);
    expect(t).toContain('VAT cut deducted ₫2,600,000');
    expect(t).toContain('PIT cut 30.0000% (claimed separately on the Decree 398/2026 form, not deducted on 01/CNKD) -₫150,000');
  });

  it('says the PIT is held back for the accountant when no trade reaches the threshold', () => {
    const html = page('owner', {
      profile: percentage(['goods', 'services']),
      cnkd: cnkd({ yearToDate: { ...base, revenueToDate: '1200000000', crossed: true, deductionNeeded: false, deductionShort: true, payable: null } }),
    });
    expect(html).toContain('data-testid="household-cnkd-ytd-short"');
    expect(text(html)).toContain('No single trade reaches');
    expect(html).not.toContain('household-cnkd-ytd-deduction');
    expect(html).not.toContain('household-cnkd-ytd-payable');
  });

  it('does not ask for the revenue before the quarter with one trade or when nothing came before', () => {
    expect(page('owner', { profile: percentage() })).not.toContain('household-cnkd-split-before');
    expect(page('owner', { profile: percentage(['goods', 'services']) })).not.toContain('household-cnkd-split-before');
  });

  it('lists the unconfirmed threshold and the PIT cut', () => {
    const html = page('owner', { profile: percentage(), cnkd: cnkd({ unconfirmed: [{ kind: 'threshold', key: 'no_tax_revenue', effectiveFrom: '2026-01-01' }, { kind: 'reduction', key: 'pit', effectiveFrom: '2026-01-01' }] }) });
    const t = text(html);
    expect(t).toContain('The yearly revenue threshold below which no tax is owed, from');
    expect(t).toContain('The personal income tax cut, from');
  });

  it('renders the quarterly/monthly cadence toggle, month selector, monthly due date, and unfinished-month note in vi and en (#6875)', () => {
    const renderMonthly = (sheet: HouseholdCnkd, locale: 'vi' | 'en') => {
      setActiveLocale(locale);
      cache.current.clear();
      cache.current.setQueryData(['household', 'cnkd'], sheet);
      return renderToStaticMarkup(
        <QueryClientProvider client={cache.current}>
          <I18nProvider>
            <CnkdReturn entityId="00000000-0000-4000-8000-000000000010" trades={['goods']} initialCadence="month" />
          </I18nProvider>
        </QueryClientProvider>,
      );
    };

    const endedMonthly = cnkd({ period: { year: 2026, month: 3, from: '2026-03-01', to: '2026-03-31', dueDate: '2026-04-20' } });
    const viEnded = renderMonthly(endedMonthly, 'vi');
    expect(viEnded).toContain('01/CNKD: bảng tính tờ khai theo tháng');
    expect(viEnded).toContain('Theo quý');
    expect(viEnded).toContain('Theo tháng');
    expect(viEnded).toContain('data-testid="household-cnkd-month"');
    expect(viEnded).toContain('Tháng 1');
    expect(viEnded).toContain('Tháng 12');
    expect(viEnded).toContain('data-testid="household-cnkd-due-date"');
    expect(viEnded).toContain('Hạn nộp tờ khai tháng (hộ có doanh thu năm trên 50 tỷ đồng)');
    expect(viEnded).not.toContain('data-testid="household-cnkd-open"');
    expect(viEnded).not.toMatch(DOWNLOAD_DISABLED);

    const enEnded = renderMonthly(endedMonthly, 'en');
    expect(enEnded).toContain('01/CNKD: monthly return worksheet');
    expect(enEnded).toContain('Quarterly');
    expect(enEnded).toContain('Monthly');
    expect(enEnded).toContain('Month 1');
    expect(enEnded).toContain('Month 12');
    expect(enEnded).toContain('Monthly filing due date (for households above 50 billion VND yearly revenue)');

    const openMonthly = cnkd({ period: { year: 2099, month: 3, from: '2099-03-01', to: '2099-03-31', dueDate: '2099-04-20' } });
    const viOpen = renderMonthly(openMonthly, 'vi');
    expect(viOpen).toContain('data-testid="household-cnkd-open"');
    expect(viOpen).toContain('Tháng này chưa kết thúc nên đây là số liệu đang chạy, chưa phải số cuối.');
    expect(viOpen).toMatch(DOWNLOAD_DISABLED);

    const enOpen = renderMonthly(openMonthly, 'en');
    expect(enOpen).toContain('This month has not ended, so these are running figures and not final.');
    expect(enOpen).toMatch(DOWNLOAD_DISABLED);
  });
});
