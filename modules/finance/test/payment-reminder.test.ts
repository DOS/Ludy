// SPDX-License-Identifier: AGPL-3.0-only
// The rules of customer payment reminders (#2488): due dates and what is still owed per invoice (the customer's 131 balance laid over its
// invoices newest first), the notice level, the language, the fixed words, and the mail as rendered from its stored facts.
import { describe, expect, it } from 'vitest';
import { checkReminderField, reminderTextProblem } from '@ludy/agent';
import {
  PAYMENT_TERMS_DAYS,
  addDays,
  allForeignAmountsOf,
  allocateReceivable,
  buildReadyCollectionSnippet,
  classifyCadenceStage,
  daysBetween,
  foreignTotalsOf,
  isCollectionPaused,
  isReadyTingeeCollectionIntent,
  isReadyTingeeVirtualAccount,
  noticeLevel,
  overdueOf,
  paymentReminderSource,
  paymentReminderSourceLevel,
  reminderLang,
  reminderQr,
  renderPaymentReminderMail,
  summarizeCadenceBuckets,
  templateWords,
  totalOf,
  type SaleInvoice,
} from '../src/index.ts';

const inv = (n: string, date: string, total: string, currency = 'VND'): SaleInvoice => ({ id: `00000000-0000-7000-8000-0000000000${n.padStart(2, '0')}`, series: 'C26TAA', number: n, date, total, currency });

describe('dates', () => {
  it('adds days across months and leap days, and counts them back', () => {
    expect(addDays('2026-01-31', 30)).toBe('2026-03-02');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(daysBetween('2026-11-03', '2026-11-20')).toBe(17);
    expect(daysBetween('2026-11-20', '2026-11-03')).toBe(-17);
  });
});

