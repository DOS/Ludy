// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for kernel Ly Comparative Financial Statement Variance AI wrapper
// (Wave 7C-1A, issue #10958): verifies strict zero-PII extraction, deterministic AI-off fallback,
// kill-switch gating, org+entity-scoped bounded cache, quiet zero-mover short-circuit,
// DraftBudget busy fallback, and AiBudgetExhaustedError fallback.
import { describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, type StatementVarianceCommentaryFacts } from '@ludy/agent';
import type { FinancialStatements } from '@ludy/mod-finance';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { withKillSwitchOff } from '../src/finance-explain-guard.ts';
import {
  STATEMENT_VARIANCE_KEEP_MS,
  buildStatementVarianceCommentaryFacts,
  explainStatementVariance,
  statementVarianceAi,
} from '../src/finance-statement-variance-ai.ts';

const SAMPLE_STATEMENTS: FinancialStatements = {
  legalEntityId: '33333333-3333-4333-8333-333333333333',
  period: { kind: 'month', period: '2026-07', from: '2026-07-01', to: '2026-07-31' },
  regime: 'tt133',
  mixedCharts: false,
  unit: { name: 'Công ty TNHH Bí Mật ABC', taxCode: '0109998887' },
  b01: {
    asOf: '2026-07-31',
    lines: [
      { code: '110', label: 'Tiền và tương đương tiền', amount: '90000000', total: false },
      { code: '131', label: 'Phải thu của khách hàng', amount: '35000000', total: false },
    ],
    unmapped: [
      { accountCode: '1388', accountName: 'Phải thu khác', partyName: 'Nguyễn Văn Riêng Tư', amount: '100000' },
    ],
    balanced: true,
  },
  b02: {
    from: '2026-07-01',
    to: '2026-07-31',
    lines: [{ code: '10', label: 'Doanh thu thuần', amount: '75000000', total: true }],
    unmapped: [],
  },
  comparison: {
    startOfYear: { asOf: '2025-12-31', amounts: { '110': '50000000', '131': '40000000' }, balanced: true, unmapped: 0 },
    lastYear: { period: '2025-07', from: '2025-07-01', to: '2025-07-31', amounts: { '10': '55000000' }, unmapped: 0 },
    previous: { period: '2026-06', from: '2026-06-01', to: '2026-06-30', amounts: { '10': '60000000' }, unmapped: 0 },
  },
  variance: {
    b01StartOfYear: {
      '110': { prior: '50000000', deltaVnd: '40000000', deltaPct: '80.00', direction: 'up', material: true },
      '131': { prior: '40000000', deltaVnd: '-5000000', deltaPct: '-12.50', direction: 'down', material: true },
    },
    b02LastYear: {
      '10': { prior: '55000000', deltaVnd: '20000000', deltaPct: '36.36', direction: 'up', material: true },
    },
    b02Previous: {
      '10': { prior: '60000000', deltaVnd: '15000000', deltaPct: '25.00', direction: 'up', material: true },
    },
    b03LastYear: null,
    topMovers: {
      b01: [
        {
          statement: 'b01',
          code: '110',
          label: 'Tiền và tương đương tiền',
          category: 'cash',
          total: false,
          current: '90000000',
          prior: '50000000',
          deltaVnd: '40000000',
          deltaPct: '80.00',
          direction: 'up',
          isNew: false,
        },
        {
          statement: 'b01',
          code: '131',
          label: 'Phải thu của khách hàng',
          category: 'receivables',
          total: false,
          current: '35000000',
          prior: '40000000',
          deltaVnd: '-5000000',
          deltaPct: '-12.50',
          direction: 'down',
          isNew: false,
        },
      ],
      b02: [
        {
          statement: 'b02',
          code: '10',
          label: 'Doanh thu thuần',
          category: 'revenue',
          total: true,
          current: '75000000',
          prior: '60000000',
          deltaVnd: '15000000',
          deltaPct: '25.00',
          direction: 'up',
          isNew: false,
        },
      ],
      b02Basis: 'previous',
      b03: [],
      combined: [
        {
          statement: 'b01',
          code: '110',
          label: 'Tiền và tương đương tiền',
          category: 'cash',
          total: false,
          current: '90000000',
          prior: '50000000',
          deltaVnd: '40000000',
          deltaPct: '80.00',
          direction: 'up',
          isNew: false,
        },
        {
          statement: 'b02',
          code: '10',
          label: 'Doanh thu thuần',
          category: 'revenue',
          total: true,
          current: '75000000',
          prior: '60000000',
          deltaVnd: '15000000',
          deltaPct: '25.00',
          direction: 'up',
          isNew: false,
        },
        {
          statement: 'b01',
          code: '131',
          label: 'Phải thu của khách hàng',
          category: 'receivables',
          total: false,
          current: '35000000',
          prior: '40000000',
          deltaVnd: '-5000000',
          deltaPct: '-12.50',
          direction: 'down',
          isNew: false,
        },
      ],
    },
  },
};

