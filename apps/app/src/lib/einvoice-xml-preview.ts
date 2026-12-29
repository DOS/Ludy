// SPDX-License-Identifier: AGPL-3.0-only
// Pure, read-only ND123/TT78 Vietnam e-invoice XML preview parser for the Documents wide PeekSheet (#7941)
// and ND123 Purchase Discount & Return Adjustment detector (Wave 68d, Refs #8068).
// Uses browser DOMParser ('application/xml') and reads textContent only (no raw HTML injection).
import { money } from '@ludy/l10n-vn';

export interface EInvoiceXmlParty {
  name: string;
  taxCode: string;
  address: string;
  bankAccount?: string;
  bankName?: string;
}

export interface EInvoiceXmlLine {
  lineNo: string;
  description: string;
  unit: string;
  quantity: string;
  unitPrice: string;
  vatRate: string;
  amount: string;
  discountRate?: string;
  discountAmount?: string;
  vatAmount?: string;
  isTradeDiscount?: boolean;
}

export interface EInvoiceXmlVatBreakdownRow {
  vatRate: string;
  taxableAmount: string;
  vatAmount: string;
}

export interface EInvoiceXmlSignatureMeta {
  signingTime: string;
  signerName: string;
}

export interface EInvoiceXmlRelatedInvoice {
  kind: 'replacement' | 'adjustment';
  series: string;
  number: string;
  issueDate: string;
}

export interface EInvoiceXmlPreview {
  series: string;
  invoiceTitle?: string;
  formCode?: string;
  symbol?: string;
  number: string;
  issueDate: string;
  currency: string;
  paymentMethod?: string;
  taxAuthorityCode?: string;
  seller: EInvoiceXmlParty;
  buyer: EInvoiceXmlParty;
  lines: EInvoiceXmlLine[];
  vatBreakdown?: EInvoiceXmlVatBreakdownRow[];
  subtotal: string;
  vatAmount: string;
  tradeDiscountTotal?: string;
  total: string;
  totalInWords?: string;
  signature?: EInvoiceXmlSignatureMeta | null;
  relatedInvoice?: EInvoiceXmlRelatedInvoice | null;
  tradeDiscountLineCount?: number;
}

export type PreviewAdjustmentKind =
  | 'trade_discount'
  | 'return_decrease'
  | 'adjustment_decrease'
  | 'adjustment_increase'
  | 'replacement';

const DECIMAL_RE = /^-?\d+(\.\d+)?$/;
const RETURN_KEYWORDS = ['trả lại', 'tra lai', 'hàng trả', 'hang tra', 'hoàn trả', 'hoan tra', 'xuất trả', 'xuat tra'];
const DISCOUNT_KEYWORDS = ['chiết khấu', 'chiet khau', 'giảm giá', 'giam gia', 'cktm'];

function parsePreviewMoney(raw: string): ReturnType<typeof money> {
  const trimmed = raw.trim();
  if (!trimmed || !DECIMAL_RE.test(trimmed)) return money('0');
  return money(trimmed);
}

export function detectPreviewAdjustmentKind(preview: EInvoiceXmlPreview): PreviewAdjustmentKind | null {
  const relatedKind = preview.relatedInvoice?.kind ?? null;
  const tradeDiscountLineCount = preview.tradeDiscountLineCount ?? 0;

  if (relatedKind === 'replacement') return 'replacement';
  if (tradeDiscountLineCount > 0) return 'trade_discount';

  const sub = parsePreviewMoney(preview.subtotal);
  const vat = parsePreviewMoney(preview.vatAmount);
  const rawTotal = parsePreviewMoney(preview.total);
  const effectiveTotal = rawTotal.isZero() && (!sub.isZero() || !vat.isZero()) ? sub.plus(vat) : rawTotal;
  const combinedDesc = preview.lines.map((l) => l.description.toLowerCase()).join(' ');
  const hasReturnKeyword = RETURN_KEYWORDS.some((kw) => combinedDesc.includes(kw));
  const hasDiscountKeyword = DISCOUNT_KEYWORDS.some((kw) => combinedDesc.includes(kw));

  if (relatedKind === 'adjustment') {
    if (hasReturnKeyword) return 'return_decrease';
    if (hasDiscountKeyword && effectiveTotal.isNegative()) return 'trade_discount';
    if (effectiveTotal.isNegative() || sub.isNegative()) return 'adjustment_decrease';
    if (effectiveTotal.isPositive() || sub.isPositive()) return 'adjustment_increase';
    if (hasDiscountKeyword) return 'trade_discount';
    return 'adjustment_decrease';
  }

  if (effectiveTotal.isNegative() || sub.isNegative()) {
    if (hasReturnKeyword) return 'return_decrease';
    if (hasDiscountKeyword) return 'trade_discount';
    return 'adjustment_decrease';
  }

  return null;
}