describe('allocateReceivable', () => {
  const today = '2026-11-03';

  it('leaves the newest invoices open when the balance is less than everything invoiced (oldest paid first)', () => {
    const r = allocateReceivable([inv('1', '2026-08-01', '1000000'), inv('2', '2026-09-01', '2000000'), inv('3', '2026-10-01', '3000000')], '3500000', today);
    expect(r.open.map((i) => [i.number, i.amountDue])).toEqual([
      ['2', '500000'],
      ['3', '3000000'],
    ]);
    expect(r.other).toBe('0');
  });

  it('counts a partial payment against the oldest invoice still open', () => {
    // 4,000,000 invoiced, 1,500,000 received: invoice 1 (1,000,000) and half of invoice 2 are settled.
    const r = allocateReceivable([inv('1', '2026-08-01', '1000000'), inv('2', '2026-08-15', '1000000'), inv('3', '2026-09-01', '2000000')], '2500000', today);
    expect(r.open.map((i) => [i.number, i.amountDue])).toEqual([
      ['2', '500000'],
      ['3', '2000000'],
    ]);
  });

  it('dates each invoice against the terms and today', () => {
    const [only] = allocateReceivable([inv('1', '2026-09-20', '1000000')], '1000000', today).open;
    expect(only?.dueDate).toBe(addDays('2026-09-20', PAYMENT_TERMS_DAYS));
    expect(only?.dueDate).toBe('2026-10-20');
    expect(only?.daysOverdue).toBe(14);
    // The same invoice with longer terms is not due yet.
    const [later] = allocateReceivable([inv('1', '2026-09-20', '1000000')], '1000000', today, 60).open;
    expect(later?.daysOverdue).toBe(-16);
  });

  it('takes the due date an invoice behind the opening balance carries, and the terms rule when it has none (#6898)', () => {
    const opening = (n: string, date: string, total: string, dueDate: string | null): SaleInvoice => ({ ...inv(n, date, total), series: '', dueDate, opening: true });
    const r = allocateReceivable([opening('7', '2026-06-01', '1000000', '2026-07-15'), opening('8', '2026-06-10', '500000', null)], '1500000', today);
    // 7 is due on the day it carries, 8 on its issue date plus the terms; both carry the opening flag through.
    expect(r.open.map((i) => [i.number, i.dueDate, i.opening])).toEqual([
      ['7', '2026-07-15', true],
      ['8', '2026-07-10', true],
    ]);
    // A longer terms setting changes only the one with no due date of its own.
    const longer = allocateReceivable([opening('7', '2026-06-01', '1000000', '2026-07-15'), opening('8', '2026-06-10', '500000', null)], '1500000', today, 90);
    expect(longer.open.map((i) => i.dueDate)).toEqual(['2026-07-15', '2026-09-08']);
  });

  it('settles the invoices behind the opening balance before the invoices of the books (they are the oldest) (#6898)', () => {
    const opening: SaleInvoice = { ...inv('9', '2026-03-01', '1000000'), series: '', dueDate: '2026-04-01', opening: true };
    // 1,000,000 behind the opening balance, then invoices of 2,000,000 and 3,000,000: a balance of 4,500,000 after receipts of 1,500,000 settles the opening invoice first and half of the next.
    const r = allocateReceivable([opening, inv('2', '2026-09-01', '2000000'), inv('3', '2026-10-01', '3000000')], '4500000', today);
    expect(r.open.map((i) => [i.number, i.amountDue, i.opening ?? false])).toEqual([
      ['2', '1500000', false],
      ['3', '3000000', false],
    ]);
    // A balance that still holds the whole opening invoice leaves it open and oldest, with the part it was entered for.
    const whole = allocateReceivable([opening, inv('2', '2026-09-01', '2000000')], '3000000', today);
    expect(whole.open.map((i) => [i.number, i.amountDue, i.daysOverdue > 0])).toEqual([
      ['9', '1000000', true],
      ['2', '2000000', true],
    ]);
  });

  it('settles a same-day opening invoice before a same-day book invoice even when the opening invoice has a larger number (#7015)', () => {
    const opening: SaleInvoice = { ...inv('9999', '2026-09-01', '1000000'), series: '', dueDate: '2026-10-01', opening: true };
    const book: SaleInvoice = inv('0001', '2026-09-01', '1000000');
    // Partial balance covering one invoice: the opening invoice is settled first by FIFO, leaving the book invoice open regardless of input order.
    const partialA = allocateReceivable([opening, book], '1000000', today);
    const partialB = allocateReceivable([book, opening], '1000000', today);
    expect(partialA.open.map((i) => [i.number, i.amountDue, i.opening ?? false])).toEqual([['0001', '1000000', false]]);
    expect(partialB).toEqual(partialA);
    // Full balance covering both invoices: both stay open, and the oldest-first list places the opening invoice before the same-day book invoice.
    const full = allocateReceivable([book, opening], '2000000', today);
    expect(full.open.map((i) => [i.number, i.amountDue, i.opening ?? false])).toEqual([
      ['9999', '1000000', true],
      ['0001', '1000000', false],
    ]);
  });

  it('keeps a balance no invoice covers as other, never as an invoice', () => {
    const r = allocateReceivable([inv('1', '2026-09-01', '1000000')], '1800000', today);
    expect(r.open.map((i) => [i.number, i.amountDue])).toEqual([['1', '1000000']]);
    expect(r.other).toBe('800000');
  });

  it('leaves nothing open for a settled or credit balance', () => {
    expect(allocateReceivable([inv('1', '2026-09-01', '1000000')], '0', today).open).toEqual([]);
    expect(allocateReceivable([inv('1', '2026-09-01', '1000000')], '-250000', today)).toEqual({ open: [], other: '0' });
  });

  it('orders ties by number as a number and never depends on the input order', () => {
    const a = allocateReceivable([inv('9', '2026-09-01', '100'), inv('10', '2026-09-01', '100')], '100', today);
    const b = allocateReceivable([inv('10', '2026-09-01', '100'), inv('9', '2026-09-01', '100')], '100', today);
    expect(a.open.map((i) => i.number)).toEqual(['10']);
    expect(b).toEqual(a);
  });

  it('adds fractions exactly', () => {
    const r = allocateReceivable([inv('1', '2026-09-01', '0.1'), inv('2', '2026-09-02', '0.2')], '0.3', today);
    expect(totalOf(r.open)).toBe('0.3');
  });

  it('skips invoices with no amount', () => {
    expect(allocateReceivable([inv('1', '2026-09-01', '0'), inv('2', '2026-09-02', '-5')], '10', today)).toEqual({ open: [], other: '10' });
  });

  it('keeps exact foreign amounts on unpaid invoices and leaves foreignAmountDue null on partially paid invoices', () => {
    const r = allocateReceivable(
      [
        { ...inv('1', '2026-08-01', '25450000', 'USD'), foreignTotal: '1000.0000' },
        { ...inv('2', '2026-09-01', '5090000', 'USD'), foreignTotal: '200.0000' },
        inv('3', '2026-09-15', '1000000', 'VND'),
      ],
      '18815000',
      today,
    );
    expect(r.open.map((i) => [i.number, i.amountDue, i.foreignTotal, i.foreignAmountDue])).toEqual([
      ['1', '12725000', '1000', null],
      ['2', '5090000', '200', '200'],
      ['3', '1000000', null, null],
    ]);
    expect(foreignTotalsOf(r.open, 'VND')).toEqual([{ currency: 'USD', amountDue: '200' }]);
    expect(allForeignAmountsOf(r.open, 'VND')).toBe(false);
  });

  it('deducts direct FX settlements from specific invoices while keeping original invoice totals (#963)', () => {
    const r = allocateReceivable(
      [
        { ...inv('1', '2026-08-01', '4950000', 'USD'), foreignTotal: '198' },
        { ...inv('2', '2026-09-01', '4950000', 'USD'), foreignTotal: '198', settledBookVnd: '2500000', settledForeign: '100' },
      ],
      '7400000',
      today,
    );
    expect(r.open.map((i) => [i.number, i.total, i.amountDue, i.foreignTotal, i.foreignAmountDue])).toEqual([
      ['1', '4950000', '4950000', '198', '198'],
      ['2', '4950000', '2450000', '198', '98'],
    ]);
  });

  it('sums foreign totals per currency accurately and sorts deterministically', () => {
    const r = allocateReceivable(
      [
        { ...inv('1', '2026-08-01', '2545000', 'USD'), foreignTotal: '0.1' },
        { ...inv('2', '2026-08-02', '5090000', 'USD'), foreignTotal: '0.2' },
        { ...inv('3', '2026-08-03', '2800000', 'EUR'), foreignTotal: '100.50' },
      ],
      '10435000',
      today,
    );
    expect(foreignTotalsOf(r.open, 'VND')).toEqual([
      { currency: 'EUR', amountDue: '100.5' },
      { currency: 'USD', amountDue: '0.3' },
    ]);
    expect(allForeignAmountsOf(r.open, 'VND')).toBe(true);
    expect(allForeignAmountsOf([], 'VND')).toBe(false);
  });

  it('never estimates fractional foreign amounts for partially paid zero-decimal currencies such as CLP', () => {
    const r = allocateReceivable(
      [{ ...inv('1', '2026-08-01', '1000', 'CLP'), foreignTotal: '1' }],
      '500',
      today,
    );
    expect(r.open[0]).toMatchObject({ amountDue: '500', foreignTotal: '1', foreignAmountDue: null });
    expect(foreignTotalsOf(r.open, 'VND')).toEqual([]);
    expect(allForeignAmountsOf(r.open, 'VND')).toBe(false);
  });

  it('treats zero foreign_total (such as "0.0000") as absent so booked amounts are shown instead of 0 USD', () => {
    const r = allocateReceivable(
      [{ ...inv('1', '2026-08-01', '25450000', 'USD'), foreignTotal: '0.0000' }],
      '25450000',
      today,
    );
    expect(r.open[0]).toMatchObject({ amountDue: '25450000', foreignTotal: null, foreignAmountDue: null });
    expect(foreignTotalsOf(r.open, 'VND')).toEqual([]);
    expect(allForeignAmountsOf(r.open, 'VND')).toBe(false);
  });
});

