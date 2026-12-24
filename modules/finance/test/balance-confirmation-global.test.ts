// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Wave 14-2 (#12343): Global pack (1100/2000) balance confirmation letters,
// regime-aware SQL queries, bilingual wording, and deterministic + PII-shielded AI discrepancy triage.
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
  type Transaction,
} from 'kysely';
import { describe, expect, it } from 'vitest';
import type { Database } from '@ludy/db';
import type { AccountingRegime, BalanceConfirmationTriageMatch, LocalizationPack } from '@ludy/kernel-contract';
import type { QueryContext } from '@ludy/kernel-runtime';
import {
  buildDeterministicTriageSummary,
  summarizeBalanceDisputeWithAi,
} from '../src/balance-confirmation-request.ts';
import {
  buildConfirmationOpenInvoices,
  buildConfirmationWording,
  computeBalanceSummary,
  resolveDisplayAccountCode,
} from '../src/domain/party-balance-confirmation.ts';
import { computePartyBalanceConfirmationSnapshot } from '../src/party-balance-confirmation.ts';

const ORG_ID = '00000000-0000-4000-8000-0000000000a1';
const ENTITY_ID = '00000000-0000-4000-8000-0000000000e1';
const PARTY_ID = '00000000-0000-4000-8000-0000000000p1';
const DOC_ID = '00000000-0000-4000-8000-0000000000d1';

const VN_BOILERPLATE = [
  'ĐẠI DIỆN BÊN A',
  'ĐẠI DIỆN BÊN B',
  'BIÊN BẢN ĐỐI CHIẾU CÔNG NỢ',
  'TK 131',
  'TK 331',
  'Tài khoản 131',
  'Tài khoản 331',
  'MST',
  'Pháp luật kế toán Việt Nam',
];

function makeFakeContext(opts: {
  localizationPack: LocalizationPack;
  baseCurrency: string;
  regime: AccountingRegime;
  hasArLines?: boolean;
  hasApLines?: boolean;
  arClosing?: string | null;
  apClosing?: string | null;
  openingDebit?: string;
  openingCredit?: string;
  periodDebit?: string;
  periodCredit?: string;
  closingDebit?: string;
  closingCredit?: string;
}): { ctx: QueryContext; queries: string[] } {
  const queries: string[] = [];
  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      const text = compiled.sql;
      queries.push(text);
      const lower = text.toLowerCase();

      if (lower.includes('ludy_finance.effective_books')) {
        return { rows: [{ regime: opts.regime, chart_version: '2026.1' }] as R[] };
      }
      if (lower.includes('from "ludy_kernel"."legal_entity"')) {
        return {
          rows: [
            {
              id: ENTITY_ID,
              name: opts.localizationPack === 'global' ? 'Acme Global LLC' : 'Công ty TNHH Minh An',
              tax_code: opts.localizationPack === 'global' ? 'US-99-1234567' : '0101234567',
              is_default: true,
            },
          ] as R[],
        };
      }
      if (lower.includes('from "ludy_kernel"."party"')) {
        return {
          rows: [
            {
              id: PARTY_ID,
              name: opts.localizationPack === 'global' ? 'Northwind Traders Inc' : 'Công ty CP Hải Đăng',
              tax_code: opts.localizationPack === 'global' ? 'US-88-7654321' : '0309876543',
              address: opts.localizationPack === 'global' ? '100 Market St, San Francisco, CA' : '123 Lê Lợi, Q1',
              duplicate_of: null,
            },
          ] as R[],
        };
      }
      if (lower.includes('from "ludy_kernel"."tenant"')) {
        return {
          rows: [
            {
              name: opts.localizationPack === 'global' ? 'Acme Global LLC' : 'Công ty TNHH Minh An',
              tax_code: opts.localizationPack === 'global' ? 'US-99-1234567' : '0101234567',
              address: opts.localizationPack === 'global' ? '500 Howard St, San Francisco, CA' : '45 Nguyễn Huệ, Q1',
              base_currency: opts.baseCurrency,
              localization_pack: opts.localizationPack,
            },
          ] as R[],
        };
      }
      if (lower.includes('as has_ar_lines')) {
        return {
          rows: [
            {
              has_ar_lines: opts.hasArLines ?? true,
              has_ap_lines: opts.hasApLines ?? false,
              ar_closing: opts.arClosing ?? '1550.50',
              ap_closing: opts.apClosing ?? null,
              has_sales_doc: opts.hasArLines ?? true,
              has_purchase_doc: opts.hasApLines ?? false,
            },
          ] as R[],
        };
      }
      if (lower.includes('as opening_debit')) {
        return {
          rows: [
            {
              opening_debit: opts.openingDebit ?? '500.25',
              opening_credit: opts.openingCredit ?? '0',
              period_debit: opts.periodDebit ?? '1250.75',
              period_credit: opts.periodCredit ?? '200.50',
              closing_debit: opts.closingDebit ?? '1751.00',
              closing_credit: opts.closingCredit ?? '200.50',
            },
          ] as R[],
        };
      }
      if (lower.includes('from "ludy_finance"."purchase_document"')) {
        return {
          rows: [
            {
              id: DOC_ID,
              invoice_series: 'INV',
              invoice_number: '2026-0042',
              invoice_date: '2026-11-15',
              due_date: '2026-12-15',
              total: '1250.75',
              currency: opts.baseCurrency,
              foreign_total: null,
            },
          ] as R[],
        };
      }
      if (lower.includes('from "ludy_finance"."collection_setting"')) {
        return { rows: [{ terms_days: 30 }] as R[] };
      }
      return { rows: [] as R[] };
    },
    streamQuery: (() => {
      throw new Error('streamQuery not implemented');
    }) as DatabaseConnection['streamQuery'],
  };

  const driver: Driver = {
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

  const ctx = {
    orgId: ORG_ID,
    actor: { type: 'user', userId: '00000000-0000-4000-8000-0000000000u1', aal: 'aal1' },
    trx: db as unknown as Transaction<Database>,
  } as unknown as QueryContext;
  return { ctx, queries };
}

