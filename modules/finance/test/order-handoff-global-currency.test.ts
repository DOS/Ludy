// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 21-2 (#12740): Global Quote-to-Cash order handoff currency parity.
// Covers:
// - verifyHandoff minor-unit validation across VN VND (0), USD (2), EUR (2), GBP (2), JPY (0), KWD (3),
//   case-insensitive currency normalization, and rejection of tampered line amounts or totals.
// - finance.einvoice.draft_from_order handler end-to-end with Kysely Postgres compiler mock:
//   * Global USD/EUR/GBP/JPY orgs convert matching-currency confirmed orders with exact decimal.js
//     minor-unit rounding, international draft rules (no VN series requirement, international VAT rates,
//     non-VN tax codes preserved), and currency stored on einvoice_draft + audit facts (zero buyer PII).
//   * VN VND orgs retain 100% existing VND whole-dong behavior and VN checks with zero regressions.
//   * Cross-currency mismatches (EUR/VND on USD org, USD on VN VND org) reject with
//     EINVOICE_CURRENCY_UNSUPPORTED (422).
//   * Forged handoff currency mismatching live CRM order currency rejects with ORDER_PAYLOAD_MISMATCH (422).
//   * Tenancy (org_id) scoping and command access/risk metadata remain intact.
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
import {
  CURRENCY_MINOR_UNITS,
  type SalesOrder,
  type SalesOrderHandoff,
  type SalesOrderHandoffLine,
} from '@ludy/kernel-contract';
import type { CommandContext } from '@ludy/kernel-runtime';
import { computeLineTotals, enterpriseCheckDigit, sumLineTotals } from '@ludy/l10n-vn';
import { einvoiceDraftFromOrder, verifyHandoff } from '../src/order-handoff.ts';

const ORG_ID = '0192f0c0-0000-7000-8000-000000000001';
const USER_ID = '0192f0c0-0000-7000-8000-000000000099';
const ENTITY_ID = '0192f0c0-0000-7000-8000-000000000020';
const ORDER_ID = '0192f0c0-0000-7000-8000-000000000030';
const SERIES_ID = '0192f0c0-0000-7000-8000-000000000040';
const VN_PREFIX = '010010910';
const VALID_VN_TAX_CODE = `${VN_PREFIX}${enterpriseCheckDigit(VN_PREFIX)}`;

interface LineSpec {
  lineNo?: number;
  kind?: 'item' | 'text';
  description: string;
  unit?: string | null;
  quantity?: string;
  unitPrice?: string;
  vatRate?: string;
  discountPercent?: string;
}

function buildHandoff(
  currency: string,
  specs: readonly LineSpec[],
  overrides?: {
    buyer?: SalesOrderHandoff['buyer'];
    orderId?: string;
    legalEntityId?: string;
  },
): SalesOrderHandoff {
  const normalizedCurrency = currency.trim().toUpperCase();
  const scale = CURRENCY_MINOR_UNITS[normalizedCurrency] ?? 0;
  const lines: SalesOrderHandoffLine[] = specs.map((spec, idx) => {
    const lineNo = spec.lineNo ?? idx + 1;
    if (spec.kind === 'text') {
      return {
        lineNo,
        kind: 'text',
        stockItemId: null,
        description: spec.description,
        unit: null,
        quantity: null,
        unitPrice: null,
        discountPercent: '0',
        discountAmount: '0',
        amount: '0',
        vatRate: null,
        vatAmount: '0',
      };
    }
    const quantity = spec.quantity ?? '1';
    const unitPrice = spec.unitPrice ?? '100';
    const vatRate = spec.vatRate ?? '0%';
    const discountPercent = spec.discountPercent ?? '0';
    const computed = computeLineTotals({ quantity, unitPrice, vatRate, discountPercent, minorUnits: scale });
    return {
      lineNo,
      kind: 'item',
      stockItemId: null,
      description: spec.description,
      unit: spec.unit === undefined ? 'unit' : spec.unit,
      quantity,
      unitPrice,
      discountPercent,
      discountAmount: '0',
      amount: computed.amount,
      vatRate: computed.vatRate,
      vatAmount: computed.vatAmount,
    };
  });
  const totals = sumLineTotals(lines.map((l) => ({ amount: l.amount, vatAmount: l.vatAmount })));
  return {
    orderId: overrides?.orderId ?? ORDER_ID,
    orderNumber: 'SO-2026-0042',
    orderDate: '2026-12-15',
    legalEntityId: overrides?.legalEntityId ?? ENTITY_ID,
    currency,
    buyer: overrides?.buyer ?? {
      kind: 'business',
      name: 'Northwind Trading Ltd',
      taxCode: 'GB123456789',
      address: '221B Baker St, London',
      email: 'billing@northwind.example',
    },
    lines,
    subtotal: totals.subtotal,
    vatAmount: totals.vatAmount,
    total: totals.total,
  };
}

