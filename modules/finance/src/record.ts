// finance.purchase.record: turns an approved invoice proposal into a party, a document and a balanced TT133 journal
// entry. Runs only through kernel.proposal.approve, on the stored revision as is. A purchase (the org bought) records
// the seller as the vendor and posts Dr expense or asset, Dr 1331/1332, Cr 331. A sale (direction 'sale', issue #313:
// the org issued the invoice) records the buyer as the customer and posts Dr 131, Cr revenue, Cr 3331.
// A purchase invoice dated in a locked month (#478), or on or before the org's opening entry (#366), may be posted
// later: the approver picks a later posting date (kernel.proposal.approve postingDate). The document keeps the invoice
// date, the journal entry is dated on the posting date, and the VAT working declares the invoice in the period of that
// date (vat.ts).
// finance.purchase.revise: computes the payload of a new revision when a user edits a pending proposal
// (kernel.proposal.edit); it writes nothing.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import { BLOCKING_CHECK_IDS, isInternationalRegime, isRevenueAccount, zExchangeRate, zId, zLineAccount, zLocalDate, zPurchaseProposal, type CostObjectTag, type DocumentDirection, type InternationalAccountingRegime, type PurchaseProposal, type RelatedInvoiceRef } from '@ludy/kernel-contract';
import { DomainError, defineCommand, type CommandContext } from '@ludy/kernel-runtime';
import {
  PAYABLE_ACCOUNT,
  RECEIVABLE_ACCOUNT,
  buildPurchaseJournal,
  buildSalesJournal,
  classificationCheck,
  isUnclassifiedLine,
  journalIsBalanced,
  money,
  parseTaxCode,
  sum,
  toMoney,
  type JournalLineDraft,
  type ProposedLine,
} from '@ludy/l10n-vn';
import { assertUsableAccounts, isInactiveDefaultRefusal } from './accounts.ts';
import { accountFor } from './domain/account-map.ts';
import { postNewEntry } from './ledger.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { booksOn, isTt133Books, lockBooks, type BooksOn } from './books.ts';
import { approvalRegimeRefused, booksRegimeChanged, learnsRules, learnsVendorDefault, reviseRegimeRefused } from './purchase-regime.ts';
import { latestRevision } from './source-entry.ts';
import { learnFromApproval } from './categorization.ts';
import { postReversal } from './reversal.ts';
import { postDocumentStock } from './stock-lines.ts';
import { orderSourcesOfInvoice, type OrderSource } from './order-handoff.ts';
import { invoiceLabel, journalMemo } from './memo.ts';
import { loadOwnTaxCodes, readSeller } from './own-tax-code.ts';
import { findPartyByName } from './parties.ts';
import { databaseToday, dateLabel, liveOpeningDate } from './period-lock.ts';
import { orgBookCurrency } from './book-currency.ts';
import { BOOK_CURRENCY, checkRate, convertInvoice, foreignNote, toBookAmount } from './domain/foreign-currency.ts';
import { minorUnits } from './domain/money.ts';

function directionOf(payload: PurchaseProposal): DocumentDirection {
  return payload.direction ?? 'purchase';
}

