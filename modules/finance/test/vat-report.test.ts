// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the single-statement VAT working loader (#613): verifies loadVatReport issues exactly one SQL
// statement with limit gating before child aggregation, preserves RLS-scoped tables, maps all fields and edge cases
// (tax table vs line estimate, payment checks, carry-forward, supplementary sales, late sales), and fails closed on limits.
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely';
import { describe, expect, it } from 'vitest';
import { DomainError, type QueryContext } from '@ludy/kernel-runtime';
import { VAT_PERIOD_LIMIT, loadMonthlyNotDeductibleVat, loadVatCarryForward, loadVatReport, loadVatWorkingTotals } from '../src/vat.ts';
import { computeCashflowTaxTrends } from '../src/close-intelligence.ts';
import { reducedRateWorksheet } from '../src/domain/reduced-rate-appendix.ts';

const ORG = '0192a000-0000-7000-8000-0000000000aa';
const ENTITY = '0192a000-0000-7000-8000-0000000000bb';

interface VatRowOverrides {
  entity_allowed?: boolean;
  tax_code?: string | null;
  purchase_over?: boolean;
  sale_over?: boolean;
  late_sale_over?: boolean;
  purchases?: unknown[];
  purchase_lines?: unknown[];
  purchase_rates?: unknown[];
  purchase_marks?: unknown[];
  purchase_suggested_vouchers?: unknown[];
  sales?: unknown[];
  sale_lines?: unknown[];
  sale_rates?: unknown[];
  late_sales?: unknown[];
  filed_returns?: unknown[];
  locked_through?: string | null;
  lock_updated_at?: Date | string | null;
  lock_events?: unknown[];
}

function emptyVatRow(overrides: VatRowOverrides = {}) {
  return {
    entity_allowed: true,
    tax_code: '0309876546',
    purchase_over: false,
    sale_over: false,
    late_sale_over: false,
    purchases: [],
    purchase_lines: [],
    purchase_rates: [],
    purchase_marks: [],
    purchase_suggested_vouchers: [],
    sales: [],
    sale_lines: [],
    sale_rates: [],
    late_sales: [],
    filed_returns: [],
    locked_through: null,
    lock_updated_at: null,
    lock_events: [],
    ...overrides,
  };
}

function captureVatQuery(overrides: VatRowOverrides = {}) {
  const queries: CompiledQuery[] = [];
  const baseDriver = new DummyDriver();
  const row = emptyVatRow(overrides);
  const trx = new Kysely<never>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createDriver: () => ({
        init: () => baseDriver.init(),
        acquireConnection: async () => ({
          executeQuery: async <R>(compiledQuery: CompiledQuery) => {
            queries.push(compiledQuery);
            return { rows: [row as unknown as R] };
          },
          streamQuery: async function* <R>(): AsyncIterableIterator<{ rows: R[] }> {
            yield { rows: [] };
          },
        }),
        beginTransaction: () => baseDriver.beginTransaction(),
        commitTransaction: () => baseDriver.commitTransaction(),
        rollbackTransaction: () => baseDriver.rollbackTransaction(),
        releaseConnection: () => baseDriver.releaseConnection(),
        destroy: () => baseDriver.destroy(),
      }),
    },
  });
  const ctx = { orgId: ORG, trx } as unknown as QueryContext;
  return { queries, run: (period: string, legalEntityId = ENTITY) => loadVatReport(ctx, period, legalEntityId) };
}

