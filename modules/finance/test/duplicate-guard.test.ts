// SPDX-License-Identifier: AGPL-3.0-only
// The kernel asks the finance lookup again when it records a proposal (#2137). It names the query by string, as it does
// for the voided proposals, so a rename here would silently turn the guard into a no-op: pinned by this test.
// It also sets `withHistory: false` so the duplicate guard skips vendor history queries while the first-pass lookup
// keeps reading history for anomaly checks (#2427).
import { readFileSync } from 'node:fs';
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery, type DatabaseConnection, type Driver, type QueryResult, type Transaction } from 'kysely';
import { describe, expect, it } from 'vitest';
import type { Database } from '@ludy/db';
import type { ExtractClient } from '@ludy/extract-contract';
import { DUPLICATE_LOOKUP_QUERY } from '@ludy/kernel';
import { sha256Hex, type BlobStore, type QueryContext, type Runtime } from '@ludy/kernel-runtime';
import type { ParsedInvoice } from '@ludy/l10n-vn';
import { extractAndPropose, purchaseLookup, type InvoiceLookup } from '../src/extract.ts';

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const FILE_ID = '00000000-0000-4000-8000-000000000002';
const ENTITY_ID = '00000000-0000-4000-8000-000000000003';
const PARTY_ID = '00000000-0000-4000-8000-000000000004';
const DUP_DOC_ID = '00000000-0000-4000-8000-000000000005';
const DUP_PROPOSAL_ID = '00000000-0000-4000-8000-000000000006';
const HIST_DOC_ID = '00000000-0000-4000-8000-000000000007';
const HIST_PROPOSAL_ID = '00000000-0000-4000-8000-000000000008';

const BYTES = new TextEncoder().encode('<HDon/>');
const SHA256 = sha256Hex(BYTES);
const PARSED = JSON.parse(readFileSync(new URL('../../../packages/l10n-vn/test/fixtures/einvoice-basic.parsed.json', import.meta.url), 'utf8')) as ParsedInvoice;

