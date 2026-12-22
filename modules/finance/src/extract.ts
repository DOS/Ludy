// Worker job: read a received file, extract the invoice, run deterministic checks and raise a proposal.
// Files are parsed in crove-extract (plan §7.6, External-tenant gate T12); its answer is untrusted, validated
// against @ludy/extract-contract by the client and checked again here before it becomes a proposal.
import { sql } from 'kysely';
import { z } from 'zod';
import type { ExtractClient, ExtractFailure } from '@ludy/extract-contract';
import type { UsageMetric } from '@ludy/db';
import { PARTY_BANK_ACCOUNT_MAX, zId, zLocalDate, zPurchaseProposal, zRelatedInvoiceRef, type DocumentDirection, type PurchaseProposal, type RelatedInvoiceRef } from '@ludy/kernel-contract';
import { uploaderEntity, type UsageReserveResult } from '@ludy/kernel';
import { defineQuery, readVerified, sha256Hex, type BlobStore, type QueryContext, type Runtime } from '@ludy/kernel-runtime';
import { AiBudgetExhaustedError, AiNotConfiguredError, AmountFormatError, aiCost, withAiScope, type AiMeter, type InvoiceReader } from '@ludy/agent';
import { journalMemo } from './memo.ts';
import { orgBookCurrency } from './book-currency.ts';
import { BOOK_CURRENCY, convertInvoice, type ForeignAmounts } from './domain/foreign-currency.ts';

// A decimal string a lookup is given to compare amounts with (#2320): the money helpers parse it, so it is refused here when it is not one.
const zAmount = z.string().regex(/^-?\d{1,20}(\.\d{1,6})?$/);
import { isOwnTaxCode, loadOwnTaxCodes, ownTaxCodeForEntity, readSeller } from './own-tax-code.ts';
import { findPartyByName } from './parties.ts';
import { fallbackPartyName, invoiceJournal } from './record.ts';
import { accountFor, isInternationalRegime } from './domain/account-map.ts';
import { chartAccounts } from './accounts.ts';
import { rulesForSuggestion } from './categorization.ts';
import { HISTORY_WINDOW, anomalyChecks, isPositiveAmount, type VendorHistory } from './domain/anomaly.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { booksOn, isTt133Books } from './books.ts';
import { rulesForBooks } from './purchase-regime.ts';
import {
  bookableLines,
  classificationCheck,
  bookableSaleLines,
  checkInvoice,
  invoiceExchangeRate,
  lineContribution,
  looksLikeEInvoiceXml,
  money,
  parseTaxCode,
  readLookupHints,
  roundInvoiceToBookCurrency,
  type InvoiceCheck,
  type LearnedRule,
  type ParsedInvoice,
} from '@ludy/l10n-vn';

