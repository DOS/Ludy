// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic client-side Project Acceptance Minutes PDF 1.4 builder and ADR-0050 Finance search helpers
// for Ludy Du an -> Ludy eSign -> Ludy Ke toan handoff (#3812, docs/plan/esign.md Slice 3b).
// Produces a clean A4 PDF (automatically paginating across pages and before the Party A / Party B signature block)
// using built-in Type1 Helvetica (WinAnsi) with zero external parser/PDF libraries, plus deterministic
// {{signature, r1}} / {{date, r1}} / {{signature, r2}} tags for crove-extract pdf_inspect & pdf_seal.
import {
  PDF_PAGE_BOTTOM_Y,
  appendDualPartySignatureBlock,
  assembleSimplePdfBytes,
  createPdfLineComposer,
  sanitizePdfUserText,
  stripUnsafePdfControlChars,
  toPdfAsciiText,
  wrapPdfTextLines,
} from './pdf-builder.ts';

export {
  PDF_PAGE_BOTTOM_Y,
  assembleSimplePdfBytes,
  createPdfLineComposer,
  wrapPdfTextLines,
};

export interface ProjectAcceptancePdfInput {
  projectName: string;
  providerName: string;
  recipientName: string;
  recipientEmail?: string | null;
  acceptanceDate: string;
  deliverables: readonly string[];
  note?: string | null;
  milestoneName?: string | null;
  billableAmount?: string | null;
  billingCurrency?: string | null;
}

export interface SalesInvoiceHandoffSearch {
  description?: string;
  reference?: string;
  quantity?: string;
  unit?: string;
  unitPrice?: string;
  vatRate?: string;
  buyerName?: string;
  buyerTaxCode?: string;
  partyId?: string;
  sourceKind?: string;
  envelopeId?: string;
}

export const ACCEPTANCE_SEARCH_DESCRIPTION_MAX = 300;
export const ACCEPTANCE_SEARCH_REFERENCE_MAX = 120;
export const SALES_INVOICE_SEARCH_UNIT_MAX = 50;
export const SALES_INVOICE_SEARCH_BUYER_NAME_MAX = 400;
export const SALES_INVOICE_SEARCH_TAX_CODE_MAX = 20;
export const SALES_INVOICE_SEARCH_SOURCE_KIND_MAX = 40;
const SALES_INVOICE_SEARCH_VAT_RATES = new Set(['0%', '5%', '8%', '10%', 'KCT', 'KKKNT']);
const SALES_INVOICE_SEARCH_QUANTITY_RE = /^\d{1,12}(?:\.\d{1,4})?$/;
const SALES_INVOICE_SEARCH_PRICE_RE = /^\d+(?:\.\d{1,4})?$/;
const SALES_INVOICE_SEARCH_TAX_CODE_RE = /^[0-9]{10}(?:-[0-9]{3})?$/;
const SALES_INVOICE_SEARCH_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SALES_INVOICE_SEARCH_SOURCE_KIND_RE = /^[a-z][a-z0-9_]{0,39}$/;

function stripUnsafeSearchChars(raw: string): string {
  return stripUnsafePdfControlChars(raw);
}

function sliceCodePoints(value: string, maxPoints: number): string {
  if (value.length <= maxPoints) return value;
  const points = Array.from(value);
  return points.length <= maxPoints ? value : points.slice(0, maxPoints).join('').trimEnd();
}

/** Normalizes and validates a VAT rate search param, supporting standard codes and canonical KHAC:r% rates (0 < r <= 100). */
export function normalizeSalesInvoiceSearchVatRate(raw: string): string | undefined {
  const compact = raw.replace(/\s+/g, '').toUpperCase();
  if (SALES_INVOICE_SEARCH_VAT_RATES.has(compact)) return compact;
  const match = /^KHAC:(\d{1,3})(?:\.(\d{1,4}))?%?$/.exec(compact);
  if (!match?.[1]) return undefined;
  const intVal = Number(match[1]);
  const frac = (match[2] ?? '').replace(/0+$/, '');
  if ((intVal === 0 && frac === '') || intVal > 100 || (intVal === 100 && frac !== '')) {
    return undefined;
  }
  const canonical = frac ? `KHAC:${intVal}.${frac}%` : `KHAC:${intVal}%`;
  return canonical.length <= 20 ? canonical : undefined;
}

