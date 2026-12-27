// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Stage 10D Ly training & certificate compliance coworker (`hr.certificate_compliance_summary`, #6408).
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  buildDeterministicCertificateCompliance,
  evaluateCertificateComplianceChecks,
  metered,
  summarizeCertificateCompliance,
  withAiScope,
  type AiCall,
  type AiMeter,
  type HrCertificateComplianceInput,
} from '../src/index.ts';

function sampleInput(): HrCertificateComplianceInput {
  return {
    language: 'vi',
    todayVn: '2026-12-04',
    activeEmployees: 12,
    totalValid: 10,
    expiredCount: 1,
    expiring30dCount: 2,
    expiring60dCount: 3,
    categoryBreakdown: [
      { category: 'safety_atld', validCount: 6, expiring30dCount: 1, expiring60dCount: 2, expiredCount: 1 },
      { category: 'fire_pccc', validCount: 4, expiring30dCount: 1, expiring60dCount: 1, expiredCount: 0 },
    ],
    dueItems: [
      {
        alias: 'E1',
        category: 'safety_atld',
        title: 'Chứng chỉ An toàn lao động nhóm 3',
        expiresOn: '2026-12-01',
        daysRemaining: -3,
        state: 'expired',
      },
      {
        alias: 'E2',
        category: 'fire_pccc',
        title: 'Huấn luyện PCCC định kỳ',
        expiresOn: '2026-12-20',
        daysRemaining: 16,
        state: 'expiring_soon',
      },
    ],
  };
}

