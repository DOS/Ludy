// SPDX-License-Identifier: AGPL-3.0-only
// The rules of customer payment reminders (#2488), as pure functions: which sales invoices are overdue and for how much, the
// notice level a customer is at, and the fixed words of a reminder. Nothing here reads the database or calls a model.
//
// The books keep no due date on a sale and, in general, no link between an invoice and the receipt that paid it; a receipt posts to 131
// for the customer. The one link there is is a bank line's voucher naming the invoice its text carried (named-receipts.ts, #6770): that
// invoice is taken as paid by it first (`settledBookVnd`), and what follows is derived on what is left. So both are derived, the same way every time:
// - the due date is the invoice date plus the payment terms (30 days until the org can set its own); an invoice entered behind the opening balance (#6898) may carry its own due date;
// - what is still owed is the customer's balance on 131 (reversals counted, as the customers list does), laid over the customer's
//   invoices newest first: the oldest invoices are taken as paid first. The invoices behind the opening balance are the oldest of them, so receipts settle those first. Whatever balance no invoice covers (the
//   part of an opening balance not broken down, a manual journal) is `other`: shown to the person, never worded into a reminder.
import { Decimal, money } from '@ludy/l10n-vn';
import { canonical } from './money.ts';

export const PAYMENT_TERMS_DAYS = 30;
// Default pre-due heads-up window (3 days before due date; Wave 63b, #7985).
export const DEFAULT_PRE_DUE_DAYS = 3;
// A customer's notice level by the days its oldest overdue invoice is late: first from the first day, second from the 15th, final from the 30th.
export const NOTICE_LEVEL_FROM_DAYS = { 1: 1, 2: 15, 3: 30 } as const;
export type NoticeLevel = 1 | 2 | 3;
export type ReminderStage = 'pre_due_3d' | 'due' | 'overdue';
export type ReminderChannel = 'email' | 'zalo_oa';
export type ReminderLang = 'vi' | 'en';
// Two reminders of one notice level within this many days ask for a confirmation before the second goes out.
export const REMINDER_REPEAT_DAYS = 3;

export interface SaleInvoice {
  id: string;
  series: string;
  number: string;
  // YYYY-MM-DD
  date: string;
  // The invoice total in the book currency, a decimal string.
  total: string;
  currency: string;
  // The invoice total in its own currency when foreign (#918, #2491), a decimal string; null when in the book currency.
  foreignTotal?: string | null;
  // Direct FX settlement amounts applied specifically to this invoice before FIFO allocation (#963).
  settledBookVnd?: string | undefined;
  settledForeign?: string | undefined;
  // The due date when the books or the person gave one (an invoice behind an opening balance, #6898); left out or null, it is the date plus the terms.
  dueDate?: string | null | undefined;
  // An invoice that was open on the date of the opening entry and entered as part of the opening balance (#6898): it has no e-invoice series and is worded as "số dư đầu kỳ" in a reminder.
  opening?: boolean | undefined;
}

export interface OpenInvoice extends SaleInvoice {
  // What is still owed on this invoice in the book currency, a decimal string, at most its total.
  amountDue: string;
  // Normalized foreign_total when positive, else null.
  foreignTotal: string | null;
  // What is still owed in the invoice's own foreign currency (exact when unpaid), or null when partially paid or unrecorded.
  foreignAmountDue: string | null;
  dueDate: string;
  // Whole days past the due date as of today (0 or less: not yet due).
  daysOverdue: number;
}

export interface Receivable {
  // Invoices with an amount left, oldest first, overdue or not.
  open: OpenInvoice[];
  // The balance on 131 that no invoice covers (positive), a decimal string.
  other: string;
}

