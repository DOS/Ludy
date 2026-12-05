// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ly absence coverage summary (`hr.absence_coverage_summary`, #5379 Stage 7B).
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  summarizeAbsenceCoverage,
  type AbsenceCoverageSummaryInput,
} from '../src/index.ts';

const baseInput: AbsenceCoverageSummaryInput = {
  startOn: '2026-10-05',
  endOn: '2026-10-11',
  language: 'vi',
  departments: [
    {
      departmentId: '11111111-1111-4111-8111-111111111111',
      departmentName: 'Kỹ thuật',
      activeHeadcount: 3,
      absentCount: 1,
      pendingCount: 1,
    },
  ],
  absences: [
    {
      requestId: '22222222-2222-4222-8222-222222222222',
      source: 'leave',
      status: 'approved',
      employeeId: '33333333-3333-4333-8333-333333333333',
      employeeName: 'Nguyễn Văn An',
      departmentId: '11111111-1111-4111-8111-111111111111',
      departmentName: 'Kỹ thuật',
      startOn: '2026-10-06',
      endOn: '2026-10-07',
    },
    {
      requestId: '44444444-4444-4444-8444-444444444444',
      source: 'trip',
      status: 'pending_l1',
      employeeId: '55555555-5555-4555-8555-555555555555',
      employeeName: 'Trần Thị Bình',
      departmentId: '11111111-1111-4111-8111-111111111111',
      departmentName: 'Kỹ thuật',
      startOn: '2026-10-06',
      endOn: '2026-10-06',
    },
  ],
};

