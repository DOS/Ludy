// SPDX-License-Identifier: AGPL-3.0-only
// The reminder mail of a customer's overdue invoices (#2488, template finance.payment_reminder), rendered by the worker from the merge
// data finance.payment_reminder.send stored on the mail's row. The words around the table (greeting, lead, closing) are the person's
// approved text; the table, the total and the bank account are built here from the stored facts, which the command read from the books
// at the moment of the send. The Reply-To is the org's inbound address when the deployment receives mail, so the customer's answer
// reaches the Inbox.
import { z } from 'zod';
import { PAYMENT_REMINDER_TEXT_MAX, zId } from '@ludy/kernel-contract';
import { money, qrPng } from '@ludy/l10n-vn';
import { allForeignAmountsOf } from './domain/payment-reminder.ts';
import { formatAmount, formatDate, escapeHtml, oneLine, type RenderedMail } from './missing-invoices.ts';

// What the reminder renders: the shared mail shape plus the QR image, when there is a code to draw.
export type RenderedReminderMail = RenderedMail & { attachments?: ReadonlyArray<{ filename: string; contentType: string; content: Uint8Array }> };

export const PAYMENT_REMINDER_TEMPLATE = 'finance.payment_reminder';
// The mail's `source` is this plus the notice level and `.e<entityHex>`: both the level and the legal entity sit on the
// immutable `source` column so reminder history and 3-day repeat checks remain scoped per entity even after 30-day payload retention purge.
export const PAYMENT_REMINDER_SOURCE = 'finance.payment_reminder.notice';
// Invoices listed in one mail; the mail says how many more there are. The total always covers all of them.
export const PAYMENT_REMINDER_INVOICES_MAX = 60;

export function paymentReminderSource(level: 1 | 2 | 3, legalEntityId: string): string {
  return `${PAYMENT_REMINDER_SOURCE}${level}.e${legalEntityId.replace(/-/g, '').toLowerCase()}`;
}

export function paymentReminderStageSource(stage: 'pre_due_3d' | 'due' | 'overdue', level: 1 | 2 | 3 | null, legalEntityId: string): string {
  if (stage === 'overdue') return paymentReminderSource(level ?? 1, legalEntityId);
  return `finance.payment_reminder.${stage}.e${legalEntityId.replace(/-/g, '').toLowerCase()}`;
}

export function paymentReminderSourceLevel(source: string): 1 | 2 | 3 | null {
  const match = /^finance\.payment_reminder\.notice([123])(?:\.e[0-9a-f]{32})?$/.exec(source);
  if (!match) return null;
  return Number(match[1]) as 1 | 2 | 3;
}

export const zPaymentReminderInvoice = z.object({
  series: z.string().max(50),
  number: z.string().max(50),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  daysOverdue: z.number().int().min(-36500).max(36500),
  amountDue: z.string().max(40),
  currency: z.string().regex(/^[A-Z]{3}$/),
  // Foreign currency metadata when the invoice is not in the book currency (#2491).
  invoiceCurrency: z.string().regex(/^[A-Z]{3}$/).optional(),
  foreignTotal: z.string().max(40).nullable().optional(),
  foreignAmountDue: z.string().max(40).nullable().optional(),
  // An invoice entered behind the opening balance (#6898): worded as the opening balance, with no series.
  opening: z.boolean().optional(),
});
const zPaymentReminderForeignTotal = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/),
  amountDue: z.string().max(40),
});
export const zPaymentReminderPayTo = z.object({ bank: z.string().max(200), number: z.string().max(40), holder: z.string().max(200) });