describe('Balance Confirmation Global pack (1100/2000) & bilingual parity (#12343)', () => {
  it('resolves display account codes across all 5 accounting regimes and packs', () => {
    expect(resolveDisplayAccountCode('131', { regime: 'tt133', localizationPack: 'vn' })).toBe('131');
    expect(resolveDisplayAccountCode('331', { regime: 'tt99', localizationPack: 'vn' })).toBe('331');
    expect(resolveDisplayAccountCode('131', { regime: 'us_gaap', localizationPack: 'global' })).toBe('1100');
    expect(resolveDisplayAccountCode('331', { regime: 'us_gaap', localizationPack: 'global' })).toBe('2000');
    expect(resolveDisplayAccountCode('131', { regime: 'uk_gaap', localizationPack: 'global' })).toBe('1100');
    expect(resolveDisplayAccountCode('331', { regime: 'ifrs_sme', localizationPack: 'global' })).toBe('2000');
    expect(resolveDisplayAccountCode('131', { localizationPack: 'global' })).toBe('1100');
    expect(resolveDisplayAccountCode('331', { localizationPack: 'global' })).toBe('2000');
    // Explicit TT133/TT99 regime takes precedence even on a Global org with legacy VN books.
    expect(resolveDisplayAccountCode('131', { regime: 'tt133', localizationPack: 'global' })).toBe('131');
    expect(resolveDisplayAccountCode('331', { regime: 'tt99', localizationPack: 'global' })).toBe('331');
  });

  it('emits clean English international wording for Global AR (1100) and AP (2000) with zero VN boilerplate or em dashes', () => {
    const ar = buildConfirmationWording({
      accountCode: '131',
      fromDate: '2026-01-01',
      asOfDate: '2026-12-31',
      entityName: 'Acme Global LLC',
      partyName: 'Northwind Traders Inc',
      localizationPack: 'global',
      regime: 'us_gaap',
    });
    expect(ar.wording.title).toBe('ACCOUNTS RECEIVABLE BALANCE CONFIRMATION');
    expect(ar.wording.subtitle).toBe('Confirmation period: 2026-01-01 to 2026-12-31 (Account 1100)');
    expect(ar.signatures.entitySide.title).toBe('ISSUING ENTITY');
    expect(ar.signatures.counterpartySide.title).toBe('CUSTOMER CONFIRMATION');
    expect(ar.signatures.counterpartySide.roleLabel).toContain('Customer');

    const ap = buildConfirmationWording({
      accountCode: '331',
      fromDate: '2026-01-01',
      asOfDate: '2026-12-31',
      entityName: 'Acme Global LLC',
      partyName: 'Fabrikam Supply Ltd',
      localizationPack: 'global',
      regime: 'ifrs_sme',
    });
    expect(ap.wording.title).toBe('ACCOUNTS PAYABLE BALANCE CONFIRMATION');
    expect(ap.wording.subtitle).toBe('Confirmation period: 2026-01-01 to 2026-12-31 (Account 2000)');
    expect(ap.signatures.counterpartySide.title).toBe('SUPPLIER CONFIRMATION');
    expect(ap.signatures.counterpartySide.roleLabel).toContain('Supplier');

    const combined = JSON.stringify({ ar, ap });
    for (const forbidden of VN_BOILERPLATE) {
      expect(combined).not.toContain(forbidden);
    }
    expect(combined).not.toContain('\u2014');
  });

  it('preserves 100% Vietnamese TT133/TT99 wording by default and supports English locale on VN orgs', () => {
    const vn = buildConfirmationWording({
      accountCode: '131',
      fromDate: '2026-01-01',
      asOfDate: '2026-12-31',
      entityName: 'Công ty TNHH Minh An',
      partyName: 'Công ty CP Hải Đăng',
      localizationPack: 'vn',
      regime: 'tt133',
    });
    expect(vn.wording.title).toBe('BIÊN BẢN ĐỐI CHIẾU CÔNG NỢ');
    expect(vn.wording.subtitle).toContain('Tài khoản 131');
    expect(vn.wording.practiceNote).toContain('Pháp luật kế toán Việt Nam hiện hành');
    expect(vn.signatures.entitySide.title).toBe('ĐẠI DIỆN BÊN A');
    expect(vn.signatures.counterpartySide.title).toBe('ĐẠI DIỆN BÊN B');

    const vnEn = buildConfirmationWording({
      accountCode: '331',
      fromDate: '2026-01-01',
      asOfDate: '2026-12-31',
      entityName: 'Minh An Co., Ltd.',
      partyName: 'Hai Dang JSC',
      localizationPack: 'vn',
      regime: 'tt99',
      locale: 'en',
    });
    expect(vnEn.wording.title).toBe('ACCOUNTS PAYABLE BALANCE CONFIRMATION');
    expect(vnEn.wording.subtitle).toContain('(Account 331)');
    expect(vnEn.wording.practiceNote).not.toContain('Pháp luật kế toán Việt Nam');
  });

  it('queries 1100 AR and 2000 AP prefixes via effectiveBooksRegime for Global orgs instead of hardcoded 131/331', async () => {
    const globalAr = makeFakeContext({
      localizationPack: 'global',
      baseCurrency: 'USD',
      regime: 'us_gaap',
      hasArLines: true,
      hasApLines: false,
      arClosing: '1550.50',
      openingDebit: '500.25',
      openingCredit: '0',
      periodDebit: '1250.75',
      periodCredit: '200.50',
      closingDebit: '1751.00',
      closingCredit: '200.50',
    });
    const arSnap = await computePartyBalanceConfirmationSnapshot(globalAr.ctx, {
      legalEntityId: ENTITY_ID,
      partyId: PARTY_ID,
      fromDate: '2026-01-01',
      asOfDate: '2026-12-31',
    });
    expect(arSnap.accountCode).toBe('131');
    expect(arSnap.currency).toBe('USD');
    expect(arSnap.summary).toEqual({
      openingBalance: '500.25',
      periodDebit: '1250.75',
      periodCredit: '200.5',
      closingBalance: '1550.5',
      unlinkedBalance: '299.75',
    });
    expect(arSnap.wording.title).toBe('ACCOUNTS RECEIVABLE BALANCE CONFIRMATION');
    expect(arSnap.wording.subtitle).toContain('(Account 1100)');

    const activitySql = globalAr.queries.find((q) => q.toLowerCase().includes('as has_ar_lines')) ?? '';
    expect(activitySql).toContain("'1100%'");
    expect(activitySql).toContain("'2000%'");
    expect(activitySql).not.toContain("'131%'");
    expect(activitySql).not.toContain("'331%'");

    const totalsSql = globalAr.queries.find((q) => q.toLowerCase().includes('as opening_debit')) ?? '';
    expect(totalsSql).toContain("'1100%'");
    expect(totalsSql).not.toContain("'131%'");

    const globalAp = makeFakeContext({
      localizationPack: 'global',
      baseCurrency: 'GBP',
      regime: 'uk_gaap',
      hasArLines: false,
      hasApLines: true,
      arClosing: null,
      apClosing: '-1250.75',
      openingDebit: '0',
      openingCredit: '0',
      periodDebit: '0',
      periodCredit: '1250.75',
      closingDebit: '0',
      closingCredit: '1250.75',
    });
    const apSnap = await computePartyBalanceConfirmationSnapshot(globalAp.ctx, {
      legalEntityId: ENTITY_ID,
      partyId: PARTY_ID,
      fromDate: '2026-01-01',
      asOfDate: '2026-12-31',
    });
    expect(apSnap.accountCode).toBe('331');
    expect(apSnap.currency).toBe('GBP');
    expect(apSnap.summary.closingBalance).toBe('-1250.75');
    expect(apSnap.wording.title).toBe('ACCOUNTS PAYABLE BALANCE CONFIRMATION');
    expect(apSnap.wording.subtitle).toContain('(Account 2000)');

    const apTotalsSql = globalAp.queries.find((q) => q.toLowerCase().includes('as opening_debit')) ?? '';
    expect(apTotalsSql).toContain("'2000%'");
    expect(apTotalsSql).not.toContain("'331%'");
  });

  it('keeps VN TT133/TT99 SQL queries on 131/331 with Vietnamese wording', async () => {
    const vnCtx = makeFakeContext({
      localizationPack: 'vn',
      baseCurrency: 'VND',
      regime: 'tt133',
      hasArLines: true,
      hasApLines: false,
      arClosing: '10000000',
      openingDebit: '5000000',
      openingCredit: '0',
      periodDebit: '12000000',
      periodCredit: '7000000',
      closingDebit: '17000000',
      closingCredit: '7000000',
    });
    const snap = await computePartyBalanceConfirmationSnapshot(vnCtx.ctx, {
      legalEntityId: ENTITY_ID,
      partyId: PARTY_ID,
      fromDate: '2026-01-01',
      asOfDate: '2026-12-31',
    });
    expect(snap.wording.title).toBe('BIÊN BẢN ĐỐI CHIẾU CÔNG NỢ');
    expect(snap.wording.subtitle).toContain('Tài khoản 131');

    const activitySql = vnCtx.queries.find((q) => q.toLowerCase().includes('as has_ar_lines')) ?? '';
    expect(activitySql).toContain("'131%'");
    expect(activitySql).toContain("'331%'");
    expect(activitySql).not.toContain("'1100%'");
    expect(activitySql).not.toContain("'2000%'");
  });

  it('emits English deterministic triage summaries for Global orgs and preserves VN summaries', () => {
    const matches: BalanceConfirmationTriageMatch[] = [
      {
        source: 'bank_line',
        id: '00000000-0000-4000-8000-0000000000b1',
        matchReason: 'exact_delta',
        date: '2026-12-28',
        amount: '300.25',
        label: 'WIRE NORTHWIND INV-2026-0042',
      },
      {
        source: 'intake_item',
        id: '00000000-0000-4000-8000-0000000000i1',
        matchReason: 'invoice_number',
        date: '2026-12-28',
        amount: '300.25',
        label: 'remittance-advice.pdf',
      },
      {
        source: 'proposal',
        id: '00000000-0000-4000-8000-0000000000d1',
        matchReason: 'party_name',
        date: '2026-12-29',
        amount: '300.25',
        label: 'Receipt Northwind Traders',
      },
    ];

    const globalWithMatches = buildDeterministicTriageSummary({
      bookClosingBalance: '1550.5',
      claimedAmount: '1250.25',
      delta: '-300.25',
      matches,
      localizationPack: 'global',
      regime: 'us_gaap',
    });
    expect(globalWithMatches).toContain('Balance discrepancy: book balance 1550.5, counterparty reported 1250.25 (delta -300.25).');
    expect(globalWithMatches).toContain('1 unbooked bank line, 1 pending intake document, 1 pending proposal');
    expect(globalWithMatches).toContain('No automatic booking was made');
    expect(globalWithMatches).not.toContain('Không tự động hạch toán');
    expect(globalWithMatches).not.toContain('\u2014');

    const globalNoMatches = buildDeterministicTriageSummary({
      bookClosingBalance: '1550.5',
      claimedAmount: null,
      delta: null,
      matches: [],
      localizationPack: 'global',
    });
    expect(globalNoMatches).toContain('no specific claimed amount provided');
    expect(globalNoMatches).toContain('Ly found no matching unbooked bank lines');

    const vnSummary = buildDeterministicTriageSummary({
      bookClosingBalance: '10000000',
      claimedAmount: '7500000',
      delta: '-2500000',
      matches: [matches[0]!],
      localizationPack: 'vn',
      regime: 'tt133',
    });
    expect(vnSummary).toContain('Không tự động hạch toán');
    expect(vnSummary).toContain('1 dòng sao kê chưa hạch toán');
  });

  it('builds English Global AI triage prompts with Account 1100/2000, Tax ID, and PII shielding (and works with AI off)', async () => {
    // AI off -> returns null cleanly
    const offResult = await summarizeBalanceDisputeWithAi({
      entityName: 'Acme Global LLC',
      entityTaxCode: 'US-99-1234567',
      partyName: 'Northwind Traders Inc',
      partyTaxCode: 'US-88-7654321',
      direction: '131',
      bookClosingBalance: '1550.5',
      claimedAmount: '1250.25',
      delta: '-300.25',
      disputeNote: 'Wired 300.25 on Dec 28',
      deterministicSummary: 'Balance discrepancy: book balance 1550.5.',
      matches: [],
      localizationPack: 'global',
      regime: 'us_gaap',
    });
    expect(offResult).toBeNull();

    let capturedPrompt = '';
    const summary = await summarizeBalanceDisputeWithAi(
      {
        entityName: 'Acme Global LLC',
        entityTaxCode: 'US-99-1234567',
        partyName: 'Northwind Traders Inc',
        partyTaxCode: 'US-88-7654321',
        direction: '331',
        bookClosingBalance: '-2400.50',
        claimedAmount: '-2000.00',
        delta: '400.50',
        disputeNote: 'Credit memo CM-102 applied',
        deterministicSummary: 'Balance discrepancy: book balance -2400.50.',
        matches: [],
        localizationPack: 'global',
        regime: 'ifrs_sme',
      },
      async (prompt) => {
        capturedPrompt = prompt;
        return 'Review credit memo CM-102 and confirm open AP invoices manually.';
      },
    );

    expect(capturedPrompt).toContain('Account 2000 (Accounts Payable)');
    expect(capturedPrompt).toContain('Tax ID:');
    expect(capturedPrompt).toContain('Do not auto-book');
    expect(capturedPrompt).not.toContain('TK 331');
    expect(capturedPrompt).not.toContain('TK 131');
    expect(capturedPrompt).not.toContain('MST');
    expect(capturedPrompt).not.toContain('Acme Global LLC');
    expect(capturedPrompt).not.toContain('Northwind Traders Inc');
    expect(capturedPrompt).not.toContain('US-99-1234567');
    expect(capturedPrompt).not.toContain('US-88-7654321');
    expect(summary).toBe('Review credit memo CM-102 and confirm open AP invoices manually.');
  });

  it('maintains exact decimal.js precision on fractional multi-currency balances with zero float drift', () => {
    const summary = computeBalanceSummary({
      openingDebit: '0.1',
      openingCredit: '0',
      periodDebit: '0.2',
      periodCredit: '0',
      closingDebit: '0.3',
      closingCredit: '0',
    });
    expect(summary.closingBalance).toBe('0.3');

    const allocated = buildConfirmationOpenInvoices({
      accountCode: '131',
      closingBalance: '1550.5',
      asOfDate: '2026-12-31',
      receivableTermsDays: 30,
      documents: [
        { id: DOC_ID, series: 'INV', number: '2026-0042', date: '2026-11-15', total: '1250.75', currency: 'USD' },
      ],
    });
    expect(allocated.openInvoices).toHaveLength(1);
    expect(allocated.openInvoices[0]?.remaining).toBe('1250.75');
    expect(allocated.unlinkedBalance).toBe('299.75');
  });
});