describe('notice level and language', () => {
  it('goes by the oldest overdue invoice', () => {
    expect(noticeLevel([])).toBeNull();
    expect(noticeLevel([{ daysOverdue: 1 }])).toBe(1);
    expect(noticeLevel([{ daysOverdue: 14 }, { daysOverdue: 3 }])).toBe(1);
    expect(noticeLevel([{ daysOverdue: 15 }])).toBe(2);
    expect(noticeLevel([{ daysOverdue: 29 }, { daysOverdue: 2 }])).toBe(2);
    expect(noticeLevel([{ daysOverdue: 30 }])).toBe(3);
  });

  it('reads overdue as at least one day late', () => {
    const r = allocateReceivable([inv('1', '2026-10-04', '100')], '100', '2026-11-03');
    // Due 2026-11-03 itself: not late yet.
    expect(r.open[0]?.daysOverdue).toBe(0);
    expect(overdueOf(r)).toEqual([]);
  });

  it('writes English only when every invoice is in a foreign currency', () => {
    expect(reminderLang([{ currency: 'VND' }])).toBe('vi');
    expect(reminderLang([{ currency: 'USD' }, { currency: 'VND' }])).toBe('vi');
    expect(reminderLang([{ currency: 'USD' }, { currency: 'EUR' }])).toBe('en');
    expect(reminderLang([])).toBe('vi');
    // Documents recorded before the currency rules may spell the book currency in lower case.
    expect(reminderLang([{ currency: 'vnd' }, { currency: ' VND ' }])).toBe('vi');
    // Global localization pack always uses English, even when invoices are denominated in VND.
    expect(reminderLang([{ currency: 'VND' }], 'global')).toBe('en');
    expect(reminderLang([], 'global')).toBe('en');
  });

  it('suppresses VietQR payload generation for Global localization pack even in VND with a verified VN bank BIN (#12295)', () => {
    const account = { bankCode: 'VCB', number: '0011223344' };
    const vnQr = reminderQr(account, '1500000', 'LNABCD2345', true, undefined, 'vn');
    expect(vnQr).not.toBeNull();
    expect(reminderQr(account, '1500000', 'LNABCD2345', true, undefined, 'global')).toBeNull();
    expect(reminderQr(account, '1500000', 'LNABCD2345', true, () => ({ napasBin: '970436' }), 'global')).toBeNull();
  });
});