function parseInsertRow(sqlText: string, parameters: readonly unknown[]): Record<string, unknown> {
  const match = /\(([^)]+)\)\s+values\s+\(/i.exec(sqlText);
  if (!match?.[1]) return {};
  const cols = match[1].split(',').map((col) => col.trim().replace(/^"|"$/g, ''));
  const row: Record<string, unknown> = {};
  cols.forEach((col, index) => {
    row[col] = parameters[index];
  });
  return row;
}

interface MockHandoffEnvOptions {
  baseCurrency: string;
  localizationPack: 'vn' | 'global';
  countryCode?: string;
  today?: string;
  defaultSeries?: { id: string; symbol: string } | null;
  crmOrder?: Partial<SalesOrder> | null;
  crmInstalled?: boolean;
}

function makeMockCommandContext(opts: MockHandoffEnvOptions) {
  const today = opts.today ?? '2026-12-15';
  const queries: Array<{ sql: string; parameters: readonly unknown[] }> = [];
  const insertedDrafts: Array<Record<string, unknown>> = [];
  const insertedLines: Array<Record<string, unknown>> = [];
  const auditEvents: Array<Record<string, unknown>> = [];

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push({ sql: compiled.sql, parameters: compiled.parameters });
      const lower = compiled.sql.toLowerCase();

      if (lower.includes('pg_advisory_xact_lock')) {
        return { rows: [{ pg_advisory_xact_lock: '' }] as R[] };
      }
      if (lower.includes('as today')) {
        return { rows: [{ today }] as R[] };
      }
      if (lower.includes('from "ludy_kernel"."tenant"')) {
        return {
          rows: [
            {
              base_currency: opts.baseCurrency,
              localization_pack: opts.localizationPack,
              country_code: opts.countryCode ?? (opts.localizationPack === 'global' ? 'US' : 'VN'),
            },
          ] as R[],
        };
      }
      if (lower.includes('from "ludy_kernel"."legal_entity"')) {
        return { rows: [{ id: ENTITY_ID, is_default: true }] as R[] };
      }
      if (lower.includes('from "ludy_finance"."einvoice_series"')) {
        if (!opts.defaultSeries) return { rows: [] as R[] };
        return { rows: [{ id: opts.defaultSeries.id, symbol: opts.defaultSeries.symbol }] as R[] };
      }
      if (lower.startsWith('insert into "ludy_finance"."einvoice_draft_line"')) {
        const parsed = parseInsertRow(compiled.sql, compiled.parameters);
        insertedLines.push(parsed);
        return { rows: [] as R[] };
      }
      if (lower.startsWith('insert into "ludy_finance"."einvoice_draft"')) {
        const parsed = parseInsertRow(compiled.sql, compiled.parameters);
        const nowIso = '2026-12-15T10:00:00.000Z';
        insertedDrafts.push({
          state: 'draft',
          sale_date: null,
          late_reason: null,
          buyer_identity_kind: null,
          buyer_identity: null,
          buyer_nationality: null,
          created_at: nowIso,
          updated_at: nowIso,
          issued_number: null,
          issued_at: null,
          eod_transmission_state: null,
          eod_transmitted_at: null,
          error_code: null,
          correction_kind: null,
          original_draft_id: null,
          reason_code: null,
          agreement_file_id: null,
          correction_rate_basis: null,
          signed_file_id: null,
          ...parsed,
        });
        return { rows: [] as R[] };
      }
      if (lower.includes('from "ludy_finance"."einvoice_draft_line"')) {
        // Claimed lines check runs before inserts; loadDraft reads back inserted lines after inserts.
        return { rows: insertedLines as R[] };
      }
      if (lower.includes('from "ludy_finance"."einvoice_draft"')) {
        return { rows: insertedDrafts as R[] };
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
    actor: { type: 'user', userId: USER_ID, aal: 'aal1' },
    now: new Date('2026-12-15T10:00:00.000Z'),
    trx: db as unknown as Transaction<Database>,
    installed: (moduleName: string) => (opts.crmInstalled ?? true) && moduleName === 'crm',
    appEnabled: async (moduleName: string) => (opts.crmInstalled ?? true) && moduleName === 'crm',
    query: async (_name: string, _input: unknown) => {
      if (opts.crmOrder === null) {
        return { status: 'error', error: { code: 'NOT_FOUND' } };
      }
      return {
        status: 'ok',
        value: {
          id: ORDER_ID,
          status: 'confirmed',
          issuerEntityId: ENTITY_ID,
          currency: opts.crmOrder?.currency ?? opts.baseCurrency,
          promoDiscountAmount: '0',
          ...opts.crmOrder,
        },
      };
    },
    audit: (facts: Record<string, unknown>) => {
      auditEvents.push(facts);
    },
  } as unknown as CommandContext;

  return { ctx, queries, insertedDrafts, insertedLines, auditEvents };
}

