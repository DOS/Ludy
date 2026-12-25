// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic search, sort, decimal.js filtered CIT exposure subtotal, and formula-safe UTF-8 BOM
// RFC 4180 CRLF auditor workpaper CSV for the CIT expense evidence checklist panel (#12881).
// Cell escaping, strict decimal parsing and the browser download are the audited Capitalization Guard helpers.
import type { CitEvidenceInvoiceRowContract } from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import {
  CAPITALIZATION_GUARD_CSV_UTF8_BOM,
  escapeCapitalizationCsvCell,
  formatCapitalizationCsvMoneyCell,
  normalizeCapitalizationSearchText,
  parseCapitalizationDecimal,
  sanitizeCapitalizationCsvFilename,
} from './capitalization-guard-csv.ts';

export const CIT_EVIDENCE_SORT_ORDERS = ['highestCitExposure', 'mostMissing', 'invoiceDate'] as const;
export type CitEvidenceSortOrder = (typeof CIT_EVIDENCE_SORT_ORDERS)[number];

type CitEvidenceItem = CitEvidenceInvoiceRowContract['items'][number];

const SAFE_MONTH_RE = /^\d{4}-\d{2}$/;
const EMBEDDED_UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** Display text the panel already shows; injected so search and CSV match the screen and never see raw ids. */
export interface CitEvidenceRowText {
  readonly invoiceRef: (invoice: CitEvidenceInvoiceRowContract) => string;
  readonly seller: (invoice: CitEvidenceInvoiceRowContract) => string;
  readonly itemLabel: (item: CitEvidenceItem) => string;
}

export interface CitEvidenceCsvLabels extends CitEvidenceRowText {
  readonly headers: {
    readonly invoiceDate: string;
    readonly invoiceRef: string;
    readonly seller: string;
    readonly sellerTaxCode: string;
    readonly category: string;
    readonly status: string;
    readonly missingItems: string;
    readonly uploadedCount: string;
    readonly requiredCount: string;
    readonly citExposure: string;
    readonly legalBasis: string;
  };
  readonly category: (category: CitEvidenceInvoiceRowContract['categories'][number]) => string;
  readonly status: (status: CitEvidenceInvoiceRowContract['status']) => string;
  /** State note for an item that is not on file but is already requested or received. */
  readonly itemState: (state: CitEvidenceItem['state']) => string;
  readonly legalBasis: (legalRefId: string, invoiceDate: string) => string;
  readonly filteredTotal: string;
  /** Set when the server hit any scan cap (invoices or evidence), so the file never reads as complete. */
  readonly truncatedWarning?: string | undefined;
}

/** Items the auditor still has to chase: everything that is not verified on file. */
export function outstandingCitEvidenceItems(
  invoice: Pick<CitEvidenceInvoiceRowContract, 'items'>,
): readonly CitEvidenceItem[] {
  return invoice.items.filter((item) => item.state !== 'uploaded');
}

/** Case- and Vietnamese-diacritic-insensitive search over seller, MST, invoice number and outstanding items. */
export function searchCitEvidenceInvoices(
  invoices: readonly CitEvidenceInvoiceRowContract[],
  query: string,
  text: CitEvidenceRowText,
): readonly CitEvidenceInvoiceRowContract[] {
  const tokens = normalizeCapitalizationSearchText(query).split(' ').filter(Boolean);
  if (tokens.length === 0) return invoices;
  return invoices.filter((invoice) => {
    const haystack = normalizeCapitalizationSearchText(
      [
        text.seller(invoice),
        invoice.sellerTaxCode ?? '',
        text.invoiceRef(invoice),
        ...outstandingCitEvidenceItems(invoice).map(text.itemLabel),
      ].join(' '),
    );
    return tokens.every((token) => haystack.includes(token));
  });
}

