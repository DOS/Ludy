// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 29-2 (Refs #13187): costing dimension contract validation,
// range resolution (Month/Quarter/YTD), pure Project P&L engine across VN TT133/TT99
// and Global regimes, decimal.js precision, overflow tie-out, and expense claim digesting.
import { describe, expect, it } from 'vitest';
import {
  zCostObjectCode,
  zCostObjectTag,
  zCostingMinGrossMarginPct,
  zCostingTargetBudget,
  zCostingTargetSetInput,
} from '@ludy/kernel-contract';
import {
  OTHER_ASSIGNED_COST_OBJECT_CODE,
  UNASSIGNED_COST_OBJECT_CODE,
  buildProjectPnlReport,
  evaluateProjectTargetThresholds,
  projectPnlPrefixesFor,
  resolveProjectPnlRange,
} from '../src/domain/costing-projects.ts';
import { buildB02 } from '../src/domain/tt133-reports.ts';
import { b02LinesFor } from '../src/domain/tt99-reports.ts';
import { buildTaggedInvoiceJournal, invoiceJournal } from '../src/record.ts';
import {
  buildSettlementJournalLines,
  computeClaimLinesDigest,
} from '../src/domain/employee-advance.ts';

describe('cost object contract schemas (#13187)', () => {
  it('trims and uppercases valid codes and rejects control chars or empty strings', () => {
    expect(zCostObjectCode.parse('  prj-alpha-01 ')).toBe('PRJ-ALPHA-01');
    expect(() => zCostObjectCode.parse('   ')).toThrow();
    expect(() => zCostObjectCode.parse('A'.repeat(65))).toThrow();
    expect(() => zCostObjectCode.parse('PRJ\u0000BAD')).toThrow();
    expect(() => zCostObjectCode.parse('PRJ\nBAD')).toThrow();
    expect(() => zCostObjectCode.parse('unassigned')).toThrow();
    expect(() => zCostObjectCode.parse('OTHER_ASSIGNED')).toThrow();

    const parsed = zCostObjectTag.parse({
      kind: 'project',
      code: ' hd-2026-09 ',
      id: '00000000-0000-4000-8000-000000000001',
    });
    expect(parsed).toEqual({
      kind: 'project',
      code: 'HD-2026-09',
      id: '00000000-0000-4000-8000-000000000001',
    });
    expect(() => zCostObjectTag.parse({ kind: 'invalid', code: 'PRJ-1' })).toThrow();
  });
});

describe('projectPnlPrefixesFor & resolveProjectPnlRange (#13187)', () => {
  it('maps VN TT133, VN TT99, and Global regimes accurately', () => {
    expect(projectPnlPrefixesFor('tt133')).toEqual({
      revenue: ['511'],
      salesDeductions: [],
      cogs: ['632'],
      wip: ['154'],
      opex: ['642'],
      closing: '911',
    });
    expect(projectPnlPrefixesFor('tt99')).toEqual({
      revenue: ['511'],
      salesDeductions: ['521'],
      cogs: ['632'],
      wip: ['154'],
      opex: ['641', '642'],
      closing: '911',
    });
    expect(projectPnlPrefixesFor('us_gaap')).toEqual({
      revenue: ['4000'],
      salesDeductions: ['4100'],
      cogs: ['5000'],
      wip: ['1220'],
      opex: ['6100', '6200', '6300'],
      closing: '8900',
    });
    expect(projectPnlPrefixesFor('uk_gaap').closing).toBe('8900');
    expect(projectPnlPrefixesFor('ifrs_sme').wip).toEqual(['1220']);
  });

  it('resolves month, quarter, and ytd ranges including non-calendar fiscal years', () => {
    expect(resolveProjectPnlRange('month', '2026-05')).toEqual({
      periodKind: 'month',
      from: '2026-05-01',
      to: '2026-05-31',
    });
    expect(resolveProjectPnlRange(undefined, '2026-Q2')).toEqual({
      periodKind: 'quarter',
      from: '2026-04-01',
      to: '2026-06-30',
    });
    expect(resolveProjectPnlRange('ytd', '2026-05', 12)).toEqual({
      periodKind: 'ytd',
      from: '2026-01-01',
      to: '2026-05-31',
    });
    expect(resolveProjectPnlRange('ytd', '2026-Q1', 3)).toEqual({
      periodKind: 'ytd',
      from: '2025-04-01',
      to: '2026-03-31',
    });
    expect(resolveProjectPnlRange('ytd', '2026-02', 3)).toEqual({
      periodKind: 'ytd',
      from: '2025-04-01',
      to: '2026-02-28',
    });
    expect(() => resolveProjectPnlRange('month', '2026-Q2')).toThrow();
    expect(() => resolveProjectPnlRange('quarter', '2026-05')).toThrow();
  });
});

