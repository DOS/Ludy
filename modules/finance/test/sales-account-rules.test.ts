// SPDX-License-Identifier: AGPL-3.0-only
// Learned sales account rules in extraction (#1452): extractAndPropose passes learned sales rules to
// bookableSaleLines, ignores purchase/non-revenue rules on sales, and ignores sales rules on purchases.
import { describe, expect, it } from 'vitest';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery, type DatabaseConnection, type Driver, type QueryResult, type Transaction } from 'kysely';
import type { Database } from '@ludy/db';
import type { ExtractClient } from '@ludy/extract-contract';
import type { PurchaseProposal } from '@ludy/kernel-contract';
import { sha256Hex, type BlobStore, type CommandContext, type QueryContext, type Runtime } from '@ludy/kernel-runtime';
import type { LearnedRule, ParsedInvoice } from '@ludy/l10n-vn';
import { createCategorizationRule, learnFromApproval, rulesForSuggestion } from '../src/categorization.ts';
import { extractAndPropose, purchaseLookup, type InvoiceLookup } from '../src/extract.ts';
import { fallbackPartyName, upsertParty } from '../src/record.ts';

const FILE_ID = '00000000-0000-4000-8000-000000000001';
const ORG_ID = '00000000-0000-4000-8000-000000000002';
const ENTITY_ID = '00000000-0000-4000-8000-000000000003';
const USER_ID = '00000000-0000-4000-8000-000000000004';
const DOC_ID = '00000000-0000-4000-8000-000000000005';
const KEPT_PARTY_ID = '00000000-0000-4000-8000-000000000006';
const DUP_PARTY_ID = '00000000-0000-4000-8000-000000000007';
const KEPT_HEX_PARTY_ID = '00000000-0000-4000-8000-0000000000aa';
const DUP_HEX_PARTY_ID = '00000000-0000-4000-8000-0000000000bb';
const RULE_SALE_ID = '00000000-0000-4000-8000-000000000011';
const RULE_PURCHASE_ID = '00000000-0000-4000-8000-000000000012';
const RULE_NONREV_ID = '00000000-0000-4000-8000-000000000013';
const RULE_CREATED_ID = '00000000-0000-4000-8000-000000000014';

function sampleInvoice(overrides: Partial<ParsedInvoice> = {}): ParsedInvoice {
  return {
    source: 'einvoice_xml',
    invoiceType: '01GTKT',
    template: '1',
    series: 'C26TAB',
    number: '0001',
    issueDate: '2026-09-15',
    currency: 'VND',
    exchangeRate: null,
    paymentMethod: 'TM/CK',
    seller: { name: 'CÔNG TY BÁN HÀNG MẪU', taxCode: '0101234564', address: null, email: null, phone: null },
    buyer: { name: 'CÔNG TY KHÁCH HÀNG MẪU', taxCode: '0309876546', address: null, email: null, phone: null },
    lines: [
      {
        lineNo: 1,
        nature: 'goods',
        code: null,
        description: 'Dịch vụ tư vấn phần mềm tháng 9/2026',
        unit: 'Gói',
        quantity: '1',
        unitPrice: '1000000',
        amount: '1000000',
        vatRate: '10%',
      },
      {
        lineNo: 2,
        nature: 'goods',
        code: null,
        description: 'Phí giao nhận hàng hóa',
        unit: 'Chuyến',
        quantity: '1',
        unitPrice: '500000',
        amount: '500000',
        vatRate: '10%',
      },
    ],
    taxBreakdown: [{ rate: '10%', taxableAmount: '1500000', vatAmount: '150000' }],
    subtotal: '1500000',
    vatTotal: '150000',
    total: '1650000',
    totalInWords: null,
    taxAuthorityCode: null,
    hasSignature: false,
    ...overrides,
  };
}