// The file to read and whether this run should happen: `version` names a pending re-extraction (issue #40), which
// runs only while that version is still pending; without it, the first extraction runs only if the file has none.
export const fileForExtraction = defineQuery({
  name: 'finance.extraction.file',
  input: z.object({ fileId: zId, version: z.number().int().positive().optional() }),
  access: 'system',
  handler: async (ctx, input) => {
    const file = await ctx.trx
      .selectFrom('ludy_kernel.file')
      .select(['id', 'filename', 'content_type', 'storage_key', 'generation', 'sha256', 'upload_entity_id', 'original_deleted_at', 'created_by'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.fileId)
      .executeTakeFirst();
    // The original of a decided marketplace report was deleted (#2516, ADR-0045 point 8). On a versioned bucket the recorded version may still be readable, so no reader is told the file exists:
    // the extraction, order, income and bank statement readers all end here, as for a file that is not there.
    if (file?.original_deleted_at) return null;
    let query = ctx.trx
      .selectFrom('ludy_kernel.extraction')
      .select(['status', 'legal_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('file_id', '=', input.fileId);
    if (input.version !== undefined) query = query.where('version', '=', input.version);
    const extraction = await query.limit(1).executeTakeFirst();
    const due = input.version === undefined ? !extraction : extraction?.status === 'pending';
    // "Dừng AI" (#886): a kill switch engaged for the org, or for the finance module, stops the AI reads of PDFs and
    // images; e-invoice XML is parsed without AI and goes on.
    const stopped = await ctx.trx
      .selectFrom('ludy_kernel.kill_switch')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('released_at', 'is', null)
      .where((eb) => eb.or([eb('scope', '=', 'org'), eb.and([eb('scope', '=', 'module'), eb('target', '=', 'finance')])]))
      .limit(1)
      .executeTakeFirst();
    // And the operator's switch for every org (#886).
    const { rows: global } = await sql<{ on: boolean }>`SELECT ludy_kernel.global_kill_switch_on('ai') AS on`.execute(ctx.trx);
    // Waiting for the org's AI budget of the month (#2382): a deferral of the file that is not due yet, so a read that finds the
    // budget still spent adds nothing to the file's history.
    const waiting = await ctx.trx
      .selectFrom('ludy_kernel.usage_deferral')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('subject_type', '=', 'file')
      .where('subject_id', '=', input.fileId)
      .where('metric', '=', 'ai_budget')
      .where(sql<boolean>`retry_at > pg_catalog.now()`)
      .limit(1)
      .executeTakeFirst();
    // The legal entity the reading is made in (#2502): the one a re-reading was asked for, else the one the upload named, else
    // the uploader's own when that member is limited to entities, as kernel.extraction.record puts the proposal (#2423: the
    // lookup's history must come from the entity the proposal lands in); none, the org's default.
    const { upload_entity_id: uploadEntity, original_deleted_at: _deleted, created_by: uploader, ...fileRow } = file ?? { upload_entity_id: null, original_deleted_at: null, created_by: null };
    const entity = extraction?.legal_entity_id ?? uploadEntity ?? (file ? await uploaderEntity(ctx, uploader) : null);
    return file ? { ...fileRow, legalEntityId: entity ?? null, hasExtraction: Boolean(extraction), due, aiStopped: Boolean(stopped) || global[0]?.on === true, waitingAiBudget: Boolean(waiting) } : null;
  },
});

export interface InvoiceLookup {
  // 'sale' when the seller is the legal entity the invoice is read in or one of its branches (its tax code, which is ludy_kernel.tenant.tax_code for the default entity,
  // #313, #686), or another entity of the org that the buyer is not (#2502: a sale that is booked in the issuing entity's books, refused in this one).
  direction: DocumentDirection;
  // The own tax code of the legal entity the invoice is read in (#899); null when neither the entity nor the org has one.
  ownTaxCode?: string | null;
  // The books regime the document is posted under on the invoice's issue date ('tt133', 'tt99'); set only when the issue date was asked for: for a sale always (#3712 slice 4), for a purchase only when it is not TT133 (#1403).
  regime?: string;
  // The version of that regime's chart on the issue date, carried with the regime (#1403).
  chartVersion?: string;
  vendorDefault: string | null;
  // The learned account rules of the vendor/customer and of every vendor/customer (#1399, #1452).
  learnedRules?: LearnedRule[];
  duplicateDocumentId: string | null;
  duplicateProposalId: string | null;
  // The duplicate proposal is pending and was read from a PDF or a photo (#2269): an original (XML) of the same invoice
  // takes its place instead of being flagged as its duplicate.
  duplicateProposalUpgradable?: boolean;
  // The duplicate proposal was read from a PDF or a photo and is already executed, and is the one match (#2320): an original
  // (XML) of the same invoice is attached to it as evidence instead of being flagged. attachDiffers: the original's subtotal,
  // VAT or total are not the posted document's, which the Inbox shows as a warning for a person (the entry is never changed).
  duplicateProposalAttachable?: boolean;
  attachDiffers?: boolean;
  // The document in force of the invoice a replacement or an adjustment corrects (#916), or null.
  relatedDocumentId: string | null;
  // What the books remember of the vendor of a purchase, for the anomaly flags (#2380); null for a sale, for a vendor not
  // in the books yet, or when withHistory is false (#2427).
  history?: VendorHistory | null;
  // The organization's book currency (ludy_kernel.tenant.base_currency); defaults to 'VND' when omitted by mock lookups.
  bookCurrency?: string;
}

// The invoices of the vendor's history the anomaly rules read.
const HISTORY_DOCUMENTS = HISTORY_WINDOW;

// The check a duplicate invoice carries: from the lookup before the record, or from the record's own (#2137).
const DUPLICATE_CHECK: Readonly<InvoiceCheck> = Object.freeze({ id: 'duplicate', status: 'fail', code: 'duplicate.found', message: 'Hóa đơn này đã có trong Inbox hoặc đã ghi sổ' });

// What the books of ONE legal entity remember of a vendor (#2380): the positive totals of its last HISTORY_DOCUMENTS
// non-correction invoices in force (#2425), and the line unit prices and bank accounts of its last HISTORY_DOCUMENTS
// invoices in force, newest first, without the invoice being read (a re-reading of it is not its own history). The bank
// accounts are those its earlier proposals carried, from an XML or a PDF read but not a photo (#2426). Only the
// documents of the entity the invoice is read in count (#2423): the lookup runs as the system, so nothing else narrows
// it, and a flag's sentence shows the median, the prices and the tail of an account, which must not come from another
// entity's books (a member limited to one entity sees the flags of its proposals).
async function vendorHistory(ctx: QueryContext, partyId: string, legalEntityId: string, current: { series: string; number: string }): Promise<VendorHistory | null> {
  const historyDocs = (normalOnly: boolean) => {
    const query = ctx.trx
      .selectFrom('ludy_finance.purchase_document as d')
      .where('d.org_id', '=', ctx.orgId)
      .where('d.legal_entity_id', '=', legalEntityId)
      .where('d.party_id', '=', partyId)
      .where('d.direction', '=', 'purchase')
      .where((eb) => eb.not(eb.and([eb('d.invoice_series', '=', current.series), eb('d.invoice_number', '=', current.number)])))
      .where(({ not, exists, selectFrom }) =>
        not(exists(selectFrom('ludy_finance.purchase_document_void as v').select('v.document_id').whereRef('v.org_id', '=', 'd.org_id').whereRef('v.document_id', '=', 'd.id'))),
      )
      .orderBy('d.invoice_date', 'desc')
      .orderBy('d.id', 'desc')
      .limit(HISTORY_DOCUMENTS);
    return normalOnly ? query.where('d.correction_kind', 'is', null).where(sql<boolean>`d.total::numeric > 0`) : query;
  };
  const documents = await historyDocs(false).select(['d.id', 'd.total', 'd.proposal_id', 'd.correction_kind']).execute();
  if (documents.length === 0) return null;
  // Adjustments, replacements, and non-positive invoices (such as standalone credit notes or zero-total documents) are
  // excluded from baseline totals (#2425). Only re-query when excluded rows filled part of the window and may have
  // pushed older positive non-correction invoices past it.
  const isBaselineTotalDoc = (d: { correction_kind: string | null; total: string }) => d.correction_kind === null && isPositiveAmount(d.total);
  const totals =
    documents.length === HISTORY_DOCUMENTS && documents.some((d) => !isBaselineTotalDoc(d))
      ? (await historyDocs(true).select('d.total').execute()).map((d) => d.total)
      : documents.flatMap((d) => (isBaselineTotalDoc(d) ? [d.total] : []));
  const order = new Map(documents.map((d, i) => [d.id, i]));
  const lines = await ctx.trx
    .selectFrom('ludy_finance.purchase_line as l')
    .select(['l.document_id', 'l.line_no', 'l.description', 'l.unit_price'])
    .where('l.org_id', '=', ctx.orgId)
    .where('l.document_id', 'in', documents.map((d) => d.id))
    .execute();
  lines.sort((a, b) => (order.get(a.document_id) ?? 0) - (order.get(b.document_id) ?? 0) || a.line_no - b.line_no);
  const proposalIds = documents.flatMap((d) => (d.proposal_id ? [d.proposal_id] : []));
  const accounts =
    proposalIds.length === 0
      ? []
      : await ctx.trx
          .selectFrom('ludy_kernel.proposal')
          // An account a photo gave is left out: nothing in the document confirms the model read it right (one read from a PDF was checked against its text, one from an XML was printed by the seller's software).
          .select(['id', sql<string | null>`CASE WHEN payload ->> 'extractionMethod' IN ('einvoice_xml', 'pdf_text_ai') THEN payload #>> '{seller,bankAccount}' END`.as('account')])
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', proposalIds)
          .execute();
  const byProposal = new Map(accounts.map((a) => [a.id, a.account]));
  return {
    totals,
    prices: lines.map((l) => ({ documentId: l.document_id, description: l.description, unitPrice: l.unit_price })),
    bankAccounts: documents.flatMap((d) => {
      const account = d.proposal_id ? byProposal.get(d.proposal_id) : null;
      return account ? [account] : [];
    }),
  };
}

export const purchaseLookup = defineQuery({
  name: 'finance.extraction.lookup',
  // fileId: the file being read. Its own proposals are not duplicates of it (a re-extraction revises them).
  input: z.object({
    fileId: zId,
    sellerTaxCode: z.string().nullable(),
    sellerName: z.string(),
    series: z.string(),
    number: z.string(),
    // The invoice a replacement or an adjustment names (#916).
    related: z.object({ series: z.string(), number: z.string() }).nullable().default(null),
    // The legal entity the invoice is read in (#1280, #2502): its learned rules apply, and the invoice is a sale or a purchase of its books; omitted, the org's default entity.
    legalEntityId: zId.optional(),
    // The buyer's tax code and name, to tell a purchase from another entity of the org (an invoice between two entities is a purchase in the buyer's books) and to resolve a sale's customer rules (#1452).
    buyerTaxCode: z.string().nullable().default(null),
    buyerName: z.string().optional(),
    // The invoice's issue date, to read the books regime the sale is posted under (#3712 slice 4); omitted, no regime is named.
    issueDate: zLocalDate.optional(),
    // The amounts of the reading being recorded (an original, #2320), to tell whether they are the posted document's: in
    // the invoice's own currency when it is not VND (each side converts at its own rate, so the dong amounts may differ
    // while the invoice is the same), else the amounts booked.
    totals: z.object({ currency: z.string().max(10), subtotal: zAmount, vatTotal: zAmount, total: zAmount }).optional(),
    // Whether to read the vendor's history for anomaly flags (#2380, #2427): omitted or true on the first-pass reading,
    // false inside kernel.extraction.record's duplicate guard.
    withHistory: z.boolean().default(true),
  }),
  access: 'system',
  handler: async (ctx, input): Promise<InvoiceLookup> => {
    // A sale (issue #313, #1452): the org issued the invoice and numbers its own invoices, so a duplicate is the same
    // series and number whoever the customer is, and no vendor default is remembered per customer (learned sales rules
    // still apply per customer or org-wide). It is a sale of the legal entity it is read in when the seller is that
    // entity (#2502); issued as another entity of the org it is never a purchase from a supplier: a sale of that entity
    // (refused where it would be booked), or a purchase when this entity is its buyer.
    const entityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const bookCurrency = await orgBookCurrency(ctx);
    const own = await loadOwnTaxCodes(ctx);
    const ownTaxCode = ownTaxCodeForEntity(entityId, own);
    const reading = readSeller({ seller: input.sellerTaxCode, buyer: input.buyerTaxCode, entityId }, own);
    const sale = reading !== 'purchase';
    const party =
      !sale && input.sellerTaxCode
        ? await ctx.trx
            .selectFrom('ludy_kernel.party')
            .select('id')
            .where('org_id', '=', ctx.orgId)
            .where('tax_code', '=', input.sellerTaxCode)
            .executeTakeFirst()
        : undefined;
    const rule = party
      ? await ctx.trx
          .selectFrom('ludy_finance.vendor_account_rule')
          .select('debit_account')
          .where('org_id', '=', ctx.orgId)
          .where('party_id', '=', party.id)
          .executeTakeFirst()
      : undefined;
    // A document voided by a reversal (#165) is no longer in the books, so it is not a duplicate. A purchase from a
    // supplier not yet in the books has no document.
    const inForce = (series: string, number: string) => {
      let documents = ctx.trx
        .selectFrom('ludy_finance.purchase_document as d')
        .select(['d.id', 'd.proposal_id', 'd.currency', 'd.subtotal', 'd.vat_amount', 'd.total', 'd.foreign_subtotal', 'd.foreign_vat_amount', 'd.foreign_total'])
        .where('d.org_id', '=', ctx.orgId)
        .where('d.direction', '=', sale ? 'sale' : 'purchase')
        .where('d.invoice_series', '=', series)
        .where('d.invoice_number', '=', number)
        // A sale is unique per issuing entity (#2502): two entities of the org may use the same series and number.
        .$if(sale, (q) => q.where('d.legal_entity_id', '=', entityId))
        .where(({ not, exists, selectFrom }) =>
          not(exists(selectFrom('ludy_finance.purchase_document_void as v').select('v.document_id').whereRef('v.org_id', '=', 'd.org_id').whereRef('v.document_id', '=', 'd.id'))),
        );
      if (party) documents = documents.where('d.party_id', '=', party.id);
      return sale || party ? documents.executeTakeFirst() : Promise.resolve(undefined);
    };
    const document = await inForce(input.series, input.number);
    const original = input.related ? await inForce(input.related.series, input.related.number) : undefined;
    const duplicates = await ctx.trx
      .selectFrom('ludy_kernel.proposal')
      .select(['id', 'status', sql<string | null>`payload ->> 'extractionMethod'`.as('method')])
      .where('org_id', '=', ctx.orgId)
      .where('kind', '=', 'finance.purchase')
      .where('status', 'in', ['pending', 'executed'])
      // The proposals of this entity's own books (#2502), for a sale.
      .$if(sale, (q) => q.where('legal_entity_id', '=', entityId))
      .where((eb) => eb.or([eb('source_file_id', 'is', null), eb('source_file_id', '!=', input.fileId)]))
      // Nor is a proposal revised from this file's reading (the original of a PDF's invoice, #2269).
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom('ludy_kernel.extraction as xr')
              .select('xr.id')
              .whereRef('xr.org_id', '=', 'ludy_kernel.proposal.org_id')
              .whereRef('xr.id', '=', 'ludy_kernel.proposal.extraction_id')
              .where('xr.file_id', '=', input.fileId),
          ),
        ),
      )
      // Nor is an executed proposal whose document was voided.
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom('ludy_finance.purchase_document as d')
              .innerJoin('ludy_finance.purchase_document_void as v', (join) => join.onRef('v.org_id', '=', 'd.org_id').onRef('v.document_id', '=', 'd.id'))
              .select('d.id')
              .whereRef('d.org_id', '=', 'ludy_kernel.proposal.org_id')
              .whereRef('d.proposal_id', '=', 'ludy_kernel.proposal.id'),
          ),
        ),
      )
      .where(sql`coalesce(payload ->> 'direction', 'purchase')`, '=', sale ? 'sale' : 'purchase')
      .where(sql`payload #>> '{invoice,series}'`, '=', input.series)
      .where(sql`payload #>> '{invoice,number}'`, '=', input.number)
      .$if(!sale, (q) =>
        q.where(input.sellerTaxCode ? sql`payload #>> '{seller,taxCode}'` : sql`payload #>> '{seller,name}'`, '=', input.sellerTaxCode ?? input.sellerName),
      )
      .orderBy('created_at')
      .limit(2)
      .execute();
    const [duplicate, anotherDuplicate] = duplicates;
    // The vendor or customer whose learned rules apply: by tax code, or, for an invoice without one, by name as
    // finance.purchase.record finds or creates the party it learns for (upsertParty).
    const buyerTaxCode = sale ? (parseTaxCode(input.buyerTaxCode)?.normalized ?? null) : null;
    const customer =
      sale && buyerTaxCode
        ? await ctx.trx
            .selectFrom('ludy_kernel.party')
            .select('id')
            .where('org_id', '=', ctx.orgId)
            .where('tax_code', '=', buyerTaxCode)
            .executeTakeFirst()
        : undefined;
    const buyerName = input.buyerName?.trim() || fallbackPartyName('sale');
    const sellerName = input.sellerName.trim() || fallbackPartyName('purchase');
    const ruleParty = sale
      ? (customer ?? (!buyerTaxCode ? await findPartyByName(ctx, buyerName) : undefined))
      : (party ?? (!input.sellerTaxCode ? await findPartyByName(ctx, sellerName) : undefined));
    // A sale names its regime whichever it is; a purchase only when it is not TT133, so every TT133 proposal stays as it was (#1403).
    const books = input.issueDate ? await booksOn(ctx, entityId, input.issueDate) : undefined;
    const stamped = books && (sale || !isTt133Books(books)) ? books : undefined;
    let vendorDefault = rule?.debit_account ?? null;
    let learnedRules = await rulesForSuggestion(ctx, ruleParty?.id ?? null, entityId, sale ? 'sale' : 'purchase', books);
    if (books && input.issueDate && !isTt133Books(books)) {
      // The vendor default and the learned rules were made under TT133, whose chart is org-wide; only those naming an account the entity's chart has, and means the same by, are offered (#1403).
      const asked = [...new Set([...(vendorDefault ? [vendorDefault] : []), ...learnedRules.map((r) => r.account)])];
      const chart = await chartAccounts(ctx, asked, { legalEntityId: entityId, date: input.issueDate });
      ({ vendorDefault, learnedRules } = rulesForBooks({ vendorDefault, learnedRules, inChart: (code) => chart.has(code) }));
    }
    return {
      direction: sale ? 'sale' : 'purchase',
      ownTaxCode,
      ...(stamped ? { regime: stamped.regime, chartVersion: stamped.version } : {}),
      vendorDefault,
      learnedRules,
      duplicateDocumentId: document?.id ?? null,
      duplicateProposalId: duplicate?.id ?? null,
      // Only when the pending PDF or photo reading is the one match: another proposal of the same invoice (a second one, in
      // another legal entity, an executed one) keeps the original flagged as a duplicate.
      duplicateProposalUpgradable:
        anotherDuplicate === undefined && duplicate?.status === 'pending' && (duplicate.method === 'pdf_text_ai' || duplicate.method === 'image_ai') && !document,
      // An executed PDF or photo reading that is the one match and is the document in force's own proposal (#2320).
      duplicateProposalAttachable:
        anotherDuplicate === undefined &&
        duplicate?.status === 'executed' &&
        (duplicate.method === 'pdf_text_ai' || duplicate.method === 'image_ai') &&
        document !== undefined &&
        document.proposal_id === duplicate.id,
      attachDiffers: document !== undefined && input.totals !== undefined ? amountsDiffer(document, input.totals, bookCurrency) : false,
      relatedDocumentId: original?.id ?? null,
      history: input.withHistory !== false && !sale && ruleParty ? await vendorHistory(ctx, ruleParty.id, entityId, { series: input.series, number: input.number }) : null,
      bookCurrency,
    };
  },
});