describe('templateWords', () => {
  it('holds no digit, so the amounts and dates can only come from the facts', () => {
    for (const lang of ['vi', 'en'] as const) {
      for (const level of [1, 2, 3] as const) {
        const w = templateWords({ level, lang, customer: 'Khách', org: 'Công ty' });
        expect(`${w.greeting} ${w.lead} ${w.closing}`).not.toMatch(/\d/);
        expect(w.subject.length).toBeGreaterThan(0);
      }
    }
  });

  it('keeps the subject within what a send accepts, however long the name', () => {
    for (const lang of ['vi', 'en'] as const) expect(templateWords({ level: 3, lang, customer: 'A', org: 'X'.repeat(200) }).subject.length).toBeLessThanOrEqual(200);
  });

  it('gets firmer with the level and stays polite', () => {
    const l = (level: 1 | 2 | 3) => templateWords({ level, lang: 'vi', customer: 'A', org: 'B' }).lead;
    expect(new Set([l(1), l(2), l(3)]).size).toBe(3);
    expect(l(3)).toContain('cuối cùng');
  });

  it('passes the unconditional anti-BEC reminder guard across every stage, level, language, and channel (#8256)', () => {
    const orgs = ['Công ty TNHH Ánh Dương', 'Công ty 3T', 'shop.vn'];
    const customers = ['Khách hàng Minh Anh', 'Công ty 247', ''];
    const combos = [
      { stage: 'pre_due_3d' as const, level: null },
      { stage: 'due' as const, level: null },
      { stage: 'overdue' as const, level: 1 as const },
      { stage: 'overdue' as const, level: 2 as const },
      { stage: 'overdue' as const, level: 3 as const },
    ];
    for (const org of orgs) {
      for (const customer of customers) {
        for (const lang of ['vi', 'en'] as const) {
          for (const combo of combos) {
            const w = templateWords({ ...combo, lang, customer, org });
            expect(reminderTextProblem(w.subject, org)).toBeNull();
            expect(reminderTextProblem(w.greeting, org, customer ? [customer] : [])).toBeNull();
            for (const channel of ['email', 'zalo_oa'] as const) {
              expect(checkReminderField('lead', org, w.lead, channel)).toMatchObject({ kind: 'ok' });
              expect(checkReminderField('closing', org, w.closing, channel)).toMatchObject({ kind: 'ok' });
            }
          }
        }
      }
    }
    expect(templateWords({ level: 1, lang: 'vi', customer: '', org: 'Công ty 3T' }).greeting).toBe('Kính gửi Quý khách,');
    expect(templateWords({ level: 1, lang: 'en', customer: '', org: 'Công ty 3T' }).greeting).toBe('Dear Customer,');
  });
});

