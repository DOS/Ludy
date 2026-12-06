// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for HR Stage 13B Ly BHXH C12 reconciliation summary (`hr.c12_reconcile_summary`, #6741).
import { describe, expect, it, vi } from 'vitest';
import { metered } from '../src/meter.ts';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  InboxReader,
  PayrollPromptLeakError,
  buildDeterministicC12Summary,
  summarizeC12Reconciliation,
  withAiScope,
  type AiConfig,
  type AiMeter,
} from '../src/index.ts';

const CONFIG: AiConfig = {
  baseURL: 'https://ai.example/v1',
  apiKey: 'test-key',
  model: 'test-model',
};

const BASE_INPUT = {
  language: 'vi' as const,
  periodMonth: '2026-11',
  payrollRunStatus: 'approved',
  counts: {
    totalC12Rows: 3,
    matchedCount: 1,
    baseMismatchCount: 1,
    missingOnLudyCount: 1,
    missingOnC12Count: 0,
  },
  totals: {
    c12TotalWage: '45000000.00',
    c12TotalEmployeeContrib: '4725000.00',
    c12TotalEmployerContrib: '9675000.00',
    ludyTotalWage: '30000000.00',
    ludyTotalEmployeeContrib: '3150000.00',
    ludyTotalEmployerContrib: '6450000.00',
    wageDiff: '15000000.00',
    employeeContribDiff: '1575000.00',
    employerContribDiff: '3225000.00',
  },
  rows: [
    {
      alias: 'E1',
      status: 'matched' as const,
      wageDiff: '0.00',
      employeeContribDiff: '0.00',
      employerContribDiff: '0.00',
    },
    {
      alias: 'E2',
      status: 'base_mismatch' as const,
      wageDiff: '5000000.00',
      employeeContribDiff: '525000.00',
      employerContribDiff: '1075000.00',
    },
    {
      alias: 'E3',
      status: 'missing_on_ludy' as const,
      wageDiff: '10000000.00',
      employeeContribDiff: '1050000.00',
      employerContribDiff: '2150000.00',
    },
  ],
};