const DAY_MS = 86_400_000;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function utcDay(date: string): number {
  const m = ISO_DATE.exec(date);
  if (!m) throw new RangeError(`not a date: ${date}`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

export function addDays(date: string, days: number): string {
  return new Date(utcDay(date) + days * DAY_MS).toISOString().slice(0, 10);
}

// Whole days from `from` to `to`; negative when `to` is earlier.
export function daysBetween(from: string, to: string): number {
  return Math.round((utcDay(to) - utcDay(from)) / DAY_MS);
}

// Whether a customer's pause date (YYYY-MM-DD, inclusive) covers `today` (YYYY-MM-DD).
export function isCollectionPaused(pausedUntil: string | null, today: string): boolean {
  return pausedUntil !== null && pausedUntil >= today;
}

// The newest invoice first: later date, then book invoices ahead of same-day opening invoices (#7015), then the larger number
// (a numeric series compares as a number), then the series, then the id, so the order never depends on how the rows came out of the database.
function newestFirst(a: SaleInvoice, b: SaleInvoice): number {
  if (a.date !== b.date) return a.date < b.date ? 1 : -1;
  const aOpening = a.opening === true ? 1 : 0;
  const bOpening = b.opening === true ? 1 : 0;
  if (aOpening !== bOpening) return aOpening - bOpening;
  const byNumber = b.number.localeCompare(a.number, 'en', { numeric: true });
  if (byNumber !== 0) return byNumber;
  const bySeries = b.series.localeCompare(a.series, 'en', { numeric: true });
  return bySeries !== 0 ? bySeries : b.id.localeCompare(a.id);
}

function allocateForeign(
  invoice: SaleInvoice,
  remainingBook: InstanceType<typeof Decimal>,
  due: InstanceType<typeof Decimal>,
): { foreignTotal: string | null; foreignAmountDue: string | null } {
  if (invoice.foreignTotal === null || invoice.foreignTotal === undefined) {
    return { foreignTotal: null, foreignAmountDue: null };
  }
  const foreign = money(invoice.foreignTotal);
  if (foreign.lessThanOrEqualTo(0)) return { foreignTotal: null, foreignAmountDue: null };
  const foreignTotal = canonical(foreign);
  const settledForeign = invoice.settledForeign ? money(invoice.settledForeign) : money(0);
  const remainingForeign = foreign.minus(settledForeign);
  if (remainingForeign.lessThanOrEqualTo(0)) return { foreignTotal, foreignAmountDue: null };
  // Exact remaining foreign amount owed when all remaining book VND of this invoice is still unpaid; partial VND receipts leave foreign due null.
  if (due.equals(remainingBook)) return { foreignTotal, foreignAmountDue: canonical(remainingForeign) };
  return { foreignTotal, foreignAmountDue: null };
}

// Lays the customer's 131 balance over its invoices, newest first, and dates each against today. A balance at or below zero (a credit,
// or nothing owed) leaves no invoice open.
export function allocateReceivable(invoices: readonly SaleInvoice[], balance: string, today: string, termsDays: number = PAYMENT_TERMS_DAYS): Receivable {
  let left = Decimal.max(new Decimal(balance), 0);
  const open: OpenInvoice[] = [];
  for (const invoice of [...invoices].sort(newestFirst)) {
    if (left.lessThanOrEqualTo(0)) break;
    const total = new Decimal(invoice.total);
    const settledBook = invoice.settledBookVnd ? new Decimal(invoice.settledBookVnd) : new Decimal(0);
    const remainingBook = total.minus(settledBook);
    if (remainingBook.lessThanOrEqualTo(0)) continue;
    const due = Decimal.min(remainingBook, left);
    left = left.minus(due);
    const dueDate = invoice.dueDate ?? addDays(invoice.date, termsDays);
    const { foreignTotal, foreignAmountDue } = allocateForeign(invoice, remainingBook, due);
    open.push({ ...invoice, amountDue: due.toFixed(), foreignTotal, foreignAmountDue, dueDate, daysOverdue: daysBetween(dueDate, today) });
  }
  return { open: open.reverse(), other: left.toFixed() };
}

export function overdueOf(receivable: Receivable): OpenInvoice[] {
  return receivable.open.filter((i) => i.daysOverdue >= 1);
}

// Invoices due today (daysOverdue === 0).
export function dueTodayOf(receivable: Receivable): OpenInvoice[] {
  return receivable.open.filter((i) => i.daysOverdue === 0);
}

// Invoices due within the next `preDueDays` days (-preDueDays <= daysOverdue <= -1).
export function preDueOf(receivable: Receivable, preDueDays: number = DEFAULT_PRE_DUE_DAYS): OpenInvoice[] {
  const window = Math.max(1, Math.min(14, Math.trunc(preDueDays)));
  return receivable.open.filter((i) => i.daysOverdue >= -window && i.daysOverdue <= -1);
}

// 3-stage precedence: overdue > due > pre_due_3d. Overdue debt is never masked by newer pre-due invoices.
export function stageOf(
  receivable: Receivable,
  options?: { preDueDays?: number; enablePreDue?: boolean; enableDueDay?: boolean },
): ReminderStage | null {
  if (overdueOf(receivable).length > 0) return 'overdue';
  if ((options?.enableDueDay ?? true) && dueTodayOf(receivable).length > 0) return 'due';
  if ((options?.enablePreDue ?? true) && preDueOf(receivable, options?.preDueDays ?? DEFAULT_PRE_DUE_DAYS).length > 0) {
    return 'pre_due_3d';
  }
  return null;
}

export function invoicesForStage(
  receivable: Receivable,
  stage: ReminderStage,
  preDueDays: number = DEFAULT_PRE_DUE_DAYS,
): OpenInvoice[] {
  if (stage === 'overdue') return overdueOf(receivable);
  if (stage === 'due') return dueTodayOf(receivable);
  return preDueOf(receivable, preDueDays);
}

export function totalOf(invoices: readonly { amountDue: string }[]): string {
  return invoices.reduce((sum, i) => sum.plus(i.amountDue), new Decimal(0)).toFixed();
}

// Overdue foreign amounts owed, grouped per invoice currency (excluding book currency) via decimal.js.
export function foreignTotalsOf(
  invoices: readonly Pick<OpenInvoice, 'currency' | 'foreignAmountDue'>[],
  bookCurrency: string,
): Array<{ currency: string; amountDue: string }> {
  const book = bookCurrency.trim().toUpperCase();
  const byCurrency = new Map<string, InstanceType<typeof Decimal>>();
  for (const invoice of invoices) {
    const currency = invoice.currency.trim().toUpperCase();
    if (currency === book || invoice.foreignAmountDue === null) continue;
    byCurrency.set(currency, (byCurrency.get(currency) ?? new Decimal(0)).plus(money(invoice.foreignAmountDue)));
  }
  return [...byCurrency.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([currency, amount]) => ({ currency, amountDue: canonical(amount) }));
}

// True only when every overdue invoice is in a foreign currency and has a computable non-zero foreign amount due.
export function allForeignAmountsOf(
  invoices: readonly Pick<OpenInvoice, 'currency' | 'foreignAmountDue'>[],
  bookCurrency: string,
): boolean {
  const book = bookCurrency.trim().toUpperCase();
  return invoices.length > 0 && invoices.every((i) => i.currency.trim().toUpperCase() !== book && i.foreignAmountDue !== null);
}

// The notice level of a customer: by the oldest of its overdue invoices. Null when none is overdue.
export function noticeLevel(overdue: readonly { daysOverdue: number }[]): NoticeLevel | null {
  if (overdue.length === 0) return null;
  const oldest = Math.max(...overdue.map((i) => i.daysOverdue));
  if (oldest >= NOTICE_LEVEL_FROM_DAYS[3]) return 3;
  return oldest >= NOTICE_LEVEL_FROM_DAYS[2] ? 2 : 1;
}

// The language of a reminder: English for non-VN localization packs or a customer whose invoices are all in a foreign currency, Vietnamese otherwise.
export function reminderLang(invoices: readonly { currency: string }[], localizationPack = 'vn'): ReminderLang {
  if (localizationPack.trim().toLowerCase() !== 'vn') return 'en';
  // Compared as the books' own check does (documents recorded before the currency rules may spell it in lower case).
  return invoices.length > 0 && invoices.every((i) => i.currency.trim().toUpperCase() !== 'VND') ? 'en' : 'vi';
}

export type ReminderPackInput =
  | string
  | {
      readonly localizationPack?: string | null | undefined;
      readonly localization_pack?: string | null | undefined;
    }
  | null
  | undefined;

// True when the org uses the Vietnam localization pack (or legacy unset default); false for Global packs (global, us_gaap, uk_gaap, ifrs_sme).
export function isVietnamReminderPack(localizationPack?: ReminderPackInput): boolean {
  if (localizationPack === null || localizationPack === undefined) return true;
  const raw =
    typeof localizationPack === 'string'
      ? localizationPack
      : (localizationPack.localizationPack ?? localizationPack.localization_pack ?? '');
  const normalized = raw.trim().toLowerCase();
  return normalized === '' || normalized === 'vn';
}

// Channels allowed for payment reminders by localization pack: Vietnam retains Email + Zalo OA; Global packs expose Email only (never Zalo OA).
export function availableReminderChannels(localizationPack?: ReminderPackInput): readonly ReminderChannel[] {
  return isVietnamReminderPack(localizationPack) ? ['email', 'zalo_oa'] : ['email'];
}

// True only when VN-only VietQR payment links/QR codes may be attached (Vietnam pack + VND book currency).
export function supportsVietQrReminder(localizationPack?: ReminderPackInput, bookCurrency?: string): boolean {
  if (!isVietnamReminderPack(localizationPack)) return false;
  if (!bookCurrency || bookCurrency.trim() === '') return true;
  return bookCurrency.trim().toUpperCase() === 'VND';
}

// Clamps a requested reminder channel to what the localization pack supports (Zalo OA falls back to email on Global packs).
export function normalizeReminderChannel(channel: ReminderChannel, localizationPack?: ReminderPackInput): ReminderChannel {
  const allowed = availableReminderChannels(localizationPack);
  return allowed.includes(channel) ? channel : 'email';
}

export const REMINDER_TONES = ['heads_up', 'gentle', 'firm', 'final', 'escalate'] as const;
export type ReminderTone = (typeof REMINDER_TONES)[number];

export interface BehaviorToneInput {
  daysOverdue?: number | undefined;
  oldestDaysOverdue?: number | undefined;
  invoicesOver30DaysCount?: number | undefined;
  weightedDaysNumerator?: string | undefined;
  totalOverdueExposure?: string | undefined;
  weightedAvgDaysOverdue?: string | undefined;
  chronicLatePayer?: boolean | undefined;
  collectionPaused?: boolean | undefined;
  stage?: ReminderStage | undefined;
}

export interface BehaviorToneGuidance {
  tone: ReminderTone;
  noticeLevel: NoticeLevel | null;
  escalateToHuman: boolean;
}

const BEHAVIOR_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;

function parsePositiveBehaviorDecimal(raw?: string): InstanceType<typeof Decimal> | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!BEHAVIOR_DECIMAL_RE.test(trimmed)) return null;
  const parsed = new Decimal(trimmed);
  return parsed.isFinite() && parsed.greaterThan(0) ? parsed : null;
}