describe('loadVatReport single-statement SQL (#613)', () => {
  it('reads every VAT working table in exactly one SQL statement for months and quarters', async () => {
    for (const period of ['2026-09', '2026-Q3']) {
      const { queries, run } = captureVatQuery();
      const report = await run(period);
      expect(report.period.period).toBe(period);
      expect(queries).toHaveLength(1);

      const query = queries[0]!;
      const sqlLower = query.sql.toLowerCase();
      expect(sqlLower).toContain('purchase_docs as materialized');
      expect(sqlLower).toContain('sale_docs as materialized');
      expect(sqlLower).toContain('late_sale_docs as materialized');
      expect(sqlLower).toContain('within_limits as materialized');
      expect(sqlLower).toContain('late_sale_periods as materialized');
      expect(sqlLower).toContain('lock_row as materialized');
      expect(sqlLower).toContain('lock_targets as materialized');

      const normalizedSql = query.sql.replace(/"/g, '');
      for (const table of [
        'ludy_kernel.legal_entity',
        'ludy_kernel.tenant',
        'ludy_finance.purchase_document',
        'ludy_finance.purchase_line',
        'ludy_finance.purchase_tax_rate',
        'ludy_finance.input_vat_check',
        'ludy_finance.supplier_payment',
        'ludy_finance.cash_voucher',
        'ludy_kernel.proposal',
        'ludy_finance.vat_return_filed',
        'ludy_finance.period_lock',
        'ludy_kernel.audit_event',
        'ludy_finance.einvoice_draft',
        'ludy_finance.einvoice_series',
        'ludy_finance.journal_entry',
        'ludy_kernel.party',
        'ludy_finance.purchase_document_void',
      ]) {
        expect(normalizedSql).toContain(table);
      }

      // Limit gating runs before child aggregation using set-based CTE JOINs and LIMIT 1 LATERAL probes, never per-row child SubPlans or unhashed ANY(ARRAY(...)) scans.
      expect(query.parameters).toContain(VAT_PERIOD_LIMIT + 1);
      expect(query.parameters).toContain(VAT_PERIOD_LIMIT);
      expect(sqlLower).toContain('cross join lateral');
      expect(sqlLower).toContain('left join lateral');
      expect(normalizedSql).toContain('FROM purchase_docs pd');
      expect(normalizedSql).toContain('FROM sale_docs pd');
      expect(normalizedSql).not.toContain('ANY (ARRAY(');
      expect(query.sql).toContain('d.subtotal::text');
      expect(query.sql).toContain('d.invoice_date::text');
      expect(query.sql).not.toContain('SECURITY DEFINER');
    }
  });

  it('refuses an entity outside caller scope with LEGAL_ENTITY_NOT_ALLOWED', async () => {
    const { run } = captureVatQuery({ entity_allowed: false });
    await expect(run('2026-09')).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED', status: 403 });
  });

  it('fails closed with PERIOD_TOO_LARGE when purchases, sales, or late sales exceed VAT_PERIOD_LIMIT', async () => {
    for (const flag of ['purchase_over', 'sale_over', 'late_sale_over'] as const) {
      const { run } = captureVatQuery({ [flag]: true });
      const err = await run('2026-09').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DomainError);
      expect(err).toMatchObject({
        code: 'PERIOD_TOO_LARGE',
        status: 422,
        message: `Kỳ này có hơn ${VAT_PERIOD_LIMIT} hóa đơn; hệ thống chưa lập được bảng kê lớn như vậy`,
      });
    }
  });
});

