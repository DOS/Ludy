// SPDX-License-Identifier: AGPL-3.0-only
// Pure, read-only ND123/TT78 Vietnam e-invoice XML preview parser for the Documents wide PeekSheet (#7941).
// Uses browser DOMParser ('application/xml') and reads textContent only (never innerHTML).

export interface EInvoiceXmlParty {
  name: string;
  taxCode: string;
  address: string;
}

export interface EInvoiceXmlLine {
  lineNo: string;
  description: string;
  unit: string;
  quantity: string;
  unitPrice: string;
  vatRate: string;
  amount: string;
}

export interface EInvoiceXmlPreview {
  series: string;
  number: string;
  issueDate: string;
  currency: string;
  seller: EInvoiceXmlParty;
  buyer: EInvoiceXmlParty;
  lines: EInvoiceXmlLine[];
  subtotal: string;
  vatAmount: string;
  total: string;
}

function textOf(parent: Element | null, tag: string): string {
  if (!parent) return '';
  const el = parent.getElementsByTagName(tag)[0];
  return el?.textContent?.trim() ?? '';
}

export function isXmlInvoiceFile(fileMeta: { filename: string; contentType: string } | null | undefined): boolean {
  if (!fileMeta) return false;
  const ct = fileMeta.contentType.toLowerCase();
  const fn = fileMeta.filename.toLowerCase();
  return ct.includes('xml') || fn.endsWith('.xml');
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

  const ttChung = doc.getElementsByTagName('TTChung')[0] ?? null;
  const nBan = doc.getElementsByTagName('NBan')[0] ?? null;
  const nMua = doc.getElementsByTagName('NMua')[0] ?? null;
  const tToan = doc.getElementsByTagName('TToan')[0] ?? null;
  const lineNodes = [...doc.getElementsByTagName('HHDVu')];

  if (!ttChung && !nBan && !nMua && lineNodes.length === 0) return null;

  const formCode = textOf(ttChung, 'KHMSHDon');
  const symbol = textOf(ttChung, 'KHHDon');
  const series = `${formCode}${symbol}`;
  const number = textOf(ttChung, 'SHDon');
  const issueDate = textOf(ttChung, 'NLap');
  const currency = textOf(ttChung, 'DVTTe') || 'VND';

  const lines: EInvoiceXmlLine[] = lineNodes.slice(0, 100).map((node, idx) => ({
    lineNo: textOf(node, 'STT') || String(idx + 1),
    description: textOf(node, 'THHDVu'),
    unit: textOf(node, 'DVTinh'),
    quantity: textOf(node, 'SLuong'),
    unitPrice: textOf(node, 'DGia'),
    vatRate: textOf(node, 'TSuat'),
    amount: textOf(node, 'ThTien'),
  }));

  return {
    series,
    number,
    issueDate,
    currency,
    seller: {
      name: textOf(nBan, 'Ten'),
      taxCode: textOf(nBan, 'MST'),
      address: textOf(nBan, 'DChi'),
    },
    buyer: {
      name: textOf(nMua, 'Ten') || textOf(nMua, 'HVTNMHang'),
      taxCode: textOf(nMua, 'MST'),
      address: textOf(nMua, 'DChi'),
    },
    lines,
    subtotal: textOf(tToan, 'TgTCThue'),
    vatAmount: textOf(tToan, 'TgTThue'),
    total: textOf(tToan, 'TgTTTBSo'),
  };
}