// Deterministic behavior-aware tone helper: escalates chronic late payers and severely overdue accounts without altering VN notice levels.
export function behaviorAwareReminderTone(input: BehaviorToneInput): BehaviorToneGuidance {
  if (input.collectionPaused === true) {
    return { tone: 'heads_up', noticeLevel: null, escalateToHuman: false };
  }
  const rawDays = input.oldestDaysOverdue ?? input.daysOverdue ?? 0;
  const oldestDays = Number.isFinite(rawDays) ? Math.trunc(rawDays) : 0;
  const over30Count =
    input.invoicesOver30DaysCount !== undefined && Number.isFinite(input.invoicesOver30DaysCount)
      ? Math.max(0, Math.trunc(input.invoicesOver30DaysCount))
      : 0;
  // Prefer exact unrounded numerator / exposure when available so values like 44.95d stay consistent with priority tiering.
  const exactNumerator = parsePositiveBehaviorDecimal(input.weightedDaysNumerator);
  const exactExposure = parsePositiveBehaviorDecimal(input.totalOverdueExposure);
  const weightedDays =
    exactNumerator && exactExposure
      ? exactNumerator.dividedBy(exactExposure)
      : (parsePositiveBehaviorDecimal(input.weightedAvgDaysOverdue) ?? new Decimal(0));
  const isChronic = input.chronicLatePayer === true || over30Count >= 2 || oldestDays >= 60;

  if (oldestDays <= 0) {
    if (input.stage === 'due') {
      return { tone: 'gentle', noticeLevel: 1, escalateToHuman: false };
    }
    return { tone: 'heads_up', noticeLevel: null, escalateToHuman: false };
  }

  if (oldestDays >= 90 || (isChronic && weightedDays.greaterThanOrEqualTo(45))) {
    return { tone: 'escalate', noticeLevel: 3, escalateToHuman: true };
  }
  if (isChronic || oldestDays >= NOTICE_LEVEL_FROM_DAYS[3]) {
    return { tone: 'final', noticeLevel: 3, escalateToHuman: isChronic };
  }
  if (oldestDays >= NOTICE_LEVEL_FROM_DAYS[2]) {
    return { tone: 'firm', noticeLevel: 2, escalateToHuman: false };
  }
  return { tone: 'gentle', noticeLevel: 1, escalateToHuman: false };
}

