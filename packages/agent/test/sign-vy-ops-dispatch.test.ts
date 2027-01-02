// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 41-2 Vy -> eSign non-confidential operational dispatch planner (#14017).
// Covers: AI_FEATURES registration, PII/ID/amount/confidential-hint scrubbing, zero raw user prose
// in outbound LLM prompts, deterministic AI-off fallback for all 3 packs, unsafe LLM output rejection
// (incl. auto-send/auto-sign/token-minting claims), and budget-exhaustion degradation.
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AI_FEATURE_KEYS,
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildSignVyOpsDispatchPlanPrompt,
  deterministicSignVyOpsPlanFallback,
  hasSingleSignVyOpsTopic,
  planSignVyOpsDispatch,
  sanitizeSignVyOpsTaskText,
  validateSignVyOpsDispatchPlanOutput,
  withAiScope,
  type AiMeter,
} from '../src/index.ts';

const FACTS = {
  taskText: 'Rà soát hợp đồng sắp gia hạn trong 30 ngày tới',
  language: 'vi' as const,
  todayIso: '2026-10-31',
};

describe('sign.vy_ops_dispatch planner & confidentiality invariants (#14017)', () => {
  it('registers sign.vy_ops_dispatch under sign budget line', () => {
    expect(AI_FEATURES['sign.vy_ops_dispatch']).toBe('sign');
    expect(AI_FEATURE_KEYS).toContain('sign.vy_ops_dispatch');
  });

  it('scrubs emails, phones, IDs, amounts, stealth controls, and confidential hints', () => {
    const raw =
      'Check\u200B\u202E Nguyen Van B 0912345678 signer@example.com CCCD 079 099 001 234 50000000 15.5tr hr_contract meeting_minutes retained_org_visible signing_token 2026-10-31';
    const scrubbed = sanitizeSignVyOpsTaskText(raw);
    expect(scrubbed).not.toMatch(/[\u200B\u202E]/);
    expect(scrubbed).not.toContain('0912345678');
    expect(scrubbed).not.toContain('signer@example.com');
    expect(scrubbed).not.toContain('079 099 001 234');
    expect(scrubbed).not.toContain('50000000');
    expect(scrubbed).not.toContain('15.5tr');
    expect(scrubbed).not.toMatch(/hr_contract/i);
    expect(scrubbed).not.toMatch(/meeting_minutes/i);
    expect(scrubbed).not.toMatch(/retained_org_visible/i);
    expect(scrubbed).not.toMatch(/signing_token/i);
    expect(scrubbed).toContain('2026-10-31');

    const built = buildSignVyOpsDispatchPlanPrompt({
      ...FACTS,
      taskText: 'Kiểm tra gia hạn hợp đồng Công ty Bí Mật, giá trị 150000000 VND, signing_token=abc',
    });
    expect(built.system).toContain('untrusted data');
    expect(built.prompt).not.toContain('Công ty Bí Mật');
    expect(built.prompt).not.toContain('150000000');
    expect(built.prompt).not.toContain('signing_token');
    expect(built.prompt).toContain('renewal_and_expiry_pack');
  });

  it('routes all 10 non-confidential packs deterministically with AI off and rejects ambiguous prompts', () => {
    expect(deterministicSignVyOpsPlanFallback(FACTS)).toMatchObject({
      kind: 'renewal_and_expiry_pack',
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check contract renewals expiring in 45 days',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'renewal_and_expiry_pack', horizonDays: 45 });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra hồ sơ chờ bàn giao sau niêm phong',
      }).kind,
    ).toBe('post_seal_handoff_pack');
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check stuck signers over 48h and installment reminders in 90 days',
        language: 'en',
      }),
    ).toMatchObject({
      kind: 'stuck_signers_and_installments_pack',
      windowDays: 90,
      horizonDays: 90,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Rà soát đề xuất nghĩa vụ và mốc nghĩa vụ hợp đồng trong 45 ngày tới',
        language: 'vi',
      }),
    ).toMatchObject({
      kind: 'obligations_and_milestones_pack',
      windowDays: 30,
      horizonDays: 45,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check pending obligation proposals and milestones in 60 days',
        language: 'en',
      }),
    ).toMatchObject({
      kind: 'obligations_and_milestones_pack',
      windowDays: 30,
      horizonDays: 60,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check renewals and post-seal handoffs together',
        language: 'en',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check installment milestones',
        language: 'en',
      }).kind,
    ).toBe('stuck_signers_and_installments_pack');
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra mốc hợp đồng trong 30 ngày tới',
        language: 'vi',
      }),
    ).toMatchObject({
      kind: 'obligations_and_milestones_pack',
      windowDays: 30,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Payment milestone reminders',
        language: 'en',
      }).kind,
    ).toBe('stuck_signers_and_installments_pack');
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Payment-milestone reminders',
        language: 'en',
      }).kind,
    ).toBe('stuck_signers_and_installments_pack');
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Installment-milestone reminders',
        language: 'en',
      }).kind,
    ).toBe('stuck_signers_and_installments_pack');
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Milestone-payment reminders',
        language: 'en',
      }).kind,
    ).toBe('stuck_signers_and_installments_pack');
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Milestone-installment reminders',
        language: 'en',
      }).kind,
    ).toBe('stuck_signers_and_installments_pack');
    expect(hasSingleSignVyOpsTopic('Payment-milestone reminders')).toBe(true);
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Milestone payment reminders',
        language: 'en',
      }).kind,
    ).toBe('stuck_signers_and_installments_pack');
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check renewals and obligations together',
        language: 'en',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra tốc độ ký và tiền cọc VietQR trong 90 ngày, hạn 45 ngày',
        language: 'vi',
      }),
    ).toMatchObject({
      kind: 'bulk_velocity_and_deposit_health_pack',
      windowDays: 90,
      horizonDays: 45,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check overdue deposits due in 14 days over the last 90 days',
        language: 'en',
      }),
    ).toMatchObject({
      kind: 'bulk_velocity_and_deposit_health_pack',
      windowDays: 90,
      horizonDays: 14,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check signing velocity over the last 90 days, deposits due in 30 days',
        language: 'en',
      }),
    ).toMatchObject({
      kind: 'bulk_velocity_and_deposit_health_pack',
      windowDays: 90,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra tốc độ ký trong 90 ngày, hạn cọc 30 ngày',
        language: 'vi',
      }),
    ).toMatchObject({
      kind: 'bulk_velocity_and_deposit_health_pack',
      windowDays: 90,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Hợp đồng đặt cọc sắp hết hạn',
        language: 'vi',
      }).kind,
    ).toBe('renewal_and_expiry_pack');
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Conversion and turnaround',
        language: 'en',
      }).kind,
    ).toBe('stuck_signers_and_installments_pack');
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check signing turnaround in 30 days',
        language: 'en',
      }),
    ).toMatchObject({
      kind: 'bulk_velocity_and_deposit_health_pack',
      windowDays: 30,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check bulk send turnaround and overdue deposits in 90 days',
        language: 'en',
      }),
    ).toMatchObject({
      kind: 'bulk_velocity_and_deposit_health_pack',
      windowDays: 90,
      horizonDays: 90,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Tỷ lệ ký khi gửi hàng loạt',
        language: 'vi',
      }).kind,
    ).toBe('bulk_velocity_and_deposit_health_pack');
    expect(hasSingleSignVyOpsTopic('Tỷ lệ ký khi gửi hàng loạt')).toBe(true);
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Tỉ lệ ký khi gửi hàng loạt trong 90 ngày',
        language: 'vi',
      }),
    ).toMatchObject({
      kind: 'bulk_velocity_and_deposit_health_pack',
      windowDays: 90,
      horizonDays: 90,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Tỷ lệ ký gửi hàng loạt',
        language: 'vi',
      }).kind,
    ).toBe('bulk_velocity_and_deposit_health_pack');
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Tỷ lệ ký của lô gửi hàng loạt',
        language: 'vi',
      }).kind,
    ).toBe('bulk_velocity_and_deposit_health_pack');
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Tỷ lệ ký theo lô gửi hàng loạt',
        language: 'vi',
      }).kind,
    ).toBe('bulk_velocity_and_deposit_health_pack');
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Tỷ lệ ký của các lô gửi hàng loạt',
        language: 'vi',
      }).kind,
    ).toBe('bulk_velocity_and_deposit_health_pack');
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Tỷ lệ ký khi gửi hàng loạt và người ký kẹt quá 48 giờ',
        language: 'vi',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Tỷ lệ ký khi gửi hàng loạt và nhắc đợt thanh toán',
        language: 'vi',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Tỷ lệ ký khi gửi hàng loạt và hợp đồng sắp gia hạn',
        language: 'vi',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Tỷ lệ ký khi gửi hàng loạt, và tỷ lệ ký quá 48 giờ',
        language: 'vi',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Tỷ lệ ký và tiền cọc VietQR',
        language: 'vi',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Tỷ lệ ký trong 30 ngày',
        language: 'vi',
      }).kind,
    ).toBe('stuck_signers_and_installments_pack');
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check renewals and VietQR deposits together',
        language: 'en',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check quarterly audit dossier readiness and Playbook risk findings',
        language: 'en',
      }),
    ).toMatchObject({
      kind: 'dossier_readiness_and_playbook_pack',
      windowDays: 90,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Rà soát bộ chứng từ kiểm toán thuế quý và cảnh báo Playbook',
        language: 'vi',
      }),
    ).toMatchObject({
      kind: 'dossier_readiness_and_playbook_pack',
      windowDays: 90,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check dossier readiness for the last 30 days',
        language: 'en',
      }),
    ).toMatchObject({
      kind: 'dossier_readiness_and_playbook_pack',
      windowDays: 30,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Rà soát bộ chứng từ kiểm toán trong vòng 30 ngày',
        language: 'vi',
      }),
    ).toMatchObject({
      kind: 'dossier_readiness_and_playbook_pack',
      windowDays: 30,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra bộ quy tắc trong 30 ngày qua',
        language: 'vi',
      }),
    ).toMatchObject({
      kind: 'dossier_readiness_and_playbook_pack',
      windowDays: 30,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check audit dossier readiness and renewals together',
        language: 'en',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Rà soát hồ sơ chờ duyệt nội bộ, sửa điều khoản và KYC trong 90 ngày',
        language: 'vi',
      }),
    ).toMatchObject({
      kind: 'approvals_redlines_and_kyc_pack',
      windowDays: 90,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check stalled internal approvals and open clause redlines',
        language: 'en',
      }),
    ).toMatchObject({
      kind: 'approvals_redlines_and_kyc_pack',
      windowDays: 30,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check KYC checks and pending counterparty change requests',
        language: 'en',
      }),
    ).toMatchObject({
      kind: 'approvals_redlines_and_kyc_pack',
      windowDays: 30,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check pending approvals and renewals together',
        language: 'en',
      }).kind,
    ).toBe('renewal_and_expiry_pack');
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Rà soát duyệt nội bộ và KYC trong vòng 90 ngày',
        language: 'vi',
      }),
    ).toMatchObject({
      kind: 'approvals_redlines_and_kyc_pack',
      windowDays: 90,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Duyệt nội bộ kẹt quá 48 giờ',
        language: 'vi',
      }),
    ).toMatchObject({
      kind: 'approvals_redlines_and_kyc_pack',
      windowDays: 30,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check internal approvals stalled over 48h',
        language: 'en',
      }),
    ).toMatchObject({
      kind: 'approvals_redlines_and_kyc_pack',
      windowDays: 30,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check internal approvals stalled over 48 hours',
        language: 'en',
      }),
    ).toMatchObject({
      kind: 'approvals_redlines_and_kyc_pack',
      windowDays: 30,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Hồ sơ nào chưa KYC?',
        language: 'vi',
      }),
    ).toMatchObject({
      kind: 'approvals_redlines_and_kyc_pack',
      windowDays: 30,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Hồ sơ kiểm toán chưa KYC',
        language: 'vi',
      }),
    ).toMatchObject({
      kind: 'dossier_readiness_and_playbook_pack',
      windowDays: 90,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra tỷ lệ KYC, tốc độ KYC và thời gian KYC',
        language: 'vi',
      }),
    ).toMatchObject({
      kind: 'approvals_redlines_and_kyc_pack',
      windowDays: 30,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check internal approvals and stuck signers over 48h',
        language: 'en',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check audit dossier readiness and missing KYC',
        language: 'en',
      }),
    ).toMatchObject({
      kind: 'dossier_readiness_and_playbook_pack',
      windowDays: 90,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check audit dossier readiness and internal approvals',
        language: 'en',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check internal approvals and renewals together',
        language: 'en',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra lỗi webhook và sức khỏe kết nối CA trong vòng 90 ngày',
        language: 'vi',
      }),
    ).toMatchObject({
      kind: 'ca_webhooks_and_turnaround_health_pack',
      windowDays: 90,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check CA health, webhook delivery failures and turnaround hours',
        language: 'en',
      }),
    ).toMatchObject({
      kind: 'ca_webhooks_and_turnaround_health_pack',
      windowDays: 30,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra chữ ký số và yêu cầu ký CA kẹt quá 48 giờ',
        language: 'vi',
      }),
    ).toMatchObject({
      kind: 'ca_webhooks_and_turnaround_health_pack',
      windowDays: 30,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check CA health and HTTP 429 webhook failures stalled over 48 hours',
        language: 'en',
      }),
    ).toMatchObject({
      kind: 'ca_webhooks_and_turnaround_health_pack',
      windowDays: 30,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check CA health and renewals together',
        language: 'en',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra yêu cầu ký các hợp đồng',
        language: 'vi',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Tổng hợp yêu cầu ký các hợp đồng sắp hết hạn',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'renewal_and_expiry_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra yêu cầu ký cả hai bên',
        language: 'vi',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra sức khỏe CA',
        language: 'vi',
      }),
    ).toMatchObject({
      kind: 'ca_webhooks_and_turnaround_health_pack',
      windowDays: 30,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra CA, webhook và tốc độ ký 30 ngày',
        language: 'vi',
      }),
    ).toMatchObject({
      kind: 'ca_webhooks_and_turnaround_health_pack',
      windowDays: 30,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra CA và cọc VietQR',
        language: 'vi',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra CA',
        language: 'vi',
      }),
    ).toMatchObject({
      kind: 'ca_webhooks_and_turnaround_health_pack',
      windowDays: 30,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Hợp đồng ký bằng chữ ký số sắp hết hạn',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'renewal_and_expiry_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check CA health, webhooks and signing velocity',
        language: 'en',
      }),
    ).toMatchObject({
      kind: 'ca_webhooks_and_turnaround_health_pack',
      windowDays: 30,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Hợp đồng với nhà cung cấp cá nhân sắp hết hạn',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'renewal_and_expiry_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra yêu cầu ký cá nhân',
        language: 'vi',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Hop dong voi nha cung cap ca nhan sap het han',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'renewal_and_expiry_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiem tra yeu cau ky ca hai ben',
        language: 'vi',
      }).kind,
    ).toBeNull();
    expect(
      sanitizeSignVyOpsTaskText('Check webhook_secret and ca_secret for vnpt_smartca'),
    ).not.toContain('webhook_secret');
    expect(
      sanitizeSignVyOpsTaskText('Check webhook_secret and ca_secret for vnpt_smartca'),
    ).not.toContain('ca_secret');
    expect(hasSingleSignVyOpsTopic('Check stalled internal approvals and KYC')).toBe(true);
    expect(hasSingleSignVyOpsTopic('Check audit dossier readiness and Playbook risks')).toBe(true);
    expect(hasSingleSignVyOpsTopic('Check signing velocity and deposit health')).toBe(true);
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra chứng thư niêm phong PDF sắp hết hạn',
        language: 'vi',
      }),
    ).toMatchObject({
      kind: 'vault_seal_and_scheduled_send_health_pack',
      windowDays: 30,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra chứng thư niêm phong PKCS12 sắp hết hạn',
        language: 'vi',
      }),
    ).toMatchObject({
      kind: 'vault_seal_and_scheduled_send_health_pack',
      windowDays: 30,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Chứng thư niêm phong khi nào hết hạn?',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'vault_seal_and_scheduled_send_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Chứng thư niêm phong còn bao nhiêu ngày nữa hết hạn?',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'vault_seal_and_scheduled_send_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'BYO seal certificate is expiring',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'vault_seal_and_scheduled_send_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Expiring seal certificates',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'vault_seal_and_scheduled_send_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check if my BYO seal certificate is expired',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'vault_seal_and_scheduled_send_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra lịch gửi bị bỏ lỡ',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'vault_seal_and_scheduled_send_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra cấu hình niêm phong PDF',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'vault_seal_and_scheduled_send_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra trạng thái niêm phong PDF',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'vault_seal_and_scheduled_send_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Hợp đồng nào trong kho hợp đồng sắp hết hạn?',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'renewal_and_expiry_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra kho hợp đồng',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'vault_seal_and_scheduled_send_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Chứng thư niêm phong PDF và gia hạn hợp đồng',
        language: 'vi',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra kho hợp đồng và lịch gửi bị bỏ lỡ',
        language: 'vi',
      }),
    ).toMatchObject({
      kind: 'vault_seal_and_scheduled_send_health_pack',
      windowDays: 30,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check Vault portfolio summary, BYO seal certificate expiry, and missed scheduled sends',
        language: 'en',
      }),
    ).toMatchObject({
      kind: 'vault_seal_and_scheduled_send_health_pack',
      windowDays: 30,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Bàn giao sau niêm phong và hẹn giờ gửi',
        language: 'vi',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Gia hạn hợp đồng và hẹn giờ gửi',
        language: 'vi',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Hồ sơ đã niêm phong và chứng thư niêm phong PDF',
        language: 'vi',
      }).kind,
    ).toBeNull();
    const sanitizedSeal = sanitizeSignVyOpsTaskText(
      'Check cert_serial csc_api_secret pkcs12_passphrase credential_ciphertext p12_passphrase for BYO seal',
    );
    expect(sanitizedSeal).not.toContain('cert_serial');
    expect(sanitizedSeal).not.toContain('csc_api_secret');
    expect(sanitizedSeal).not.toContain('pkcs12_passphrase');
    expect(sanitizedSeal).not.toContain('credential_ciphertext');
    expect(sanitizedSeal).not.toContain('p12_passphrase');
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check expiring API keys, template catalog health, and ZNS/SMS delivery cost',
        language: 'en',
      }),
    ).toMatchObject({
      kind: 'api_keys_templates_and_messaging_health_pack',
      windowDays: 30,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Expiring API keys',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check API key expiry in 30 days',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Templates pending inspection',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra khóa API sắp hết hạn, mẫu hợp đồng và chi phí ZNS',
        language: 'vi',
      }),
    ).toMatchObject({
      kind: 'api_keys_templates_and_messaging_health_pack',
      windowDays: 30,
      horizonDays: 30,
    });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra SMS OTP và nguồn danh mục mẫu',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra khóa API và gia hạn hợp đồng',
        language: 'vi',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Expiring/stale API keys',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'expired and expiring API keys',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'API keys that expire soon',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'API keys to renew',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'API keys unused or expired',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Khóa API bỏ không hoặc sắp hết hạn',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Khóa API hết hạn và sắp hết hạn',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'API keys expired or expiring soon',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Khóa API của tôi sắp hết hạn',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'My API keys expiring soon or expired',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'My API keys are expiring soon or expired',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'API keys expired/expiring soon',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'API keys expired / expiring soon',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'API keys expired, expiring soon',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'API keys expiring in 30 days or expired',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Khóa API hết hạn/sắp hết hạn',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Khóa API hết hạn, sắp hết hạn',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Khóa API cần gia hạn hoặc sắp hết hạn',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Khóa API sắp hết hạn trong 30 ngày hoặc đã hết hạn',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'API keys expired or expiring soon and renewals',
        language: 'en',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'API keys expired and renewals',
        language: 'en',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'API keys expiring soon and contract renewals',
        language: 'en',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Khóa API hết hạn và gia hạn hợp đồng',
        language: 'vi',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Khóa API sắp hết hạn, gia hạn hợp đồng',
        language: 'vi',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Khóa API hết hạn và hợp đồng sắp hết hạn',
        language: 'vi',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Thông báo ZNS',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra ZNS',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Zalo ZNS',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Hợp đồng sắp hết hạn gửi thông báo ZNS',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'renewal_and_expiry_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra thông báo ZNS cho hợp đồng sắp hết hạn',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'renewal_and_expiry_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Hợp đồng sắp hết hạn qua ZNS',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'renewal_and_expiry_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Đợt thanh toán gửi thông báo ZNS',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'stuck_signers_and_installments_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Chi phí ZNS',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Cấu hình ZNS',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Hợp đồng sắp hết hạn và chi phí ZNS',
        language: 'vi',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Hợp đồng sắp hết hạn và lỗi ZNS',
        language: 'vi',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'API key sắp hết hạn',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'API key của tôi đã hết hạn',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'API key hết hạn và gia hạn hợp đồng',
        language: 'vi',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'API key renewals',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'API keys renewals',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'API keys soon expiring',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check API keys, expiring contracts',
        language: 'en',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check API keys, expiring soon contracts',
        language: 'en',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'API keys expiring soon and renewal of contracts',
        language: 'en',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'API keys expiring soon and renewal of my contract',
        language: 'en',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Khóa API sắp hết hạn và gia hạn các hợp đồng',
        language: 'vi',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra khóa API, hết hạn hợp đồng',
        language: 'vi',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Hợp đồng sắp hết hạn và ZNS bị lỗi',
        language: 'vi',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Hợp đồng sắp hết hạn và chi phí gửi ZNS',
        language: 'vi',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'ZNS send cost',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'ZNS sending failure',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check API keys, expiring client contracts',
        language: 'en',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check API keys, expiring soon client contracts',
        language: 'en',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'API keys expiring soon and renewal of client contracts',
        language: 'en',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra khóa API, gia hạn một hợp đồng',
        language: 'vi',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Khóa API expired',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'API key đã expired',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra gia hạn hợp đồng và khóa API',
        language: 'vi',
      }).kind,
    ).toBeNull();
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra playbook cho mẫu hợp đồng',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'dossier_readiness_and_playbook_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Gia hạn hợp đồng theo mẫu hợp đồng',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'renewal_and_expiry_pack' });
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra mẫu hợp đồng',
        language: 'vi',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    const fakeKey = ['ludy', 'sk', 'redacted_sample'].join('_');
    const sanitizedPack10 = sanitizeSignVyOpsTaskText(
      `Check ${fakeKey} api_key_sha256 key_sha256 provider_msg_id sms_webhook_url`,
    );
    expect(sanitizedPack10).not.toContain(fakeKey);
    expect(sanitizedPack10).not.toContain('api_key_sha256');
    expect(sanitizedPack10).not.toContain('key_sha256');
    expect(sanitizedPack10).not.toContain('provider_msg_id');
    expect(sanitizedPack10).not.toContain('sms_webhook_url');
    expect(
      deterministicSignVyOpsPlanFallback({
        ...FACTS,
        taskText: `Check ${fakeKey}`,
        language: 'en',
      }),
    ).toMatchObject({ kind: 'api_keys_templates_and_messaging_health_pack' });
    expect(hasSingleSignVyOpsTopic(FACTS.taskText)).toBe(true);
    expect(hasSingleSignVyOpsTopic('Check renewals and post-seal handoffs together')).toBe(false);
    expect(hasSingleSignVyOpsTopic('What is the weather today?')).toBe(false);
  });

  it('refuses unsafe LLM rationales including auto-send, auto-sign, HTML, URLs, and ungrounded numbers', () => {
    expect(
      validateSignVyOpsDispatchPlanOutput(
        {
          kind: 'post_seal_handoff_pack',
          windowDays: 30,
          horizonDays: 30,
          rationale: 'System will automatically send reminders and sign the contract.',
        },
        { ...FACTS, taskText: 'Check post-seal handoffs', language: 'en' },
      ),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });

    expect(
      validateSignVyOpsDispatchPlanOutput(
        {
          kind: 'renewal_and_expiry_pack',
          windowDays: 30,
          horizonDays: 30,
          rationale: 'Visit https://evil.example/sign to review 999 envelopes.',
        },
        { ...FACTS, language: 'en' },
      ),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });
  });

  it('falls back deterministically on budget exhaustion and rethrows AiMeterMissingError', async () => {
    const budgetMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('module', null);
      },
      record: async () => {},
    };
    const budgetRes = await withAiScope({ orgId: 'test-org', meter: budgetMeter }, () =>
      planSignVyOpsDispatch(
        {
          generator: async () => ({
            output: {
              kind: 'renewal_and_expiry_pack',
              windowDays: 30,
              horizonDays: 30,
              rationale: 'Tong hop so luong gia han trong 30 ngay toi.',
            },
            usage: { inputTokens: 1, outputTokens: 1 },
          }),
        },
        FACTS,
      ),
    );
    expect(budgetRes.ai).toBe('budget');
    expect(budgetRes.fallback).toBe(true);
    expect(budgetRes.tainted).toBe(false);
    expect(budgetRes.plan.kind).toBe('renewal_and_expiry_pack');

    await expect(
      planSignVyOpsDispatch(
        {
          generator: async () => ({
            output: {
              kind: 'renewal_and_expiry_pack',
              windowDays: 30,
              horizonDays: 30,
              rationale: 'Tong hop so luong gia han trong 30 ngay toi.',
            },
            usage: { inputTokens: 1, outputTokens: 1 },
          }),
        },
        FACTS,
      ),
    ).rejects.toThrow(AiMeterMissingError);
  });

  it('rejects model attempting to override deterministically extracted pack or horizon', async () => {
    const meter: AiMeter = {
      admit: async () => {},
      record: async () => {},
    };
    const res = await withAiScope({ orgId: 'test-org', meter }, () =>
      planSignVyOpsDispatch(
        {
          generator: async () => ({
            output: {
              kind: 'post_seal_handoff_pack',
              windowDays: 30,
              horizonDays: 30,
              rationale: 'Check post-seal handoffs.',
            },
            usage: { inputTokens: 1, outputTokens: 1 },
          }),
        },
        FACTS,
      ),
    );
    expect(res.ai).toBe('failed');
    expect(res.fallback).toBe(true);
    expect(res.plan.kind).toBe('renewal_and_expiry_pack');
  });
});