// Whether the amounts an original reads are not the posted document's (#2320): the currency, then the three totals, in the
// invoice's own currency for a foreign one (its book amounts depend on the rate each side used) and in book currency otherwise.
function amountsDiffer(
  document: { currency: string; subtotal: string; vat_amount: string; total: string; foreign_subtotal: string | null; foreign_vat_amount: string | null; foreign_total: string | null },
  totals: { currency: string; subtotal: string; vatTotal: string; total: string },
  bookCurrency: string = BOOK_CURRENCY,
): boolean {
  const currency = document.currency.trim().toUpperCase();
  const book = bookCurrency.trim().toUpperCase();
  if (currency !== totals.currency.trim().toUpperCase()) return true;
  const posted =
    currency === book
      ? [document.subtotal, document.vat_amount, document.total]
      : [document.foreign_subtotal, document.foreign_vat_amount, document.foreign_total];
  const read = [totals.subtotal, totals.vatTotal, totals.total];
  return posted.some((amount, i) => amount === null || !money(amount).equals(money(read[i] ?? '0')));
}

// The invoice a replacement or an adjustment corrects (#916), as the proposal keeps it: the date only when it is a
// calendar date, the original's document when it is in force.
function relatedRef(invoice: ParsedInvoice, documentId: string | null): RelatedInvoiceRef | null {
  const related = invoice.related;
  if (!related) return null;
  const ref = {
    kind: related.kind,
    template: related.template?.slice(0, 50) ?? null,
    series: related.series.slice(0, 50),
    number: related.number.slice(0, 50),
    issueDate: related.issueDate !== null && zLocalDate.safeParse(related.issueDate).success ? related.issueDate : null,
    documentId,
  };
  return zRelatedInvoiceRef.safeParse(ref).success ? ref : null;
}