describe('renderPaymentReminderMail', () => {
  const base = {
    lang: 'vi' as const,
    level: 1 as const,
    org: 'Công ty TNHH Ánh Dương',
    greeting: 'Kính gửi Quý khách <b>Lan</b>,',
    lead: 'Các hóa đơn dưới đây đã đến hạn.',
    closing: 'Trân trọng cảm ơn.',
    invoices: [
      { series: 'C26TAA', number: '12', date: '2026-09-01', dueDate: '2026-10-01', daysOverdue: 33, amountDue: '1234567', currency: 'VND' },
      { series: '', number: '13', date: '2026-09-05', dueDate: '2026-10-05', daysOverdue: 29, amountDue: '500000', currency: 'VND' },
    ],
    count: 2,
    total: '1734567',
    currency: 'VND',
    payTo: { bank: 'Vietcombank', number: '0011223344', holder: 'Công ty TNHH Ánh Dương' },
  };

  it('builds the facts from the stored data, with the bank account and the total', () => {
    const mail = renderPaymentReminderMail(base, { replyTo: 'in@example.test' });
    expect(mail.text).toContain('1.234.567 đồng');
    expect(mail.text).toContain('Tổng cộng: 1.734.567 đồng');
    expect(mail.text).toContain('Số tài khoản: 0011223344');
    expect(mail.text).toContain('01/10/2026');
    expect(mail.replyTo).toBe('in@example.test');
  });

  it('names an invoice behind the opening balance as the opening balance, with its number and no series (#6898)', () => {
    const opening = { series: '', number: 'HD-77', date: '2026-01-10', dueDate: '2026-02-10', daysOverdue: 300, amountDue: '900000', currency: 'VND', opening: true };
    const vi = renderPaymentReminderMail({ ...base, invoices: [opening], count: 1, total: '900000' }, { replyTo: null });
    expect(vi.text).toContain('số dư đầu kỳ, hóa đơn số HD-77');
    expect(vi.text).not.toContain('ký hiệu -');
    const en = renderPaymentReminderMail({ ...base, lang: 'en', invoices: [opening], count: 1, total: '900000' }, { replyTo: null });
    expect(en.text).toContain('opening balance, invoice no. HD-77');
  });

  it('prints the transfer note after the account in the text and the html, and only with an account (#6709)', () => {
    const mail = renderPaymentReminderMail({ ...base, memo: 'LNABCD2345' }, { replyTo: null });
    expect(mail.text).toContain('Nội dung chuyển khoản: LNABCD2345');
    expect(mail.text.indexOf('Số tài khoản: 0011223344')).toBeLessThan(mail.text.indexOf('Nội dung chuyển khoản'));
    expect(mail.html).toContain('Nội dung chuyển khoản: LNABCD2345');
    const en = renderPaymentReminderMail({ ...base, lang: 'en', memo: 'LNABCD2345' }, { replyTo: null });
    expect(en.text).toContain('Transfer note: LNABCD2345');
    // Without an account the note has nothing to go with; a mail made before the note existed has none.
    expect(renderPaymentReminderMail({ ...base, payTo: null, memo: 'LNABCD2345' }, { replyTo: null }).text).not.toContain('LNABCD2345');
    expect(renderPaymentReminderMail(base, { replyTo: null }).text).not.toContain('Nội dung chuyển khoản');
    // A stored note is checked: a value outside the shape is refused, not printed.
    expect(() => renderPaymentReminderMail({ ...base, memo: 'LN<script>' }, { replyTo: null })).toThrow();
    expect(() => renderPaymentReminderMail({ ...base, memo: 'LNAB0D2345' }, { replyTo: null })).toThrow();
  });

  it('attaches the QR code as a PNG drawn here, only with an account, a note and a stored code (#6709)', () => {
    const qr = '00020101021138570010A000000727012700069700010113001122334400208QRIBFTTA53037045406173456758020VN'.slice(0, 60);
    const mail = renderPaymentReminderMail({ ...base, memo: 'LNABCD2345', qr }, { replyTo: null });
    expect(mail.attachments).toHaveLength(1);
    const file = mail.attachments![0]!;
    expect(file.filename).toBe('vietqr.png');
    expect(file.contentType).toBe('image/png');
    expect([...file.content.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(mail.text).toContain('quét mã QR đính kèm');
    expect(mail.html).toContain('quét mã QR đính kèm');
    // No third party is named: the mail holds no link to draw the code.
    expect(mail.html).not.toMatch(/<img|https?:\/\//);
    const en = renderPaymentReminderMail({ ...base, lang: 'en', memo: 'LNABCD2345', qr }, { replyTo: null });
    expect(en.text).toContain('scan the QR code attached');
    // Without a code, an account or a note the mail goes as before, with nothing attached and nothing said about a code.
    for (const input of [{ ...base, memo: 'LNABCD2345' }, { ...base, payTo: null, memo: 'LNABCD2345', qr }, { ...base, qr }]) {
      const plain = renderPaymentReminderMail(input, { replyTo: null });
      expect(plain.attachments).toBeUndefined();
      expect(plain.text).not.toContain('QR');
    }
    // A stored code outside printable ASCII or beyond what one code holds is refused, not drawn.
    expect(() => renderPaymentReminderMail({ ...base, memo: 'LNABCD2345', qr: 'x\u0000y' }, { replyTo: null })).toThrow();
    expect(() => renderPaymentReminderMail({ ...base, memo: 'LNABCD2345', qr: 'A'.repeat(272) }, { replyTo: null })).toThrow();
  });

  it('escapes the words in the html', () => {
    const mail = renderPaymentReminderMail(base, { replyTo: null });
    expect(mail.html).toContain('&lt;b&gt;Lan&lt;/b&gt;');
    expect(mail.html).not.toContain('<b>Lan</b>');
    expect(mail.replyTo).toBeUndefined();
  });

  it('says how many invoices a cut list leaves out, and leaves the bank block out without an account', () => {
    const mail = renderPaymentReminderMail({ ...base, count: 5, payTo: null }, { replyTo: null });
    expect(mail.text).toContain('Và 3 hóa đơn quá hạn khác');
    expect(mail.text).not.toContain('Thông tin chuyển khoản');
  });

  it('renders English for an English reminder, naming the book currency by its code and English grouping', () => {
    const mail = renderPaymentReminderMail({ ...base, lang: 'en' }, { replyTo: null });
    expect(mail.text).toContain('Total: 1,734,567 VND');
    expect(mail.text).not.toContain('đồng');
    expect(mail.html).toContain('lang="en"');
  });

  it('keeps an invoice series and number on one line', () => {
    const mail = renderPaymentReminderMail({ ...base, invoices: [{ ...base.invoices[0], series: 'C26\nTAA', number: '1\r\n2' }] , count: 1 }, { replyTo: null });
    expect(mail.text).toContain('số 1 2, ký hiệu C26 TAA');
  });

  it('omits blank or dash invoice series in both English and Vietnamese emails while preserving real series (#12295)', () => {
    const invoices = [
      { ...base.invoices[0]!, series: 'C26TAA', number: 'INV-100' },
      { ...base.invoices[0]!, series: '', number: 'INV-101' },
      { ...base.invoices[0]!, series: '   ', number: 'INV-102' },
      { ...base.invoices[0]!, series: '-', number: 'INV-103' },
      { ...base.invoices[0]!, series: ' - ', number: 'INV-104' },
      { ...base.invoices[0]!, series: '\u202E \n\t\u202C', number: 'INV-105' },
    ];
    const en = renderPaymentReminderMail({ ...base, lang: 'en', invoices, count: invoices.length }, { replyTo: null });
    expect(en.text).toContain('1. no. INV-100, series C26TAA,');
    expect(en.text).toContain('2. no. INV-101,');
    expect(en.text).toContain('3. no. INV-102,');
    expect(en.text).toContain('4. no. INV-103,');
    expect(en.text).toContain('5. no. INV-104,');
    expect(en.text).toContain('6. no. INV-105,');
    expect(en.text).not.toContain('series -');
    expect(en.html).not.toContain('series -');
    expect(en.html).toContain('>no. INV-100, series C26TAA<');
    expect(en.html).toContain('>no. INV-101<');
    expect(en.html).toContain('>no. INV-103<');

    const vi = renderPaymentReminderMail({ ...base, lang: 'vi', invoices, count: invoices.length }, { replyTo: null });
    expect(vi.text).toContain('1. số INV-100, ký hiệu C26TAA,');
    expect(vi.text).toContain('2. số INV-101,');
    expect(vi.text).toContain('3. số INV-102,');
    expect(vi.text).toContain('4. số INV-103,');
    expect(vi.text).toContain('5. số INV-104,');
    expect(vi.text).toContain('6. số INV-105,');
    expect(vi.text).not.toContain('ký hiệu -');
    expect(vi.html).not.toContain('ký hiệu -');
    expect(vi.html).toContain('>số INV-100, ký hiệu C26TAA<');
    expect(vi.html).toContain('>số INV-101<');
    expect(vi.html).toContain('>số INV-103<');
  });

  it('refuses merge data that is not what the template needs', () => {
    expect(() => renderPaymentReminderMail({ ...base, invoices: [] }, { replyTo: null })).toThrow();
    expect(() => renderPaymentReminderMail({ lang: 'fr' }, { replyTo: null })).toThrow();
  });

  it('shows foreign currency amounts alongside booked book-currency amounts in English mail', () => {
    const mail = renderPaymentReminderMail(
      {
        ...base,
        lang: 'en',
        invoices: [
          {
            series: 'C26TAA',
            number: '12',
            date: '2026-09-01',
            dueDate: '2026-10-01',
            daysOverdue: 33,
            amountDue: '25450000',
            currency: 'VND',
            invoiceCurrency: 'USD',
            foreignTotal: '1000',
            foreignAmountDue: '1000',
          },
          {
            series: 'C26TAA',
            number: '14',
            date: '2026-09-10',
            dueDate: '2026-10-10',
            daysOverdue: 24,
            amountDue: '12725000',
            currency: 'VND',
            invoiceCurrency: 'USD',
            foreignTotal: '1000',
            foreignAmountDue: '500',
          },
        ],
        count: 2,
        total: '38175000',
        currency: 'VND',
        foreignTotals: [{ currency: 'USD', amountDue: '1500' }],
        allForeignAmounts: true,
      },
      { replyTo: null },
    );
    expect(mail.text).toContain('1,000 USD (booked: 25,450,000 VND)');
    expect(mail.text).toContain('500 USD (invoice 1,000 USD; booked: 12,725,000 VND)');
    expect(mail.text).toContain('Total: 1,500 USD (booked: 38,175,000 VND)');
    expect(mail.html).toContain('1,000 USD<br><span');
    expect(mail.html).toContain('booked: 25,450,000 VND');
  });

  it('clearly labels booked amounts when a foreign-currency invoice has no foreign total or is partially paid', () => {
    const mail = renderPaymentReminderMail(
      {
        ...base,
        lang: 'en',
        invoices: [
          {
            series: 'C26TAA',
            number: '15',
            date: '2026-09-01',
            dueDate: '2026-10-01',
            daysOverdue: 33,
            amountDue: '25450000',
            currency: 'VND',
            invoiceCurrency: 'USD',
            foreignTotal: null,
            foreignAmountDue: null,
          },
          {
            series: 'C26TAA',
            number: '15b',
            date: '2026-09-02',
            dueDate: '2026-10-02',
            daysOverdue: 32,
            amountDue: '100',
            currency: 'VND',
            invoiceCurrency: 'USD',
            foreignTotal: '1',
            foreignAmountDue: null,
          },
        ],
        count: 2,
        total: '25450100',
        currency: 'VND',
        allForeignAmounts: false,
      },
      { replyTo: null },
    );
    expect(mail.text).toContain('25,450,000 VND (booked; USD invoice)');
    expect(mail.text).toContain('100 VND (booked; 1 USD invoice)');
    expect(mail.text).not.toContain('0 USD');
    expect(mail.text).toContain('Total (booked): 25,450,100 VND');
  });

  it('uses explicit allForeignAmounts: false when a cut list omits a non-foreign tail invoice', () => {
    const mail = renderPaymentReminderMail(
      {
        ...base,
        lang: 'en',
        invoices: [
          {
            series: 'C26TAA',
            number: '18',
            date: '2026-09-01',
            dueDate: '2026-10-01',
            daysOverdue: 33,
            amountDue: '25450000',
            currency: 'VND',
            invoiceCurrency: 'USD',
            foreignTotal: '1000',
            foreignAmountDue: '1000',
          },
        ],
        count: 2,
        total: '26450000',
        currency: 'VND',
        foreignTotals: [{ currency: 'USD', amountDue: '1000' }],
        allForeignAmounts: false,
      },
      { replyTo: null },
    );
    expect(mail.text).toContain('Total (booked): 26,450,000 VND (includes 1,000 USD)');
  });

  it('labels booked total and includes foreign summary when a customer owes mixed VND and foreign invoices', () => {
    const mail = renderPaymentReminderMail(
      {
        ...base,
        lang: 'vi',
        invoices: [
          {
            series: 'C26TAA',
            number: '16',
            date: '2026-09-01',
            dueDate: '2026-10-01',
            daysOverdue: 33,
            amountDue: '25450000',
            currency: 'VND',
            invoiceCurrency: 'USD',
            foreignTotal: '1000',
            foreignAmountDue: '1000',
          },
          {
            series: 'C26TAA',
            number: '17',
            date: '2026-09-05',
            dueDate: '2026-10-05',
            daysOverdue: 29,
            amountDue: '500000',
            currency: 'VND',
            invoiceCurrency: 'VND',
            foreignTotal: null,
            foreignAmountDue: null,
          },
        ],
        count: 2,
        total: '25950000',
        currency: 'VND',
        foreignTotals: [{ currency: 'USD', amountDue: '1000' }],
      },
      { replyTo: null },
    );
    expect(mail.text).toContain('1.000 USD (ghi sổ: 25.450.000 đồng)');
    expect(mail.text).toContain('500.000 đồng');
    expect(mail.text).toContain('Tổng cộng (ghi sổ): 25.950.000 đồng (gồm 1.000 USD)');
  });
});

describe('paymentReminderSource', () => {
  it('encodes notice level and legal entity id safely for mail_message.source and parses both scoped and legacy forms', () => {
    const source = paymentReminderSource(2, '0195a1b2-c3d4-7000-8000-1234567890ab');
    expect(source).toBe('finance.payment_reminder.notice2.e0195a1b2c3d4700080001234567890ab');
    expect(source.length).toBeLessThanOrEqual(100);
    expect(source).toMatch(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);
    expect(paymentReminderSourceLevel(source)).toBe(2);
    expect(paymentReminderSourceLevel('finance.payment_reminder.notice1')).toBe(1);
    expect(paymentReminderSourceLevel('finance.payment_reminder.notice4')).toBeNull();
  });
});

describe('isCollectionPaused', () => {
  it('treats today and future pause dates as paused, and null or past dates as active', () => {
    expect(isCollectionPaused(null, '2026-11-28')).toBe(false);
    expect(isCollectionPaused('2026-11-27', '2026-11-28')).toBe(false);
    expect(isCollectionPaused('2026-11-28', '2026-11-28')).toBe(true);
    expect(isCollectionPaused('2026-12-15', '2026-11-28')).toBe(true);
  });
});

describe('multi-stage reminder cadence & Tingee snippet guards (#13047, Wave 28-1)', () => {
  it('buckets daysOverdue deterministically into upcoming_3d, overdue_7d, and overdue_30d', () => {
    expect(classifyCadenceStage(-4)).toBeNull();
    expect(classifyCadenceStage(-3)).toBe('upcoming_3d');
    expect(classifyCadenceStage(-1)).toBe('upcoming_3d');
    expect(classifyCadenceStage(0)).toBe('upcoming_3d');
    expect(classifyCadenceStage(1)).toBeNull();
    expect(classifyCadenceStage(6)).toBeNull();
    expect(classifyCadenceStage(7)).toBe('overdue_7d');
    expect(classifyCadenceStage(29)).toBe('overdue_7d');
    expect(classifyCadenceStage(30)).toBe('overdue_30d');
    expect(classifyCadenceStage(95)).toBe('overdue_30d');
    expect(classifyCadenceStage(-5, 5)).toBe('upcoming_3d');
    expect(classifyCadenceStage(Number.NaN)).toBeNull();
  });

  it('accepts only active, ready Tingee VAs and strictly excludes queued, failed, sandbox, and PENDING-* accounts', () => {
    const readyVa = {
      id: 'va-1',
      provider: 'tingee',
      bankCode: 'MB',
      accountNumber: '888812345678',
      accountName: 'CONG TY MAU',
      status: 'active',
      dispatchStatus: 'ready',
    };
    expect(isReadyTingeeVirtualAccount(readyVa)).toBe(true);
    expect(isReadyTingeeVirtualAccount({ ...readyVa, dispatchStatus: 'queued' })).toBe(false);
    expect(isReadyTingeeVirtualAccount({ ...readyVa, dispatchStatus: 'failed' })).toBe(false);
    expect(isReadyTingeeVirtualAccount({ ...readyVa, accountNumber: 'PENDING-abc123' })).toBe(false);
    expect(isReadyTingeeVirtualAccount({ ...readyVa, accountNumber: 'pending-999' })).toBe(false);
    expect(isReadyTingeeVirtualAccount({ ...readyVa, provider: 'sandbox' })).toBe(false);
    expect(isReadyTingeeVirtualAccount({ ...readyVa, status: 'closed' })).toBe(false);
  });

  it('accepts only open, ready Tingee collection intents and rejects queued, failed, sandbox, and non-https URLs', () => {
    const readyIntent = {
      id: 'pci-1',
      provider: 'tingee',
      status: 'pending',
      dispatchStatus: 'ready',
      paymentUrl: 'https://pay.tingee.vn/i/abc123',
      virtualAccountNumber: '999912345678',
      bankCode: 'MB',
    };
    expect(isReadyTingeeCollectionIntent(readyIntent)).toBe(true);
    expect(isReadyTingeeCollectionIntent({ ...readyIntent, status: 'partial' })).toBe(true);
    expect(isReadyTingeeCollectionIntent({ ...readyIntent, dispatchStatus: 'queued' })).toBe(false);
    expect(isReadyTingeeCollectionIntent({ ...readyIntent, dispatchStatus: 'failed' })).toBe(false);
    expect(isReadyTingeeCollectionIntent({ ...readyIntent, provider: 'sandbox' })).toBe(false);
    expect(isReadyTingeeCollectionIntent({ ...readyIntent, status: 'paid' })).toBe(false);
    expect(
      isReadyTingeeCollectionIntent({
        ...readyIntent,
        paymentUrl: 'http://insecure.example.com/pay',
        virtualAccountNumber: 'PENDING-123',
      }),
    ).toBe(false);
  });

  it('builds localized VI/EN ready Tingee snippets for VN orgs and returns null for Global orgs or unready records', () => {
    const readyVa = {
      id: 'va-1',
      provider: 'tingee',
      bankCode: 'VCB',
      accountNumber: '888800011122',
      accountName: 'CONG TY AN KHANG',
      status: 'active',
      dispatchStatus: 'ready',
    };
    const readyIntent = {
      id: 'pci-1',
      provider: 'tingee',
      status: 'pending',
      dispatchStatus: 'ready',
      paymentUrl: 'https://pay.tingee.vn/i/ready01',
      virtualAccountNumber: null,
      bankCode: null,
    };

    const viSnippet = buildReadyCollectionSnippet({ lang: 'vi', localizationPack: 'vn', intent: readyIntent, va: readyVa });
    expect(viSnippet).not.toBeNull();
    expect(viSnippet?.paymentUrl).toBe('https://pay.tingee.vn/i/ready01');
    expect(viSnippet?.vaAccountNumber).toBe('888800011122');
    expect(viSnippet?.text).toContain('Liên kết thanh toán nhanh (QR/Tingee): https://pay.tingee.vn/i/ready01');
    expect(viSnippet?.text).toContain('VCB - 888800011122 (CONG TY AN KHANG)');

    const enSnippet = buildReadyCollectionSnippet({ lang: 'en', localizationPack: 'vn', intent: null, va: readyVa });
    expect(enSnippet?.text).toContain('Transfer to your dedicated Virtual Account (VA): VCB - 888800011122 (CONG TY AN KHANG).');

    expect(buildReadyCollectionSnippet({ lang: 'en', localizationPack: 'global', intent: readyIntent, va: readyVa })).toBeNull();
    expect(
      buildReadyCollectionSnippet({
        lang: 'vi',
        localizationPack: 'vn',
        intent: { ...readyIntent, dispatchStatus: 'queued' },
        va: { ...readyVa, accountNumber: 'PENDING-001' },
      }),
    ).toBeNull();
  });

  it('summarizes cadence buckets with exact decimal.js string arithmetic and metadata counts', () => {
    const result = summarizeCadenceBuckets([
      { partyId: 'p1', daysOverdue: -2, total: '1000000.1', hasRecurringTemplate: true, hasReadyCollectionSnippet: true },
      { partyId: 'p2', daysOverdue: 0, total: '2000000.2', hasRecurringTemplate: false, hasReadyCollectionSnippet: false },
      { partyId: 'p3', daysOverdue: 4, total: '500000', hasRecurringTemplate: true, hasReadyCollectionSnippet: true },
      { partyId: 'p4', daysOverdue: 12, total: '3500000.55', hasRecurringTemplate: true, hasReadyCollectionSnippet: false },
      { partyId: 'p5', daysOverdue: 45, total: '9000000.45', hasRecurringTemplate: false, hasReadyCollectionSnippet: true },
    ]);

    expect(result.upcoming_3d).toEqual({
      stage: 'upcoming_3d',
      count: 2,
      total: '3000000.3',
      partyIds: ['p1', 'p2'],
      recurringCount: 1,
      readySnippetCount: 1,
    });
    expect(result.overdue_7d).toEqual({
      stage: 'overdue_7d',
      count: 1,
      total: '3500000.55',
      partyIds: ['p4'],
      recurringCount: 1,
      readySnippetCount: 0,
    });
    expect(result.overdue_30d).toEqual({
      stage: 'overdue_30d',
      count: 1,
      total: '9000000.45',
      partyIds: ['p5'],
      recurringCount: 0,
      readySnippetCount: 1,
    });
    expect(result.totalCount).toBe(4);
    expect(result.totalAmount).toBe('15500001.3');
  });
});