async function runExtraction(lookup: InvoiceLookup, invoice: ParsedInvoice = sampleInvoice()): Promise<PurchaseProposal> {
  const bytes = new TextEncoder().encode('<HDon/>');
  const sha256 = sha256Hex(bytes);
  let recordedPayload: PurchaseProposal | null = null;
  const runtime = {
    query: async (name: string) => {
      if (name === 'finance.extraction.file') {
        return {
          id: FILE_ID,
          filename: 'invoice.xml',
          content_type: 'application/xml',
          storage_key: `${ORG_ID}/${FILE_ID}`,
          generation: null,
          sha256,
          legalEntityId: null,
          hasExtraction: false,
          due: true,
          aiStopped: false,
          waitingAiBudget: false,
        };
      }
      if (name === 'finance.extraction.lookup') return lookup;
      throw new Error(`unexpected query: ${name}`);
    },
    execute: async (name: string, input: { error?: string | null; proposal?: { payload?: PurchaseProposal } | null }) => {
      if (name === 'kernel.extraction.record') {
        if (!input.proposal?.payload) throw new Error(`extraction failed instead of proposing: ${input.error ?? 'unknown'}`);
        recordedPayload = input.proposal.payload;
        return { proposalId: '00000000-0000-4000-8000-000000000099' };
      }
      throw new Error(`unexpected command: ${name}`);
    },
  } as unknown as Runtime;
  const store = {
    get: async () => bytes,
    put: async () => null,
    delete: async () => undefined,
  } as unknown as BlobStore;
  const extract: ExtractClient = {
    extract: async () => ({ ok: true, kind: 'einvoice_xml', invoice }) as never,
  };
  await extractAndPropose({ runtime, store, extractor: null, extract, today: () => '2026-09-20' }, ORG_ID, FILE_ID);
  if (!recordedPayload) throw new Error('expected kernel.extraction.record to receive a proposal payload');
  return recordedPayload;
}

describe('extractAndPropose sales learned account rules (#1452)', () => {
  it('applies learned sales rules to sales lines and falls back to 511 for unmatched lines', async () => {
    const learnedRules: LearnedRule[] = [
      { id: RULE_SALE_ID, direction: 'sale', vendor: true, kind: 'description', text: 'dich vu tu van phan mem thang', label: 'Dịch vụ tư vấn phần mềm tháng 9/2026', account: '5113' },
      // Purchase rule and non-revenue rule must be ignored even if passed in lookup.
      { id: RULE_PURCHASE_ID, direction: 'purchase', vendor: true, kind: 'keyword', text: 'giao nhan', label: 'giao nhận', account: '6421' },
      { id: RULE_NONREV_ID, direction: 'sale', vendor: true, kind: 'keyword', text: 'giao nhan', label: 'giao nhận', account: '6422' },
    ];
    const payload = await runExtraction({
      direction: 'sale',
      ownTaxCode: '0101234564',
      vendorDefault: null,
      learnedRules,
      duplicateDocumentId: null,
      duplicateProposalId: null,
      relatedDocumentId: null,
    });
    expect(payload.direction).toBe('sale');
    expect(payload.lines[0]).toMatchObject({
      debitAccount: '5113',
      accountRule: { source: 'learned', ruleId: RULE_SALE_ID, scope: 'vendor', matchKind: 'description' },
    });
    expect(payload.lines[0]?.reason).toContain('của khách hàng này');
    expect(payload.lines[1]).toMatchObject({
      debitAccount: '511',
      accountRule: { source: 'builtin' },
    });
    expect(payload.journal.some((j) => j.accountCode === '5113' && j.credit === '1000000')).toBe(true);
    expect(payload.journal.some((j) => j.accountCode === '511' && j.credit === '500000')).toBe(true);
  });

  it('ignores sales rules when proposing purchase lines', async () => {
    const learnedRules: LearnedRule[] = [
      { id: RULE_SALE_ID, direction: 'sale', vendor: true, kind: 'keyword', text: 'tu van', label: 'tư vấn', account: '5113' },
    ];
    const payload = await runExtraction({
      direction: 'purchase',
      ownTaxCode: '0309876546',
      vendorDefault: null,
      learnedRules,
      duplicateDocumentId: null,
      duplicateProposalId: null,
      relatedDocumentId: null,
    });
    expect(payload.direction).toBeUndefined();
    expect(payload.lines[0]).toMatchObject({
      debitAccount: '6422',
      accountRule: { source: 'builtin' },
    });
  });
});