function buildInternationalPurchaseJournal(
  lines: ProposedLine[],
  vatTotal: string,
  memo: string,
  regime: InternationalAccountingRegime,
): JournalLineDraft[] {
  const byAccount = new Map<string, ReturnType<typeof money>>();
  for (const line of lines) {
    const acct = line.account ?? (line as ProposedLine & { debitAccount?: string }).debitAccount ?? '';
    byAccount.set(acct, (byAccount.get(acct) ?? money(0)).plus(money(line.amount)));
  }
  const drafts: JournalLineDraft[] = [];
  let lineNo = 1;
  for (const [account, value] of [...byAccount.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (value.isZero()) continue;
    drafts.push(
      value.isNegative()
        ? { lineNo: lineNo++, accountCode: account, debit: '0', credit: toMoney(value.negated()), memo }
        : { lineNo: lineNo++, accountCode: account, debit: toMoney(value), credit: '0', memo },
    );
  }
  const vat = money(vatTotal);
  if (!vat.isZero()) {
    const vatInputAccount = accountFor(regime, 'vat_input');
    drafts.push(
      vat.isNegative()
        ? { lineNo: lineNo++, accountCode: vatInputAccount, debit: '0', credit: toMoney(vat.negated()), memo: `Tax ${memo}` }
        : { lineNo: lineNo++, accountCode: vatInputAccount, debit: toMoney(vat), credit: '0', memo: `Tax ${memo}` },
    );
  }
  const net = sum(drafts.map((d) => money(d.debit).minus(money(d.credit))));
  if (!net.isZero()) {
    const payableAccount = accountFor(regime, 'accounts_payable');
    drafts.push(
      net.isPositive()
        ? { lineNo: lineNo++, accountCode: payableAccount, debit: '0', credit: toMoney(net), memo }
        : { lineNo: lineNo++, accountCode: payableAccount, debit: toMoney(net.negated()), credit: '0', memo },
    );
  }
  return drafts;
}

function buildInternationalSalesJournal(
  lines: ProposedLine[],
  vatTotal: string,
  memo: string,
  regime: InternationalAccountingRegime,
): JournalLineDraft[] {
  const revenueAccount = accountFor(regime, 'operating_revenue');
  const deductionAccount = accountFor(regime, 'sales_deductions');
  const vatOutputAccount = accountFor(regime, 'vat_output');
  const receivableAccount = accountFor(regime, 'accounts_receivable');
  const byAccount = new Map<string, ReturnType<typeof money>>();
  for (const line of lines) {
    const acct = line.account ?? (line as ProposedLine & { debitAccount?: string }).debitAccount ?? '';
    byAccount.set(acct, (byAccount.get(acct) ?? money(0)).plus(money(line.amount)));
  }
  let deducted = money(0);
  const lowered: string[] = [];
  for (const [account, value] of byAccount) {
    if (account.startsWith(revenueAccount) && value.isNegative()) {
      deducted = deducted.plus(value.negated());
      lowered.push(account);
    }
  }
  for (const account of lowered) byAccount.delete(account);

  const credits: Array<Omit<JournalLineDraft, 'lineNo'>> = [];
  const credit = (account: string, value: ReturnType<typeof money>, text: string) => {
    if (value.isZero()) return;
    credits.push(
      value.isNegative()
        ? { accountCode: account, debit: toMoney(value.negated()), credit: '0', memo: text }
        : { accountCode: account, debit: '0', credit: toMoney(value), memo: text },
    );
  };
  for (const [account, value] of [...byAccount.entries()].sort(([a], [b]) => a.localeCompare(b))) credit(account, value, memo);
  credit(deductionAccount, deducted.negated(), memo);
  credit(vatOutputAccount, money(vatTotal), `Tax ${memo}`);
  const net = sum(credits.map((d) => money(d.credit).minus(money(d.debit))));
  const receivable: Array<Omit<JournalLineDraft, 'lineNo'>> = net.isZero()
    ? []
    : [
        net.isPositive()
          ? { accountCode: receivableAccount, debit: toMoney(net), credit: '0', memo }
          : { accountCode: receivableAccount, debit: '0', credit: toMoney(net.negated()), memo },
      ];
  return [...receivable, ...credits].map((d, i) => ({ lineNo: i + 1, ...d }));
}

// The journal of an invoice by its direction.
export function invoiceJournal(direction: DocumentDirection, lines: ProposedLine[], vatTotal: string, memo: string, regime?: string): JournalLineDraft[] {
  if (regime && isInternationalRegime(regime)) {
    return direction === 'sale'
      ? buildInternationalSalesJournal(lines, vatTotal, memo, regime)
      : buildInternationalPurchaseJournal(lines, vatTotal, memo, regime);
  }
  return direction === 'sale' ? buildSalesJournal(lines, vatTotal, memo, regime) : buildPurchaseJournal(lines, vatTotal, memo);
}

interface TaggedJournalLineDraft extends JournalLineDraft {
  costObject?: CostObjectTag | null;
}

// When any invoice line carries a costObject tag, start from the canonical invoiceJournal(...)
// output so every account code (including 1331/1332 fixed-asset VAT split, VN sales VAT 3331,
// and TT99 521 / Global 4100 net-negative deduction mapping) and per-account total matches the
// untagged journal 100%, then split only the non-VAT, non-counter lines by costObject (#13187).
export function buildTaggedInvoiceJournal(
  direction: DocumentDirection,
  lines: ReadonlyArray<PurchaseProposal['lines'][number]>,
  vatTotal: string,
  memo: string,
  regime?: string,
): TaggedJournalLineDraft[] {
  const canonicalJournal = invoiceJournal(direction, [...lines], vatTotal, memo, regime);
  const intl = regime !== undefined && isInternationalRegime(regime);
  const sale = direction === 'sale';
  const counterAccount = intl
    ? accountFor(regime, sale ? 'accounts_receivable' : 'accounts_payable')
    : sale
      ? RECEIVABLE_ACCOUNT
      : PAYABLE_ACCOUNT;
  const vatPrefix = intl ? accountFor(regime, sale ? 'vat_output' : 'vat_input') : sale ? '3331' : '133';
  const revenueRoot = intl ? accountFor(regime, 'operating_revenue') : '511';
  const deductionAccount = intl ? accountFor(regime, 'sales_deductions') : regime === 'tt99' ? '521' : null;

  const isVatLine = (code: string) => (intl ? code === vatPrefix : code.startsWith(vatPrefix));
  const normalizeTag = (raw: CostObjectTag | null | undefined): CostObjectTag | null =>
    raw ? { kind: raw.kind, code: raw.code.trim().toUpperCase(), ...(raw.id ? { id: raw.id } : {}) } : null;
  const tagKey = (tag: CostObjectTag | null) => JSON.stringify([tag?.kind ?? null, tag?.code ?? null, tag?.id ?? null]);

  // Group input lines by effective account (matching canonicalJournal's net-negative deduction move).
  const byAccount = new Map<string, Array<{ amount: ReturnType<typeof money>; costObject: CostObjectTag | null }>>();
  const accountTotals = new Map<string, ReturnType<typeof money>>();
  for (const line of lines) {
    const amt = money(line.amount);
    const list = byAccount.get(line.account) ?? [];
    list.push({ amount: amt, costObject: normalizeTag(line.costObject) });
    byAccount.set(line.account, list);
    accountTotals.set(line.account, (accountTotals.get(line.account) ?? money(0)).plus(amt));
  }

  // Remap accounts whose net sum moved to the sales deduction account in canonicalJournal.
  // Keep each source revenue account for positive groups so a net-negative mixed-sign TT99/Global
  // sale posts Cr 511/4000 for positive groups and Dr 521/4100 only for negative groups (never Cr 521).
  const effectiveLinesByAccount = new Map<string, Array<{ amount: ReturnType<typeof money>; costObject: CostObjectTag | null; sourceAccount: string }>>();
  const emittedAccounts = new Set<string>(canonicalJournal.map((j) => j.accountCode));
  const zeroNetExtraAccounts: string[] = [];
  for (const [acct, items] of byAccount.entries()) {
    const net = accountTotals.get(acct) ?? money(0);
    const movedToDeduction = sale && deductionAccount !== null && acct.startsWith(revenueRoot) && net.isNegative();
    const targetAcct = movedToDeduction ? deductionAccount : acct;
    const targetList = effectiveLinesByAccount.get(targetAcct) ?? [];
    targetList.push(...items.map((item) => ({ ...item, sourceAccount: acct })));
    effectiveLinesByAccount.set(targetAcct, targetList);
    if (!emittedAccounts.has(targetAcct) && !isVatLine(targetAcct) && targetAcct !== counterAccount) {
      zeroNetExtraAccounts.push(targetAcct);
    }
  }

  const pushTagGroup = (
    out: Array<Omit<TaggedJournalLineDraft, 'lineNo'>>,
    accountCode: string,
    memoText: string,
    costObject: CostObjectTag | null,
    value: ReturnType<typeof money>,
    sourceAccount: string,
  ) => {
    const isRevenueSource = sale && deductionAccount !== null && (accountCode === deductionAccount || accountCode.startsWith(revenueRoot) || sourceAccount.startsWith(revenueRoot));
    // Under TT99/Global, route every negative revenue tag group to 521/4100 (and positive groups back to source 511x/4000)
    // so Dr 511x never sits beside Dr 521 in the same entry where B02's skipEntriesTouching(['521']) would drop it.
    const targetCode = isRevenueSource
      ? value.isNegative()
        ? deductionAccount
        : value.isPositive() && accountCode === deductionAccount
          ? sourceAccount
          : accountCode
      : accountCode;
    const tagField = costObject ? { costObject } : {};
    if (sale) {
      out.push(
        value.isNegative()
          ? { accountCode: targetCode, debit: toMoney(value.negated()), credit: '0', memo: memoText, ...tagField }
          : { accountCode: targetCode, debit: '0', credit: toMoney(value), memo: memoText, ...tagField },
      );
    } else {
      out.push(
        value.isNegative()
          ? { accountCode: targetCode, debit: '0', credit: toMoney(value.negated()), memo: memoText, ...tagField }
          : { accountCode: targetCode, debit: toMoney(value), credit: '0', memo: memoText, ...tagField },
      );
    }
  };

  const out: Array<Omit<TaggedJournalLineDraft, 'lineNo'>> = [];
  const processedAccounts = new Set<string>();
  for (const entry of canonicalJournal) {
    if (entry.accountCode === counterAccount || isVatLine(entry.accountCode)) {
      out.push({ accountCode: entry.accountCode, debit: entry.debit, credit: entry.credit, memo: entry.memo });
      continue;
    }

    // buildSalesJournal can emit two lines for 521 (a direct 521 line plus an auto-routed negative 511 line).
    // Process each account's tag-split groups exactly once so deductions are never doubled.
    if (processedAccounts.has(entry.accountCode)) continue;
    processedAccounts.add(entry.accountCode);

    const candidates = effectiveLinesByAccount.get(entry.accountCode);
    if (!candidates || candidates.length === 0) {
      out.push({ accountCode: entry.accountCode, debit: entry.debit, credit: entry.credit, memo: entry.memo });
      continue;
    }

    const byTag = new Map<string, { costObject: CostObjectTag | null; value: ReturnType<typeof money>; sourceAccount: string }>();
    for (const c of candidates) {
      const k = `${c.sourceAccount}:${tagKey(c.costObject)}`;
      const prev = byTag.get(k);
      if (prev) prev.value = prev.value.plus(c.amount);
      else byTag.set(k, { costObject: c.costObject, value: c.amount, sourceAccount: c.sourceAccount });
    }

    const nonZeroGroups = [...byTag.entries()]
      .filter(([, g]) => !g.value.isZero())
      .sort(([a], [b]) => a.localeCompare(b));

    if (nonZeroGroups.length <= 1) {
      const soleTag = nonZeroGroups[0]?.[1].costObject ?? null;
      out.push({
        accountCode: entry.accountCode,
        debit: entry.debit,
        credit: entry.credit,
        memo: entry.memo,
        ...(soleTag ? { costObject: soleTag } : {}),
      });
      continue;
    }

    // Split the canonical line across distinct cost objects while keeping exact per-account net parity.
    for (const [, g] of nonZeroGroups) {
      pushTagGroup(out, entry.accountCode, entry.memo, g.costObject, g.value, g.sourceAccount);
    }
  }

  // Emit tagged groups for any account whose lines netted to zero across opposing cost objects so no tag is lost.
  for (const acct of zeroNetExtraAccounts.sort()) {
    const candidates = effectiveLinesByAccount.get(acct) ?? [];
    const byTag = new Map<string, { costObject: CostObjectTag | null; value: ReturnType<typeof money>; sourceAccount: string }>();
    for (const c of candidates) {
      const k = `${c.sourceAccount}:${tagKey(c.costObject)}`;
      const prev = byTag.get(k);
      if (prev) prev.value = prev.value.plus(c.amount);
      else byTag.set(k, { costObject: c.costObject, value: c.amount, sourceAccount: c.sourceAccount });
    }
    const nonZeroGroups = [...byTag.entries()]
      .filter(([, g]) => !g.value.isZero())
      .sort(([a], [b]) => a.localeCompare(b));
    if (nonZeroGroups.length > 1) {
      for (const [, g] of nonZeroGroups) {
        pushTagGroup(out, acct, memo, g.costObject, g.value, g.sourceAccount);
      }
    }
  }

  return out.map((d, i) => ({ lineNo: i + 1, ...d }));
}

// The books a document is posted under: the entity's books row in force on the day of the entry. A sale always names the regime (#3712 slice 4: a Circular 99 sale debits its revenue deductions to 521); a purchase only
// when it is not TT133 2026.1 (#1403), so every TT133 proposal stays as it was. A proposal that carries a regime is posted only while the entity's books are still that regime and chart version.
// The entity is the one already resolved, and the caller has locked its books (lockBooks) when it posts.
async function documentBooks(ctx: CommandContext, direction: DocumentDirection, legalEntityId: string, date: string): Promise<BooksOn | undefined> {
  const books = await booksOn(ctx, legalEntityId, date);
  return direction === 'sale' || !isTt133Books(books) ? books : undefined;
}

// The legal entity a proposal was stamped with (#1538: the entity of the reading it came from), none for a call that is not an approval.
async function proposalEntity(ctx: CommandContext): Promise<string | undefined> {
  if (!ctx.proposalId) return undefined;
  const row = await ctx.trx.selectFrom('ludy_kernel.proposal').select('legal_entity_id').where('org_id', '=', ctx.orgId).where('id', '=', ctx.proposalId).executeTakeFirst();
  return row?.legal_entity_id ?? undefined;
}

// Fallback counterparty name when a tax-codeless invoice or opening balance omits the name, shared with extraction lookup so both resolve the same party.
export function fallbackPartyName(direction: DocumentDirection): string {
  return direction === 'sale' ? 'Khách hàng chưa rõ tên' : 'Nhà cung cấp chưa rõ tên';
}

// Locks an existing party (and its kept party when merged, in ascending id order matching kernel.party.mark_duplicate)
// FOR SHARE before any lock is taken on the duplicate alone, so later canonicalPartyId locks never invert lock order.
async function lockExistingParty(
  ctx: CommandContext,
  existing: { id: string; duplicate_of: string | null },
  expectedTaxCode: string,
): Promise<string> {
  const id = existing.id.toLowerCase();
  const guessKept = existing.duplicate_of ? existing.duplicate_of.toLowerCase() : null;
  const ids = guessKept && guessKept !== id ? [id, guessKept].sort() : [id];
  const locked = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', 'duplicate_of', 'tax_code'])
    .where('org_id', '=', ctx.orgId)
    .where('id', 'in', ids)
    .orderBy('id')
    .forShare()
    .execute();
  const row = locked.find((r) => r.id.toLowerCase() === id);
  if (!row || (row.duplicate_of?.toLowerCase() ?? null) !== guessKept || row.tax_code !== expectedTaxCode) {
    throw new DomainError('PARTY_CHANGING', 409, 'Đối tác này đang được gộp hoặc tách; hãy thử lại');
  }
  return id;
}

// The party of the invoice in Ludy's books: the supplier of a purchase, the customer of a sale. Matched by tax code,
// or by name when the invoice gives none. Opening balances per party (#689) find or create theirs the same way.
export async function upsertParty(ctx: CommandContext, ref: PurchaseProposal['seller'], direction: DocumentDirection): Promise<string> {
  const taxCode = parseTaxCode(ref.taxCode)?.normalized ?? null;
  const name = ref.name.trim() || fallbackPartyName(direction);
  // The party found is locked for share until this transaction ends: a journal line of an opening balance names it without a foreign key, so without the lock
  // a change of its kind (#2438, kernel.party.update checks that nothing points at the party) could commit between that check and the line.
  // For tax-code lookups, read unlocked first and then lock [id, duplicate_of] in id order so a merged duplicate locks its kept party before itself.
  if (taxCode) {
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'duplicate_of'])
      .where('org_id', '=', ctx.orgId)
      .where('tax_code', '=', taxCode)
      .executeTakeFirst();
    if (existing) return lockExistingParty(ctx, existing, taxCode);
    // A member limited to some legal entities may not see a company the org already knows under this tax code (#1280):
    // the kernel links that party to the member's entities and it is used (a person's party needs an owner to link it).
    if (ctx.actor.type === 'user') {
      const linked = await ctx.run<{ partyId: string | null }>('kernel.party.link_for_tax_code', { taxCode });
      if (linked.partyId) {
        const linkedRow = await ctx.trx
          .selectFrom('ludy_kernel.party')
          .select(['id', 'duplicate_of'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', linked.partyId.toLowerCase())
          .executeTakeFirst();
        if (linkedRow) return lockExistingParty(ctx, linkedRow, taxCode);
        return linked.partyId.toLowerCase();
      }
    }
  } else {
    // findPartyByName already filters `duplicate_of IS NULL` and locks that single party FOR SHARE.
    const existing = await findPartyByName(ctx, name, { lock: true });
    if (existing) return existing.id.toLowerCase();
  }
  // The id is given here and the row inserted without RETURNING: the link a member limited to some entities gets for its
  // new party (party_link_new) is not visible to the same statement's RETURNING check.
  const created = { id: randomUUID() };
  await ctx.trx
    .insertInto('ludy_kernel.party')
    .values({
      id: created.id,
      org_id: ctx.orgId,
      name,
      tax_code: taxCode,
      address: ref.address,
      email: ref.email,
      phone: ref.phone,
      source_trust: 'external',
      verified_at: ctx.now,
      verified_by: ctx.actor.type === 'user' ? ctx.actor.userId : null,
    })
    .execute();
  await ctx.activity('kernel.party', created.id, 'party.created', direction === 'sale' ? 'Thêm khách hàng' : 'Thêm nhà cung cấp');
  return created.id;
}

// The voided document of this invoice that no later document has replaced yet, or null. There is at most one: every
// document of an invoice but the first replaces a voided one, each at most once. The same invoice is the same supplier,
// series and number for a purchase, and the same series and number for a sale (the org numbers its own invoices), in
// the legal entity the invoice is recorded in (#1280: a document stays in its entity).
async function replaceableDocument(
  ctx: CommandContext,
  legalEntityId: string,
  direction: DocumentDirection,
  partyId: string,
  series: string,
  number: string,
): Promise<string | null> {
  let query = ctx.trx
    .selectFrom('ludy_finance.purchase_document as d')
    .innerJoin('ludy_finance.purchase_document_void as v', (join) => join.onRef('v.org_id', '=', 'd.org_id').onRef('v.document_id', '=', 'd.id'))
    .select('d.id')
    .where('d.org_id', '=', ctx.orgId)
    .where('d.legal_entity_id', '=', legalEntityId)
    .where('d.direction', '=', direction)
    .where('d.invoice_series', '=', series)
    .where('d.invoice_number', '=', number)
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('ludy_finance.purchase_document as n')
            .select('n.id')
            .whereRef('n.org_id', '=', 'd.org_id')
            .whereRef('n.replaces_document_id', '=', 'd.id'),
        ),
      ),
    );
  if (direction === 'purchase') query = query.where('d.party_id', '=', partyId);
  const row = await query.limit(1).executeTakeFirst();
  return row?.id ?? null;
}