describe('loadVatReport mapping parity (#613)', () => {
  it('maps purchases, tax-table vs line-estimated rates, payment checks, carry-forward, supplementary, and late sales', async () => {
    const { run } = captureVatQuery({
      tax_code: null,
      purchases: [
        {
          id: 'doc-p1',
          invoice_date: '2026-08-25',
          entry_date: '2026-09-05',
          invoice_series: 'K26TAA',
          invoice_number: '101',
          subtotal: '9000000.0000',
          vat_amount: '900000.0000',
          total: '9900000.0000',
          payment_method: 'TM',
          created_at: '2026-09-05T02:00:00.000Z',
          name: 'Nhà cung cấp A',
          tax_code: '0101234564',
          correction_kind: 'adjustment',
          corrected_series: 'K26TAA',
          corrected_number: '100',
        },
        {
          id: 'doc-p2',
          invoice_date: '2026-09-10',
          entry_date: '2026-09-10',
          invoice_series: 'K26TAB',
          invoice_number: '102',
          subtotal: '10000000.0000',
          vat_amount: '1000000.0000',
          total: '11000000.0000',
          payment_method: 'TM/CK',
          created_at: '2026-09-10T02:00:00.000Z',
          name: 'Nhà cung cấp B',
          tax_code: null,
          correction_kind: null,
          corrected_series: null,
          corrected_number: null,
        },
      ],
      purchase_lines: [
        ['doc-p1', '9000000.0000', '10%'],
        ['doc-p2', '10000000.0000', '10%'],
      ],
      purchase_rates: [['doc-p1', '10%', '9000000.0000', '900000.0000']],
      purchase_marks: [
        {
          document_id: 'doc-p1',
          outcome: 'not_deductible',
          voucher_id: null,
          note: 'Trả tiền mặt',
          created_at: '2026-09-06T03:00:00.000Z',
        },
        {
          // A cleared mark counts as unchecked.
          document_id: 'doc-p2',
          outcome: 'cleared',
          voucher_id: null,
          note: null,
          created_at: '2026-09-11T03:00:00.000Z',
        },
      ],
      sales: [
        {
          id: 'doc-s1',
          invoice_date: '2026-09-15',
          sale_date: null,
          entry_date: '2026-09-15',
          invoice_series: 'C26TAA',
          invoice_number: '1',
          subtotal: '2000000.0000',
          vat_amount: '200000.0000',
          total: '2200000.0000',
          payment_method: 'CK',
          created_at: '2026-09-15T04:00:00.000Z',
          name: 'Khách hàng 1',
          tax_code: '0109999999',
          correction_kind: null,
          corrected_series: null,
          corrected_number: null,
        },
        {
          // Sale of 2026-09 issued in October and recorded AFTER period lock fallback timestamp -> supplementary.
          id: 'doc-s2',
          invoice_date: '2026-10-05',
          sale_date: '2026-09-20',
          entry_date: '2026-10-05',
          invoice_series: 'C26TAA',
          invoice_number: '2',
          subtotal: '1000000.0000',
          vat_amount: '100000.0000',
          total: '1100000.0000',
          payment_method: 'CK',
          created_at: '2026-10-05T05:00:00.000Z',
          name: 'Khách hàng 2',
          tax_code: null,
          correction_kind: null,
          corrected_series: null,
          corrected_number: null,
        },
      ],
      sale_lines: [
        ['doc-s1', '2000000.0000', '10%'],
        ['doc-s2', '1000000.0000', '10%'],
      ],
      sale_rates: [],
      late_sales: [
        {
          id: 'doc-ls1',
          invoice_series: 'C26TAA',
          invoice_number: '3',
          name: 'Khách hàng 3',
          invoice_date: '2026-09-18',
          sale_date: '2026-08-12',
          total: '550000.0000',
          vat_amount: '50000.0000',
          created_at: '2026-09-18T02:00:00.000Z',
        },
        {
          id: 'doc-ls2',
          invoice_series: 'C26TAA',
          invoice_number: '4',
          name: 'Khách hàng 4',
          invoice_date: '2026-09-19',
          sale_date: '2026-07-10',
          total: '550000.0000',
          vat_amount: '50000.0000',
          created_at: '2026-09-19T02:00:00.000Z',
        },
      ],
      filed_returns: [
        {
          period: '2026-08',
          status: 'filed',
          source: 'entered',
          carried_in_amount: '0.0000',
          deductible_amount: '100000.0000',
          carried_out_amount: '500000.0000',
          created_at: '2026-09-19T00:00:00.000Z',
        },
        {
          period: '2026-09',
          status: 'withdrawn',
          source: null,
          carried_in_amount: null,
          deductible_amount: null,
          carried_out_amount: null,
          created_at: '2026-09-20T00:00:00.000Z',
        },
      ],
      locked_through: '2026-09-30',
      // No audit event for 2026-09 lock -> uses lock_updated_at fallback; 2026-08 uses audit event.
      lock_updated_at: new Date('2026-10-02T00:00:00.000Z'),
      lock_events: [{ period: '2026-08', at: '2026-09-05T00:00:00.000Z' }],
    });

    const report = await run('2026-09');
    expect(report.input.totals).toMatchObject({ taxable: '19000000', vat: '1900000', documents: 2 });
    expect(report.input.documents[0]).toMatchObject({
      id: 'doc-p1',
      warnings: ['declared_late'],
      correction: { kind: 'adjustment', series: 'K26TAA', number: '100', basis: 'posting_date' },
    });
    expect(report.input.documents[1]?.warnings).toEqual(['check_payment']);
    expect(report.paymentChecks).toMatchObject({
      vatAtRisk: '1900000',
      notDeductibleVat: '900000',
      unchecked: 1,
      suggested25: '1000000',
    });

    // Even when tax_code is null, recorded sales make output.available true; doc-s2 moves to supplementary.
    expect(report.output.available).toBe(true);
    expect(report.output.documents.map((d) => d.id)).toEqual(['doc-s1']);
    expect(report.output.totals).toMatchObject({ taxable: '2000000', vat: '200000', documents: 1 });
    expect(report.supplementary.documents.map((d) => d.id)).toEqual(['doc-s2']);
    expect(report.supplementary.documents[0]?.warnings).toEqual(['late_sale']);
    expect(report.supplementary.totals).toMatchObject({ taxable: '1000000', vat: '100000', documents: 1 });

    // Withdrawn 2026-09 return counts as null; carryForward comes from 2026-08.
    expect(report.filed).toBeNull();
    expect(report.carryForward).toMatchObject({ amount: '500000', lookedFor: ['2026-08'], previous: { period: '2026-08' } });

    // 2026-08 was locked at 2026-09-05 (filed at 2026-09-19, earlier wins) -> doc-ls1 (2026-09-18) is supplementary.
    // 2026-07 has no filing and no audit lock event -> lock_updated_at (2026-10-02) applies -> doc-ls2 (2026-09-19) is NOT supplementary.
    expect(report.lateSales).toEqual([
      expect.objectContaining({ documentId: 'doc-ls1', originalPeriod: '2026-08', supplementary: true }),
      expect.objectContaining({ documentId: 'doc-ls2', originalPeriod: '2026-07', supplementary: false }),
    ]);
  });

  it('maps suggestedVoucher and partyId onto paymentChecks items (#6645)', async () => {
    const partyId = '0192a000-0000-7000-8000-000000000111';
    const voucherId = '0192a000-0000-7000-8000-000000000222';
    const { run } = captureVatQuery({
      purchases: [
        {
          id: '0192a000-0000-7000-8000-000000000333',
          party_id: partyId,
          invoice_date: '2026-09-10',
          entry_date: '2026-09-10',
          invoice_series: 'C26TAA',
          invoice_number: '101',
          subtotal: '9000000.0000',
          vat_amount: '900000.0000',
          total: '9900000.0000',
          payment_method: 'TM',
          created_at: '2026-09-10T01:00:00.000Z',
          name: 'Công ty An Phát',
          tax_code: null,
          correction_kind: null,
          corrected_series: null,
          corrected_number: null,
        },
      ],
      purchase_lines: [['0192a000-0000-7000-8000-000000000333', '9000000.0000', '10%']],
      purchase_suggested_vouchers: [
        {
          document_id: '0192a000-0000-7000-8000-000000000333',
          id: voucherId,
          voucher_type: 'bank_debit',
          number: 7,
          voucher_date: '2026-09-12',
          amount: '9900000.0000',
          description: 'Thanh toán hóa đơn 101',
        },
      ],
    });
    const report = await run('2026-09');
    expect(report.paymentChecks.items).toEqual([
      {
        documentId: '0192a000-0000-7000-8000-000000000333',
        partyId,
        paymentMethod: 'TM',
        methodKind: 'cash',
        threshold: '5000000',
        total: '9900000',
        vatAmount: '900000',
        reason: 'single',
        mark: null,
        suggestedVoucher: {
          id: voucherId,
          code: 'BN00007',
          date: '2026-09-12',
          amount: '9900000',
          description: 'Thanh toán hóa đơn 101',
        },
      },
    ]);
  });

  it('marks output unavailable when tax_code is null and no sales exist', async () => {
    const { run } = captureVatQuery({ tax_code: null, sales: [] });
    const report = await run('2026-09');
    expect(report.output).toMatchObject({ available: false, documents: [], totals: { taxable: '0', vat: '0', documents: 0 } });
  });

  it('accepts Jan 2027 8% adjustment/replacement of a Dec 2026 invoice on original rate basis and includes it in the Reduced-Rate Appendix (#8358)', async () => {
    const { queries, run } = captureVatQuery({
      purchases: [
        {
          id: 'doc-p-adj',
          party_id: 'party-p1',
          invoice_date: '2027-01-12',
          entry_date: '2027-01-12',
          invoice_series: 'K27TAA',
          invoice_number: '11',
          subtotal: '-2000000.0000',
          vat_amount: '-160000.0000',
          total: '-2160000.0000',
          payment_method: 'CK',
          created_at: '2027-01-12T02:00:00.000Z',
          name: 'NCC Giảm giá',
          tax_code: '0101234564',
          correction_kind: 'adjustment',
          corrected_series: 'K26TAA',
          corrected_number: '90',
          original_invoice_date: '2026-12-28',
        },
      ],
      purchase_lines: [['doc-p-adj', '-2000000.0000', '8%']],
      sales: [
        {
          id: 'doc-s-ret',
          invoice_date: '2027-01-10',
          sale_date: null,
          entry_date: '2027-01-10',
          invoice_series: 'C27TAA',
          invoice_number: '1',
          subtotal: '-5000000.0000',
          vat_amount: '-400000.0000',
          total: '-5400000.0000',
          payment_method: 'CK',
          created_at: '2027-01-10T02:00:00.000Z',
          name: 'Khách hàng Trả lại',
          tax_code: '0109999999',
          correction_kind: 'adjustment',
          corrected_series: 'C26TAA',
          corrected_number: '50',
          original_invoice_date: '2026-12-20',
          correction_rate_basis: 'original',
        },
        {
          id: 'doc-s-amt',
          invoice_date: '2027-01-11',
          sale_date: null,
          entry_date: '2027-01-11',
          invoice_series: 'C27TAA',
          invoice_number: '2',
          subtotal: '1000000.0000',
          vat_amount: '80000.0000',
          total: '1080000.0000',
          payment_method: 'CK',
          created_at: '2027-01-11T02:00:00.000Z',
          name: 'Khách hàng Đổi giá',
          tax_code: '0109999999',
          correction_kind: 'adjustment',
          corrected_series: 'C26TAA',
          corrected_number: '51',
          original_invoice_date: '2026-12-20',
          correction_rate_basis: 'correction_date',
        },
        {
          id: 'doc-s-plain',
          invoice_date: '2027-01-15',
          sale_date: null,
          entry_date: '2027-01-15',
          invoice_series: 'C27TAA',
          invoice_number: '3',
          subtotal: '1000000.0000',
          vat_amount: '80000.0000',
          total: '1080000.0000',
          payment_method: 'CK',
          created_at: '2027-01-15T02:00:00.000Z',
          name: 'Khách hàng Mới 2027',
          tax_code: '0109999999',
          correction_kind: null,
          corrected_series: null,
          corrected_number: null,
          original_invoice_date: null,
          correction_rate_basis: null,
        },
      ],
      sale_lines: [
        ['doc-s-ret', '-5000000.0000', '8%'],
        ['doc-s-amt', '1000000.0000', '8%'],
        ['doc-s-plain', '1000000.0000', '8%'],
      ],
    });

    const report = await run('2027-01');
    const normalizedSql = queries[0]!.sql.replace(/"/g, '');
    expect(normalizedSql).toContain('corrects_document_id');
    expect(normalizedSql).toContain('correction_rate_basis');

    expect(report.input.documents[0]?.warnings).not.toContain('reduced_rate_outside_period');
    const retDoc = report.output.documents.find((d) => d.id === 'doc-s-ret');
    const amtDoc = report.output.documents.find((d) => d.id === 'doc-s-amt');
    const plainDoc = report.output.documents.find((d) => d.id === 'doc-s-plain');
    expect(retDoc?.warnings).not.toContain('reduced_rate_outside_period');
    expect(amtDoc?.warnings).toContain('reduced_rate_outside_period');
    expect(plainDoc?.warnings).toContain('reduced_rate_outside_period');

    const appendix = reducedRateWorksheet(report.output.documents);
    expect(appendix).not.toBeNull();
    expect(appendix?.rows.map((r) => r.number)).toEqual(['1']);
    expect(appendix?.outsidePeriod).toBe(2);
  });

  it('flags same-day split purchases without MST via partyId fallback in loadVatReport (#8358)', async () => {
    const partyId = '0192a000-0000-7000-8000-000000000777';
    const { run } = captureVatQuery({
      purchases: [
        {
          id: 'doc-split-1',
          party_id: partyId,
          invoice_date: '2026-09-10',
          entry_date: '2026-09-10',
          invoice_series: 'K26TAA',
          invoice_number: '201',
          subtotal: '2727273.0000',
          vat_amount: '272727.0000',
          total: '3000000.0000',
          payment_method: 'TM',
          created_at: '2026-09-10T01:00:00.000Z',
          name: 'NCC Thiếu MST',
          tax_code: null,
          correction_kind: null,
          corrected_series: null,
          corrected_number: null,
        },
        {
          id: 'doc-split-2',
          party_id: partyId,
          invoice_date: '2026-09-10',
          entry_date: '2026-09-10',
          invoice_series: 'K26TAA',
          invoice_number: '202',
          subtotal: '2727273.0000',
          vat_amount: '272727.0000',
          total: '3000000.0000',
          payment_method: 'TM',
          created_at: '2026-09-10T02:00:00.000Z',
          name: 'NCC Thiếu MST',
          tax_code: '   ',
          correction_kind: null,
          corrected_series: null,
          corrected_number: null,
        },
      ],
      purchase_lines: [
        ['doc-split-1', '2727273.0000', '10%'],
        ['doc-split-2', '2727273.0000', '10%'],
      ],
    });

    const report = await run('2026-09');
    expect(report.paymentChecks.items.map((item) => ({ id: item.documentId, reason: item.reason }))).toEqual([
      { id: 'doc-split-1', reason: 'same_day_total' },
      { id: 'doc-split-2', reason: 'same_day_total' },
    ]);
    expect(report.input.documents[0]?.warnings).toContain('check_payment');
    expect(report.input.documents[1]?.warnings).toContain('check_payment');
  });
});

describe('loadVatWorkingTotals lightweight SQL (#8358)', () => {
  it('computes working VAT totals in one SQL aggregate without scanning lines, rates, parties, marks, or vouchers', async () => {
    const queries: CompiledQuery[] = [];
    const baseDriver = new DummyDriver();
    const trx = new Kysely<never>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
        createDriver: () => ({
          init: () => baseDriver.init(),
          acquireConnection: async () => ({
            executeQuery: async <R>(compiledQuery: CompiledQuery) => {
              queries.push(compiledQuery);
              return { rows: [{ input_vat: '1250000.0000', output_vat: '850000.0000' } as unknown as R] };
            },
            streamQuery: async function* <R>(): AsyncIterableIterator<{ rows: R[] }> {
              yield { rows: [] };
            },
          }),
          beginTransaction: () => baseDriver.beginTransaction(),
          commitTransaction: () => baseDriver.commitTransaction(),
          rollbackTransaction: () => baseDriver.rollbackTransaction(),
          releaseConnection: () => baseDriver.releaseConnection(),
          destroy: () => baseDriver.destroy(),
        }),
      },
    });
    const ctx = { orgId: ORG, trx } as unknown as QueryContext;
    const totals = await loadVatWorkingTotals(ctx, '2026-09', ENTITY);
    expect(totals).toEqual({
      period: { period: '2026-09', kind: 'month', from: '2026-09-01', to: '2026-09-30' },
      input: '1250000',
      output: '850000',
    });
    expect(queries).toHaveLength(1);
    const normalizedSql = queries[0]!.sql.replace(/"/g, '');
    expect(normalizedSql).toContain('pg_catalog.sum(d.vat_amount)');
    for (const skipped of [
      'ludy_finance.purchase_line',
      'ludy_finance.purchase_tax_rate',
      'ludy_finance.input_vat_check',
      'ludy_finance.supplier_payment',
      'ludy_finance.cash_voucher',
      'ludy_kernel.proposal',
      'ludy_kernel.party',
      'json_agg',
    ]) {
      expect(normalizedSql).not.toContain(skipped);
    }
  });
});