// The merge data of the mail, as stored on its row (mail_message.payload).
export const zPaymentReminderMail = z.object({
  // The legal entity whose invoices the mail is about: the reminder history is read per entity.
  legalEntityId: zId.optional(),
  lang: z.enum(['vi', 'en']),
  stage: z.enum(['pre_due_3d', 'due', 'overdue']).default('overdue'),
  level: z.union([z.literal(1), z.literal(2), z.literal(3)]).nullable(),
  org: z.string().max(200),
  greeting: z.string().max(PAYMENT_REMINDER_TEXT_MAX),
  lead: z.string().max(PAYMENT_REMINDER_TEXT_MAX),
  closing: z.string().max(PAYMENT_REMINDER_TEXT_MAX),
  invoices: z.array(zPaymentReminderInvoice).min(1).max(PAYMENT_REMINDER_INVOICES_MAX),
  // How many overdue invoices the customer has in all (more than `invoices` when the list was cut) and what they come to.
  count: z.number().int().min(1),
  total: z.string().max(40),
  currency: z.string().regex(/^[A-Z]{3}$/),
  foreignTotals: z.array(zPaymentReminderForeignTotal).max(100).optional(),
  allForeignAmounts: z.boolean().optional(),
  payTo: zPaymentReminderPayTo.nullable(),
  // The transfer note (#6709, reminder-memo.ts: `LN` and eight characters of a bank-safe alphabet), printed with the account when there is one. A mail made before it has none.
  memo: z.string().regex(/^LN[A-HJ-NP-Z2-9]{8}$/).optional(),
  // The VietQR payload (packages/l10n-vn vietqr.ts) the worker draws as a PNG attached to the mail: printable ASCII, within what one code holds. Only with an account and its note.
  qr: z.string().min(1).max(271).regex(/^[\x20-\x7E]+$/).optional(),
});
export type PaymentReminderMail = z.infer<typeof zPaymentReminderMail>;
export type PaymentReminderInvoice = z.infer<typeof zPaymentReminderInvoice>;

const LABELS = {
  vi: {
    columns: ['Hóa đơn', 'Ngày', 'Hạn thanh toán', 'Quá hạn', 'Còn phải thu'],
    statusColumn: 'Tình trạng',
    days: (n: number) => `${n} ngày`,
    daysRemaining: (n: number) => `Còn ${n} ngày`,
    dueToday: 'Đến hạn hôm nay',
    invoice: (symbol: string, number: string) => `số ${number}, ký hiệu ${symbol}`,
    invoiceNoSeries: (number: string) => `số ${number}`,
    openingInvoice: (number: string) => `số dư đầu kỳ, hóa đơn số ${number}`,
    total: 'Tổng cộng',
    totalBooked: 'Tổng cộng (ghi sổ)',
    booked: (bookAmount: string) => `ghi sổ: ${bookAmount}`,
    bookedOfInvoice: (invTotal: string) => `ghi sổ; hóa đơn ${invTotal}`,
    bookedOnlyNote: (invCurrency: string) => `ghi sổ; hóa đơn ${invCurrency}`,
    partialOfInvoice: (invTotal: string, bookAmount: string) => `hóa đơn ${invTotal}; ghi sổ: ${bookAmount}`,
    includesForeign: (foreignText: string) => `gồm ${foreignText}`,
    more: (n: number) => `Và ${n} hóa đơn quá hạn khác, đã nằm trong tổng cộng trên.`,
    payTo: 'Thông tin chuyển khoản',
    bank: 'Ngân hàng',
    number: 'Số tài khoản',
    holder: 'Chủ tài khoản',
    memo: 'Nội dung chuyển khoản',
    qrNote: 'Quý khách cũng có thể quét mã QR đính kèm trong thư này bằng ứng dụng ngân hàng.',
    signoff: 'Trân trọng,',
    footer: (brand: string) => `Thư này được gửi qua ${brand}. Quý khách có thể trả lời thư này.`,
  },
  en: {
    columns: ['Invoice', 'Date', 'Due date', 'Overdue', 'Amount due'],
    statusColumn: 'Status',
    days: (n: number) => `${n} day${n === 1 ? '' : 's'}`,
    daysRemaining: (n: number) => `Due in ${n} day${n === 1 ? '' : 's'}`,
    dueToday: 'Due today',
    invoice: (symbol: string, number: string) => `no. ${number}, series ${symbol}`,
    invoiceNoSeries: (number: string) => `no. ${number}`,
    openingInvoice: (number: string) => `opening balance, invoice no. ${number}`,
    total: 'Total',
    totalBooked: 'Total (booked)',
    booked: (bookAmount: string) => `booked: ${bookAmount}`,
    bookedOfInvoice: (invTotal: string) => `booked; ${invTotal} invoice`,
    bookedOnlyNote: (invCurrency: string) => `booked; ${invCurrency} invoice`,
    partialOfInvoice: (invTotal: string, bookAmount: string) => `invoice ${invTotal}; booked: ${bookAmount}`,
    includesForeign: (foreignText: string) => `includes ${foreignText}`,
    more: (n: number) => `And ${n} more overdue invoice${n === 1 ? '' : 's'}, already counted in the total above.`,
    payTo: 'Payment details',
    bank: 'Bank',
    number: 'Account number',
    holder: 'Account holder',
    memo: 'Transfer note',
    qrNote: 'You can also scan the QR code attached to this message with your banking app.',
    signoff: 'Kind regards,',
    footer: (brand: string) => `This message was sent through ${brand}. You can reply to it.`,
  },
} as const;