// The document of the invoice a replacement or an adjustment corrects (#916), read under a transaction-level advisory
// lock on that invoice, so two corrections of it approved at once take turns (documents are append-only, so their rows
// cannot be locked); a reversal of it asked for meanwhile still meets the one-reversal-per-entry index. It is the
// latest document of that invoice (same direction,
// same supplier for a purchase), with whether it is voided and its entry. A replacement links to it whether it is in
// force (this approval voids it) or already voided by a reversal and replaced by nothing yet; an adjustment links only
// to one in force. The database checks the link again (check_document_corrects). Only a document of the same legal
// entity (#1280) is corrected.
async function correctedDocument(ctx: CommandContext, legalEntityId: string, direction: DocumentDirection, partyId: string, related: RelatedInvoiceRef) {
  const key = `ludy_finance.invoice_correction:${ctx.orgId}:${legalEntityId}:${direction}:${direction === 'sale' ? '' : partyId}:${related.series}/${related.number}`;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(ctx.trx);
  let query = ctx.trx
    .selectFrom('ludy_finance.purchase_document as d')
    .select(['d.id', 'd.invoice_date'])
    .select((eb) => [
      eb
        .exists(eb.selectFrom('ludy_finance.purchase_document_void as v').select('v.document_id').whereRef('v.org_id', '=', 'd.org_id').whereRef('v.document_id', '=', 'd.id'))
        .as('voided'),
      eb
        .exists(
          eb
            .selectFrom('ludy_finance.purchase_document as r')
            .select('r.id')
            .whereRef('r.org_id', '=', 'd.org_id')
            .whereRef('r.corrects_document_id', '=', 'd.id')
            .where('r.correction_kind', '=', 'replacement'),
        )
        .as('replaced'),
    ])
    .where('d.org_id', '=', ctx.orgId)
    .where('d.legal_entity_id', '=', legalEntityId)
    .where('d.direction', '=', direction)
    .where('d.invoice_series', '=', related.series)
    .where('d.invoice_number', '=', related.number);
  if (direction === 'purchase') query = query.where('d.party_id', '=', partyId);
  const document = await query.orderBy('d.created_at', 'desc').orderBy('d.id', 'desc').limit(1).executeTakeFirst();
  if (!document) return null;
  if (related.kind === 'adjustment') return document.voided ? null : { id: document.id, inForce: true };
  if (document.replaced) return null;
  return { id: document.id, inForce: !document.voided };
}

