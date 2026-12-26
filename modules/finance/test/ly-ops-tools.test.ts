// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the tenant-scoped read-only Ly Finance tool registry (Wave 67a, #7913).
import { describe, expect, it, vi } from 'vitest';
import { createPiiShield } from '@ludy/agent';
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
  it('contains exactly the 9 read-only Finance tools with VI/EN trace labels', () => {
    expect(LY_FINANCE_TOOL_NAMES).toEqual([
      'ly_finance_overview',
      'ly_receivables_aging',
      'ly_payables_open',
      'ly_cash_forecast',
      'ly_vat_position',
      'ly_month_close',
      'ly_expense_variance',
      'ly_budget_variance',
      'ly_unusual_entries',
    ]);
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
});