function createFakeTrx(onQuery: (compiled: CompiledQuery) => unknown[]): { trx: Transaction<Database>; queries: CompiledQuery[] } {
  const queries: CompiledQuery[] = [];
  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      return { rows: onQuery(compiled) as R[] };
    },
    streamQuery: (() => {
      throw new Error('streamQuery not implemented');
    }) as DatabaseConnection['streamQuery'],
  };
  const baseDriver = new DummyDriver();
  const driver: Driver = {
    ...baseDriver,
    init: async () => undefined,
    acquireConnection: async () => conn,
    beginTransaction: async () => undefined,
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    releaseConnection: async () => undefined,
    destroy: async () => undefined,
  };
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createDriver: () => driver,
    },
  });
  return { trx: db as unknown as Transaction<Database>, queries };
}

describe('categorization canonical party & empty-name fallback (#5349, #1452)', () => {
  it('shares fallbackPartyName for empty seller and buyer names', () => {
    expect(fallbackPartyName('purchase')).toBe('Nhà cung cấp chưa rõ tên');
    expect(fallbackPartyName('sale')).toBe('Khách hàng chưa rõ tên');
  });

  it('looks up fallback party rules when seller or buyer name is blank without a tax code', async () => {
    const runLookup = async (input: Record<string, unknown>, ruleRow: Record<string, unknown>) => {
      const { trx, queries } = createFakeTrx((compiled) => {
        const text = compiled.sql;
        if (text.includes('from "ludy_finance"."categorization_rule"') && text.includes('IN (SELECT m.id')) return [ruleRow];
        if (text.includes('from "ludy_kernel"."legal_entity"') && text.includes('is_default')) return [{ id: ENTITY_ID, is_default: true }];
        if (text.includes('from "ludy_kernel"."legal_entity"')) return [{ id: ENTITY_ID, tax_code: '0101234564' }];
        if (text.includes('from "ludy_kernel"."tenant"')) return [{ tax_code: '0101234564' }];
        if (text.includes('from "ludy_kernel"."party"')) return [{ id: KEPT_PARTY_ID }];
        return [];
      });
      const ctx = { trx, orgId: ORG_ID } as unknown as QueryContext;
      const parsed = purchaseLookup.input.parse(input);
      const result = await purchaseLookup.handler(ctx, parsed);
      return { result, queries };
    };

    const purchaseRes = await runLookup(
      { fileId: FILE_ID, sellerTaxCode: null, sellerName: '   ', series: 'C26TAB', number: '0001', buyerTaxCode: '0101234564', buyerName: 'Org' },
      { id: RULE_PURCHASE_ID, direction: 'purchase', match_kind: 'description', match_text: 'cuoc dich vu internet thang', label: 'Internet', debit_account: '242' },
    );
    const purchasePartyQuery = purchaseRes.queries.find((q) => q.sql.includes('lower("name")'));
    expect(purchasePartyQuery?.parameters).toContain('nhà cung cấp chưa rõ tên');
    expect(purchaseRes.result.learnedRules).toEqual([
      { id: RULE_PURCHASE_ID, direction: 'purchase', vendor: true, kind: 'description', text: 'cuoc dich vu internet thang', label: 'Internet', account: '242' },
    ]);

    const saleRes = await runLookup(
      { fileId: FILE_ID, sellerTaxCode: '0101234564', sellerName: 'Org', series: 'C26TAB', number: '0002', buyerTaxCode: null, buyerName: '' },
      { id: RULE_SALE_ID, direction: 'sale', match_kind: 'description', match_text: 'phi quang cao facebook', label: 'Ads', debit_account: '5118' },
    );
    const salePartyQuery = saleRes.queries.find((q) => q.sql.includes('lower("name")'));
    expect(salePartyQuery?.parameters).toContain('khách hàng chưa rõ tên');
    expect(saleRes.result.learnedRules).toEqual([
      { id: RULE_SALE_ID, direction: 'sale', vendor: true, kind: 'description', text: 'phi quang cao facebook', label: 'Ads', account: '5118' },
    ]);
  });

  it('resolves canonical party group in a single query inside rulesForSuggestion with tie-break and skips vendor query when partyId is null', async () => {
    const found = createFakeTrx((compiled) => {
      if (compiled.sql.includes('from "ludy_finance"."categorization_rule"') && compiled.sql.includes('IN (SELECT m.id')) {
        return [
          { id: RULE_PURCHASE_ID, direction: 'purchase', match_kind: 'keyword', match_text: 'internet', label: 'Internet', debit_account: '242' },
        ];
      }
      return [];
    });
    const out = await rulesForSuggestion({ trx: found.trx, orgId: ORG_ID } as unknown as QueryContext, DUP_HEX_PARTY_ID.toUpperCase(), ENTITY_ID, 'purchase');
    expect(out).toEqual([
      { id: RULE_PURCHASE_ID, direction: 'purchase', vendor: true, kind: 'keyword', text: 'internet', label: 'Internet', account: '242' },
    ]);
    // Single SQL query for vendor/group rules + 1 SQL query for org-wide rules; no separate party pre-query.
    expect(found.queries).toHaveLength(2);
    expect(found.queries.some((q) => q.sql.includes('from "ludy_kernel"."party"'))).toBe(false);
    const vendorRuleQuery = found.queries[0];
    expect(vendorRuleQuery?.sql).toContain('from "ludy_finance"."categorization_rule"');
    expect(vendorRuleQuery?.sql).toContain('coalesce(p.duplicate_of, p.id) AS kept');
    expect(vendorRuleQuery?.sql).toContain('FROM ludy_kernel.party m');
    expect(vendorRuleQuery?.sql).toContain('m.duplicate_of');
    expect(vendorRuleQuery?.sql).toContain('(r.vendor_party_id = resolved.kept)');
    expect(vendorRuleQuery?.parameters).toContain(DUP_HEX_PARTY_ID);
    expect(vendorRuleQuery?.parameters).not.toContain(DUP_HEX_PARTY_ID.toUpperCase());

    const noParty = createFakeTrx(() => []);
    await rulesForSuggestion({ trx: noParty.trx, orgId: ORG_ID } as unknown as QueryContext, null, ENTITY_ID, 'purchase');
    expect(noParty.queries).toHaveLength(1);
    expect(noParty.queries.some((q) => q.sql.includes('IN (SELECT m.id'))).toBe(false);
  });

  it('skips vendor query for blank partyId and trims/lowercases padded uppercase UUID in rulesForSuggestion', async () => {
    for (const blankPartyId of ['', '   ']) {
      const blankParty = createFakeTrx(() => []);
      const blankRules = await rulesForSuggestion({ trx: blankParty.trx, orgId: ORG_ID } as unknown as QueryContext, blankPartyId, ENTITY_ID, 'purchase');
      expect(blankRules).toEqual([]);
      expect(blankParty.queries).toHaveLength(1);
      expect(blankParty.queries.some((q) => q.sql.includes('IN (SELECT m.id'))).toBe(false);
    }

    const paddedInput = `  ${DUP_HEX_PARTY_ID.toUpperCase()}  `;
    const paddedUpper = createFakeTrx((compiled) => {
      if (compiled.sql.includes('from "ludy_finance"."categorization_rule"') && compiled.sql.includes('IN (SELECT m.id')) {
        return [
          { id: RULE_PURCHASE_ID, direction: 'purchase', match_kind: 'keyword', match_text: 'internet', label: 'Internet', debit_account: '242' },
        ];
      }
      return [];
    });
    const paddedOut = await rulesForSuggestion({ trx: paddedUpper.trx, orgId: ORG_ID } as unknown as QueryContext, paddedInput, ENTITY_ID, 'purchase');
    expect(paddedOut).toEqual([
      { id: RULE_PURCHASE_ID, direction: 'purchase', vendor: true, kind: 'keyword', text: 'internet', label: 'Internet', account: '242' },
    ]);
    expect(paddedUpper.queries).toHaveLength(2);
    expect(paddedUpper.queries[0]?.parameters).toContain(DUP_HEX_PARTY_ID);
    expect(paddedUpper.queries[0]?.parameters).not.toContain(DUP_HEX_PARTY_ID.toUpperCase());
    expect(paddedUpper.queries[0]?.parameters).not.toContain(paddedInput);
  });

  it('locks and canonicalizes duplicate party in learnFromApproval, throws 409 on concurrent merge without retry, and skips lock when nothing is learned', async () => {
    const audits: Array<Record<string, unknown>> = [];
    const withLines = createFakeTrx((compiled) => {
      if (compiled.sql.includes('coalesce(duplicate_of, id)')) return [{ id: DUP_PARTY_ID, kept: KEPT_PARTY_ID }];
      if (compiled.sql.includes('insert into "ludy_finance"."categorization_rule"')) return [{ id: RULE_CREATED_ID, created: true }];
      return [];
    });
    const ctx = {
      trx: withLines.trx,
      orgId: ORG_ID,
      actor: { type: 'user', userId: USER_ID, aal: 'aal2', sessionId: 's' },
      now: new Date('2026-10-13T00:00:00Z'),
      audit: (fact: Record<string, unknown>) => audits.push(fact),
    } as unknown as CommandContext;

    const learned = await learnFromApproval(ctx, {
      direction: 'purchase',
      partyId: DUP_PARTY_ID,
      documentId: DOC_ID,
      lines: [{ lineNo: 1, description: 'Cước dịch vụ internet', amount: '1000000', debitAccount: '242', reason: 'User', accountRule: { source: 'user' } }],
    });
    expect(learned).toEqual([{ ruleId: RULE_CREATED_ID, lineNo: 1, account: '242', created: true }]);
    const lockQueries = withLines.queries.filter((q) => q.sql.includes('from "ludy_kernel"."party"') && q.sql.toLowerCase().includes('for share'));
    expect(lockQueries).toHaveLength(1);
    const partyLockQuery = lockQueries[0];
    expect(partyLockQuery?.sql.toLowerCase()).toContain('order by "id"');
    expect(partyLockQuery?.parameters).toEqual([ORG_ID, KEPT_PARTY_ID, DUP_PARTY_ID]);
    const insertQuery = withLines.queries.find((q) => q.sql.includes('insert into "ludy_finance"."categorization_rule"'));
    expect(insertQuery?.parameters).toContain(KEPT_PARTY_ID);
    expect(insertQuery?.parameters).not.toContain(DUP_PARTY_ID);

    // Concurrent merge between initial read and FOR SHARE lock fails immediately with 409 PARTY_CHANGING (never retries in reverse lock order).
    let partyCall = 0;
    const racing = createFakeTrx((compiled) => {
      if (compiled.sql.includes('coalesce(duplicate_of, id)')) {
        partyCall += 1;
        return partyCall === 1 ? [{ id: DUP_PARTY_ID, kept: DUP_PARTY_ID }] : [{ id: DUP_PARTY_ID, kept: KEPT_PARTY_ID }];
      }
      return [];
    });
    await expect(
      learnFromApproval(
        { ...ctx, trx: racing.trx } as unknown as CommandContext,
        {
          direction: 'purchase',
          partyId: DUP_PARTY_ID,
          documentId: DOC_ID,
          lines: [{ lineNo: 1, description: 'Cước dịch vụ internet', amount: '1000000', debitAccount: '242', reason: 'User', accountRule: { source: 'user' } }],
        },
      ),
    ).rejects.toMatchObject({ code: 'PARTY_CHANGING', status: 409 });
    expect(racing.queries.filter((q) => q.sql.toLowerCase().includes('for share'))).toHaveLength(1);

    const noLines = createFakeTrx(() => []);
    const emptyLearned = await learnFromApproval(
      { ...ctx, trx: noLines.trx } as unknown as CommandContext,
      {
        direction: 'purchase',
        partyId: DUP_PARTY_ID,
        documentId: DOC_ID,
        lines: [{ lineNo: 1, description: 'Cước dịch vụ internet', amount: '1000000', debitAccount: '6422', reason: 'Builtin', accountRule: { source: 'builtin' } }],
      },
    );
    expect(emptyLearned).toEqual([]);
    expect(noLines.queries).toHaveLength(0);
  });

  it('skips DB queries on blank partyId and trims/lowercases padded uppercase partyId in learnFromApproval', async () => {
    const userLine = { lineNo: 1, description: 'Cước dịch vụ internet', amount: '1000000', debitAccount: '242', reason: 'User', accountRule: { source: 'user' as const } };
    const makeCtx = (trx: Transaction<Database>) =>
      ({
        trx,
        orgId: ORG_ID,
        actor: { type: 'user', userId: USER_ID, aal: 'aal2', sessionId: 's' },
        now: new Date('2026-10-13T00:00:00Z'),
        audit: () => undefined,
      }) as unknown as CommandContext;

    for (const blankPartyId of ['', '   ']) {
      const blank = createFakeTrx(() => []);
      const out = await learnFromApproval(makeCtx(blank.trx), {
        direction: 'purchase',
        partyId: blankPartyId,
        documentId: DOC_ID,
        lines: [userLine],
      });
      expect(out).toEqual([]);
      expect(blank.queries).toHaveLength(0);
    }

    const paddedInput = `  ${DUP_HEX_PARTY_ID.toUpperCase()}  `;
    const resolved = createFakeTrx((compiled) => {
      if (compiled.sql.includes('coalesce(duplicate_of, id)')) return [{ id: DUP_HEX_PARTY_ID, kept: KEPT_HEX_PARTY_ID }];
      if (compiled.sql.includes('insert into "ludy_finance"."categorization_rule"')) return [{ id: RULE_CREATED_ID, created: true }];
      return [];
    });
    const learnedResolved = await learnFromApproval(makeCtx(resolved.trx), {
      direction: 'purchase',
      partyId: paddedInput,
      documentId: DOC_ID,
      lines: [userLine],
    });
    expect(learnedResolved).toEqual([{ ruleId: RULE_CREATED_ID, lineNo: 1, account: '242', created: true }]);
    const partyLookup = resolved.queries.find((q) => q.sql.includes('from "ludy_kernel"."party"') && !q.sql.toLowerCase().includes('for share'));
    expect(partyLookup?.parameters).toEqual([ORG_ID, DUP_HEX_PARTY_ID]);
    const partyLock = resolved.queries.find((q) => q.sql.includes('from "ludy_kernel"."party"') && q.sql.toLowerCase().includes('for share'));
    expect(partyLock?.parameters).toEqual([ORG_ID, KEPT_HEX_PARTY_ID, DUP_HEX_PARTY_ID]);
    const insertResolved = resolved.queries.find((q) => q.sql.includes('insert into "ludy_finance"."categorization_rule"'));
    expect(insertResolved?.parameters).toContain(KEPT_HEX_PARTY_ID);
    expect(insertResolved?.parameters).not.toContain(paddedInput);

    const missing = createFakeTrx((compiled) =>
      compiled.sql.includes('insert into "ludy_finance"."categorization_rule"') ? [{ id: RULE_CREATED_ID, created: true }] : [],
    );
    const learnedFallback = await learnFromApproval(makeCtx(missing.trx), {
      direction: 'purchase',
      partyId: paddedInput,
      documentId: DOC_ID,
      lines: [userLine],
    });
    expect(learnedFallback).toEqual([{ ruleId: RULE_CREATED_ID, lineNo: 1, account: '242', created: true }]);
    const insertFallback = missing.queries.find((q) => q.sql.includes('insert into "ludy_finance"."categorization_rule"'));
    expect(insertFallback?.parameters).toContain(DUP_HEX_PARTY_ID);
    expect(insertFallback?.parameters).not.toContain(paddedInput);
    expect(insertFallback?.parameters).not.toContain(DUP_HEX_PARTY_ID.toUpperCase());
  });

  it('locks and canonicalizes duplicate and uppercase hex vendorPartyId in createCategorizationRule and audits kept id', async () => {
    const runCreate = async (partyFound: boolean, inputPartyId: string, returnedRow?: { id: string; kept: string }) => {
      const audits: Array<Record<string, unknown>> = [];
      const { trx, queries } = createFakeTrx((compiled) => {
        const text = compiled.sql;
        if (text.includes('from "ludy_finance"."account"')) return [{ code: '6422', name: 'Chi phi', parent_code: '642' }];
        if (text.includes('from "ludy_kernel"."legal_entity"')) return [{ id: ENTITY_ID, is_default: true }];
        if (text.includes('from "ludy_kernel"."party"')) return partyFound ? [returnedRow ?? { id: DUP_PARTY_ID, kept: KEPT_PARTY_ID }] : [];
        if (text.includes('insert into "ludy_finance"."categorization_rule"')) return [{ id: RULE_CREATED_ID }];
        return [];
      });
      const ctx = {
        trx,
        orgId: ORG_ID,
        actor: { type: 'user', userId: USER_ID, aal: 'aal1', sessionId: 's' },
        now: new Date('2026-10-13T00:00:00Z'),
        audit: (fact: Record<string, unknown>) => audits.push(fact),
      } as unknown as CommandContext;
      const parsed = createCategorizationRule.input.parse({
        keyword: 'dich vu internet',
        accountCode: '6422',
        direction: 'purchase',
        vendorPartyId: inputPartyId,
      });
      const out = await createCategorizationRule.handler(ctx, parsed);
      return { out, queries, audits };
    };

    const ok = await runCreate(true, DUP_PARTY_ID);
    expect(ok.out).toEqual({ id: RULE_CREATED_ID });
    const partyQuery = ok.queries.find((q) => q.sql.includes('from "ludy_kernel"."party"') && q.sql.toLowerCase().includes('for share'));
    expect(partyQuery).toBeDefined();
    expect(partyQuery?.sql.toLowerCase()).toContain('order by "id"');
    expect(partyQuery?.parameters).toEqual([ORG_ID, KEPT_PARTY_ID, DUP_PARTY_ID]);
    const insertQuery = ok.queries.find((q) => q.sql.includes('insert into "ludy_finance"."categorization_rule"'));
    expect(insertQuery?.parameters).toContain(KEPT_PARTY_ID);
    expect(insertQuery?.parameters).not.toContain(DUP_PARTY_ID);
    expect(ok.audits).toEqual([expect.objectContaining({ ruleId: RULE_CREATED_ID, vendorPartyId: KEPT_PARTY_ID })]);

    // Uppercase hex UUID for both kept and duplicate party resolves cleanly without returning 404 PARTY_NOT_FOUND.
    const upperDup = await runCreate(true, DUP_HEX_PARTY_ID.toUpperCase(), { id: DUP_HEX_PARTY_ID, kept: KEPT_HEX_PARTY_ID });
    expect(upperDup.out).toEqual({ id: RULE_CREATED_ID });
    const upperDupInsert = upperDup.queries.find((q) => q.sql.includes('insert into "ludy_finance"."categorization_rule"'));
    expect(upperDupInsert?.parameters).toContain(KEPT_HEX_PARTY_ID);
    expect(upperDupInsert?.parameters).not.toContain(DUP_HEX_PARTY_ID.toUpperCase());
    expect(upperDup.audits).toEqual([expect.objectContaining({ ruleId: RULE_CREATED_ID, vendorPartyId: KEPT_HEX_PARTY_ID })]);

    const upperKept = await runCreate(true, KEPT_HEX_PARTY_ID.toUpperCase(), { id: KEPT_HEX_PARTY_ID, kept: KEPT_HEX_PARTY_ID });
    expect(upperKept.out).toEqual({ id: RULE_CREATED_ID });
    const upperKeptLock = upperKept.queries.find((q) => q.sql.includes('from "ludy_kernel"."party"') && q.sql.toLowerCase().includes('for share'));
    expect(upperKeptLock?.parameters).toEqual([ORG_ID, KEPT_HEX_PARTY_ID]);
    expect(upperKept.audits).toEqual([expect.objectContaining({ ruleId: RULE_CREATED_ID, vendorPartyId: KEPT_HEX_PARTY_ID })]);

    await expect(runCreate(false, DUP_PARTY_ID)).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });
  });

  it('locks [keepId, existing.id] in ascending id order FOR SHARE inside upsertParty while returning duplicate id', async () => {
    const taxCode = '0102000099';
    const { trx, queries } = createFakeTrx((compiled) => {
      if (compiled.sql.includes('from "ludy_kernel"."party"')) {
        return [{ id: DUP_HEX_PARTY_ID, duplicate_of: KEPT_HEX_PARTY_ID, tax_code: taxCode }];
      }
      return [];
    });
    const ctx = {
      trx,
      orgId: ORG_ID,
      actor: { type: 'user', userId: USER_ID, aal: 'aal2', sessionId: 's' },
      now: new Date('2026-10-13T00:00:00Z'),
      audit: () => undefined,
      activity: async () => undefined,
      run: async () => ({ partyId: null }),
    } as unknown as CommandContext;

    const returnedId = await upsertParty(ctx, { name: 'Dup Seller', taxCode, address: null, email: null, phone: null }, 'purchase');
    expect(returnedId).toBe(DUP_HEX_PARTY_ID);

    const partyQueries = queries.filter((q) => q.sql.includes('from "ludy_kernel"."party"'));
    expect(partyQueries).toHaveLength(2);
    expect(partyQueries[0]?.sql.toLowerCase()).not.toContain('for share');
    expect(partyQueries[1]?.sql.toLowerCase()).toContain('order by "id"');
    expect(partyQueries[1]?.sql.toLowerCase()).toContain('for share');
    expect(partyQueries[1]?.parameters).toEqual([ORG_ID, KEPT_HEX_PARTY_ID, DUP_HEX_PARTY_ID]);

    // Concurrent duplicate_of change between unlocked read and FOR SHARE lock fails with 409 PARTY_CHANGING.
    let call = 0;
    const racing = createFakeTrx(() => {
      call += 1;
      return call === 1
        ? [{ id: DUP_HEX_PARTY_ID, duplicate_of: null, tax_code: taxCode }]
        : [{ id: DUP_HEX_PARTY_ID, duplicate_of: KEPT_HEX_PARTY_ID, tax_code: taxCode }];
    });
    await expect(
      upsertParty({ ...ctx, trx: racing.trx } as unknown as CommandContext, { name: 'Dup Seller', taxCode, address: null, email: null, phone: null }, 'purchase'),
    ).rejects.toMatchObject({ code: 'PARTY_CHANGING', status: 409 });

    // Tax-codeless path uses findPartyByName (which filters duplicate_of IS NULL) and needs no second lock query.
    const byName = createFakeTrx(() => [{ id: KEPT_HEX_PARTY_ID }]);
    const namePartyId = await upsertParty(
      { ...ctx, trx: byName.trx } as unknown as CommandContext,
      { name: 'Khong MST', taxCode: null, address: null, email: null, phone: null },
      'purchase',
    );
    expect(namePartyId).toBe(KEPT_HEX_PARTY_ID);
    expect(byName.queries).toHaveLength(1);
    expect(byName.queries[0]?.sql.toLowerCase()).toContain('"duplicate_of" is null');
    expect(byName.queries[0]?.sql.toLowerCase()).toContain('for share');
  });
});
