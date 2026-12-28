// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the tenant-scoped read-only Ly Finance tool registry (Wave 67a, #7913).
import { describe, expect, it, vi } from 'vitest';
import { createPiiShield } from '@ludy/agent';
import { LY_OPS_TOOL_NAMES, zLyOpsToolName } from '@ludy/kernel-contract';
import { DomainError, type UserActor } from '@ludy/kernel-runtime';
import {
  LY_FINANCE_TOOLS,
  LY_FINANCE_TOOL_NAMES,
  executeLyFinanceTool,
  isLyFinanceToolName,
  type LyFinanceQueryRunner,
} from '../src/index.ts';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const LEGAL_ENTITY_ID = '22222222-2222-4222-8222-222222222222';
const USER_ACTOR: UserActor = {
  type: 'user',
  userId: '33333333-3333-4333-8333-333333333333',
  aal: 'aal1',
};

describe('LY_FINANCE_TOOLS closed catalog', () => {
  it('contains exactly the 11 read-only Finance tools with VI/EN trace labels', () => {
    expect(LY_FINANCE_TOOL_NAMES).toEqual([
      'ly_finance_overview',
      'ly_receivables_aging',
      'ly_payables_open',
      'ly_cash_forecast',
      'ly_vat_position',
      'ly_month_close',
      'ly_expense_variance',
      'ly_budget_variance',
      'ly_project_pnl',
      'ly_unusual_entries',
      'ly_employee_advances',
    ]);
    expect(LY_FINANCE_TOOL_NAMES).toEqual(LY_OPS_TOOL_NAMES);
    expect(zLyOpsToolName.parse('ly_project_pnl')).toBe('ly_project_pnl');
    expect(zLyOpsToolName.parse('ly_employee_advances')).toBe('ly_employee_advances');
    for (const name of LY_FINANCE_TOOL_NAMES) {
      const def = LY_FINANCE_TOOLS[name];
      expect(def.traceLabel.vi.length).toBeGreaterThan(0);
      expect(def.traceLabel.en.length).toBeGreaterThan(0);
      expect(def.queries.length).toBeGreaterThan(0);
    }
  });

  it('rejects unknown tool names, write commands, and prototype keys', async () => {
    const query = vi.fn();
    const runner: LyFinanceQueryRunner = { query };

    for (const badName of [
      'finance.supplier_payment.record',
      'finance.journal_voucher.record',
      'kernel.proposal.approve',
      'ly_post_entry',
      'toString',
      'constructor',
    ]) {
      expect(isLyFinanceToolName(badName)).toBe(false);
      await expect(
        executeLyFinanceTool(runner, badName, {}, { actor: USER_ACTOR, orgId: ORG_ID }),
      ).rejects.toMatchObject({ code: 'LY_TOOL_NOT_ALLOWED', status: 400 });
    }
    expect(query).not.toHaveBeenCalled();
  });

  it('validates strict Zod inputs and rejects invalid or unknown fields before querying', async () => {
    const query = vi.fn();
    const runner: LyFinanceQueryRunner = { query };

    await expect(
      executeLyFinanceTool(runner, 'ly_month_close', { month: 'not-a-month' }, { actor: USER_ACTOR, orgId: ORG_ID }),
    ).rejects.toMatchObject({ code: 'LY_TOOL_INVALID_INPUT', status: 400 });

    await expect(
      executeLyFinanceTool(
        runner,
        'ly_finance_overview',
        { range: 'last_30_days', extraField: true },
        { actor: USER_ACTOR, orgId: ORG_ID },
      ),
    ).rejects.toMatchObject({ code: 'LY_TOOL_INVALID_INPUT', status: 400 });

    await expect(
      executeLyFinanceTool(runner, 'ly_receivables_aging', { limit: 100 }, { actor: USER_ACTOR, orgId: ORG_ID }),
    ).rejects.toMatchObject({ code: 'LY_TOOL_INVALID_INPUT', status: 400 });

    await expect(
      executeLyFinanceTool(runner, 'ly_budget_variance', { period: '2026-Q5' }, { actor: USER_ACTOR, orgId: ORG_ID }),
    ).rejects.toMatchObject({ code: 'LY_TOOL_INVALID_INPUT', status: 400 });

    await expect(
      executeLyFinanceTool(runner, 'ly_project_pnl', { period: '2026-Q5' }, { actor: USER_ACTOR, orgId: ORG_ID }),
    ).rejects.toMatchObject({ code: 'LY_TOOL_INVALID_INPUT', status: 400 });

    await expect(
      executeLyFinanceTool(runner, 'ly_project_pnl', { period: '2026-10', limit: 21 }, { actor: USER_ACTOR, orgId: ORG_ID }),
    ).rejects.toMatchObject({ code: 'LY_TOOL_INVALID_INPUT', status: 400 });

    await expect(
      executeLyFinanceTool(
        runner,
        'ly_project_pnl',
        { period: '2026-10', extraField: true },
        { actor: USER_ACTOR, orgId: ORG_ID },
      ),
    ).rejects.toMatchObject({ code: 'LY_TOOL_INVALID_INPUT', status: 400 });

    expect(query).not.toHaveBeenCalled();
  });

  it('rejects non-user actors or empty orgId', async () => {
    const query = vi.fn();
    const runner: LyFinanceQueryRunner = { query };
    const badActor = { type: 'system' } as unknown as UserActor;

    await expect(
      executeLyFinanceTool(runner, 'ly_finance_overview', {}, { actor: badActor, orgId: ORG_ID }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      executeLyFinanceTool(runner, 'ly_finance_overview', {}, { actor: USER_ACTOR, orgId: '' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    expect(query).not.toHaveBeenCalled();
  });
});

describe('executeLyFinanceTool dispatches all 8 read-only tools with PII masking', () => {
  it('dispatches all 8 tools through Runtime.query() with caller actor/orgId and masks PII', async () => {
    const calls: Array<{ name: string; input: unknown; orgId: string; userId: string }> = [];
    const runner: LyFinanceQueryRunner = {
      async query<O>(name: string, rawInput: unknown, options: { actor: UserActor; orgId: string }): Promise<O> {
        calls.push({ name, input: rawInput, orgId: options.orgId, userId: options.actor.userId });
        switch (name) {
          case 'finance.overview':
            return {
              range: 'last_30_days',
              cash: { amount: '125000000' },
              months: [{ month: '2026-09', revenue: '80000000', costs: '50000000', profit: '30000000' }],
              expenses: [{ group: '642', amount: '20000000', previous: '15000000', percent: '40.0' }],
            } as O;
          case 'finance.aging': {
            const side = (rawInput as { side?: string }).side;
            return {
              side,
              asOf: '2026-10-15',
              legalEntityId: LEGAL_ENTITY_ID,
              buckets: { not_due: '10000000', overdue_1_30: '25000000', overdue_31_60: '0', overdue_61_90: '0', overdue_over_90: '0' },
              overdue: {
                total: '25000000',
                partyCount: 1,
                parties: [{ name: side === 'receivable' ? 'Cong ty TNHH Sao Mai' : 'Cong ty TNHH An Phat', amount: '25000000' }],
              },
              truncated: false,
            } as O;
          }
          case 'finance.payment_reminders.list':
            return {
              currency: 'VND',
              termsDays: 30,
              customers: [
                {
                  partyId: '44444444-4444-4444-8444-444444444444',
                  name: 'Cong ty TNHH Sao Mai',
                  email: 'ar@saomai.example.com',
                  phone: '0912345678',
                  overdueTotal: '25000000',
                },
              ],
              paused: [],
              more: false,
            } as O;
          case 'finance.supplier_payment.payable':
            return {
              items: [
                {
                  purchaseDocumentId: '55555555-5555-4555-8555-555555555555',
                  partyId: '66666666-6666-4666-8666-666666666666',
                  partyName: 'Cong ty TNHH An Phat',
                  invoiceNumber: '0000123',
                  invoiceDate: '2026-09-20',
                  amount: '18000000',
                  currency: 'VND',
                  account: 'ready',
                },
              ],
              more: false,
            } as O;
          case 'finance.cash_forecast':
            return {
              legalEntityId: LEGAL_ENTITY_ID,
              asOf: '2026-10-15',
              openingCash: '125000000',
              checkpoints: [{ days: 30, balance: '110000000' }],
              topItems: [{ kind: 'payable', date: '2026-10-25', amount: '15000000', label: 'Owner private note' }],
              truncated: false,
            } as O;
          case 'finance.vat.period':
            return {
              period: '2026-10',
              legalEntityId: LEGAL_ENTITY_ID,
              input: { totals: { vat: '12000000' }, documents: [{ id: 'a', warnings: ['rate_split'] }] },
              output: { totals: { vat: '18000000' }, documents: [{ id: 'b', warnings: [] }] },
              lateSales: [],
              indicators: { vatPayable: '6000000' },
              carryForward: '0',
              filed: false,
              filable: true,
            } as O;
          case 'finance.vat.ledger_tie':
            return { period: '2026-10', inputDiff: '0', outputDiff: '0', tied: true } as O;
          case 'finance.month_close':
            return {
              month: '2026-10',
              legalEntityId: LEGAL_ENTITY_ID,
              items: [
                { key: 'proposals', count: 2, period: null },
                { key: 'lock', count: 1, period: null },
              ],
            } as O;
          case 'finance.expense_variance':
            return {
              month: '2026-09',
              legalEntityId: LEGAL_ENTITY_ID,
              lines: [
                {
                  code: '642',
                  amount: '45000000',
                  basis: '20000000',
                  contributors: [
                    {
                      partyName: 'Cong ty TNHH An Phat',
                      amount: '25000000',
                      description: 'Raw ledger memo with private details',
                    },
                  ],
                },
              ],
              moreFlagged: 2,
            } as O;
          case 'finance.unusual_entries.list':
            return {
              month: '2026-09',
              legalEntityId: LEGAL_ENTITY_ID,
              moreHits: 3,
              hits: [
                {
                  entryId: '77777777-7777-4777-8777-777777777777',
                  rule: 'amount_outlier',
                  kind: 'manual',
                  amount: '95000000',
                  partyName: 'Cong ty TNHH Sao Mai',
                  description: 'Sensitive ledger description text',
                },
              ],
              reviewedHits: [
                {
                  entryId: '88888888-8888-4888-8888-888888888888',
                  reviewedByName: 'Nguyen Van Duyet',
                  hit: { description: 'Reviewed secret memo' },
                },
              ],
            } as O;
          default:
            throw new Error(`Unexpected query: ${name}`);
        }
      },
    };

    const shield = createPiiShield();
    const ctx = { actor: USER_ACTOR, orgId: ORG_ID, legalEntityId: LEGAL_ENTITY_ID, shield };

    const overview = await executeLyFinanceTool(runner, 'ly_finance_overview', { range: 'last_30_days' }, { ...ctx, step: 1 });
    expect(overview.traceChip.tool).toBe('ly_finance_overview');
    expect(overview.traceChip.status).toBe('done');
    expect(overview.traceChip.label.vi).toBe('Đọc tổng quan tài chính');
    expect(overview.traceChip.step).toBe(1);
    expect(overview.rawFactsCount).toBe(2);

    const receivables = await executeLyFinanceTool(runner, 'ly_receivables_aging', {}, { ...ctx, step: 2 });
    const recJson = JSON.stringify(receivables.maskedPayload);
    expect(recJson).not.toContain('Cong ty TNHH Sao Mai');
    expect(recJson).not.toContain('ar@saomai.example.com');
    expect(recJson).not.toContain('0912345678');
    expect(recJson).toContain('[PARTY_1]');
    expect(recJson).toContain('[EMAIL_1]');
    expect(recJson).toContain('[PHONE_1]');
    expect(recJson).toContain('25000000');

    const payables = await executeLyFinanceTool(runner, 'ly_payables_open', {}, { ...ctx, step: 3 });
    const payJson = JSON.stringify(payables.maskedPayload);
    expect(payJson).not.toContain('Cong ty TNHH An Phat');
    expect(payJson).toContain('[PARTY_2]');
    expect(payJson).toContain('18000000');

    const forecast = await executeLyFinanceTool(runner, 'ly_cash_forecast', {}, ctx);
    const forecastJson = JSON.stringify(forecast.maskedPayload);
    expect(forecastJson).not.toContain('Owner private note');
    expect(forecastJson).toContain('125000000');
    expect(forecast.maskedPayload).not.toHaveProperty('items');
    expect(forecast.maskedPayload).toMatchObject({
      topItems: [{ kind: 'payable', date: '2026-10-25', amount: '15000000' }],
    });
    expect(forecast.traceChip.periodLabel).toBe('30/60/90d');

    const vat = await executeLyFinanceTool(runner, 'ly_vat_position', { period: '2026-10' }, ctx);
    expect(vat.traceChip.periodLabel).toBe('2026-10');
    expect(vat.maskedPayload).toMatchObject({
      inputInvoiceCount: 1,
      outputInvoiceCount: 1,
      inputFlaggedCount: 1,
      outputFlaggedCount: 0,
      ledgerTie: { tied: true },
    });

    const close = await executeLyFinanceTool(runner, 'ly_month_close', { month: '2026-10' }, ctx);
    expect(close.traceChip.periodLabel).toBe('2026-10');
    expect(close.rawFactsCount).toBe(2);

    const variance = await executeLyFinanceTool(runner, 'ly_expense_variance', { month: '2026-09' }, ctx);
    const varJson = JSON.stringify(variance.maskedPayload);
    expect(variance.traceChip.status).toBe('truncated');
    expect(varJson).not.toContain('Cong ty TNHH An Phat');
    expect(varJson).not.toContain('Raw ledger memo with private details');
    // Same shield instance reuses [PARTY_2] for Cong ty TNHH An Phat!
    expect(varJson).toContain('[PARTY_2]');

    const unusual = await executeLyFinanceTool(runner, 'ly_unusual_entries', { month: '2026-09' }, ctx);
    const unusualJson = JSON.stringify(unusual.maskedPayload);
    expect(unusual.traceChip.status).toBe('truncated');
    expect(unusualJson).not.toContain('Cong ty TNHH Sao Mai');
    expect(unusualJson).not.toContain('Sensitive ledger description text');
    expect(unusualJson).not.toContain('Nguyen Van Duyet');
    expect(unusualJson).not.toContain('Reviewed secret memo');
    expect(unusual.maskedPayload).not.toHaveProperty('reviewedHits');
    // Same shield instance reuses [PARTY_1] for Cong ty TNHH Sao Mai!
    expect(unusualJson).toContain('[PARTY_1]');

    // Every single query call carried the caller's orgId and userId.
    expect(calls.length).toBe(11);
    for (const c of calls) {
      expect(c.orgId).toBe(ORG_ID);
      expect(c.userId).toBe(USER_ACTOR.userId);
    }
  });

  it('returns a denied trace chip when legal-entity scope refuses a read with 403', async () => {
    const runner: LyFinanceQueryRunner = {
      async query(): Promise<never> {
        throw new DomainError('LEGAL_ENTITY_FORBIDDEN', 403, 'Entity outside caller scope');
      },
    };

    const result = await executeLyFinanceTool(
      runner,
      'ly_month_close',
      { month: '2026-10', legalEntityId: LEGAL_ENTITY_ID },
      { actor: USER_ACTOR, orgId: ORG_ID },
    );

    expect(result.traceChip.status).toBe('denied');
    expect(result.traceChip.rowCount).toBe(0);
    expect(result.rawFactsCount).toBe(0);
    expect(result.maskedPayload).toEqual({ denied: true, code: 'LEGAL_ENTITY_FORBIDDEN' });
  });

  it('degrades gracefully on ly_payables_open when caller lacks owner/admin role for supplier_payment.payable', async () => {
    const runner: LyFinanceQueryRunner = {
      async query<O>(name: string): Promise<O> {
        if (name === 'finance.aging') {
          return {
            side: 'payable',
            asOf: '2026-10-15',
            overdue: { total: '5000000', partyCount: 1, parties: [{ name: 'Nha cung cap A', amount: '5000000' }] },
            truncated: false,
          } as O;
        }
        throw new DomainError('FORBIDDEN', 403, 'Only owner or admin');
      },
    };

    const result = await executeLyFinanceTool(
      runner,
      'ly_payables_open',
      {},
      { actor: USER_ACTOR, orgId: ORG_ID },
    );

    expect(result.traceChip.status).toBe('done');
    expect(result.maskedPayload).toMatchObject({
      openInvoices: [],
      openInvoicesRestricted: true,
    });
    expect(JSON.stringify(result.maskedPayload)).not.toContain('Nha cung cap A');
  });

  it('dispatches ly_budget_variance read-only across Monthly/Quarterly/YTD and bounds alerts', async () => {
    const calls: Array<{ name: string; input: unknown; orgId: string; userId: string }> = [];
    const runner: LyFinanceQueryRunner = {
      async query<O>(name: string, rawInput: unknown, options: { actor: UserActor; orgId: string }): Promise<O> {
        calls.push({ name, input: rawInput, orgId: options.orgId, userId: options.actor.userId });
        return {
          legalEntityId: LEGAL_ENTITY_ID,
          period: '2026-Q2',
          granularity: 'quarter',
          periodState: 'closed',
          fromDate: '2026-04-01',
          toDate: '2026-06-30',
          regime: 'tt133',
          currency: 'VND',
          summary: {
            revenue: { category: 'revenue_target', budget: '300000000', actual: '200000000', variance: '-100000000' },
          },
          alerts: [
            { category: 'revenue_target', kind: 'revenue_shortfall', severity: 'critical' },
            { category: 'ads', kind: 'over_budget', severity: 'critical' },
            { category: 'rent', kind: 'pacing_at_risk', severity: 'warning' },
          ],
        } as O;
      },
    };

    const result = await executeLyFinanceTool(
      runner,
      'ly_budget_variance',
      { period: '2026-Q2', limit: 2 },
      { actor: USER_ACTOR, orgId: ORG_ID, legalEntityId: LEGAL_ENTITY_ID },
    );

    expect(calls).toEqual([
      {
        name: 'finance.expense_budgets.rollup',
        input: { period: '2026-Q2', legalEntityId: LEGAL_ENTITY_ID },
        orgId: ORG_ID,
        userId: USER_ACTOR.userId,
      },
    ]);
    expect(result.traceChip.status).toBe('truncated');
    expect(result.traceChip.periodLabel).toBe('2026-Q2');
    expect(result.rawFactsCount).toBe(2);
    expect(result.maskedPayload).toMatchObject({
      period: '2026-Q2',
      totalAlerts: 3,
      alerts: [
        { category: 'revenue_target', kind: 'revenue_shortfall' },
        { category: 'ads', kind: 'over_budget' },
      ],
    });
  });

  it('returns null status in ly_budget_variance for incomplete revenue and cogs lines', async () => {
    const runner: LyFinanceQueryRunner = {
      async query<O>(): Promise<O> {
        return {
          legalEntityId: LEGAL_ENTITY_ID,
          period: '2026-Q1',
          granularity: 'quarter',
          periodState: 'closed',
          fromDate: '2026-01-01',
          toDate: '2026-03-31',
          regime: 'tt133',
          currency: 'VND',
          summary: {
            revenue: {
              category: 'revenue_target',
              status: 'ok',
              monthsWithManual: 1,
              monthsInPeriod: 3,
            },
            cogs: {
              category: 'cogs_target',
              status: 'ok',
              monthsWithManual: 0,
              monthsInPeriod: 3,
            },
            opexTotal: {
              budget: '30000000',
              actual: '20000000',
              variance: '10000000',
              percentUsed: '66.7',
              status: 'ok',
            },
          },
          opexCategories: [{ category: 'rent', coveredMonths: 3, monthsInPeriod: 3 }],
          alerts: [],
        } as O;
      },
    };

    const result = await executeLyFinanceTool(
      runner,
      'ly_budget_variance',
      { period: '2026-Q1' },
      { actor: USER_ACTOR, orgId: ORG_ID, legalEntityId: LEGAL_ENTITY_ID },
    );

    expect(result.maskedPayload).toMatchObject({
      opexCoverageComplete: true,
      summary: {
        revenue: { status: null },
        cogs: { status: null },
        opexTotal: { status: 'ok' },
      },
    });
  });

  it('returns PII-safe open/overdue TK 141 advances and flagged pending claims for ly_employee_advances', async () => {
    const calls: Array<{ name: string; input: unknown; orgId: string; userId: string }> = [];
    const runner: LyFinanceQueryRunner = {
      async query<O>(name: string, rawInput: unknown, options: { actor: UserActor; orgId: string }): Promise<O> {
        calls.push({ name, input: rawInput, orgId: options.orgId, userId: options.actor.userId });
        if (name === 'finance.advance_request.list') {
          return {
            legalEntityId: LEGAL_ENTITY_ID,
            items: [
              {
                id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
                partyId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
                partyName: 'Nguyen Van Tam',
                advanceDate: '2026-08-01',
                dueDate: '2026-08-15',
                amount: '10000000',
                settledAmount: '2500000',
                remainingAmount: '7500000',
                currency: 'VND',
                payoutAccount: '1121-SECRET-BANK-987654',
                purpose: 'Private trip memo 0912345678',
                status: 'partially_settled',
                proposalId: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
                payoutVoucherId: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
                createdBy: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
                isOverdue: true,
                lyFlags: [{ code: 'overdue_advance_141', severity: 'warning', daysOverdue: 60 }],
              },
              {
                id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
                partyId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
                partyName: 'Tran Thi Hoa',
                advanceDate: '2026-10-01',
                dueDate: '2026-11-01',
                amount: '4000000',
                settledAmount: '0',
                remainingAmount: '4000000',
                currency: 'VND',
                payoutAccount: '1111',
                purpose: 'Office supplies',
                status: 'disbursed',
                isOverdue: false,
                lyFlags: [],
              },
              {
                id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
                partyId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3',
                partyName: 'Settled Person',
                advanceDate: '2026-07-01',
                dueDate: null,
                amount: '5000000',
                settledAmount: '5000000',
                remainingAmount: '0',
                currency: 'VND',
                payoutAccount: '1121',
                purpose: 'Already closed',
                status: 'settled',
                isOverdue: false,
                lyFlags: [],
              },
            ],
          } as O;
        }
        if (name === 'finance.expense_claim.list') {
          return {
            legalEntityId: LEGAL_ENTITY_ID,
            items: [
              {
                id: '99999999-9999-4999-8999-999999999991',
                partyId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
                partyName: 'Nguyen Van Tam',
                kind: 'advance_settlement',
                claimDate: '2026-10-14',
                title: 'Confidential client dinner memo',
                totalNet: '5000000',
                totalVat: '500000',
                totalAmount: '5500000',
                deltaAmount: '-2000000',
                deltaMode: 'refund_now',
                payoutAccount: '1121-SECRET-BANK-987654',
                hasVatNonCashRisk: true,
                hasMissingInvoice: true,
                lyFlags: [
                  { code: 'non_cash_vat_risk_5m', severity: 'warning', lineNos: [1] },
                  { code: 'missing_vat_invoice', severity: 'warning', lineNos: [1] },
                ],
                status: 'pending_approval',
                createdBy: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
              },
              {
                id: '99999999-9999-4999-8999-999999999992',
                partyId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
                partyName: 'Tran Thi Hoa',
                kind: 'direct_reimbursement',
                claimDate: '2026-10-14',
                title: 'Clean claim',
                totalNet: '1000000',
                totalVat: '0',
                totalAmount: '1000000',
                deltaAmount: '0',
                deltaMode: 'payout_now',
                payoutAccount: '1111',
                hasVatNonCashRisk: false,
                hasMissingInvoice: false,
                lyFlags: [],
                status: 'pending_approval',
              },
            ],
          } as O;
        }
        throw new Error(`Unexpected query: ${name}`);
      },
    };

    const shield = createPiiShield();
    const res = await executeLyFinanceTool(
      runner,
      'ly_employee_advances',
      { limit: 10 },
      { actor: USER_ACTOR, orgId: ORG_ID, legalEntityId: LEGAL_ENTITY_ID, shield, step: 4 },
    );

    expect(res.traceChip.tool).toBe('ly_employee_advances');
    expect(res.traceChip.status).toBe('done');
    expect(res.traceChip.label.vi).toBe('Đọc tạm ứng 141 & quyết toán');
    expect(res.traceChip.step).toBe(4);
    expect(res.rawFactsCount).toBe(3);

    const payload = res.maskedPayload as Record<string, unknown>;
    expect(payload).toMatchObject({
      legalEntityId: LEGAL_ENTITY_ID,
      openAdvanceCount: 2,
      overdueAdvanceCount: 1,
      maxDaysOverdue: 60,
      openTotalByCurrency: { VND: '11500000' },
      pendingClaimCount: 2,
      flaggedPendingClaimCount: 1,
      nonCashVatRiskCount: 1,
      missingInvoiceCount: 1,
      truncated: false,
    });

    const json = JSON.stringify(payload);
    // Strict PII-safe checks: no names unmasked, no bank/payout accounts, no raw memos, no createdBy.
    expect(json).not.toContain('Nguyen Van Tam');
    expect(json).not.toContain('Tran Thi Hoa');
    expect(json).not.toContain('Settled Person');
    expect(json).not.toContain('1121-SECRET-BANK-987654');
    expect(json).not.toContain('Private trip memo');
    expect(json).not.toContain('0912345678');
    expect(json).not.toContain('Confidential client dinner memo');
    expect(json).not.toContain('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1');
    expect(json).not.toContain('payoutAccount');
    expect(json).toContain('[PARTY_1]');
    expect(json).toContain('[PARTY_2]');
    expect(json).toContain('7500000');
    expect(json).toContain('non_cash_vat_risk_5m');
    expect(json).toContain('missing_vat_invoice');

    // Every query scoped to caller orgId & actor, and claims filtered server-side to pending_approval.
    expect(calls.length).toBe(2);
    for (const c of calls) {
      expect(c.orgId).toBe(ORG_ID);
      expect(c.userId).toBe(USER_ACTOR.userId);
    }
    expect(calls.find((c) => c.name === 'finance.expense_claim.list')?.input).toMatchObject({
      status: 'pending_approval',
    });
  });

  it('marks ly_employee_advances as truncated when open advances exceed limit and rejects invalid limit', async () => {
    const runner: LyFinanceQueryRunner = {
      async query<O>(name: string): Promise<O> {
        if (name === 'finance.advance_request.list') {
          return {
            legalEntityId: LEGAL_ENTITY_ID,
            items: [
              { id: '1', partyId: 'p1', partyName: 'A', advanceDate: '2026-08-01', dueDate: null, amount: '100', settledAmount: '0', remainingAmount: '100', currency: 'VND', status: 'disbursed', isOverdue: true, lyFlags: [{ code: 'overdue_advance_141', daysOverdue: 40 }] },
              { id: '2', partyId: 'p2', partyName: 'B', advanceDate: '2026-09-01', dueDate: null, amount: '200', settledAmount: '0', remainingAmount: '200', currency: 'VND', status: 'disbursed', isOverdue: false, lyFlags: [] },
            ],
          } as O;
        }
        return { legalEntityId: LEGAL_ENTITY_ID, items: [] } as O;
      },
    };

    const res = await executeLyFinanceTool(
      runner,
      'ly_employee_advances',
      { limit: 1 },
      { actor: USER_ACTOR, orgId: ORG_ID },
    );
    expect(res.traceChip.status).toBe('truncated');
    expect(res.maskedPayload).toMatchObject({ openAdvanceCount: 2, truncated: true });

    await expect(
      executeLyFinanceTool(runner, 'ly_employee_advances', { limit: 100 }, { actor: USER_ACTOR, orgId: ORG_ID }),
    ).rejects.toMatchObject({ code: 'LY_TOOL_INVALID_INPUT', status: 400 });
  });

  it('dispatches ly_project_pnl read-only, strips PII labels/ids, surfaces target alerts, and enforces bounds', async () => {
    const calls: Array<{ name: string; input: unknown; orgId: string; userId: string }> = [];
    const runner: LyFinanceQueryRunner = {
      async query<O>(name: string, rawInput: unknown, options: { actor: UserActor; orgId: string }): Promise<O> {
        calls.push({ name, input: rawInput, orgId: options.orgId, userId: options.actor.userId });
        if (name === 'finance.costing.project_pnl') {
          return {
            periodKind: 'quarter',
            period: '2026-Q3',
            from: '2026-07-01',
            to: '2026-09-30',
            legalEntityId: LEGAL_ENTITY_ID,
            regime: 'us_gaap',
            currency: 'USD',
            projectsLookupAvailable: true,
            projects: [
              {
                costObjectKind: 'project',
                costObjectCode: 'HD-0901234567',
                costObjectId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
                label: 'Secret Client Nguyen Van An 0901234567',
                revenue: '1000.00',
                directCost: '820.50',
                grossProfit: '179.50',
                grossMarginPct: '17.95',
                opex: '50.00',
                netProfit: '129.50',
                netMarginPct: '12.95',
                status: 'thin',
                entryCount: 3,
                targetBudget: '800.00',
                minGrossMarginPct: '20.00',
                budgetVariance: '70.50',
                budgetUsedPct: '108.81',
                marginVariancePct: '-2.05',
                overBudget: true,
                lowMargin: true,
                targetFlags: ['over_budget', 'low_margin'],
                targetStatus: 'over_budget',
              },
              {
                costObjectKind: 'contract',
                costObjectCode: 'NGUYEN VAN BI MAT',
                costObjectId: null,
                label: 'Customer Corp Beta tax 0312345678',
                revenue: '500.00',
                directCost: '250.00',
                grossProfit: '250.00',
                grossMarginPct: '50.00',
                opex: '50.00',
                netProfit: '200.00',
                netMarginPct: '40.00',
                status: 'healthy',
                entryCount: 1,
                targetBudget: null,
                minGrossMarginPct: null,
                budgetVariance: null,
                budgetUsedPct: null,
                marginVariancePct: null,
                overBudget: false,
                lowMargin: false,
                targetFlags: [],
                targetStatus: 'unconfigured',
              },
            ],
            otherAssigned: {
              costObjectKind: null,
              costObjectCode: 'OTHER_ASSIGNED',
              costObjectId: null,
              label: 'Should be stripped',
              revenue: '100.00',
              directCost: '50.00',
              grossProfit: '50.00',
              grossMarginPct: '50.00',
              opex: '0',
              netProfit: '50.00',
              netMarginPct: '50.00',
              status: 'healthy',
              entryCount: 1,
              targetStatus: 'unconfigured',
            },
            unassigned: {
              costObjectKind: null,
              costObjectCode: 'UNASSIGNED',
              costObjectId: null,
              label: 'Unassigned',
              revenue: '0',
              directCost: '0',
              grossProfit: '0',
              grossMarginPct: null,
              opex: '0',
              netProfit: '0',
              netMarginPct: null,
              status: 'no_revenue',
              entryCount: 0,
              targetStatus: 'unconfigured',
            },
            totals: {
              revenue: '1600.00',
              directCost: '1120.50',
              grossProfit: '479.50',
              opex: '100.00',
              netProfit: '379.50',
              netMarginPct: '23.72',
            },
            tieOut: {
              periodRevenue: '1600.00',
              periodDirectCost: '1120.50',
              periodOpex: '100.00',
              periodOperatingProfit: '379.50',
              reconciled: true,
              revenueDiff: '0',
              directCostDiff: '0',
              opexDiff: '0',
              netProfitDiff: '0',
              b02NetRevenue: '1600.00',
              b02Cogs: '1120.50',
              b02Opex: '100.00',
              wipMovement: '0',
            },
            targetAlertCounts: {
              overBudgetCount: 1,
              lowMarginCount: 1,
              okCount: 0,
              unconfiguredCount: 2,
            },
            totalAssignedCount: 3,
            truncated: true,
          } as O;
        }
        throw new Error(`Unexpected query: ${name}`);
      },
    };

    // Intentionally omit actorCtx.currency to confirm book currency comes from the report payload.
    const res = await executeLyFinanceTool(
      runner,
      'ly_project_pnl',
      { period: '2026-Q3', periodKind: 'quarter', limit: 1 },
      { actor: USER_ACTOR, orgId: ORG_ID, legalEntityId: LEGAL_ENTITY_ID, step: 2 },
    );

    expect(calls).toEqual([
      {
        name: 'finance.costing.project_pnl',
        input: { period: '2026-Q3', periodKind: 'quarter', legalEntityId: LEGAL_ENTITY_ID, limit: 1 },
        orgId: ORG_ID,
        userId: USER_ACTOR.userId,
      },
    ]);
    expect(res.traceChip).toMatchObject({
      tool: 'ly_project_pnl',
      status: 'truncated',
      periodLabel: '2026-Q3',
      rowCount: 1,
      step: 2,
    });
    const json = JSON.stringify(res.maskedPayload);
    expect(json).not.toContain('Nguyen Van An');
    expect(json).not.toContain('NGUYEN VAN BI MAT');
    expect(json).not.toContain('HD-0901234567');
    expect(json).not.toContain('0901234567');
    expect(json).not.toContain('0312345678');
    expect(json).not.toContain('Secret Client');
    expect(json).not.toContain('Should be stripped');
    expect(json).not.toContain('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1');
    expect(json).not.toContain('"label"');
    expect(json).not.toContain('"costObjectId"');
    expect(res.maskedPayload).toMatchObject({
      legalEntityId: LEGAL_ENTITY_ID,
      regime: 'us_gaap',
      currency: 'USD',
      truncated: true,
      otherAssigned: { costObjectCode: 'OTHER_ASSIGNED' },
      unassigned: { costObjectCode: 'UNASSIGNED' },
      targetAlertCounts: { overBudgetCount: 1, lowMarginCount: 1, okCount: 0, unconfiguredCount: 2 },
      projects: [
        {
          costObjectKind: 'project',
          costObjectCode: '[COST_OBJECT_1]',
          grossMarginPct: '17.95',
          overBudget: true,
          lowMargin: true,
          targetFlags: ['over_budget', 'low_margin'],
          targetStatus: 'over_budget',
        },
      ],
    });

    // FORBIDDEN surfaces as denied trace chip without leaking details.
    const deniedRunner: LyFinanceQueryRunner = {
      async query() {
        throw new DomainError('FORBIDDEN', 403, 'no access');
      },
    };
    const denied = await executeLyFinanceTool(
      deniedRunner,
      'ly_project_pnl',
      { period: '2026-Q3' },
      { actor: USER_ACTOR, orgId: ORG_ID },
    );
    expect(denied.traceChip.status).toBe('denied');
    expect(denied.maskedPayload).toEqual({ denied: true, code: 'FORBIDDEN' });
  });
});
