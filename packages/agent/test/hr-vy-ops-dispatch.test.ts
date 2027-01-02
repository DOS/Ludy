// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 40-4 Vy -> HR PDPL-safe operational dispatch planner (#13968).
// Covers: AI_FEATURES registration, PII/CCCD/salary/hr_contract scrubbing (including bare 7-8 digit
// salaries, decimal/spaced VND amounts, spaced/dashed CCCDs, ISO-date preservation), zero raw user prose
// in outbound LLM prompts, deterministic AI-off fallback for all 4 monthly SME packs,
// unsafe LLM output rejection (incl. auto_approve), and budget-exhaustion degradation.
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AI_FEATURE_KEYS,
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildHrVyOpsDispatchPlanPrompt,
  deterministicHrVyOpsPlanFallback,
  planHrVyOpsDispatch,
  sanitizeHrVyOpsTaskText,
  validateHrVyOpsDispatchPlanOutput,
  withAiScope,
  type AiMeter,
} from '../src/index.ts';

const FACTS = {
  taskText: 'Rà soát điểm chặn chốt lương tháng 2026-10',
  language: 'vi' as const,
  todayIso: '2026-10-31',
  defaultMonth: '2026-10',
};

describe('hr.vy_ops_dispatch planner & PDPL invariants (#13968)', () => {
  it('registers hr.vy_ops_dispatch under hr budget line', () => {
    expect(AI_FEATURES['hr.vy_ops_dispatch']).toBe('hr');
    expect(AI_FEATURE_KEYS).toContain('hr.vy_ops_dispatch');
  });

  it('scrubs emails, phones, spaced/bare CCCDs, bare/spaced/decimal salaries, stealth controls, and hr_contract hints', () => {
    const raw =
      'Check\u200B\u202E Nguyen Van A 0912345678 test@example.com CCCD 079 099 001 234 079-099-001-234 luong 25000000 45 000 000 VND 12.5 triệu 45tr base_wage hr_contract 2026-10-31';
    const scrubbed = sanitizeHrVyOpsTaskText(raw);
    expect(scrubbed).not.toMatch(/[\u200B\u202E]/);
    expect(scrubbed).not.toContain('0912345678');
    expect(scrubbed).not.toContain('test@example.com');
    expect(scrubbed).not.toContain('079 099 001 234');
    expect(scrubbed).not.toContain('079-099-001-234');
    expect(scrubbed).not.toContain('25000000');
    expect(scrubbed).not.toContain('45 000 000');
    expect(scrubbed).not.toContain('12.5');
    expect(scrubbed).not.toContain('45tr');
    expect(scrubbed).not.toMatch(/hr_contract/i);
    expect(scrubbed).not.toMatch(/base_wage/i);
    expect(scrubbed).toContain('2026-10-31');

    // Outbound prompt contains ONLY closed-catalog anonymized signals (never raw employee names or clause prose).
    const built = buildHrVyOpsDispatchPlanPrompt({
      ...FACTS,
      taskText: 'Kiểm tra hợp đồng Nguyễn Văn Bí Mật, lương 45000000, điều khoản bảo mật đặc biệt',
    });
    expect(built.system).toContain('untrusted data');
    expect(built.prompt).not.toContain('Nguyễn Văn Bí Mật');
    expect(built.prompt).not.toContain('45000000');
    expect(built.prompt).not.toContain('điều khoản bảo mật');
    expect(built.prompt).toContain('probation_contract_renewal_pack');
  });

  it('routes all 4 SME packs deterministically when AI is off and rejects ambiguous prompts', () => {
    // "chốt lương" must NOT match /\bot\b/ inside "chot"!
    expect(deterministicHrVyOpsPlanFallback(FACTS).kind).toBe('payroll_close_readiness_pack');
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Rà soát điểm chặn chốt lương tháng này',
      }).kind,
    ).toBe('payroll_close_readiness_pack');
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra thử việc và gia hạn hợp đồng trong 45 ngày tới',
      }),
    ).toMatchObject({ kind: 'probation_contract_renewal_pack', horizonDays: 45 });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check offboarding checklist gaps',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'onboarding_offboarding_gaps_pack', journeyFilter: 'exit' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Triage pending leave and overtime requests',
        language: 'en',
      }).kind,
    ).toBe('attendance_approval_triage_pack');
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check payroll close and leave requests together',
        language: 'en',
      }).kind,
    ).toBeNull();
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Đối chiếu BHXH C12 và sổ cái 334/338x/3335 tháng 2026-11',
      }),
    ).toMatchObject({ kind: 'bhxh_gl_reconcile_pack', month: '2026-11' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check 05/KK-TNCN vs 3335 tie-out and TK1-TS missing IDs for November',
        language: 'en',
        todayIso: '2026-12-15',
        defaultMonth: '2026-12',
      }),
    ).toMatchObject({ kind: 'bhxh_gl_reconcile_pack', month: '2026-11' });
    // 05/QTT-TNCN now routes to Pack #8 pit_annual_reconcile_pack (including when TK 3335 is mentioned).
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra tờ khai 05/QTT-TNCN năm nay',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2026-12' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Đối chiếu 05/QTT-TNCN với TK 3335',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2026-12' });
    // Bare insurance mentions without reconcile intent must not hijack payroll or journey packs.
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra bảng lương tháng 11 đã trừ BHXH chưa',
      }).kind,
    ).toBe('payroll_close_readiness_pack');
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Checklist nhận việc: hồ sơ BHXH',
      }).kind,
    ).toBe('onboarding_offboarding_gaps_pack');
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Đối chiếu bảng lương tháng này với tháng trước',
      }).kind,
    ).toBe('payroll_close_readiness_pack');
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Đối chiếu chấm công cho 141 nhân viên',
      }).kind,
    ).toBe('attendance_approval_triage_pack');
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Chốt lương và đối chiếu BHXH C12 cùng lúc',
      }).kind,
    ).toBeNull();
    // Explicit payroll-to-GL reconcile phrases must NOT collide with PAYROLL_RE.
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Run payroll-to-GL reconcile for 2026-11',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'bhxh_gl_reconcile_pack', month: '2026-11' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Đối chiếu bảng lương với sổ cái tháng 2026-11',
      }),
    ).toMatchObject({ kind: 'bhxh_gl_reconcile_pack', month: '2026-11' });
    // Bare numeric quantities (e.g. 141 employees, room 141) must NOT match account code 141.
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Duyệt đơn nghỉ phép cho 141 nhân viên',
      }).kind,
    ).toBe('attendance_approval_triage_pack');
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check room 141 status',
        language: 'en',
      }).kind,
    ).toBeNull();
    // Verify fallback rationale passes validateHrVyOpsDispatchPlanOutput cleanly.
    const bhxhFallback = deterministicHrVyOpsPlanFallback({
      ...FACTS,
      taskText: 'Đối chiếu BHXH C12 tháng 2026-10',
    });
    expect(
      validateHrVyOpsDispatchPlanOutput(
        {
          kind: bhxhFallback.kind,
          month: bhxhFallback.month,
          baselineMonth: null,
          horizonDays: bhxhFallback.horizonDays,
          journeyFilter: bhxhFallback.journeyFilter,
          rationale: bhxhFallback.rationale,
        },
        FACTS,
      ),
    ).toMatchObject({ kind: 'ok' });

    // Wave 43-3: payroll_variance_review_pack routing and non-regression.
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Rà soát biến động lương tháng 2026-11',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2026-11' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra biến động bảng lương tháng 2026-11',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2026-11' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'So sánh bảng lương tháng 11 với tháng 10',
        todayIso: '2026-12-15',
        defaultMonth: '2026-12',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2026-11' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Rà soát biến động lương tháng này so với tháng trước',
        todayIso: '2026-11-20',
        defaultMonth: '2026-11',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2026-11' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Payroll variance for 2026-11 vs last month',
        language: 'en',
        todayIso: '2026-11-20',
        defaultMonth: '2026-11',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2026-11' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Payroll variance vs last month',
        language: 'en',
        todayIso: '2026-11-20',
        defaultMonth: '2026-11',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2026-11' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Rà soát biến động lương tháng 2026-11 so với tháng 2026-10',
        todayIso: '2026-12-15',
        defaultMonth: '2026-12',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2026-11' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Rà soát biến động lương đối với tháng 10',
        todayIso: '2026-12-15',
        defaultMonth: '2026-12',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2026-10' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'So sánh bảng lương tháng 10 và tháng 11',
        todayIso: '2026-12-15',
        defaultMonth: '2026-12',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2026-11' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'So sánh bảng lương tháng 10 với tháng 11',
        todayIso: '2026-12-15',
        defaultMonth: '2026-12',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2026-11' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Payroll variance October vs November',
        language: 'en',
        todayIso: '2026-12-15',
        defaultMonth: '2026-12',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2026-11' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Rà soát biến động lương tháng 9 so với tháng trước',
        todayIso: '2026-12-15',
        defaultMonth: '2026-12',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2026-09' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Payroll variance for 2026-10 vs last month',
        language: 'en',
        todayIso: '2026-12-15',
        defaultMonth: '2026-12',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2026-10' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'So sánh lương tháng trước với tháng này',
        todayIso: '2026-11-20',
        defaultMonth: '2026-11',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2026-11' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Compare payroll last month vs this month',
        language: 'en',
        todayIso: '2026-11-20',
        defaultMonth: '2026-11',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2026-11' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Payroll variance April vs May',
        language: 'en',
        todayIso: '2026-06-15',
        defaultMonth: '2026-06',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2026-05' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Compare payroll with last month',
        language: 'en',
        todayIso: '2026-11-20',
        defaultMonth: '2026-11',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2026-11' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Compare payroll for October with last month',
        language: 'en',
        todayIso: '2026-12-15',
        defaultMonth: '2026-12',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2026-10' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'So sánh bảng lương với sổ cái TK 334 tháng 2026-11',
      }),
    ).toMatchObject({ kind: 'bhxh_gl_reconcile_pack', month: '2026-11' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Payroll variance May vs April',
        language: 'en',
        todayIso: '2026-06-15',
        defaultMonth: '2026-06',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2026-05' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Payroll variance May vs last month',
        language: 'en',
        todayIso: '2026-06-15',
        defaultMonth: '2026-06',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2026-05' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Payroll variance January 2026 vs December',
        language: 'en',
        todayIso: '2026-12-31',
        defaultMonth: '2026-12',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2026-01' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Payroll variance June 2025 vs May 2025',
        language: 'en',
        todayIso: '2026-06-15',
        defaultMonth: '2026-06',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2025-06' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Payroll variance April 2025 vs May 2025',
        language: 'en',
        todayIso: '2026-06-15',
        defaultMonth: '2026-06',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2025-05' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Payroll variance October vs November 2025',
        language: 'en',
        todayIso: '2026-12-15',
        defaultMonth: '2026-12',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2025-11' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'So sánh bảng lương tháng 10 với tháng 11/2025',
        todayIso: '2026-12-15',
        defaultMonth: '2026-12',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2025-11' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Rà soát biến động lương tháng này so với tháng 10/2026',
        todayIso: '2026-11-20',
        defaultMonth: '2026-11',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2026-11' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Rà soát biến động lương tháng 1 so với tháng 12/2025',
        todayIso: '2026-01-20',
        defaultMonth: '2026-01',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2026-01' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Payroll variance December vs January 2026',
        language: 'en',
        todayIso: '2026-06-15',
        defaultMonth: '2026-06',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2026-01' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Month-over-month variance for 2026-11',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2026-11' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Payroll variance review for November',
        language: 'en',
        todayIso: '2026-12-15',
        defaultMonth: '2026-12',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2026-11' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Compare payroll month over month 2026-11',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2026-11' });
    // Dual-intent prompts stay ambiguous.
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Chốt lương và rà soát biến động lương tháng 2026-11',
      }).kind,
    ).toBeNull();
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Đối chiếu BHXH C12 và biến động lương tháng 2026-11',
      }).kind,
    ).toBeNull();
    const varianceFallback = deterministicHrVyOpsPlanFallback({
      ...FACTS,
      taskText: 'Rà soát biến động lương tháng 2026-10',
    });
    expect(
      validateHrVyOpsDispatchPlanOutput(
        {
          kind: varianceFallback.kind,
          month: varianceFallback.month,
          baselineMonth: null,
          horizonDays: varianceFallback.horizonDays,
          journeyFilter: varianceFallback.journeyFilter,
          rationale: varianceFallback.rationale,
        },
        FACTS,
      ),
    ).toMatchObject({ kind: 'ok' });
  });

  it('extracts Vietnamese and English relative/named months relative to todayIso', () => {
    const decFacts = { ...FACTS, todayIso: '2026-12-15', defaultMonth: '2026-12' };
    expect(deterministicHrVyOpsPlanFallback({ ...decFacts, taskText: 'Chốt lương tháng 11' }).month).toBe('2026-11');
    expect(deterministicHrVyOpsPlanFallback({ ...decFacts, taskText: 'Chốt lương tháng trước' }).month).toBe('2026-11');
    expect(deterministicHrVyOpsPlanFallback({ ...decFacts, taskText: 'Chốt lương tháng này' }).month).toBe('2026-12');
    expect(deterministicHrVyOpsPlanFallback({ ...decFacts, taskText: 'Payroll close November', language: 'en' }).month).toBe('2026-11');
    expect(deterministicHrVyOpsPlanFallback({ ...decFacts, taskText: 'Payroll close last month', language: 'en' }).month).toBe('2026-11');
    expect(deterministicHrVyOpsPlanFallback({ ...decFacts, taskText: 'Payroll close this month', language: 'en' }).month).toBe('2026-12');
    const janFacts = { ...FACTS, todayIso: '2027-01-10', defaultMonth: '2027-01' };
    expect(deterministicHrVyOpsPlanFallback({ ...janFacts, taskText: 'Chốt lương tháng 12' }).month).toBe('2026-12');
    expect(deterministicHrVyOpsPlanFallback({ ...janFacts, taskText: 'Payroll close last month', language: 'en' }).month).toBe('2026-12');

    // Vietnamese accented words following "11" ("trước", "đang") must NOT redact month numbers as money.
    expect(
      deterministicHrVyOpsPlanFallback({ ...decFacts, taskText: 'Rà soát bảng lương tháng 11 trước khi chốt' }).month,
    ).toBe('2026-11');
    expect(
      deterministicHrVyOpsPlanFallback({ ...decFacts, taskText: 'Kiểm tra bảng lương tháng 11 đang xử lý' }).month,
    ).toBe('2026-11');

    // Ambiguous "may" / "máy" / "xưởng may" must NOT match English month May; explicit "in May" / "May 2026" must match.
    expect(deterministicHrVyOpsPlanFallback({ ...decFacts, taskText: 'Chốt lương nhà máy' }).month).toBe('2026-12');
    expect(deterministicHrVyOpsPlanFallback({ ...decFacts, taskText: 'Chốt lương xưởng may' }).month).toBe('2026-12');
    expect(
      deterministicHrVyOpsPlanFallback({ ...decFacts, taskText: 'payroll issues that may block close', language: 'en' }).month,
    ).toBe('2026-12');
    expect(
      deterministicHrVyOpsPlanFallback({ ...decFacts, taskText: 'payroll close in May', language: 'en' }).month,
    ).toBe('2026-05');
    expect(
      deterministicHrVyOpsPlanFallback({ ...decFacts, taskText: 'payroll close May 2026', language: 'en' }).month,
    ).toBe('2026-05');

    // Vietnamese "sếp" (NFC, NFD, or unaccented) must NOT resolve to English "sep" (September) (#14076).
    expect(
      deterministicHrVyOpsPlanFallback({ ...decFacts, taskText: 'Sếp muốn rà soát chốt lương' }),
    ).toMatchObject({ kind: 'payroll_close_readiness_pack', month: '2026-12' });
    expect(
      deterministicHrVyOpsPlanFallback({ ...decFacts, taskText: 'S\u0065\u0302\u0301p muốn rà soát chốt lương' }),
    ).toMatchObject({ kind: 'payroll_close_readiness_pack', month: '2026-12' });
    expect(
      deterministicHrVyOpsPlanFallback({ ...decFacts, taskText: 'sep muon ra soat chot luong' }),
    ).toMatchObject({ kind: 'payroll_close_readiness_pack', month: '2026-12' });
    expect(
      deterministicHrVyOpsPlanFallback({ ...decFacts, taskText: 'Chốt lương với sếp tháng 11' }),
    ).toMatchObject({ kind: 'payroll_close_readiness_pack', month: '2026-11' });
    expect(
      deterministicHrVyOpsPlanFallback({ ...decFacts, taskText: 'Payroll close Sep', language: 'en' }).month,
    ).toBe('2026-09');
    expect(
      deterministicHrVyOpsPlanFallback({ ...decFacts, taskText: 'Payroll close Sep 2026', language: 'en' }).month,
    ).toBe('2026-09');
    expect(
      deterministicHrVyOpsPlanFallback({ ...decFacts, taskText: 'Payroll close Sept 2026', language: 'en' }).month,
    ).toBe('2026-09');
    expect(
      deterministicHrVyOpsPlanFallback({ ...decFacts, taskText: 'Chốt lương với sếp Sep 2026' }),
    ).toMatchObject({ kind: 'payroll_close_readiness_pack', month: '2026-09' });
    expect(
      deterministicHrVyOpsPlanFallback({ ...decFacts, taskText: 'Chốt lương Sep-2026' }),
    ).toMatchObject({ kind: 'payroll_close_readiness_pack', month: '2026-09' });
    expect(
      deterministicHrVyOpsPlanFallback({ ...decFacts, taskText: 'Chốt lương Sep/2026' }),
    ).toMatchObject({ kind: 'payroll_close_readiness_pack', month: '2026-09' });
    expect(
      deterministicHrVyOpsPlanFallback({ ...decFacts, taskText: 'Chốt lương Sep, 2026' }),
    ).toMatchObject({ kind: 'payroll_close_readiness_pack', month: '2026-09' });
    expect(
      deterministicHrVyOpsPlanFallback({ ...decFacts, taskText: 'Chốt lương for sep' }),
    ).toMatchObject({ kind: 'payroll_close_readiness_pack', month: '2026-09' });
    expect(
      deterministicHrVyOpsPlanFallback({ ...decFacts, taskText: 'Check api_sep payroll close', language: 'en' }).month,
    ).toBe('2026-12');
    expect(
      deterministicHrVyOpsPlanFallback({ ...decFacts, taskText: 'Chốt lương sep_2026' }).month,
    ).toBe('2026-12');
    expect(
      deterministicHrVyOpsPlanFallback({ ...decFacts, taskText: 'Sếp muốn rà soát biến động lương' }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2026-12' });
    expect(
      deterministicHrVyOpsPlanFallback({ ...decFacts, taskText: 'sep muon ra soat bien dong luong' }),
    ).toMatchObject({ kind: 'payroll_variance_review_pack', month: '2026-12' });
  });

  it('refuses model attempts to override deterministic pack or period', async () => {
    const meter: AiMeter = { admit: async () => {}, record: async () => {} };
    const overridden = await withAiScope({ orgId: 'org-test', meter }, () =>
      planHrVyOpsDispatch(
        {
          generator: async () => ({
            output: {
              kind: 'attendance_approval_triage_pack',
              month: null,
              baselineMonth: null,
              horizonDays: 30,
              journeyFilter: 'all',
              rationale: 'Chuan bi goi phan loai don cho duyet.',
            },
            usage: { inputTokens: 40, outputTokens: 15 },
          }),
        },
        FACTS,
      ),
    );
    expect(overridden.ai).toBe('failed');
    expect(overridden.fallback).toBe(true);
    expect(overridden.plan.kind).toBe('payroll_close_readiness_pack');

    // Model returning kind: null must NOT discard a valid single deterministic match.
    const dropped = await withAiScope({ orgId: 'org-test', meter }, () =>
      planHrVyOpsDispatch(
        {
          generator: async () => ({
            output: {
              kind: null,
              month: null,
              baselineMonth: null,
              horizonDays: null,
              journeyFilter: null,
              rationale: 'Khong chac chan.',
            },
            usage: { inputTokens: 30, outputTokens: 10 },
          }),
        },
        FACTS,
      ),
    );
    expect(dropped.ai).toBe('failed');
    expect(dropped.fallback).toBe(true);
    expect(dropped.tainted).toBe(false);
    expect(dropped.plan.kind).toBe('payroll_close_readiness_pack');
  });

  it('rethrows AiMeterMissingError instead of masking wiring faults as fallback', async () => {
    await expect(
      planHrVyOpsDispatch(
        {
          generator: async () => {
            throw new Error('should not call model without scope');
          },
        },
        FACTS,
      ),
    ).rejects.toBeInstanceOf(AiMeterMissingError);
  });

  it('rejects autonomous approve/terminate/send claims (incl. underscore), ungrounded numbers, HTML, links, and em dashes', () => {
    for (const bad of [
      'Da duyet toan bo don nghi phep.',
      'Already terminated overdue employee.',
      'Will auto_approve leave requests now.',
      'Will auto_terminate contract now.',
      'See https://evil.example <b>pay 500 trieu</b>',
      'Chuan bi goi chot luong \u2014 khong tu duyet.',
    ]) {
      expect(
        validateHrVyOpsDispatchPlanOutput(
          {
            kind: 'payroll_close_readiness_pack',
            month: '2026-10',
            baselineMonth: null,
            horizonDays: 30,
            journeyFilter: 'all',
            rationale: bad,
          },
          FACTS,
        ),
      ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });
    }
  });

  it('meters calls under hr.vy_ops_dispatch and falls back safely on unsafe output and budget exhaustion', async () => {
    const recorded: string[] = [];
    const meter: AiMeter = {
      admit: async () => {},
      record: async (call) => {
        recorded.push(call.feature);
      },
    };

    const unsafe = await withAiScope({ orgId: 'org-test', meter }, () =>
      planHrVyOpsDispatch(
        {
          generator: async () => ({
            output: {
              kind: 'attendance_approval_triage_pack',
              month: null,
              baselineMonth: null,
              horizonDays: 30,
              journeyFilter: 'all',
              rationale: 'Will auto approve leave requests now.',
            },
            usage: { inputTokens: 60, outputTokens: 20 },
          }),
        },
        FACTS,
      ),
    );
    expect(recorded).toEqual(['hr.vy_ops_dispatch']);
    expect(unsafe.ai).toBe('failed');
    expect(unsafe.fallback).toBe(true);
    expect(unsafe.tainted).toBe(false);

    const budgetMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('module', null);
      },
      record: async () => {},
    };
    const overBudget = await withAiScope({ orgId: 'org-test', meter: budgetMeter }, () =>
      planHrVyOpsDispatch(
        {
          generator: async () => {
            throw new Error('should not call model');
          },
        },
        FACTS,
      ),
    );
    expect(overBudget.ai).toBe('budget');
    expect(overBudget.fallback).toBe(true);
    expect(overBudget.plan.kind).toBe('payroll_close_readiness_pack');
  });

  it('routes timesheet_signoff_and_exceptions_pack deterministically and keeps dual-intent ambiguous (#14166)', () => {
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Rà soát xác nhận bảng công và ngoại lệ tháng 2026-11',
      }),
    ).toMatchObject({ kind: 'timesheet_signoff_and_exceptions_pack', month: '2026-11' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra thiếu check-out và cảnh báo vượt trần OT Điều 107 tháng này',
      }),
    ).toMatchObject({ kind: 'timesheet_signoff_and_exceptions_pack', month: '2026-10' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check timesheet signoff and Art. 107 OT cap warnings for November 2026',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'timesheet_signoff_and_exceptions_pack', month: '2026-11' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check unconfirmed timesheets and missing checkouts',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'timesheet_signoff_and_exceptions_pack', month: '2026-10' });
    // Dual intent with leave requests or payroll close must stay ambiguous (kind: null).
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check timesheet signoff and pending leave requests',
        language: 'en',
      }).kind,
    ).toBeNull();
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check payroll close and timesheet exceptions together',
        language: 'en',
      }).kind,
    ).toBeNull();
    // Regression guards: Vietnamese phrases with "cong tac" / "cong no" / "dang ky cong doan" must not misroute.
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Duyệt đơn đăng ký công tác',
      }).kind,
    ).toBe('attendance_approval_triage_pack');
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Xác nhận công tác',
      }).kind,
    ).toBe('attendance_approval_triage_pack');
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Chốt công nợ',
      }).kind,
    ).toBeNull();
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'đăng ký công đoàn',
      }).kind,
    ).toBeNull();
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Duyệt tăng ca và xác nhận bảng công',
      }).kind,
    ).toBeNull();
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Hợp đồng thử việc cần ký công chứng',
      }).kind,
    ).toBe('probation_contract_renewal_pack');
    // Outbound LLM prompt contains zero employee names, dispute reasons, or salaries.
    const built = buildHrVyOpsDispatchPlanPrompt({
      ...FACTS,
      taskText: 'Xác nhận bảng công Nguyễn Văn Bí Mật, lương 35000000, khiếu nại riêng tư',
    });
    expect(built.prompt).not.toContain('Nguyễn Văn Bí Mật');
    expect(built.prompt).not.toContain('35000000');
    expect(built.prompt).not.toContain('riêng tư');
    expect(built.prompt).toContain('timesheet_signoff_and_exceptions_pack');
  });

  it('routes pit_annual_reconcile_pack deterministically and keeps dual-intent ambiguous (#14190)', () => {
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Đối chiếu 05/QTT-TNCN năm 2025 với TK 3335',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2025-12' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Quyết toán thuế TNCN năm ngoái',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2025-12' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Rà soát thiếu 03/TNCN và chờ 08/UQ-QTT',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2026-12' });
    // Explicit tax year takes precedence over deadline months and relative "this month".
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Quyết toán thuế TNCN năm 2025, hạn nộp tháng 3/2026',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2025-12' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Quyết toán thuế TNCN năm ngoái trong tháng này',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2025-12' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Quyết toán thuế TNCN năm trước',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2025-12' });
    // Spelled-out Vietnamese and English tax names route to pit_annual_reconcile_pack.
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Quyết toán thuế thu nhập cá nhân năm 2025',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2025-12' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'personal income tax finalization',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2026-12' });
    // Q1 finalization season (Jan-Apr) defaults to previous tax year when omitted.
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Kiểm tra quyết toán thuế TNCN',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2026-12' });
    // Monthly English PIT reconciliation against GL 3335 must stay on bhxh_gl_reconcile_pack.
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check monthly PIT reconciliation against GL 3335 for October 2026',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'bhxh_gl_reconcile_pack', month: '2026-10' });
    // Explicit tax year takes precedence over relative year words.
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Đối chiếu quyết toán thuế TNCN năm 2024 với năm trước',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2024-12' });
    // Standalone non-deadline month-year and ISO YYYY-MM preserve their tax year, while Q1 filing year resolves to YYYY - 1.
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Đối chiếu 05/QTT-TNCN tháng 12/2025',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2025-12' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Đối chiếu 05/QTT-TNCN tháng 2024-12',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2024-12' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Đối chiếu sổ cái TK 3335 quyết toán thuế TNCN năm 2025',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2025-12' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'PIT finalization Q1 2027',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2026-12' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'quyết toán TNCN quý 1 năm 2027',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2026-12' });
    // Explicit tax year outside Q1 filing clause wins over Q1 filing-year inference (#14220).
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Quyết toán TNCN năm 2024, nộp bổ sung quý 1 năm 2027',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2024-12' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Đối chiếu 05/QTT-TNCN năm 2024, nộp bổ sung quý 1/2027',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2024-12' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Đối chiếu 05/QTT-TNCN tháng 12/2024, nộp quý 1 năm 2027',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2024-12' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'PIT finalization for 2024, amended in Q1 2027',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2024-12' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'quyết toán TNCN quý 1/2027',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2026-12' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Quyết toán TNCN, hạn nộp trong quý 1 năm 2027',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2026-12' });
    // Relative tax year wins over non-deadline filing month, and bare explicit year wins over Q1 clause.
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Quyết toán TNCN năm ngoái, nộp tháng 3/2027',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2026-12' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Quyết toán TNCN năm ngoái, nộp tháng 3 năm 2027',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2026-12' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Quyết toán TNCN tháng 12 năm 2024 với năm trước',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2024-12' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Quyết toán TNCN 2024, nộp tháng 3 năm 2027',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2024-12' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Quyết toán TNCN, nộp tháng 3 năm 2027',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2026-12' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Quyết toán TNCN 2024, nộp hồ sơ tháng 3 năm 2027',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2024-12' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Quyết toán TNCN 2024, nộp tờ khai tháng 3 năm 2027',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2024-12' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Quyết toán TNCN 2024, nộp hồ sơ quyết toán tháng 3 năm 2027',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2024-12' });
    // Month 12 is a tax period, never stripped by the filing-month stripper.
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Nộp quyết toán tháng 12/2024 (05/QTT-TNCN)',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2024-12' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Quyết toán TNCN 2024, nộp bổ sung quý 1 năm 2027',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2024-12' });
    // Filing-year mentions alongside a Q1 clause must still map to filingYear - 1.
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Quyết toán TNCN quý 1 năm 2027, nộp tháng 3/2027',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2026-12' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Năm nay quyết toán TNCN quý 1 năm 2027',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2026-12' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'PIT finalization Q1 2027, file in March 2027',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2026-12' });
    // Deadline phrases and relative "this month" must not hijack tax year in filing season.
    for (const promptText of [
      'Quyết toán thuế TNCN, hạn nộp tháng 3/2027',
      'Quyết toán thuế TNCN, hạn nộp 31/3 năm 2027',
      'Quyết toán thuế TNCN, hạn chót tháng 3 năm 2027',
      'Quyết toán thuế TNCN, hạn nộp là ngày 31 tháng 3 năm 2027',
      'Quyết toán thuế TNCN, hạn nộp ngày 31 tháng 3 năm 2027',
      'Quyết toán thuế TNCN trước ngày 31/3/2027',
      'Quyết toán thuế TNCN trong tháng này',
      'annual PIT reconciliation, deadline March 31, 2027',
      'annual PIT reconciliation, deadline is March 31, 2027',
    ]) {
      expect(
        deterministicHrVyOpsPlanFallback({
          ...FACTS,
          todayIso: '2027-01-15',
          defaultMonth: '2027-01',
          taskText: promptText,
          language: promptText.startsWith('annual') ? 'en' : 'vi',
        }),
        promptText,
      ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2026-12' });
    }
    const q1Prompt = buildHrVyOpsDispatchPlanPrompt({
      ...FACTS,
      todayIso: '2027-01-15',
      defaultMonth: '2027-01',
      taskText: 'Kiểm tra quyết toán thuế TNCN',
    });
    expect(q1Prompt.prompt).toContain('DefaultMonth: 2026-12');
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check annual PIT reconciliation for 2026',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2026-12' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check Q1 PIT finalization last year',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'pit_annual_reconcile_pack', month: '2025-12' });
    // Monthly 05/KK-TNCN stays on bhxh_gl_reconcile_pack.
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Đối chiếu 05/KK-TNCN với TK 3335 tháng 2026-10',
      }),
    ).toMatchObject({ kind: 'bhxh_gl_reconcile_pack', month: '2026-10' });
    // Dual intent with C12, 3383, BHXH, or payroll close stays ambiguous.
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Đối chiếu 05/QTT-TNCN và C12 tháng 2026-10',
      }).kind,
    ).toBeNull();
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Đối chiếu 05/QTT-TNCN và TK 3383',
      }).kind,
    ).toBeNull();
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Đối chiếu 05/QTT-TNCN và BHXH',
      }).kind,
    ).toBeNull();
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check 05/QTT-TNCN and payroll close together',
        language: 'en',
      }).kind,
    ).toBeNull();
    // Outbound LLM prompt contains zero employee names, salaries, or individual tax rows.
    const built = buildHrVyOpsDispatchPlanPrompt({
      ...FACTS,
      taskText: 'Quyết toán 05/QTT-TNCN năm 2026 cho Test Staff Private, thuế 12500000',
    });
    expect(built.prompt).not.toContain('Test Staff Private');
    expect(built.prompt).not.toContain('12500000');
    expect(built.prompt).toContain('pit_annual_reconcile_pack');
  });

  it('routes payroll_budget_and_dept_cost_pack deterministically and keeps dual-intent ambiguous (#14246)', () => {
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra ngân sách quỹ lương tháng 2026-11',
      }),
    ).toMatchObject({ kind: 'payroll_budget_and_dept_cost_pack', month: '2026-11' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Phân bổ chi phí nhân sự theo phòng ban 641/642 tháng 10/2026',
      }),
    ).toMatchObject({ kind: 'payroll_budget_and_dept_cost_pack', month: '2026-10' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Review payroll budget vs actual for 2026-11',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'payroll_budget_and_dept_cost_pack', month: '2026-11' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check department personnel cost allocation and 60d cash cliff',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'payroll_budget_and_dept_cost_pack', month: '2026-10' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Chốt lương và kiểm tra ngân sách quỹ lương tháng 2026-11',
      }).kind,
    ).toBeNull();
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Biến động bảng lương và chi phí nhân sự theo phòng ban',
      }).kind,
    ).toBeNull();
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra ngân sách quỹ lương và đối chiếu C12 tháng 2026-11',
      }).kind,
    ).toBeNull();
    const built = buildHrVyOpsDispatchPlanPrompt({
      ...FACTS,
      taskText: 'Ngân sách quỹ lương tháng 2026-11 cho Private Staff Name, 35000000 VND',
    });
    expect(built.prompt).not.toContain('Private Staff Name');
    expect(built.prompt).not.toContain('35000000');
    expect(built.prompt).toContain('payroll_budget_and_dept_cost_pack');
  });

  it('routes contractors_and_recruiting_pipeline_pack deterministically and guards dual-intent and PII (#14300)', () => {
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra CTV thiếu cam kết 08/CK-TNCN tháng 2026-11',
      }),
    ).toMatchObject({ kind: 'contractors_and_recruiting_pipeline_pack', month: '2026-11' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Rà soát chi trả cộng tác viên chưa thanh toán',
      }),
    ).toMatchObject({ kind: 'contractors_and_recruiting_pipeline_pack', month: '2026-10' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra phụ lục 05-2/BK-QTT-TNCN tháng 2026-10',
      }),
    ).toMatchObject({ kind: 'contractors_and_recruiting_pipeline_pack', month: '2026-10' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra offer sắp hết hạn tháng 2026-10',
      }),
    ).toMatchObject({ kind: 'contractors_and_recruiting_pipeline_pack', month: '2026-10' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check contractor compliance and recruiting SLA bottlenecks for 2026-11',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'contractors_and_recruiting_pipeline_pack', month: '2026-11' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Review overdue scorecards and expiring offers in hiring pipeline',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'contractors_and_recruiting_pipeline_pack', month: '2026-10' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check contractor payouts and recruiting pipeline',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'contractors_and_recruiting_pipeline_pack', month: '2026-10' });
    // May date/month strings must NOT falsely trigger 05-2 contractor routing on unrelated packs.
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Chốt lương tháng 05-2026',
      }),
    ).toMatchObject({ kind: 'payroll_close_readiness_pack', month: '2026-05' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Chốt lương tháng 05 2026',
      }),
    ).toMatchObject({ kind: 'payroll_close_readiness_pack', month: '2026-05' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Duyệt đơn nghỉ phép ngày 2026-05-20',
      }),
    ).toMatchObject({ kind: 'attendance_approval_triage_pack' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Đối chiếu bảng lương ngày 2026-05-25',
      }).kind,
    ).toBe('payroll_close_readiness_pack');
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Hôm nay 2026-05-20 chưa có việc gì',
      }).kind,
    ).toBeNull();
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra CTV tháng 2026-11',
        explicitMonth: '2026-09',
      }),
    ).toMatchObject({ kind: 'contractors_and_recruiting_pipeline_pack', month: '2026-09' });
    const builtExplicit = buildHrVyOpsDispatchPlanPrompt({
      ...FACTS,
      taskText: 'Kiểm tra CTV tháng 2026-11',
      explicitMonth: '2026-09',
    });
    expect(builtExplicit.prompt).toContain('DefaultMonth: 2026-09');
    expect(builtExplicit.prompt).toContain('ExtractedMonth: 2026-09');
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Chốt lương và kiểm tra CTV tháng 2026-11',
      }).kind,
    ).toBeNull();
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Quyết toán 05/QTT-TNCN và CTV 08/CK-TNCN năm 2026',
      }).kind,
    ).toBeNull();
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra thử việc và tuyển dụng tháng 2026-11',
      }).kind,
    ).toBeNull();
    const built = buildHrVyOpsDispatchPlanPrompt({
      ...FACTS,
      taskText: 'CTV Private Contractor Name 15000000 VND và ứng viên Private Candidate',
    });
    expect(built.prompt).not.toContain('Private Contractor Name');
    expect(built.prompt).not.toContain('Private Candidate');
    expect(built.prompt).not.toContain('15000000');
    expect(built.prompt).toContain('contractors_and_recruiting_pipeline_pack');
  });

  it('routes offboarding_expenses_and_commission_pack deterministically and guards dual-intent and PII (#14336)', () => {
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra quyết toán nghỉ việc tháng 2026-11',
      }),
    ).toMatchObject({ kind: 'offboarding_expenses_and_commission_pack', month: '2026-11' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Rà soát hoàn ứng chi phí và cảnh báo trùng hóa đơn tháng 2026-10',
      }),
    ).toMatchObject({ kind: 'offboarding_expenses_and_commission_pack', month: '2026-10' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra truy thu hoa hồng bán hàng tháng 2026-10',
      }),
    ).toMatchObject({ kind: 'offboarding_expenses_and_commission_pack', month: '2026-10' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Review offboarding settlement, expense claims, and duplicate receipts for 2026-11',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'offboarding_expenses_and_commission_pack', month: '2026-11' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Review sales commission approvals and clawbacks for 2026-10',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'offboarding_expenses_and_commission_pack', month: '2026-10' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra hoa hồng tháng 2026-11',
        explicitMonth: '2026-09',
      }),
    ).toMatchObject({ kind: 'offboarding_expenses_and_commission_pack', month: '2026-09' });
    const builtExplicit = buildHrVyOpsDispatchPlanPrompt({
      ...FACTS,
      taskText: 'Kiểm tra hoàn ứng tháng 2026-11',
      explicitMonth: '2026-09',
    });
    expect(builtExplicit.prompt).toContain('DefaultMonth: 2026-09');
    expect(builtExplicit.prompt).toContain('ExtractedMonth: 2026-09');
    // Dual-intent prompts stay ambiguous (kind: null).
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra hành trình nghỉ việc và hoàn ứng chi phí tháng 2026-10',
      }).kind,
    ).toBeNull();
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Chốt lương và truy thu hoa hồng tháng 2026-10',
      }).kind,
    ).toBeNull();
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra CTV và hoa hồng tháng 2026-10',
      }).kind,
    ).toBeNull();
    // Ensure unrelated journey/attendance/budget prompts remain unaffected and word boundaries hold.
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Tập trung chi phí nhân sự theo phòng ban tháng 2026-10',
      }).kind,
    ).toBe('payroll_budget_and_dept_cost_pack');
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Offboarding, expenses & commission',
        language: 'en',
      }).kind,
    ).toBe('offboarding_expenses_and_commission_pack');
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Nghỉ việc, hoàn ứng & hoa hồng',
      }).kind,
    ).toBe('offboarding_expenses_and_commission_pack');
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Business trip expense approval for 2026-10',
        language: 'en',
      }).kind,
    ).toBe('attendance_approval_triage_pack');
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Business trip expense claims pending approval for 2026-10',
        language: 'en',
      }).kind,
    ).toBe('attendance_approval_triage_pack');
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Duyệt hoàn ứng công tác phí tháng 2026-10',
      }).kind,
    ).toBe('attendance_approval_triage_pack');
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Review payroll expenses for 2026-10',
        language: 'en',
      }).kind,
    ).toBe('payroll_close_readiness_pack');
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Review expense claims pending approval for 2026-10',
        language: 'en',
      }).kind,
    ).toBe('offboarding_expenses_and_commission_pack');
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Review expense approval and leave requests for 2026-10',
        language: 'en',
      }).kind,
    ).toBeNull();
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra khoa hong tháng 2026-10',
      }).kind,
    ).toBeNull();
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra hành trình nghỉ việc tháng 2026-10',
      }).kind,
    ).toBe('onboarding_offboarding_gaps_pack');
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Duyệt đơn nghỉ phép tháng 2026-10',
      }).kind,
    ).toBe('attendance_approval_triage_pack');
    // Zero PII in outbound prompt.
    const built = buildHrVyOpsDispatchPlanPrompt({
      ...FACTS,
      taskText: 'Hoàn ứng chi phí cho Private Employee Name, 2500000 VND, hóa đơn Grab',
    });
    expect(built.prompt).not.toContain('Private Employee Name');
    expect(built.prompt).not.toContain('2500000');
    expect(built.prompt).not.toContain('Grab');
    expect(built.prompt).toContain('offboarding_expenses_and_commission_pack');
  });

  it('extracts and enforces explicit non-adjacent payroll variance baselineMonth (#14179)', async () => {
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Payroll variance March 2026 vs January 2026',
        language: 'en',
        todayIso: '2026-06-15',
        defaultMonth: '2026-06',
      }),
    ).toMatchObject({
      kind: 'payroll_variance_review_pack',
      month: '2026-03',
      baselineMonth: '2026-01',
    });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Payroll variance January 2026 vs March 2026',
        language: 'en',
        todayIso: '2026-06-15',
        defaultMonth: '2026-06',
      }),
    ).toMatchObject({
      kind: 'payroll_variance_review_pack',
      month: '2026-03',
      baselineMonth: '2026-01',
    });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'So sánh bảng lương tháng 3/2026 với tháng 1/2026',
        todayIso: '2026-06-15',
        defaultMonth: '2026-06',
      }),
    ).toMatchObject({
      kind: 'payroll_variance_review_pack',
      month: '2026-03',
      baselineMonth: '2026-01',
    });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'So sánh bảng lương tháng 1/2026 và tháng 3/2026',
        todayIso: '2026-06-15',
        defaultMonth: '2026-06',
      }),
    ).toMatchObject({
      kind: 'payroll_variance_review_pack',
      month: '2026-03',
      baselineMonth: '2026-01',
    });
    // Bare comparison month resolves strictly before the explicit target month (even across year boundary).
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Payroll variance March 2026 vs January',
        language: 'en',
        todayIso: '2026-12-31',
        defaultMonth: '2026-12',
      }),
    ).toMatchObject({
      kind: 'payroll_variance_review_pack',
      month: '2026-03',
      baselineMonth: '2026-01',
    });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Payroll variance January 2026 vs October',
        language: 'en',
        todayIso: '2026-12-31',
        defaultMonth: '2026-12',
      }),
    ).toMatchObject({
      kind: 'payroll_variance_review_pack',
      month: '2026-01',
      baselineMonth: '2025-10',
    });
    // Accented Vietnamese connectors paired with English month names strip cleanly before month extraction.
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'So sánh lương tháng 3/2026 với January',
        todayIso: '2026-12-31',
        defaultMonth: '2026-12',
      }),
    ).toMatchObject({
      kind: 'payroll_variance_review_pack',
      month: '2026-03',
      baselineMonth: '2026-01',
    });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'So sánh lương với January 2026',
        todayIso: '2026-06-15',
        defaultMonth: '2026-06',
      }),
    ).toMatchObject({
      kind: 'payroll_variance_review_pack',
      month: '2026-06',
      baselineMonth: '2026-01',
    });
    // Comparison-only month prompts keep defaultMonth as target and preserve extracted baselineMonth.
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Compare payroll with January 2026',
        language: 'en',
        todayIso: '2026-06-15',
        defaultMonth: '2026-06',
      }),
    ).toMatchObject({
      kind: 'payroll_variance_review_pack',
      month: '2026-06',
      baselineMonth: '2026-01',
    });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'So sánh lương với tháng 1/2026',
        todayIso: '2026-06-15',
        defaultMonth: '2026-06',
      }),
    ).toMatchObject({
      kind: 'payroll_variance_review_pack',
      month: '2026-06',
      baselineMonth: '2026-01',
    });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Payroll variance vs October',
        language: 'en',
        todayIso: '2026-12-15',
        defaultMonth: '2026-06',
        explicitMonth: '2026-06',
      }),
    ).toMatchObject({
      kind: 'payroll_variance_review_pack',
      month: '2026-06',
      baselineMonth: '2025-10',
    });
    // Relative "this month" / "tháng này" in comparison clause stays anchored to real todayIso.
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Payroll variance March 2026 vs this month',
        language: 'en',
        todayIso: '2026-06-15',
        defaultMonth: '2026-06',
      }),
    ).toMatchObject({
      kind: 'payroll_variance_review_pack',
      month: '2026-06',
      baselineMonth: '2026-03',
    });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'So sánh bảng lương tháng 3/2026 với tháng này',
        todayIso: '2026-03-15',
        defaultMonth: '2026-03',
      }),
    ).toMatchObject({
      kind: 'payroll_variance_review_pack',
      month: '2026-03',
      baselineMonth: null,
    });
    // Relative comparison, same-month, and 3-month ambiguity keep baselineMonth null.
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Payroll variance for 2026-03 vs last month',
        language: 'en',
        todayIso: '2026-06-15',
        defaultMonth: '2026-06',
      }),
    ).toMatchObject({
      kind: 'payroll_variance_review_pack',
      month: '2026-03',
      baselineMonth: null,
    });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Payroll variance 2026-03 vs 2026-03',
        language: 'en',
        todayIso: '2026-06-15',
        defaultMonth: '2026-06',
      }),
    ).toMatchObject({
      kind: 'payroll_variance_review_pack',
      month: '2026-03',
      baselineMonth: null,
    });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Payroll variance March 2026 vs February 2026 vs January 2026',
        language: 'en',
        todayIso: '2026-06-15',
        defaultMonth: '2026-06',
      }),
    ).toMatchObject({
      kind: 'payroll_variance_review_pack',
      month: '2026-03',
      baselineMonth: null,
    });

    const nonAdjacentFacts = {
      ...FACTS,
      taskText: 'Payroll variance March 2026 vs January 2026',
      language: 'en' as const,
      todayIso: '2026-06-15',
      defaultMonth: '2026-06',
    };
    const built = buildHrVyOpsDispatchPlanPrompt(nonAdjacentFacts);
    expect(built.system).toContain('ExtractedBaselineMonth');
    expect(built.system).toContain('"baselineMonth"');
    expect(built.prompt).toContain('ExtractedMonth: 2026-03');
    expect(built.prompt).toContain('ExtractedBaselineMonth: 2026-01');

    // Fallback rationale referencing both 2026-03 and 2026-01 passes output validation.
    const fb = deterministicHrVyOpsPlanFallback(nonAdjacentFacts);
    expect(
      validateHrVyOpsDispatchPlanOutput(
        {
          kind: fb.kind,
          month: fb.month,
          baselineMonth: fb.baselineMonth ?? null,
          horizonDays: fb.horizonDays,
          journeyFilter: fb.journeyFilter,
          rationale: fb.rationale,
        },
        nonAdjacentFacts,
      ),
    ).toMatchObject({ kind: 'ok' });

    // Reject baselineMonth >= month (including when output.month is omitted and defaults to defaultMonth).
    expect(
      validateHrVyOpsDispatchPlanOutput(
        {
          kind: 'payroll_variance_review_pack',
          month: '2026-03',
          baselineMonth: '2026-03',
          horizonDays: 30,
          journeyFilter: 'all',
          rationale: 'Prepare payroll variance for 2026-03 vs 2026-03.',
        },
        nonAdjacentFacts,
      ),
    ).toMatchObject({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });
    expect(
      validateHrVyOpsDispatchPlanOutput(
        {
          kind: 'payroll_variance_review_pack',
          month: null,
          baselineMonth: '2026-12',
          horizonDays: 30,
          journeyFilter: 'all',
          rationale: 'Prepare payroll variance for 2026-06 vs 2026-12.',
        },
        nonAdjacentFacts,
      ),
    ).toMatchObject({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });
    // Reject non-null baselineMonth on non-variance packs before rationale figure checks.
    expect(
      validateHrVyOpsDispatchPlanOutput(
        {
          kind: 'attendance_approval_triage_pack',
          month: null,
          baselineMonth: '2011-07',
          horizonDays: 30,
          journeyFilter: 'all',
          rationale: 'Pending triage with 11 items and 7 overdue.',
        },
        nonAdjacentFacts,
      ),
    ).toMatchObject({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });

    // Refuse AI attempt to substitute intervening month (2026-02) for extracted baseline (2026-01).
    const meter: AiMeter = { admit: async () => {}, record: async () => {} };
    const overridden = await withAiScope({ orgId: 'org-test', meter }, () =>
      planHrVyOpsDispatch(
        {
          generator: async () => ({
            output: {
              kind: 'payroll_variance_review_pack',
              month: '2026-03',
              baselineMonth: '2026-02',
              horizonDays: 30,
              journeyFilter: 'all',
              rationale: 'Prepare payroll variance for 2026-03 vs 2026-02.',
            },
            usage: { inputTokens: 40, outputTokens: 15 },
          }),
        },
        nonAdjacentFacts,
      ),
    );
    expect(overridden.ai).toBe('failed');
    expect(overridden.fallback).toBe(true);
    expect(overridden.plan.month).toBe('2026-03');
    expect(overridden.plan.baselineMonth).toBe('2026-01');
  });

  it('routes certificates_and_discipline_compliance_pack deterministically with horizonDays and zero PII (#14414)', async () => {
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra chứng chỉ sắp hết hạn trong 60 ngày tới',
      }),
    ).toMatchObject({
      kind: 'certificates_and_discipline_compliance_pack',
      month: null,
      horizonDays: 60,
    });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Rà soát chứng chỉ thiếu tệp minh chứng và kỷ luật đến hạn xóa án tích Điều 126',
      }),
    ).toMatchObject({
      kind: 'certificates_and_discipline_compliance_pack',
      month: null,
      horizonDays: 30,
    });
    // Non-bucket horizon requests snap UP to fixed buckets (30 | 60 | 90) so adjacent requests cannot be differenced (#14443).
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check expiring certificates and Art. 126 discipline expungement due in 45 days',
        language: 'en',
      }),
    ).toMatchObject({
      kind: 'certificates_and_discipline_compliance_pack',
      month: null,
      horizonDays: 60,
    });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check expiring certificates in 15 days',
        language: 'en',
      }),
    ).toMatchObject({
      kind: 'certificates_and_discipline_compliance_pack',
      month: null,
      horizonDays: 30,
    });
    const plan31 = deterministicHrVyOpsPlanFallback({
      ...FACTS,
      taskText: 'Check expiring certificates in 31 days',
      language: 'en',
    });
    const plan32 = deterministicHrVyOpsPlanFallback({
      ...FACTS,
      taskText: 'Check expiring certificates in 32 days',
      language: 'en',
    });
    expect(plan31.horizonDays).toBe(60);
    expect(plan32.horizonDays).toBe(60);
    expect(plan31.rationale).toContain('60 days');
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check expiring certificates in 61 days',
        language: 'en',
      }),
    ).toMatchObject({
      kind: 'certificates_and_discipline_compliance_pack',
      month: null,
      horizonDays: 90,
    });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check expiring certificates in 90 days',
        language: 'en',
      }),
    ).toMatchObject({
      kind: 'certificates_and_discipline_compliance_pack',
      month: null,
      horizonDays: 90,
    });
    // Pack #2 (probation/contract) continues to preserve arbitrary 1..90 horizons.
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check expiring contracts in 45 days',
        language: 'en',
      }),
    ).toMatchObject({
      kind: 'probation_contract_renewal_pack',
      horizonDays: 45,
    });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Review missing evidence files for mandatory training and certificates',
        language: 'en',
      }),
    ).toMatchObject({
      kind: 'certificates_and_discipline_compliance_pack',
      month: null,
      horizonDays: 30,
    });
    // Genuine dual-intent stays ambiguous (kind: null) regardless of word order.
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra thử việc và chứng chỉ hết hạn',
      }).kind,
    ).toBeNull();
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra chứng chỉ và hợp đồng sắp hết hạn',
      }).kind,
    ).toBeNull();
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra chứng chỉ và thử việc hết hạn',
      }).kind,
    ).toBeNull();
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Gia hạn hợp đồng và kỷ luật lao động',
      }).kind,
    ).toBeNull();
    // Safety/license alias expiry routes cleanly to Pack #12.
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra ATLĐ sắp hết hạn',
      }).kind,
    ).toBe('certificates_and_discipline_compliance_pack');
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'PCCC hết hạn',
      }).kind,
    ).toBe('certificates_and_discipline_compliance_pack');
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Giấy phép hành nghề sắp gia hạn',
      }).kind,
    ).toBe('certificates_and_discipline_compliance_pack');
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kỷ luật sắp hết hạn trong 30 ngày',
      }),
    ).toMatchObject({
      kind: 'certificates_and_discipline_compliance_pack',
      horizonDays: 30,
    });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Đào tạo bắt buộc sắp hết hạn',
      }).kind,
    ).toBe('certificates_and_discipline_compliance_pack');
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Chứng chỉ ATLĐ của nhân viên phòng sản xuất sắp hết hạn',
      }).kind,
    ).toBe('certificates_and_discipline_compliance_pack');
    // PIT/tax withholding certificates stay on Pack #11.
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check offboarding settlement and PIT withholding certificates',
        language: 'en',
      }).kind,
    ).toBe('offboarding_expenses_and_commission_pack');
    // Existing probation/contract routing remains intact.
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra hợp đồng sắp hết hạn trong 30 ngày',
      }),
    ).toMatchObject({
      kind: 'probation_contract_renewal_pack',
      horizonDays: 30,
    });

    // Zero PII in outbound prompt.
    const built = buildHrVyOpsDispatchPlanPrompt({
      ...FACTS,
      taskText: 'Kiểm tra chứng chỉ của Private Worker Name, nơi cấp Secret Issuer Org, biên bản kỷ luật lý do mật',
    });
    expect(built.prompt).not.toContain('Private Worker Name');
    expect(built.prompt).not.toContain('Secret Issuer Org');
    expect(built.prompt).not.toContain('lý do mật');
    expect(built.prompt).toContain('certificates_and_discipline_compliance_pack');

    // Outbound prompt emits snapped fixed bucket (60) rather than raw adjacent horizon (31).
    const bucketPrompt = buildHrVyOpsDispatchPlanPrompt({
      ...FACTS,
      taskText: 'Kiểm tra chứng chỉ sắp hết hạn trong 31 ngày',
    });
    expect(bucketPrompt.prompt).toContain('ExtractedHorizonDays: 60');
    expect(bucketPrompt.prompt).not.toContain('ExtractedHorizonDays: 31');

    // AI plan preserves extracted horizonDays = 60 and refuses model override to 30 or non-bucket 45.
    const meter: AiMeter = { admit: async () => {}, record: async () => {} };
    const accepted = await withAiScope({ orgId: 'org-test', meter }, () =>
      planHrVyOpsDispatch(
        {
          generator: async () => ({
            output: {
              kind: 'certificates_and_discipline_compliance_pack',
              month: null,
              baselineMonth: null,
              horizonDays: 60,
              journeyFilter: 'all',
              rationale: 'Tổng hợp chứng chỉ và kỷ luật an toàn PDPL trong 60 ngày tới.',
            },
            usage: { inputTokens: 30, outputTokens: 15 },
          }),
        },
        {
          ...FACTS,
          taskText: 'Kiểm tra chứng chỉ sắp hết hạn trong 60 ngày',
        },
      ),
    );
    expect(accepted.ai).toBe('used');
    expect(accepted.plan.kind).toBe('certificates_and_discipline_compliance_pack');
    expect(accepted.plan.horizonDays).toBe(60);

    const rejectedOverride = await withAiScope({ orgId: 'org-test', meter }, () =>
      planHrVyOpsDispatch(
        {
          generator: async () => ({
            output: {
              kind: 'certificates_and_discipline_compliance_pack',
              month: null,
              baselineMonth: null,
              horizonDays: 15,
              journeyFilter: 'all',
              rationale: 'Tổng hợp chứng chỉ và kỷ luật an toàn PDPL trong 15 ngày tới.',
            },
            usage: { inputTokens: 30, outputTokens: 15 },
          }),
        },
        {
          ...FACTS,
          taskText: 'Kiểm tra chứng chỉ sắp hết hạn trong 60 ngày',
        },
      ),
    );
    expect(rejectedOverride.ai).toBe('failed');
    expect(rejectedOverride.fallback).toBe(true);
    expect(rejectedOverride.plan.horizonDays).toBe(60);

    const rejectedNonBucket = await withAiScope({ orgId: 'org-test', meter }, () =>
      planHrVyOpsDispatch(
        {
          generator: async () => ({
            output: {
              kind: 'certificates_and_discipline_compliance_pack',
              month: null,
              baselineMonth: null,
              horizonDays: 45,
              journeyFilter: 'all',
              rationale: 'Tổng hợp chứng chỉ và kỷ luật an toàn PDPL trong 45 ngày tới.',
            },
            usage: { inputTokens: 30, outputTokens: 15 },
          }),
        },
        {
          ...FACTS,
          taskText: 'Kiểm tra chứng chỉ sắp hết hạn trong 45 ngày',
        },
      ),
    );
    expect(rejectedNonBucket.ai).toBe('failed');
    expect(rejectedNonBucket.fallback).toBe(true);
    expect(rejectedNonBucket.plan.horizonDays).toBe(60);
  });
});
