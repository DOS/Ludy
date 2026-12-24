// SPDX-License-Identifier: AGPL-3.0-only
// The quote as a bilingual A4 document (issues #2695, #11194, plan docs/plan/crm-quotes.md step Q3): the seller's letterhead, the title, the number, the dates,
// the buyer, the table of lines with the same amounts the screen shows, the totals, the notes and the terms, and a footer with the page number on every
// page. A long table goes on to further pages with its header row repeated.
//
// It draws what it is given and works out nothing about money: every amount is a string the quote already holds (the shared line-totals rule of
// @ludy/l10n-vn made them), formatted for the quote's locale and currency. The words come from the quote and the seller's and buyer's
// own records, never from a customer's message. The letterhead's logo (#2814) is drawn when the caller hands in one already read and checked by ./image.ts; the
// document itself reads no file.
import { createHash } from 'node:crypto';
import { CURRENCY_MINOR_UNITS, type LocalizationPack, type Quote, type QuoteLine } from '@ludy/kernel-contract';
import { writtenVatRate } from '@ludy/l10n-vn';
import { quoteFonts, type FontSet, type FontWeight } from './fonts.ts';
import type { PdfImage } from './image.ts';
import { A4_HEIGHT, A4_WIDTH, PdfDocument, type PdfPage, type Rgb } from './writer.ts';

export type QuotePdfLocale = 'vi' | 'en';

export interface QuoteParty {
  name: string;
  taxCode: string | null;
  address: string | null;
  phone: string | null;
  email: string | null;
}

export type QuoteDocumentRenderQuote = Pick<
  Quote,
  'number' | 'revision' | 'validUntil' | 'expired' | 'status' | 'lines' | 'subtotal' | 'vatAmount' | 'total' | 'notes' | 'terms' | 'currency'
> &
  Partial<Pick<Quote, 'promoCode' | 'promoDiscountAmount'>>;

export interface QuotePdfRenderInput {
  quote: QuoteDocumentRenderQuote;
  seller: QuoteParty & { bankNote: string | null };
  buyer: QuoteParty;
  issuedOn: string | null;
  // The letterhead's logo, already read and checked (./image.ts); none, or one that could not be read, leaves the page as it was.
  logo?: PdfImage | null;
  // Optional currency/locale overrides (defaults to quote.currency ?? 'VND' and localizationPack ?? 'vn').
  currency?: string | undefined;
  locale?: QuotePdfLocale | undefined;
  localizationPack?: LocalizationPack | undefined;
}

// What the document needs besides the quote. `issuedOn` is a day (YYYY-MM-DD), the quote's own and not today's, so the file does not change when it is
// made again; the seller and the buyer are whatever the caller resolved (the live records now, the buyer snapshot of a sent quote later).
export interface QuoteDocument {
  quote: Quote;
  seller: QuoteParty & { bankNote: string | null };
  buyer: QuoteParty;
  issuedOn: string | null;
  // The letterhead's logo, already read and checked (./image.ts); none, or one that could not be read, leaves the page as it was.
  logo?: PdfImage | null;
  currency?: string | undefined;
  locale?: QuotePdfLocale | undefined;
  localizationPack?: LocalizationPack | undefined;
}

const MARGIN = 40;
const WIDTH = A4_WIDTH - MARGIN * 2;
const TOP = A4_HEIGHT - MARGIN;
// Room kept at the foot of every page for the footer.
const BOTTOM = MARGIN + 28;
const INK: Rgb = [0.1, 0.1, 0.12];
const MUTED: Rgb = [0.4, 0.4, 0.45];
const RULE: Rgb = [0.78, 0.78, 0.82];
const HEADER_FILL: Rgb = [0.93, 0.93, 0.96];
const SIZE = 9;
const LEADING = 12;
const PADDING = 4;
// The box the logo fits in, in points.
const LOGO_MAX_WIDTH = 150;
const LOGO_MAX_HEIGHT = 54;

const MONTHS_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