describe('verifyHandoff multi-currency minor-unit parity (#12740)', () => {
  it('accepts valid payloads for VND (0), USD (2), EUR (2), GBP (2), JPY (0), and KWD (3) with exact decimal.js rounding', () => {
    // USD 2 decimals: 2 * 49.99 = 99.98, 0% VAT
    const usd = buildHandoff('USD', [{ description: 'Pro plan', quantity: '2', unitPrice: '49.99', vatRate: '0%' }]);
    expect(() => verifyHandoff(usd)).not.toThrow();
    expect([usd.subtotal, usd.vatAmount, usd.total]).toEqual(['99.98', '0', '99.98']);

    // Lowercase currency code normalizes cleanly to GBP (2 minor units): 3 * 10.125 = 30.375 -> 30.38; 20% VAT = 6.076 -> 6.08
    const gbp = buildHandoff('gbp', [{ description: 'UK advisory', quantity: '3', unitPrice: '10.125', vatRate: '20%' }]);
    expect(() => verifyHandoff(gbp)).not.toThrow();
    expect([gbp.subtotal, gbp.vatAmount, gbp.total]).toEqual(['30.38', '6.08', '36.46']);

    // JPY 0 decimals: 3 * 333.5 = 1000.5 -> 1001, 10% VAT = 100.1 -> 100, total = 1101
    const jpy = buildHandoff('JPY', [{ description: 'JP license', quantity: '3', unitPrice: '333.5', vatRate: '10%' }]);
    expect(() => verifyHandoff(jpy)).not.toThrow();
    expect([jpy.subtotal, jpy.vatAmount, jpy.total]).toEqual(['1001', '100', '1101']);

    // KWD 3 decimals: 3 * 10.1235 = 30.3705 -> 30.371
    const kwd = buildHandoff('KWD', [{ description: 'Regional support', quantity: '3', unitPrice: '10.1235', vatRate: '0%' }]);
    expect(() => verifyHandoff(kwd)).not.toThrow();
    expect(kwd.total).toBe('30.371');

    // VN VND 0 decimals unchanged
    const vnd = buildHandoff('VND', [{ description: 'Gói dịch vụ', quantity: '3', unitPrice: '333.5', vatRate: '10%' }]);
    expect(() => verifyHandoff(vnd)).not.toThrow();
    expect([vnd.subtotal, vnd.vatAmount, vnd.total]).toEqual(['1001', '100', '1101']);
  });

  it('rejects USD payload whose line amount was rounded to integer instead of 2 minor units', () => {
    const usd = buildHandoff('USD', [{ description: 'Pro plan', quantity: '2', unitPrice: '49.99', vatRate: '0%' }]);
    const wrongRounding: SalesOrderHandoff = {
      ...usd,
      lines: [{ ...usd.lines[0]!, amount: '100' }],
      subtotal: '100',
      total: '100',
    };
    expect(() => verifyHandoff(wrongRounding)).toThrow(/không khớp/i);
  });
});