// The posted entry of a document in force, which a replacement reverses.
async function documentEntry(ctx: CommandContext, documentId: string) {
  const entry = await ctx.trx
    .selectFrom('ludy_finance.journal_entry as e')
    .select(['e.id', 'e.entry_date', 'e.description', 'e.source_type', 'e.source_id', 'e.legal_entity_id'])
    .where('e.org_id', '=', ctx.orgId)
    .where('e.source_type', '=', 'finance.purchase_document')
    .where('e.source_id', '=', documentId)
    .where('e.reverses_entry_id', 'is', null)
    .where(latestRevision('e'))
    .executeTakeFirst();
  if (!entry) throw new DomainError('INTERNAL', 500, 'Không tìm thấy bút toán của hóa đơn gốc');
  return entry;
}

// A sale must be the org's own invoice, and a purchase must not be: the org's tax code (kernel.org.set_tax_code) is
// read again here, so a proposal raised before it was set or changed cannot book an invoice on the wrong side. The
// tenant row is read FOR SHARE until commit, so a concurrent kernel.org.set_tax_code waits for this posting.
async function assertDirection(ctx: CommandContext, payload: PurchaseProposal, legalEntityId: string): Promise<void> {
  // What the invoice is to the books of the entity it is booked in (#2502, #686): that entity's sale (its code or a branch of it), a purchase (a stranger's, or another
  // entity's of the org when this one is its buyer), or another entity's sale. The org's code and the entities' are read FOR SHARE, so a change of one waits for this posting.
  const reading = readSeller({ seller: payload.seller.taxCode, buyer: payload.buyer.taxCode, entityId: legalEntityId }, await loadOwnTaxCodes(ctx, { lockTenant: true }));
  if (directionOf(payload) === 'sale' && reading === 'sale_other_entity') {
    throw new DomainError('SALE_OTHER_ENTITY', 422, 'Hóa đơn này do một pháp nhân khác của tổ chức phát hành nên không ghi vào sổ của pháp nhân đang chọn được; hãy từ chối đề xuất này rồi tải lại tệp vào đúng pháp nhân');
  }
  if (directionOf(payload) === 'sale' && reading === 'purchase') {
    throw new DomainError('NOT_OWN_SALE', 422, 'Mã số thuế người bán không phải mã số thuế của tổ chức nên không ghi sổ như hóa đơn bán ra được; hãy kiểm tra mã số thuế trong Cài đặt rồi đọc lại tệp');
  }
  if (directionOf(payload) === 'purchase' && reading !== 'purchase') {
    throw new DomainError('OWN_INVOICE', 422, 'Người bán là chính tổ chức nên đây là hóa đơn bán ra; hãy đọc lại tệp để ghi sổ như hóa đơn bán ra');
  }
}

// A posting date other than the invoice date (#478), checked before anything is written: only for a purchase, never
// before the invoice date, never after today in Vietnam (`today` by the database clock, as lock_period() counts
// months). Whether the invoice's own date is closed (its month locked, or on or before the opening entry) is checked
// once the entry is posted (lateReason), under the lock the posting guard holds. The guard itself refuses a posting date
// inside the locked months or on or before the opening entry.
// The first amount a proposal books that exceeds the book currency's minor-unit scale (a line or a total), or null.
// A foreign-currency invoice's booked amounts are its book-currency conversion, so they are read the same way.
export function belowOneDongBooked(payload: Pick<PurchaseProposal, 'invoice' | 'lines'>, bookCurrency: string = BOOK_CURRENCY): string | null {
  const units = minorUnits(bookCurrency.trim().toUpperCase());
  const amounts = [...payload.lines.map((l) => l.amount), payload.invoice.subtotal, payload.invoice.vatTotal, payload.invoice.total];
  return amounts.find((a) => money(a).decimalPlaces() > units) ?? null;
}

// The refusal of an invoice with an amount below the book currency's minor unit (#1282, #11182). Extraction rounds one it can
// (#2235), so this holds an invoice that cannot be rounded and a proposal stored before the rounding; nothing is rounded here.
export function amountBelowDongError(amount: string | null, bookCurrency: string = BOOK_CURRENCY): DomainError {
  const currency = bookCurrency.trim().toUpperCase();
  const shown = amount === null ? '' : ` (${amount})`;
  const message =
    currency === BOOK_CURRENCY
      ? `Hóa đơn có số tiền lẻ dưới một đồng${shown}, mà sổ VND không ghi số lẻ, nên chưa ghi sổ được. Hệ thống không tự làm tròn về đồng được; có thể từ chối đề xuất và xin người bán hóa đơn điều chỉnh.`
      : `Hóa đơn có số tiền lẻ vượt quá số chữ số thập phân của ${currency}${shown}, nên chưa ghi sổ được. Hệ thống không tự làm tròn được; có thể từ chối đề xuất và xin người bán hóa đơn điều chỉnh.`;
  return new DomainError(
    'AMOUNT_BELOW_DONG',
    422,
    message,
    amount === null ? undefined : { amount },
  );
}

export function latePostingRefusal(direction: DocumentDirection, issueDate: string, postingDate: string, today: string): DomainError | null {
  if (direction === 'sale') {
    return new DomainError('POSTING_DATE_NOT_ALLOWED', 422, 'Hóa đơn bán ra ghi sổ theo ngày lập hóa đơn, không chọn được ngày ghi sổ khác', { postingDate });
  }
  if (postingDate < issueDate) {
    return new DomainError('POSTING_DATE_NOT_ALLOWED', 422, `Ngày ghi sổ không được trước ngày hóa đơn ${dateLabel(issueDate)}`, { postingDate, issueDate });
  }
  if (postingDate > today) {
    return new DomainError('POSTING_DATE_IN_FUTURE', 422, `Ngày ghi sổ ${dateLabel(postingDate)} chưa tới; hãy chọn một ngày từ hôm nay trở về trước`, { postingDate });
  }
  return null;
}