// The words around the facts. Fixed text with no digit in it: the amounts, dates and numbers of a reminder come from the facts block
// the code builds, and the same rule (no digit, no link) is what a drafted text must meet to replace this one.
export interface ReminderWords {
  subject: string;
  greeting: string;
  lead: string;
  closing: string;
}

export function templateWords(input: {
  level?: NoticeLevel | null;
  stage?: ReminderStage;
  lang: ReminderLang;
  customer: string;
  org: string;
}): ReminderWords {
  const { lang, customer, org } = input;
  const stage: ReminderStage = input.stage ?? 'overdue';
  const level: NoticeLevel = input.level ?? 1;
  // A legal entity's name can be long: the subject is cut to the most a send accepts.
  const cut = (subject: string) => subject.slice(0, 200);
  const trimmedCustomer = customer.trim();
  const greeting =
    lang === 'en'
      ? trimmedCustomer
        ? `Dear ${trimmedCustomer},`
        : 'Dear Customer,'
      : trimmedCustomer
        ? `Kính gửi Quý khách ${trimmedCustomer},`
        : 'Kính gửi Quý khách,';
  if (stage === 'pre_due_3d') {
    if (lang === 'en') {
      return {
        subject: cut(`Friendly heads-up: upcoming invoice due soon from ${org}`),
        greeting,
        lead: `Thank you for your business with ${org}. This is a friendly heads-up that the invoices below will be due for payment soon. If you have already scheduled or completed payment, please disregard this message.`,
        closing: 'If anything above looks unclear, please reply to this message and we will check it with you. Thank you for your partnership.',
      };
    }
    return {
      subject: cut(`Nhắc nhẹ hóa đơn sắp đến hạn thanh toán, ${org}`),
      greeting,
      lead: `Cảm ơn Quý khách đã đồng hành cùng ${org}. Xin gửi lời nhắc nhẹ rằng các hóa đơn dưới đây sẽ sớm đến hạn thanh toán. Nếu Quý khách đã lên lịch hoặc hoàn tất thanh toán, xin vui lòng bỏ qua thông báo này.`,
      closing: 'Nếu cần đối chiếu thêm thông tin, Quý khách vui lòng phản hồi để chúng tôi hỗ trợ ngay. Trân trọng cảm ơn Quý khách.',
    };
  }
  if (stage === 'due') {
    if (lang === 'en') {
      return {
        subject: cut(`Payment due today: invoice reminder from ${org}`),
        greeting,
        lead: `Thank you for your business with ${org}. Our records show that the invoices below are due for payment today. If you have already sent payment, please disregard this message.`,
        closing: 'If anything above looks wrong, please reply to this message and we will check it with you. Thank you for your prompt attention.',
      };
    }
    return {
      subject: cut(`Nhắc thanh toán hóa đơn đến hạn hôm nay, ${org}`),
      greeting,
      lead: `Cảm ơn Quý khách đã đồng hành cùng ${org}. Theo ghi nhận của chúng tôi, các hóa đơn dưới đây đến hạn thanh toán trong hôm nay. Nếu Quý khách đã chuyển khoản, xin vui lòng bỏ qua thông báo này.`,
      closing: 'Nếu có điểm nào chưa khớp, Quý khách vui lòng phản hồi để chúng tôi cùng kiểm tra. Trân trọng cảm ơn Quý khách.',
    };
  }
  if (lang === 'en') {
    const lead = {
      1: `Thank you for your business. Our records show that the invoices below have reached their due date. If you have already paid them, please disregard this message.`,
      2: `This is our second reminder. Our records still show the invoices below as unpaid past their due date. If you have already paid them, please reply with the date of payment.`,
      3: `This is our final notice before we need to look at next steps together. The invoices below are well past their due date. Please arrange payment as soon as you can, or get in touch so we can agree on a plan.`,
    }[level];
    return {
      subject: cut({ 1: `Payment reminder from ${org}`, 2: `Second reminder: overdue invoices from ${org}`, 3: `Final notice: overdue invoices from ${org}` }[level]),
      greeting,
      lead,
      closing: 'If anything above looks wrong, please reply to this message and we will check it with you. Thank you for your prompt attention.',
    };
  }
  const lead = {
    1: `Cảm ơn Quý khách đã đồng hành cùng ${org}. Theo ghi nhận của chúng tôi, các hóa đơn dưới đây đã đến hạn thanh toán. Nếu Quý khách đã thanh toán, xin vui lòng bỏ qua thư này.`,
    2: `Đây là thư nhắc lần thứ hai. Theo ghi nhận của chúng tôi, các hóa đơn dưới đây vẫn chưa được thanh toán và đã quá hạn. Nếu Quý khách đã thanh toán, xin vui lòng phản hồi thư này kèm ngày thanh toán.`,
    3: `Đây là thông báo cuối cùng của chúng tôi trước khi hai bên cần bàn phương án tiếp theo. Các hóa đơn dưới đây đã quá hạn thanh toán từ lâu. Kính mong Quý khách sắp xếp thanh toán sớm nhất, hoặc liên hệ để chúng ta thống nhất lịch thanh toán.`,
  }[level];
  return {
    subject: cut({ 1: `Nhắc thanh toán hóa đơn đến hạn, ${org}`, 2: `Nhắc lần hai: hóa đơn quá hạn thanh toán, ${org}`, 3: `Thông báo cuối: hóa đơn quá hạn thanh toán, ${org}` }[level]),
    greeting,
    lead,
    closing: 'Nếu có điểm nào chưa khớp, Quý khách vui lòng phản hồi thư này để chúng tôi cùng kiểm tra. Trân trọng cảm ơn Quý khách.',
  };
}