/** Validates URL search parameters arriving on /$slug/sales-invoices from an ADR-0050 browser handoff. */
export function parseSalesInvoiceHandoffSearch(search: Record<string, unknown>): SalesInvoiceHandoffSearch {
  const rawDescription = typeof search.description === 'string' ? stripUnsafeSearchChars(search.description) : '';
  const rawReference = typeof search.reference === 'string' ? stripUnsafeSearchChars(search.reference) : '';
  const rawQuantity = typeof search.quantity === 'string' ? stripUnsafeSearchChars(search.quantity) : '';
  const rawUnit = typeof search.unit === 'string' ? stripUnsafeSearchChars(search.unit) : '';
  const rawUnitPrice = typeof search.unitPrice === 'string' ? stripUnsafeSearchChars(search.unitPrice) : '';
  const rawVatRate = typeof search.vatRate === 'string' ? stripUnsafeSearchChars(search.vatRate) : '';
  const rawBuyerName = typeof search.buyerName === 'string' ? stripUnsafeSearchChars(search.buyerName) : '';
  const rawBuyerTaxCode = typeof search.buyerTaxCode === 'string' ? stripUnsafeSearchChars(search.buyerTaxCode) : '';
  const rawPartyId = typeof search.partyId === 'string' ? stripUnsafeSearchChars(search.partyId) : '';
  const rawSourceKind = typeof search.sourceKind === 'string' ? stripUnsafeSearchChars(search.sourceKind) : '';
  const rawEnvelopeId = typeof search.envelopeId === 'string' ? stripUnsafeSearchChars(search.envelopeId) : '';

  const description = rawDescription ? sliceCodePoints(rawDescription, ACCEPTANCE_SEARCH_DESCRIPTION_MAX) : undefined;
  const reference = rawReference ? sliceCodePoints(rawReference, ACCEPTANCE_SEARCH_REFERENCE_MAX) : undefined;
  const quantity =
    rawQuantity &&
    SALES_INVOICE_SEARCH_QUANTITY_RE.test(rawQuantity) &&
    !/^0+(?:\.0+)?$/.test(rawQuantity)
      ? rawQuantity
      : undefined;
  const unit = rawUnit ? sliceCodePoints(rawUnit, SALES_INVOICE_SEARCH_UNIT_MAX) : undefined;
  const unitPrice =
    rawUnitPrice &&
    SALES_INVOICE_SEARCH_PRICE_RE.test(rawUnitPrice) &&
    rawUnitPrice.length <= 21 &&
    !/^0+(?:\.0+)?$/.test(rawUnitPrice)
      ? rawUnitPrice
      : undefined;
  const vatRate = rawVatRate ? normalizeSalesInvoiceSearchVatRate(rawVatRate) : undefined;
  const buyerName = rawBuyerName ? sliceCodePoints(rawBuyerName, SALES_INVOICE_SEARCH_BUYER_NAME_MAX) : undefined;
  const buyerTaxCode =
    rawBuyerTaxCode &&
    rawBuyerTaxCode.length <= SALES_INVOICE_SEARCH_TAX_CODE_MAX &&
    SALES_INVOICE_SEARCH_TAX_CODE_RE.test(rawBuyerTaxCode)
      ? rawBuyerTaxCode
      : undefined;
  const partyId =
    rawPartyId && SALES_INVOICE_SEARCH_UUID_RE.test(rawPartyId)
      ? rawPartyId.toLowerCase()
      : undefined;
  const sourceKind =
    rawSourceKind &&
    rawSourceKind.length <= SALES_INVOICE_SEARCH_SOURCE_KIND_MAX &&
    SALES_INVOICE_SEARCH_SOURCE_KIND_RE.test(rawSourceKind)
      ? rawSourceKind
      : undefined;
  const envelopeId =
    rawEnvelopeId && SALES_INVOICE_SEARCH_UUID_RE.test(rawEnvelopeId)
      ? rawEnvelopeId.toLowerCase()
      : undefined;

  return {
    ...(description ? { description } : {}),
    ...(reference ? { reference } : {}),
    ...(quantity ? { quantity } : {}),
    ...(unit ? { unit } : {}),
    ...(unitPrice ? { unitPrice } : {}),
    ...(vatRate ? { vatRate } : {}),
    ...(buyerName ? { buyerName } : {}),
    ...(buyerTaxCode ? { buyerTaxCode } : {}),
    ...(partyId ? { partyId } : {}),
    ...(sourceKind ? { sourceKind } : {}),
    ...(envelopeId ? { envelopeId } : {}),
  };
}