const RELATED_KIND_LABELS = { replacement: 'thay thế', adjustment: 'điều chỉnh' } as const;

// Exported for the check-code test.
export // Whether the original is in the books: a warning when it is not, so the approver looks before a replacement is
// recorded next to an original it should have taken the place of.
function relatedCheck(related: RelatedInvoiceRef): InvoiceCheck {
  const invoice = `${related.series}/${related.number}`;
  if (related.documentId === null) {
    return {
      id: 'related',
      status: 'warn',
      code: related.kind === 'replacement' ? 'related.replaces_missing' : 'related.adjusts_missing',
      params: { invoice },
      message: `Hóa đơn ${RELATED_KIND_LABELS[related.kind]} cho hóa đơn ${invoice}, nhưng chưa thấy hóa đơn gốc trong sổ; kiểm tra trước khi duyệt`,
    };
  }
  return related.kind === 'replacement'
    ? {
        id: 'related',
        status: 'pass',
        code: 'related.replaces',
        params: { invoice },
        message: `Hóa đơn thay thế cho hóa đơn ${invoice}: khi duyệt, hệ thống đảo bút toán và hủy chứng từ của hóa đơn gốc`,
      }
    : {
        id: 'related',
        status: 'pass',
        code: 'related.adjusts',
        params: { invoice },
        message: `Hóa đơn điều chỉnh cho hóa đơn ${invoice}: ghi sổ phần chênh lệch, liên kết với hóa đơn gốc`,
      };
}

// Exported for the check-code test (#899).
// For a purchase invoice: when the org (or target legal entity) has an own tax code and the extracted buyer.taxCode
// parses to a valid tax code that is not the org's own (nor one of its branches, per isOwnTaxCode), warn the reviewer.
export function buyerTaxCodeCheck(buyerTaxCode: string | null | undefined, ownTaxCode: string | null | undefined): InvoiceCheck | null {
  const own = parseTaxCode(ownTaxCode);
  const buyer = parseTaxCode(buyerTaxCode);
  if (!own || !buyer || isOwnTaxCode(buyer.normalized, own.normalized)) return null;
  return {
    id: 'buyer_tax_code',
    status: 'warn',
    code: 'buyer_tax_code.other',
    params: { taxCode: buyer.normalized },
    message: `MST người mua ${buyer.normalized} khác MST của tổ chức; kiểm tra trước khi duyệt`,
  };
}