const CURRENCY_NAMES: Readonly<Record<string, { vi: string; en: string }>> = {
  VND: { vi: 'đồng Việt Nam', en: 'Vietnamese Dong' },
  USD: { vi: 'đô la Mỹ', en: 'US Dollar' },
  EUR: { vi: 'Euro', en: 'Euro' },
  GBP: { vi: 'bảng Anh', en: 'British Pound' },
  SGD: { vi: 'đô la Singapore', en: 'Singapore Dollar' },
  AUD: { vi: 'đô la Úc', en: 'Australian Dollar' },
  CAD: { vi: 'đô la Canada', en: 'Canadian Dollar' },
  JPY: { vi: 'yên Nhật', en: 'Japanese Yen' },
  KRW: { vi: 'won Hàn Quốc', en: 'South Korean Won' },
  CNY: { vi: 'nhân dân tệ', en: 'Chinese Yuan' },
  THB: { vi: 'baht Thái', en: 'Thai Baht' },
  KWD: { vi: 'dinar Kuwait', en: 'Kuwaiti Dinar' },
  BHD: { vi: 'dinar Bahrain', en: 'Bahraini Dinar' },
  CLF: { vi: 'UF Chile', en: 'Chilean Unit of Account' },
};

// A number formatted for the target locale (Vietnamese: dot thousands, comma decimals; English: comma thousands, dot decimals),
// preserving at least `minDecimals` fraction digits and trimming any trailing zeros beyond `minDecimals` in linear time.
export function formatPdfNumber(value: string | null | undefined, locale: QuotePdfLocale, minDecimals = 0): string {
  if (value === null || value === undefined || value === '') return '';
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!match) return value;
  const thousandsSep = locale === 'en' ? ',' : '.';
  const decimalSep = locale === 'en' ? '.' : ',';
  // By hand, not with regular expressions that backtrack: a figure is short in practice, but the cost of this must not depend on what it is given.
  const digits = match[2] as string;
  let start = 0;
  while (start < digits.length - 1 && digits[start] === '0') start++;
  let whole = '';
  for (let end = digits.length; end > start; end -= 3) {
    whole = `${digits.slice(Math.max(start, end - 3), end)}${whole === '' ? '' : `${thousandsSep}${whole}`}`;
  }
  const decimals = match[3] ?? '';
  let last = decimals.length;
  while (last > minDecimals && decimals[last - 1] === '0') last--;
  let frac = decimals.slice(0, last);
  if (frac.length < minDecimals) frac = frac.padEnd(minDecimals, '0');
  return `${match[1]}${whole}${frac.length > 0 ? `${decimalSep}${frac}` : ''}`;
}

// A number as Vietnamese writes it: a dot between thousands, a comma before the decimals, no trailing zeros.
export function vnNumber(value: string | null | undefined): string {
  return formatPdfNumber(value, 'vi', 0);
}

// A day as dd/mm/yyyy.
export function vnDate(day: string | null | undefined): string {
  const match = day ? /^(\d{4})-(\d{2})-(\d{2})/.exec(day) : null;
  return match ? `${match[3]}/${match[2]}/${match[1]}` : '';
}

export function formatPdfDate(day: string | null | undefined, locale: QuotePdfLocale): string {
  if (locale === 'vi') return vnDate(day);
  const match = day ? /^(\d{4})-(\d{2})-(\d{2})/.exec(day) : null;
  if (!match) return '';
  const monthIndex = Number(match[2]) - 1;
  const month = MONTHS_EN[monthIndex];
  if (!month) return `${match[1]}-${match[2]}-${match[3]}`;
  return `${month} ${Number(match[3])}, ${match[1]}`;
}

const STATUS_LABELS_VI: Record<Quote['status'], string> = {
  draft: 'BẢN NHÁP, CHƯA GỬI',
  sent: '',
  accepted: 'KHÁCH ĐÃ CHẤP NHẬN',
  declined: 'KHÁCH ĐÃ TỪ CHỐI',
  superseded: 'ĐÃ CÓ BẢN SỬA ĐỔI MỚI HƠN',
};