// An invoice's series and number come from an e-invoice or international invoice record: one line each, whatever they hold.
function invoiceName(invoice: PaymentReminderInvoice, lang: 'vi' | 'en'): string {
  const number = oneLine(invoice.number, 50);
  // An invoice behind the opening balance has no series: it is named as the opening balance's, with its number (#6898).
  if (invoice.opening) return LABELS[lang].openingInvoice(number);
  const symbol = oneLine(invoice.series, 50);
  if (!symbol || symbol === '-') return LABELS[lang].invoiceNoSeries(number);
  return LABELS[lang].invoice(symbol, number);
}

// The amount formatted by mail language: Vietnamese uses '.' grouping / ',' decimal / "đồng"; English uses ',' grouping / '.' decimal / ISO code.
function amount(value: string, currency: string, lang: 'vi' | 'en'): string {
  if (lang === 'vi') return formatAmount(value, currency);
  const fixed = money(value).toFixed();
  const negative = fixed.startsWith('-');
  const [whole = '0', fraction] = (negative ? fixed.slice(1) : fixed).split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${negative ? '-' : ''}${grouped}${fraction ? `.${fraction}` : ''} ${currency}`;
}

function invoiceAmountDisplay(
  invoice: PaymentReminderInvoice,
  bookCurrency: string,
  lang: 'vi' | 'en',
): { primary: string; note: string | null } {
  const t = LABELS[lang];
  const book = bookCurrency.toUpperCase();
  const invCurrency = (invoice.invoiceCurrency ?? invoice.currency).toUpperCase();
  const bookedText = amount(invoice.amountDue, book, lang);
  if (invCurrency === book) return { primary: bookedText, note: null };
  if (invoice.foreignAmountDue) {
    const foreignText = amount(invoice.foreignAmountDue, invCurrency, lang);
    if (invoice.foreignTotal && invoice.foreignTotal !== invoice.foreignAmountDue) {
      return { primary: foreignText, note: t.partialOfInvoice(amount(invoice.foreignTotal, invCurrency, lang), bookedText) };
    }
    return { primary: foreignText, note: t.booked(bookedText) };
  }
  return {
    primary: bookedText,
    note: invoice.foreignTotal ? t.bookedOfInvoice(amount(invoice.foreignTotal, invCurrency, lang)) : t.bookedOnlyNote(invCurrency),
  };
}

// The mail from its stored merge data. replyTo: the org's inbound address when the deployment receives mail. brand: the product name users
// see (BRAND_NAME, #1040).
export function renderPaymentReminderMail(raw: unknown, context: { replyTo: string | null; brand?: string }): RenderedReminderMail {
  const mail = zPaymentReminderMail.parse(raw);
  const t = LABELS[mail.lang];
  const columns = mail.stage === 'overdue' ? t.columns : [t.columns[0], t.columns[1], t.columns[2], t.statusColumn, t.columns[4]];
  const dayLabel = (daysOverdue: number) => {
    if (daysOverdue > 0) return t.days(daysOverdue);
    if (daysOverdue === 0) return t.dueToday;
    return t.daysRemaining(Math.abs(daysOverdue));
  };
  const brand = context.brand ?? 'Ludy';
  const org = oneLine(mail.org);
  const more = mail.count - mail.invoices.length;
  const book = mail.currency.toUpperCase();
  const amounts = mail.invoices.map((i) => invoiceAmountDisplay(i, book, mail.lang));
  const rows = mail.invoices.map((i, idx) => {
    const disp = amounts[idx]!;
    return [
      invoiceName(i, mail.lang),
      formatDate(i.date),
      formatDate(i.dueDate),
      dayLabel(i.daysOverdue),
      disp.note ? `${disp.primary} (${disp.note})` : disp.primary,
    ];
  });
  const totalText = amount(mail.total, mail.currency, mail.lang);
  const anyForeign = mail.invoices.some((i) => (i.invoiceCurrency ?? i.currency).toUpperCase() !== book) || (mail.foreignTotals?.length ?? 0) > 0;
  const allForeignWithAmount =
    mail.allForeignAmounts ??
    allForeignAmountsOf(
      mail.invoices.map((i) => ({ currency: i.invoiceCurrency ?? i.currency, foreignAmountDue: i.foreignAmountDue ?? null })),
      book,
    );
  const foreignSummary = (mail.foreignTotals ?? []).map((ft) => amount(ft.amountDue, ft.currency, mail.lang)).join(' + ');
  const totalLine = !anyForeign
    ? `${t.total}: ${totalText}`
    : mail.lang === 'en' && allForeignWithAmount && foreignSummary
      ? `${t.total}: ${foreignSummary} (${t.booked(totalText)})`
      : foreignSummary
        ? `${t.totalBooked}: ${totalText} (${t.includesForeign(foreignSummary)})`
        : `${t.totalBooked}: ${totalText}`;
  const payLines = mail.payTo
    ? [
        `${t.bank}: ${oneLine(mail.payTo.bank)}`,
        `${t.number}: ${oneLine(mail.payTo.number, 40)}`,
        `${t.holder}: ${oneLine(mail.payTo.holder)}`,
        ...(mail.memo ? [`${t.memo}: ${mail.memo}`] : []),
      ]
    : [];
  // The code is drawn here from the stored text; a text one code cannot hold leaves the mail without it (the lines above still say how to pay).
  const qrImage = mail.payTo && mail.memo && mail.qr ? qrPng(mail.qr) : null;
  const qrLines = qrImage ? [t.qrNote] : [];

  const text = [
    mail.greeting,
    '',
    mail.lead,
    '',
    ...rows.map((r, i) => `${i + 1}. ${r[0]}, ${columns[1]?.toLowerCase()} ${r[1]}, ${columns[2]?.toLowerCase()} ${r[2]}, ${columns[3]?.toLowerCase()} ${r[3]}: ${r[4]}`),
    ...(more > 0 ? ['', t.more(more)] : []),
    '',
    totalLine,
    ...(payLines.length > 0 ? ['', `${t.payTo}:`, ...payLines, ...qrLines] : []),
    '',
    mail.closing,
    '',
    t.signoff,
    org,
    '',
    t.footer(brand),
  ].join('\n');

  const cell = 'padding:6px 8px;border-bottom:1px solid #d0d7de';
  const head = columns.map((h, i) => `<th style="padding:6px 8px;border-bottom:2px solid #d0d7de;text-align:${i === 4 ? 'right' : 'left'}">${escapeHtml(h)}</th>`).join('');
  const body = rows
    .map((r, idx) => {
      const disp = amounts[idx]!;
      return `<tr>${r
        .map((c, i) => {
          if (i !== 4) return `<td style="${cell};white-space:nowrap">${escapeHtml(c)}</td>`;
          const htmlAmount = disp.note
            ? `${escapeHtml(disp.primary)}<br><span style="color:#57606a;font-size:12px">(${escapeHtml(disp.note)})</span>`
            : escapeHtml(disp.primary);
          return `<td style="${cell};text-align:right;white-space:nowrap">${htmlAmount}</td>`;
        })
        .join('')}</tr>`;
    })
    .join('');
  const html = `<!doctype html>
<html lang="${mail.lang}"><body style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1f2328">
<p>${escapeHtml(mail.greeting)}</p>
<p>${escapeHtml(mail.lead)}</p>
<table style="border-collapse:collapse;width:100%;font-size:14px"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>
${more > 0 ? `<p>${escapeHtml(t.more(more))}</p>` : ''}
<p><strong>${escapeHtml(totalLine)}</strong></p>
${payLines.length > 0 ? `<p>${escapeHtml(t.payTo)}:<br>${[...payLines, ...qrLines].map(escapeHtml).join('<br>')}</p>` : ''}
<p>${escapeHtml(mail.closing)}</p>
<p>${escapeHtml(t.signoff)}<br>${escapeHtml(org)}</p>
<p style="font-size:13px;color:#57606a">${escapeHtml(t.footer(brand))}</p>
</body></html>`;
  return {
    text,
    html,
    ...(context.replyTo ? { replyTo: context.replyTo } : {}),
    ...(qrImage ? { attachments: [{ filename: 'vietqr.png', contentType: 'image/png', content: qrImage }] } : {}),
  };
}