export interface ExtractDeps {
  runtime: Runtime;
  store: BlobStore;
  extractor: InvoiceReader | null;
  // The crove-extract client. The worker never parses PDF or XML itself.
  extract: ExtractClient;
  today?: () => string;
  // The per-org abuse limits (#675): extraction pages and AI cost in any 24 hours. Without them nothing is checked;
  // what a run used is recorded either way, for the usage report.
  limits?: Readonly<Record<UsageMetric, string>> | undefined;
  // The AI budget meter of the worker's calls (#2382). Without one the extractor's model calls are refused (the agent
  // package never sends an unmetered call); a test with a fake extractor needs none.
  meter?: AiMeter | undefined;
}

// What reading one document used: its pages once read (a PDF's page count, 1 for an image or an e-invoice XML; a file
// the sandbox refuses counts none). The AI calls made for it are counted by the meter, call by call (#2382).
interface ReadUsage {
  pages: number;
}

// The cost of the AI calls of one read lives with the meter (@ludy/agent): each call records its own, so a read no
// longer records AI cost itself. Re-exported for the callers that priced a read.
export { aiCost };

type Method = 'einvoice_xml' | 'pdf_text_ai' | 'image_ai' | 'unsupported';

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

// Failures caused by the file itself are recorded and never retried; service failures throw and are retried.
function unreadable(result: ExtractFailure): string {
  switch (result.code) {
    case 'too_large':
      return 'Tệp quá lớn để đọc (tối đa 25 MB)';
    case 'timeout':
      return 'Đọc tệp quá lâu nên đã dừng; hãy kiểm tra lại tệp';
    case 'memory':
      return 'Tệp quá phức tạp để đọc; hãy kiểm tra lại tệp';
    default:
      // The sandbox says what is wrong with the file; the text stays plain data wherever it is shown.
      return result.message || 'Không đọc được chứng từ';
  }
}

// The message of a PDF or photo left unread while AI is stopped (#886); "Đọc lại" reads it once AI is back on.
// How often a document waiting for the AI budget is looked at again, in milliseconds: a raised budget reads it within this.
export const AI_BUDGET_RECHECK_MS = 15 * 60 * 1000;

// Whether reading this file takes a model call: a PDF or a photo, never an e-invoice XML (nor the ZIPs and spreadsheets
// the worker opens before it gets here).
function needsModel(file: { filename: string; content_type: string }): boolean {
  const name = file.filename.toLowerCase();
  if (file.content_type.includes('xml') || name.endsWith('.xml')) return false;
  return file.content_type === 'application/pdf' || name.endsWith('.pdf') || IMAGE_TYPES.includes(file.content_type);
}

// The message of a re-read that found the AI budget spent (#2382); a first read waits in the Inbox instead.
export const AI_BUDGET_MESSAGE = 'Vy đã hết ngân sách tháng này nên chưa đọc lại được tệp; hãy nâng ngân sách hoặc bấm "Đọc lại" vào tháng sau';

export const AI_STOPPED_MESSAGE = 'AI đang tạm dừng trong tổ chức nên chưa đọc tệp này; bật lại AI rồi bấm "Đọc lại"';

async function readInvoice(
  deps: ExtractDeps,
  file: { filename: string; content_type: string; aiStopped: boolean },
  bytes: Uint8Array,
  used: ReadUsage,
): Promise<{ method: Method; invoice: ParsedInvoice | null; error: string | null; text?: string }> {
  // This process has no parser (External-tenant gate T12): without the crove-extract client it fails closed,
  // in tests as everywhere else, and the job is retried.
  const sandbox = deps.extract as ExtractClient | undefined;
  if (!sandbox) throw new Error('extractAndPropose needs the crove-extract client');
  const name = file.filename.toLowerCase();
  // A look at the first bytes picks the parser; nothing is parsed here.
  const isXml = file.content_type.includes('xml') || name.endsWith('.xml') || looksLikeEInvoiceXml(bytes);
  try {
    if (isXml) {
      const result = await sandbox.extract('einvoice_xml', bytes);
      if (!result.ok) return { method: 'einvoice_xml', invoice: null, error: unreadable(result) };
      used.pages = 1;
      return { method: 'einvoice_xml', invoice: result.invoice, error: null };
    }
    if (file.content_type === 'application/pdf' || name.endsWith('.pdf')) {
      // A stopped AI says so first, whether or not this deployment has a model (#1718): the switch is what the
      // person can act on, and it reads the same on every deployment.
      if (file.aiStopped) return { method: 'pdf_text_ai', invoice: null, error: AI_STOPPED_MESSAGE };
      if (!deps.extractor) throw new AiNotConfiguredError('Chưa cấu hình AI nên chưa đọc được PDF; hãy gửi tệp XML hóa đơn điện tử');
      const result = await sandbox.extract('pdf_text', bytes);
      if (!result.ok) return { method: 'pdf_text_ai', invoice: null, error: unreadable(result) };
      used.pages = Math.max(result.pages, 1);
      const text = result.text.trim();
      if (text.length < 40) return { method: 'pdf_text_ai', invoice: null, error: 'PDF dạng ảnh scan chưa được hỗ trợ; hãy gửi ảnh chụp hoặc tệp XML' };
      const invoice = await deps.extractor.fromText(text);
      return { method: 'pdf_text_ai', invoice, error: invoice ? null : 'Tài liệu không phải hóa đơn mua vào', text };
    }
    if (IMAGE_TYPES.includes(file.content_type)) {
      if (file.aiStopped) return { method: 'image_ai', invoice: null, error: AI_STOPPED_MESSAGE };
      if (!deps.extractor) throw new AiNotConfiguredError('Chưa cấu hình AI nên chưa đọc được ảnh; hãy gửi tệp XML hóa đơn điện tử');
      used.pages = 1;
      const invoice = await deps.extractor.fromImage(bytes, file.content_type);
      return { method: 'image_ai', invoice, error: invoice ? null : 'Ảnh không phải hóa đơn mua vào' };
    }
    return { method: 'unsupported', invoice: null, error: 'Định dạng tệp chưa được hỗ trợ (chỉ nhận XML, PDF, JPG, PNG, WEBP)' };
  } catch (error) {
    if (error instanceof AiNotConfiguredError || error instanceof AmountFormatError) {
      return { method: isXml ? 'einvoice_xml' : 'unsupported', invoice: null, error: error.message };
    }
    throw error;
  }
}