function matchLocalName(el: Element, target: string): boolean {
  const raw = el.localName || el.tagName || '';
  const colon = raw.indexOf(':');
  return (colon >= 0 ? raw.slice(colon + 1) : raw) === target;
}

function elementsByLocalName(parent: Element | Document | null, localName: string): Element[] {
  if (!parent) return [];
  const all = parent.getElementsByTagName('*');
  const out: Element[] = [];
  for (let i = 0; i < all.length; i += 1) {
    const el = all[i];
    if (el && matchLocalName(el, localName)) out.push(el);
  }
  return out;
}

function textOf(parent: Element | Document | null, tag: string): string {
  if (!parent) return '';
  const el = elementsByLocalName(parent, tag)[0];
  return el?.textContent?.trim() ?? '';
}

function parseRelatedInvoice(scope: Element | Document): EInvoiceXmlRelatedInvoice | null {
  const relNode = elementsByLocalName(scope, 'TTHDLQuan')[0] ?? null;
  if (!relNode) return null;
  const tchDon = textOf(relNode, 'TCHDon');
  if (tchDon !== '1' && tchDon !== '2') return null;
  const formCode = textOf(relNode, 'KHMSHDCLQuan');
  const symbol = textOf(relNode, 'KHHDCLQuan');
  const series = `${formCode}${symbol}`;
  const number = textOf(relNode, 'SHDCLQuan');
  const issueDate = textOf(relNode, 'NLHDCLQuan');
  if (!number && !series) return null;
  return {
    kind: tchDon === '1' ? 'replacement' : 'adjustment',
    series,
    number,
    issueDate,
  };
}

export function isXmlInvoiceFile(fileMeta: { filename: string; contentType: string } | null | undefined): boolean {
  if (!fileMeta) return false;
  const mime = (fileMeta.contentType.split(';', 1)[0] ?? '').trim().toLowerCase();
  const fn = fileMeta.filename.trim().toLowerCase();
  if (mime === 'application/xml' || mime === 'text/xml') return true;
  return fn.endsWith('.xml');
}

function extractSignerName(rawSubject: string): string {
  const trimmed = rawSubject.trim();
  if (!trimmed) return '';
  const cnPart = trimmed
    .split(',')
    .map((part) => part.trim())
    .find((part) => part.toUpperCase().startsWith('CN='));
  return cnPart ? cnPart.slice(3).trim() : trimmed;
}

function parseSignatureMeta(scope: Element | Document): EInvoiceXmlSignatureMeta | null {
  const dscks = elementsByLocalName(scope, 'DSCKS')[0] ?? null;
  if (!dscks) return null;
  // Scope strictly to the seller's <NBan> signature block inside <DSCKS> so unrelated/spoofed nodes cannot populate it.
  const nBanSig = elementsByLocalName(dscks, 'NBan')[0] ?? null;
  if (!nBanSig) return null;
  const signingTime = textOf(nBanSig, 'SigningTime') || textOf(nBanSig, 'signingTime');
  const rawSubject = textOf(nBanSig, 'X509SubjectName') || textOf(nBanSig, 'SubjectName');
  const signerName = extractSignerName(rawSubject);
  if (!signingTime && !signerName) return null;
  return { signingTime, signerName };
}

function parseVatBreakdown(tToan: Element | null, scope: Element | Document): EInvoiceXmlVatBreakdownRow[] {
  const summaryRoot = elementsByLocalName(tToan, 'THTTLTSuat')[0] ?? elementsByLocalName(scope, 'THTTLTSuat')[0] ?? null;
  if (!summaryRoot) return [];
  const rows = elementsByLocalName(summaryRoot, 'LTSuat').slice(0, 20);
  return rows
    .map((row) => ({
      vatRate: textOf(row, 'TSuat'),
      taxableAmount: textOf(row, 'ThTien'),
      vatAmount: textOf(row, 'TThue'),
    }))
    .filter((row) => row.vatRate || row.taxableAmount || row.vatAmount);
}