const STATUS_LABELS_EN: Record<Quote['status'], string> = {
  draft: 'DRAFT, NOT SENT',
  sent: '',
  accepted: 'ACCEPTED',
  declined: 'DECLINED',
  superseded: 'SUPERSEDED',
};

interface RenderContext {
  currency: string;
  localizationPack: LocalizationPack;
  locale: QuotePdfLocale;
  moneyDecimals: number;
  showVat: boolean;
}

const ZERO_AMOUNT = /^0(?:\.0+)?$/;
const ZERO_OR_EXEMPT_VAT = new Set(['0%', 'KCT', 'KKKNT']);

function resolveContext(doc: QuotePdfRenderInput): RenderContext {
  const currency = (doc.currency ?? doc.quote.currency ?? 'VND').trim().toUpperCase() || 'VND';
  const localizationPack: LocalizationPack = doc.localizationPack ?? 'vn';
  const locale: QuotePdfLocale = doc.locale ?? (localizationPack === 'global' ? 'en' : 'vi');
  const moneyDecimals = CURRENCY_MINOR_UNITS[currency] ?? (currency === 'VND' ? 0 : 2);
  const showVat =
    localizationPack !== 'global' ||
    !ZERO_AMOUNT.test(doc.quote.vatAmount.trim()) ||
    doc.quote.lines.some((line) => {
      if (line.kind !== 'item') return false;
      if (!ZERO_AMOUNT.test(line.vatAmount.trim())) return true;
      const rate = (writtenVatRate(line.vatRate) ?? line.vatRate ?? '').trim().toUpperCase();
      return rate !== '' && !ZERO_OR_EXEMPT_VAT.has(rate);
    });
  return { currency, localizationPack, locale, moneyDecimals, showVat };
}

function currencyFooterLine(ctx: RenderContext): string {
  const names = CURRENCY_NAMES[ctx.currency];
  if (ctx.locale === 'en') {
    return names ? `Currency: ${names.en} (${ctx.currency})` : `Currency: ${ctx.currency}`;
  }
  return names ? `Đơn vị tiền tệ: ${names.vi} (${ctx.currency})` : `Đơn vị tiền tệ: ${ctx.currency}`;
}

// Greedy line breaking by measured width; a word longer than the line is cut where it must be. A line break in the text is kept.
export function wrap(fonts: FontSet, text: string, weight: FontWeight, size: number, width: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split(/\r\n|\r|\n/)) {
    let current = '';
    const flush = () => {
      if (current !== '') lines.push(current);
      current = '';
    };
    for (const word of paragraph.split(/[ \t]+/).filter((w) => w !== '')) {
      const joined = current === '' ? word : `${current} ${word}`;
      if (fonts.measure(joined, weight, size) <= width) {
        current = joined;
        continue;
      }
      flush();
      if (fonts.measure(word, weight, size) <= width) {
        current = word;
        continue;
      }
      for (const character of word) {
        if (current !== '' && fonts.measure(current + character, weight, size) > width) flush();
        current += character;
      }
    }
    if (current !== '') lines.push(current);
    else if (paragraph.trim() === '') lines.push('');
  }
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.length > 0 ? lines : [''];
}

interface Column {
  key: 'no' | 'description' | 'unit' | 'quantity' | 'price' | 'discount' | 'vat' | 'amount';
  label: string;
  width: number;
  align: 'left' | 'right' | 'center';
}

const FIXED_VI: Omit<Column, 'width'>[] = [
  { key: 'no', label: 'STT', align: 'center' },
  { key: 'description', label: 'Mô tả', align: 'left' },
  { key: 'unit', label: 'ĐVT', align: 'center' },
  { key: 'quantity', label: 'SL', align: 'right' },
  { key: 'price', label: 'Đơn giá', align: 'right' },
  { key: 'discount', label: 'CK %', align: 'right' },
  { key: 'vat', label: 'VAT', align: 'right' },
  { key: 'amount', label: 'Thành tiền', align: 'right' },
];