// Why the invoice may not post on its own date, so a later posting date is allowed: its month is locked (#478), or it is
// dated on or before the org's opening entry in force (#366). Otherwise the entry stays on the invoice date, as before
// #478. Read after the posting: the posted entry holds the org's period_lock row FOR SHARE until commit (the guard on
// journal_entry), and both a lock and an opening entry need it FOR UPDATE, so neither moves before this posting commits.
// The lock and the opening entry are those of the legal entity the invoice is posted in (#1280).
async function lateReason(ctx: CommandContext, legalEntityId: string, issueDate: string, postingDate: string): Promise<'locked' | 'opening'> {
  const row = await ctx.trx
    .selectFrom('ludy_finance.period_lock')
    .select('locked_through')
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .executeTakeFirst();
  const lockedThrough = row?.locked_through ?? null;
  if (lockedThrough !== null && issueDate <= lockedThrough) return 'locked';
  const openingDate = await liveOpeningDate(ctx, legalEntityId);
  if (openingDate !== null && issueDate <= openingDate) return 'opening';
  throw new DomainError(
    'POSTING_DATE_NOT_ALLOWED',
    422,
    `Tháng của hóa đơn ngày ${dateLabel(issueDate)} chưa khóa sổ và ngày đó sau ngày số dư đầu kỳ, nên bút toán ghi theo ngày hóa đơn; hãy duyệt mà không chọn ngày ghi sổ khác`,
    { postingDate, issueDate, lockedThrough, openingDate },
  );
}

// A sale line goes to a revenue account and a purchase line never does (#430, isRevenueAccount); the database holds
// every writer to the same rule (ludy_finance.check_line_direction). Checked here first to name the line.
function assertDirectionAccounts(direction: DocumentDirection, lines: ReadonlyArray<Pick<ProposedLine, 'lineNo' | 'account'>>, regime?: string): void {
  for (const line of lines) {
    if (direction === 'sale' && !isRevenueAccount(line.account, regime)) {
      throw new DomainError(
        'NOT_REVENUE_ACCOUNT',
        422,
        regime && isInternationalRegime(regime)
          ? `Line ${line.lineNo} is revenue and must post to a revenue account (4000-4900, 7000, 7050, or 2300), not ${line.account}`
          : `Dòng ${line.lineNo} là doanh thu nên phải ghi vào tài khoản doanh thu (511, 515, 711, 3387 hoặc tài khoản con của chúng), không phải ${line.account}`,
        { lineNo: line.lineNo, account: line.account },
      );
    }
    if (direction === 'purchase' && isRevenueAccount(line.account, regime)) {
      throw new DomainError(
        'REVENUE_ACCOUNT_ON_PURCHASE',
        422,
        regime && isInternationalRegime(regime)
          ? `Line ${line.lineNo} is a purchase and must not post to revenue account ${line.account}`
          : `Dòng ${line.lineNo} là hàng hóa, dịch vụ mua vào nên không ghi vào tài khoản doanh thu ${line.account}; hãy chọn tài khoản chi phí, hàng hóa hoặc tài sản`,
        { lineNo: line.lineNo, account: line.account },
      );
    }
  }
}

// An invoice goes to the books only with an account on every line (#2091): a line no rule matched carries a placeholder
// no chart holds, and the reviewer names the line to classify.
function assertClassified(lines: ReadonlyArray<Pick<ProposedLine, 'lineNo' | 'account' | 'accountRule'>>): void {
  const waiting = lines.filter(isUnclassifiedLine).map((l) => l.lineNo);
  if (waiting.length === 0) return;
  throw new DomainError(
    'ACCOUNT_UNCLASSIFIED',
    422,
    `Còn ${waiting.length} dòng chưa phân loại (dòng ${waiting.slice(0, 20).join(', ')}${waiting.length > 20 ? ', ...' : ''}): không khớp quy tắc nào; hãy chọn tài khoản cho từng dòng khi sửa đề xuất rồi duyệt lại`,
    { lines: waiting.slice(0, 20), count: waiting.length },
  );
}

