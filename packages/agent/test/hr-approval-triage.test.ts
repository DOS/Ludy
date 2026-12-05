// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Stage 12B Ly HR approval hub triage assistant (`hr.approval_triage`, #6671).
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  buildDeterministicApprovalTriage,
  metered,
  summarizeApprovalTriage,
  withAiScope,
  type AiCall,
  type AiMeter,
  type HrApprovalTriageInput,
} from '../src/index.ts';

const SAMPLE_INPUT: HrApprovalTriageInput = {
  language: 'vi',
  todayVn: '2026-12-05',
  cleanGroupCount: 2,
  needsReviewCount: 2,
  mfaExcludedCount: 1,
  items: [
    {
      alias: 'E1',
      kind: 'leave_request',
      subKind: 'annual_leave',
      workDate: '2026-12-08',
      approvalStage: 'l1',
      isBatchEligible: true,
      attentionFlags: [],
    },
    {
      alias: 'E2',
      kind: 'overtime_request',
      subKind: 'weekday',
      workDate: '2026-12-06',
      approvalStage: 'final',
      isBatchEligible: false,
      attentionFlags: ['near_annual_ot_cap'],
    },
    {
      alias: 'E3',
      kind: 'profile_change',
      subKind: 'bank_account',
      workDate: null,
      approvalStage: 'single',
      isBatchEligible: false,
      attentionFlags: ['mfa_bank_excluded'],
    },
  ],
};