const FIXED_EN: Omit<Column, 'width'>[] = [
  { key: 'no', label: '#', align: 'center' },
  { key: 'description', label: 'Description', align: 'left' },
  { key: 'unit', label: 'Unit', align: 'center' },
  { key: 'quantity', label: 'Qty', align: 'right' },
  { key: 'price', label: 'Unit price', align: 'right' },
  { key: 'discount', label: 'Disc. %', align: 'right' },
  { key: 'vat', label: 'Tax', align: 'right' },
  { key: 'amount', label: 'Amount', align: 'right' },
];

// The narrowest each column but the description may be; a figure wider than that widens its column.
const NARROW: Record<string, number> = { no: 24, unit: 36, quantity: 44, price: 72, discount: 32, vat: 36, amount: 80 };
// The widest a unit column grows: a longer unit is broken over lines. The description keeps at least MIN_DESCRIPTION.
const UNIT_MAX = 56;
const MIN_DESCRIPTION = 120;
const MIN_SIZE = 6;

function activeColumns(ctx: RenderContext): Omit<Column, 'width'>[] {
  const base = ctx.locale === 'en' ? FIXED_EN : FIXED_VI;
  return ctx.showVat ? base : base.filter((column) => column.key !== 'vat');
}

// What a line puts in each column but the description (an item line only).
function values(line: QuoteLine, ctx: RenderContext): Record<Exclude<Column['key'], 'no' | 'description'>, string> {
  return {
    unit: line.unit ?? '',
    quantity: formatPdfNumber(line.quantity, ctx.locale, 0),
    price: formatPdfNumber(line.unitPrice, ctx.locale, ctx.moneyDecimals),
    discount: line.discountPercent !== '0' && !ZERO_AMOUNT.test(line.discountPercent.trim()) ? formatPdfNumber(line.discountPercent, ctx.locale, 0) : '',
    vat: writtenVatRate(line.vatRate) ?? line.vatRate ?? '',
    amount: formatPdfNumber(line.amount, ctx.locale, ctx.moneyDecimals),
  };
}

interface Layout {
  columns: Column[];
  // The size of the figures: the body size, smaller only when the figures of this quote would not fit otherwise.
  size: number;
}

// The columns for this quote: each figure column as wide as its widest figure (never narrower than NARROW), the unit column too up to UNIT_MAX, the
// description the rest. When the description would be left under MIN_DESCRIPTION the figures are written smaller, down to MIN_SIZE.
function layoutFor(fonts: FontSet, lines: readonly QuoteLine[], ctx: RenderContext): Layout {
  const columns = activeColumns(ctx);
  const items = lines.filter((l) => l.kind === 'item').map((line) => values(line, ctx));
  for (let size = SIZE; ; size -= 0.5) {
    const widths: Record<string, number> = {};
    for (const column of columns) {
      if (column.key === 'description') continue;
      widths[column.key] = NARROW[column.key] as number;
    }
    for (const column of columns) {
      if (column.key === 'description' || column.key === 'no') continue;
      const key = column.key;
      const head = fonts.measure(column.label, 'bold', SIZE) + PADDING * 2;
      const body = items.map((v) => fonts.measure(v[key], 'regular', size) + PADDING * 2);
      widths[key] = Math.max(widths[key] as number, head, ...body);
    }
    widths.unit = Math.min(widths.unit as number, UNIT_MAX);
    const others = Object.values(widths).reduce((a, b) => a + b, 0);
    if (WIDTH - others >= MIN_DESCRIPTION || size <= MIN_SIZE) {
      return { columns: columns.map((c) => ({ ...c, width: c.key === 'description' ? WIDTH - others : (widths[c.key] as number) })), size };
    }
  }
}

class Writer {
  readonly fonts: FontSet;
  readonly doc: PdfDocument;
  page!: PdfPage;
  y = TOP;

