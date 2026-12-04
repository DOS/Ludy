// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  InboxReader,
  PayrollPromptLeakError,
  buildDeterministicPayslipDeliverySummary,
  summarizePayslipDeliveryReadiness,
  withAiScope,
  type AiConfig,
  type AiMeter,
} from '../src/index.ts';

const CONFIG: AiConfig = {
  baseURL: 'https://ai.example/v1',
  apiKey: 'test-key',
  model: 'test-model',
};

describe('hr.payslip_delivery_summary (#2539 S10-1)', () => {
  it('registers hr.payslip_delivery_summary under hr module in AI_FEATURES', () => {
    expect(AI_FEATURES['hr.payslip_delivery_summary']).toBe('hr');
  });

  it('enforces P1 pseudonymization and throws PayrollPromptLeakError on malformed aliases or leaked forbidden names', async () => {
    await expect(
      summarizePayslipDeliveryReadiness({
        language: 'vi',
        month: '2026-11',
        runStatus: 'approved',
        totalEligible: 1,
        readyToSend: 1,
        queued: 0,
        sent: 0,
        failed: 0,
        skippedNoEmail: 0,
        rows: [{ alias: 'Nguyễn Văn An', status: 'ready', errorCode: null }],
      }),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);

    await expect(
      summarizePayslipDeliveryReadiness(
        {
          language: 'vi',
          month: '2026-11',
          runStatus: 'approved',
          totalEligible: 1,
          readyToSend: 0,
          queued: 0,
          sent: 0,
          failed: 1,
          skippedNoEmail: 0,
          rows: [{ alias: 'P1', status: 'failed', errorCode: 'Nguyễn Văn An leaked' }],
        },
        { forbidden: ['Nguyễn Văn An'] },
      ),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);
  });

  it('returns deterministic fallbacks for no_data, locked, off, budget, busy, and failed states', async () => {
    const base = {
      language: 'vi' as const,
      month: '2026-11',
      runStatus: 'approved',
      totalEligible: 2,
      readyToSend: 1,
      queued: 0,
      sent: 1,
      failed: 0,
      skippedNoEmail: 0,
      rows: [
        { alias: 'P1', status: 'sent' as const, errorCode: null },
        { alias: 'P2', status: 'ready' as const, errorCode: null },
      ],
    };

    const noData = await summarizePayslipDeliveryReadiness({ ...base, totalEligible: 0, readyToSend: 0, sent: 0, rows: [] });
    expect(noData.aiState).toBe('no_data');
    expect(noData.summary).toBe(buildDeterministicPayslipDeliverySummary({ ...base, totalEligible: 0, readyToSend: 0, sent: 0, rows: [] }));

    const locked = await summarizePayslipDeliveryReadiness({ ...base, runStatus: 'draft' });
    expect(locked.aiState).toBe('locked');

    const off = await summarizePayslipDeliveryReadiness(base, { generate: null });
    expect(off.aiState).toBe('off');
    expect(off.summary).toBe(off.deterministicSummary);

    const budget = await summarizePayslipDeliveryReadiness(base, {
      generate: async () => {
        throw new AiBudgetExhaustedError('module', 'monthly');
      },
    });
    expect(budget.aiState).toBe('budget');
    expect(budget.summary).toBe(budget.deterministicSummary);

    const busy = await summarizePayslipDeliveryReadiness(base, {
      generate: async () => {
        throw Object.assign(new Error('429'), { status: 429 });
      },
    });
    expect(busy.aiState).toBe('busy');

    const refusedLeakOut = await summarizePayslipDeliveryReadiness(base, {
      forbidden: ['Nguyễn Văn An'],
      generate: async () => ({
        output: { summary: 'Nhân viên Nguyễn Văn An đã nhận phiếu lương kỳ 2026-11.' },
      }),
    });
    expect(refusedLeakOut.aiState).toBe('failed');
    expect(refusedLeakOut.summary).toBe(refusedLeakOut.deterministicSummary);

    const refusedInventedNumber = await summarizePayslipDeliveryReadiness(base, {
      generate: async () => ({
        output: { summary: 'Kỳ 2026-11 chi trả 15000000 đồng cho 2 nhân sự.' },
      }),
    });
    expect(refusedInventedNumber.aiState).toBe('failed');

    const refusedUnknownAlias = await summarizePayslipDeliveryReadiness(base, {
      generate: async () => ({
        output: { summary: 'Kỳ 2026-11 có nhân sự P99 cần kiểm tra lại.' },
      }),
    });
    expect(refusedUnknownAlias.aiState).toBe('failed');

    const refusedInvisible = await summarizePayslipDeliveryReadiness(base, {
      generate: async () => ({
        output: { summary: 'Kỳ 2026-11 đã sẵn sàng\u200B để gửi.' },
      }),
    });
    expect(refusedInvisible.aiState).toBe('failed');
  });

  it('meters hr.payslip_delivery_summary through InboxReader and admits/records usage', async () => {
    const admit = vi.fn(async () => 'res-1');
    const record = vi.fn(async () => undefined);
    const meter: AiMeter = { admit, record, release: vi.fn(async () => undefined) };

    const reader = new InboxReader(CONFIG, {
      hrPayslipDeliverySummary: async ({ prompt }) => {
        expect(prompt).toContain('P1: status=sent');
        expect(prompt).not.toContain('Nguyễn Văn An');
        return {
          output: { summary: 'Kỳ 2026-11 có 2 nhân sự: 1 đã gửi (P1) và 1 sẵn sàng gửi (P2).' },
          usage: { inputTokens: 80, outputTokens: 25 },
        };
      },
    });

    const out = await withAiScope({ orgId: 'org-1', meter }, () =>
      reader.hrPayslipDeliverySummary(
        {
          language: 'vi',
          month: '2026-11',
          runStatus: 'approved',
          totalEligible: 2,
          readyToSend: 1,
          queued: 0,
          sent: 1,
          failed: 0,
          skippedNoEmail: 0,
          rows: [
            { alias: 'P1', status: 'sent', errorCode: null },
            { alias: 'P2', status: 'ready', errorCode: null },
          ],
        },
        { forbidden: ['Nguyễn Văn An'] },
      ),
    );
    expect(out.aiState).toBe('used');
    expect(out.summary).toContain('2026-11');
  });
});