// The invoice's own VAT table (#685), from e-invoice XML only: the VAT working splits the invoice by rate with it. A
// table the proposal cannot hold (a rate longer than a line's, an amount out of range) is left out rather than failing
// the extraction; the VAT working then estimates the split from the lines, as for a PDF.
// The invoice in the org's book currency when it is in another currency with its own exchange rate (#918, #11182), else null.
// Note: Vietnamese e-invoice XML <TGia> is always VND per foreign unit, so only auto-apply it for VND books;
// non-VND books leave the invoice unconverted so the approver enters the rate into the org's book currency.
function bookedInVnd(invoice: ParsedInvoice, bookCurrency: string = BOOK_CURRENCY): { invoice: ParsedInvoice; foreign: ForeignAmounts } | null {
  const book = bookCurrency.trim().toUpperCase();
  if (invoice.currency.trim().toUpperCase() === book) return null;
  if (book !== BOOK_CURRENCY) return null;
  const rate = invoiceExchangeRate(invoice);
  if (!rate) return null;
  // A discount line carries a positive amount that counts negatively (lineContribution): it is converted by what it
  // counts for and keeps its sign convention.
  const flipped = (l: ParsedInvoice['lines'][number]) => l.nature === 'discount' && money(l.amount).isPositive();
  return convertInvoice<ParsedInvoice['lines'][number], ParsedInvoice>(
    invoice,
    rate,
    (l) => lineContribution(l),
    (l, amount) => ({ ...l, amount: flipped(l) ? money(amount).negated().toFixed() : amount }),
    book,
  );
}

function invoiceTaxTable(method: Method, invoice: ParsedInvoice): Pick<PurchaseProposal['invoice'], 'taxBreakdown'> {
  if (method !== 'einvoice_xml' || invoice.taxBreakdown.length === 0) return {};
  const parsed = zPurchaseProposal.shape.invoice.shape.taxBreakdown.safeParse(invoice.taxBreakdown);
  return parsed.success && parsed.data ? { taxBreakdown: parsed.data } : {};
}

interface ExtractionFile {
  id: string;
  filename: string;
  content_type: string;
  storage_key: string;
  generation: string | null;
  sha256: string;
  // The legal entity the reading is made in (#2502): the one a re-reading was asked for, else the one the upload named; null, the org's default.
  legalEntityId: string | null;
  hasExtraction: boolean;
  due: boolean;
  aiStopped: boolean;
  waitingAiBudget: boolean;
}

// Marks a run as unreadable so the file leaves the "processing" state: the first extraction (no version) if the
// file has none yet, or the pending re-extraction `version`. A no-op once that run has a result.
export async function recordExtractionFailure(
  runtime: Runtime,
  orgId: string,
  fileId: string,
  message: string,
  version?: number,
  // `service` when the reading service kept failing (#1998); the prober counts those.
  failure: 'service' | 'document' = 'document',
): Promise<void> {
  const actor = { type: 'system' as const, component: 'finance.extract' };
  const file = await runtime.query<ExtractionFile | null>('finance.extraction.file', { fileId, version }, { actor, orgId });
  if (!file || !file.due) return;
  await runtime.execute(
    'kernel.extraction.record',
    { fileId, version, method: 'unsupported', status: 'failed', result: null, checks: [], error: message, proposal: null, failure },
    { actor, orgId },
  );
}