  constructor(fonts: FontSet, title: string, author: string) {
    this.fonts = fonts;
    this.doc = new PdfDocument(fonts, { title, author });
    this.newPage();
  }

  newPage(): void {
    this.page = this.doc.addPage();
    this.y = TOP;
  }

  // Start a new page when fewer than `height` points are left.
  room(height: number, onBreak?: () => void): void {
    if (this.y - height >= BOTTOM) return;
    this.newPage();
    onBreak?.();
  }

  text(x: number, text: string, weight: FontWeight = 'regular', size = SIZE, color: Rgb = INK): void {
    this.page.text(x, this.y - size, text, { weight, size, color });
  }

  right(xRight: number, y: number, text: string, weight: FontWeight, size: number, color: Rgb = INK): void {
    this.page.text(xRight - this.fonts.measure(text, weight, size), y, text, { weight, size, color });
  }

  // Wrapped lines from the current y, one leading each; breaks the page between lines.
  paragraph(text: string, options: { x?: number; width?: number; weight?: FontWeight; size?: number; color?: Rgb } = {}): void {
    const size = options.size ?? SIZE;
    const lines = wrap(this.fonts, text, options.weight ?? 'regular', size, options.width ?? WIDTH);
    for (const line of lines) {
      this.room(LEADING);
      if (line !== '') this.text(options.x ?? MARGIN, line, options.weight ?? 'regular', size, options.color ?? INK);
      this.y -= LEADING;
    }
  }
}

function partyLines(party: QuoteParty, ctx: RenderContext): string[] {
  const taxCode = party.taxCode?.trim() ? party.taxCode.trim() : null;
  if (ctx.locale === 'en') {
    return [
      taxCode ? `Tax ID: ${taxCode}` : '',
      party.address ? `Address: ${party.address}` : '',
      party.phone ? `Phone: ${party.phone}` : '',
      party.email ? `Email: ${party.email}` : '',
    ].filter((line) => line !== '');
  }
  return [
    taxCode ? `Mã số thuế: ${taxCode}` : '',
    party.address ? `Địa chỉ: ${party.address}` : '',
    party.phone ? `Điện thoại: ${party.phone}` : '',
    party.email ? `Email: ${party.email}` : '',
  ].filter((line) => line !== '');
}

function header(w: Writer, doc: QuotePdfRenderInput, ctx: RenderContext): void {
  const { quote, seller } = doc;
  const leftWidth = 300;
  const rightEdge = MARGIN + WIDTH;
  const start = w.y;
  // The logo at the top left, as large as the box allows with its own proportions (accounting for EXIF orientation); the seller follows under it.
  if (doc.logo) {
    const swapped = (doc.logo.orientation ?? 1) >= 5;
    const displayWidth = swapped ? doc.logo.height : doc.logo.width;
    const displayHeight = swapped ? doc.logo.width : doc.logo.height;
    const scale = Math.min(LOGO_MAX_WIDTH / displayWidth, LOGO_MAX_HEIGHT / displayHeight);
    const width = displayWidth * scale;
    const height = displayHeight * scale;
    w.page.image(doc.logo, MARGIN, w.y - height, width, height);
    w.y -= height + 8;
  }
  // The seller on the left.
  for (const line of wrap(w.fonts, seller.name, 'bold', 12, leftWidth)) {
    w.text(MARGIN, line, 'bold', 12);
    w.y -= 15;
  }
  for (const line of partyLines(seller, ctx)) {
    for (const part of wrap(w.fonts, line, 'regular', SIZE, leftWidth)) {
      w.text(MARGIN, part, 'regular', SIZE, MUTED);
      w.y -= LEADING;
    }
  }
  const leftEnd = w.y;
  // The title on the right.
  let y = start - 20;
  w.right(rightEdge, y, ctx.locale === 'en' ? 'QUOTE' : 'BÁO GIÁ', 'bold', 20);
  y -= 18;
  const number =
    ctx.locale === 'en'
      ? quote.number
        ? `No.: ${quote.number}${quote.revision > 1 ? ` (rev. ${quote.revision})` : ''}`
        : 'No.: (draft)'
      : quote.number
        ? `Số: ${quote.number}${quote.revision > 1 ? ` (bản sửa đổi ${quote.revision})` : ''}`
        : 'Số: (chưa có số)';
  w.right(rightEdge, y, number, 'bold', SIZE);
  y -= LEADING;
  if (doc.issuedOn) {
    const issuedLabel = ctx.locale === 'en' ? `Issue date: ${formatPdfDate(doc.issuedOn, 'en')}` : `Ngày lập: ${vnDate(doc.issuedOn)}`;
    w.right(rightEdge, y, issuedLabel, 'regular', SIZE);
    y -= LEADING;
  }
  const validLabel = ctx.locale === 'en' ? `Valid until: ${formatPdfDate(quote.validUntil, 'en')}` : `Có hiệu lực đến: ${vnDate(quote.validUntil)}`;
  w.right(rightEdge, y, validLabel, 'regular', SIZE);
  y -= LEADING;
  const status = quote.expired
    ? ctx.locale === 'en'
      ? 'EXPIRED'
      : 'ĐÃ HẾT HẠN'
    : (ctx.locale === 'en' ? STATUS_LABELS_EN : STATUS_LABELS_VI)[quote.status];
  if (status) {
    w.right(rightEdge, y, status, 'bold', SIZE, MUTED);
    y -= LEADING;
  }
  w.y = Math.min(leftEnd, y) - 6;
  w.page.line(MARGIN, w.y, MARGIN + WIDTH, w.y, { color: RULE });
  w.y -= 14;
}