describe('hr.c12_reconcile_summary (#6741 Stage 13B)', () => {
  it('registers hr.c12_reconcile_summary under hr module in AI_FEATURES', () => {
    expect(AI_FEATURES['hr.c12_reconcile_summary']).toBe('hr');
  });

  it('enforces E1..En pseudonymization and throws PayrollPromptLeakError on leaked names or BHXH numbers', async () => {
    await expect(
      summarizeC12Reconciliation({
        ...BASE_INPUT,
        rows: [
          {
            alias: 'Nguyễn Văn An',
            status: 'base_mismatch',
            wageDiff: '5000000.00',
            employeeContribDiff: '525000.00',
            employerContribDiff: '1075000.00',
          },
        ],
      }),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);

    await expect(
      summarizeC12Reconciliation(
        {
          ...BASE_INPUT,
          payrollRunStatus: 'Nguyễn Văn An',
        },
        { forbidden: ['Nguyễn Văn An'] },
      ),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);

    await expect(
      summarizeC12Reconciliation({
        ...BASE_INPUT,
        payrollRunStatus: '7912345670',
      }),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);
  });

  it('returns deterministic fallbacks for no_data, off, budget, busy, and failed groundedness checks', async () => {
    const noData = await summarizeC12Reconciliation({
      ...BASE_INPUT,
      counts: {
        totalC12Rows: 0,
        matchedCount: 0,
        baseMismatchCount: 0,
        missingOnLudyCount: 0,
        missingOnC12Count: 0,
      },
      rows: [],
    });
    expect(noData.aiState).toBe('no_data');
    expect(noData.summary).toBe(
      buildDeterministicC12Summary({
        ...BASE_INPUT,
        counts: {
          totalC12Rows: 0,
          matchedCount: 0,
          baseMismatchCount: 0,
          missingOnLudyCount: 0,
          missingOnC12Count: 0,
        },
        rows: [],
      }),
    );

    const off = await summarizeC12Reconciliation(BASE_INPUT, { generate: null });
    expect(off.aiState).toBe('off');
    expect(off.summary).toBe(off.deterministicSummary);

    const budget = await summarizeC12Reconciliation(BASE_INPUT, {
      generate: async () => {
        throw new AiBudgetExhaustedError('module', 'monthly');
      },
    });
    expect(budget.aiState).toBe('budget');
    expect(budget.summary).toBe(budget.deterministicSummary);

    const busy = await summarizeC12Reconciliation(BASE_INPUT, {
      generate: async () => {
        throw Object.assign(new Error('429'), { status: 429 });
      },
    });
    expect(busy.aiState).toBe('busy');

    const leakedOut = await summarizeC12Reconciliation(BASE_INPUT, {
      forbidden: ['Nguyễn Văn An'],
      generate: async () => ({
        output: { summary: 'Kỳ 2026-11 nhân viên Nguyễn Văn An lệch 5.000.000 đ.' },
      }),
    });
    expect(leakedOut.aiState).toBe('failed');
    expect(leakedOut.summary).toBe(leakedOut.deterministicSummary);

    const inventedNumber = await summarizeC12Reconciliation(BASE_INPUT, {
      generate: async () => ({
        output: { summary: 'Kỳ 2026-11 có chênh lệch 99.999.000 đ trên C12.' },
      }),
    });
    expect(inventedNumber.aiState).toBe('failed');

    const unknownAlias = await summarizeC12Reconciliation(BASE_INPUT, {
      generate: async () => ({
        output: { summary: 'Kỳ 2026-11 có E99 lệch mức đóng.' },
      }),
    });
    expect(unknownAlias.aiState).toBe('failed');

    const invisibleChars = await summarizeC12Reconciliation(BASE_INPUT, {
      generate: async () => ({
        output: { summary: 'Kỳ 2026-11 có 3 dòng\u200B C12 cần kiểm tra.' },
      }),
    });
    expect(invisibleChars.aiState).toBe('failed');
  });

  it('meters hr.c12_reconcile_summary through InboxReader with E1..En aliases and admits/records usage', async () => {
    const admit = vi.fn(async () => 'res-c12');
    const record = vi.fn(async () => undefined);
    const meter: AiMeter = { admit, record, release: vi.fn(async () => undefined) };

    const reader = new InboxReader(CONFIG, {
      hrC12Summary: async ({ prompt }) => {
        expect(prompt).toContain('E2: status=base_mismatch');
        expect(prompt).toContain('E3: status=missing_on_ludy');
        expect(prompt).not.toContain('Nguyễn Văn An');
        expect(prompt).not.toContain('7912345670');
        return metered('hr.c12_reconcile_summary', async () => ({
          output: {
            summary:
              'Kỳ 2026-11 có 3 dòng C12 với 1 khớp, 1 lệch mức đóng (E2 chênh 5.000.000 đ) và 1 thiếu trên Ludy (E3). Nhân sự/kế toán cần rà soát trước khi xác nhận.',
          },
          usage: { inputTokens: 120, outputTokens: 45 },
        }));
      },
    });

    const out = await withAiScope({ orgId: 'org-c12', meter }, () =>
      reader.hrC12ReconcileSummary(BASE_INPUT, { forbidden: ['Nguyễn Văn An', '7912345670'] }),
    );

    expect(out.aiState).toBe('used');
    expect(out.summary).toContain('E2');
    expect(admit).toHaveBeenCalledWith(
      expect.objectContaining({ feature: 'hr.c12_reconcile_summary', orgId: 'org-c12' }),
    );
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ feature: 'hr.c12_reconcile_summary', orgId: 'org-c12' }),
      expect.objectContaining({ inputTokens: 120, outputTokens: 45 }),
      'res-c12',
    );
  });
});