/** Builds safe browser-carried URL search parameters linking unbilled project time to Ludy Ke toan (#8347, ADR-0050). */
export function buildSalesInvoiceTimeHandoffSearch(input: {
  description: string;
  reference: string;
  quantity?: string | null;
  unit?: string | null;
  unitPrice?: string | null;
  partyId?: string | null;
}): SalesInvoiceHandoffSearch {
  const candidate: Record<string, unknown> = {
    description: input.description,
    reference: input.reference,
    ...(input.quantity ? { quantity: input.quantity } : {}),
    ...(input.unit ? { unit: input.unit } : {}),
    ...(input.unitPrice ? { unitPrice: input.unitPrice } : {}),
    ...(input.partyId ? { partyId: input.partyId } : {}),
    sourceKind: 'projects_time',
  };
  return parseSalesInvoiceHandoffSearch(candidate);
}

/** Builds safe browser-carried URL search parameters linking a sealed contract envelope to Ludy Ke toan. */
export function buildSalesInvoiceEnvelopeSearch(input: {
  title: string;
  envelopeId: string;
  certificateCode?: string | null;
  depositMemoToken?: string | null;
  amount?: string | null;
  vatRate?: string | null;
  buyerName?: string | null;
  buyerTaxCode?: string | null;
  sourceKind?: string | null;
  descriptionOverride?: string | null;
}): SalesInvoiceHandoffSearch {
  const cleanCert = input.certificateCode ? stripUnsafeSearchChars(input.certificateCode) : '';
  const cleanMemo = input.depositMemoToken ? stripUnsafeSearchChars(input.depositMemoToken) : '';
  const fallbackRef = stripUnsafeSearchChars(input.envelopeId).slice(0, 8) || 'esign';
  const refParts = [cleanCert || fallbackRef, cleanMemo ? `Coc ${cleanMemo}` : ''].filter(Boolean);
  const reference = sliceCodePoints(refParts.join(' · '), ACCEPTANCE_SEARCH_REFERENCE_MAX);

  const cleanTitle = sliceCodePoints(stripUnsafeSearchChars(input.title) || 'Hop dong da ky', 220);
  const rawDesc = input.descriptionOverride?.trim()
    ? stripUnsafeSearchChars(input.descriptionOverride)
    : `Thanh toan theo hop dong: ${cleanTitle}`;
  const description = sliceCodePoints(rawDesc, ACCEPTANCE_SEARCH_DESCRIPTION_MAX);

  const candidate: Record<string, unknown> = {
    description,
    reference,
    ...(input.amount ? { unitPrice: input.amount } : {}),
    ...(input.vatRate ? { vatRate: input.vatRate } : {}),
    ...(input.buyerName ? { buyerName: input.buyerName } : {}),
    ...(input.buyerTaxCode ? { buyerTaxCode: input.buyerTaxCode } : {}),
    ...(input.sourceKind ? { sourceKind: input.sourceKind } : {}),
    ...(input.envelopeId ? { envelopeId: input.envelopeId } : {}),
  };
  return parseSalesInvoiceHandoffSearch(candidate);
}

/** Builds safe browser-carried URL search parameters linking a sealed acceptance envelope to Ludy Ke toan. */
export function buildSalesInvoiceAcceptanceSearch(input: {
  projectName: string;
  certificateCode?: string | null;
  envelopeId: string;
}): { description: string; reference: string } {
  const cleanCert = input.certificateCode ? stripUnsafeSearchChars(input.certificateCode) : '';
  const fallbackRef = stripUnsafeSearchChars(input.envelopeId).slice(0, 8) || 'esign';
  const reference = sliceCodePoints(cleanCert || fallbackRef, ACCEPTANCE_SEARCH_REFERENCE_MAX);
  const cleanProject = sliceCodePoints(stripUnsafeSearchChars(input.projectName) || 'Du an', 200);
  const description = sliceCodePoints(
    `Nghiệm thu bàn giao dự án: ${cleanProject}`,
    ACCEPTANCE_SEARCH_DESCRIPTION_MAX,
  );
  return { description, reference };
}

/** Composes the initial line 1 description for a prefilled sales e-invoice draft without persisting or issuing. */
export function formatSalesInvoicePrefillDescription(prefill: SalesInvoiceHandoffSearch): string {
  const desc = prefill.description?.trim() ?? '';
  const ref = prefill.reference?.trim() ?? '';
  if (desc && ref) {
    return desc.includes(ref) ? sliceCodePoints(desc, 500) : sliceCodePoints(`${desc} (${ref})`, 500);
  }
  return sliceCodePoints(desc || ref, 500);
}

export function buildProjectAcceptanceFilename(acceptanceDate: string, projectId: string): string {
  const safeDate = acceptanceDate.replace(/[^0-9-]/g, '') || 'acceptance';
  const suffix = projectId.replace(/[^A-Za-z0-9]/g, '').slice(0, 8) || 'proj';
  return `bien-ban-nghiem-thu-${safeDate}-${suffix}.pdf`;
}