function buyer(w: Writer, doc: QuotePdfRenderInput, ctx: RenderContext): void {
  w.text(MARGIN, ctx.locale === 'en' ? 'To:' : 'Kính gửi:', 'regular', SIZE, MUTED);
  w.y -= LEADING;
  for (const line of wrap(w.fonts, doc.buyer.name, 'bold', 11, WIDTH)) {
    w.text(MARGIN, line, 'bold', 11);
    w.y -= 14;
  }
  for (const line of partyLines(doc.buyer, ctx)) w.paragraph(line);
  w.y -= 8;
}

function tableHeader(w: Writer, layout: Layout): void {
  const height = LEADING + PADDING * 2;
  w.page.rect(MARGIN, w.y - height, WIDTH, height, { fill: HEADER_FILL });
  let x = MARGIN;
  for (const c of layout.columns) {
    cell(w, c, x, w.y - PADDING - SIZE, c.label, 'bold', SIZE);
    x += c.width;
  }
  w.y -= height;
}

function cell(w: Writer, column: Column, x: number, baseline: number, text: string, weight: FontWeight, size: number): void {
  const inner = column.width - PADDING * 2;
  const width = w.fonts.measure(text, weight, size);
  const at = column.align === 'right' ? x + column.width - PADDING - width : column.align === 'center' ? x + PADDING + (inner - width) / 2 : x + PADDING;
  w.page.text(at, baseline, text, { weight, size, color: INK });
}