function exposureOf(invoice: Pick<CitEvidenceInvoiceRowContract, 'citExposure'>): DecimalValue {
  return parseCapitalizationDecimal(invoice.citExposure) ?? new Decimal(0);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Returns a sorted copy; every order ends on documentId so equal rows never swap between renders. */
export function sortCitEvidenceInvoices(
  invoices: readonly CitEvidenceInvoiceRowContract[],
  sortOrder: CitEvidenceSortOrder,
): readonly CitEvidenceInvoiceRowContract[] {
  return invoices
    .map((invoice) => ({
      invoice,
      exposure: exposureOf(invoice),
      outstanding: outstandingCitEvidenceItems(invoice).length,
    }))
    .sort((a, b) => {
      const byExposure = b.exposure.comparedTo(a.exposure);
      const byMissing =
        b.invoice.missingCount - a.invoice.missingCount || b.outstanding - a.outstanding;
      const byDate = compareText(b.invoice.invoiceDate, a.invoice.invoiceDate);
      const primary =
        sortOrder === 'highestCitExposure'
          ? byExposure || byMissing || byDate
          : sortOrder === 'mostMissing'
            ? byMissing || byExposure || byDate
            : byDate || byExposure || byMissing;
      return primary || compareText(a.invoice.documentId, b.invoice.documentId);
    })
    .map((row) => row.invoice);
}

/** Exact decimal.js CIT exposure subtotal of the given rows, as a plain decimal string. */
export function sumCitExposure(
  invoices: readonly Pick<CitEvidenceInvoiceRowContract, 'citExposure'>[],
): string {
  return invoices.reduce((sum, invoice) => sum.plus(exposureOf(invoice)), new Decimal(0)).toFixed();
}

function textCell(raw: string): string {
  return escapeCapitalizationCsvCell(raw.replace(EMBEDDED_UUID_RE, '').trim());
}

/** Builds the workpaper for exactly the rows given, in their order, closed by the filtered total row. */
export function buildCitEvidenceCsv(
  invoices: readonly CitEvidenceInvoiceRowContract[],
  labels: CitEvidenceCsvLabels,
): string {
  const { headers } = labels;
  const lines: string[] = [
    [
      headers.invoiceDate,
      headers.invoiceRef,
      headers.seller,
      headers.sellerTaxCode,
      headers.category,
      headers.status,
      headers.missingItems,
      headers.uploadedCount,
      headers.requiredCount,
      headers.citExposure,
      headers.legalBasis,
    ]
      .map(textCell)
      .join(','),
  ];

  let uploaded = 0;
  let required = 0;
  for (const invoice of invoices) {
    uploaded += invoice.uploadedCount;
    required += invoice.requiredCount;
    const missingItems = outstandingCitEvidenceItems(invoice).map((item) =>
      item.state === 'missing'
        ? labels.itemLabel(item)
        : `${labels.itemLabel(item)} [${labels.itemState(item.state)}]`,
    );
    const legalBasis = new Set(
      invoice.legalRefIds.map((id) => labels.legalBasis(id, invoice.invoiceDate)),
    );
    lines.push(
      [
        textCell(invoice.invoiceDate),
        textCell(labels.invoiceRef(invoice)),
        textCell(labels.seller(invoice)),
        textCell(invoice.sellerTaxCode ?? ''),
        textCell(invoice.categories.map(labels.category).join('; ')),
        textCell(labels.status(invoice.status)),
        textCell(missingItems.join('; ')),
        String(invoice.uploadedCount),
        String(invoice.requiredCount),
        formatCapitalizationCsvMoneyCell(invoice.citExposure, 0),
        textCell([...legalBasis].join('; ')),
      ].join(','),
    );
  }

  lines.push(
    [
      textCell(labels.filteredTotal),
      '',
      '',
      '',
      '',
      '',
      '',
      String(uploaded),
      String(required),
      formatCapitalizationCsvMoneyCell(sumCitExposure(invoices), 0),
      '',
    ].join(','),
  );
  if (labels.truncatedWarning) {
    lines.push([textCell(labels.truncatedWarning), ...Array<string>(10).fill('')].join(','));
  }

  return `${CAPITALIZATION_GUARD_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export function citEvidenceCsvFilename(options: {
  readonly slug: string;
  readonly month: string;
  /** The file holds only the rows a search or filter left. */
  readonly filtered: boolean;
  readonly partial: boolean;
}): string {
  const parts = [
    options.slug,
    'cit-evidence-workpaper',
    SAFE_MONTH_RE.test(options.month) ? options.month : '',
    options.filtered ? 'filtered' : '',
    options.partial ? 'partial' : '',
  ].filter(Boolean);
  return sanitizeCapitalizationCsvFilename(`${parts.join('-')}.csv`, 'cit-evidence-workpaper');
}