describe('buildProjectPnlReport (#13187)', () => {
  it('computes net profit, margins, unassigned tie-out, and enriches project labels', () => {
    const projectId = '11111111-1111-4111-8111-111111111111';
    const report = buildProjectPnlReport({
      periodKind: 'month',
      period: '2026-05',
      from: '2026-05-01',
      to: '2026-05-31',
      legalEntityId: '22222222-2222-4222-8222-222222222222',
      regime: 'tt99',
      projectsLookupAvailable: true,
      projectNamesById: new Map([[projectId, 'Website Redesign']]),
      rows: [
        {
          costObjectKind: 'project',
          costObjectCode: 'prj-web',
          costObjectId: projectId,
          revenue: '100000000',
          cogs: '40000000',
          wip: '10000000',
          opex: '20000000',
          entryCount: 3,
        },
        {
          costObjectKind: 'contract',
          costObjectCode: 'CTR-LOSS',
          costObjectId: null,
          revenue: '10000000',
          cogs: '12000000',
          wip: '0',
          opex: '3000000',
          entryCount: 2,
        },
        {
          costObjectKind: null,
          costObjectCode: null,
          costObjectId: null,
          revenue: '5000000',
          cogs: '0',
          wip: '0',
          opex: '8000000',
          entryCount: 1,
        },
      ],
      periodTotals: {
        b02NetRevenue: '115000000',
        b02Cogs: '52000000',
        wipMovement: '10000000',
        b02Opex: '31000000',
      },
    });

    expect(report.tieOut.reconciled).toBe(true);
    expect(report.tieOut.revenueDiff).toBe('0');
    expect(report.tieOut.directCostDiff).toBe('0');
    expect(report.tieOut.opexDiff).toBe('0');
    expect(report.tieOut.netProfitDiff).toBe('0');
    expect(report.tieOut.b02Cogs).toBe('52000000');
    expect(report.tieOut.wipMovement).toBe('10000000');

    expect(report.projects).toHaveLength(2);
    expect(report.projects[0]).toMatchObject({
      costObjectCode: 'PRJ-WEB',
      label: 'Website Redesign',
      revenue: '100000000',
      directCost: '50000000',
      grossProfit: '50000000',
      opex: '20000000',
      netProfit: '30000000',
      netMarginPct: '30.00',
      status: 'healthy',
    });
    expect(report.projects[1]).toMatchObject({
      costObjectCode: 'CTR-LOSS',
      netProfit: '-5000000',
      netMarginPct: '-50.00',
      status: 'loss',
    });
    expect(report.unassigned).toMatchObject({
      costObjectCode: UNASSIGNED_COST_OBJECT_CODE,
      revenue: '5000000',
      opex: '8000000',
      netProfit: '-3000000',
    });
    expect(report.totals).toMatchObject({
      revenue: '115000000',
      directCost: '62000000',
      grossProfit: '53000000',
      opex: '31000000',
      netProfit: '22000000',
      netMarginPct: '19.13',
    });
  });

  it('keeps decimal precision and rolls overflow beyond limit into otherAssigned', () => {
    const report = buildProjectPnlReport({
      periodKind: 'month',
      period: '2026-06',
      from: '2026-06-01',
      to: '2026-06-30',
      legalEntityId: '22222222-2222-4222-8222-222222222222',
      regime: 'us_gaap',
      projectsLookupAvailable: false,
      limit: 1,
      rows: [
        { costObjectKind: 'project', costObjectCode: 'A', costObjectId: null, revenue: '0.10', cogs: '0.02', wip: '0', opex: '0.01', entryCount: 1 },
        { costObjectKind: 'project', costObjectCode: 'B', costObjectId: null, revenue: '0.20', cogs: '0.05', wip: '0', opex: '0.02', entryCount: 1 },
      ],
      periodTotals: { b02NetRevenue: '0.30', b02Cogs: '0.07', wipMovement: '0', b02Opex: '0.03' },
    });

    expect(report.truncated).toBe(true);
    expect(report.totalAssignedCount).toBe(2);
    expect(report.projects).toHaveLength(1);
    expect(report.projects[0]?.costObjectCode).toBe('B');
    expect(report.otherAssigned).toMatchObject({
      costObjectCode: OTHER_ASSIGNED_COST_OBJECT_CODE,
      revenue: '0.1',
      directCost: '0.02',
      opex: '0.01',
      netProfit: '0.07',
    });
    expect(report.totals.revenue).toBe('0.3');
    expect(report.totals.netProfit).toBe('0.2');
    expect(report.tieOut.reconciled).toBe(true);
  });

  it('propagates costObject onto settlement journal lines and hashes it in claim digest', () => {
    const tag = { kind: 'department' as const, code: 'SALES', id: null };
    const lines = buildSettlementJournalLines({
      employeePartyId: '33333333-3333-4333-8333-333333333333',
      regime: 'tt133',
      lines: [
        {
          lineNo: 1,
          description: 'Client lunch',
          expenseAccount: '6421',
          amountNet: '1000000',
          vatAmount: '100000',
          vatDeductible: true,
          total: '1100000',
          purchaseDocumentId: null,
          costObject: tag,
        },
      ],
    });
    expect(lines[0]?.costObject).toEqual(tag);
    expect(lines[1]?.costObject).toBeUndefined();
    expect(lines[2]?.costObject).toBeUndefined();

    const baseDigestInput = {
      claimId: '44444444-4444-4444-8444-444444444444',
      partyId: '33333333-3333-4333-8333-333333333333',
      kind: 'direct_reimbursement' as const,
      advanceId: null,
      claimDate: '2026-05-15',
      totalNet: '1000000',
      totalVat: '100000',
      totalAmount: '1100000',
      deltaAmount: '0',
      deltaMode: 'payout_now' as const,
      payoutAccount: '112',
    };
    const d1 = computeClaimLinesDigest({
      ...baseDigestInput,
      lines: [
        {
          lineNo: 1,
          expenseDate: '2026-05-15',
          expenseAccount: '6421',
          amountNet: '1000000',
          vatAmount: '100000',
          vatDeductible: true,
          total: '1100000',
          paymentMethod: 'bank',
          vendorTaxCode: null,
          invoiceSeries: null,
          invoiceNumber: null,
          invoiceDate: null,
          purchaseDocumentId: null,
          costObject: { kind: 'project', code: 'prj-a', id: null },
        },
      ],
    });
    const d2 = computeClaimLinesDigest({
      ...baseDigestInput,
      lines: [
        {
          lineNo: 1,
          expenseDate: '2026-05-15',
          expenseAccount: '6421',
          amountNet: '1000000',
          vatAmount: '100000',
          vatDeductible: true,
          total: '1100000',
          paymentMethod: 'bank',
          vendorTaxCode: null,
          invoiceSeries: null,
          invoiceNumber: null,
          invoiceDate: null,
          purchaseDocumentId: null,
          costObject: { kind: 'project', code: 'PRJ-B', id: null },
        },
      ],
    });
    expect(d1).not.toBe(d2);
  });

  it('keeps distinct project vs contract buckets when both share the same code', () => {
    const report = buildProjectPnlReport({
      periodKind: 'month',
      period: '2026-07',
      from: '2026-07-01',
      to: '2026-07-31',
      legalEntityId: '22222222-2222-4222-8222-222222222222',
      regime: 'tt99',
      projectsLookupAvailable: false,
      rows: [
        { costObjectKind: 'project', costObjectCode: 'A01', costObjectId: null, revenue: '100', cogs: '20', wip: '0', opex: '10', entryCount: 1 },
        { costObjectKind: 'contract', costObjectCode: 'A01', costObjectId: null, revenue: '50', cogs: '10', wip: '0', opex: '5', entryCount: 1 },
      ],
      periodTotals: { b02NetRevenue: '150', b02Cogs: '30', wipMovement: '0', b02Opex: '15' },
    });
    expect(report.projects).toHaveLength(2);
    expect(report.projects.find((p) => p.costObjectKind === 'project')?.revenue).toBe('100');
    expect(report.projects.find((p) => p.costObjectKind === 'contract')?.revenue).toBe('50');
    expect(report.tieOut.reconciled).toBe(true);
  });

  it('preserves exact account codes and VAT splits in buildTaggedInvoiceJournal', () => {
    const mixedPurchase = [
      { lineNo: 1, description: 'Goods', unit: 'cai', quantity: '1', unitPrice: '1000', amount: '1000', vatRate: '10%', reason: 'ok', account: '156', costObject: { kind: 'project' as const, code: 'PRJ-1' } },
      { lineNo: 2, description: 'Laptop', unit: 'cai', quantity: '1', unitPrice: '2000', amount: '2000', vatRate: '10%', reason: 'ok', account: '211', costObject: { kind: 'project' as const, code: 'PRJ-2' } },
    ];
    const basePurchase = invoiceJournal('purchase', mixedPurchase, '300', 'inv');
    const taggedPurchase = buildTaggedInvoiceJournal('purchase', mixedPurchase, '300', 'inv');
    expect(taggedPurchase.map((l) => [l.accountCode, l.debit, l.credit])).toEqual(
      basePurchase.map((l) => [l.accountCode, l.debit, l.credit]),
    );
    expect(taggedPurchase.some((l) => l.accountCode === '1331')).toBe(true);
    expect(taggedPurchase.some((l) => l.accountCode === '1332')).toBe(true);

    const tt99Sale = [
      { lineNo: 1, description: 'Main', unit: 'goi', quantity: '1', unitPrice: '100', amount: '100', vatRate: '10%', reason: 'ok', account: '511', costObject: { kind: 'project' as const, code: 'PRJ-1' } },
      { lineNo: 2, description: 'Discount', unit: 'goi', quantity: '1', unitPrice: '-10', amount: '-10', vatRate: '10%', reason: 'ok', account: '511', costObject: { kind: 'project' as const, code: 'PRJ-2' } },
    ];
    const taggedSale = buildTaggedInvoiceJournal('sale', tt99Sale, '9', 'sale', 'tt99');
    expect(taggedSale.some((l) => l.accountCode === '3331')).toBe(true);
    expect(taggedSale.some((l) => l.accountCode === '33311')).toBe(false);
    expect(taggedSale.find((l) => l.costObject?.code === 'PRJ-1')).toMatchObject({ accountCode: '511', credit: '100', debit: '0' });
    expect(taggedSale.find((l) => l.costObject?.code === 'PRJ-2')).toMatchObject({ accountCode: '521', debit: '10', credit: '0' });

    // Two-revenue-account TT99 sale: verify buildB02 reports exact net revenue 60 (no Dr 5111 dropped by skipEntriesTouching(['521'])).
    const twoAcctSale = [
      { lineNo: 1, description: 'Goods A', unit: 'goi', quantity: '1', unitPrice: '100', amount: '100', vatRate: '0%', reason: 'ok', account: '5111', costObject: { kind: 'project' as const, code: 'PRJ-A' } },
      { lineNo: 2, description: 'Return B', unit: 'goi', quantity: '1', unitPrice: '-30', amount: '-30', vatRate: '0%', reason: 'ok', account: '5111', costObject: { kind: 'project' as const, code: 'PRJ-B' } },
      { lineNo: 3, description: 'Rebate C', unit: 'goi', quantity: '1', unitPrice: '-10', amount: '-10', vatRate: '0%', reason: 'ok', account: '5112', costObject: { kind: 'project' as const, code: 'PRJ-C' } },
    ];
    const twoAcctJournal = buildTaggedInvoiceJournal('sale', twoAcctSale, '0', 'two-acct', 'tt99');
    expect(twoAcctJournal.filter((l) => l.accountCode.startsWith('511') && l.debit !== '0')).toHaveLength(0);
    const b02Check = buildB02(
      [
        {
          legalEntityId: 'e1',
          entryDate: '2026-05-10',
          currency: 'VND',
          reversal: false,
          lines: twoAcctJournal.map((l) => ({ accountCode: l.accountCode, partyId: null, debit: l.debit, credit: l.credit })),
        },
      ],
      'e1',
      '2026-05-01',
      '2026-05-31',
      'VND',
      b02LinesFor('tt99'),
    );
    expect(b02Check.lines.find((l) => l.code === '10')?.amount).toBe('60');

    // Net-negative mixed-sign TT99 sale: positive group posts Cr 511, negative group posts Dr 521 (never Cr 521).
    const mixedNegSale = [
      { lineNo: 1, description: 'Refund', unit: 'goi', quantity: '1', unitPrice: '-100', amount: '-100', vatRate: '0%', reason: 'ok', account: '511', costObject: { kind: 'project' as const, code: 'PRJ-A' } },
      { lineNo: 2, description: 'Fee', unit: 'goi', quantity: '1', unitPrice: '20', amount: '20', vatRate: '0%', reason: 'ok', account: '511', costObject: { kind: 'project' as const, code: 'PRJ-B' } },
    ];
    const taggedNegSale = buildTaggedInvoiceJournal('sale', mixedNegSale, '0', 'sale-neg', 'tt99');
    expect(taggedNegSale.find((l) => l.costObject?.code === 'PRJ-A')).toMatchObject({ accountCode: '521', debit: '100', credit: '0' });
    expect(taggedNegSale.find((l) => l.costObject?.code === 'PRJ-B')).toMatchObject({ accountCode: '511', debit: '0', credit: '20' });

    // Zero-net opposing-tag purchase account preserves both project tags.
    const zeroNetPurchase = [
      { lineNo: 1, description: 'Charge', unit: 'cai', quantity: '1', unitPrice: '100', amount: '100', vatRate: '0%', reason: 'ok', account: '642', costObject: { kind: 'project' as const, code: 'PRJ-A' } },
      { lineNo: 2, description: 'Credit', unit: 'cai', quantity: '1', unitPrice: '-100', amount: '-100', vatRate: '0%', reason: 'ok', account: '642', costObject: { kind: 'project' as const, code: 'PRJ-B' } },
    ];
    const taggedZeroNet = buildTaggedInvoiceJournal('purchase', zeroNetPurchase, '0', 'zero-net');
    expect(taggedZeroNet.find((l) => l.costObject?.code === 'PRJ-A')).toMatchObject({ accountCode: '642', debit: '100', credit: '0' });
    expect(taggedZeroNet.find((l) => l.costObject?.code === 'PRJ-B')).toMatchObject({ accountCode: '642', debit: '0', credit: '100' });

    // TT99 sale mixing direct 521 line with negative 5111 line must NOT double-count 521.
    const dup521Sale = [
      { lineNo: 1, description: 'Main', unit: 'goi', quantity: '1', unitPrice: '200', amount: '200', vatRate: '0%', reason: 'ok', account: '511', costObject: { kind: 'project' as const, code: 'PRJ-A' } },
      { lineNo: 2, description: 'Return', unit: 'goi', quantity: '1', unitPrice: '-50', amount: '-50', vatRate: '0%', reason: 'ok', account: '5111', costObject: { kind: 'project' as const, code: 'PRJ-B' } },
      { lineNo: 3, description: 'Direct rebate', unit: 'goi', quantity: '1', unitPrice: '-10', amount: '-10', vatRate: '0%', reason: 'ok', account: '521', costObject: { kind: 'project' as const, code: 'PRJ-C' } },
    ];
    const dup521Journal = buildTaggedInvoiceJournal('sale', dup521Sale, '0', 'dup-521', 'tt99');
    const debit521 = dup521Journal
      .filter((l) => l.accountCode === '521')
      .reduce((acc, l) => acc + Number(l.debit), 0);
    expect(debit521).toBe(60);
    expect(dup521Journal.filter((l) => l.accountCode === '131')[0]?.debit).toBe('140');
  });

  it('includes otherAssigned overflow bucket even when filterKind is active', () => {
    const report = buildProjectPnlReport({
      periodKind: 'month',
      period: '2026-07',
      from: '2026-07-01',
      to: '2026-07-31',
      legalEntityId: '22222222-2222-4222-8222-222222222222',
      regime: 'tt99',
      projectsLookupAvailable: false,
      filterKind: 'project',
      limit: 1,
      rows: [
        { costObjectKind: 'project', costObjectCode: 'P1', costObjectId: null, revenue: '200', cogs: '0', wip: '0', opex: '0', entryCount: 1 },
        { costObjectKind: 'project', costObjectCode: 'P2', costObjectId: null, revenue: '100', cogs: '0', wip: '0', opex: '0', entryCount: 1 },
        { costObjectKind: 'contract', costObjectCode: 'C1', costObjectId: null, revenue: '50', cogs: '0', wip: '0', opex: '0', entryCount: 1 },
      ],
      periodTotals: { b02NetRevenue: '350', b02Cogs: '0', wipMovement: '0', b02Opex: '0' },
    });
    expect(report.truncated).toBe(true);
    expect(report.projects.map((p) => p.costObjectCode)).toEqual(['P1']);
    expect(report.otherAssigned).toMatchObject({ costObjectKind: 'project', revenue: '100' });
    expect(report.tieOut.reconciled).toBe(true);
  });

  it('validates target budget and min gross-margin% contract schemas without JS float math', () => {
    expect(zCostingTargetBudget.parse('0')).toBe('0');
    expect(zCostingTargetBudget.parse('1000000000000000.00')).toBe('1000000000000000.00');
    expect(zCostingTargetBudget.parse('12345.67')).toBe('12345.67');
    expect(() => zCostingTargetBudget.parse('-1')).toThrow();
    expect(() => zCostingTargetBudget.parse('10.123')).toThrow();
    expect(() => zCostingTargetBudget.parse('1000000000000000.01')).toThrow();
    expect(() => zCostingTargetBudget.parse('9999999999999999')).toThrow();

    expect(zCostingMinGrossMarginPct.parse('-100.00')).toBe('-100.00');
    expect(zCostingMinGrossMarginPct.parse('0')).toBe('0');
    expect(zCostingMinGrossMarginPct.parse('25.50')).toBe('25.50');
    expect(zCostingMinGrossMarginPct.parse('100')).toBe('100');
    expect(() => zCostingMinGrossMarginPct.parse('-100.01')).toThrow();
    expect(() => zCostingMinGrossMarginPct.parse('100.01')).toThrow();
    expect(() => zCostingMinGrossMarginPct.parse('20.555')).toThrow();

    const parsed = zCostingTargetSetInput.parse({
      kind: 'project',
      code: ' prj-alpha ',
      targetBudget: '500000.50',
      minGrossMarginPct: '22.5',
    });
    expect(parsed.code).toBe('PRJ-ALPHA');
    expect(() =>
      zCostingTargetSetInput.parse({
        kind: 'project',
        code: 'PRJ-ALPHA',
        targetBudget: '100',
        minGrossMarginPct: null,
        extra: true,
      }),
    ).toThrow();
  });

  it('evaluates target thresholds strictly with decimal.js across boundary and dual-breach cases', () => {
    // Unconfigured (no target row or both null).
    expect(
      evaluateProjectTargetThresholds({ revenue: '1000', directCost: '800', opex: '100', target: null }),
    ).toEqual({
      targetBudget: null,
      minGrossMarginPct: null,
      budgetVariance: null,
      budgetUsedPct: null,
      marginVariancePct: null,
      overBudget: false,
      lowMargin: false,
      targetFlags: [],
      targetStatus: 'unconfigured',
    });

    // Exact equality on both budget and gross margin is ok (never over_budget or low_margin).
    expect(
      evaluateProjectTargetThresholds({
        revenue: '1000.00',
        directCost: '700.00',
        opex: '100.00',
        target: { targetBudget: '800.00', minGrossMarginPct: '30.00' },
      }),
    ).toEqual({
      targetBudget: '800',
      minGrossMarginPct: '30.00',
      budgetVariance: '0',
      budgetUsedPct: '100.00',
      marginVariancePct: '0.00',
      overBudget: false,
      lowMargin: false,
      targetFlags: [],
      targetStatus: 'ok',
    });

    // 1-cent over budget + borderline 19.999% < 20.00% triggers BOTH flags via exact cross-multiplication.
    expect(
      evaluateProjectTargetThresholds({
        revenue: '1000.00',
        directCost: '800.01',
        opex: '0.00',
        target: { targetBudget: '800.00', minGrossMarginPct: '20.00' },
      }),
    ).toEqual({
      targetBudget: '800',
      minGrossMarginPct: '20.00',
      budgetVariance: '0.01',
      budgetUsedPct: '100.00',
      marginVariancePct: '0.00',
      overBudget: true,
      lowMargin: true,
      targetFlags: ['over_budget', 'low_margin'],
      targetStatus: 'over_budget',
    });

    // Zero budget target: spend > 0 flags over_budget without div-by-zero.
    expect(
      evaluateProjectTargetThresholds({
        revenue: '500.00',
        directCost: '10.00',
        opex: '0',
        target: { targetBudget: '0.00', minGrossMarginPct: null },
      }),
    ).toMatchObject({
      targetBudget: '0',
      budgetVariance: '10',
      budgetUsedPct: null,
      overBudget: true,
      lowMargin: false,
      targetFlags: ['over_budget'],
      targetStatus: 'over_budget',
    });

    // Zero revenue with minGrossMarginPct configured does not invent a margin percentage.
    expect(
      evaluateProjectTargetThresholds({
        revenue: '0',
        directCost: '50',
        opex: '0',
        target: { targetBudget: null, minGrossMarginPct: '15.00' },
      }),
    ).toMatchObject({
      lowMargin: false,
      marginVariancePct: null,
      targetFlags: [],
      targetStatus: 'ok',
    });

    // Negative minGrossMarginPct floor and -0.00 normalization.
    expect(
      evaluateProjectTargetThresholds({
        revenue: '100',
        directCost: '105',
        opex: '0',
        target: { targetBudget: null, minGrossMarginPct: '-10.00' },
      }),
    ).toMatchObject({
      minGrossMarginPct: '-10.00',
      marginVariancePct: '5.00',
      lowMargin: false,
      targetStatus: 'ok',
    });
    expect(
      evaluateProjectTargetThresholds({
        revenue: '100',
        directCost: '100',
        opex: '0',
        target: { targetBudget: null, minGrossMarginPct: '-0.00' },
      }),
    ).toMatchObject({
      minGrossMarginPct: '0.00',
      marginVariancePct: '0.00',
      lowMargin: false,
      targetStatus: 'ok',
    });
  });

  it('keeps targets isolated by (kind, code) and computes targetAlertCounts across VN and Global regimes', () => {
    for (const regime of ['tt133', 'tt99', 'us_gaap', 'uk_gaap', 'ifrs_sme'] as const) {
      const report = buildProjectPnlReport({
        periodKind: 'month',
        period: '2026-08',
        from: '2026-08-01',
        to: '2026-08-31',
        legalEntityId: '22222222-2222-4222-8222-222222222222',
        regime,
        projectsLookupAvailable: false,
        rows: [
          { costObjectKind: 'project', costObjectCode: 'SHARED', costObjectId: null, revenue: '1000', cogs: '600', wip: '0', opex: '100', entryCount: 1 },
          { costObjectKind: 'contract', costObjectCode: 'SHARED', costObjectId: null, revenue: '1000', cogs: '850', wip: '0', opex: '50', entryCount: 1 },
          { costObjectKind: 'department', costObjectCode: 'DEPT-A', costObjectId: null, revenue: '500', cogs: '200', wip: '0', opex: '100', entryCount: 1 },
        ],
        targets: [
          { costObjectKind: 'project', costObjectCode: 'shared', targetBudget: '650', minGrossMarginPct: '35' },
          { costObjectKind: 'contract', costObjectCode: 'SHARED', targetBudget: '1000', minGrossMarginPct: '20' },
        ],
        periodTotals: { b02NetRevenue: '2500', b02Cogs: '1650', wipMovement: '0', b02Opex: '250' },
      });
      const prj = report.projects.find((p) => p.costObjectKind === 'project' && p.costObjectCode === 'SHARED');
      const ctr = report.projects.find((p) => p.costObjectKind === 'contract' && p.costObjectCode === 'SHARED');
      const dept = report.projects.find((p) => p.costObjectKind === 'department' && p.costObjectCode === 'DEPT-A');
      expect(prj).toMatchObject({ grossMarginPct: '40.00', overBudget: true, lowMargin: false, targetStatus: 'over_budget' });
      expect(ctr).toMatchObject({ grossMarginPct: '15.00', overBudget: false, lowMargin: true, targetStatus: 'low_margin' });
      expect(dept).toMatchObject({ grossMarginPct: '60.00', overBudget: false, lowMargin: false, targetStatus: 'unconfigured' });
      expect(report.unassigned.targetStatus).toBe('unconfigured');
      expect(report.targetAlertCounts).toEqual({
        overBudgetCount: 1,
        lowMarginCount: 1,
        okCount: 0,
        unconfiguredCount: 1,
      });
    }
  });
});