describe('finance-statement-variance-ai (#10958)', () => {
  it('strips all entity names, MSTs, party names, and UUIDs when building LLM facts', () => {
    const facts = buildStatementVarianceCommentaryFacts(SAMPLE_STATEMENTS, 'vi');
    const serialized = JSON.stringify(facts);
    expect(serialized).not.toContain('Bí Mật ABC');
    expect(serialized).not.toContain('0109998887');
    expect(serialized).not.toContain('Nguyễn Văn Riêng Tư');
    expect(serialized).not.toContain('33333333-3333-4333-8333-333333333333');
    expect(facts).toEqual({
      period: '2026-07',
      compareB02Period: '2026-06',
      compareB01AsOf: '2025-12-31',
      regime: 'tt133',
      b01Balanced: true,
      movers: [
        { statement: 'b01', lineCode: '110', direction: 'up', deltaVnd: '40000000', deltaPct: '80.00' },
        { statement: 'b02', lineCode: '10', direction: 'up', deltaVnd: '15000000', deltaPct: '25.00' },
        { statement: 'b01', lineCode: '131', direction: 'down', deltaVnd: '-5000000', deltaPct: '-12.50' },
      ],
      language: 'vi',
    });
  });

  it('returns deterministic fallback when AI is off or kill-switched without invoking the model', async () => {
    const aiOff = statementVarianceAi(null, new DraftBudget());
    const offOut = await explainStatementVariance(
      aiOff,
      'org-1',
      'le-1',
      'user-1',
      SAMPLE_STATEMENTS,
      'vi',
    );
    expect(offOut.ai).toBe('off');
    expect(offOut.fallback).toBe(true);
    expect(offOut.headline).toContain('2026-07');
    expect(offOut.highlights).toHaveLength(3);

    const spy = vi.fn(async () => ({
      kind: 'commentary' as const,
      headline: 'should not be called',
      highlights: [],
    }));
    const gated = await withKillSwitchOff(
      { query: async () => ({ stopped: true }) },
      {},
      statementVarianceAi({ statementVarianceCommentary: spy }, new DraftBudget()),
    );
    const killedOut = await explainStatementVariance(
      gated,
      'org-1',
      'le-1',
      'user-1',
      SAMPLE_STATEMENTS,
      'vi',
    );
    expect(killedOut.ai).toBe('off');
    expect(killedOut.fallback).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });

  it('returns quiet deterministic fallback with zero model calls when no material movers exist', async () => {
    const spy = vi.fn(async () => ({
      kind: 'commentary' as const,
      headline: 'unused',
      highlights: [],
    }));
    const ai = statementVarianceAi({ statementVarianceCommentary: spy }, new DraftBudget());
    const quietStatements: FinancialStatements = {
      ...SAMPLE_STATEMENTS,
      variance: {
        ...SAMPLE_STATEMENTS.variance!,
        topMovers: { b01: [], b02: [], b02Basis: 'previous', b03: [], combined: [] },
      },
    };
    const out = await explainStatementVariance(ai, 'org-1', 'le-1', 'user-1', quietStatements, 'vi');
    expect(out.ai).toBe('quiet');
    expect(out.fallback).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });

  it('caches per (orgId, legalEntityId, language, factsDigest), expires after TTL, and falls back on budget cap or refusal', async () => {
    const received: StatementVarianceCommentaryFacts[] = [];
    const ai = statementVarianceAi(
      {
        statementVarianceCommentary: async (facts) => {
          received.push(facts);
          return {
            kind: 'commentary',
            headline: `Điểm biến động chính kỳ ${facts.period}: cần rà soát 3 chỉ tiêu trọng yếu.`,
            highlights: ['Cần kiểm tra B01 mã 110: tăng 40.000.000 VND (80.00%).'],
          };
        },
      },
      new DraftBudget(),
    );

    const first = await explainStatementVariance(ai, 'org-1', 'le-1', 'user-1', SAMPLE_STATEMENTS, 'vi', () => 1_000);
    const cached = await explainStatementVariance(ai, 'org-1', 'le-1', 'user-1', SAMPLE_STATEMENTS, 'vi', () => 2_000);
    expect(first.ai).toBe('used');
    expect(first.fallback).toBe(false);
    expect(cached).toEqual(first);
    expect(received).toHaveLength(1);

    // Different org must NOT share cache entry
    await explainStatementVariance(ai, 'org-2', 'le-1', 'user-2', SAMPLE_STATEMENTS, 'vi', () => 2_500);
    expect(received).toHaveLength(2);

    // Different legal entity must NOT share cache entry
    const otherEntityStatements = { ...SAMPLE_STATEMENTS, legalEntityId: '44444444-4444-4444-8444-444444444444' };
    await explainStatementVariance(ai, 'org-1', 'le-2', 'user-1', otherEntityStatements, 'vi', () => 3_000);
    expect(received).toHaveLength(3);

    // Expired entry re-fetches
    await explainStatementVariance(
      ai,
      'org-1',
      'le-1',
      'user-1',
      SAMPLE_STATEMENTS,
      'vi',
      () => 1_000 + STATEMENT_VARIANCE_KEEP_MS + 1,
    );
    expect(received).toHaveLength(4);

    // Budget cap fallback
    const cappedAi = statementVarianceAi(
      {
        statementVarianceCommentary: async () => {
          throw new AiBudgetExhaustedError('module', null);
        },
      },
      new DraftBudget(),
    );
    const cappedOut = await explainStatementVariance(cappedAi, 'org-1', 'le-1', 'user-1', SAMPLE_STATEMENTS, 'en');
    expect(cappedOut.ai).toBe('budget');
    expect(cappedOut.fallback).toBe(true);
    expect(cappedOut.highlights[0]).toContain('40,000,000');

    // Refused output fallback
    const refusedAi = statementVarianceAi(
      {
        statementVarianceCommentary: async () => ({ kind: 'none', code: 'UNGROUNDED_NUMBER' }),
      },
      new DraftBudget(),
    );
    const refusedOut = await explainStatementVariance(refusedAi, 'org-1', 'le-1', 'user-1', SAMPLE_STATEMENTS, 'vi');
    expect(refusedOut.ai).toBe('failed');
    expect(refusedOut.fallback).toBe(true);
  });
});