describe('HR Stage 12B approval triage assistant (hr.approval_triage, #6671)', () => {
  it('registers hr.approval_triage under hr meter and builds deterministic fallbacks in vi and en', () => {
    expect(AI_FEATURES['hr.approval_triage']).toBe('hr');

    const viOut = buildDeterministicApprovalTriage(SAMPLE_INPUT);
    expect(viOut.summary).toContain('2 đơn vận hành sạch');
    expect(viOut.summary).toContain('1 yêu cầu đổi tài khoản ngân hàng MFA');
    expect(viOut.cleanHighlights.length).toBe(1);
    expect(viOut.reviewHighlights.length).toBe(2);

    const enOut = buildDeterministicApprovalTriage({ ...SAMPLE_INPUT, language: 'en' });
    expect(enOut.summary).toContain('2 clean operational request(s)');
    expect(enOut.summary).toContain('1 MFA bank change excluded');
    expect(enOut.cleanHighlights[0]).toContain('E1');
    expect(enOut.reviewHighlights[0]).toContain('near_annual_ot_cap');
  });

  it('accepts clean pseudonymized E1..En output and refuses real names, auto-approve, or ungrounded figures', async () => {
    const ok = await summarizeApprovalTriage(SAMPLE_INPUT, {
      forbidden: ['Nguyễn Thị Minh Ánh'],
      generate: async () => ({
        output: {
          summary: 'Tính đến 2026-12-05, có 2 đơn vận hành sạch và 2 đơn cần rà soát riêng (1 đơn MFA ngân hàng bị loại khỏi duyệt nhóm).',
          cleanHighlights: ['E1: leave_request (2026-12-08) đủ điều kiện chọn duyệt nhóm.'],
          reviewHighlights: ['E2: overtime_request [near_annual_ot_cap] và E3: profile_change [mfa_bank_excluded] cần kiểm tra riêng.'],
        },
        usage: { inputTokens: 90, outputTokens: 45 },
      }),
    });
    expect(ok.ai).toEqual({ ok: true, reason: 'ok' });
    expect(ok.cleanHighlights.length).toBe(1);

    const leakOut = await summarizeApprovalTriage(SAMPLE_INPUT, {
      forbidden: ['Nguyễn Thị Minh Ánh'],
      generate: async () => ({
        output: {
          summary: 'Nhân viên Nguyễn Thị Minh Ánh có 2 đơn cần duyệt.',
          cleanHighlights: [],
          reviewHighlights: [],
        },
      }),
    });
    expect(leakOut.ai).toEqual({ ok: false, reason: 'refused' });

    const autoApproveOut = await summarizeApprovalTriage(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'Đã tự động duyệt 2 đơn sạch và duyệt hàng loạt tài khoản ngân hàng E3.',
          cleanHighlights: [],
          reviewHighlights: [],
        },
      }),
    });
    expect(autoApproveOut.ai).toEqual({ ok: false, reason: 'refused' });

    const ungroundedOut = await summarizeApprovalTriage(SAMPLE_INPUT, {
      generate: async () => ({
        output: {
          summary: 'Có 99 đơn chờ duyệt với tổng tiền 5000000 đồng.',
          cleanHighlights: [],
          reviewHighlights: [],
        },
      }),
    });
    expect(ungroundedOut.ai).toEqual({ ok: false, reason: 'refused' });

    let capturedPrompt = '';
    const scrubbedOut = await summarizeApprovalTriage(
      {
        ...SAMPLE_INPUT,
        items: [
          {
            alias: 'E1',
            kind: 'leave_request',
            subKind: 'Don cua Nguyễn Thị Minh Ánh',
            workDate: '2026-12-06',
            approvalStage: 'l1',
            isBatchEligible: true,
            attentionFlags: [],
          },
        ],
      },
      {
        forbidden: ['Nguyễn Thị Minh Ánh'],
        generate: async ({ prompt }) => {
          capturedPrompt = prompt;
          return {
            output: {
              summary: 'Tính đến 2026-12-05, có 2 đơn vận hành sạch và 2 đơn cần rà soát riêng.',
              cleanHighlights: [],
              reviewHighlights: [],
            },
          };
        },
      },
    );
    expect(scrubbedOut.ai).toEqual({ ok: true, reason: 'ok' });
    expect(capturedPrompt).not.toContain('Nguyễn Thị Minh Ánh');

    let modelCalled = false;
    await expect(
      summarizeApprovalTriage(
        {
          ...SAMPLE_INPUT,
          items: [
            {
              alias: 'E1',
              kind: 'leave_request',
              subKind: null,
              workDate: 'Nguyễn Thị Minh Ánh',
              approvalStage: 'l1',
              isBatchEligible: true,
              attentionFlags: [],
            },
          ],
        },
        {
          forbidden: ['Nguyễn Thị Minh Ánh'],
          generate: async () => {
            modelCalled = true;
            return {
              output: { summary: 'ok', cleanHighlights: [], reviewHighlights: [] },
            };
          },
        },
      ),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);
    expect(modelCalled).toBe(false);
  });

  it('routes through metered(hr.approval_triage) and surfaces AiBudgetExhaustedError cleanly', async () => {
    const calls: AiCall[] = [];
    const okMeter: AiMeter = {
      admit: async (call) => {
        calls.push(call);
        return 'res-12b';
      },
      record: async () => {},
    };
    const res = await withAiScope({ orgId: 'org-1', meter: okMeter }, () =>
      summarizeApprovalTriage(SAMPLE_INPUT, {
        generate: async () =>
          metered('hr.approval_triage', async () => ({
            output: {
              summary: 'Tính đến 2026-12-05, có 2 đơn vận hành sạch và 2 đơn cần rà soát riêng.',
              cleanHighlights: ['E1: leave_request'],
              reviewHighlights: ['E3: mfa_bank_excluded'],
            },
            usage: { inputTokens: 60, outputTokens: 20 },
          })),
      }),
    );
    expect(res.ai).toEqual({ ok: true, reason: 'ok' });
    expect(calls[0]?.feature).toBe('hr.approval_triage');

    const exhaustedMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('org', '2026-12-31T00:00:00Z');
      },
      record: async () => {},
    };
    const blocked = await withAiScope({ orgId: 'org-1', meter: exhaustedMeter }, () =>
      summarizeApprovalTriage(SAMPLE_INPUT, {
        generate: async () =>
          metered('hr.approval_triage', async () => ({
            output: { summary: 'unreachable', cleanHighlights: [], reviewHighlights: [] },
            usage: { inputTokens: 0, outputTokens: 0 },
          })),
      }),
    );
    expect(blocked.ai).toEqual({ ok: false, reason: 'budget' });
  });
});