describe('Stage 10D Ly certificate compliance coworker (#6408)', () => {
  it('registers hr.certificate_compliance_summary under hr meter and builds deterministic fallbacks in vi and en', () => {
    expect(AI_FEATURES['hr.certificate_compliance_summary']).toBe('hr');

    const detVi = buildDeterministicCertificateCompliance(sampleInput(), 'vi');
    expect(detVi.summary).toContain('10');
    expect(detVi.summary).toContain('1 đã quá hạn');
    expect(detVi.checklist.length).toBeGreaterThan(0);

    const detEn = buildDeterministicCertificateCompliance(sampleInput(), 'en');
    expect(detEn.summary).toContain('10 active certificate');
    expect(detEn.summary).toContain('1 expired');
    expect(detEn.checklist.length).toBeGreaterThan(0);

    const detEmpty = buildDeterministicCertificateCompliance(
      { ...sampleInput(), totalValid: 0, expiredCount: 0, expiring30dCount: 0, expiring60dCount: 0, categoryBreakdown: [] },
      'vi',
    );
    expect(detEmpty.summary).toContain('Chưa ghi nhận');
    expect(detEmpty.checklist.length).toBe(2);
  });

  it('scrubs real names in untrusted titles, rejects unredacted leaks via PayrollPromptLeakError, and refuses hallucinated aliases or numbers', async () => {
    let capturedPrompt = '';
    const scrubbedOut = await summarizeCertificateCompliance(
      {
        ...sampleInput(),
        dueItems: [
          {
            alias: 'E1',
            category: 'safety_atld',
            title: 'Chứng chỉ của Nguyễn Văn An',
            expiresOn: '2026-12-01',
            daysRemaining: -3,
            state: 'expired',
          },
        ],
      },
      {
        forbidden: ['Nguyễn Văn An'],
        generate: async ({ prompt }) => {
          capturedPrompt = prompt;
          return {
            output: {
              summary: 'Cần gia hạn 1 chứng chỉ quá hạn của E1.',
              checklist: ['Gia hạn cho E1 trước ngày 2026-12-04.'],
            },
          };
        },
      },
    );
    expect(scrubbedOut.ai).toEqual({ ok: true, reason: 'ok' });
    expect(capturedPrompt).not.toContain('Nguyễn Văn An');

    let called = false;
    await expect(
      summarizeCertificateCompliance(
        {
          ...sampleInput(),
          dueItems: [
            {
              alias: 'Nguyễn Văn An',
              category: 'safety_atld',
              title: 'An toàn lao động nhóm 3',
              expiresOn: '2026-12-01',
              daysRemaining: -3,
              state: 'expired',
            },
          ],
        },
        {
          forbidden: ['Nguyễn Văn An'],
          generate: async () => {
            called = true;
            return {
              output: { summary: 'Cần gia hạn chứng chỉ của E1.', checklist: ['Gia hạn cho E1.'] },
            };
          },
        },
      ),
    ).rejects.toBeInstanceOf(PayrollPromptLeakError);
    expect(called).toBe(false);

    const refusedAlias = await summarizeCertificateCompliance(sampleInput(), {
      generate: async () => ({
        output: { summary: 'Cần gia hạn cho E99 ngay.', checklist: ['Gia hạn cho E99.'] },
      }),
    });
    expect(refusedAlias.ai).toEqual({ ok: false, reason: 'refused' });

    const refusedNumber = await summarizeCertificateCompliance(sampleInput(), {
      generate: async () => ({
        output: { summary: 'Có 999 chứng chỉ quá hạn.', checklist: ['Kiểm tra lại.'] },
      }),
    });
    expect(refusedNumber.ai).toEqual({ ok: false, reason: 'refused' });
  });

  it('routes through metered(hr.certificate_compliance_summary) and surfaces AiBudgetExhaustedError cleanly', async () => {
    const calls: AiCall[] = [];
    const okMeter: AiMeter = {
      admit: async (call) => {
        calls.push(call);
      },
      record: async () => {},
    };

    const okRes = await withAiScope({ orgId: 'org-1', meter: okMeter }, () =>
      summarizeCertificateCompliance(sampleInput(), {
        generate: async () => {
          const r = await metered('hr.certificate_compliance_summary', async () => ({
            output: {
              summary: 'Có 1 chứng chỉ quá hạn và 2 chứng chỉ sắp hết hạn trong 30 ngày.',
              checklist: ['Gia hạn ngay chứng chỉ ATLD-VSLD cho E1 trước khi tiếp tục công việc.'],
            },
            usage: { inputTokens: 120, outputTokens: 45 },
          }));
          return { output: r.output, usage: r.usage };
        },
      }),
    );
    expect(okRes.ai).toEqual({ ok: true, reason: 'ok' });
    expect(calls[0]?.feature).toBe('hr.certificate_compliance_summary');
    expect(calls[0]?.module).toBe('hr');

    const budgetMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('module', 'monthly');
      },
      record: async () => {},
    };
    const budgetRes = await withAiScope({ orgId: 'org-1', meter: budgetMeter }, () =>
      summarizeCertificateCompliance(sampleInput(), {
        generate: async () => {
          const r = await metered('hr.certificate_compliance_summary', async () => ({
            output: { summary: 'unused', checklist: ['unused'] },
            usage: { inputTokens: 10, outputTokens: 10 },
          }));
          return { output: r.output, usage: r.usage };
        },
      }),
    );
    expect(budgetRes.ai).toEqual({ ok: false, reason: 'budget' });
  });

  it('evaluates all 4 deterministic checks, Global categories, and orgTimezone cleanly with AI off', async () => {
    const checksEn = evaluateCertificateComplianceChecks(
      {
        expiring30dCount: 2,
        expiredMandatoryCount: 1,
        missingEvidenceCount: 3,
        singlePointOfFailureCount: 2,
      },
      'en',
    );
    expect(checksEn.map((c) => c.code)).toEqual([
      'cert_expired_mandatory',
      'cert_expiring_30d_cluster',
      'cert_missing_evidence_file',
      'skill_single_point_of_failure',
    ]);
    expect(checksEn[0]).toMatchObject({ severity: 'critical', count: 1 });
    expect(checksEn[1]).toMatchObject({ severity: 'warn', count: 2 });
    expect(checksEn[2]).toMatchObject({ severity: 'warn', count: 3 });
    expect(checksEn[3]).toMatchObject({ severity: 'warn', count: 2 });

    const detGlobal = buildDeterministicCertificateCompliance(
      {
        ...sampleInput(),
        expiredMandatoryCount: 1,
        missingEvidenceCount: 2,
        singlePointOfFailureCount: 1,
        categoryBreakdown: [
          { category: 'data_privacy', validCount: 4, expiring30dCount: 2, expiring60dCount: 2, expiredCount: 1 },
          { category: 'ehs_safety', validCount: 3, expiring30dCount: 0, expiring60dCount: 1, expiredCount: 0 },
        ],
      },
      'en',
    );
    expect(detGlobal.checks).toHaveLength(4);
    expect(detGlobal.checklist.join(' ')).toContain('mandatory');
    expect(detGlobal.checklist.join(' ')).toContain('evidence');
    expect(detGlobal.checklist.join(' ')).toContain('single-point-of-failure');

    const offRes = await summarizeCertificateCompliance(
      {
        ...sampleInput(),
        orgTimezone: 'America/New_York',
        expiredMandatoryCount: 1,
        missingEvidenceCount: 1,
        singlePointOfFailureCount: 1,
      },
      { generate: null },
    );
    expect(offRes.ai).toEqual({ ok: false, reason: 'off' });

    const leaked = await summarizeCertificateCompliance(
      {
        ...sampleInput(),
        orgTimezone: 'UTC',
        dueItems: [
          {
            alias: 'Jane Doe',
            category: 'data_privacy',
            isMandatory: true,
            hasEvidenceFile: false,
            title: 'GDPR Annual Refresher',
            expiresOn: '2026-12-01',
            daysRemaining: -3,
            state: 'expired',
          },
        ],
      },
      {
        forbidden: ['Jane Doe'],
        generate: async () => ({
          output: { summary: 'unused', checklist: ['unused'] },
        }),
      },
    ).catch((err: unknown) => err);
    expect(leaked).toBeInstanceOf(PayrollPromptLeakError);
  });
});