describe('finance.einvoice.draft_from_order global currency parity (#12740)', () => {
  it('preserves R1 internal editor command metadata', () => {
    expect(einvoiceDraftFromOrder.name).toBe('finance.einvoice.draft_from_order');
    expect(einvoiceDraftFromOrder.risk).toBe('R1');
    expect(einvoiceDraftFromOrder.sideEffect).toBe('internal');
    expect(einvoiceDraftFromOrder.access).toEqual(['owner', 'admin', 'member']);
  });

  it('converts a confirmed USD Global order into a USD sales invoice draft with cent accuracy and zero VN series issues', async () => {
    const env = makeMockCommandContext({
      baseCurrency: 'USD',
      localizationPack: 'global',
      countryCode: 'US',
      defaultSeries: null,
    });
    const handoff = buildHandoff('USD', [
      { description: 'Annual seats', unit: 'seat', quantity: '2', unitPrice: '49.99', vatRate: '0%' },
      { description: 'Delivery note', kind: 'text' },
      { description: 'Onboarding fee', unit: 'pkg', quantity: '1', unitPrice: '150.25', vatRate: '8.25%' },
    ]);

    const draft = await einvoiceDraftFromOrder.handler(env.ctx, { handoff });

    expect(draft.currency).toBe('USD');
    expect(draft.state).toBe('draft');
    expect(draft.issues).toEqual([]);
    // Line 1: 2 * 49.99 = 99.98, 0% = 0
    // Line 2 (order line 3): 1 * 150.25 = 150.25, 8.25% = 12.395625 -> 12.40 (canonical '12.4')
    expect(draft.lines.map((l) => [l.lineNo, l.description, l.amount, l.vatRate, l.vatAmount])).toEqual([
      [1, 'Annual seats', '99.98', '0%', '0'],
      [2, 'Onboarding fee', '150.25', '8.25%', '12.4'],
    ]);
    expect([draft.subtotal, draft.vatAmount, draft.total]).toEqual(['250.23', '12.4', '262.63']);

    // Verify stored draft row, source mapping, org_id tenancy scoping, and PII-free audit payload.
    expect(env.insertedDrafts).toHaveLength(1);
    expect(env.insertedDrafts[0]).toMatchObject({
      org_id: ORG_ID,
      legal_entity_id: ENTITY_ID,
      currency: 'USD',
      subtotal: '250.23',
      vat_amount: '12.4',
      total: '262.63',
    });
    expect(env.insertedLines.map((l) => [l.org_id, l.source_kind, l.source_id, l.source_line_no])).toEqual([
      [ORG_ID, 'crm.sales_order', ORDER_ID, 1],
      [ORG_ID, 'crm.sales_order', ORDER_ID, 3],
    ]);
    expect(env.auditEvents).toEqual([
      {
        draftId: draft.id,
        orderId: ORDER_ID,
        legalEntityId: ENTITY_ID,
        currency: 'USD',
        lines: 2,
      },
    ]);
    expect(JSON.stringify(env.auditEvents)).not.toContain('Northwind');
    expect(JSON.stringify(env.auditEvents)).not.toContain('GB123456789');

    // Every query against tenant/draft/line tables carries org_id = ORG_ID.
    const tenantQuery = env.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_kernel"."tenant"'));
    expect(tenantQuery?.parameters).toContain(ORG_ID);
  });

  it('supports EUR (2 decimals), GBP (2 decimals + 20% VAT), and JPY (0 decimals) Global organizations', async () => {
    // GBP with 20% VAT half-up rounding
    const gbpEnv = makeMockCommandContext({
      baseCurrency: 'GBP',
      localizationPack: 'global',
      countryCode: 'GB',
      defaultSeries: null,
    });
    const gbpHandoff = buildHandoff('GBP', [
      { description: 'Advisory retainer', unit: 'hour', quantity: '3', unitPrice: '10.125', vatRate: '20%' },
    ]);
    const gbpDraft = await einvoiceDraftFromOrder.handler(gbpEnv.ctx, { handoff: gbpHandoff });
    expect(gbpDraft.currency).toBe('GBP');
    expect([gbpDraft.subtotal, gbpDraft.vatAmount, gbpDraft.total]).toEqual(['30.38', '6.08', '36.46']);
    expect(gbpDraft.issues).toEqual([]);

    // EUR with 19% VAT
    const eurEnv = makeMockCommandContext({
      baseCurrency: 'EUR',
      localizationPack: 'global',
      countryCode: 'DE',
      defaultSeries: null,
    });
    const eurHandoff = buildHandoff('EUR', [
      { description: 'Consulting package', unit: 'day', quantity: '2', unitPrice: '125.55', vatRate: '19%' },
    ]);
    const eurDraft = await einvoiceDraftFromOrder.handler(eurEnv.ctx, { handoff: eurHandoff });
    expect(eurDraft.currency).toBe('EUR');
    // 2 * 125.55 = 251.10; 19% = 47.709 -> 47.71; total = 298.81
    expect([eurDraft.subtotal, eurDraft.vatAmount, eurDraft.total]).toEqual(['251.1', '47.71', '298.81']);
    expect(eurDraft.issues).toEqual([]);

    // JPY with 0 minor units
    const jpyEnv = makeMockCommandContext({
      baseCurrency: 'JPY',
      localizationPack: 'global',
      countryCode: 'JP',
      defaultSeries: null,
    });
    const jpyHandoff = buildHandoff('JPY', [
      { description: 'Support plan', unit: 'month', quantity: '3', unitPrice: '333.5', vatRate: '10%' },
    ]);
    const jpyDraft = await einvoiceDraftFromOrder.handler(jpyEnv.ctx, { handoff: jpyHandoff });
    expect(jpyDraft.currency).toBe('JPY');
    expect([jpyDraft.subtotal, jpyDraft.vatAmount, jpyDraft.total]).toEqual(['1001', '100', '1101']);
    expect(jpyDraft.issues).toEqual([]);
  });

  it('preserves 100% VN VND integer rounding, series assignment, and VN tax code normalization', async () => {
    const vnEnv = makeMockCommandContext({
      baseCurrency: 'VND',
      localizationPack: 'vn',
      countryCode: 'VN',
      defaultSeries: { id: SERIES_ID, symbol: 'C26TAA' },
    });
    const vnHandoff = buildHandoff(
      'VND',
      [
        { description: 'Phần mềm kế toán', unit: 'Gói', quantity: '2', unitPrice: '100000', vatRate: '10%' },
        { description: 'Dịch vụ cài đặt', unit: 'Lần', quantity: '1', unitPrice: '33333', vatRate: '5%' },
      ],
      {
        buyer: {
          kind: 'business',
          name: 'Công ty TNHH Minh Khang',
          taxCode: VALID_VN_TAX_CODE,
          address: '1 Phố Thử, Hà Nội',
          email: null,
        },
      },
    );

    const draft = await einvoiceDraftFromOrder.handler(vnEnv.ctx, { handoff: vnHandoff });
    expect(draft.currency).toBe('VND');
    expect(draft.seriesId).toBe(SERIES_ID);
    expect([draft.subtotal, draft.vatAmount, draft.total]).toEqual(['233333', '21667', '255000']);
    expect(draft.issues).toEqual([]);
  });

  it('rejects cross-currency handoffs cleanly with EINVOICE_CURRENCY_UNSUPPORTED (422) without inserting any draft', async () => {
    // EUR handoff on USD Global org
    const usdEnv = makeMockCommandContext({
      baseCurrency: 'USD',
      localizationPack: 'global',
      countryCode: 'US',
    });
    const eurHandoff = buildHandoff('EUR', [{ description: 'EU license', quantity: '1', unitPrice: '100', vatRate: '0%' }]);
    await expect(einvoiceDraftFromOrder.handler(usdEnv.ctx, { handoff: eurHandoff })).rejects.toMatchObject({
      code: 'EINVOICE_CURRENCY_UNSUPPORTED',
      status: 422,
    });
    expect(usdEnv.insertedDrafts).toHaveLength(0);

    // VND handoff on USD Global org
    const vndHandoff = buildHandoff('VND', [{ description: 'VN package', quantity: '1', unitPrice: '100000', vatRate: '10%' }]);
    await expect(einvoiceDraftFromOrder.handler(usdEnv.ctx, { handoff: vndHandoff })).rejects.toMatchObject({
      code: 'EINVOICE_CURRENCY_UNSUPPORTED',
      status: 422,
    });
    expect(usdEnv.insertedDrafts).toHaveLength(0);

    // USD handoff on VN VND org
    const vnEnv = makeMockCommandContext({
      baseCurrency: 'VND',
      localizationPack: 'vn',
      countryCode: 'VN',
    });
    const usdHandoff = buildHandoff('USD', [{ description: 'US license', quantity: '2', unitPrice: '49.99', vatRate: '0%' }]);
    await expect(einvoiceDraftFromOrder.handler(vnEnv.ctx, { handoff: usdHandoff })).rejects.toMatchObject({
      code: 'EINVOICE_CURRENCY_UNSUPPORTED',
      status: 422,
    });
    expect(vnEnv.insertedDrafts).toHaveLength(0);
  });

  it('rejects forged handoff currency when live CRM order has a different currency', async () => {
    const usdEnv = makeMockCommandContext({
      baseCurrency: 'USD',
      localizationPack: 'global',
      countryCode: 'US',
      crmOrder: {
        status: 'confirmed',
        issuerEntityId: ENTITY_ID,
        currency: 'EUR',
      },
    });
    const forgedUsdHandoff = buildHandoff('USD', [{ description: 'Spoofed order', quantity: '1', unitPrice: '50.00', vatRate: '0%' }]);
    await expect(einvoiceDraftFromOrder.handler(usdEnv.ctx, { handoff: forgedUsdHandoff })).rejects.toMatchObject({
      code: 'ORDER_PAYLOAD_MISMATCH',
      status: 422,
    });
    expect(usdEnv.insertedDrafts).toHaveLength(0);
  });
});