function createLookupTrx(): { trx: Transaction<Database>; queries: CompiledQuery[] } {
  const queries: CompiledQuery[] = [];
  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      const text = compiled.sql;
      if (text.includes('from "ludy_kernel"."legal_entity"') && text.includes('is_default')) {
        return { rows: [{ id: ENTITY_ID, is_default: true }] as R[] };
      }
      if (text.includes('from "ludy_kernel"."legal_entity"')) {
        return { rows: [{ id: ENTITY_ID, tax_code: '0309876546' }] as R[] };
      }
      if (text.includes('from "ludy_kernel"."tenant"')) {
        return { rows: [{ tax_code: '0309876546' }] as R[] };
      }
      if (text.includes('from "ludy_kernel"."party"')) {
        return { rows: [{ id: PARTY_ID }] as R[] };
      }
      if (text.includes('from "ludy_finance"."vendor_account_rule"')) {
        return { rows: [{ debit_account: '6422' }] as R[] };
      }
      if (text.includes('from "ludy_finance"."purchase_document"') && text.includes('order by "d"."invoice_date" desc')) {
        return { rows: [{ id: HIST_DOC_ID, total: '1980000', proposal_id: HIST_PROPOSAL_ID, correction_kind: null }] as R[] };
      }
      if (text.includes('from "ludy_finance"."purchase_document"')) {
        return {
          rows: [
            {
              id: DUP_DOC_ID,
              proposal_id: DUP_PROPOSAL_ID,
              currency: 'VND',
              subtotal: '1800000',
              vat_amount: '180000',
              total: '1980000',
              foreign_subtotal: null,
              foreign_vat_amount: null,
              foreign_total: null,
            },
          ] as R[],
        };
      }
      if (text.includes('from "ludy_finance"."purchase_line"')) {
        return { rows: [{ document_id: HIST_DOC_ID, line_no: 1, description: 'Giấy A4', unit_price: '60000' }] as R[] };
      }
      if (text.includes('from "ludy_kernel"."proposal"') && text.includes('bankAccount')) {
        return { rows: [{ id: HIST_PROPOSAL_ID, account: '0011000000000' }] as R[] };
      }
      if (text.includes('from "ludy_kernel"."proposal"')) {
        return { rows: [{ id: DUP_PROPOSAL_ID, status: 'pending', method: 'einvoice_xml' }] as R[] };
      }
      return { rows: [] as R[] };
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

describe('duplicate guard', () => {
  it('names the lookup query finance registers', () => {
    expect(DUPLICATE_LOOKUP_QUERY).toBe(purchaseLookup.name);
  });

  it('defaults withHistory to true and skips vendorHistory queries when withHistory is false (#2427)', async () => {
    const baseInput = {
      fileId: FILE_ID,
      sellerTaxCode: '0101234564',
      sellerName: 'CÔNG TY TNHH DỊCH VỤ MẪU',
      series: 'C26TAB',
      number: '1234',
      buyerTaxCode: '0309876546',
    };
    const parsedDefault = purchaseLookup.input.parse(baseInput);
    const parsedTrue = purchaseLookup.input.parse({ ...baseInput, withHistory: true });
    const parsedFalse = purchaseLookup.input.parse({ ...baseInput, withHistory: false });
    expect(parsedDefault.withHistory).toBe(true);
    expect(parsedTrue.withHistory).toBe(true);
    expect(parsedFalse.withHistory).toBe(false);

    const runWith = async (parsed: typeof parsedDefault) => {
      const { trx, queries } = createLookupTrx();
      const ctx = { trx, orgId: ORG_ID } as unknown as QueryContext;
      const result = await purchaseLookup.handler(ctx, parsed);
      return { result, queries };
    };

    const withDefault = await runWith(parsedDefault);
    const withExplicitTrue = await runWith(parsedTrue);
    const withFalse = await runWith(parsedFalse);

    const expectedHistory = {
      totals: ['1980000'],
      prices: [{ documentId: HIST_DOC_ID, description: 'Giấy A4', unitPrice: '60000' }],
      bankAccounts: ['0011000000000'],
    };
    expect(withDefault.result.history).toEqual(expectedHistory);
    expect(withExplicitTrue.result.history).toEqual(expectedHistory);
    expect(withFalse.result.history).toBeNull();

    // Duplicate detection and account suggestion fields remain identical without history.
    expect(withFalse.result).toEqual({ ...withDefault.result, history: null });

    // Skipping vendorHistory eliminates the 3 SQL queries (purchase_document history, purchase_line, proposal bankAccount).
    expect(withDefault.queries.some((q) => q.sql.includes('purchase_line'))).toBe(true);
    expect(withDefault.queries.some((q) => q.sql.includes('invoice_date'))).toBe(true);
    expect(withDefault.queries.some((q) => q.sql.includes('bankAccount'))).toBe(true);

    expect(withFalse.queries.some((q) => q.sql.includes('purchase_line'))).toBe(false);
    expect(withFalse.queries.some((q) => q.sql.includes('invoice_date'))).toBe(false);
    expect(withFalse.queries.some((q) => q.sql.includes('bankAccount'))).toBe(false);
    expect(withFalse.queries.length).toBe(withDefault.queries.length - 3);
  });

  it('keeps first-pass lookup reading history for anomaly flags during extractAndPropose (#2427)', async () => {
    const lookupCalls: Array<Record<string, unknown>> = [];
    let recordedProposal: { payload: { checks: Array<{ id: string }> }; duplicateGuard: { lookup: Record<string, unknown> } } | undefined;

    const invoice: ParsedInvoice = {
      ...structuredClone(PARSED),
      seller: { ...PARSED.seller, bankAccount: '999900001111' },
    };
    const lookupReply: InvoiceLookup = {
      direction: 'purchase',
      ownTaxCode: '0309876546',
      vendorDefault: null,
      learnedRules: [],
      duplicateDocumentId: null,
      duplicateProposalId: null,
      relatedDocumentId: null,
      history: {
        totals: ['100000', '100000', '100000', '100000', '100000'],
        prices: [{ documentId: HIST_DOC_ID, description: 'Phí quảng cáo Facebook', unitPrice: '100000' }],
        bankAccounts: ['0011000000000'],
      },
    };
    const runtime = {
      query: async (name: string, input: Record<string, unknown>) => {
        if (name === 'finance.extraction.file') {
          return {
            id: FILE_ID,
            filename: 'hd.xml',
            content_type: 'application/xml',
            storage_key: `org/${ORG_ID}/${SHA256}`,
            generation: `content:${SHA256}`,
            sha256: SHA256,
            legalEntityId: null,
            hasExtraction: false,
            due: true,
            aiStopped: false,
            waitingAiBudget: false,
          };
        }
        if (name === 'finance.extraction.lookup') {
          lookupCalls.push(input);
          return lookupReply;
        }
        throw new Error(`unexpected query: ${name}`);
      },
      execute: async (name: string, input: { proposal?: typeof recordedProposal | null }) => {
        if (name === 'kernel.extraction.record') {
          recordedProposal = input.proposal ?? undefined;
          return { proposalId: DUP_PROPOSAL_ID };
        }
        throw new Error(`unexpected command: ${name}`);
      },
    } as unknown as Runtime;
    const store = { get: async () => BYTES } as unknown as BlobStore;
    const extract: ExtractClient = {
      extract: async () => ({ ok: true, kind: 'einvoice_xml', invoice }) as never,
    };

    await extractAndPropose({ runtime, store, extractor: null, extract, today: () => '2026-10-13' }, ORG_ID, FILE_ID);

    expect(lookupCalls).toHaveLength(1);
    expect(lookupCalls[0]).not.toHaveProperty('withHistory');
    expect(recordedProposal?.duplicateGuard.lookup).not.toHaveProperty('withHistory');
    expect(recordedProposal?.payload.checks.map((c) => c.id)).toEqual(
      expect.arrayContaining(['anomaly_bank', 'anomaly_amount', 'anomaly_price']),
    );
  });
});