export function parseEInvoiceXmlPreview(xml: string): EInvoiceXmlPreview | null {
  if (!xml.trim() || typeof DOMParser === 'undefined') return null;
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(xml, 'application/xml');
  } catch {
    return null;
  }
  if (doc.getElementsByTagName('parsererror').length > 0) return null;

  // Scope strictly to the single <HDon> subtree (namespace/prefix-aware via localName) and its <DLHDon> payload
  // so outer envelope nodes or <DSCKS><NBan> signature wrappers can never spoof displayed invoice or bank account data.
  const hDons = elementsByLocalName(doc, 'HDon');
  if (hDons.length > 1) return null;
  const hDonScope: Element | Document = hDons.length === 1 ? hDons[0]! : doc;
  const dlHDon: Element | Document = elementsByLocalName(hDonScope, 'DLHDon')[0] ?? hDonScope;

  const ttChung = elementsByLocalName(dlHDon, 'TTChung')[0] ?? null;
  const nBan = elementsByLocalName(dlHDon, 'NBan')[0] ?? null;
  const nMua = elementsByLocalName(dlHDon, 'NMua')[0] ?? null;
  const tToan = elementsByLocalName(dlHDon, 'TToan')[0] ?? null;
  const lineNodes = elementsByLocalName(dlHDon, 'HHDVu');

  if (!ttChung && !nBan && !nMua && lineNodes.length === 0) return null;

  const invoiceTitle = textOf(ttChung, 'THDon');
  const formCode = textOf(ttChung, 'KHMSHDon');
  const symbol = textOf(ttChung, 'KHHDon');
  const series = `${formCode}${symbol}`;
  const number = textOf(ttChung, 'SHDon');
  const issueDate = textOf(ttChung, 'NLap');
  const currency = textOf(ttChung, 'DVTTe') || 'VND';
  const paymentMethod = textOf(ttChung, 'HTTToan');
  const taxAuthorityCode =
    textOf(hDonScope, 'MCCQT') || textOf(ttChung, 'MCCQT');

  const boundedLines = lineNodes.slice(0, 100);
  let tradeDiscountLineCount = 0;
  const lines: EInvoiceXmlLine[] = boundedLines.map((node, idx) => {
    const isTradeDiscount = textOf(node, 'TChat') === '3';
    if (isTradeDiscount) tradeDiscountLineCount += 1;
    const discountRate = textOf(node, 'TLCKhau');
    const discountAmount = textOf(node, 'STCKhau');
    const vatAmount = textOf(node, 'TThue');
    return {
      lineNo: textOf(node, 'STT') || String(idx + 1),
      description: textOf(node, 'THHDVu'),
      unit: textOf(node, 'DVTinh'),
      quantity: textOf(node, 'SLuong'),
      unitPrice: textOf(node, 'DGia'),
      vatRate: textOf(node, 'TSuat'),
      amount: textOf(node, 'ThTien'),
      ...(discountRate ? { discountRate } : {}),
      ...(discountAmount ? { discountAmount } : {}),
      ...(vatAmount ? { vatAmount } : {}),
      ...(isTradeDiscount ? { isTradeDiscount: true } : {}),
    };
  });

  const vatBreakdown = parseVatBreakdown(tToan, dlHDon);
  const tradeDiscountTotal = textOf(tToan, 'TgTTCKTMai') || textOf(tToan, 'TTCKTMai');
  const totalInWords = textOf(tToan, 'TgTTTBChu');
  const signature = parseSignatureMeta(hDonScope);
  const relatedInvoice = parseRelatedInvoice(dlHDon);

  const sellerBankAccount = textOf(nBan, 'STKNHang');
  const sellerBankName = textOf(nBan, 'TNHang');
  const buyerBankAccount = textOf(nMua, 'STKNHang');
  const buyerBankName = textOf(nMua, 'TNHang');

  return {
    series,
    ...(invoiceTitle ? { invoiceTitle } : {}),
    ...(formCode ? { formCode } : {}),
    ...(symbol ? { symbol } : {}),
    number,
    issueDate,
    currency,
    ...(paymentMethod ? { paymentMethod } : {}),
    ...(taxAuthorityCode ? { taxAuthorityCode } : {}),
    seller: {
      name: textOf(nBan, 'Ten'),
      taxCode: textOf(nBan, 'MST'),
      address: textOf(nBan, 'DChi'),
      ...(sellerBankAccount ? { bankAccount: sellerBankAccount } : {}),
      ...(sellerBankName ? { bankName: sellerBankName } : {}),
    },
    buyer: {
      name: textOf(nMua, 'Ten') || textOf(nMua, 'HVTNMHang'),
      taxCode: textOf(nMua, 'MST'),
      address: textOf(nMua, 'DChi'),
      ...(buyerBankAccount ? { bankAccount: buyerBankAccount } : {}),
      ...(buyerBankName ? { bankName: buyerBankName } : {}),
    },
    lines,
    ...(vatBreakdown.length > 0 ? { vatBreakdown } : {}),
    subtotal: textOf(tToan, 'TgTCThue'),
    vatAmount: textOf(tToan, 'TgTThue'),
    ...(tradeDiscountTotal ? { tradeDiscountTotal } : {}),
    total: textOf(tToan, 'TgTTTBSo'),
    ...(totalInWords ? { totalInWords } : {}),
    signature,
    relatedInvoice,
    tradeDiscountLineCount,
  };
}
