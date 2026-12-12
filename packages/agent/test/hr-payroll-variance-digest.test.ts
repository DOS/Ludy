// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Stage 20 S20-2 Ly payroll variance digest (`hr.payroll_variance_digest`, #8138).
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  askPayrollVarianceDigest,
  buildDeterministicPayrollVarianceDigest,
  metered,
  withAiScope,
  type AiCall,
  type AiMeter,
  type HrPayrollVarianceDigestInput,
} from '../src/index.ts';

const SAMPLE_INPUT: HrPayrollVarianceDigestInput = {
  language: 'vi',
  source: {
    currentRun: { month: '2026-03', status: 'draft' },
    baselineRun: { month: '2026-02', status: 'approved' },
    totals: {
      gross: { current: '68000000', baseline: '60000000', deltaAmount: '8000000', deltaPercent: '13.3' },
      net: { current: '59000000', baseline: '52000000', deltaAmount: '7000000', deltaPercent: '13.5' },
      employerCost: { current: '82000000', baseline: '73000000', deltaAmount: '9000000', deltaPercent: '12.3' },
      employeeInsurance: { current: '6300000', baseline: '6000000', deltaAmount: '300000', deltaPercent: '5.0' },
      pit: { current: '2700000', baseline: '2000000', deltaAmount: '700000', deltaPercent: '35.0' },
    },
    headcount: {
      current: 4,
      baseline: 3,
      joiners: 1,
      leavers: 0,
      unchanged: 1,
      flaggedCount: 2,
    },
    departments: [
      {
        alias: 'D1',
        headcountCurrent: 2,
        headcountBaseline: 1,
        currentNet: '35000000',
        baselineNet: '28000000',
        deltaNet: '7000000',
        deltaPercent: '25.0',
      },
    ],
    movers: [
      {
        alias: 'E1',
        departmentAlias: 'D1',
        currentGross: '25000000',
        baselineGross: '18000000',
        deltaGross: '7000000',
        currentNet: '21500000',
        baselineNet: '15800000',
        deltaNet: '5700000',
        deltaPercent: '36.1',
        currentEmployerCost: '29500000',
        baselineEmployerCost: '21800000',
        deltaEmployerCost: '7700000',
        componentDeltas: {
          baseWage: '5000000',
          allowances: '0',
          overtimeAndNight: '0',
          bonusAndRetro: '2000000',
          leaveAndBhxhReduction: '0',
          pitAndInsurance: '1300000',
          deductionsAndAdvance: '0',
        },
        reasons: ['base_wage_change', 'bonus_or_retro', 'net_jump_over_20pct'],
      },
      {
        alias: 'E2',
        departmentAlias: null,
        currentGross: '15000000',
        baselineGross: '0',
        deltaGross: '15000000',
        currentNet: '13000000',
        baselineNet: '0',
        deltaNet: '13000000',
        deltaPercent: null,
        currentEmployerCost: '18000000',
        baselineEmployerCost: '0',
        deltaEmployerCost: '18000000',
        componentDeltas: {
          baseWage: '15000000',
          allowances: '0',
          overtimeAndNight: '0',
          bonusAndRetro: '0',
          leaveAndBhxhReduction: '0',
          pitAndInsurance: '2000000',
          deductionsAndAdvance: '0',
        },
        reasons: ['new_hire'],
      },
    ],
    totalMoverCount: 2,
    truncated: false,
  },
};

