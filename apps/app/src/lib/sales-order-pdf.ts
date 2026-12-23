// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic pure-JS PDF 1.4 generator for CRM sales orders handed off to Ludy eSign (#5964 Slice 7c-1).
// Embeds standard {{signature, r1}} / {{date, r1}} / {{signature, r2}} anchor tags for auto-placement.
import type { SalesOrder } from '@ludy/kernel-contract';
import {
  assembleSimplePdfBytes,
  createPdfLineComposer,
  PDF_PAGE_BOTTOM_Y,
  sanitizeAcceptancePdfUserText,
  wrapPdfTextLines,
} from './project-acceptance-pdf.ts';

const SIGNATURE_COLUMN_MAX_CHARS = 36;

export function buildSalesOrderFilename(orderNumber: string, orderId: string): string {
  const safeNum = orderNumber.trim().replace(/[^A-Za-z0-9_.-]+/g, '-');
  const base = safeNum || `don-ban-${orderId.slice(0, 8)}`;
  return `${base}.pdf`;
}

export function buildSalesOrderPdfBytes(order: SalesOrder): Uint8Array {
  const composer = createPdfLineComposer();
  const { pages, startNewPage, addLine } = composer;

  const safeNumber = sanitizeAcceptancePdfUserText(order.number, order.id.slice(0, 8));
  const safeDate = sanitizeAcceptancePdfUserText(order.orderDate, 'N/A');
  const safeDealTitle = sanitizeAcceptancePdfUserText(order.dealTitle ?? '', 'Don ban');
  const safeBuyerName = sanitizeAcceptancePdfUserText(order.buyer?.name || order.buyerName, 'Khach hang');
  const safeBuyerTaxCode = order.buyer?.taxCode?.trim()
    ? sanitizeAcceptancePdfUserText(order.buyer.taxCode.trim())
    : '';
  const safeBuyerAddress = order.buyer?.address?.trim()
    ? sanitizeAcceptancePdfUserText(order.buyer.address.trim())
    : '';
  const safeBuyerEmail = order.buyer?.email?.trim()
    ? sanitizeAcceptancePdfUserText(order.buyer.email.trim())
    : '';

  addLine('DON DAT HANG / SALES ORDER', { x: 180, size: 14, bold: true, gapAfter: 6 });
  addLine(`So don hang / Order No.: ${safeNumber}`, { bold: true });
  addLine(`Ngay don hang / Order date: ${safeDate}`);
  addLine(`Co hoi / Deal: ${safeDealTitle}`, { gapAfter: 6 });

  addLine('1. THONG TIN KHACH HANG (BUYER)', { size: 11, bold: true, gapAfter: 2 });
  addLine(`Ten khach hang / Buyer: ${safeBuyerName}`, { bold: true });
  if (safeBuyerTaxCode) {
    addLine(`Ma so thue / Tax code: ${safeBuyerTaxCode}`);
  }
  if (safeBuyerAddress) {
    addLine(`Dia chi / Address: ${safeBuyerAddress}`);
  }
  if (safeBuyerEmail) {
    addLine(`Email: ${safeBuyerEmail}`);
  }
  composer.adjustY(-6);

  addLine('2. CHI TIET DON HANG (ORDER LINES)', { size: 11, bold: true, gapAfter: 4 });
  if (order.lines.length === 0) {
    addLine('1. Theo thoa thuan giua hai ben.');
  } else {
    order.lines.forEach((line, idx) => {
      const desc = sanitizeAcceptancePdfUserText(line.description, `Item ${idx + 1}`);
      if (line.kind === 'text') {
        addLine(`${idx + 1}. ${desc}`, { x: 58, maxChars: 80, gapAfter: 2 });
        return;
      }
      const unit = line.unit ? sanitizeAcceptancePdfUserText(line.unit) : '';
      const qty = line.quantity ? sanitizeAcceptancePdfUserText(line.quantity) : '1';
      const price = line.unitPrice ? sanitizeAcceptancePdfUserText(line.unitPrice) : '0';
      const amt = sanitizeAcceptancePdfUserText(line.amount, '0');
      const vat = line.vatRate ? sanitizeAcceptancePdfUserText(line.vatRate) : '';
      const qtyPart = unit ? `${qty} ${unit}` : qty;
      const vatPart = vat ? ` | VAT ${vat}` : '';
      addLine(`${idx + 1}. ${desc}`, { x: 58, bold: true, maxChars: 80 });
      addLine(`SL: ${qtyPart} | Don gia: ${price} VND | Thanh tien: ${amt} VND${vatPart}`, {
        x: 68,
        size: 9.5,
        maxChars: 78,
        gapAfter: 2,
      });
    });
  }

  composer.adjustY(-4);
  addLine('3. TONG THANH TOAN (TOTALS)', { size: 11, bold: true, gapAfter: 2 });
  addLine(`Tam tinh / Subtotal: ${sanitizeAcceptancePdfUserText(order.subtotal, '0')} ${order.currency}`);
  addLine(`Thue GTGT / VAT: ${sanitizeAcceptancePdfUserText(order.vatAmount, '0')} ${order.currency}`);
  addLine(`Tong cong / Total: ${sanitizeAcceptancePdfUserText(order.total, '0')} ${order.currency}`, {
    bold: true,
    gapAfter: 14,
  });

  const buyerSigLines = wrapPdfTextLines(safeBuyerName, SIGNATURE_COLUMN_MAX_CHARS);
  const requiredSigHeight = 110 + buyerSigLines.length * 13;

  if (composer.getY() - 10 - requiredSigHeight < PDF_PAGE_BOTTOM_Y) {
    startNewPage();
  }
  const currentPage = composer.getCurrentPage();
  const sigTopY = composer.getY() - 10;

  currentPage.push({ x: 72, y: sigTopY, size: 10.5, bold: true, text: 'DAI DIEN KHACH HANG (BUYER)' });
  currentPage.push({ x: 72, y: sigTopY - 14, size: 9, text: '(Ky xac nhan / Sign below)' });
  currentPage.push({ x: 72, y: sigTopY - 52, size: 9, text: '{{signature, r1}}' });
  currentPage.push({ x: 72, y: sigTopY - 82, size: 8.5, text: '{{date, r1}}' });
  buyerSigLines.forEach((line, idx) => {
    currentPage.push({ x: 72, y: sigTopY - 104 - idx * 13, size: 9.5, text: line });
  });

  currentPage.push({ x: 335, y: sigTopY, size: 10.5, bold: true, text: 'DAI DIEN BEN BAN (SELLER)' });
  currentPage.push({ x: 335, y: sigTopY - 14, size: 9, text: '(Dai dien don vi ban / Authorized)' });
  currentPage.push({ x: 335, y: sigTopY - 52, size: 9, text: '{{signature, r2}}' });

  return assembleSimplePdfBytes(pages);
}