describe('hr.absence_coverage_summary (Ly)', () => {
  it('registers hr.absence_coverage_summary under AI_FEATURES hr', () => {
    expect(AI_FEATURES['hr.absence_coverage_summary']).toBe('hr');
  });

  it('works deterministically when AI is off, budget-exhausted, or rate-limited', async () => {
    const offRes = await summarizeAbsenceCoverage(baseInput, { generate: null });
    expect(offRes.tainted).toBe(true);
    expect(offRes.ai).toEqual({ ok: false, reason: 'off' });
    expect(offRes.summary).toContain('Kỹ thuật');
    expect(offRes.highlights.length).toBeGreaterThan(0);

    const budgetRes = await summarizeAbsenceCoverage(baseInput, {
      generate: async () => {
        throw new AiBudgetExhaustedError('module', null);
      },
    });
    expect(budgetRes.tainted).toBe(true);
    expect(budgetRes.ai).toEqual({ ok: false, reason: 'budget' });
    expect(budgetRes.summary).toBe(offRes.summary);

    const rateRes = await summarizeAbsenceCoverage(baseInput, {
      generate: async () => {
        const err = new Error('rate limit') as Error & { status: number };
        err.status = 429;
        throw err;
      },
    });
    expect(rateRes.tainted).toBe(true);
    expect(rateRes.ai).toEqual({ ok: false, reason: 'rate_limited' });
  });

  it('pseudonymizes all employee and department names into E1..En / D1..Dk and restores on output', async () => {
    let seenPrompt = '';
    const res = await summarizeAbsenceCoverage(baseInput, {
      generate: async ({ prompt }) => {
        seenPrompt = prompt;
        const parsed = JSON.parse(prompt) as {
          departments: Array<{ deptAlias: string; absentCount: number; pendingCount: number }>;
          absences: Array<{ alias: string; deptAlias: string; startOn: string }>;
        };
        const d1 = parsed.departments[0]!.deptAlias;
        const e1 = parsed.absences[0]!.alias;
        const e2 = parsed.absences[1]!.alias;
        return {
          output: {
            summary: `Bộ phận ${d1} có ${parsed.departments[0]!.absentCount} lịch đã duyệt (${e1}) và ${parsed.departments[0]!.pendingCount} đơn chờ duyệt (${e2}).`,
            highlights: [`${d1}: ${e1} và ${e2} trùng ngày ${parsed.absences[0]!.startOn}.`],
          },
          usage: { inputTokens: 10, outputTokens: 10 },
        };
      },
    });

    expect(seenPrompt).not.toContain('Nguyễn Văn An');
    expect(seenPrompt).not.toContain('Trần Thị Bình');
    expect(seenPrompt).not.toContain('Kỹ thuật');
    expect(seenPrompt).not.toContain('11111111-1111-4111-8111-111111111111');
    expect(seenPrompt).not.toContain('33333333-3333-4333-8333-333333333333');

    expect(res.tainted).toBe(true);
    expect(res.ai).toEqual({ ok: true, reason: 'ok' });
    expect(res.summary).toContain('Kỹ thuật');
    expect(res.summary).toContain('Nguyễn Văn An');
    expect(res.summary).toContain('Trần Thị Bình');
    expect(res.highlights[0]).toContain('2026-10-06');
  });

  it('refuses outputs claiming autonomous approval, markdown, unissued aliases, or invented figures', async () => {
    const autoApprove = await summarizeAbsenceCoverage(baseInput, {
      generate: async () => ({
        output: { summary: 'Ly đã duyệt đơn nghỉ của E1 tại D1.', highlights: [] },
      }),
    });
    expect(autoApprove.ai).toEqual({ ok: false, reason: 'refused' });

    const inventedNum = await summarizeAbsenceCoverage(baseInput, {
      generate: async () => ({
        output: { summary: 'D1 có 99 người nghỉ phép hôm nay.', highlights: [] },
      }),
    });
    expect(inventedNum.ai).toEqual({ ok: false, reason: 'refused' });

    const badAlias = await summarizeAbsenceCoverage(baseInput, {
      generate: async () => ({
        output: { summary: 'Nhân sự E99 tại D1 đang nghỉ.', highlights: [] },
      }),
    });
    expect(badAlias.ai).toEqual({ ok: false, reason: 'refused' });
  });

  it('throws PayrollPromptLeakError if generator rethrows one', async () => {
    await expect(
      summarizeAbsenceCoverage(baseInput, {
        generate: async () => {
          throw new PayrollPromptLeakError();
        },
      }),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);
  });

  it('includes pseudonymized year-end carry-over and payout liability summary with zero raw names or salaries in prompts', async () => {
    const withCarryover: AbsenceCoverageSummaryInput = {
      ...baseInput,
      absences: [],
      carryoverSummary: {
        toYear: 2027,
        totalEntries: 1,
        committedEntries: 1,
        expiringSoonEntries: 1,
        totalCarriedDays: '5',
        totalRemainingCarriedDays: '3',
        totalPayoutDays: '2',
        totalPayoutAmount: '2500000',
        entries: [
          {
            employeeId: '33333333-3333-4333-8333-333333333333',
            employeeName: 'Nguyễn Văn An',
            departmentId: '11111111-1111-4111-8111-111111111111',
            departmentName: 'Kỹ thuật',
            carriedDays: '5',
            remainingCarriedDays: '3',
            payoutDays: '2',
            expiresOn: '2027-03-31',
            status: 'committed',
          },
        ],
      },
    };

    const offRes = await summarizeAbsenceCoverage(withCarryover, { generate: null });
    expect(offRes.ai).toEqual({ ok: false, reason: 'off' });
    expect(offRes.summary).toContain('2027');
    expect(offRes.summary).toContain('2,500,000');

    let seenPrompt = '';
    const liveRes = await summarizeAbsenceCoverage(withCarryover, {
      generate: async ({ prompt }) => {
        seenPrompt = prompt;
        const parsed = JSON.parse(prompt) as {
          carryoverSummary: {
            toYear: number;
            totalRemainingCarriedDays: string;
            totalPayoutDays: string;
            entries: Array<{ alias: string; deptAlias: string }>;
          };
        };
        const e1 = parsed.carryoverSummary.entries[0]!.alias;
        const d1 = parsed.carryoverSummary.entries[0]!.deptAlias;
        return {
          output: {
            summary: `Năm ${parsed.carryoverSummary.toYear}, ${d1} (${e1}) còn ${parsed.carryoverSummary.totalRemainingCarriedDays} ngày phép chuyển kỳ và ${parsed.carryoverSummary.totalPayoutDays} ngày chờ thanh toán.`,
            highlights: [],
          },
        };
      },
    });

    expect(seenPrompt).not.toContain('Nguyễn Văn An');
    expect(seenPrompt).not.toContain('Kỹ thuật');
    expect(seenPrompt).not.toContain('2500000');
    expect(liveRes.ai).toEqual({ ok: true, reason: 'ok' });
    expect(liveRes.summary).toContain('Nguyễn Văn An');
    expect(liveRes.summary).toContain('Kỹ thuật');
  });
});