describe('HR Stage 20 S20-2 Ly payroll variance digest (hr.payroll_variance_digest, #8138)', () => {
  it('registers hr.payroll_variance_digest under hr meter and builds deterministic briefs in vi and en without em/en dashes', () => {
    expect(AI_FEATURES['hr.payroll_variance_digest']).toBe('hr');

    const viBrief = buildDeterministicPayrollVarianceDigest(SAMPLE_INPUT);
    expect(viBrief.usedAi).toBe(false);
    expect(viBrief.summary).toContain('7.000.000 đồng');
    expect(viBrief.summary).toContain('8.000.000 đồng');
    expect(viBrief.summary).toContain('1 mới');
    expect(viBrief.summary).toContain('0 nghỉ');
    expect(viBrief.summary).not.toMatch(/[\u2013\u2014]/);
    expect(viBrief.highlights.some((h) => h.includes('D1'))).toBe(true);
    expect(viBrief.highlights.some((h) => h.includes('E1'))).toBe(true);
    expect(viBrief.nextActions.length).toBeGreaterThan(0);

    const enBrief = buildDeterministicPayrollVarianceDigest({ ...SAMPLE_INPUT, language: 'en' });
    expect(enBrief.usedAi).toBe(false);
    expect(enBrief.summary).toContain('7,000,000 VND');
    expect(enBrief.summary).toContain('8,000,000 VND');
    expect(enBrief.summary).toContain('1 joiner(s)');
    expect(enBrief.summary).not.toMatch(/[\u2013\u2014]/);
    expect(enBrief.highlights.some((h) => h.includes('D1'))).toBe(true);
    expect(enBrief.highlights.some((h) => h.includes('E1'))).toBe(true);
    expect(enBrief.nextActions.length).toBeGreaterThan(0);

    const noBaselineBrief = buildDeterministicPayrollVarianceDigest({
      language: 'vi',
      source: {
        ...SAMPLE_INPUT.source,
        baselineRun: null,
        departments: [],
        movers: [],
      },
    });
    expect(noBaselineBrief.usedAi).toBe(false);
    expect(noBaselineBrief.summary).toContain('chưa có kỳ đối chiếu trước đó');
    expect(noBaselineBrief.summary).not.toMatch(/[\u2013\u2014]/);
    expect(noBaselineBrief.nextActions.length).toBeGreaterThan(0);
  });

  it('rejects real names, invented aliases, ungrounded figures, C/P aliases, and auto-approve claims', async () => {
    const ok = await askPayrollVarianceDigest(SAMPLE_INPUT, {
      forbidden: ['Nguyễn Văn An', 'Phòng Kinh doanh', '0901234567'],
      generate: async () => ({
        output: {
          summary:
            'Kỳ 2026-03 so với 2026-02 có tổng thực nhận tăng 7.000.000 đồng (+13,5%) và tổng thu nhập tăng 8.000.000 đồng (+13,3%).',
          highlights: [
            'D1 tăng thực nhận +7.000.000 đồng (+25,0%) với 2 nhân sự.',
            'E1 (D1) tăng thực nhận +5.700.000 đồng (+36,1%) do đổi lương cơ bản và thưởng.',
          ],
          nextActions: [
            'Nhân sự và chủ doanh nghiệp kiểm tra biến động của E1 và E2 trước khi phê duyệt kỳ lương.',
          ],
        },
        usage: { inputTokens: 120, outputTokens: 54 },
      }),
    });
    expect(ok.status).toBe('used');
    expect(ok.ai).toEqual({ ok: true, reason: 'ok' });
    expect(ok.usedAi).toBe(true);
    expect(ok.highlights).toHaveLength(2);
    expect(ok.nextActions).toHaveLength(1);

    const nameLeak = await askPayrollVarianceDigest(SAMPLE_INPUT, {
      forbidden: ['Nguyễn Văn An'],
      generate: async () => ({
        output: {
          summary: 'Nhân viên Nguyễn Văn An có mức thực nhận tăng 5.700.000 đồng.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(nameLeak.status).toBe('error');
    expect(nameLeak.ai).toEqual({ ok: false, reason: 'refused' });
    expect(nameLeak.usedAi).toBe(false);

    const deptLeak = await askPayrollVarianceDigest(SAMPLE_INPUT, {
      forbidden: ['Phòng Kinh doanh'],
      generate: async () => ({
        output: {
          summary: 'Phòng Kinh doanh tăng thực nhận 7.000.000 đồng.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(deptLeak.status).toBe('error');
    expect(deptLeak.ai).toEqual({ ok: false, reason: 'refused' });

    const inventedE = await askPayrollVarianceDigest(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'E99 có mức thực nhận tăng đáng kể.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(inventedE.status).toBe('error');
    expect(inventedE.ai).toEqual({ ok: false, reason: 'refused' });

    const inventedD = await askPayrollVarianceDigest(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'D9 có chi phí tăng cao.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(inventedD.status).toBe('error');
    expect(inventedD.ai).toEqual({ ok: false, reason: 'refused' });

    const ungroundedFigure = await askPayrollVarianceDigest(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'Tổng thực nhận kỳ 2026-03 tăng 999.000.000 đồng.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(ungroundedFigure.status).toBe('error');
    expect(ungroundedFigure.ai).toEqual({ ok: false, reason: 'refused' });

    const autoApprove = await askPayrollVarianceDigest(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'Hệ thống đã tự động duyệt bảng lương kỳ 2026-03 và chuyển khoản cho E1.',
          highlights: [],
          nextActions: [],
        },
      }),
    });
    expect(autoApprove.status).toBe('error');
    expect(autoApprove.ai).toEqual({ ok: false, reason: 'refused' });
  });

  it('throws PayrollPromptLeakError before model call if raw PII or extra properties enter source', async () => {
    let called = false;
    const guardProbe = async () => {
      called = true;
      return { output: { summary: 'E1 ok', highlights: [], nextActions: [] } };
    };

    for (const badAlias of ['Nguyễn Văn An', 'an@example.invalid', '0901234567']) {
      await expect(
        askPayrollVarianceDigest(
          {
            ...SAMPLE_INPUT,
            source: {
              ...SAMPLE_INPUT.source,
              movers: [{ ...SAMPLE_INPUT.source.movers[0]!, alias: badAlias }],
            },
          },
          { forbidden: [badAlias], generate: guardProbe },
        ),
      ).rejects.toBeInstanceOf(PayrollPromptLeakError);
    }

    for (const extraProp of [
      { employeeName: 'Nguyễn Văn An' },
      { employeeCode: 'NV-0001' },
      { departmentName: 'Kinh doanh' },
      { bankAccount: '19001234567890' },
      { note: 'Ghi chú nội bộ' },
    ]) {
      await expect(
        askPayrollVarianceDigest(
          {
            ...SAMPLE_INPUT,
            source: {
              ...SAMPLE_INPUT.source,
              movers: [
                {
                  ...SAMPLE_INPUT.source.movers[0]!,
                  ...extraProp,
                } as unknown as HrPayrollVarianceDigestInput['source']['movers'][number],
              ],
            },
          },
          { generate: guardProbe },
        ),
      ).rejects.toBeInstanceOf(PayrollPromptLeakError);
    }

    expect(called).toBe(false);
  });

  it('meters AI calls under hr.payroll_variance_digest and maps off/over_budget cleanly', async () => {
    const recorded: AiCall[] = [];
    const meter: AiMeter = {
      admit: async () => {},
      record: async (call) => {
        recorded.push(call);
      },
    };

    const meteredOut = await withAiScope({ orgId: 'org-1', meter }, () =>
      askPayrollVarianceDigest(SAMPLE_INPUT, {
        forbidden: ['Nguyễn Văn An', 'Kinh doanh'],
        generate: async ({ system, prompt }) =>
          metered('hr.payroll_variance_digest', async () => {
            expect(system).toContain('D1..Dn');
            expect(system).toContain('E1..En');
            expect(prompt).toContain('D1 | hcBaseline=1');
            expect(prompt).toContain('E1 | dept=D1');
            expect(prompt).not.toContain('Nguyễn Văn An');
            expect(prompt).not.toContain('Kinh doanh');
            return {
              output: {
                summary: 'Kỳ 2026-03 so với 2026-02 có tổng thực nhận tăng 7.000.000 đồng.',
                highlights: ['E1 (D1) tăng thực nhận +5.700.000 đồng.'],
                nextActions: ['Kiểm tra biến động E1 trước khi duyệt kỳ lương.'],
              },
              usage: { inputTokens: 110, outputTokens: 48 },
            };
          }),
      }),
    );
    expect(meteredOut.status).toBe('used');
    expect(meteredOut.usedAi).toBe(true);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ feature: 'hr.payroll_variance_digest', module: 'hr' });

    const offOut = await askPayrollVarianceDigest(SAMPLE_INPUT, {
      aiEnabled: false,
      generate: async () => {
        throw new Error('must not call model when aiEnabled is false');
      },
    });
    expect(offOut.status).toBe('off');
    expect(offOut.usedAi).toBe(false);
    expect(offOut.deterministic.summary).toContain('7.000.000 đồng');

    const overBudgetOut = await askPayrollVarianceDigest(SAMPLE_INPUT, {
      generate: async () => {
        throw new AiBudgetExhaustedError('module', 'monthly');
      },
    });
    expect(overBudgetOut.status).toBe('over_budget');
    expect(overBudgetOut.usedAi).toBe(false);
    expect(overBudgetOut.deterministic.summary).toContain('7.000.000 đồng');
  });
});