function dummyCtx(
  onQuery: (compiledQuery: CompiledQuery) => unknown[],
): { ctx: QueryContext; queries: CompiledQuery[] } {
  const queries: CompiledQuery[] = [];
  const baseDriver = new DummyDriver();
  const trx = new Kysely<never>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createDriver: () => ({
        init: () => baseDriver.init(),
        acquireConnection: async () => ({
          executeQuery: async <R>(compiledQuery: CompiledQuery) => {
            queries.push(compiledQuery);
            return { rows: onQuery(compiledQuery) as R[] };
          },
          streamQuery: async function* <R>(): AsyncIterableIterator<{ rows: R[] }> {
            yield { rows: [] };
          },
        }),
        beginTransaction: () => baseDriver.beginTransaction(),
        commitTransaction: () => baseDriver.commitTransaction(),
        rollbackTransaction: () => baseDriver.rollbackTransaction(),
        releaseConnection: () => baseDriver.releaseConnection(),
        destroy: () => baseDriver.destroy(),
      }),
    },
  });
  return { ctx: { orgId: ORG, trx } as unknown as QueryContext, queries };
}

describe('loadVatCarryForward & loadMonthlyNotDeductibleVat (#13909)', () => {
  it('reads opening carry-forward credit from filed returns alone, ignoring withdrawn rows and preferring month over quarter', async () => {
    const { ctx, queries } = dummyCtx(() => [
      {
        period: '2026-03',
        status: 'filed',
        source: 'entered',
        carried_in_amount: '0',
        deductible_amount: '2000000',
        carried_out_amount: '1500000',
        created_at: '2026-04-05T00:00:00.000Z',
      },
      {
        period: '2026-Q1',
        status: 'filed',
        source: 'computed',
        carried_in_amount: '0',
        deductible_amount: '5000000',
        carried_out_amount: '9999999',
        created_at: '2026-04-06T00:00:00.000Z',
      },
    ]);

    const cf = await loadVatCarryForward(ctx, '2026-04', ENTITY);
    expect(cf.amount).toBe('1500000');
    expect(cf.previous?.period).toBe('2026-03');
    expect(cf.lookedFor).toEqual(['2026-03', '2026-Q1']);
    expect(queries).toHaveLength(1);
    const normalizedSql = queries[0]!.sql.replace(/"/g, '');
    expect(normalizedSql).toContain('ludy_finance.vat_return_filed');
    expect(normalizedSql).not.toContain('purchase_document');
    expect(normalizedSql).not.toContain('json_agg');

    const withdrawn = dummyCtx(() => [
      {
        period: '2026-03',
        status: 'withdrawn',
        source: null,
        carried_in_amount: null,
        deductible_amount: null,
        carried_out_amount: null,
        created_at: '2026-04-07T00:00:00.000Z',
      },
    ]);
    const cfWithdrawn = await loadVatCarryForward(withdrawn.ctx, '2026-04', ENTITY);
    expect(cfWithdrawn.amount).toBe('0');
    expect(cfWithdrawn.previous).toBeNull();
  });

  it('aggregates monthly non-deductible purchase VAT in one bounded SQL query with void, latest-revision, sibling, org, and entity guards', async () => {
    const { ctx, queries } = dummyCtx(() => [
      // Single invoice >= 5M marked not_deductible in 2026-04 -> counted.
      {
        period: '2026-04',
        id: 'doc-apr-1',
        party_id: 'party-1',
        invoice_date: '2026-04-10',
        total: '13750000',
        vat_amount: '1250000.0000',
        payment_method: 'TM',
        tax_code: '0101234567',
        is_marked: true,
      },
      // Two same-day cash invoices totaling 6M >= 5M in 2026-06; only doc-jun-1 is marked -> only doc-jun-1 counted.
      {
        period: '2026-06',
        id: 'doc-jun-1',
        party_id: 'party-2',
        invoice_date: '2026-06-05',
        total: '3000000',
        vat_amount: '300000.0000',
        payment_method: 'TM',
        tax_code: '0109998887',
        is_marked: true,
      },
      {
        period: '2026-06',
        id: 'doc-jun-2',
        party_id: 'party-2',
        invoice_date: '2026-06-05',
        total: '3000000',
        vat_amount: '250000.0000',
        payment_method: 'TM',
        tax_code: '0109998887',
        is_marked: false,
      },
      // Stale mark below 5M with no active sibling in 2026-05 -> ignored by findPaymentChecks.
      {
        period: '2026-05',
        id: 'doc-may-stale',
        party_id: 'party-3',
        invoice_date: '2026-05-05',
        total: '3000000',
        vat_amount: '272727.0000',
        payment_method: 'TM',
        tax_code: '0105556667',
        is_marked: true,
      },
      // Unexpected month outside requested periods must be ignored.
      {
        period: '2026-07',
        id: 'doc-jul-out',
        party_id: 'party-1',
        invoice_date: '2026-07-01',
        total: '11000000',
        vat_amount: '999999.0000',
        payment_method: 'TM',
        tax_code: '0101234567',
        is_marked: true,
      },
    ]);

    const result = await loadMonthlyNotDeductibleVat(ctx, ENTITY, ['2026-04', '2026-05', '2026-06']);
    expect([...result.entries()]).toEqual([
      ['2026-04', '1250000'],
      ['2026-06', '300000'],
    ]);
    expect(queries).toHaveLength(1);
    const normalizedSql = queries[0]!.sql.replace(/"/g, '');
    expect(normalizedSql).toContain('marked_purchases AS MATERIALIZED');
    expect(normalizedSql).toContain('siblings AS MATERIALIZED');
    expect(normalizedSql).toContain('ludy_finance.purchase_document_void');
    expect(normalizedSql).toContain('ludy_finance.input_vat_check');
    expect(normalizedSql).toContain('ORDER BY c.created_at DESC, c.id DESC');
    expect(normalizedSql).toContain('m.outcome = \'not_deductible\'');
    expect(normalizedSql).toContain('j.source_revision =');
    expect(normalizedSql).toContain('j.legal_entity_id =');
    expect(normalizedSql).toContain('d.legal_entity_id =');
    expect(normalizedSql).toContain('d.direction = \'purchase\'');
    expect(queries[0]!.parameters).not.toContain(VAT_PERIOD_LIMIT);
    expect(queries[0]!.parameters).not.toContain(VAT_PERIOD_LIMIT + 1);
    for (const skipped of [
      'ludy_finance.purchase_line',
      'ludy_finance.purchase_tax_rate',
      'ludy_finance.supplier_payment',
      'ludy_finance.cash_voucher',
      'ludy_kernel.proposal',
      'json_agg',
    ]) {
      expect(normalizedSql).not.toContain(skipped);
    }
  });

  it('computeCashflowTaxTrends never calls loadVatReport across 6 months and survives oversized months (> VAT_PERIOD_LIMIT)', async () => {
    const { ctx, queries } = dummyCtx((q) => {
      const s = q.sql.replace(/"/g, '');
      // Fail immediately if anything resembling loadVatReport runs.
      for (const forbidden of [
        'purchase_line',
        'purchase_tax_rate',
        'supplier_payment',
        'cash_voucher',
        'ludy_kernel.proposal',
        'json_agg',
      ]) {
        if (s.includes(forbidden)) {
          throw new Error(`unexpected loadVatReport SQL token: ${forbidden}`);
        }
      }
      if (s.includes('ludy_kernel.legal_entity')) return [{ id: ENTITY }];
      if (s.includes('ludy_kernel.tenant')) return [{ base_currency: 'VND' }];
      if (s.includes('ludy_finance.effective_books')) return [{ regime: 'tt133', chart_version: '2026.1' }];
      if (s.includes('ludy_finance.vat_return_filed')) {
        return [
          {
            period: '2025-12',
            status: 'filed',
            source: 'entered',
            carried_in_amount: '0',
            deductible_amount: '0',
            carried_out_amount: '2000000',
            created_at: '2026-01-05T00:00:00.000Z',
          },
        ];
      }
      if (s.includes('ludy_finance.input_vat_check')) {
        return [
          {
            period: '2026-01',
            id: 'doc-jan-1',
            party_id: 'party-1',
            invoice_date: '2026-01-10',
            total: '11000000',
            vat_amount: '1000000',
            payment_method: 'TM',
            tax_code: '0109998887',
            is_marked: true,
          },
        ];
      }
      if (s.includes('AS entry_count')) {
        // Simulate an oversized month with > VAT_PERIOD_LIMIT entries.
        return [
          {
            period: '2026-01',
            entry_count: String(VAT_PERIOD_LIMIT + 25),
            revenue: '50000000',
            deductions: '0',
            other_income: '0',
            cogs_expense: '10000000',
            vat_input: '3000000',
            vat_output: '5000000',
          },
        ];
      }
      if (s.includes('AS cash_in') || s.includes('AS cash_delta')) {
        return [];
      }
      if (s.includes('AS input') && s.includes('AS output')) {
        if (/e\.entry_date\s*<[^=]/.test(s)) {
          return [];
        }
        if (s.includes('GROUP BY')) {
          return [{ period: '2026-01', input: '3000000', output: '5000000' }];
        }
        return [{ input: '0', output: '0' }];
      }
      return [];
    });

    const trends = await computeCashflowTaxTrends(ctx, {
      period: '2026-06',
      lookbackMonths: 6,
      legalEntityId: ENTITY,
    });

    // January: output 5M - (input 3M - non-deductible 1M) - filed carry-forward 2M = 1M payable.
    const jan = trends.series.find((p) => p.period === '2026-01');
    expect(jan?.vatPayable).toBe('1000000');
    expect(queries.filter((q) => q.sql.includes('input_vat_check'))).toHaveLength(1);
    expect(queries.filter((q) => q.sql.includes('vat_return_filed'))).toHaveLength(1);
    for (const q of queries) {
      expect(q.parameters).not.toContain(VAT_PERIOD_LIMIT + 1);
    }
  });
});