function row(w: Writer, layout: Layout, line: QuoteLine, number: number | null, ctx: RenderContext): void {
  const [numberColumn, description, unitColumn] = layout.columns as [Column, Column, Column];
  const isText = line.kind === 'text';
  const optionalSuffix =
    ctx.locale === 'en'
      ? line.selected === false
        ? ' (Optional - Not selected)'
        : ' (Optional)'
      : line.selected === false
        ? ' (Tùy chọn - Không chọn)'
        : ' (Tùy chọn)';
  const label = !isText && line.optional ? `${line.description}${optionalSuffix}` : line.description;
  // A line of free text uses the whole width after the number; an item's description keeps its column, and a unit too long for its column is broken.
  const textWidth = isText ? WIDTH - numberColumn.width - PADDING * 2 : description.width - PADDING * 2;
  const wrapped = wrap(w.fonts, label, 'regular', SIZE, textWidth);
  const cells = isText ? undefined : values(line, ctx);
  const unitLines = cells ? wrap(w.fonts, cells.unit, 'regular', layout.size, unitColumn.width - PADDING * 2) : [];
  const height = Math.max(wrapped.length, unitLines.length) * LEADING + PADDING * 2;
  w.room(height, () => tableHeader(w, layout));
  const baseline = w.y - PADDING - SIZE;
  let x = MARGIN;
  for (const c of layout.columns) {
    if (c.key === 'no') {
      if (number !== null) cell(w, c, x, baseline, String(number), 'regular', SIZE);
    } else if (c.key === 'description') {
      const left = isText ? MARGIN + numberColumn.width + PADDING : x + PADDING;
      wrapped.forEach((part, i) => part !== '' && w.page.text(left, baseline - i * LEADING, part, { weight: 'regular', size: SIZE, color: INK }));
    } else if (cells && c.key === 'unit') {
      unitLines.forEach((part, i) => part !== '' && cell(w, c, x, baseline - i * LEADING, part, 'regular', layout.size));
    } else if (cells) {
      cell(w, c, x, baseline, cells[c.key], 'regular', layout.size);
    }
    x += c.width;
  }
  w.y -= height;
  w.page.line(MARGIN, w.y, MARGIN + WIDTH, w.y, { color: RULE, width: 0.3 });
}

function totals(w: Writer, quote: QuoteDocumentRenderQuote, ctx: RenderContext): void {
  const rates = new Set(
    quote.lines
      .filter((l) => l.kind === 'item' && l.selected !== false && l.vatRate !== null && !ZERO_AMOUNT.test(l.vatAmount.trim()))
      .map((l) => writtenVatRate(l.vatRate) ?? l.vatRate),
  );
  const vatLabel =
    ctx.locale === 'en'
      ? rates.size === 1
        ? `Tax (${[...rates][0]})`
        : 'Tax'
      : rates.size === 1
        ? `Thuế GTGT (${[...rates][0]})`
        : 'Thuế GTGT';
  const hasPromoDiscount =
    typeof quote.promoDiscountAmount === 'string' &&
    quote.promoDiscountAmount.trim() !== '' &&
    !ZERO_AMOUNT.test(quote.promoDiscountAmount.trim());
  const promoLabel =
    ctx.locale === 'en'
      ? quote.promoCode
        ? `Promo (${quote.promoCode})`
        : 'Promo discount'
      : quote.promoCode
        ? `Ưu đãi (${quote.promoCode})`
        : 'Giảm giá ưu đãi';
  const rows: Array<[string, string, FontWeight]> = [
    [ctx.locale === 'en' ? 'Subtotal' : 'Cộng tiền hàng', formatPdfNumber(quote.subtotal, ctx.locale, ctx.moneyDecimals), 'regular'],
    ...(ctx.showVat ? [[vatLabel, formatPdfNumber(quote.vatAmount, ctx.locale, ctx.moneyDecimals), 'regular'] as [string, string, FontWeight]] : []),
    ...(hasPromoDiscount
      ? [[promoLabel, `-${formatPdfNumber(quote.promoDiscountAmount as string, ctx.locale, ctx.moneyDecimals)}`, 'regular'] as [string, string, FontWeight]]
      : []),
    [ctx.locale === 'en' ? `Total (${ctx.currency})` : `Tổng cộng (${ctx.currency})`, formatPdfNumber(quote.total, ctx.locale, ctx.moneyDecimals), 'bold'],
  ];
  const edge = MARGIN + WIDTH - PADDING;
  // The labels end where the widest figure begins, so a long total never runs into its label.
  const widest = Math.max(...rows.map(([, value, weight]) => w.fonts.measure(value, weight, SIZE)));
  const labelEdge = edge - Math.max(100, widest + 14);
  w.room(rows.length * (LEADING + 2) + 16);
  w.y -= 8;
  for (const [label, value, weight] of rows) {
    if (weight === 'bold') w.page.line(labelEdge - 110, w.y + 2, MARGIN + WIDTH, w.y + 2, { color: RULE });
    const baseline = w.y - SIZE - 2;
    w.right(labelEdge, baseline, label, weight, SIZE);
    w.right(edge, baseline, value, weight, SIZE);
    w.y -= LEADING + 2;
  }
  w.y -= 10;
}