export function toAcceptancePdfAsciiText(input: string): string {
  return toPdfAsciiText(input);
}

export function sanitizeAcceptancePdfUserText(raw: string, fallback = ''): string {
  return sanitizePdfUserText(raw, fallback);
}

export function buildProjectAcceptancePdfBytes(input: ProjectAcceptancePdfInput): Uint8Array {
  const composer = createPdfLineComposer();
  const { pages, addLine } = composer;

  addLine('CONG HOA XA HOI CHU NGHIA VIET NAM', { x: 185, size: 11, bold: true });
  addLine('Doc lap - Tu do - Hanh phuc', { x: 222, size: 10, gapAfter: 12 });
  addLine('BIEN BAN NGHIEM THU VA BAN GIAO DU AN', { x: 145, size: 13.5, bold: true });
  addLine('PROJECT ACCEPTANCE & HANDOVER MINUTES', { x: 158, size: 10.5, bold: true, gapAfter: 10 });

  const safeDate = sanitizeAcceptancePdfUserText(input.acceptanceDate, 'N/A');
  const safeProject = sanitizeAcceptancePdfUserText(input.projectName, 'Project');
  const safeProvider = sanitizeAcceptancePdfUserText(input.providerName, 'Provider');
  const safeRecipient = sanitizeAcceptancePdfUserText(input.recipientName, 'Client');
  const safeEmail = input.recipientEmail?.trim()
    ? sanitizeAcceptancePdfUserText(input.recipientEmail.trim())
    : '';
  const safeMilestone = input.milestoneName?.trim()
    ? sanitizeAcceptancePdfUserText(input.milestoneName.trim())
    : '';
  const safeBillableAmount = input.billableAmount?.trim()
    ? sanitizeAcceptancePdfUserText(input.billableAmount.trim())
    : '';
  const safeBillingCurrency = input.billingCurrency?.trim()
    ? sanitizeAcceptancePdfUserText(input.billingCurrency.trim())
    : 'VND';

  addLine(`Ngay lap / Acceptance date: ${safeDate}`, { gapAfter: 6 });

  addLine('1. THONG TIN DU AN VA CAC BEN (PROJECT & PARTIES)', { size: 11, bold: true, gapAfter: 2 });
  addLine(`Du an / Project: ${safeProject}`, { bold: true });
  if (safeMilestone) {
    addLine(`Cot moc nghiem thu / Milestone: ${safeMilestone}`, { bold: true });
  }
  if (safeBillableAmount) {
    addLine(`Gia tri nghiem thu / Billable value: ${safeBillableAmount} ${safeBillingCurrency}`);
  }
  addLine(`Ben giao (Ben A - Provider): ${safeProvider}`);
  addLine(`Ben nhan (Ben B - Client): ${safeRecipient}`);
  if (safeEmail) {
    addLine(`Email lien he Ben B / Client email: ${safeEmail}`);
  }
  composer.adjustY(-6);

  addLine('2. HANG MUC BAN GIAO VA NGHIEM THU (DELIVERABLES)', { size: 11, bold: true, gapAfter: 4 });
  const cleanDeliverables = input.deliverables
    .map((item) => sanitizeAcceptancePdfUserText(item.trim()))
    .filter((item) => item.length > 0);
  if (cleanDeliverables.length === 0) {
    addLine('1. Hoan thanh va ban giao cac hang muc theo thoa thuan du an.');
  } else {
    cleanDeliverables.forEach((item, idx) => {
      addLine(`${idx + 1}. ${item}`, { x: 58, maxChars: 80, gapAfter: 2 });
    });
  }

  const safeNote = input.note?.trim() ? sanitizeAcceptancePdfUserText(input.note.trim()) : '';
  if (safeNote) {
    composer.adjustY(-4);
    addLine('3. GHI CHU NGHIEM THU (ACCEPTANCE NOTES)', { size: 11, bold: true, gapAfter: 2 });
    addLine(safeNote, { maxChars: 82 });
  }

  composer.adjustY(-8);
  addLine(
    'Hai ben xac nhan cac hang muc tren da hoan thanh dung yeu cau va dong y nghiem thu ban giao.',
    { size: 9.5, gapAfter: 16 },
  );

  appendDualPartySignatureBlock(composer, {
    leftHeading: 'DAI DIEN BEN B (CLIENT)',
    leftSubtitle: '(Ky xac nhan nghiem thu / Sign below)',
    leftCaption: safeRecipient,
    rightHeading: 'DAI DIEN BEN A (PROVIDER)',
    rightSubtitle: '(Dai dien don vi ban giao / Authorized)',
    rightCaption: safeProvider,
  });

  return assembleSimplePdfBytes(pages);
}
