// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for SME Costing & Profitability Hub pure domain (Wave 70b, Refs #8126).
import { describe, expect, it } from 'vitest';
import {
  COSTING_PROFITABILITY_LIMIT_MAX,
  buildCostingProfitability,
  buildCostingProfitabilityCsv,
  classifyCostingMarginStatus,
  computeGrossMarginPct,
  computeMarginDeltaPct,
  escapeCostingCsvCell,
  type CostingCsvHeaders,
  type CostingMarginStatus,
} from '../src/domain/costing.ts';

const SAMPLE_HEADERS: CostingCsvHeaders = {
  dimension: 'Dimension',
  code: 'Code',
  name: 'Name',
  revenue: 'Revenue',
  cogs: 'COGS',
  grossProfit: 'Gross profit',
  grossMarginPct: 'Gross margin %',
  priorGrossMarginPct: 'Prior margin %',
  marginDeltaPct: 'MoM delta %',
  status: 'Status',
};

const statusText = (status: CostingMarginStatus): string => status;

describe('costing domain helpers (Wave 70b, #8126)', () => {
  it('computes 2-decimal gross margin percentages with decimal.js and returns null on zero revenue', () => {
    expect(computeGrossMarginPct('1000000', '250000')).toBe('25.00');
    expect(computeGrossMarginPct('300000', '100000')).toBe('33.33');
    expect(computeGrossMarginPct('300000', '200000')).toBe('66.67');
    expect(computeGrossMarginPct('1000000', '-150000')).toBe('-15.00');
    expect(computeGrossMarginPct('1000000', '0')).toBe('0.00');
    expect(computeGrossMarginPct('0', '0')).toBeNull();
    expect(computeGrossMarginPct('0', '-50000')).toBeNull();
    expect(computeGrossMarginPct('-100000', '-50000')).toBeNull();
  });

  it('classifies margin statuses accurately across all boundaries', () => {
    expect(classifyCostingMarginStatus('0', '-50000', null)).toBe('no_revenue');
    expect(classifyCostingMarginStatus('0', '0', null)).toBe('no_revenue');
    expect(classifyCostingMarginStatus('1000000', '-1', '-0.01')).toBe('loss');
    expect(classifyCostingMarginStatus('1000000', '0', '0.00')).toBe('thin');
    expect(classifyCostingMarginStatus('1000000', '149900', '14.99')).toBe('thin');
    expect(classifyCostingMarginStatus('1000000', '150000', '15.00')).toBe('healthy');
    expect(classifyCostingMarginStatus('1000000', '450000', '45.00')).toBe('healthy');
  });

  it('computes month-over-month margin delta in percentage points', () => {
    expect(computeMarginDeltaPct('25.00', '20.00')).toBe('5.00');
    expect(computeMarginDeltaPct('12.50', '18.75')).toBe('-6.25');
    expect(computeMarginDeltaPct('15.00', '15.00')).toBe('0.00');
    expect(computeMarginDeltaPct('20.00', null)).toBeNull();
    expect(computeMarginDeltaPct(null, '20.00')).toBeNull();
  });

  it('builds per-SKU, per-Customer, and per-Channel profitability with MoM deltas and ledger totals', () => {
    const report = buildCostingProfitability({
      month: '2026-10',
      priorMonth: '2026-09',
      legalEntityId: '00000000-0000-4000-8000-000000000001',
      regime: 'tt133',
      stockClosePending: false,
      ledgerRevenue: '30000000',
      ledgerCogs: '24500000',
      priorLedgerRevenue: '20000000',
      priorLedgerCogs: '14000000',
      skus: [
        { key: 'sku-1', code: 'CF-01', label: 'Ca phe rang xay', revenue: '20000000', cogs: '14000000' },
        { key: 'sku-2', code: 'TR-02', label: 'Tra oolong', revenue: '10000000', cogs: '10500000' },
        { key: 'sku-3', code: 'LY-03', label: 'Ly giay 12oz', revenue: '0', cogs: '200000' },
      ],
      priorSkus: [
        { key: 'sku-1', code: 'CF-01', label: 'Ca phe rang xay', revenue: '15000000', cogs: '11250000' },
        { key: 'sku-2', code: 'TR-02', label: 'Tra oolong', revenue: '5000000', cogs: '4500000' },
      ],
      customers: [
        { key: 'cust-1', code: null, label: 'Cong ty Minh Anh', revenue: '25000000', cogs: '22000000' },
      ],
      priorCustomers: [
        { key: 'cust-1', code: null, label: 'Cong ty Minh Anh', revenue: '20000000', cogs: '16000000' },
      ],
      channels: [
        { key: 'direct', code: 'direct', label: 'direct', revenue: '20000000', cogs: '14000000' },
        { key: 'shopee', code: 'shopee', label: 'shopee', revenue: '10000000', cogs: '10500000' },
      ],
      priorChannels: [
        { key: 'direct', code: 'direct', label: 'direct', revenue: '20000000', cogs: '15000000' },
      ],
    });

    expect(report.totals.totalRevenue).toBe('30000000');
    expect(report.totals.totalCogs).toBe('24500000');
    expect(report.totals.totalGrossProfit).toBe('5500000');
    expect(report.totals.overallMarginPct).toBe('18.33');
    expect(report.totals.priorOverallMarginPct).toBe('30.00');
    expect(report.totals.overallMarginDeltaPct).toBe('-11.67');
    expect(report.totals.lossItemCount).toBe(1);
    expect(report.totals.thinItemCount).toBe(0);

    expect(report.bySku).toHaveLength(3);
    expect(report.bySku[0]).toMatchObject({
      key: 'sku-1',
      grossProfit: '6000000',
      grossMarginPct: '30.00',
      priorGrossMarginPct: '25.00',
      marginDeltaPct: '5.00',
      status: 'healthy',
    });
    expect(report.bySku[1]).toMatchObject({
      key: 'sku-2',
      grossProfit: '-500000',
      grossMarginPct: '-5.00',
      priorGrossMarginPct: '10.00',
      marginDeltaPct: '-15.00',
      status: 'loss',
    });
    expect(report.bySku[2]).toMatchObject({
      key: 'sku-3',
      grossProfit: '-200000',
      grossMarginPct: null,
      priorGrossMarginPct: null,
      marginDeltaPct: null,
      status: 'no_revenue',
    });

    expect(report.byCustomer[0]).toMatchObject({
      key: 'cust-1',
      grossProfit: '3000000',
      grossMarginPct: '12.00',
      priorGrossMarginPct: '20.00',
      marginDeltaPct: '-8.00',
      status: 'thin',
    });

    expect(report.byChannel[0]).toMatchObject({
      key: 'direct',
      grossMarginPct: '30.00',
      priorGrossMarginPct: '25.00',
      marginDeltaPct: '5.00',
      status: 'healthy',
    });
    expect(report.byChannel[1]).toMatchObject({
      key: 'shopee',
      grossMarginPct: '-5.00',
      priorGrossMarginPct: null,
      marginDeltaPct: null,
      status: 'loss',
    });
  });

  it('caps output rows to the requested limit (up to 200)', () => {
    const skus = Array.from({ length: 250 }, (_, idx) => ({
      key: `sku-${String(idx).padStart(3, '0')}`,
      code: `SKU-${idx}`,
      label: `Item ${idx}`,
      revenue: String((idx + 1) * 10000),
      cogs: String((idx + 1) * 7000),
    }));

    const capped = buildCostingProfitability({
      month: '2026-10',
      priorMonth: '2026-09',
      legalEntityId: '00000000-0000-4000-8000-000000000001',
      regime: 'tt133',
      stockClosePending: false,
      limit: 500,
      skus,
      customers: [],
      channels: [],
    });

    expect(capped.bySku).toHaveLength(COSTING_PROFITABILITY_LIMIT_MAX);
    expect(capped.bySku[0]?.key).toBe('sku-249');
  });

  it('neutralizes CSV formula injection prefixes (=, +, -, @, tab, CR) and quotes RFC 4180 cells', () => {
    expect(escapeCostingCsvCell('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(escapeCostingCsvCell('+1+2')).toBe("'+1+2");
    expect(escapeCostingCsvCell('-200000')).toBe("'-200000");
    expect(escapeCostingCsvCell('@cmd')).toBe("'@cmd");
    expect(escapeCostingCsvCell('\tmalicious')).toBe("'\tmalicious");
    expect(escapeCostingCsvCell('\rmalicious')).toBe(`"'\rmalicious"`);
    expect(escapeCostingCsvCell('Ca phe, "Dac biet"')).toBe('"Ca phe, ""Dac biet"""');
    expect(escapeCostingCsvCell(null)).toBe('');

    const report = buildCostingProfitability({
      month: '2026-10',
      priorMonth: '2026-09',
      legalEntityId: '00000000-0000-4000-8000-000000000001',
      regime: 'tt133',
      stockClosePending: false,
      skus: [
        { key: 'sku-inj', code: '=HYPERLINK("http://evil")', label: '+Dangerous, "Name"', revenue: '100000', cogs: '120000' },
      ],
      customers: [],
      channels: [],
    });

    const csv = buildCostingProfitabilityCsv('SKU', report.bySku, SAMPLE_HEADERS, statusText);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    const lines = csv.slice(1).trimEnd().split('\r\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain(`"'=HYPERLINK(""http://evil"")"`);
    expect(lines[1]).toContain(`"'+Dangerous, ""Name"""`);
    expect(lines[1]).toContain("'-20000");
    expect(lines[1]).toContain("'-20.00");
  });
});