function section(w: Writer, title: string, text: string | null): void {
  if (text === null || text.trim() === '') return;
  w.room(LEADING * 3);
  w.text(MARGIN, title, 'bold', SIZE);
  w.y -= LEADING + 2;
  w.paragraph(text);
  w.y -= 8;
}

function footers(w: Writer, doc: QuotePdfRenderInput, ctx: RenderContext): void {
  const total = w.doc.pages.length;
  const docTitle = ctx.locale === 'en' ? 'Quote' : 'Báo giá';
  const label = `${doc.seller.name} · ${docTitle}${doc.quote.number ? ` ${doc.quote.number}` : ''}`;
  w.doc.pages.forEach((page, i) => {
    page.line(MARGIN, MARGIN + 14, MARGIN + WIDTH, MARGIN + 14, { color: RULE, width: 0.3 });
    const fit = wrap(w.fonts, label, 'regular', 8, WIDTH - 80)[0] ?? '';
    page.text(MARGIN, MARGIN, fit, { weight: 'regular', size: 8, color: MUTED });
    const text = ctx.locale === 'en' ? `Page ${i + 1}/${total}` : `Trang ${i + 1}/${total}`;
    page.text(MARGIN + WIDTH - w.fonts.measure(text, 'regular', 8), MARGIN, text, { weight: 'regular', size: 8, color: MUTED });
  });
}

// The document's bytes. The same input gives the same bytes.
export function renderQuotePdf(doc: QuotePdfRenderInput, fonts: FontSet = quoteFonts()): Uint8Array {
  const ctx = resolveContext(doc);
  const titlePrefix = ctx.locale === 'en' ? 'Quote' : 'Báo giá';
  const w = new Writer(fonts, `${titlePrefix}${doc.quote.number ? ` ${doc.quote.number}` : ''}`, doc.seller.name);
  header(w, doc, ctx);
  buyer(w, doc, ctx);
  w.text(MARGIN, currencyFooterLine(ctx), 'regular', 8, MUTED);
  w.y -= 14;
  const layout = layoutFor(fonts, doc.quote.lines, ctx);
  tableHeader(w, layout);
  let number = 0;
  for (const line of doc.quote.lines) {
    if (line.kind === 'item') number += 1;
    row(w, layout, line, line.kind === 'item' ? number : null, ctx);
  }
  totals(w, doc.quote, ctx);
  section(w, ctx.locale === 'en' ? 'Notes' : 'Ghi chú', doc.quote.notes);
  section(w, ctx.locale === 'en' ? 'Terms & Conditions' : 'Điều khoản và điều kiện', doc.quote.terms);
  section(w, ctx.locale === 'en' ? 'Payment Details' : 'Thông tin thanh toán', doc.seller.bankNote);
  footers(w, doc, ctx);
  return w.doc.toBytes();
}

// Canonical deterministic SHA-256 hex digest of a sent quote PDF rendered without a letterhead logo (#9292).
export function sentQuotePdfSha256(
  doc: Pick<QuotePdfRenderInput, 'quote' | 'seller' | 'buyer' | 'issuedOn' | 'currency' | 'locale' | 'localizationPack'>,
  fonts: FontSet = quoteFonts(),
): string {
  const bytes = renderQuotePdf(
    {
      quote: doc.quote,
      seller: doc.seller,
      buyer: doc.buyer,
      issuedOn: doc.issuedOn,
      currency: doc.currency,
      locale: doc.locale,
      localizationPack: doc.localizationPack,
      logo: null,
    },
    fonts,
  );
  return createHash('sha256').update(bytes).digest('hex');
}