// Reads the file and records the run: the first extraction of a new file, or (with `version`) a requested
// re-extraction, whose result becomes a new revision of the file's pending proposal (issue #40).
export async function extractAndPropose(
  deps: ExtractDeps,
  orgId: string,
  fileId: string,
  version?: number,
): Promise<{ proposalId: string | null; deferred?: string }> {
  const actor = { type: 'system' as const, component: 'finance.extract' };
  const file = await deps.runtime.query<ExtractionFile | null>('finance.extraction.file', { fileId, version }, { actor, orgId });
  if (!file || !file.due) return { proposalId: null };

  // A document that needs the model while the org's AI budget of the month is spent (#2382) is kept, not lost: it is shown
  // as waiting and asked again every AI_BUDGET_RECHECK_MS, and read once the budget allows it (an owner raised it, or the
  // month turned). XML e-invoices, posting, approving and exports never wait: only a read that needs the model does.
  // Checked before reserving daily extraction_pages (#7271) so periodic budget rechecks never burn the 24-hour page cap.
  const waitForBudget = async (retryAt: string | null): Promise<{ proposalId: null; deferred?: string }> => {
    if (version !== undefined) {
      // A re-read someone asked for fails with the reason, so the pending proposal is not held for a month.
      await recordExtractionFailure(deps.runtime, orgId, fileId, AI_BUDGET_MESSAGE, version);
      return { proposalId: null };
    }
    const monthStart = retryAt ?? new Date(Date.now() + 24 * 3600 * 1000).toISOString();
    if (!file.waitingAiBudget) {
      await deps.runtime.execute('kernel.usage.defer', { metric: 'ai_budget', subjectType: 'file', subjectId: fileId, retryAt: monthStart }, { actor, orgId });
    }
    return { proposalId: null, deferred: new Date(Math.min(Date.now() + AI_BUDGET_RECHECK_MS, Date.parse(monthStart))).toISOString() };
  };
  if (deps.meter && deps.extractor && needsModel(file) && !file.aiStopped) {
    const preflightCall = { feature: 'finance.invoice_extract' as const, module: 'finance', orgId, agentId: null, memberRunId: null };
    try {
      const preflightId = await deps.meter.admit(preflightCall);
      if (typeof preflightId === 'string' && deps.meter.release) {
        await deps.meter.release(preflightCall, preflightId).catch((error: unknown) => {
          console.error('[extract] could not release preflight reservation', error instanceof Error ? error.name : typeof error);
        });
      }
    } catch (error) {
      if (error instanceof AiBudgetExhaustedError) return waitForBudget(error.retryAt);
      throw error;
    }
  }

  // Over the org's daily extraction pages or AI cost (#675) the document is kept and not read. A first read waits for
  // the org's next budget: the worker queues it again for `deferred`, and the Inbox shows it as waiting. A re-extraction
  // someone asked for is recorded as failed with when to ask again, so the pending proposal is not held for a day.
  // One page is reserved under a per-org lock (#7271) so concurrent jobs at the edge of the limit cannot both pass;
  // any extra pages of a multi-page PDF are recorded after the read.
  let reservedPages = 0;
  if (deps.limits) {
    const { extraction_pages, ai_cost } = deps.limits;
    // The day's AI cost is what extraction cost (#675), so it only holds back a read that needs the model: an e-invoice XML
    // is read whatever the org spent.
    const entries: Array<{ metric: UsageMetric; limit: string; amount: string }> = [
      { metric: 'extraction_pages', limit: extraction_pages, amount: '1' },
      ...(deps.extractor && needsModel(file) ? [{ metric: 'ai_cost' as const, limit: ai_cost, amount: '0' }] : []),
    ];
    const res = await deps.runtime.execute<UsageReserveResult>('kernel.usage.reserve', { entries }, { actor, orgId });
    if (!res.reserved && version !== undefined) {
      await recordExtractionFailure(deps.runtime, orgId, fileId, 'Tổ chức đã dùng hết hạn mức đọc chứng từ trong 24 giờ; hãy bấm Đọc lại vào ngày mai', version);
      return { proposalId: null };
    }
    if (!res.reserved) {
      await deps.runtime.execute('kernel.usage.defer', { metric: res.over.metric, subjectType: 'file', subjectId: fileId, retryAt: res.over.retryAt }, { actor, orgId });
      return { proposalId: null, deferred: res.over.retryAt };
    }
    reservedPages = 1;
  }

  // The exact version the file row recorded, checked against its sha256 (ADR-0013): a swapped object is never parsed.
  const bytes = await readVerified(deps.store, { key: file.storage_key, generation: file.generation, sha256: file.sha256 });
  const used: ReadUsage = { pages: 0 };
  let read: Awaited<ReturnType<typeof readInvoice>>;
  try {
    // The model calls of this read count against this org's AI budget (the meter's scope).
    read = deps.meter ? await withAiScope({ orgId, meter: deps.meter }, () => readInvoice(deps, file, bytes, used)) : await readInvoice(deps, file, bytes, used);
  } catch (error) {
    // The budget ran out between the check and the call (a read in flight finishes, a new one does not start).
    if (error instanceof AiBudgetExhaustedError) {
      // The read never happened: its pages do not count, or every recheck would add to the 24-hour cap (#675).
      used.pages = 0;
      return waitForBudget(error.retryAt);
    }
    throw error;
  } finally {
    // The pages count against the org's limits even when the job fails after the read and is retried. Best effort: a
    // failure to record is logged and never hides the read's own error or result.
    const extraPages = used.pages - reservedPages;
    if (extraPages > 0) {
      try {
        await deps.runtime.execute('kernel.usage.record', { entries: [{ metric: 'extraction_pages', amount: String(extraPages) }] }, { actor, orgId });
      } catch (recordError) {
        console.error(`[extract] file ${fileId}: could not record its usage`, recordError instanceof Error ? recordError.message : recordError);
      }
    }
  }
  const { method, invoice, error, text: pdfText } = read;

  const fail = (message: string, checks: InvoiceCheck[] = []) =>
    deps.runtime.execute<{ proposalId: string | null }>(
      'kernel.extraction.record',
      { fileId, version, method, status: 'failed', result: invoice ?? null, checks, error: message, proposal: null },
      { actor, orgId },
    );

  if (!invoice) return fail(error ?? 'Không đọc được chứng từ');

  const sellerTaxCode = parseTaxCode(invoice.seller.taxCode)?.normalized ?? null;
  const lookupInput = {
    sellerTaxCode,
    sellerName: invoice.seller.name,
    series: invoice.series,
    number: invoice.number,
    related: invoice.related ? { series: invoice.related.series, number: invoice.related.number } : null,
    buyerTaxCode: invoice.buyer.taxCode ? (parseTaxCode(invoice.buyer.taxCode)?.normalized ?? invoice.buyer.taxCode) : null,
    buyerName: invoice.buyer.name,
    ...(file.legalEntityId ? { legalEntityId: file.legalEntityId } : {}),
    // Only a well-formed date: a malformed one must not fail the lookup (the invoice's own checks name it).
    ...(zLocalDate.safeParse(invoice.issueDate).success ? { issueDate: invoice.issueDate } : {}),
  };
  const lookup = await deps.runtime.query<InvoiceLookup>('finance.extraction.lookup', { fileId, ...lookupInput }, { actor, orgId });

  const bookCurrency = (lookup.bookCurrency ?? BOOK_CURRENCY).trim().toUpperCase();
  const checks = checkInvoice(invoice, deps.today?.(), bookCurrency);
  // A foreign-currency e-invoice with its own rate is proposed in book currency (#918, #11182); the checks above read it as issued.
  const converted = bookedInVnd(invoice, bookCurrency);
  // A book-currency invoice with amounts below its minor unit is proposed rounded (#2235, #11182); checkInvoice has warned about it.
  const booked = converted?.invoice ?? roundInvoiceToBookCurrency(invoice, bookCurrency).invoice;
  // An original (XML) of an invoice whose PDF or photo reading is still pending takes that proposal's place (#2269): it is
  // not a duplicate of it. The kernel decides again under its lock (the guard below) and flags it after all if the
  // proposal can no longer be revised.
  const upgrades = method === 'einvoice_xml' && lookup.duplicateProposalUpgradable === true && !lookup.duplicateDocumentId;
  // Nor of one that is already posted from a PDF or a photo (#2320): the original is attached to it as evidence.
  const attaches = method === 'einvoice_xml' && lookup.duplicateProposalAttachable === true;
  if ((lookup.duplicateDocumentId || lookup.duplicateProposalId) && !upgrades && !attaches) checks.unshift(DUPLICATE_CHECK);
  const related = relatedRef(invoice, lookup.relatedDocumentId);
  if (related) checks.push(relatedCheck(related));
  // A sale (issue #313) books every line to revenue; a purchase proposes an expense or asset account per line.
  const sale = lookup.direction === 'sale';
  if (!sale) {
    const buyerCheck = buyerTaxCodeCheck(invoice.buyer.taxCode, lookup.ownTaxCode);
    if (buyerCheck) checks.push(buyerCheck);
  }
  const rawLines = sale ? bookableSaleLines(booked, lookup.learnedRules ?? [], lookup.regime) : bookableLines(booked, lookup.vendorDefault, lookup.learnedRules ?? [], lookup.regime);
  const intlRegime = lookup.regime && isInternationalRegime(lookup.regime) ? lookup.regime : null;
  const mapBuiltinIntlAccount = (account: string): string => {
    if (!intlRegime || !account) return account;
    switch (account) {
      case '6421':
        return accountFor(intlRegime, 'selling_expense');
      case '6422':
        return accountFor(intlRegime, 'admin_expense');
      case '156':
        return accountFor(intlRegime, 'inventory_merchandise');
      case '152':
        return accountFor(intlRegime, 'inventory_raw_materials');
      case '153':
        return accountFor(intlRegime, 'operating_expense');
      case '211':
        return accountFor(intlRegime, 'fixed_assets');
      default:
        return account;
    }
  };
  const lines = intlRegime
    ? rawLines.map((line) => ({
        ...line,
        account: sale
          ? line.account && !line.account.startsWith('511')
            ? line.account
            : accountFor(intlRegime, 'operating_revenue')
          : line.accountRule?.source === 'builtin'
            ? mapBuiltinIntlAccount(line.account)
            : line.account,
      }))
    : rawLines;
  if (lines.length === 0) return fail('Hóa đơn không có dòng hàng hóa, dịch vụ để hạch toán', checks);
  // A purchase line no rule matched has no account yet (#2091): a warning names those lines, and recording refuses them
  // until a reviewer picks the account. A sale's lines are all revenue, so it has none. Nothing is added when every
  // line has its account; the check is replaced by its pass when a revision classifies the last line.
  const classification = sale ? null : classificationCheck(lines);
  if (classification?.status === 'warn') checks.push(classification);
  // Anomaly flags against the vendor's own history (#2380): warnings a person sees before approving, never blocking.
  // The amount and price rules compare with history booked in dong: a foreign-currency invoice still waiting for its rate
  // has no amount in dong to judge, so only the bank account is compared.
  const inDong = converted !== null || booked.currency.trim().toUpperCase() === bookCurrency;
  // A bank account longer than the proposal's field allows (several accounts or a bank name in one tag) is dropped, never
  // allowed to make the whole reading invalid.
  const { bankAccount: sellerAccount, ...sellerRest } = invoice.seller;
  const bankAccount = sellerAccount && sellerAccount.length <= PARTY_BANK_ACCOUNT_MAX ? sellerAccount : undefined;
  const signatureStatus = invoice.signature?.status ?? (method === 'einvoice_xml' ? undefined : ('not_applicable' as const));
  if (!sale) {
    checks.push(
      ...anomalyChecks(
        { sellerBankAccount: bankAccount, total: inDong ? booked.total : null, lines: inDong ? lines : [], related: invoice.related, signatureStatus },
        lookup.history ?? null,
        bookCurrency,
      ),
    );
  }

  const seller = { ...sellerRest, ...(bankAccount === undefined ? {} : { bankAccount }), taxCode: sellerTaxCode ?? invoice.seller.taxCode };
  const buyer = sale ? { ...invoice.buyer, taxCode: parseTaxCode(invoice.buyer.taxCode)?.normalized ?? invoice.buyer.taxCode } : invoice.buyer;
  const direction = sale ? { direction: 'sale' as const } : {};
  // The seller's lookup link and code printed on a PDF (#2267): the reader is deterministic and follows no link. Only a
  // purchase has an original to look up at the seller's provider.
  // The hints are a convenience: whatever the reader meets, the extraction itself goes on.
  let lookupHints: ReturnType<typeof readLookupHints> = [];
  if (!sale && pdfText) {
    try {
      lookupHints = readLookupHints(pdfText, { sellerTaxCode });
    } catch {
      lookupHints = [];
    }
  }
  const dueDate =
    !sale && typeof invoice.dueDate === 'string' && zLocalDate.safeParse(invoice.dueDate).success && invoice.dueDate >= invoice.issueDate
      ? invoice.dueDate
      : null;
  const memo = journalMemo({ ...direction, seller, buyer, invoice });
  const payload: PurchaseProposal = {
    ...direction,
    seller,
    buyer,
    invoice: {
      template: invoice.template,
      series: invoice.series,
      number: invoice.number,
      issueDate: invoice.issueDate,
      dueDate,
      // Upper case, as the document stores it (purchase_document_foreign_amounts compares it with 'VND').
      currency: invoice.currency.toUpperCase(),
      paymentMethod: invoice.paymentMethod,
      taxAuthorityCode: invoice.taxAuthorityCode,
      subtotal: booked.subtotal,
      vatTotal: booked.vatTotal,
      total: booked.total,
      ...invoiceTaxTable(method, booked),
      ...(related ? { related } : {}),
      ...(converted ? { foreign: { ...converted.foreign, source: 'invoice' as const } } : {}),
    },
    lines,
    ...(lookup.regime ? { regime: lookup.regime, ...(lookup.chartVersion ? { chartVersion: lookup.chartVersion } : {}) } : {}),
    journal: invoiceJournal(sale ? 'sale' : 'purchase', lines, booked.vatTotal, memo, lookup.regime),
    checks,
    sourceFileId: fileId,
    ...(lookupHints.length > 0 ? { lookupHints } : {}),
    extractionMethod: method === 'unsupported' ? 'einvoice_xml' : method,
    // The signature verification from the sandbox (#674). An invoice read by AI has no signature to verify; an XML
    // answer from a sandbox older than #674 has no verification, which leaves it out.
    ...(invoice.signature
      ? { signature: { status: invoice.signature.status, reason: invoice.signature.reason } }
      : method === 'einvoice_xml'
        ? {}
        : { signature: { status: 'not_applicable' as const, reason: null } }),
  };
  // AI output can carry values the schema refuses (for example an impossible date); never store those as a proposal.
  if (!zPurchaseProposal.safeParse(payload).success) {
    return fail('Dữ liệu đọc được không hợp lệ (ví dụ ngày lập hóa đơn); hãy kiểm tra chứng từ gốc', checks);
  }

  return deps.runtime.execute<{ proposalId: string | null }>(
    'kernel.extraction.record',
    {
      fileId,
      version,
      method,
      status: 'done',
      result: invoice,
      checks,
      error: null,
      proposal: {
        kind: 'finance.purchase',
        command: 'finance.purchase.record',
        title: `${memo}`.slice(0, 300),
        payload,
        duplicateOf: upgrades || attaches ? null : lookup.duplicateProposalId,
        // Documents are read at the same time: the record asks the lookup again under a lock on this invoice, so two
        // copies in one batch cannot both pass (#2137). The key is the identity the lookup matches on.
        duplicateGuard: {
          ...(method === 'einvoice_xml' ? { upgrades: true } : {}),
          // Hashed: a seller name can be 500 characters, and the key is only a name for the lock.
          key: sha256Hex(new TextEncoder().encode(JSON.stringify([lookup.direction === 'sale' ? 'sale' : 'purchase', lookup.direction === 'sale' ? '' : (sellerTaxCode ?? invoice.seller.name), invoice.series, invoice.number]))),
          // An original also gives the amounts it reads, so the guard can say whether they are the posted document's (#2320).
          lookup:
            method === 'einvoice_xml'
              ? {
                  ...lookupInput,
                  totals: {
                    currency: invoice.currency.toUpperCase(),
                    ...(converted
                      ? { subtotal: invoice.subtotal, vatTotal: invoice.vatTotal, total: invoice.total }
                      : { subtotal: booked.subtotal, vatTotal: booked.vatTotal, total: booked.total }),
                  },
                }
              : lookupInput,
          check: DUPLICATE_CHECK,
        },
      },
    },
    { actor, orgId },
  );
}