export const revisePurchase = defineCommand({
  name: 'finance.purchase.revise',
  input: z.object({
    payload: zPurchaseProposal,
    // account: the account a line is posted to (expense/asset on a purchase line, revenue on a sale line; #430).
    lineAccounts: z.array(zLineAccount).max(1000),
    // The rate of a foreign-currency invoice read without one (#918): the proposal is converted to VND at it.
    exchangeRate: zExchangeRate.optional(),
    // The legal entity whose books the invoice is recorded in (#1280): the editor must see it; approval posts it there.
    // Only the proposal's own since #1764: kernel.proposal.edit and the database refuse another.
    legalEntityId: zId.optional(),
    // Optional payment due date for purchase invoices (#4395): null clears it, undefined keeps the current value.
    dueDate: zLocalDate.nullable().optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'proposal_revision',
  revises: 'finance.purchase.record',
  handler: async (ctx, { payload: before, lineAccounts, exchangeRate, legalEntityId, dueDate }) => {
    const currentDueDate = before.invoice.dueDate ?? null;
    const changesDueDate = dueDate !== undefined && dueDate !== currentDueDate;
    if (dueDate !== undefined) {
      // A sale has no payment due date to set or to clear: null is refused too, not taken as "no change" (#5257).
      if (directionOf(before) === 'sale') {
        throw new DomainError('DUE_DATE_PURCHASE_ONLY', 422, 'Chỉ hóa đơn mua mới có hạn thanh toán');
      }
      if (dueDate !== null && dueDate < before.invoice.issueDate) {
        throw new DomainError('INVALID_DUE_DATE', 422, 'Hạn thanh toán không được trước ngày lập hóa đơn');
      }
    }
    const bookCurrency = exchangeRate ? await orgBookCurrency(ctx) : BOOK_CURRENCY;
    const rated = exchangeRate ? withEnteredRate(before, exchangeRate, bookCurrency) : before;
    const movesEntity = legalEntityId !== undefined && legalEntityId !== before.legalEntityId;
    const withEntity = movesEntity ? { ...rated, legalEntityId: await resolveLegalEntity(ctx, legalEntityId) } : rated;
    const payload = changesDueDate
      ? { ...withEntity, invoice: { ...withEntity.invoice, dueDate, dueDateSource: 'entered' as const } }
      : withEntity;
    const lineNos = new Set(payload.lines.map((l) => l.lineNo));
    if (lineAccounts.some((l) => !lineNos.has(l.lineNo))) throw new DomainError('UNKNOWN_LINE', 422, 'Có dòng không thuộc hóa đơn này');
    const overrides = new Map(lineAccounts.map((l) => [l.lineNo, l]));
    const chosen: Array<{ lineNo: number; account: string }> = [];
    let costObjectChanged = false;
    const sameTag = (a: CostObjectTag | null | undefined, b: CostObjectTag | null | undefined): boolean => {
      if (!a && !b) return true;
      if (!a || !b) return false;
      return a.kind === b.kind && a.code.trim().toUpperCase() === b.code.trim().toUpperCase() && (a.id ?? null) === (b.id ?? null);
    };
    const lines = payload.lines.map((raw) => {
      const { debitAccount, ...clean } = raw as (typeof payload.lines)[number] & { debitAccount?: string };
      const currentAccount = clean.account ?? debitAccount;
      const override = overrides.get(clean.lineNo);
      const account = override?.account;
      const accountMoved = Boolean(account && account !== currentAccount);
      const tagProvided = override !== undefined && override.costObject !== undefined;
      const nextTag: CostObjectTag | null | undefined = tagProvided
        ? override.costObject
          ? { kind: override.costObject.kind, code: override.costObject.code.trim().toUpperCase(), ...(override.costObject.id ? { id: override.costObject.id } : {}) }
          : null
        : clean.costObject;
      const tagMoved = tagProvided && !sameTag(clean.costObject, nextTag);
      if (tagMoved) costObjectChanged = true;
      if (!accountMoved && !tagMoved) {
        return debitAccount === undefined ? clean : { ...clean, account: currentAccount as string };
      }
      if (!accountMoved) {
        const baseLine = debitAccount === undefined ? clean : { ...clean, account: currentAccount as string };
        return { ...baseLine, costObject: nextTag };
      }
      chosen.push({ lineNo: clean.lineNo, account: account as string });
      // The learned rule the line came with is remembered (#2379), so the rule's corrections can be counted; a line a
      // person changes twice keeps the first rule's id.
      const was = clean.accountRule;
      const corrected = was?.source === 'learned' ? was.ruleId : was?.source === 'user' ? was.correctedRuleId : undefined;
      return {
        ...clean,
        account: account as string,
        ...(tagProvided ? { costObject: nextTag } : {}),
        reason: 'Người dùng chọn',
        accountRule: { source: 'user' as const, ...(corrected ? { correctedRuleId: corrected } : {}) },
      };
    });
    if (chosen.length === 0 && !costObjectChanged && !exchangeRate && !movesEntity && !changesDueDate) return { changed: false as const, payload };
    // In the chart of the entity's books on the invoice's date (#1403): the entity of the proposal, else the one resolved for the caller.
    const reviseEntity = await resolveLegalEntity(ctx, payload.legalEntityId ?? (await proposalEntity(ctx)));
    // The books are read under the entity's lock: a switch of regime cannot commit between this read and the revision's own commit.
    await lockBooks(ctx, reviseEntity);
    const books = await documentBooks(ctx, directionOf(payload), reviseEntity, payload.invoice.issueDate);
    const regime = books?.regime;
    // The accounts the user picked now; the others are checked again when the proposal is approved.
    if (chosen.length > 0) {
      assertDirectionAccounts(directionOf(payload), chosen, regime);
      await assertUsableAccounts(ctx, chosen.map((l) => l.account), { legalEntityId: reviseEntity, date: payload.invoice.issueDate });
    }
    // The accounts check (#2091) names the lines still waiting for an account, so it follows the picks: the
    // proposal carries one only when extraction found a line no rule matched.
    const classification = payload.checks.some((c) => c.id === 'accounts') ? classificationCheck(lines) : null;
    const checks = classification ? payload.checks.map((c) => (c.id === 'accounts' ? classification : c)) : payload.checks;
    // Only the lines a person changed are checked above, so a purchase is revised only under the regime it carries: stamping another one here would let
    // the lines left alone pass as the other circular's accounts (a sale always names the regime in force, as before).
    if (directionOf(payload) === 'purchase' && reviseRegimeRefused({ regime: payload.regime, version: payload.chartVersion }, books)) {
      throw booksRegimeChanged(payload.regime, regime, { proposed: payload.chartVersion, current: books?.version });
    }
    const reviseMemo = journalMemo(payload);
    const revisedJournal: JournalLineDraft[] = lines.some((l) => l.costObject != null)
      ? buildTaggedInvoiceJournal(directionOf(payload), lines, payload.invoice.vatTotal, reviseMemo, regime).map(({ costObject: _co, ...rest }) => rest)
      : invoiceJournal(directionOf(payload), lines, payload.invoice.vatTotal, reviseMemo, regime);
    const revised = { ...payload, lines, checks, ...(books ? { regime: books.regime, chartVersion: books.version } : {}), journal: revisedJournal };
    return { changed: true as const, payload: revised };
  },
});

// The currency check of a proposal converted at a rate a user entered (#918, #11182): a warning naming the rate.
export function enteredRateCheck(currency: string, rate: string, bookCurrency: string = BOOK_CURRENCY) {
  const book = bookCurrency.trim().toUpperCase();
  return {
    id: 'currency',
    status: 'warn' as const,
    code: 'currency.rate_entered',
    params: { currency, rate },
    message: `Hóa đơn bằng ${currency}; ghi sổ bằng ${book} theo tỷ giá ${rate} do người dùng nhập`,
  };
}

// A foreign-currency proposal without a rate, converted to book currency at the one the accountant entered (#918, #11182).
// Its failed currency check becomes a warning naming the rate, so the approver (never the person who entered it, P10) sees it.
function withEnteredRate(payload: PurchaseProposal, rate: string, bookCurrency: string = BOOK_CURRENCY): PurchaseProposal {
  const book = bookCurrency.trim().toUpperCase();
  const currency = payload.invoice.currency.trim().toUpperCase();
  if (currency === book || payload.invoice.foreign || !/^[A-Z]{3}$/.test(currency)) {
    throw new DomainError('RATE_NOT_EDITABLE', 422, 'Chỉ nhập tỷ giá cho hóa đơn ngoại tệ chưa có tỷ giá');
  }
  type Line = PurchaseProposal['lines'][number];
  const { invoice, foreign } = convertInvoice<Line, PurchaseProposal['invoice'] & { lines: Line[] }>(
    { ...payload.invoice, lines: payload.lines },
    rate,
    (l) => l.amount,
    (l, amount) => ({ ...l, amount }),
    book,
  );
  const { lines, ...converted } = invoice;
  const check = enteredRateCheck(currency, foreign.rate, book);
  const checks = payload.checks.some((c) => c.id === 'currency') ? payload.checks.map((c) => (c.id === 'currency' ? check : c)) : [check, ...payload.checks];
  return { ...payload, invoice: { ...converted, foreign: { ...foreign, source: 'entered' } }, lines, checks };
}

export const recordPurchase = defineCommand({
  name: 'finance.purchase.record',
  input: z.object({
    payload: zPurchaseProposal,
    acceptFailedChecks: z.boolean().default(false),
    // The approver's posting date for an invoice dated in a locked month (#478); omitted, the invoice date.
    postingDate: zLocalDate.optional(),
  }),
  risk: 'R3',
  sideEffect: 'financial',
  access: 'proposal',
  // The kind extraction gives its proposals (extract.ts).
  proposalKind: 'finance.purchase',
  handler: async (ctx, { payload, acceptFailedChecks, postingDate }) => {
    const { invoice } = payload;
    const direction = directionOf(payload);
    const sale = direction === 'sale';
    if (!sale && invoice.dueDate !== undefined && invoice.dueDate !== null && invoice.dueDate < invoice.issueDate) {
      throw new DomainError('INVALID_DUE_DATE', 422, 'Hạn thanh toán không được trước ngày lập hóa đơn');
    }
    // Posted later than its invoice date (#478); the invoice date itself is the ordinary case.
    const lateDate = postingDate !== undefined && postingDate !== invoice.issueDate ? postingDate : null;
    if (lateDate) {
      // Today by the database clock, as lock_period() counts it (period-lock.ts databaseToday).
      const refusal = latePostingRefusal(direction, invoice.issueDate, lateDate, await databaseToday(ctx.trx));
      if (refusal) throw refusal;
    }
    // The checks shown in the Inbox are enforced here, not only in the UI.
    // A foreign-currency invoice is recorded only once converted to the org's book currency at a rate (#918, #11182): the
    // invoice's own, or the one the accountant entered on a revision. Its book totals are worked out again from the invoice's own.
    const bookCurrency = await orgBookCurrency(ctx);
    const foreign = invoice.foreign ?? null;
    if (invoice.currency.trim().toUpperCase() !== bookCurrency) {
      if (foreign?.currency !== invoice.currency.trim().toUpperCase()) {
        throw new DomainError('UNSUPPORTED_CURRENCY', 422, 'Hóa đơn ngoại tệ chưa có tỷ giá; hãy nhập tỷ giá khi sửa đề xuất rồi duyệt lại');
      }
      const rate = checkRate(foreign.rate);
      const subtotal = toBookAmount(foreign.subtotal, rate, bookCurrency);
      const vat = toBookAmount(foreign.vatTotal, rate, bookCurrency);
      if (!subtotal.equals(money(invoice.subtotal)) || !vat.equals(money(invoice.vatTotal)) || !subtotal.plus(vat).equals(money(invoice.total))) {
        throw new DomainError('FOREIGN_MISMATCH', 422, `Số tiền quy đổi sang ${bookCurrency} không khớp tỷ giá của hóa đơn`);
      }
    } else if (foreign) {
      throw new DomainError('FOREIGN_MISMATCH', 422, `Hóa đơn ${bookCurrency} không có tỷ giá quy đổi`);
    }
    const failed = payload.checks.filter((c) => c.status === 'fail');
    // An amount below the book currency's minor unit (#1282, #11182): the ledger refuses it rather than round it. Extraction rounds what it can
    // (#2235), so what is left here was not rounded. Read from the amounts being booked, so a proposal stored before the
    // amount_scale check is held here too, before anything is written, and never only at the posting definer.
    const fraction = belowOneDongBooked(payload, bookCurrency);
    if (fraction !== null || failed.some((c) => c.id === 'amount_scale')) {
      throw amountBelowDongError(fraction, bookCurrency);
    }
    if (failed.some((c) => BLOCKING_CHECK_IDS.includes(c.id))) {
      throw new DomainError('CHECKS_BLOCKING', 422, 'Số tiền trên hóa đơn không khớp nhau nên không ghi sổ được; hãy từ chối và xin hóa đơn điều chỉnh');
    }
    if (failed.length > 0 && !acceptFailedChecks) {
      throw new DomainError('CHECKS_FAILED', 422, `Còn ${failed.length} kiểm tra không đạt; hãy xác nhận đã đối chiếu chứng từ gốc`);
    }
    // A line no rule matched has no account until a reviewer picks one (#2091). The warning check does not decide this:
    // the lines do, so a proposal whose check was edited away is held here too.
    assertClassified(payload.lines);
    // Line accounts come from the approved revision; changing them is an edit (kernel.proposal.edit). A sub-account
    // deactivated since the proposal was made is refused here, with its code.
    const { lines } = payload;
    // The entry the approver saw is the entry posted (DESIGN.md 5.1): a document posts under the regime its proposal carries, the one its preview and its accounts were worked out with. A sale raised before the regime
    // was carried has none and keeps the earlier posting (Dr 511). The rules for a purchase are in purchase-regime.ts. Refusals are named errors: the proposal is rejected and read again. Checked before the accounts, which the new chart may not have.
    const postingDay = lateDate ?? invoice.issueDate;
    const regime = payload.regime;
    // The entity whose books the document goes to, resolved first so its books are locked before the first read of them: a switch of regime cannot commit between the regime read here and this approval's own
    // commit (it waits for this approval, or this approval waits for it and reads the new books). The accounts below and the regime are read under that lock.
    const accountsEntity = await resolveLegalEntity(ctx, payload.legalEntityId ?? (await proposalEntity(ctx)));
    await lockBooks(ctx, accountsEntity);
    // The books in force on the day the entry is posted; the vendor default and the learned rules follow them, not the proposal's.
    const postingBooks = regime !== undefined || !sale ? await documentBooks(ctx, direction, accountsEntity, postingDay) : await booksOn(ctx, accountsEntity, postingDay);
    const postingRegime = postingBooks?.regime;
    const effectiveRegime = regime ?? (postingRegime && isInternationalRegime(postingRegime) ? postingRegime : undefined);
    assertDirectionAccounts(direction, lines, effectiveRegime);
    if (regime !== undefined || !sale) {
      if (approvalRegimeRefused({ carried: regime, carriedVersion: payload.chartVersion, current: postingBooks, accounts: lines.map((l) => l.account) })) {
        throw booksRegimeChanged(regime, postingRegime, { proposed: payload.chartVersion, current: postingBooks?.version });
      }
    }
    // The accounts are in the chart of the entity's books on the day of the invoice (the document's lines are checked by the database on that day) and on the day of the entry (its lines are).
    const accountCodes = lines.map((l) => l.account);
    await assertUsableAccounts(ctx, accountCodes, { legalEntityId: accountsEntity, date: invoice.issueDate });
    if (postingDay !== invoice.issueDate) await assertUsableAccounts(ctx, accountCodes, { legalEntityId: accountsEntity, date: postingDay });

    // A foreign-currency invoice says what it was in its entry's description, which the journal and the MISA export
    // show (#918).
    const memo = foreign ? `${journalMemo(payload)} (${foreignNote(foreign)})` : journalMemo(payload);
    const hasCostObjects = lines.some((l) => l.costObject != null);
    const journal: TaggedJournalLineDraft[] = hasCostObjects
      ? buildTaggedInvoiceJournal(direction, lines, invoice.vatTotal, memo, effectiveRegime)
      : invoiceJournal(direction, lines, invoice.vatTotal, memo, effectiveRegime);
    if (!journalIsBalanced(journal)) throw new DomainError('UNBALANCED', 422, 'Bút toán không cân');
    // The payable (purchase) or receivable (sale) booked must equal the invoice total exactly.
    const counterAccount =
      effectiveRegime && isInternationalRegime(effectiveRegime)
        ? accountFor(effectiveRegime, sale ? 'accounts_receivable' : 'accounts_payable')
        : sale
          ? RECEIVABLE_ACCOUNT
          : PAYABLE_ACCOUNT;
    const booked = journal
      .filter((j) => j.accountCode === counterAccount)
      .reduce((acc, j) => (sale ? acc.plus(money(j.debit)).minus(money(j.credit)) : acc.plus(money(j.credit)).minus(money(j.debit))), money(0));
    if (!booked.equals(money(invoice.total))) {
      throw new DomainError('TOTAL_MISMATCH', 422, 'Tổng các dòng và thuế không khớp tổng thanh toán của hóa đơn');
    }

    // The legal entity whose books it goes to (#1280): the revision's, else the proposal's own (#1538: the entity of
    // the reading it came from, where its members see it), else the one resolved for the approver. The approver must
    // see it.
    const stamped = await proposalEntity(ctx);
    const legalEntityId = await resolveLegalEntity(ctx, payload.legalEntityId ?? stamped);
    await assertDirection(ctx, payload, legalEntityId);
    const partyId = await upsertParty(ctx, sale ? payload.buyer : payload.seller, direction);
    // The invoice recorded again after its document was voided by a reversal (#165): the new document names the
    // voided one it replaces. Any other document of the same invoice still in force makes this a duplicate, refused
    // by the database (purchase_document_purchase_invoice_uq, purchase_document_sale_invoice_uq,
    // purchase_document_replaces_uq).
    const replaces = await replaceableDocument(ctx, legalEntityId, direction, partyId, invoice.series, invoice.number);
    // A replacement or an adjustment invoice (#916): link it to the original, and void the original a replacement takes
    // the place of, reversing its entry on the replacement's posting date, before the replacement is recorded.
    const related = invoice.related ?? null;
    const entryDate = lateDate ?? invoice.issueDate;
    const corrected = related ? await correctedDocument(ctx, legalEntityId, direction, partyId, related) : null;
    let voidedOriginal: string | null = null;
    if (related?.kind === 'replacement' && corrected?.inForce) {
      const entry = await documentEntry(ctx, corrected.id);
      if (entryDate < entry.entry_date) {
        throw new DomainError('REPLACEMENT_BEFORE_ORIGINAL', 422, `Hóa đơn thay thế ghi sổ ngày ${dateLabel(entryDate)}, trước ngày ghi sổ của hóa đơn gốc ${dateLabel(entry.entry_date)}`, {
          entryDate,
          originalDate: entry.entry_date,
        });
      }
      await postReversal(ctx, entry, entryDate, `Thay thế bởi hóa đơn ${invoice.series}/${invoice.number}`.slice(0, 500));
      voidedOriginal = corrected.id;
    }
    const document = await ctx.trx
      .insertInto('ludy_finance.purchase_document')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: legalEntityId,
        direction,
        party_id: partyId,
        invoice_series: invoice.series,
        invoice_number: invoice.number,
        invoice_date: invoice.issueDate,
        due_date: sale ? null : (invoice.dueDate ?? null),
        // Upper case: a proposal read before #918 may carry 'vnd', which the CHECK constraint compares with 'VND'.
        currency: invoice.currency.toUpperCase(),
        ...(foreign
          ? {
              exchange_rate: foreign.rate,
              exchange_rate_source: foreign.source,
              foreign_subtotal: foreign.subtotal,
              foreign_vat_amount: foreign.vatTotal,
              foreign_total: foreign.total,
            }
          : {}),
        subtotal: invoice.subtotal,
        vat_amount: invoice.vatTotal,
        total: invoice.total,
        payment_method: invoice.paymentMethod,
        tax_authority_code: invoice.taxAuthorityCode,
        source_file_id: payload.sourceFileId,
        proposal_id: ctx.proposalId,
        created_by: ctx.actor.type === 'user' ? ctx.actor.userId : null,
        replaces_document_id: replaces,
        ...(related
          ? {
              correction_kind: related.kind,
              corrects_document_id: corrected?.id ?? null,
              corrected_series: related.series,
              corrected_number: related.number,
              corrected_date: related.issueDate,
            }
          : {}),
      })
      .returning('id')
      .executeTakeFirst()
      .catch((error: { code?: string }) => {
        if (error?.code === '23505') throw new DomainError('DUPLICATE_INVOICE', 409, 'Hóa đơn này đã được ghi sổ');
        throw error;
      });
    if (!document) throw new DomainError('INTERNAL', 500, 'Không ghi được chứng từ');

    // A sale invoice that came from a CRM order carries the order line of each of its lines (ADR-0050 A4): the delivery owns that line's stock.
    const orderSources = sale ? await orderSourcesOfInvoice(ctx, legalEntityId, invoice.series, invoice.number) : new Map<number, OrderSource & { amount: string }>();
    const carried = (l: { lineNo: number; amount: string }): OrderSource | null => {
      const source = orderSources.get(l.lineNo);
      return source && money(source.amount).equals(money(l.amount)) ? { kind: source.kind, id: source.id, lineNo: source.lineNo } : null;
    };
    await ctx.trx
      .insertInto('ludy_finance.purchase_line')
      .values(
        lines.map((l) => {
          const from = carried(l);
          return {
          org_id: ctx.orgId,
          document_id: document.id,
          line_no: l.lineNo,
          description: l.description,
          unit: l.unit,
          quantity: l.quantity,
          unit_price: l.unitPrice,
          amount: l.amount,
          vat_rate: l.vatRate,
          // A purchase line is debited to its account, a sale line credited to it.
          debit_account: sale ? null : l.account,
          credit_account: sale ? l.account : null,
          source_kind: from?.kind ?? null,
          source_id: from?.id ?? null,
          source_line_no: from?.lineNo ?? null,
          cost_object_kind: l.costObject?.kind ?? null,
          cost_object_code: l.costObject ? l.costObject.code.trim().toUpperCase() : null,
          cost_object_id: l.costObject?.id ?? null,
          };
        }),
      )
      .execute();
    // The invoice's own VAT table (#685), written before the entry is posted: once a document has its entry, the
    // database refuses more rows for it (purchase_tax_rate_before_insert).
    const taxRates = invoice.taxBreakdown ?? [];
    if (taxRates.length > 0) {
      await ctx.trx
        .insertInto('ludy_finance.purchase_tax_rate')
        .values(
          taxRates.map((t, i) => ({
            org_id: ctx.orgId,
            document_id: document.id,
            row_no: i + 1,
            vat_rate: t.rate,
            taxable_amount: t.taxableAmount,
            vat_amount: t.vatAmount,
          })),
        )
        .execute();
    }

    const journalEntryId = await postNewEntry(ctx, {
      entryDate: lateDate ?? invoice.issueDate,
      description: memo,
      sourceType: 'finance.purchase_document',
      // A purchase invoice's approver may choose a later posting date; a sale posts on its invoice date.
      beforeOpening: sale ? 'fixed' : 'posting_date',
      sourceId: document.id,
      legalEntityId,
      lines: journal.map((j) => ({
        lineNo: j.lineNo,
        accountCode: j.accountCode,
        debit: j.debit,
        credit: j.credit,
        partyId: j.accountCode === counterAccount ? partyId : null,
        memo: j.memo,
        ...(j.costObject ? { costObject: j.costObject } : {}),
      })),
    });
    const late = lateDate ? await lateReason(ctx, legalEntityId, invoice.issueDate, lateDate) : null;
    // The stock the lines make (#2512): a goods line that matches an item moves it, the others wait in the "Chưa gán hàng" list. The entry above is the same either way.
    const stock = await postDocumentStock(
      ctx,
      { documentId: document.id, legalEntityId, direction, date: entryDate, adjustment: related?.kind === 'adjustment' },
      lines.map((l) => ({ lineNo: l.lineNo, description: l.description, unit: l.unit, quantity: l.quantity, amount: l.amount, account: l.account, source: carried(l) })),
    );

    // Remember the debit account carrying the largest amount (either sign) for this vendor. Sales have no customer default, nor does a purchase of a TT99 entity (#1403): the default is one account for the whole org,
    // checked against the TT133 chart, and it would carry a TT99 code into TT133 books.
    const main = !learnsVendorDefault(sale, postingRegime) ? undefined : [...lines].sort((a, b) => money(b.amount).abs().comparedTo(money(a.amount).abs()))[0];
    if (main) {
      await ctx.trx
        .insertInto('ludy_finance.vendor_account_rule')
        .values({
          org_id: ctx.orgId,
          party_id: partyId,
          debit_account: main.account,
          confirmed_by: ctx.actor.type === 'user' ? ctx.actor.userId : null,
        })
        .onConflict((oc) =>
          oc.columns(['org_id', 'party_id']).doUpdateSet({
            debit_account: main.account,
            confirmed_by: ctx.actor.type === 'user' ? ctx.actor.userId : null,
            updated_at: ctx.now,
          }),
        )
        .execute()
        .catch((error: unknown) => {
          // The sub-account was deactivated after the check above (the database checks it again under a lock).
          if (isInactiveDefaultRefusal(error)) throw new DomainError('ACCOUNT_INACTIVE', 422, `Tài khoản ${main.account} đã ngừng sử dụng; hãy chọn tài khoản khác`);
          throw error;
        });
    }

    // The accounts a user chose on this revision teach the vendor's or customer's learned rules (#1399, #1452), when posting under TT133 (#1403).
    const learned = !learnsRules(postingRegime) ? [] : await learnFromApproval(ctx, { direction, partyId, documentId: document.id, lines });

    ctx.audit({
      direction,
      legal_entity_id: legalEntityId,
      ...(learned.length > 0 ? { learned_rules: learned } : {}),
      ...(stock.moved > 0 || stock.unassigned > 0 ? { stock_moves: stock.moved, stock_unassigned: stock.unassigned } : {}),
      ...(replaces ? { replaces_document_id: replaces } : {}),
      ...(related ? { correction_kind: related.kind, corrects_document_id: corrected?.id ?? null, voided_document_id: voidedOriginal } : {}),
      ...(lateDate ? { invoice_date: invoice.issueDate, posting_date: lateDate, late_reason: late } : {}),
    });
    const event = sale ? 'sale.recorded' : 'purchase.recorded';
    const correction = related ? ` (${related.kind === 'replacement' ? 'thay thế' : 'điều chỉnh'} hóa đơn ${related.series}/${related.number})` : '';
    const recorded = replaces ? `Ghi sổ lại ${invoiceLabel(payload)} (thay chứng từ đã hủy)` : `Ghi sổ ${invoiceLabel(payload)}${correction}`;
    await ctx.activity(
      'finance.purchase_document',
      document.id,
      event,
      lateDate
        ? `${recorded} vào ngày ${dateLabel(lateDate)} (${late === 'opening' ? 'ngày hóa đơn không sau ngày số dư đầu kỳ' : 'tháng của hóa đơn đã khóa sổ'})`
        : recorded,
    );
    await ctx.emit('finance.purchase.recorded', {
      documentId: document.id,
      journalEntryId,
      direction,
      ...(replaces ? { replacesDocumentId: replaces } : {}),
      ...(corrected ? { correctsDocumentId: corrected.id } : {}),
      ...(lateDate ? { postingDate: lateDate } : {}),
    });
    return {
      documentId: document.id,
      journalEntryId,
      ...(lateDate ? { postingDate: lateDate } : {}),
      ...(corrected ? { correctsDocumentId: corrected.id } : {}),
      ...(voidedOriginal ? { voidedDocumentId: voidedOriginal } : {}),
    };
  },
});
