// SPDX-License-Identifier: AGPL-3.0-only
// The data the quote PDF is made from (issue #2695, plan docs/plan/crm-quotes.md step Q3): the quote, the seller (the org's own record) and the buyer
// (the customer's record). Read only: members and viewers may read a quote, so they may read its document; nothing is written and no row is audited, as
// for `crm.quote.get`. The bytes are made from this by `renderQuotePdf`, in the HTTP route for the download and later by the mail template of Q2.
//
// `loadQuoteDocument(ctx, quoteId)` gives a `QuoteDocument`; `renderQuotePdf(document)` is a pure function of its input.
import { defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { vietnamToday, zQuoteRef } from '@ludy/kernel-contract';
import { loadQuote, logoFileOf, type QuoteLogoFile, type Reader } from './quotes.ts';
import type { QuoteDocument, QuoteParty } from './pdf/quote-document.ts';

const ALL = ['owner', 'admin', 'member', 'viewer'] as const;

// What `crm.quote.document` answers: the document and the logo's reference. A draft shows the org's logo as it is; a sent quote the one frozen at the send (quotes.ts), or the org's
// own when it was sent before the freeze existed.
export type QuoteDocumentData = QuoteDocument & { logoFile: QuoteLogoFile | null };
export type { QuoteLogoFile };

type Frozen = { sent: boolean; issuerEntityId: string | null; snapshot: QuoteDocument['seller'] | null };
type Org = { name: string; tax_code: string | null; address: string | null; contact_email: string | null };

// The one place the seller is decided. A quote that has been sent shows the seller frozen into it when it was sent (#2826: the issuing entity's name and tax code, the
// org's address, and the phone, email and bank note of the settings as they were), the same as the customer's public page, so a later change of the letterhead
// changes no quote that was sent. A draft is read live: the org's own record, with the contact email as the email when no letterhead email is set. A quote sent
// before the snapshot existed (no seller_name) reads the live letterhead as the customer's page does: the issuing legal entity's name and tax code, the org's address,
// and the phone, email and bank note of the quote settings (no fallback).
async function sellerOf(ctx: Reader, org: Org, frozen: Frozen): Promise<QuoteDocument['seller']> {
  if (frozen.sent && frozen.snapshot) return frozen.snapshot;
  const letterhead = await ctx.trx.selectFrom('ludy_crm.quote_setting').select(['phone', 'email', 'bank_note']).where('org_id', '=', ctx.orgId).executeTakeFirst();
  if (!frozen.sent) {
    return { name: org.name, taxCode: org.tax_code, address: org.address, phone: letterhead?.phone ?? null, email: letterhead?.email ?? org.contact_email, bankNote: letterhead?.bank_note ?? null };
  }
  const issuer =
    frozen.issuerEntityId === null
      ? undefined
      : await ctx.trx.selectFrom('ludy_kernel.legal_entity').select(['name', 'tax_code']).where('org_id', '=', ctx.orgId).where('id', '=', frozen.issuerEntityId).executeTakeFirst();
  return { name: issuer?.name ?? org.name, taxCode: issuer?.tax_code ?? null, address: org.address, phone: letterhead?.phone ?? null, email: letterhead?.email ?? null, bankNote: letterhead?.bank_note ?? null };
}

// A draft is read live. A quote that has been sent is frozen at the moment of sending (Q2, #2694): the buyer is the snapshot taken then and the date is the
// day it was sent, so the file does not move when the customer's record changes; the seller is `sellerOf`.
export async function loadQuoteDocument(ctx: Reader, quoteId: string, now: Date = new Date()): Promise<QuoteDocumentData> {
  const quote = await loadQuote(ctx, quoteId, now);
  const row = await ctx.trx
    .selectFrom('ludy_crm.quote')
    .select(['sent_at', 'sent_localization_pack', 'issuer_entity_id', 'buyer_name', 'buyer_tax_code', 'buyer_address', 'buyer_email', 'seller_name', 'seller_tax_code', 'seller_address', 'seller_phone', 'seller_email', 'seller_bank_note', 'seller_logo_file_id', 'seller_logo_frozen'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', quoteId)
    .executeTakeFirstOrThrow();
  const org = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select(['name', 'tax_code', 'address', 'contact_email', 'base_currency', 'localization_pack'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirstOrThrow();
  const currency = quote.currency ?? org.base_currency ?? 'VND';
  const sentAt = row.sent_at;
  const sent = sentAt !== null && row.buyer_name !== null;
  // Sent quotes stay locked to the localization pack captured at send time (NULL on legacy rows sent before Global Mode means 'vn');
  // drafts reflect the org's live localization pack.
  const rawPack = sent ? (row.sent_localization_pack ?? 'vn') : org.localization_pack;
  const localizationPack = rawPack === 'global' ? 'global' : 'vn';
  const snapshot =
    row.seller_name === null
      ? null
      : { name: row.seller_name, taxCode: row.seller_tax_code, address: row.seller_address, phone: row.seller_phone, email: row.seller_email, bankNote: row.seller_bank_note };
  const seller = await sellerOf(ctx, org, { sent, issuerEntityId: row.issuer_entity_id, snapshot });
  // A quote that was sent after the freeze existed has the logo it was sent with (or none); a draft, and a quote sent before, show the org's logo as it is.
  const liveLogo = async () => (await ctx.trx.selectFrom('ludy_crm.quote_setting').select('logo_file_id').where('org_id', '=', ctx.orgId).executeTakeFirst())?.logo_file_id ?? null;
  const logoFile = await logoFileOf(ctx, sent && row.seller_logo_frozen ? row.seller_logo_file_id : await liveLogo());
  if (!sent) {
    const party = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['name', 'tax_code', 'address', 'phone', 'email'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', quote.partyId)
      .executeTakeFirstOrThrow();
    const buyer: QuoteParty = { name: party.name, taxCode: party.tax_code, address: party.address, phone: party.phone, email: party.email };
    return { quote, seller, buyer, issuedOn: vietnamToday(new Date(quote.createdAt)), currency, localizationPack, logoFile };
  }
  // The snapshot holds what the customer's page shows (name, tax code, address) and the address the mail went to; it holds no phone.
  const buyer: QuoteParty = { name: row.buyer_name ?? quote.partyName, taxCode: row.buyer_tax_code, address: row.buyer_address, phone: null, email: row.buyer_email };
  return { quote, seller, buyer, issuedOn: vietnamToday(new Date(sentAt ?? quote.createdAt)), currency, localizationPack, logoFile };
}

export const quoteDocument = defineQuery({
  name: 'crm.quote.document',
  input: zQuoteRef,
  access: ALL,
  handler: async (ctx, input): Promise<QuoteDocumentData> => loadQuoteDocument(ctx, input.quoteId),
});

export const quotePdfQueries = [quoteDocument];

// The document of a quote whose mail is being sent now (#3418, Q3's exit "the PDF attached to the email"): the mail template asks for it as the system, in the org's context, because no
// member is signed in then. Only the quote that is still the current sent one has a document here (a replaced or decided quote gets none, as it gets no link from `crm.quote.mail_data`);
// what comes back is the sent quote as the download route reads it (the frozen seller, buyer, logo reference and lines), returned to the worker and kept nowhere: no audit row, no event.
export const quoteMailDocument = defineCommand({
  name: 'crm.quote.mail_document',
  input: zQuoteRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<QuoteDocumentData | null> => {
    const row = await ctx.trx.selectFrom('ludy_crm.quote').select('status').where('org_id', '=', ctx.orgId).where('id', '=', input.quoteId).forShare().executeTakeFirst();
    if (!row || row.status !== 'sent') return null;
    return loadQuoteDocument(ctx, input.quoteId);
  },
});

export const quotePdfCommands = [quoteMailDocument];

const attestedLogoPdfs = new Map<string, { pdfSha256: string; count: number }>();

function logoAttestationKey(params: {
  orgId: string;
  quoteId: string;
  logoFileId: string;
  logoFileSha256: string;
}): string {
  return `${params.orgId}:${params.quoteId}:${params.logoFileId}:${params.logoFileSha256}`;
}

// Records the server-computed SHA-256 of a sent quote PDF rendered with its DB-verified letterhead logo
// outside the DB transaction for the duration of the caller's synchronous in-process Runtime.execute call.
// Ref-counted release avoids TTL expiration under lock waits/retries and prevents overlapping calls from
// clearing each other; no cross-process store is needed because os.crm.quotes.accept runs in-process and
// crm.quote.accept_approved rejects 'esign'.
export function attestSentQuoteLogoPdf(params: {
  orgId: string;
  quoteId: string;
  logoFileId: string;
  logoFileSha256: string;
  pdfSha256: string;
}): () => void {
  const key = logoAttestationKey(params);
  const existing = attestedLogoPdfs.get(key);
  const pdfSha256 = params.pdfSha256.toLowerCase();
  const next = existing ? { pdfSha256, count: existing.count + 1 } : { pdfSha256, count: 1 };
  attestedLogoPdfs.set(key, next);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const cur = attestedLogoPdfs.get(key);
    if (!cur) return;
    if (cur.count <= 1) attestedLogoPdfs.delete(key);
    else cur.count -= 1;
  };
}

export function getAttestedSentQuoteLogoPdf(params: {
  orgId: string;
  quoteId: string;
  logoFileId: string;
  logoFileSha256: string;
}): string | null {
  return attestedLogoPdfs.get(logoAttestationKey(params))?.pdfSha256 ?? null;
}
