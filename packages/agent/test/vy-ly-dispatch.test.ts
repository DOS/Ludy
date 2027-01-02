// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 31-3 Vy -> Ly dispatch planner & orchestrator (#13376):
// - Registers finance.vy_ly_dispatch under the finance AI budget line.
// - Works 100% deterministically with AI off.
// - Meters LLM calls and degrades safely on AiBudgetExhaustedError or unsafe outputs.
// - Fails closed before any LLM call or write when Ly is unhired/disabled.
// - Respects the 4-level finance kill switch (skips LLM call).
import { describe, expect, it, vi } from 'vitest';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  VY_LY_AGENT_DISPATCH_COMMAND,
  VY_LY_AGENT_DISPATCH_LOOKUP_QUERY,
  VY_LY_AGENT_READINESS_QUERY,
  VY_LY_AGENT_READ_TOOL_NAMES,
  buildVyLyDispatchPlanPrompt,
  deterministicVyLyDispatchPlanFallback,
  orchestrateVyToLyDispatch,
  planVyToLyDispatch,
  validateVyLyDispatchPlanOutput,
  withAiScope,
  type AiMeter,
  type VyLyDispatchPlanFacts,
  type VyLyDispatchRuntimePort,
} from '../src/index.ts';

const FACTS = {
  taskText: 'Nho Ly lap goi nhap chot so thang 2026-10',
  language: 'vi' as const,
  todayIso: '2026-10-31',
  defaultMonth: '2026-10',
  currency: 'VND',
};

const ACTIVE_READINESS = {
  coworkerKey: 'finance' as const,
  readiness: 'active' as const,
  appEnabled: true,
  billingEntitled: true,
  killSwitched: false,
  actionHintVi: 'ok',
  actionHintEn: 'ok',
  readTools: [...VY_LY_AGENT_READ_TOOL_NAMES],
};

function makeRuntimePort(
  onQuery: (name: string, input: unknown) => Promise<unknown>,
  onExecute: (name: string, input: unknown, idempotencyKey?: string) => Promise<unknown>,
): VyLyDispatchRuntimePort {
  return {
    query: async <O = unknown>(name: string, input: unknown) => (await onQuery(name, input)) as O,
    execute: async <O = unknown>(name: string, input: unknown, idempotencyKey?: string) =>
      (await onExecute(name, input, idempotencyKey)) as O,
  };
}

describe('Wave 31-3 Vy -> Ly dispatch planner & orchestrator (#13376)', () => {
  it('registers finance.vy_ly_dispatch under the finance AI budget line', () => {
    expect(AI_FEATURES['finance.vy_ly_dispatch']).toBe('finance');
  });

  it('classifies all 3 draft-only dispatch kinds deterministically with AI off and disambiguates overdue AP vs AR', () => {
    expect(deterministicVyLyDispatchPlanFallback(FACTS).kind).toBe('month_end_close_pack');
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        taskText: 'Soan nhap nhac no khach hang qua han 131',
      }).kind,
    ).toBe('ar_reminder_drafts');
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        taskText: 'Lap lo chi nha cung cap qua han',
      }).kind,
    ).toBe('ap_payout_batch_draft');
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        taskText: 'Nhac no khach hang va chi tra nha cung cap',
      }).kind,
    ).toBeNull();
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        taskText: 'Ke mot cau chuyen vui',
      }).kind,
    ).toBeNull();
  });

  it('masks PII before building the LLM prompt', () => {
    const built = buildVyLyDispatchPlanPrompt({
      ...FACTS,
      taskText: 'Nhac no khach 0912345678 email ar@saomai.example.com',
    });
    expect(built.prompt).not.toContain('0912345678');
    expect(built.prompt).not.toContain('ar@saomai.example.com');
  });

  it('falls back deterministically when AI config is null', async () => {
    const res = await planVyToLyDispatch({ config: null }, FACTS);
    expect(res.ai).toBe('off');
    expect(res.fallback).toBe(true);
    expect(res.tainted).toBe(false);
    expect(res.plan.kind).toBe('month_end_close_pack');
    expect(res.plan.month).toBe('2026-10');
  });

  it('meters valid LLM plan calls and marks them tainted', async () => {
    const seen: string[] = [];
    const meter: AiMeter = {
      admit: async () => {},
      record: async (call) => {
        seen.push(call.feature);
      },
    };
    const res = await withAiScope({ orgId: 'org-1', meter }, () =>
      planVyToLyDispatch(
        {
          config: null,
          generator: async () => ({
            output: {
              kind: 'ar_reminder_drafts',
              month: null,
              stage: 'overdue',
              readTools: ['ly_receivables_aging'],
              rationale: 'Tao ban nhap nhac thu no qua han cho nguoi duyet.',
            },
            usage: { inputTokens: 120, outputTokens: 45 },
          }),
        },
        { ...FACTS, taskText: 'Nhac no 131' },
      ),
    );
    expect(seen).toEqual(['finance.vy_ly_dispatch']);
    expect(res.ai).toBe('used');
    expect(res.tainted).toBe(true);
    expect(res.plan.kind).toBe('ar_reminder_drafts');
  });

  it('degrades to deterministic fallback on AiBudgetExhaustedError', async () => {
    const meter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('org', null);
      },
      record: async () => {},
    };
    const res = await withAiScope({ orgId: 'org-1', meter }, () =>
      planVyToLyDispatch(
        {
          config: null,
          generator: async () => {
            throw new Error('should not invoke model when budget exhausted');
          },
        },
        FACTS,
      ),
    );
    expect(res.ai).toBe('budget');
    expect(res.fallback).toBe(true);
    expect(res.tainted).toBe(false);
    expect(res.plan.kind).toBe('month_end_close_pack');
  });

  it('fails closed before calling LLM or dispatch command when Ly is unhired', async () => {
    const generator = vi.fn();
    const execute = vi.fn();
    const runtime = makeRuntimePort(
      async (name: string) => {
        if (name === VY_LY_AGENT_READINESS_QUERY) {
          return {
            ...ACTIVE_READINESS,
            readiness: 'unhired',
            billingEntitled: false,
            readTools: [],
          };
        }
        throw new Error(`unexpected ${name}`);
      },
      execute,
    );

    const out = await orchestrateVyToLyDispatch(
      { runtime, config: null, generator },
      {
        taskText: FACTS.taskText,
        idempotencyKey: 'vy-ly-dispatch-key-01',
        todayIso: FACTS.todayIso,
        defaultMonth: FACTS.defaultMonth,
      },
    );
    expect(out.status).toBe('unhired');
    expect(out.dispatched).toBe(false);
    expect(generator).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('skips LLM call under kill switch while keeping deterministic dispatch available and passing planned month to read prechecks', async () => {
    const generator = vi.fn();
    const execute = vi.fn(async () => ({
      kind: 'month_end_close_pack',
      status: 'prepared',
      legalEntityId: '22222222-2222-4222-8222-222222222222',
      idempotencyKey: 'vy-ly-dispatch-key-02',
      packKey: 'close-autopilot:v1:22222222-2222-4222-8222-222222222222:2026-09',
      currency: 'VND',
      itemCount: 1,
      totalAmount: '500000',
      createdProposalIds: ['33333333-3333-4333-8333-333333333333'],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0,
      outboundSendsCreated: 0,
      bankTransfersCreated: 0,
      requiresHumanApproval: true,
      tainted: false,
    }));
    const executeReadTool = vi.fn(async () => ({ ok: true }));
    const runtime = makeRuntimePort(
      async () => ({ ...ACTIVE_READINESS, killSwitched: true }),
      execute,
    );

    const out = await orchestrateVyToLyDispatch(
      { runtime, config: null, generator, executeReadTool },
      {
        taskText: 'Chot so thang 2026-09',
        idempotencyKey: 'vy-ly-dispatch-key-02',
        todayIso: FACTS.todayIso,
        defaultMonth: FACTS.defaultMonth,
        runReadPrecheck: true,
      },
    );
    expect(out.status).toBe('prepared');
    expect(out.dispatched).toBe(true);
    if (out.dispatched) {
      expect(out.killSwitched).toBe(true);
      expect(out.ai).toBe('off');
    }
    expect(generator).not.toHaveBeenCalled();
    expect(executeReadTool).toHaveBeenCalledWith('ly_month_close', { month: '2026-09' });
    expect(execute).toHaveBeenCalledWith(
      VY_LY_AGENT_DISPATCH_COMMAND,
      expect.objectContaining({
        kind: 'month_end_close_pack',
        month: '2026-09',
        idempotencyKey: 'vy-ly-dispatch-key-02',
      }),
      'vy-ly-dispatch-key-02',
    );
  });

  it('returns previously completed dispatch on retry before invoking AI planner or execute', async () => {
    const storedResult = {
      kind: 'ar_reminder_drafts',
      status: 'prepared',
      legalEntityId: '22222222-2222-4222-8222-222222222222',
      idempotencyKey: 'vy-ly-retry-key-03',
      packKey: null,
      currency: 'VND',
      itemCount: 2,
      totalAmount: '3000000',
      createdProposalIds: ['33333333-3333-4333-8333-333333333333'],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0,
      outboundSendsCreated: 0,
      bankTransfersCreated: 0,
      requiresHumanApproval: true,
      tainted: true,
    };
    const generator = vi.fn();
    const execute = vi.fn();
    const query = vi.fn(async (name: string) => {
      if (name === VY_LY_AGENT_READINESS_QUERY) return ACTIVE_READINESS;
      if (name === VY_LY_AGENT_DISPATCH_LOOKUP_QUERY) return storedResult;
      return null;
    });
    const runtime = makeRuntimePort(query, execute);

    const out = await orchestrateVyToLyDispatch(
      { runtime, config: null, generator },
      {
        taskText: 'Nhac no khach hang qua han',
        idempotencyKey: 'vy-ly-retry-key-03',
        legalEntityId: '22222222-2222-4222-8222-222222222222',
        todayIso: FACTS.todayIso,
        defaultMonth: FACTS.defaultMonth,
      },
    );
    expect(out.status).toBe('reused');
    expect(out.dispatched).toBe(true);
    if (out.dispatched) {
      expect(out.ai).toBe('off');
      expect(out.tainted).toBe(true);
      expect(out.result.status).toBe('reused');
      expect(out.result.createdProposalIds).toEqual(['33333333-3333-4333-8333-333333333333']);
    }
    expect(generator).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledWith(VY_LY_AGENT_DISPATCH_LOOKUP_QUERY, {
      idempotencyKey: 'vy-ly-retry-key-03',
      legalEntityId: '22222222-2222-4222-8222-222222222222',
    });
  });

  it('bypasses dispatch_lookup on explicit retry so mismatched same-kind payloads hit execute idempotency check', async () => {
    const staleSameKindResult = {
      kind: 'month_end_close_pack',
      status: 'prepared',
      legalEntityId: '22222222-2222-4222-8222-222222222222',
      idempotencyKey: 'vy-ly-explicit-key-04',
      packKey: 'close-autopilot:v1:22222222-2222-4222-8222-222222222222:2026-09',
      currency: 'VND',
      itemCount: 1,
      totalAmount: '500000',
      createdProposalIds: ['33333333-3333-4333-8333-333333333333'],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0,
      outboundSendsCreated: 0,
      bankTransfersCreated: 0,
      requiresHumanApproval: true,
      tainted: false,
    };
    const generator = vi.fn();
    const query = vi.fn(async (name: string) => {
      if (name === VY_LY_AGENT_READINESS_QUERY) return ACTIVE_READINESS;
      if (name === VY_LY_AGENT_DISPATCH_LOOKUP_QUERY) return staleSameKindResult;
      return null;
    });
    const execute = vi.fn(async () => {
      throw Object.assign(new Error('idempotency mismatch'), { code: 'IDEMPOTENCY_MISMATCH', status: 422 });
    });
    const runtime = makeRuntimePort(query, execute);

    await expect(
      orchestrateVyToLyDispatch(
        { runtime, config: null, generator },
        {
          taskText: 'Chot so thang 2026-10',
          idempotencyKey: 'vy-ly-explicit-key-04',
          legalEntityId: '22222222-2222-4222-8222-222222222222',
          todayIso: FACTS.todayIso,
          defaultMonth: FACTS.defaultMonth,
          explicitRequest: {
            kind: 'month_end_close_pack',
            month: '2026-10',
            legalEntityId: '22222222-2222-4222-8222-222222222222',
            idempotencyKey: 'vy-ly-explicit-key-04',
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_MISMATCH' });

    expect(query).not.toHaveBeenCalledWith(VY_LY_AGENT_DISPATCH_LOOKUP_QUERY, expect.anything());
    expect(generator).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledWith(
      VY_LY_AGENT_DISPATCH_COMMAND,
      {
        kind: 'month_end_close_pack',
        month: '2026-10',
        legalEntityId: '22222222-2222-4222-8222-222222222222',
        idempotencyKey: 'vy-ly-explicit-key-04',
      },
      'vy-ly-explicit-key-04',
    );
  });

  it('rejects explicitRequest whose idempotencyKey or legalEntityId contradicts the orchestrator input', async () => {
    const query = vi.fn(async () => ACTIVE_READINESS);
    const execute = vi.fn();
    const runtime = makeRuntimePort(query, execute);

    await expect(
      orchestrateVyToLyDispatch(
        { runtime, config: null },
        {
          taskText: FACTS.taskText,
          idempotencyKey: 'vy-ly-outer-key-005',
          todayIso: FACTS.todayIso,
          defaultMonth: FACTS.defaultMonth,
          explicitRequest: {
            kind: 'month_end_close_pack',
            month: '2026-10',
            idempotencyKey: 'vy-ly-inner-key-005',
          },
        },
      ),
    ).rejects.toThrow('IDEMPOTENCY_KEY_MISMATCH');

    await expect(
      orchestrateVyToLyDispatch(
        { runtime, config: null },
        {
          taskText: FACTS.taskText,
          idempotencyKey: 'vy-ly-entity-key-06',
          legalEntityId: '22222222-2222-4222-8222-222222222222',
          todayIso: FACTS.todayIso,
          defaultMonth: FACTS.defaultMonth,
          explicitRequest: {
            kind: 'month_end_close_pack',
            month: '2026-10',
            legalEntityId: '44444444-4444-4444-8444-444444444444',
            idempotencyKey: 'vy-ly-entity-key-06',
          },
        },
      ),
    ).rejects.toThrow('LEGAL_ENTITY_MISMATCH');

    await expect(
      orchestrateVyToLyDispatch(
        { runtime, config: null },
        {
          taskText: FACTS.taskText,
          idempotencyKey: 'vy-ly-entity-key-06b',
          legalEntityId: '22222222-2222-4222-8222-222222222222',
          todayIso: FACTS.todayIso,
          defaultMonth: FACTS.defaultMonth,
          explicitRequest: {
            kind: 'month_end_close_pack',
            month: '2026-10',
            idempotencyKey: 'vy-ly-entity-key-06b',
          },
        },
      ),
    ).rejects.toThrow('LEGAL_ENTITY_MISMATCH');

    expect(query).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('preserves idempotent replay on matching explicit retry without invoking the AI planner', async () => {
    const replayed = {
      kind: 'ar_reminder_drafts',
      status: 'prepared',
      legalEntityId: '22222222-2222-4222-8222-222222222222',
      idempotencyKey: 'ar-retry-0007',
      packKey: null,
      currency: 'VND',
      itemCount: 1,
      totalAmount: '1500000',
      createdProposalIds: ['33333333-3333-4333-8333-333333333333'],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0,
      outboundSendsCreated: 0,
      bankTransfersCreated: 0,
      requiresHumanApproval: true,
      tainted: true,
    };
    const generator = vi.fn();
    const query = vi.fn(async (name: string) => {
      if (name === VY_LY_AGENT_READINESS_QUERY) return ACTIVE_READINESS;
      return null;
    });
    const execute = vi.fn(async () => replayed);
    const runtime = makeRuntimePort(query, execute);
    const explicitRequest = {
      kind: 'ar_reminder_drafts' as const,
      legalEntityId: '22222222-2222-4222-8222-222222222222',
      stage: 'overdue' as const,
      asOfDate: '2026-10-31',
      maxCustomers: 10,
      idempotencyKey: 'ar-retry-0007',
      taintedAiInput: true,
    };

    const out = await orchestrateVyToLyDispatch(
      { runtime, config: null, generator },
      {
        taskText: 'Nhac no khach hang qua han',
        idempotencyKey: 'ar-retry-0007',
        legalEntityId: '22222222-2222-4222-8222-222222222222',
        todayIso: FACTS.todayIso,
        defaultMonth: FACTS.defaultMonth,
        explicitRequest,
      },
    );
    expect(out.status).toBe('prepared');
    expect(out.dispatched).toBe(true);
    if (out.dispatched) {
      expect(out.result.createdProposalIds).toEqual(['33333333-3333-4333-8333-333333333333']);
    }
    expect(generator).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledWith(
      VY_LY_AGENT_DISPATCH_COMMAND,
      explicitRequest,
      'ar-retry-0007',
    );
  });

  it('classifies tax_risk_audit_brief and recurring_expense_draft_pack deterministically and gates metered explainers on kill switch', async () => {
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        taskText: 'Nho Ly lap bao cao rui ro thue thang 2026-10',
      }).kind,
    ).toBe('tax_risk_audit_brief');
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        taskText: 'Nho Ly kiem tra chi phi dinh ky thang 2026-10',
      }).kind,
    ).toBe('recurring_expense_draft_pack');

    const explainCashForecast = vi.fn(async () => 'cash note');
    const draftTaxRiskExplanation = vi.fn(async () => 'tax note');
    const query = vi.fn(async (name: string) => {
      if (name === VY_LY_AGENT_READINESS_QUERY) {
        return { ...ACTIVE_READINESS, killSwitched: true };
      }
      return null;
    });
    const execute = vi.fn(async () => ({
      kind: 'tax_risk_audit_brief',
      status: 'empty',
      legalEntityId: '22222222-2222-4222-8222-222222222222',
      idempotencyKey: 'tax-killswitch-01',
      packKey: null,
      currency: 'VND',
      itemCount: 0,
      totalAmount: '0',
      createdProposalIds: [],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0,
      outboundSendsCreated: 0,
      bankTransfersCreated: 0,
      requiresHumanApproval: true,
      tainted: true,
    }));

    const out = await orchestrateVyToLyDispatch(
      {
        runtime: makeRuntimePort(query, execute),
        config: { baseURL: 'https://ai.example.com', apiKey: 'test-key', model: 'test-model' },
        explainCashForecast,
        draftTaxRiskExplanation,
      },
      {
        taskText: 'Nho Ly ra soat rui ro thue thang 2026-10',
        idempotencyKey: 'tax-killswitch-01',
        legalEntityId: '22222222-2222-4222-8222-222222222222',
        todayIso: FACTS.todayIso,
        defaultMonth: FACTS.defaultMonth,
      },
    );
    expect(out.status).toBe('empty');
    expect(explainCashForecast).not.toHaveBeenCalled();
    expect(draftTaxRiskExplanation).not.toHaveBeenCalled();

    // Active (not kill-switched) prepared tax_risk_audit_brief calls draftTaxRiskExplanation once after execute,
    // sanitizes HTML/em-dash output, and propagates taint.
    const activeTaxQuery = vi.fn(async (name: string) => {
      if (name === VY_LY_AGENT_READINESS_QUERY) return ACTIVE_READINESS;
      return null;
    });
    const preparedTaxExec = vi.fn(async () => ({
      kind: 'tax_risk_audit_brief',
      status: 'prepared',
      legalEntityId: '22222222-2222-4222-8222-222222222222',
      idempotencyKey: 'tax-active-note-01',
      packKey: null,
      currency: 'VND',
      itemCount: 1,
      totalAmount: '1000000',
      createdProposalIds: ['33333333-3333-4333-8333-333333333333'],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0,
      outboundSendsCreated: 0,
      bankTransfersCreated: 0,
      requiresHumanApproval: true,
      tainted: false,
    }));
    const safeTaxDraft = vi.fn(async () => '<b>Gợi ý</b> rà soát \u2014 cần xác nhận.');
    const preparedOut = await orchestrateVyToLyDispatch(
      {
        runtime: makeRuntimePort(activeTaxQuery, preparedTaxExec),
        config: { baseURL: 'https://ai.example.com', apiKey: 'test-key', model: 'test-model' },
        generator: async () => ({
          output: {
            kind: 'tax_risk_audit_brief',
            month: '2026-10',
            stage: null,
            readTools: ['ly_vat_position'],
            rationale: 'Rà soát rủi ro thuế tháng 2026-10.',
          },
          usage: { inputTokens: 10, outputTokens: 10 },
        }),
        explainCashForecast,
        draftTaxRiskExplanation: safeTaxDraft,
      },
      {
        taskText: 'Nho Ly ra soat rui ro thue thang 2026-10',
        idempotencyKey: 'tax-active-note-01',
        legalEntityId: '22222222-2222-4222-8222-222222222222',
        todayIso: FACTS.todayIso,
        defaultMonth: FACTS.defaultMonth,
      },
    );
    expect(preparedOut.status).toBe('prepared');
    expect(preparedOut.dispatched).toBe(true);
    if (preparedOut.dispatched) {
      expect(preparedOut.taxRiskExplanationNote).toBe('Gợi ý rà soát - cần xác nhận.');
      expect(preparedOut.tainted).toBe(true);
    }
    expect(safeTaxDraft).toHaveBeenCalledTimes(1);
    expect(explainCashForecast).not.toHaveBeenCalled();
  });

  it('Wave 38-5: routes vat_tie_audit_brief (month & quarter) and bank_unmatched_triage_pack deterministically with AI off (#13798)', async () => {
    const vatMonth = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      taskText: 'Nho Ly doi chieu thue GTGT thang 2026-10',
    });
    expect(vatMonth.kind).toBe('vat_tie_audit_brief');
    expect(vatMonth.month).toBe('2026-10');
    expect(vatMonth.readTools).toEqual(['ly_vat_position']);

    const vatQuarter = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      taskText: 'Reconcile VAT for 2026-Q4',
      language: 'en',
    });
    expect(vatQuarter.kind).toBe('vat_tie_audit_brief');
    expect(vatQuarter.month).toBe('2026-Q4');

    // Word-boundary regression: '3331' must NOT match AP's '331'.
    const vat3331 = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      taskText: 'Doi chieu 133 va 3331 thang 2026-10',
    });
    expect(vat3331.kind).toBe('vat_tie_audit_brief');
    expect(vat3331.month).toBe('2026-10');

    // Vietnamese quarter phrasings: "quý 4 năm 2026", "quý 4/2026", and bare "quý 4".
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        taskText: 'Đối chiếu thuế GTGT quý 4 năm 2026',
      }).month,
    ).toBe('2026-Q4');
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        taskText: 'Đối chiếu thuế GTGT quý 3/2026',
      }).month,
    ).toBe('2026-Q3');
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        taskText: 'Đối chiếu thuế GTGT quý 2',
      }).month,
    ).toBe('2026-Q2');

    const bankTriage = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      taskText: 'Nho Ly phan loai cac dong sao ke chua khop',
    });
    expect(bankTriage.kind).toBe('bank_unmatched_triage_pack');
    expect(bankTriage.month).toBeNull();
    expect(bankTriage.readTools).toEqual(['ly_finance_overview']);

    const bankTriageEn = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      taskText: 'Triage unmatched bank lines for review',
      language: 'en',
    });
    expect(bankTriageEn.kind).toBe('bank_unmatched_triage_pack');

    // Orchestrator maps vat_tie_audit_brief quarter period and runs read precheck cleanly.
    const execute = vi.fn(async () => ({
      kind: 'vat_tie_audit_brief',
      status: 'prepared',
      legalEntityId: '22222222-2222-4222-8222-222222222222',
      idempotencyKey: 'vat-tie-key-0001',
      packKey: null,
      currency: 'VND',
      itemCount: 1,
      totalAmount: '100000',
      createdProposalIds: ['33333333-3333-4333-8333-333333333333'],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0,
      outboundSendsCreated: 0,
      bankTransfersCreated: 0,
      requiresHumanApproval: true,
      tainted: false,
    }));
    const executeReadTool = vi.fn(async () => ({ ok: true }));
    const out = await orchestrateVyToLyDispatch(
      {
        runtime: makeRuntimePort(async () => ACTIVE_READINESS, execute),
        config: null,
        executeReadTool,
      },
      {
        taskText: 'Doi chieu GTGT 2026-Q4',
        idempotencyKey: 'vat-tie-key-0001',
        todayIso: FACTS.todayIso,
        defaultMonth: FACTS.defaultMonth,
        runReadPrecheck: true,
      },
    );
    expect(out.status).toBe('prepared');
    expect(out.ai).toBe('off');
    expect(executeReadTool).toHaveBeenCalledWith('ly_vat_position', { period: '2026-Q4' });
    expect(execute).toHaveBeenCalledWith(
      VY_LY_AGENT_DISPATCH_COMMAND,
      expect.objectContaining({
        kind: 'vat_tie_audit_brief',
        period: '2026-Q4',
        idempotencyKey: 'vat-tie-key-0001',
      }),
      'vat-tie-key-0001',
    );

    // Quarterly VAT brief with a month-scoped precheck tool falls back to defaultMonth for that tool.
    const quarterPrecheckTool = vi.fn(async () => ({ ok: true }));
    const meter: AiMeter = { admit: async () => {}, record: async () => {} };
    await withAiScope({ orgId: 'org-1', meter }, () =>
      orchestrateVyToLyDispatch(
        {
          runtime: makeRuntimePort(async () => ACTIVE_READINESS, execute),
          config: { baseURL: 'https://ai.example.com', apiKey: 'test-key', model: 'test-model' },
          generator: async () => ({
            output: {
              kind: 'vat_tie_audit_brief',
              month: '2026-Q4',
              stage: null,
              readTools: ['ly_vat_position', 'ly_month_close'],
              rationale: 'Doi chieu thue GTGT quy 4 nam 2026.',
            },
            usage: { inputTokens: 10, outputTokens: 10 },
          }),
          executeReadTool: quarterPrecheckTool,
        },
        {
          taskText: 'Doi chieu GTGT 2026-Q4',
          idempotencyKey: 'vat-tie-key-0002',
          todayIso: FACTS.todayIso,
          defaultMonth: '2026-10',
          runReadPrecheck: true,
        },
      ),
    );
    expect(quarterPrecheckTool).toHaveBeenCalledWith('ly_vat_position', { period: '2026-Q4' });
    expect(quarterPrecheckTool).toHaveBeenCalledWith('ly_month_close', { month: '2026-10' });
  });

  it('Wave 44-2: routes books_health_and_unusual_entries_pack deterministically to ended month with AI off and respects kill switch (#14165)', async () => {
    const viDefault = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Nhờ Ly kiểm tra sức khỏe sổ sách và bút toán bất thường',
    });
    expect(viDefault.kind).toBe('books_health_and_unusual_entries_pack');
    expect(viDefault.month).toBe('2026-12');
    expect(viDefault.readTools).toEqual(['ly_unusual_entries']);

    const enExplicit = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      language: 'en',
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Run books health and unusual entries review for 2026-10',
    });
    expect(enExplicit.kind).toBe('books_health_and_unusual_entries_pack');
    expect(enExplicit.month).toBe('2026-10');

    // Generic supplier wording must not hijack unusual-entries review into AP payout drafts.
    const withSupplierWord = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Rà soát bút toán bất thường của nhà cung cấp ABC tháng 2026-10',
    });
    expect(withSupplierWord.kind).toBe('books_health_and_unusual_entries_pack');
    expect(withSupplierWord.month).toBe('2026-10');

    // Mixed supplier and customer wording in a review-only unusual-entries request must not hit AP/AR conflict.
    const withSupplierAndCustomer = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Rà soát bút toán bất thường của nhà cung cấp và khách hàng tháng 2026-10',
    });
    expect(withSupplierAndCustomer.kind).toBe('books_health_and_unusual_entries_pack');
    expect(withSupplierAndCustomer.month).toBe('2026-10');

    // Full payment phrasing sequenced after a review request still blocks books-health routing,
    // while reviewing unusual entries *about* supplier payments stays on books-health.
    const withFullPayPhrase = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Rà soát bút toán bất thường của khách hàng rồi thanh toán nhà cung cấp',
    });
    expect(withFullPayPhrase.kind).toBeNull();

    const reviewAboutSupplierPayments = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Rà soát bút toán bất thường về thanh toán nhà cung cấp tháng 2026-10',
    });
    expect(reviewAboutSupplierPayments.kind).toBe('books_health_and_unusual_entries_pack');
    expect(reviewAboutSupplierPayments.month).toBe('2026-10');

    // Review about collections and supplier payments stays on books-health ("và" is not a sequenced payment step).
    const reviewAboutCollectionsAndPay = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Rà soát bút toán bất thường về thu tiền và thanh toán nhà cung cấp',
    });
    expect(reviewAboutCollectionsAndPay.kind).toBe('books_health_and_unusual_entries_pack');

    // Explicit current-month wording ("tháng này (01/2027)") reconciles even when AI returns an ended month.
    const thisMonthForced = validateVyLyDispatchPlanOutput(
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: '2026-12',
        stage: null,
        readTools: ['ly_unusual_entries'],
        rationale: 'Kiểm tra sức khỏe sổ sách tháng 2026-12.',
      },
      {
        ...FACTS,
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'Kiểm tra sức khỏe sổ sách tháng này (01/2027)',
      },
    );
    expect(thisMonthForced.kind).toBe('ok');
    if (thisMonthForced.kind === 'ok') {
      expect(thisMonthForced.plan.month).toBe('2027-01');
    }

    // Unlisted AI month on a multi-month prompt is rejected as ambiguous_month.
    const unlistedMultiMonth = validateVyLyDispatchPlanOutput(
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: '2026-08',
        stage: null,
        readTools: ['ly_unusual_entries'],
        rationale: 'Run books health review.',
      },
      {
        ...FACTS,
        language: 'en',
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'Run books health for 2026-10 and compare with last month',
      },
    );
    expect(unlistedMultiMonth).toEqual({ kind: 'none', reason: 'ambiguous_month' });

    // Full-date ranges force their single month for both closed and unended ranges on the AI path.
    const closedDateRangeAi = validateVyLyDispatchPlanOutput(
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: '2026-12',
        stage: null,
        readTools: ['ly_unusual_entries'],
        rationale: 'Run books health review for 2026-12.',
      },
      {
        ...FACTS,
        language: 'en',
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'Review unusual entries from 2026-10-01 to 2026-10-31',
      },
    );
    expect(closedDateRangeAi.kind).toBe('ok');
    if (closedDateRangeAi.kind === 'ok') {
      expect(closedDateRangeAi.plan.month).toBe('2026-10');
    }

    const currentDateRangeAi = validateVyLyDispatchPlanOutput(
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: '2026-12',
        stage: null,
        readTools: ['ly_unusual_entries'],
        rationale: 'Run books health review for 2026-12.',
      },
      {
        ...FACTS,
        language: 'en',
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'Review unusual entries from 2027-01-01 to 2027-01-31',
      },
    );
    expect(currentDateRangeAi.kind).toBe('ok');
    if (currentDateRangeAi.kind === 'ok') {
      expect(currentDateRangeAi.plan.month).toBe('2027-01');
    }

    // Matching relative + explicit month with AI month: null resolves cleanly to 2026-12.
    const sameRelativeNullAi = validateVyLyDispatchPlanOutput(
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: null,
        stage: null,
        readTools: ['ly_unusual_entries'],
        rationale: 'Kiểm tra sức khỏe sổ sách để rà soát.',
      },
      {
        ...FACTS,
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'Kiểm tra sức khỏe sổ sách tháng trước (12/2026)',
      },
    );
    expect(sameRelativeNullAi.kind).toBe('ok');
    if (sameRelativeNullAi.kind === 'ok') {
      expect(sameRelativeNullAi.plan.month).toBe('2026-12');
    }

    // US-style MM/DD/YYYY date ranges resolve to the correct month (2026-10) on both AI and fallback paths.
    const usDateRangeAi = validateVyLyDispatchPlanOutput(
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: '2026-10',
        stage: null,
        readTools: ['ly_unusual_entries'],
        rationale: 'Run books health review for 2026-10.',
      },
      {
        ...FACTS,
        language: 'en',
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'Review unusual entries from 10/01/2026 to 10/31/2026',
      },
    );
    expect(usDateRangeAi.kind).toBe('ok');
    if (usDateRangeAi.kind === 'ok') {
      expect(usDateRangeAi.plan.month).toBe('2026-10');
    }
    const usDateRangeFallback = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      language: 'en',
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Review unusual entries from 10/01/2026 to 10/31/2026',
    });
    expect(usDateRangeFallback.kind).toBe('books_health_and_unusual_entries_pack');
    expect(usDateRangeFallback.month).toBe('2026-10');

    // Month-only deadline phrases ("due in January", "hạn nộp tháng 1") do not override closed AI months.
    for (const taskText of ['Run books health, due in January', 'Rà soát bút toán bất thường, hạn nộp tháng 1']) {
      const deadlineMonthIgnored = validateVyLyDispatchPlanOutput(
        {
          kind: 'books_health_and_unusual_entries_pack',
          month: '2026-12',
          stage: null,
          readTools: ['ly_unusual_entries'],
          rationale: 'Prepare books health review for 2026-12.',
        },
        {
          ...FACTS,
          language: taskText.startsWith('Run') ? 'en' : 'vi',
          todayIso: '2027-01-01',
          defaultMonth: '2027-01',
          taskText,
        },
      );
      expect(deadlineMonthIgnored.kind, taskText).toBe('ok');
      if (deadlineMonthIgnored.kind === 'ok') {
        expect(deadlineMonthIgnored.plan.month, taskText).toBe('2026-12');
      }
    }

    // Written-out date ranges and prepositional yearless "for May" resolve cleanly with AI off.
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'Rà soát bút toán bất thường từ ngày 1 tháng 10 năm 2026 đến ngày 31 tháng 10 năm 2026',
      }).month,
    ).toBe('2026-10');
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        language: 'en',
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'Run books health for May',
      }).month,
    ).toBe('2026-05');

    // Ambiguous month clarification surfaces even when keyword fallback does not match.
    const ambiguousUnknownWordingMeter: AiMeter = { admit: async () => {}, record: async () => {} };
    const ambiguousUnknownWording = await withAiScope(
      { orgId: 'org-1', meter: ambiguousUnknownWordingMeter },
      () =>
        planVyToLyDispatch(
          {
            config: { baseURL: 'https://ai.example.com', apiKey: 'test-key', model: 'test-model' },
            generator: async () => ({
              output: {
                kind: 'books_health_and_unusual_entries_pack',
                month: null,
                stage: null,
                readTools: ['ly_unusual_entries'],
                rationale: 'Review ledger anomalies.',
              },
              usage: { inputTokens: 10, outputTokens: 10 },
            }),
          },
          {
            ...FACTS,
            language: 'en',
            todayIso: '2027-01-01',
            defaultMonth: '2027-01',
            taskText: 'Check ledger anomalies for 2026-09 and 2026-10',
          },
        ),
    );
    expect(ambiguousUnknownWording.plan.kind).toBeNull();
    expect(ambiguousUnknownWording.plan.rationale).toContain('accounting month');

    // Space-separated Vietnamese month and year ("tháng 10 2025") preserves the explicit year on AI and fallback paths.
    const spaceSeparatedYearAi = validateVyLyDispatchPlanOutput(
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: '2025-10',
        stage: null,
        readTools: ['ly_unusual_entries'],
        rationale: 'Kiểm tra sức khỏe sổ sách tháng 2025-10.',
      },
      {
        ...FACTS,
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'Kiểm tra sức khỏe sổ sách tháng 10 2025',
      },
    );
    expect(spaceSeparatedYearAi.kind).toBe('ok');
    if (spaceSeparatedYearAi.kind === 'ok') {
      expect(spaceSeparatedYearAi.plan.month).toBe('2025-10');
    }
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'Kiểm tra sức khỏe sổ sách tháng 10 2025',
      }).month,
    ).toBe('2025-10');

    // Quarters ("quý 4/2026") are treated as ambiguous instead of misread as April 2026.
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'Rà soát bút toán bất thường quý 4/2026',
      }).kind,
    ).toBeNull();

    // Relative deadlines ("due this month", "hạn cuối tháng này") never override closed AI months.
    for (const taskText of [
      'Run books health, due this month',
      'Rà soát bút toán bất thường, hạn cuối tháng này',
    ]) {
      const relDeadline = validateVyLyDispatchPlanOutput(
        {
          kind: 'books_health_and_unusual_entries_pack',
          month: '2026-12',
          stage: null,
          readTools: ['ly_unusual_entries'],
          rationale: 'Prepare books health review for 2026-12.',
        },
        {
          ...FACTS,
          language: taskText.startsWith('Run') ? 'en' : 'vi',
          todayIso: '2027-01-01',
          defaultMonth: '2027-01',
          taskText,
        },
      );
      expect(relDeadline.kind, taskText).toBe('ok');
      if (relDeadline.kind === 'ok') {
        expect(relDeadline.plan.month, taskText).toBe('2026-12');
      }
    }

    // Vietnamese slash dates default to DD/MM/YYYY when neither component exceeds 12.
    const viSlashRange = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Rà soát bút toán bất thường từ 01/10/2026 đến 10/10/2026',
    });
    expect(viSlashRange.kind).toBe('books_health_and_unusual_entries_pack');
    expect(viSlashRange.month).toBe('2026-10');

    // Stale yearless month in rationale ("sổ sách tháng 12") is rewritten to match the dispatched month.
    const staleYearlessRationale = validateVyLyDispatchPlanOutput(
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: '2026-10',
        stage: null,
        readTools: ['ly_unusual_entries'],
        rationale: 'Kiểm tra sức khỏe sổ sách tháng 12.',
      },
      {
        ...FACTS,
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'Kiểm tra sức khỏe sổ sách tháng 2026-10',
      },
    );
    expect(staleYearlessRationale.kind).toBe('ok');
    if (staleYearlessRationale.kind === 'ok') {
      expect(staleYearlessRationale.plan.month).toBe('2026-10');
      expect(staleYearlessRationale.plan.rationale).toContain('2026-10');
      expect(staleYearlessRationale.plan.rationale).not.toContain('tháng 12');
    }

    // Vietnamese "sếp" (strips to "sep") is never misread as September on AI or fallback paths.
    const bossWordAi = validateVyLyDispatchPlanOutput(
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: '2026-12',
        stage: null,
        readTools: ['ly_unusual_entries'],
        rationale: 'Kiểm tra sức khỏe sổ sách tháng 2026-12.',
      },
      {
        ...FACTS,
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'Sếp cần kiểm tra sức khỏe sổ sách',
      },
    );
    expect(bossWordAi.kind).toBe('ok');
    if (bossWordAi.kind === 'ok') {
      expect(bossWordAi.plan.month).toBe('2026-12');
    }
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'Sếp cần kiểm tra sức khỏe sổ sách',
      }).month,
    ).toBe('2026-12');

    // Day-first written and MM/YYYY deadlines are stripped on both AI and fallback paths.
    for (const taskText of [
      'Rà soát bút toán bất thường, hạn nộp ngày 5 tháng 1 năm 2027',
      'Rà soát bút toán bất thường, hạn nộp 01/2027',
      'Run books health, due 5 January 2027',
    ]) {
      const deadlineAi = validateVyLyDispatchPlanOutput(
        {
          kind: 'books_health_and_unusual_entries_pack',
          month: '2026-12',
          stage: null,
          readTools: ['ly_unusual_entries'],
          rationale: 'Prepare books health review for 2026-12.',
        },
        {
          ...FACTS,
          language: taskText.startsWith('Run') ? 'en' : 'vi',
          todayIso: '2027-01-01',
          defaultMonth: '2027-01',
          taskText,
        },
      );
      expect(deadlineAi.kind, taskText).toBe('ok');
      if (deadlineAi.kind === 'ok') {
        expect(deadlineAi.plan.month, taskText).toBe('2026-12');
      }
      expect(
        deterministicVyLyDispatchPlanFallback({
          ...FACTS,
          language: taskText.startsWith('Run') ? 'en' : 'vi',
          todayIso: '2027-01-01',
          defaultMonth: '2027-01',
          taskText,
        }).month,
        taskText,
      ).toBe('2026-12');
    }

    // Accounting terms containing "hạn" ("ngắn hạn", "quá hạn") do not erase the following target month.
    for (const taskText of [
      'Rà soát bút toán bất thường vay ngắn hạn tháng 10/2026',
      'Rà soát bút toán bất thường quá hạn tháng 10/2026',
    ]) {
      expect(
        deterministicVyLyDispatchPlanFallback({
          ...FACTS,
          todayIso: '2027-01-01',
          defaultMonth: '2027-01',
          taskText,
        }).month,
        taskText,
      ).toBe('2026-10');
    }

    // Coordinated Vietnamese month lists ("tháng 9 và 10") preserve a valid AI choice for October.
    const coordinatedVi = validateVyLyDispatchPlanOutput(
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: '2026-10',
        stage: null,
        readTools: ['ly_unusual_entries'],
        rationale: 'Kiểm tra sức khỏe sổ sách tháng 2026-10.',
      },
      {
        ...FACTS,
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'Rà soát bút toán bất thường tháng 9 và 10',
      },
    );
    expect(coordinatedVi.kind).toBe('ok');
    if (coordinatedVi.kind === 'ok') {
      expect(coordinatedVi.plan.month).toBe('2026-10');
    }

    // Coordinated Vietnamese month list with trailing year ("tháng 9 và 10 năm 2025", "tháng 9-10 năm 2026").
    const coordinatedTrailingYearAi = validateVyLyDispatchPlanOutput(
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: '2025-10',
        stage: null,
        readTools: ['ly_unusual_entries'],
        rationale: 'Kiểm tra sức khỏe sổ sách tháng 2025-10.',
      },
      {
        ...FACTS,
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'Rà soát bút toán bất thường tháng 9 và 10 năm 2025',
      },
    );
    expect(coordinatedTrailingYearAi.kind).toBe('ok');
    if (coordinatedTrailingYearAi.kind === 'ok') {
      expect(coordinatedTrailingYearAi.plan.month).toBe('2025-10');
    }
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'Rà soát bút toán bất thường tháng 9 và 10 năm 2025',
      }).kind,
    ).toBeNull();
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'Rà soát bút toán bất thường tháng 9-10 năm 2026',
      }).kind,
    ).toBeNull();

    // Alternate explicit-year formats ("tháng 10/25", "tháng 10.2025", "tháng 10 (2025)") preserve 2025-10.
    for (const taskText of [
      'Kiểm tra sức khỏe sổ sách tháng 10/25',
      'Kiểm tra sức khỏe sổ sách tháng 10.2025',
      'Kiểm tra sức khỏe sổ sách tháng 10 (2025)',
    ]) {
      const altYear = validateVyLyDispatchPlanOutput(
        {
          kind: 'books_health_and_unusual_entries_pack',
          month: '2025-10',
          stage: null,
          readTools: ['ly_unusual_entries'],
          rationale: 'Kiểm tra sức khỏe sổ sách tháng 2025-10.',
        },
        {
          ...FACTS,
          todayIso: '2027-01-01',
          defaultMonth: '2027-01',
          taskText,
        },
      );
      expect(altYear.kind, taskText).toBe('ok');
      if (altYear.kind === 'ok') {
        expect(altYear.plan.month, taskText).toBe('2025-10');
      }
    }

    // Account code before "tháng 10" ("tài khoản 131 tháng 10") still resolves to 2026-10.
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'Rà soát bút toán bất thường tài khoản 131 tháng 10',
      }).month,
    ).toBe('2026-10');

    // Bare "hạn 05/01/2027" deadline is stripped while "mua máy 2025" in Vietnamese does not match English May.
    const bareHanAi = validateVyLyDispatchPlanOutput(
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: '2026-12',
        stage: null,
        readTools: ['ly_unusual_entries'],
        rationale: 'Kiểm tra sức khỏe sổ sách tháng 2026-12.',
      },
      {
        ...FACTS,
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'Rà soát bút toán bất thường, hạn 05/01/2027',
      },
    );
    expect(bareHanAi.kind).toBe('ok');
    if (bareHanAi.kind === 'ok') {
      expect(bareHanAi.plan.month).toBe('2026-12');
    }
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'Rà soát bút toán bất thường mua máy 2025',
      }).month,
    ).toBe('2026-12');

    // Yearless month ranges ("tháng 9-10", "tháng 9, 10") are never misread as 2-digit years (e.g. 2010-09).
    for (const taskText of [
      'Rà soát bút toán bất thường tháng 9-10',
      'Rà soát bút toán bất thường tháng 9, 10',
    ]) {
      expect(
        deterministicVyLyDispatchPlanFallback({
          ...FACTS,
          todayIso: '2027-01-01',
          defaultMonth: '2027-01',
          taskText,
        }).kind,
        taskText,
      ).toBeNull();
      const keptOct = validateVyLyDispatchPlanOutput(
        {
          kind: 'books_health_and_unusual_entries_pack',
          month: '2026-10',
          stage: null,
          readTools: ['ly_unusual_entries'],
          rationale: 'Kiểm tra sức khỏe sổ sách tháng 2026-10.',
        },
        {
          ...FACTS,
          todayIso: '2027-01-01',
          defaultMonth: '2027-01',
          taskText,
        },
      );
      expect(keptOct.kind, taskText).toBe('ok');
      if (keptOct.kind === 'ok') {
        expect(keptOct.plan.month, taskText).toBe('2026-10');
      }
    }

    // "tháng 10. 15 bút toán" is never misread as 2015-10, and yearless day-month ranges resolve to October.
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'Rà soát bút toán bất thường tháng 10. 15 bút toán lớn',
      }).month,
    ).toBe('2026-10');
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'Rà soát bút toán bất thường từ ngày 1 tháng 10 đến ngày 31 tháng 10',
      }).month,
    ).toBe('2026-10');
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        language: 'en',
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'Run books health from October 1 to October 31',
      }).month,
    ).toBe('2026-10');

    // Explicit English date ranges with year are stripped before the yearless English month scan.
    const explicitEnglishDateRange = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      language: 'en',
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Review unusual entries for 2025-10 from October 1, 2025 to October 31, 2025',
    });
    expect(explicitEnglishDateRange.kind).toBe('books_health_and_unusual_entries_pack');
    expect(explicitEnglishDateRange.month).toBe('2025-10');

    // AI-off fallback resolves English yearless month, "N tháng trước", and "tháng M năm ngoái".
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        language: 'en',
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'Run books health for October',
      }).month,
    ).toBe('2026-10');
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'Kiểm tra sức khỏe sổ sách 2 tháng trước',
      }).month,
    ).toBe('2026-11');
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        todayIso: '2027-12-15',
        defaultMonth: '2027-12',
        taskText: 'Kiểm tra sức khỏe sổ sách tháng 11 năm ngoái',
      }).month,
    ).toBe('2026-11');

    // Review about supplier payments stays on books-health.
    // Explicit AP and AR payment actions alongside unusual-entries wording must still be rejected as ambiguous.
    const withBothPaymentActions = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Rà soát bút toán bất thường rồi nhắc nợ khách hàng và chi trả nhà cung cấp',
    });
    expect(withBothPaymentActions.kind).toBeNull();

    // Broad "kiem tra so sach" must not hijack a month-end close request.
    const checkThenClose = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Kiểm tra sổ sách rồi chốt sổ tháng 2026-12',
    });
    expect(checkThenClose.kind).toBe('month_end_close_pack');
    expect(checkThenClose.month).toBe('2026-12');

    // Prompt exposes LastEndedMonth and validator clamps undated current-month AI output to LastEndedMonth.
    const undatedFacts = {
      ...FACTS,
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Nhờ Ly kiểm tra sức khỏe sổ sách giúp tôi',
    };
    const builtPrompt = buildVyLyDispatchPlanPrompt(undatedFacts);
    expect(builtPrompt.prompt).toContain('LastEndedMonth: 2026-12');
    expect(builtPrompt.system).toContain('ended month');

    const clamped = validateVyLyDispatchPlanOutput(
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: '2027-01',
        stage: null,
        readTools: ['ly_unusual_entries'],
        rationale: 'Kiểm tra sức khỏe sổ sách tháng 2027-01.',
      },
      undatedFacts,
    );
    expect(clamped.kind).toBe('ok');
    if (clamped.kind === 'ok') {
      expect(clamped.plan.month).toBe('2026-12');
      expect(clamped.plan.rationale).toContain('2026-12');
      expect(clamped.plan.rationale).not.toContain('2027-01');
    }

    // Explicit closed month in task text overrides AI month: null even when rationale names that month.
    const explicitClosedAiNull = validateVyLyDispatchPlanOutput(
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: null,
        stage: null,
        readTools: ['ly_unusual_entries'],
        rationale: 'Run books health review for 2026-10.',
      },
      {
        ...undatedFacts,
        language: 'en',
        taskText: 'Run books health review for 2026-10',
      },
    );
    expect(explicitClosedAiNull.kind).toBe('ok');
    if (explicitClosedAiNull.kind === 'ok') {
      expect(explicitClosedAiNull.plan.month).toBe('2026-10');
      expect(explicitClosedAiNull.plan.rationale).toContain('2026-10');
      expect(explicitClosedAiNull.plan.rationale).not.toContain('2026-12');
    }

    // Matching AI month with stale LastEndedMonth in rationale rewrites rationale to the requested month.
    const matchingMonthStaleRationale = validateVyLyDispatchPlanOutput(
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: '2026-10',
        stage: null,
        readTools: ['ly_unusual_entries'],
        rationale: 'Prepare books health review for 2026-12.',
      },
      {
        ...undatedFacts,
        language: 'en',
        taskText: 'Run books health review for 2026-10',
      },
    );
    expect(matchingMonthStaleRationale.kind).toBe('ok');
    if (matchingMonthStaleRationale.kind === 'ok') {
      expect(matchingMonthStaleRationale.plan.month).toBe('2026-10');
      expect(matchingMonthStaleRationale.plan.rationale).toContain('2026-10');
      expect(matchingMonthStaleRationale.plan.rationale).not.toContain('2026-12');
    }

    // Multi-month task text preserves a valid AI choice that matches one of the named months.
    const multiMonthValidChoice = validateVyLyDispatchPlanOutput(
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: '2026-10',
        stage: null,
        readTools: ['ly_unusual_entries'],
        rationale: 'Kiểm tra sức khỏe sổ sách tháng 2026-10.',
      },
      {
        ...undatedFacts,
        taskText: 'Đã xong tháng 2026-09, giờ kiểm tra sức khỏe sổ sách 2026-10',
      },
    );
    expect(multiMonthValidChoice.kind).toBe('ok');
    if (multiMonthValidChoice.kind === 'ok') {
      expect(multiMonthValidChoice.plan.month).toBe('2026-10');
    }

    // Multi-month task text with ambiguous AI month: null returns none instead of guessing the first month.
    const multiMonthAmbiguous = validateVyLyDispatchPlanOutput(
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: null,
        stage: null,
        readTools: ['ly_unusual_entries'],
        rationale: 'Kiểm tra sức khỏe sổ sách để rà soát.',
      },
      {
        ...undatedFacts,
        taskText: 'Đã xong tháng 2026-09, giờ kiểm tra sức khỏe sổ sách 2026-10',
      },
    );
    expect(multiMonthAmbiguous).toEqual({ kind: 'none', reason: 'ambiguous_month' });

    // Connector-word deadline dates never override a closed AI month or break AI-off routing.
    for (const taskText of [
      'Rà soát bút toán bất thường, hạn nộp ngày 05/01/2027',
      'Rà soát bút toán bất thường, hạn chót 05/01/2027',
      'Rà soát bút toán bất thường tháng trước, trước ngày 05/01/2027',
      'Run books health review, due date is 2027-01-05',
    ]) {
      const aiClosed = validateVyLyDispatchPlanOutput(
        {
          kind: 'books_health_and_unusual_entries_pack',
          month: '2026-12',
          stage: null,
          readTools: ['ly_unusual_entries'],
          rationale: 'Prepare books health review for 2026-12.',
        },
        {
          ...undatedFacts,
          language: taskText.startsWith('Run') ? 'en' : 'vi',
          taskText,
        },
      );
      expect(aiClosed.kind, taskText).toBe('ok');
      if (aiClosed.kind === 'ok') {
        expect(aiClosed.plan.month, taskText).toBe('2026-12');
      }

      const aiOff = deterministicVyLyDispatchPlanFallback({
        ...undatedFacts,
        language: taskText.startsWith('Run') ? 'en' : 'vi',
        taskText,
      });
      expect(aiOff.kind, taskText).toBe('books_health_and_unusual_entries_pack');
      expect(aiOff.month, taskText).toBe('2026-12');
    }

    // Matching relative + explicit month deduplicates cleanly, and yearless Vietnamese month resolves with AI off.
    const fallbackSameRelativeAndExplicit = deterministicVyLyDispatchPlanFallback({
      ...undatedFacts,
      taskText: 'Kiểm tra sức khỏe sổ sách tháng trước (12/2026)',
    });
    expect(fallbackSameRelativeAndExplicit.kind).toBe('books_health_and_unusual_entries_pack');
    expect(fallbackSameRelativeAndExplicit.month).toBe('2026-12');

    const fallbackYearlessVi = deterministicVyLyDispatchPlanFallback({
      ...undatedFacts,
      taskText: 'Kiểm tra sức khỏe sổ sách tháng 10',
    });
    expect(fallbackYearlessVi.kind).toBe('books_health_and_unusual_entries_pack');
    expect(fallbackYearlessVi.month).toBe('2026-10');

    // Full deadline dates (DD/MM/YYYY or YYYY-MM-DD) do not override the AI target accounting month.
    const deadlineDateIgnored = validateVyLyDispatchPlanOutput(
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: '2026-12',
        stage: null,
        readTools: ['ly_unusual_entries'],
        rationale: 'Kiểm tra sức khỏe sổ sách tháng 2026-12.',
      },
      {
        ...undatedFacts,
        taskText: 'Rà soát bút toán bất thường tháng trước, hạn nộp 05/01/2027',
      },
    );
    expect(deadlineDateIgnored.kind).toBe('ok');
    if (deadlineDateIgnored.kind === 'ok') {
      expect(deadlineDateIgnored.plan.month).toBe('2026-12');
    }

    // AI-off deterministic fallback handles same-month date ranges, deadline dates, and ambiguity identically.
    const fallbackDateRange = deterministicVyLyDispatchPlanFallback({
      ...undatedFacts,
      language: 'en',
      taskText: 'Review unusual entries from 2026-10-01 to 2026-10-31',
    });
    expect(fallbackDateRange.kind).toBe('books_health_and_unusual_entries_pack');
    expect(fallbackDateRange.month).toBe('2026-10');

    const fallbackContextPlusRelative = deterministicVyLyDispatchPlanFallback({
      ...undatedFacts,
      taskText: 'Đã xong 2026-09, giờ kiểm tra sức khỏe sổ sách tháng trước',
    });
    expect(fallbackContextPlusRelative.kind).toBeNull();
    expect(fallbackContextPlusRelative.rationale).toContain('nhiều tháng');

    // Relative "tháng trước" / "last month" still clamps an unended AI defaultMonth back to LastEndedMonth.
    const relativePrevMonthClamped = validateVyLyDispatchPlanOutput(
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: '2027-01',
        stage: null,
        readTools: ['ly_unusual_entries'],
        rationale: 'Kiểm tra sức khỏe sổ sách tháng 2027-01.',
      },
      {
        ...undatedFacts,
        taskText: 'Kiểm tra sức khỏe sổ sách tháng trước',
      },
    );
    expect(relativePrevMonthClamped.kind).toBe('ok');
    if (relativePrevMonthClamped.kind === 'ok') {
      expect(relativePrevMonthClamped.plan.month).toBe('2026-12');
      expect(relativePrevMonthClamped.plan.rationale).toContain('2026-12');
      expect(relativePrevMonthClamped.plan.rationale).not.toContain('2027-01');
    }

    // AI-off deterministic fallback shares the same full-date-safe and multi-month rules.
    const fallbackDeadline = deterministicVyLyDispatchPlanFallback({
      ...undatedFacts,
      taskText: 'Rà soát bút toán bất thường tháng trước, hạn nộp 05/01/2027',
    });
    expect(fallbackDeadline.kind).toBe('books_health_and_unusual_entries_pack');
    expect(fallbackDeadline.month).toBe('2026-12');

    const fallbackMultiMonth = deterministicVyLyDispatchPlanFallback({
      ...undatedFacts,
      taskText: 'Đã xong tháng 2026-09, giờ kiểm tra sức khỏe sổ sách 2026-10',
    });
    expect(fallbackMultiMonth.kind).toBeNull();
    expect(fallbackMultiMonth.rationale).toContain('nhiều tháng');

    // Contextual prior month + Vietnamese/relative target month stays in the multi-month branch
    // so a correct AI choice is preserved instead of overridden by the contextual month.
    const contextPlusRelative = validateVyLyDispatchPlanOutput(
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: '2026-12',
        stage: null,
        readTools: ['ly_unusual_entries'],
        rationale: 'Kiểm tra sức khỏe sổ sách tháng 2026-12.',
      },
      {
        ...undatedFacts,
        taskText: 'Đã xong 2026-09, giờ kiểm tra sức khỏe sổ sách tháng trước',
      },
    );
    expect(contextPlusRelative.kind).toBe('ok');
    if (contextPlusRelative.kind === 'ok') {
      expect(contextPlusRelative.plan.month).toBe('2026-12');
    }

    const contextPlusVietnameseMonth = validateVyLyDispatchPlanOutput(
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: '2026-10',
        stage: null,
        readTools: ['ly_unusual_entries'],
        rationale: 'Kiểm tra sức khỏe sổ sách tháng 2026-10.',
      },
      {
        ...undatedFacts,
        taskText: 'Đã xong 2026-09, giờ kiểm tra sổ sách tháng 10 năm 2026',
      },
    );
    expect(contextPlusVietnameseMonth.kind).toBe('ok');
    if (contextPlusVietnameseMonth.kind === 'ok') {
      expect(contextPlusVietnameseMonth.plan.month).toBe('2026-10');
    }

    // Yearless Vietnamese "tháng 10" and English month names ("October 2026") keep the valid AI choice.
    const yearlessViWithRelative = validateVyLyDispatchPlanOutput(
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: '2026-10',
        stage: null,
        readTools: ['ly_unusual_entries'],
        rationale: 'Kiểm tra sức khỏe sổ sách tháng 2026-10.',
      },
      {
        ...undatedFacts,
        taskText: 'Rà soát bút toán bất thường tháng 10 so với tháng trước',
      },
    );
    expect(yearlessViWithRelative.kind).toBe('ok');
    if (yearlessViWithRelative.kind === 'ok') {
      expect(yearlessViWithRelative.plan.month).toBe('2026-10');
    }

    const yearlessViWithContext = validateVyLyDispatchPlanOutput(
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: '2026-10',
        stage: null,
        readTools: ['ly_unusual_entries'],
        rationale: 'Kiểm tra sức khỏe sổ sách tháng 2026-10.',
      },
      {
        ...undatedFacts,
        taskText: 'Đã xong 2026-09, giờ kiểm tra sổ sách tháng 10',
      },
    );
    expect(yearlessViWithContext.kind).toBe('ok');
    if (yearlessViWithContext.kind === 'ok') {
      expect(yearlessViWithContext.plan.month).toBe('2026-10');
    }

    const englishMonthWithRelative = validateVyLyDispatchPlanOutput(
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: '2026-10',
        stage: null,
        readTools: ['ly_unusual_entries'],
        rationale: 'Run books health review for 2026-10.',
      },
      {
        ...undatedFacts,
        language: 'en',
        taskText: 'Run books health for October 2026 and compare with last month',
      },
    );
    expect(englishMonthWithRelative.kind).toBe('ok');
    if (englishMonthWithRelative.kind === 'ok') {
      expect(englishMonthWithRelative.plan.month).toBe('2026-10');
    }

    // Relative / yearless / ordinal-date phrasings resolve accurately for todayIso = 2027-01-01.
    for (const [taskText, aiMonth] of [
      ['Kiểm tra sức khỏe sổ sách 2 tháng trước', '2026-11'],
      ['Kiểm tra sức khỏe sổ sách tháng 10 năm ngoái', '2026-10'],
      ['Run books health for October last year', '2026-10'],
      ['Run books health, due 5th January', '2026-12'],
    ] as const) {
      const preserved = validateVyLyDispatchPlanOutput(
        {
          kind: 'books_health_and_unusual_entries_pack',
          month: aiMonth,
          stage: null,
          readTools: ['ly_unusual_entries'],
          rationale: `Prepare books health review for ${aiMonth}.`,
        },
        {
          ...undatedFacts,
          language: taskText.startsWith('Run') ? 'en' : 'vi',
          taskText,
        },
      );
      expect(preserved.kind, taskText).toBe('ok');
      if (preserved.kind === 'ok') {
        expect(preserved.plan.month, taskText).toBe(aiMonth);
      }
    }

    // Comma-separated English month + year ("October, 2025") and stale worded rationale both reconcile cleanly.
    const commaYear = validateVyLyDispatchPlanOutput(
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: null,
        stage: null,
        readTools: ['ly_unusual_entries'],
        rationale: 'Prepare books health review.',
      },
      {
        ...undatedFacts,
        language: 'en',
        taskText: 'Run books health for October, 2025',
      },
    );
    expect(commaYear.kind).toBe('ok');
    if (commaYear.kind === 'ok') {
      expect(commaYear.plan.month).toBe('2025-10');
    }

    const staleWordedRationale = validateVyLyDispatchPlanOutput(
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: '2026-10',
        stage: null,
        readTools: ['ly_unusual_entries'],
        rationale: 'Prepare books health review for December 2026.',
      },
      {
        ...undatedFacts,
        language: 'en',
        taskText: 'Run books health review for 2026-10',
      },
    );
    expect(staleWordedRationale.kind).toBe('ok');
    if (staleWordedRationale.kind === 'ok') {
      expect(staleWordedRationale.plan.month).toBe('2026-10');
      expect(staleWordedRationale.plan.rationale).toContain('2026-10');
      expect(staleWordedRationale.plan.rationale).not.toContain('December 2026');
    }

    // planVyToLyDispatch with multi-month task text and AI month: null resolves cleanly when
    // rationale names one of the listed months (all listed month figures are allowed).
    const multiMonthMeter: AiMeter = { admit: async () => {}, record: async () => {} };
    const disambiguatedByRationale = await withAiScope(
      { orgId: 'org-1', meter: multiMonthMeter },
      () =>
        planVyToLyDispatch(
          {
            config: { baseURL: 'https://ai.example.com', apiKey: 'test-key', model: 'test-model' },
            generator: async () => ({
              output: {
                kind: 'books_health_and_unusual_entries_pack',
                month: null,
                stage: null,
                readTools: ['ly_unusual_entries'],
                rationale: 'Kiểm tra sức khỏe sổ sách tháng 2026-10.',
              },
              usage: { inputTokens: 20, outputTokens: 20 },
            }),
          },
          {
            ...undatedFacts,
            taskText: 'Đã xong tháng 2026-09, giờ kiểm tra sức khỏe sổ sách 2026-10',
          },
        ),
    );
    expect(disambiguatedByRationale.ai).toBe('used');
    expect(disambiguatedByRationale.fallback).toBe(false);
    expect(disambiguatedByRationale.plan.kind).toBe('books_health_and_unusual_entries_pack');
    expect(disambiguatedByRationale.plan.month).toBe('2026-10');

    // Explicit closed month in task text overrides a different closed month returned by AI.
    const explicitClosedMismatch = validateVyLyDispatchPlanOutput(
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: '2026-12',
        stage: null,
        readTools: ['ly_unusual_entries'],
        rationale: 'Prepare books health review for 2026-12.',
      },
      {
        ...undatedFacts,
        language: 'en',
        taskText: 'Run books health review for 2026-10',
      },
    );
    expect(explicitClosedMismatch.kind).toBe('ok');
    if (explicitClosedMismatch.kind === 'ok') {
      expect(explicitClosedMismatch.plan.month).toBe('2026-10');
      expect(explicitClosedMismatch.plan.rationale).toContain('2026-10');
      expect(explicitClosedMismatch.plan.rationale).not.toContain('2026-12');
    }

    // Explicit current-month request reconciles AI null/closed month so the server rejects MONTH_NOT_ENDED (422).
    const explicitCurrentAiNull = validateVyLyDispatchPlanOutput(
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: null,
        stage: null,
        readTools: ['ly_unusual_entries'],
        rationale: 'Kiểm tra sức khỏe sổ sách tháng 2026-12.',
      },
      { ...undatedFacts, taskText: 'Kiểm tra sức khỏe sổ sách tháng 2027-01' },
    );
    expect(explicitCurrentAiNull.kind).toBe('ok');
    if (explicitCurrentAiNull.kind === 'ok') {
      expect(explicitCurrentAiNull.plan.month).toBe('2027-01');
      expect(explicitCurrentAiNull.plan.rationale).toContain('2027-01');
      expect(explicitCurrentAiNull.plan.rationale).not.toContain('2026-12');
    }

    // Explicit current-month request is preserved so the server rejects MONTH_NOT_ENDED (422).
    const explicitCurrent = validateVyLyDispatchPlanOutput(
      {
        kind: 'books_health_and_unusual_entries_pack',
        month: '2027-01',
        stage: null,
        readTools: ['ly_unusual_entries'],
        rationale: 'Kiểm tra sức khỏe sổ sách tháng 2027-01.',
      },
      { ...undatedFacts, taskText: 'Kiểm tra sức khỏe sổ sách tháng 2027-01' },
    );
    expect(explicitCurrent.kind).toBe('ok');
    if (explicitCurrent.kind === 'ok') {
      expect(explicitCurrent.plan.month).toBe('2027-01');
    }

    const generator = vi.fn();
    const execute = vi.fn(async () => ({
      kind: 'books_health_and_unusual_entries_pack',
      status: 'prepared',
      legalEntityId: '22222222-2222-4222-8222-222222222222',
      idempotencyKey: 'books-health-key-01',
      packKey: null,
      currency: 'VND',
      itemCount: 1,
      totalAmount: '6500000',
      createdProposalIds: ['33333333-3333-4333-8333-333333333333'],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0,
      outboundSendsCreated: 0,
      bankTransfersCreated: 0,
      requiresHumanApproval: true,
      tainted: true,
    }));
    const executeReadTool = vi.fn(async () => ({ ok: true }));

    const out = await orchestrateVyToLyDispatch(
      {
        runtime: makeRuntimePort(
          async () => ({ ...ACTIVE_READINESS, killSwitched: true, readTools: ['ly_unusual_entries'] }),
          execute,
        ),
        config: { baseURL: 'https://ai.example.com', apiKey: 'test-key', model: 'test-model' },
        generator,
        executeReadTool,
      },
      {
        taskText: 'Kiểm tra sức khỏe sổ sách tháng 2026-10',
        idempotencyKey: 'books-health-key-01',
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        runReadPrecheck: true,
      },
    );
    expect(out.status).toBe('prepared');
    expect(out.ai).toBe('off');
    expect(out.dispatched).toBe(true);
    if (out.dispatched) {
      expect(out.killSwitched).toBe(true);
    }
    expect(generator).not.toHaveBeenCalled();
    expect(executeReadTool).toHaveBeenCalledWith('ly_unusual_entries', { month: '2026-10' });
    expect(execute).toHaveBeenCalledWith(
      VY_LY_AGENT_DISPATCH_COMMAND,
      expect.objectContaining({
        kind: 'books_health_and_unusual_entries_pack',
        month: '2026-10',
        idempotencyKey: 'books-health-key-01',
        taintedAiInput: false,
      }),
      'books-health-key-01',
    );
  });

  it('Wave 45-2: routes bad_debt_and_cash_forecast_pack deterministically with AI off, allows 13-week rationale figure, and gates optional AI note (#14189)', async () => {
    const viRoute = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Nhờ Ly tổng hợp dự phòng nợ xấu TK 2293 và cảnh báo thiếu hụt tiền 13 tuần',
    });
    expect(viRoute.kind).toBe('bad_debt_and_cash_forecast_pack');
    expect(viRoute.month).toBeNull();
    expect(viRoute.readTools).toEqual(['ly_cash_forecast', 'ly_receivables_aging']);

    const enRoute = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      language: 'en',
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Check bad debt provision and 13-week cash shortfall risk',
    });
    expect(enRoute.kind).toBe('bad_debt_and_cash_forecast_pack');

    // AP/AR action verbs still win cleanly over bad-debt/cash keywords.
    const arActionWins = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      taskText: 'Nhắc nợ khách hàng có nguy cơ nợ xấu',
    });
    expect(arActionWins.kind).toBe('ar_reminder_drafts');

    // Weak cash-forecast phrasing must not hijack a month-end close request.
    const closeWinsOverWeakForecast = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Chốt sổ tháng 12 và dự báo dòng tiền',
    });
    expect(closeWinsOverWeakForecast.kind).toBe('month_end_close_pack');
    expect(closeWinsOverWeakForecast.month).toBe('2027-01');

    // English generic cash forecast routing works with AI off without overriding month-end close.
    const enWeakCashForecast = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      language: 'en',
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Prepare a cash flow forecast',
    });
    expect(enWeakCashForecast.kind).toBe('bad_debt_and_cash_forecast_pack');

    const enCloseWinsOverCashForecast = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      language: 'en',
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Close month-end 2026-12 and prepare a cash forecast',
    });
    expect(enCloseWinsOverCashForecast.kind).toBe('month_end_close_pack');
    expect(enCloseWinsOverCashForecast.month).toBe('2026-12');

    // "khó đối chiếu" (hard to reconcile) must stay routed to bank_unmatched_triage_pack, not bad debt.
    const hardToReconcileBank = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Phân loại sao kê khó đối chiếu',
    });
    expect(hardToReconcileBank.kind).toBe('bank_unmatched_triage_pack');

    const hardToReconcileDoubleSpace = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Phân loại sao kê khó đối  chiếu',
    });
    expect(hardToReconcileDoubleSpace.kind).toBe('bank_unmatched_triage_pack');

    const hardToReconcileSoat = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Phân loại sao kê khó đối soát',
    });
    expect(hardToReconcileSoat.kind).toBe('bank_unmatched_triage_pack');

    const genuineDoubtfulDebt = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Rà soát khoản phải thu khó đòi cuối tháng',
    });
    expect(genuineDoubtfulDebt.kind).toBe('bad_debt_and_cash_forecast_pack');

    const genuineDoubtfulDebtThisAfternoon = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Rà soát khoản phải thu khó đòi chiều nay',
    });
    expect(genuineDoubtfulDebtThisAfternoon.kind).toBe('bad_debt_and_cash_forecast_pack');

    // Non-close Vietnamese homophones ("hợp đồng ký", "hoạt động kỳ", "chốt số dự phòng") stay on bad-debt pack.
    for (const taskText of [
      'Kiểm tra nợ xấu các hợp đồng ký năm ngoái',
      'Thiếu hụt tiền mặt từ hoạt động kỳ này',
      'Chốt số dự phòng nợ xấu',
    ]) {
      const res = deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText,
      });
      expect(res.kind, taskText).toBe('bad_debt_and_cash_forecast_pack');
    }

    // Combining explicit month-end close phrasing with bad-debt terms asks for clarification (null).
    for (const [language, taskText] of [
      ['vi', 'Chốt sổ tháng 12 và kiểm tra nợ xấu'],
      ['vi', 'Đóng kỳ kế toán tháng 12 và dự phòng nợ xấu'],
      ['en', 'Close month-end 2026-12 and check bad debt'],
      ['en', 'Run month-end close pack and doubtful debt provision'],
      ['en', 'Run month-end closing and check bad debt'],
      ['en', 'Close December books and check bad debt'],
      ['en', 'Close the December month-end and review doubtful debt'],
    ] as const) {
      const res = deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        language,
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText,
      });
      expect(res.kind, taskText).toBeNull();
    }

    // Figure "13" is accepted in AI rationale only for bad_debt_and_cash_forecast_pack.
    const valid13 = validateVyLyDispatchPlanOutput(
      {
        kind: 'bad_debt_and_cash_forecast_pack',
        month: null,
        stage: null,
        readTools: ['ly_cash_forecast', 'ly_receivables_aging'],
        rationale: 'Prepare bad-debt allowance and 13-week cash shortfall brief.',
      },
      { ...FACTS, language: 'en', todayIso: '2027-01-01', defaultMonth: '2027-01' },
    );
    expect(valid13.kind).toBe('ok');

    const refused13OtherKind = validateVyLyDispatchPlanOutput(
      {
        kind: 'month_end_close_pack',
        month: '2026-12',
        stage: null,
        readTools: ['ly_month_close'],
        rationale: 'Prepare 13-week close pack.',
      },
      { ...FACTS, language: 'en', todayIso: '2027-01-01', defaultMonth: '2027-01' },
    );
    expect(refused13OtherKind).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });

    const explainCashForecast = vi.fn(async () => 'Watch liquidity cushion next week.');
    const execute = vi.fn(async () => ({
      kind: 'bad_debt_and_cash_forecast_pack',
      status: 'prepared',
      legalEntityId: '22222222-2222-4222-8222-222222222222',
      idempotencyKey: 'bdc-pack-key-001',
      packKey: null,
      currency: 'VND',
      itemCount: 3,
      totalAmount: '3500000',
      createdProposalIds: ['33333333-3333-4333-8333-333333333333'],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0,
      outboundSendsCreated: 0,
      bankTransfersCreated: 0,
      requiresHumanApproval: true,
      tainted: true,
    }));

    const out = await orchestrateVyToLyDispatch(
      {
        runtime: makeRuntimePort(
          async (name) => (name === VY_LY_AGENT_READINESS_QUERY ? ACTIVE_READINESS : null),
          execute,
        ),
        config: { baseURL: 'https://ai.example.com', apiKey: 'test-key', model: 'test-model' },
        explainCashForecast,
        generator: async () => ({
          output: {
            kind: 'bad_debt_and_cash_forecast_pack',
            month: null,
            stage: null,
            readTools: ['ly_cash_forecast'],
            rationale: 'Prepare bad-debt and 13-week cash forecast brief.',
          },
          usage: { inputTokens: 80, outputTokens: 30 },
        }),
      },
      {
        taskText: 'Check bad debt and 13-week cash shortfall',
        idempotencyKey: 'bdc-pack-key-001',
        language: 'en',
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
      },
    );
    expect(out.status).toBe('prepared');
    expect(out.dispatched).toBe(true);
    expect(explainCashForecast).toHaveBeenCalledTimes(1);
    if (out.dispatched) {
      expect(out.cashRiskNote).toBe('Watch liquidity cushion next week.');
      expect(out.tainted).toBe(true);
    }

    // Kill switch skips both planner and explainCashForecast.
    explainCashForecast.mockClear();
    const killOut = await orchestrateVyToLyDispatch(
      {
        runtime: makeRuntimePort(
          async (name) =>
            name === VY_LY_AGENT_READINESS_QUERY
              ? { ...ACTIVE_READINESS, killSwitched: true }
              : null,
          execute,
        ),
        config: { baseURL: 'https://ai.example.com', apiKey: 'test-key', model: 'test-model' },
        explainCashForecast,
        generator: async () => {
          throw new Error('must not run while kill switched');
        },
      },
      {
        taskText: 'Check bad debt and 13-week cash shortfall',
        idempotencyKey: 'bdc-pack-key-002',
        language: 'en',
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
      },
    );
    expect(killOut.status).toBe('prepared');
    expect(killOut.ai).toBe('off');
    expect(explainCashForecast).not.toHaveBeenCalled();
  });

  it('Wave 46-2: routes cit_evidence_and_expense_variance_pack deterministically with AI off (monthly & quarterly), guards collisions, and validates period (#14245)', async () => {
    const viMonthly = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Kiểm tra chứng từ TNDN và biến động chi phí tháng 10/2026',
    });
    expect(viMonthly.kind).toBe('cit_evidence_and_expense_variance_pack');
    expect(viMonthly.month).toBe('2026-10');
    expect(viMonthly.readTools).toEqual(['ly_expense_variance']);

    const viQuarterly = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Rà soát hồ sơ chi phí được trừ TNDN quý 3/2026',
    });
    expect(viQuarterly.kind).toBe('cit_evidence_and_expense_variance_pack');
    expect(viQuarterly.month).toBe('2026-Q3');

    const viNoPeriod = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Kiểm tra chứng từ TNDN',
    });
    expect(viNoPeriod.kind).toBe('cit_evidence_and_expense_variance_pack');
    expect(viNoPeriod.month).toBe('2026-12');

    const enRoute = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      language: 'en',
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Prepare CIT evidence and top expense variance for 2026-Q4',
    });
    expect(enRoute.kind).toBe('cit_evidence_and_expense_variance_pack');
    expect(enRoute.month).toBe('2026-Q4');

    // Recurring expense variance phrase must keep routing to Pack #5.
    const recurringWins = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Biến động chi phí định kỳ tháng 10/2026',
    });
    expect(recurringWins.kind).toBe('recurring_expense_draft_pack');

    // Ambiguous multiple months ask for clarification (null).
    const multiMonth = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Kiểm tra biến động chi phí tháng 9 và tháng 10 năm 2026',
    });
    expect(multiMonth.kind).toBeNull();

    // Yearless quarter in Feb 2027 must pick the most recent ENDED quarter (2026-Q4, not 2027-Q4).
    const yearlessQ4Feb = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      todayIso: '2027-02-15',
      defaultMonth: '2027-02',
      taskText: 'Rà soát chứng từ TNDN quý 4',
    });
    expect(yearlessQ4Feb.kind).toBe('cit_evidence_and_expense_variance_pack');
    expect(yearlessQ4Feb.month).toBe('2026-Q4');

    // Multi-quarter request asks for clarification instead of silently picking the first quarter.
    const multiQuarter = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Kiểm tra biến động chi phí quý 2/2026 và quý 3/2026',
    });
    expect(multiQuarter.kind).toBeNull();

    // Explicit month-end close combined with expense comparison asks for clarification.
    const closeAndVariance = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Khóa sổ tháng 10/2026 và so sánh chi phí',
    });
    expect(closeAndVariance.kind).toBeNull();

    // Extended quarter wordings: "quarter 3/2026", Roman numerals, "quý trước", "last quarter".
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        language: 'en',
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'Check CIT evidence for quarter 3/2026',
      }).month,
    ).toBe('2026-Q3');
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'Rà soát chứng từ TNDN quý III/2026',
      }).month,
    ).toBe('2026-Q3');
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Kiểm tra chứng từ TNDN quý trước',
      }).month,
    ).toBe('2026-Q4');
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        language: 'en',
        todayIso: '2027-04-15',
        defaultMonth: '2027-04',
        taskText: 'CIT evidence for last quarter',
      }).month,
    ).toBe('2027-Q1');
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Kiểm tra chứng từ TNDN quý X',
      }).kind,
    ).toBeNull();

    // Vietnamese homonyms ("theo quy định", "quy trình", "quỹ", "quý công ty") must NOT be misread as quarters.
    for (const taskText of [
      'Kiểm tra chứng từ TNDN theo quy định tháng 10/2026',
      'Rà soát chứng từ TNDN theo quy trình kế toán tháng 10/2026',
      'Kiểm tra chứng từ TNDN và biến động chi phí quỹ tháng 10/2026',
      'Báo cáo chứng từ TNDN của quý công ty tháng 10/2026',
    ]) {
      const res = deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText,
      });
      expect(res.kind, taskText).toBe('cit_evidence_and_expense_variance_pack');
      expect(res.month, taskText).toBe('2026-10');
    }

    // Compact 2-digit year and relative previous year quarters keep their explicit year.
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'Rà soát chứng từ TNDN quý 3/25',
      }).month,
    ).toBe('2025-Q3');
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        todayIso: '2026-11-30',
        defaultMonth: '2026-11',
        taskText: 'Rà soát chứng từ TNDN quý 3 năm ngoái',
      }).month,
    ).toBe('2025-Q3');
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        language: 'en',
        todayIso: '2026-11-30',
        defaultMonth: '2026-11',
        taskText: 'CIT evidence for Q3 last year',
      }).month,
    ).toBe('2025-Q3');
    const validatorLastYear = validateVyLyDispatchPlanOutput(
      {
        kind: 'cit_evidence_and_expense_variance_pack',
        month: '2026-Q3',
        stage: null,
        readTools: ['ly_expense_variance'],
        rationale: 'Prepare CIT evidence brief for 2026-Q3.',
      },
      {
        ...FACTS,
        language: 'en',
        todayIso: '2026-11-30',
        defaultMonth: '2026-11',
        taskText: 'CIT evidence for Q3 last year',
      },
    );
    expect(validatorLastYear.kind).toBe('ok');
    if (validatorLastYear.kind === 'ok') {
      expect(validatorLastYear.plan.month).toBe('2025-Q3');
    }

    // Bare year, coordinated quarter list, and unended current month return clarification (null).
    for (const taskText of [
      'Kiểm tra chứng từ TNDN năm 2026',
      'Kiểm tra biến động chi phí quý 3 và 4 năm 2026',
      'Biến động chi phí tháng này',
      'Rà soát chứng từ TNDN quý 4 năm nay',
      'CIT evidence for Q4 this year',
      'Kiểm tra biến động chi phí tháng 12 năm nay',
    ]) {
      expect(
        deterministicVyLyDispatchPlanFallback({
          ...FACTS,
          language: taskText.startsWith('CIT') ? 'en' : 'vi',
          todayIso: '2026-11-30',
          defaultMonth: '2026-11',
          taskText,
        }).kind,
        taskText,
      ).toBeNull();
    }

    // Year-first, "of", comma, and parenthesised quarter wordings preserve explicit year 2025.
    for (const taskText of [
      'Rà soát chứng từ TNDN năm 2025 quý 3',
      'CIT evidence for 2025 Q3',
      'CIT evidence for Q3 of 2025',
      'Rà soát chứng từ TNDN quý 3, 2025',
      'Rà soát chứng từ TNDN quý 3 (2025)',
    ]) {
      const language = taskText.startsWith('CIT') ? 'en' : 'vi';
      const fb = deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        language,
        todayIso: '2026-11-30',
        defaultMonth: '2026-11',
        taskText,
      });
      expect(fb.month, taskText).toBe('2025-Q3');
      const val = validateVyLyDispatchPlanOutput(
        {
          kind: 'cit_evidence_and_expense_variance_pack',
          month: '2026-Q3',
          stage: null,
          readTools: ['ly_expense_variance'],
          rationale: 'Prepare CIT evidence brief for 2026-Q3.',
        },
        { ...FACTS, language, todayIso: '2026-11-30', defaultMonth: '2026-11', taskText },
      );
      expect(val.kind, taskText).toBe('ok');
      if (val.kind === 'ok') {
        expect(val.plan.month, taskText).toBe('2025-Q3');
      }
    }

    // Bare year-only requests (without "năm") ask for clarification on both AI-off and AI-on paths.
    for (const taskText of [
      'CIT evidence for 2025',
      'Kiểm tra chứng từ TNDN 2025',
      'Kiểm tra chứng từ TNDN năm ngoái',
      'CIT evidence last year',
    ]) {
      const language = taskText.startsWith('CIT') ? 'en' : 'vi';
      expect(
        deterministicVyLyDispatchPlanFallback({
          ...FACTS,
          language,
          todayIso: '2027-01-15',
          defaultMonth: '2027-01',
          taskText,
        }).kind,
        taskText,
      ).toBeNull();
      expect(
        validateVyLyDispatchPlanOutput(
          {
            kind: 'cit_evidence_and_expense_variance_pack',
            month: '2026-12',
            stage: null,
            readTools: ['ly_expense_variance'],
            rationale: 'Prepare CIT evidence brief for 2026-12.',
          },
          { ...FACTS, language, todayIso: '2027-01-15', defaultMonth: '2027-01', taskText },
        ),
        taskText,
      ).toEqual({ kind: 'none', reason: 'ambiguous_month' });
    }

    // Unrelated decree/deadline years must not make an explicit period ambiguous.
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Kiểm tra chứng từ TNDN tháng 10/2026 theo Nghị định 320/2025',
      }).month,
    ).toBe('2026-10');
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        language: 'en',
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'CIT evidence for October 2026, due January 20, 2027',
      }).month,
    ).toBe('2026-10');

    // Comparison baseline clauses ("so với", "với tháng ...") extract only the target period.
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'So sánh chi phí tháng 10/2026 với tháng 9/2026',
      }).month,
    ).toBe('2026-10');
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Biến động chi phí quý 3/2026 so với quý 2/2026',
      }).month,
    ).toBe('2026-Q3');

    // Year-over-year relative-year baselines must NOT bleed into the target period.
    for (const [language, todayIso, taskText, expected] of [
      ['vi', '2026-12-15', 'Biến động chi phí tháng 10 so với tháng 10 năm ngoái', '2026-10'],
      ['en', '2026-12-15', 'Expense variance Q3 vs Q3 last year', '2026-Q3'],
      ['vi', '2027-01-15', 'So sánh chi phí tháng 11 với tháng 10 năm nay', '2026-11'],
      ['en', '2027-01-15', 'Expense variance for October 2026 vs September 2026', '2026-10'],
    ] as const) {
      const fb = deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        language,
        todayIso,
        defaultMonth: todayIso.slice(0, 7),
        taskText,
      });
      expect(fb.month, taskText).toBe(expected);
      const val = validateVyLyDispatchPlanOutput(
        {
          kind: 'cit_evidence_and_expense_variance_pack',
          month: '2025-10',
          stage: null,
          readTools: ['ly_expense_variance'],
          rationale: 'Prepare CIT evidence brief for 2025-10.',
        },
        { ...FACTS, language, todayIso, defaultMonth: todayIso.slice(0, 7), taskText },
      );
      expect(val.kind, taskText).toBe('ok');
      if (val.kind === 'ok') {
        expect(val.plan.month, taskText).toBe(expected);
      }
    }

    // Rolling-average baselines ("so với trung bình 3 tháng trước") are ignored, not read as target months.
    const avgNoPeriod = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      todayIso: '2027-01-15',
      defaultMonth: '2027-01',
      taskText: 'Biến động chi phí so với trung bình 3 tháng trước',
    });
    expect(avgNoPeriod.month).toBe('2026-12');
    const avgNoPeriodVal = validateVyLyDispatchPlanOutput(
      {
        kind: 'cit_evidence_and_expense_variance_pack',
        month: '2026-12',
        stage: null,
        readTools: ['ly_expense_variance'],
        rationale: 'Prepare CIT evidence brief for 2026-12.',
      },
      {
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Biến động chi phí so với trung bình 3 tháng trước',
      },
    );
    expect(avgNoPeriodVal.kind).toBe('ok');
    if (avgNoPeriodVal.kind === 'ok') {
      expect(avgNoPeriodVal.plan.month).toBe('2026-12');
    }
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Biến động chi phí tháng 10/2026 so với trung bình 3 tháng trước',
      }).month,
    ).toBe('2026-10');

    // Legal citations with 1-12 decree numbers are not misread as months.
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Kiểm tra chứng từ TNDN theo Nghị định 12/2015/NĐ-CP',
      }).month,
    ).toBe('2026-12');
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Kiểm tra chứng từ TNDN tháng 10/2026 theo Nghị định 12/2015/NĐ-CP',
      }).month,
    ).toBe('2026-10');

    // In VI mode, unparsed English month names leave a stray year and ask for clarification.
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        language: 'vi',
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'CIT evidence for October 2026',
      }).kind,
    ).toBeNull();

    // Bare N-month-ago baselines and YoY "cùng kỳ năm ngoái" / "same quarter last year" baselines are stripped.
    for (const [language, taskText, expected] of [
      ['vi', 'Biến động chi phí so với 3 tháng trước', '2026-12'],
      ['en', 'Expense variance vs 3 months ago', '2026-12'],
      ['vi', 'Biến động chi phí tháng 10/2026 so với 3 tháng trước', '2026-10'],
      ['vi', 'Biến động chi phí tháng 10 so với cùng kỳ năm ngoái', '2026-10'],
      ['en', 'Expense variance Q3 2026 vs same quarter last year', '2026-Q3'],
    ] as const) {
      expect(
        deterministicVyLyDispatchPlanFallback({
          ...FACTS,
          language,
          todayIso: '2027-01-15',
          defaultMonth: '2027-01',
          taskText,
        }).month,
        taskText,
      ).toBe(expected);
      const val = validateVyLyDispatchPlanOutput(
        {
          kind: 'cit_evidence_and_expense_variance_pack',
          month: expected,
          stage: null,
          readTools: ['ly_expense_variance'],
          rationale: `Prepare CIT evidence brief for ${expected}.`,
        },
        { ...FACTS, language, todayIso: '2027-01-15', defaultMonth: '2027-01', taskText },
      );
      expect(val.kind, taskText).toBe('ok');
      if (val.kind === 'ok') expect(val.plan.month, taskText).toBe(expected);
    }

    // Rationale mentioning a different period than the dispatched month is regenerated.
    const mismatchedRationale = validateVyLyDispatchPlanOutput(
      {
        kind: 'cit_evidence_and_expense_variance_pack',
        month: null,
        stage: null,
        readTools: ['ly_expense_variance'],
        rationale: 'Prepare CIT evidence brief for 2027-01.',
      },
      {
        ...FACTS,
        language: 'en',
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Check CIT evidence',
      },
    );
    expect(mismatchedRationale.kind).toBe('ok');
    if (mismatchedRationale.kind === 'ok') {
      expect(mismatchedRationale.plan.month).toBe('2026-12');
      expect(mismatchedRationale.plan.rationale).toContain('2026-12');
      expect(mismatchedRationale.plan.rationale).not.toContain('2027-01');
    }

    // Validator accepts YYYY-Qn for cit_evidence_and_expense_variance_pack and rejects out-of-range 2100-01.
    const okQuarter = validateVyLyDispatchPlanOutput(
      {
        kind: 'cit_evidence_and_expense_variance_pack',
        month: '2026-Q3',
        stage: null,
        readTools: ['ly_expense_variance'],
        rationale: 'Prepare CIT evidence and expense variance brief for 2026-Q3.',
      },
      { ...FACTS, language: 'en', todayIso: '2027-01-01', defaultMonth: '2027-01' },
    );
    expect(okQuarter.kind).toBe('ok');

    // Enforce task period over AI null, mismatched ended month, or wrong unended AI month.
    const aiNullTaskQuarter = validateVyLyDispatchPlanOutput(
      {
        kind: 'cit_evidence_and_expense_variance_pack',
        month: null,
        stage: null,
        readTools: ['ly_expense_variance'],
        rationale: 'Prepare CIT evidence brief.',
      },
      {
        ...FACTS,
        language: 'en',
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Check CIT evidence for 2026-Q3',
      },
    );
    expect(aiNullTaskQuarter.kind).toBe('ok');
    if (aiNullTaskQuarter.kind === 'ok') {
      expect(aiNullTaskQuarter.plan.month).toBe('2026-Q3');
    }

    const aiMismatchTaskQuarter = validateVyLyDispatchPlanOutput(
      {
        kind: 'cit_evidence_and_expense_variance_pack',
        month: '2026-09',
        stage: null,
        readTools: ['ly_expense_variance'],
        rationale: 'Prepare CIT evidence brief for 2026-09.',
      },
      {
        ...FACTS,
        language: 'en',
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Check CIT evidence for 2026-Q3',
      },
    );
    expect(aiMismatchTaskQuarter.kind).toBe('ok');
    if (aiMismatchTaskQuarter.kind === 'ok') {
      expect(aiMismatchTaskQuarter.plan.month).toBe('2026-Q3');
    }

    const aiAmbiguousMultiQuarter = validateVyLyDispatchPlanOutput(
      {
        kind: 'cit_evidence_and_expense_variance_pack',
        month: '2026-Q2',
        stage: null,
        readTools: ['ly_expense_variance'],
        rationale: 'Prepare CIT evidence brief for 2026-Q2.',
      },
      {
        ...FACTS,
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Kiểm tra biến động chi phí quý 2/2026 và quý 3/2026',
      },
    );
    expect(aiAmbiguousMultiQuarter).toEqual({ kind: 'none', reason: 'ambiguous_month' });

    const aiWrongUnendedTaskEnded = validateVyLyDispatchPlanOutput(
      {
        kind: 'cit_evidence_and_expense_variance_pack',
        month: '2027-01',
        stage: null,
        readTools: ['ly_expense_variance'],
        rationale: 'Prepare CIT evidence brief for 2027-01.',
      },
      {
        ...FACTS,
        language: 'en',
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Check CIT evidence for 2026-10',
      },
    );
    expect(aiWrongUnendedTaskEnded.kind).toBe('ok');
    if (aiWrongUnendedTaskEnded.kind === 'ok') {
      expect(aiWrongUnendedTaskEnded.plan.month).toBe('2026-10');
    }

    // When task names no period and AI returns an unended or older ended period, validator forces LastEndedMonth (#14282).
    const clampedMonth = validateVyLyDispatchPlanOutput(
      {
        kind: 'cit_evidence_and_expense_variance_pack',
        month: '2027-01',
        stage: null,
        readTools: ['ly_expense_variance'],
        rationale: 'Prepare CIT evidence brief for 2027-01.',
      },
      { ...FACTS, language: 'en', todayIso: '2027-01-15', defaultMonth: '2027-01', taskText: 'Check CIT evidence' },
    );
    expect(clampedMonth.kind).toBe('ok');
    if (clampedMonth.kind === 'ok') {
      expect(clampedMonth.plan.month).toBe('2026-12');
      expect(clampedMonth.plan.rationale).toContain('2026-12');
      expect(clampedMonth.plan.rationale).not.toContain('2027-01');
    }

    const clampedOlderQuarter = validateVyLyDispatchPlanOutput(
      {
        kind: 'cit_evidence_and_expense_variance_pack',
        month: '2026-Q3',
        stage: null,
        readTools: ['ly_expense_variance'],
        rationale: 'Prepare CIT evidence brief for 2026-Q3.',
      },
      { ...FACTS, language: 'en', todayIso: '2027-01-15', defaultMonth: '2027-01', taskText: 'Check CIT evidence' },
    );
    expect(clampedOlderQuarter.kind).toBe('ok');
    if (clampedOlderQuarter.kind === 'ok') {
      expect(clampedOlderQuarter.plan.month).toBe('2026-12');
      expect(clampedOlderQuarter.plan.rationale).toContain('2026-12');
      expect(clampedOlderQuarter.plan.rationale).not.toContain('2026-Q3');
    }

    const clampedOlderMonthNoPeriodRationale = validateVyLyDispatchPlanOutput(
      {
        kind: 'cit_evidence_and_expense_variance_pack',
        month: '2026-10',
        stage: null,
        readTools: ['ly_expense_variance'],
        rationale: 'Check CIT deductibility evidence.',
      },
      { ...FACTS, language: 'en', todayIso: '2027-01-15', defaultMonth: '2027-01', taskText: 'Check CIT evidence' },
    );
    expect(clampedOlderMonthNoPeriodRationale.kind).toBe('ok');
    if (clampedOlderMonthNoPeriodRationale.kind === 'ok') {
      expect(clampedOlderMonthNoPeriodRationale.plan.month).toBe('2026-12');
      expect(clampedOlderMonthNoPeriodRationale.plan.rationale).toContain('2026-12');
    }

    // When task explicitly names an unended current quarter, validator returns clarification (none / unended_period).
    const unendedQuarter = validateVyLyDispatchPlanOutput(
      {
        kind: 'cit_evidence_and_expense_variance_pack',
        month: '2027-Q1',
        stage: null,
        readTools: ['ly_expense_variance'],
        rationale: 'Prepare CIT evidence brief for 2027-Q1.',
      },
      {
        ...FACTS,
        language: 'en',
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'Check CIT evidence for 2027-Q1',
      },
    );
    expect(unendedQuarter).toEqual({ kind: 'none', reason: 'unended_period' });

    const refused2100 = validateVyLyDispatchPlanOutput(
      {
        kind: 'cit_evidence_and_expense_variance_pack',
        month: '2100-01',
        stage: null,
        readTools: ['ly_expense_variance'],
        rationale: 'Prepare CIT evidence brief.',
      },
      { ...FACTS, language: 'en', todayIso: '2027-01-01', defaultMonth: '2027-01' },
    );
    expect(refused2100).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });

    // Orchestrator dispatches cleanly with AI off and runs ly_expense_variance precheck on quarter end month (2026-09).
    const executeReadTool = vi.fn(async () => ({ lines: [] }));
    const execute = vi.fn(async () => ({
      kind: 'cit_evidence_and_expense_variance_pack',
      status: 'prepared',
      legalEntityId: '22222222-2222-4222-8222-222222222222',
      idempotencyKey: 'cit-pack-key-001',
      packKey: null,
      currency: 'VND',
      itemCount: 2,
      totalAmount: '25000000',
      createdProposalIds: ['33333333-3333-4333-8333-333333333333'],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0,
      outboundSendsCreated: 0,
      bankTransfersCreated: 0,
      requiresHumanApproval: true,
      tainted: true,
    }));
    const out = await orchestrateVyToLyDispatch(
      {
        runtime: makeRuntimePort(
          async (name) => (name === VY_LY_AGENT_READINESS_QUERY ? ACTIVE_READINESS : null),
          execute,
        ),
        executeReadTool,
        config: null,
      },
      {
        taskText: 'Kiểm tra chứng từ TNDN quý 3/2026',
        idempotencyKey: 'cit-pack-key-001',
        language: 'vi',
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        runReadPrecheck: true,
      },
    );
    expect(out.status).toBe('prepared');
    expect(out.ai).toBe('off');
    expect(executeReadTool).toHaveBeenCalledWith('ly_expense_variance', { month: '2026-09' });
    expect(execute).toHaveBeenCalledWith(
      'finance.vy_ly.dispatch',
      expect.objectContaining({
        kind: 'cit_evidence_and_expense_variance_pack',
        period: '2026-Q3',
      }),
      'cit-pack-key-001',
    );
  });

  it('Wave 47-3: routes working_capital_and_inventory_health_pack deterministically with AI off (VI/EN), guards collisions, and validates period/top-3 rationale (#14273)', async () => {
    const baseFacts = {
      language: 'vi' as const,
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      currency: 'VND',
    };

    const viQuarterly = deterministicVyLyDispatchPlanFallback({
      ...baseFacts,
      taskText: 'Lập báo cáo vốn lưu động DSO DPO và sức khỏe tồn kho quý 3/2026',
    });
    expect(viQuarterly.kind).toBe('working_capital_and_inventory_health_pack');
    expect(viQuarterly.month).toBe('2026-Q3');
    expect(viQuarterly.readTools).toEqual(['ly_receivables_aging', 'ly_payables_open']);

    const viLive = deterministicVyLyDispatchPlanFallback({
      ...baseFacts,
      taskText: 'Kiểm tra hàng tồn kho chậm luân chuyển, top 3 công nợ và dự phòng 2294 theo Thông tư 48/2019/TT-BTC',
    });
    expect(viLive.kind).toBe('working_capital_and_inventory_health_pack');
    expect(viLive.month).toBeNull();

    const viYearly = deterministicVyLyDispatchPlanFallback({
      ...baseFacts,
      taskText: 'Báo cáo vốn lưu động năm 2026 theo Thông tư 48/2019/TT-BTC',
    });
    expect(viYearly.kind).toBe('working_capital_and_inventory_health_pack');
    expect(viYearly.month).toBe('2026');

    const enRoute = deterministicVyLyDispatchPlanFallback({
      ...baseFacts,
      language: 'en',
      taskText: 'Prepare working capital DSO/DPO, top-3 concentration, and slow-moving inventory health briefing for 2026-11',
    });
    expect(enRoute.kind).toBe('working_capital_and_inventory_health_pack');
    expect(enRoute.month).toBe('2026-11');

    // Mid-quarter yearless quarter resolves to the current started quarter (NOT prior year).
    const midQuarterFacts = {
      language: 'vi' as const,
      todayIso: '2026-11-15',
      defaultMonth: '2026-11',
      currency: 'VND',
    };
    const currentQuarterVi = deterministicVyLyDispatchPlanFallback({
      ...midQuarterFacts,
      taskText: 'Báo cáo vốn lưu động quý 4',
    });
    expect(currentQuarterVi.kind).toBe('working_capital_and_inventory_health_pack');
    expect(currentQuarterVi.month).toBe('2026-Q4');

    const currentQuarterAi = validateVyLyDispatchPlanOutput(
      {
        kind: 'working_capital_and_inventory_health_pack',
        month: '2026-Q4',
        stage: null,
        readTools: ['ly_receivables_aging', 'ly_payables_open'],
        rationale: 'Prepare review-only working capital (top-3 concentration) and inventory health brief for 2026-Q4.',
      },
      { ...midQuarterFacts, language: 'en', taskText: 'Working capital Q4' },
    );
    expect(currentQuarterAi.kind).toBe('ok');
    if (currentQuarterAi.kind === 'ok') {
      expect(currentQuarterAi.plan.month).toBe('2026-Q4');
    }

    // Relative-year phrases map cleanly to current / previous year.
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...midQuarterFacts,
        taskText: 'Báo cáo vốn lưu động năm nay',
      }).month,
    ).toBe('2026');
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...midQuarterFacts,
        taskText: 'Báo cáo vốn lưu động năm ngoái',
      }).month,
    ).toBe('2025');
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...midQuarterFacts,
        language: 'en',
        taskText: 'Working capital this year',
      }).month,
    ).toBe('2026');
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...midQuarterFacts,
        language: 'en',
        taskText: 'Working capital may tighten in 2026',
      }).month,
    ).toBe('2026');

    // Compact legal citation (TT48/2019/TT-BTC) must never leak 2019 as reporting period.
    const compactCitation = deterministicVyLyDispatchPlanFallback({
      ...midQuarterFacts,
      taskText: 'Báo cáo vốn lưu động theo TT48/2019/TT-BTC',
    });
    expect(compactCitation.kind).toBe('working_capital_and_inventory_health_pack');
    expect(compactCitation.month).toBeNull();

    const compactCitationYear = deterministicVyLyDispatchPlanFallback({
      ...midQuarterFacts,
      taskText: 'Báo cáo vốn lưu động năm 2026 theo TT48/2019/TT-BTC',
    });
    expect(compactCitationYear.kind).toBe('working_capital_and_inventory_health_pack');
    expect(compactCitationYear.month).toBe('2026');

    const compactCitationAi = validateVyLyDispatchPlanOutput(
      {
        kind: 'working_capital_and_inventory_health_pack',
        month: '2026',
        stage: null,
        readTools: ['ly_receivables_aging', 'ly_payables_open'],
        rationale: 'Prepare review-only working capital (top-3 concentration) and inventory health brief for 2026.',
      },
      { ...midQuarterFacts, language: 'en', taskText: 'Working capital for 2026 per TT48/2019/TT-BTC' },
    );
    expect(compactCitationAi.kind).toBe('ok');
    if (compactCitationAi.kind === 'ok') {
      expect(compactCitationAi.plan.month).toBe('2026');
    }

    // Comparison baseline year is stripped cleanly before year extraction.
    const vsLastYear = deterministicVyLyDispatchPlanFallback({
      ...midQuarterFacts,
      taskText: 'Báo cáo vốn lưu động năm nay so với năm ngoái',
    });
    expect(vsLastYear.kind).toBe('working_capital_and_inventory_health_pack');
    expect(vsLastYear.month).toBe('2026');

    // Future period not yet started returns null clarification.
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...midQuarterFacts,
        language: 'en',
        taskText: 'Working capital for 2099-Q4',
      }).kind,
    ).toBeNull();

    // Bare next fiscal year (e.g. FY2027 with March/June year-end in Nov 2026) defers to server.
    const nextFiscalYear = deterministicVyLyDispatchPlanFallback({
      ...midQuarterFacts,
      language: 'en',
      taskText: 'Working capital for 2027',
    });
    expect(nextFiscalYear.kind).toBe('working_capital_and_inventory_health_pack');
    expect(nextFiscalYear.month).toBe('2027');

    // Dual customer + supplier wording routes to Pack #11 instead of generic AP/AR conflict.
    const bothSides = deterministicVyLyDispatchPlanFallback({
      ...baseFacts,
      taskText: 'Báo cáo vốn lưu động, top 3 khách hàng và nhà cung cấp',
    });
    expect(bothSides.kind).toBe('working_capital_and_inventory_health_pack');

    // Ambiguous multi-period returns null.
    const ambiguous = deterministicVyLyDispatchPlanFallback({
      ...baseFacts,
      language: 'en',
      taskText: 'Working capital and inventory health for Q2 and Q3 2026',
    });
    expect(ambiguous.kind).toBeNull();

    // Collision guard with month-end close returns null.
    const closeCollision = deterministicVyLyDispatchPlanFallback({
      ...baseFacts,
      taskText: 'Chốt sổ cuối tháng và báo cáo vốn lưu động DSO DPO',
    });
    expect(closeCollision.kind).toBeNull();

    // Adjacent packs remain isolated.
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...baseFacts,
        taskText: 'Kiểm tra sức khỏe sổ sách tháng 10/2026',
      }).kind,
    ).toBe('books_health_and_unusual_entries_pack');
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...baseFacts,
        taskText: 'Dự phòng nợ xấu 2293 và dự báo dòng tiền 13 tuần',
      }).kind,
    ).toBe('bad_debt_and_cash_forecast_pack');

    // AI validator accepts "3" in rationale for top-3 concentration and YYYY bare year.
    const validated = validateVyLyDispatchPlanOutput(
      {
        kind: 'working_capital_and_inventory_health_pack',
        month: '2026',
        stage: null,
        readTools: ['ly_receivables_aging', 'ly_payables_open'],
        rationale: 'Prepare review-only working capital (DSO/DPO, top-3 concentration) and inventory health brief for 2026.',
      },
      { ...baseFacts, language: 'en', taskText: 'Working capital and inventory health for 2026' },
    );
    expect(validated.kind).toBe('ok');
    if (validated.kind === 'ok') {
      expect(validated.plan.kind).toBe('working_capital_and_inventory_health_pack');
      expect(validated.plan.month).toBe('2026');
    }

    // Orchestrator dispatches live without period (passes asOfDate) and runs read prechecks.
    const executeReadTool = vi.fn(async () => ({ ok: true }));
    const execute = vi.fn(async () => ({
      kind: 'working_capital_and_inventory_health_pack' as const,
      status: 'prepared' as const,
      legalEntityId: '22222222-2222-4222-8222-222222222222',
      idempotencyKey: 'wc-inv-key-0001',
      packKey: null,
      currency: 'VND',
      itemCount: 3,
      totalAmount: '55000000',
      createdProposalIds: ['33333333-3333-4333-8333-333333333333'],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0 as const,
      outboundSendsCreated: 0 as const,
      bankTransfersCreated: 0 as const,
      requiresHumanApproval: true as const,
      tainted: true,
    }));
    const out = await orchestrateVyToLyDispatch(
      {
        runtime: makeRuntimePort(
          async (name) => (name === VY_LY_AGENT_READINESS_QUERY ? ACTIVE_READINESS : null),
          execute,
        ),
        executeReadTool,
        config: null,
      },
      {
        taskText: 'Báo cáo vốn lưu động DSO DPO và hàng tồn chậm luân chuyển',
        idempotencyKey: 'wc-inv-key-0001',
        language: 'vi',
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        runReadPrecheck: true,
      },
    );
    expect(out.status).toBe('prepared');
    expect(out.ai).toBe('off');
    expect(executeReadTool).toHaveBeenCalledWith('ly_receivables_aging', {});
    expect(executeReadTool).toHaveBeenCalledWith('ly_payables_open', {});
    expect(execute).toHaveBeenCalledWith(
      'finance.vy_ly.dispatch',
      expect.objectContaining({
        kind: 'working_capital_and_inventory_health_pack',
        asOfDate: '2027-01-01',
      }),
      'wc-inv-key-0001',
    );

    // Explicit YYYY-MM-DD as-of date is preserved instead of snapping to month-end period.
    execute.mockClear();
    await orchestrateVyToLyDispatch(
      {
        runtime: makeRuntimePort(
          async (name) => (name === VY_LY_AGENT_READINESS_QUERY ? ACTIVE_READINESS : null),
          execute,
        ),
        executeReadTool,
        config: null,
      },
      {
        taskText: 'Working capital and inventory health as of 2026-11-15',
        idempotencyKey: 'wc-inv-asof-0001',
        language: 'en',
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
      },
    );
    expect(execute).toHaveBeenCalledWith(
      'finance.vy_ly.dispatch',
      expect.objectContaining({
        kind: 'working_capital_and_inventory_health_pack',
        asOfDate: '2026-11-15',
      }),
      'wc-inv-asof-0001',
    );
    expect(execute).toHaveBeenCalledWith(
      'finance.vy_ly.dispatch',
      expect.not.objectContaining({ period: expect.anything() }),
      'wc-inv-asof-0001',
    );
  });

  it('Wave 47-6: guards CIT Pack #10 against sequenced AP actions, cites varianceMonth for quarterly rationales, and strips deadline dates from WC asOfDate (#14276)', async () => {
    // 1. Sequenced AP actions must NOT route to Pack #10 (VI & EN, including close wording).
    for (const [language, taskText] of [
      ['vi', 'Kiểm tra chứng từ TNDN rồi thanh toán cho nhà cung cấp'],
      ['vi', 'Rà soát chi phí được trừ sau đó thanh toán cho nhà cung cấp'],
      ['en', 'Review CIT evidence then pay suppliers'],
      ['en', 'Check expense variance then pay the vendors'],
      ['en', 'Close books and check CIT evidence then pay suppliers'],
      ['en', 'Close month-end books and check CIT evidence then pay suppliers'],
    ] as const) {
      const res = deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        language,
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText,
      });
      expect(res.kind, taskText).not.toBe('cit_evidence_and_expense_variance_pack');
      expect(res.kind, taskText).toBe('ap_payout_batch_draft');
    }

    // 2. Quarterly CIT rationales explicitly reference varianceMonth (last month of the quarter) in VI & EN.
    const viQuarter = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Rà soát chứng từ TNDN quý 3/2026',
    });
    expect(viQuarter.kind).toBe('cit_evidence_and_expense_variance_pack');
    expect(viQuarter.month).toBe('2026-Q3');
    expect(viQuarter.rationale).toContain('2026-Q3');
    expect(viQuarter.rationale).toContain('2026-09');

    const enQuarter = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      language: 'en',
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Prepare CIT evidence and expense variance for 2026-Q3',
    });
    expect(enQuarter.kind).toBe('cit_evidence_and_expense_variance_pack');
    expect(enQuarter.month).toBe('2026-Q3');
    expect(enQuarter.rationale).toContain('2026-Q3');
    expect(enQuarter.rationale).toContain('2026-09');

    // Monthly rationale stays scoped to the single month.
    const enMonth = deterministicVyLyDispatchPlanFallback({
      ...FACTS,
      language: 'en',
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      taskText: 'Prepare CIT evidence for 2026-10',
    });
    expect(enMonth.kind).toBe('cit_evidence_and_expense_variance_pack');
    expect(enMonth.month).toBe('2026-10');
    expect(enMonth.rationale).toContain('2026-10');

    // 3. AI validator accepts quarterly rationale citing varianceMonth (2026-09) and replaces mismatched months (2026-08).
    const okQuarterlyAi = validateVyLyDispatchPlanOutput(
      {
        kind: 'cit_evidence_and_expense_variance_pack',
        month: '2026-Q3',
        stage: null,
        readTools: ['ly_expense_variance'],
        rationale:
          'Prepare a review-only CIT deductibility evidence brief for 2026-Q3 and expense variance for 2026-09.',
      },
      {
        ...FACTS,
        language: 'en',
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'CIT evidence for 2026-Q3',
      },
    );
    expect(okQuarterlyAi.kind).toBe('ok');
    if (okQuarterlyAi.kind === 'ok') {
      expect(okQuarterlyAi.plan.month).toBe('2026-Q3');
      expect(okQuarterlyAi.plan.rationale).toContain('2026-09');
    }

    const badQuarterlyAi = validateVyLyDispatchPlanOutput(
      {
        kind: 'cit_evidence_and_expense_variance_pack',
        month: '2026-Q3',
        stage: null,
        readTools: ['ly_expense_variance'],
        rationale:
          'Prepare a review-only CIT deductibility evidence brief for 2026-Q3 and expense variance for 2026-12.',
      },
      {
        ...FACTS,
        language: 'en',
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'CIT evidence for 2026-Q3',
      },
    );
    expect(badQuarterlyAi.kind).toBe('ok');
    if (badQuarterlyAi.kind === 'ok') {
      expect(badQuarterlyAi.plan.month).toBe('2026-Q3');
      expect(badQuarterlyAi.plan.rationale).toContain('2026-09');
      expect(badQuarterlyAi.plan.rationale).not.toContain('2026-12');
    }

    const unsafeQuarterlyAi = validateVyLyDispatchPlanOutput(
      {
        kind: 'cit_evidence_and_expense_variance_pack',
        month: '2026-Q3',
        stage: null,
        readTools: ['ly_expense_variance'],
        rationale:
          'Prepare a review-only CIT deductibility evidence brief for 2026-Q3 and expense variance for 2026-08.',
      },
      {
        ...FACTS,
        language: 'en',
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
        taskText: 'CIT evidence for 2026-Q3',
      },
    );
    expect(unsafeQuarterlyAi).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });

    const partialDateQuarterlyAi = validateVyLyDispatchPlanOutput(
      {
        kind: 'cit_evidence_and_expense_variance_pack',
        month: '2026-Q3',
        stage: null,
        readTools: ['ly_expense_variance'],
        rationale:
          'Prepare a review-only CIT deductibility evidence brief for 2026-Q3 and expense variance for 2026-09-15.',
      },
      {
        ...FACTS,
        language: 'en',
        todayIso: '2027-01-15',
        defaultMonth: '2027-01',
        taskText: 'CIT evidence for 2026-Q3',
      },
    );
    expect(partialDateQuarterlyAi.kind).toBe('ok');
    if (partialDateQuarterlyAi.kind === 'ok') {
      expect(partialDateQuarterlyAi.plan.rationale).not.toContain('2026-09-15');
      expect(partialDateQuarterlyAi.plan.rationale).toContain('2026-09');
    }

    // 4. Deferred PR #14280 P2: deadline dates matching a selected month do NOT hijack WC asOfDate.
    const execute = vi.fn(async () => ({
      kind: 'working_capital_and_inventory_health_pack' as const,
      status: 'prepared' as const,
      legalEntityId: '22222222-2222-4222-8222-222222222222',
      idempotencyKey: 'wc-inv-deadline-0001',
      packKey: null,
      currency: 'VND',
      itemCount: 1,
      totalAmount: '1000000',
      createdProposalIds: ['33333333-3333-4333-8333-333333333333'],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0 as const,
      outboundSendsCreated: 0 as const,
      bankTransfersCreated: 0 as const,
      requiresHumanApproval: true as const,
      tainted: true,
    }));
    await orchestrateVyToLyDispatch(
      {
        runtime: makeRuntimePort(
          async (name) => (name === VY_LY_AGENT_READINESS_QUERY ? ACTIVE_READINESS : null),
          execute,
        ),
        executeReadTool: vi.fn(async () => ({ ok: true })),
        config: null,
      },
      {
        taskText: 'Working capital for November 2026, deadline 2026-11-15',
        idempotencyKey: 'wc-inv-deadline-0001',
        language: 'en',
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
      },
    );
    expect(execute).toHaveBeenCalledWith(
      'finance.vy_ly.dispatch',
      expect.objectContaining({
        kind: 'working_capital_and_inventory_health_pack',
        period: '2026-11',
      }),
      'wc-inv-deadline-0001',
    );
    expect(execute).toHaveBeenCalledWith(
      'finance.vy_ly.dispatch',
      expect.not.objectContaining({ asOfDate: expect.anything() }),
      'wc-inv-deadline-0001',
    );

    execute.mockClear();
    await orchestrateVyToLyDispatch(
      {
        runtime: makeRuntimePort(
          async (name) => (name === VY_LY_AGENT_READINESS_QUERY ? ACTIVE_READINESS : null),
          execute,
        ),
        executeReadTool: vi.fn(async () => ({ ok: true })),
        config: null,
      },
      {
        taskText: 'Báo cáo vốn lưu động tháng 11/2026, hạn nộp 2026-11-15',
        idempotencyKey: 'wc-inv-deadline-vi-01',
        language: 'vi',
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
      },
    );
    expect(execute).toHaveBeenCalledWith(
      'finance.vy_ly.dispatch',
      expect.objectContaining({
        kind: 'working_capital_and_inventory_health_pack',
        period: '2026-11',
      }),
      'wc-inv-deadline-vi-01',
    );
    expect(execute).toHaveBeenCalledWith(
      'finance.vy_ly.dispatch',
      expect.not.objectContaining({ asOfDate: expect.anything() }),
      'wc-inv-deadline-vi-01',
    );
  });

  it('Wave 48-3: routes tax_filing_and_purchase_reconcile_pack deterministically with AI off (VI/EN), guards collisions, and validates period/rationale (#14299)', async () => {
    const baseFacts = {
      language: 'vi' as const,
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      currency: 'VND',
    };

    const viQuarterly = deterministicVyLyDispatchPlanFallback({
      ...baseFacts,
      taskText: 'Rà soát sẵn sàng khai thuế quý 4/2026: hóa đơn mua vào thiếu, tạm tính TNDN TK 3334, thuế nhà thầu 01/NTNN và biên nhận nộp thuế theo TT103/2014/TT-BTC',
    });
    expect(viQuarterly.kind).toBe('tax_filing_and_purchase_reconcile_pack');
    expect(viQuarterly.month).toBe('2026-Q4');
    expect(viQuarterly.readTools).toEqual(['ly_vat_position']);

    const viMonthly = deterministicVyLyDispatchPlanFallback({
      ...baseFacts,
      taskText: 'Đối chiếu hóa đơn mua vào thiếu trên cổng thuế tháng 11/2026',
    });
    expect(viMonthly.kind).toBe('tax_filing_and_purchase_reconcile_pack');
    expect(viMonthly.month).toBe('2026-11');

    const enRoute = deterministicVyLyDispatchPlanFallback({
      ...baseFacts,
      language: 'en',
      taskText: 'Prepare tax filing readiness brief, missing portal invoices, CIT estimate, FCT 01/NTNN, and filing receipts for 2026-10',
    });
    expect(enRoute.kind).toBe('tax_filing_and_purchase_reconcile_pack');
    expect(enRoute.month).toBe('2026-10');

    // No explicit period defaults to last ended month.
    const defaultEnded = deterministicVyLyDispatchPlanFallback({
      ...baseFacts,
      taskText: 'Kiểm tra biên nhận nộp thuế và thuế nhà thầu 01/NTNN',
    });
    expect(defaultEnded.kind).toBe('tax_filing_and_purchase_reconcile_pack');
    expect(defaultEnded.month).toBe('2026-12');

    // Future unstarted period rejected cleanly.
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...baseFacts,
        language: 'en',
        taskText: 'Tax filing readiness brief for 2099-Q4',
      }).kind,
    ).toBeNull();

    // Ambiguous multiple periods rejected cleanly.
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...baseFacts,
        language: 'en',
        taskText: 'Tax filing readiness brief for Q3 and Q4 2026',
      }).kind,
    ).toBeNull();

    // Collision guard with month-end close returns null.
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...baseFacts,
        taskText: 'Chốt sổ cuối tháng và rà soát sẵn sàng khai thuế quý 4/2026',
      }).kind,
    ).toBeNull();

    // Adjacent packs stay isolated.
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...baseFacts,
        taskText: 'Dự báo dòng tiền gồm tạm tính thuế TNDN',
      }).kind,
    ).toBe('bad_debt_and_cash_forecast_pack');
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...baseFacts,
        taskText: 'Đối chiếu thuế GTGT 01/GTGT kỳ 2026-10',
      }).kind,
    ).toBe('vat_tie_audit_brief');
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...baseFacts,
        taskText: 'Rà soát chứng từ chi phí được trừ TNDN và biến động chi phí quý 3/2026',
      }).kind,
    ).toBe('cit_evidence_and_expense_variance_pack');

    // AI rationale validator permits 7, 01, 3334 tokens for Pack #12.
    const validated = validateVyLyDispatchPlanOutput(
      {
        kind: 'tax_filing_and_purchase_reconcile_pack',
        month: '2026-Q4',
        stage: null,
        readTools: ['ly_vat_position'],
        rationale: 'Prepare review-only tax filing brief for 2026-Q4 (CIT vs TK 3334, FCT 01/NTNN, 7 receipt statuses).',
      },
      {
        ...baseFacts,
        language: 'en',
        taskText: 'Tax filing readiness brief for 2026-Q4',
      },
    );
    expect(validated.kind).toBe('ok');
    if (validated.kind === 'ok') {
      expect(validated.plan.kind).toBe('tax_filing_and_purchase_reconcile_pack');
      expect(validated.plan.month).toBe('2026-Q4');
    }

    // Orchestrator maps period field cleanly with AI off.
    const execute = vi.fn(async () => ({
      kind: 'tax_filing_and_purchase_reconcile_pack' as const,
      status: 'prepared' as const,
      legalEntityId: '22222222-2222-4222-8222-222222222222',
      idempotencyKey: 'tf-pack-orch-0001',
      packKey: null,
      currency: 'VND',
      itemCount: 3,
      totalAmount: '15000000',
      createdProposalIds: ['33333333-3333-4333-8333-333333333333'],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0 as const,
      outboundSendsCreated: 0 as const,
      bankTransfersCreated: 0 as const,
      requiresHumanApproval: true as const,
      tainted: true,
    }));
    await orchestrateVyToLyDispatch(
      {
        runtime: makeRuntimePort(
          async (name) => (name === VY_LY_AGENT_READINESS_QUERY ? ACTIVE_READINESS : null),
          execute,
        ),
        executeReadTool: vi.fn(async () => ({ ok: true })),
        config: null,
      },
      {
        taskText: 'Prepare tax filing readiness brief for 2026-Q4 per TT103/2014/TT-BTC',
        idempotencyKey: 'tf-pack-orch-0001',
        language: 'en',
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
      },
    );
    expect(execute).toHaveBeenCalledWith(
      'finance.vy_ly.dispatch',
      expect.objectContaining({
        kind: 'tax_filing_and_purchase_reconcile_pack',
        period: '2026-Q4',
      }),
      'tf-pack-orch-0001',
    );
  });

  it('Wave 49-2: routes close_intelligence_and_cap_guard_pack in VI/EN with lookback extraction, collision/future/ambiguous guards, and AI rationale validation (#14335)', async () => {
    const baseFacts: VyLyDispatchPlanFacts = {
      taskText: '',
      language: 'vi',
      todayIso: '2027-01-01',
      defaultMonth: '2027-01',
      currency: 'VND',
    };

    const viRoute = deterministicVyLyDispatchPlanFallback({
      ...baseFacts,
      taskText: 'Giải trình chênh lệch đóng sổ và rà soát vốn hóa tháng 11/2026',
    });
    expect(viRoute.kind).toBe('close_intelligence_and_cap_guard_pack');
    expect(viRoute.month).toBe('2026-11');

    const enRoute = deterministicVyLyDispatchPlanFallback({
      ...baseFacts,
      language: 'en',
      taskText: 'Prepare close intelligence variance memo and capitalization guard with 3 months trend for 2026-10',
    });
    expect(enRoute.kind).toBe('close_intelligence_and_cap_guard_pack');
    expect(enRoute.month).toBe('2026-10');

    // No explicit month defaults to last ended month.
    const defaultEnded = deterministicVyLyDispatchPlanFallback({
      ...baseFacts,
      taskText: 'Kiểm tra cảnh báo 1381 và rà soát vốn hóa',
    });
    expect(defaultEnded.kind).toBe('close_intelligence_and_cap_guard_pack');
    expect(defaultEnded.month).toBe('2026-12');

    // Future unstarted month rejected cleanly.
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...baseFacts,
        language: 'en',
        taskText: 'Variance memo and capitalization guard for 2099-05',
      }).kind,
    ).toBeNull();

    // Quarter-only or ambiguous multiple months rejected cleanly.
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...baseFacts,
        language: 'en',
        taskText: 'Variance memo for 2026-Q4',
      }).kind,
    ).toBeNull();
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...baseFacts,
        language: 'en',
        taskText: 'Capitalization guard for 2026-10 and 2026-11',
      }).kind,
    ).toBeNull();

    // Collision guard with month-end close returns null, while own pack names still route cleanly.
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...baseFacts,
        taskText: 'Chốt sổ cuối tháng và giải trình chênh lệch đóng sổ tháng 11/2026',
      }).kind,
    ).toBeNull();
    const ownNameIntel = deterministicVyLyDispatchPlanFallback({
      ...baseFacts,
      language: 'en',
      taskText: 'Close intelligence for period 2026-11',
    });
    expect(ownNameIntel.kind).toBe('close_intelligence_and_cap_guard_pack');
    expect(ownNameIntel.month).toBe('2026-11');
    const ownNameSummary = deterministicVyLyDispatchPlanFallback({
      ...baseFacts,
      language: 'en',
      taskText: 'Executive close summary for month 2026-11',
    });
    expect(ownNameSummary.kind).toBe('close_intelligence_and_cap_guard_pack');
    expect(ownNameSummary.month).toBe('2026-11');

    // Trend phrases in both VI ("và" / "&") and EN ("&" / "and") route deterministically.
    for (const [lang, phrase] of [
      ['vi', 'Xu hướng dòng tiền và thuế tháng 11/2026'],
      ['vi', 'Xu hướng dòng tiền & thuế 3 tháng cho 2026-11'],
      ['en', 'Cashflow & tax trends for 2026-11'],
      ['en', 'Cashflow and tax trends for 2026-11'],
    ] as const) {
      const res = deterministicVyLyDispatchPlanFallback({
        ...baseFacts,
        language: lang,
        taskText: phrase,
      });
      expect(res.kind, phrase).toBe('close_intelligence_and_cap_guard_pack');
      expect(res.month, phrase).toBe('2026-11');
    }

    // Vietnamese lookback word orders ("xu hướng dòng tiền & thuế 3 tháng", "3 tháng qua", "3 tháng vừa qua").
    for (const phrase of [
      'Xu hướng dòng tiền & thuế 3 tháng cho 2026-11',
      'Xu hướng dòng tiền và thuế 3 tháng qua cho 2026-11',
      'Xu hướng dòng tiền và thuế 3 tháng vừa qua cho 2026-11',
    ]) {
      const execFn = vi.fn(async (_cmd: string, _input: unknown, _key?: string) => ({
        kind: 'close_intelligence_and_cap_guard_pack' as const,
        status: 'prepared' as const,
        legalEntityId: '22222222-2222-4222-8222-222222222222',
        idempotencyKey: 'ci-pack-vilb-0001',
        packKey: null,
        currency: 'VND',
        itemCount: 1,
        totalAmount: '0',
        createdProposalIds: ['33333333-3333-4333-8333-333333333333'],
        reusedProposalIds: [],
        skippedCount: 0,
        failedCount: 0,
        postedEntriesCreated: 0 as const,
        outboundSendsCreated: 0 as const,
        bankTransfersCreated: 0 as const,
        requiresHumanApproval: true as const,
        tainted: true,
      }));
      await orchestrateVyToLyDispatch(
        {
          runtime: makeRuntimePort(
            async (name) => (name === VY_LY_AGENT_READINESS_QUERY ? ACTIVE_READINESS : null),
            execFn,
          ),
          executeReadTool: vi.fn(async () => ({ ok: true })),
          config: null,
        },
        {
          taskText: phrase,
          idempotencyKey: 'ci-pack-vilb-0001',
          language: 'vi',
          todayIso: '2027-01-01',
          defaultMonth: '2027-01',
        },
      );
      expect(execFn.mock.calls[0]?.[1], phrase).toMatchObject({
        kind: 'close_intelligence_and_cap_guard_pack',
        month: '2026-11',
        lookbackMonths: 3,
      });
    }

    // Relative / day-month dates must NOT be stripped or misread as lookbackMonths.
    const threeMonthsAgo = deterministicVyLyDispatchPlanFallback({
      ...baseFacts,
      language: 'en',
      taskText: 'Variance memo for 3 months ago',
    });
    expect(threeMonthsAgo.kind).toBe('close_intelligence_and_cap_guard_pack');
    expect(threeMonthsAgo.month).toBe('2026-10');

    const dayFiveNov = deterministicVyLyDispatchPlanFallback({
      ...baseFacts,
      taskText: 'Giải trình chênh lệch đến ngày 5 tháng 11',
    });
    expect(dayFiveNov.kind).toBe('close_intelligence_and_cap_guard_pack');
    expect(dayFiveNov.month).toBe('2026-11');

    const dayFiveNovYear = deterministicVyLyDispatchPlanFallback({
      ...baseFacts,
      taskText: 'Giải trình chênh lệch ngày 5 tháng 11/2026',
    });
    expect(dayFiveNovYear.kind).toBe('close_intelligence_and_cap_guard_pack');
    expect(dayFiveNovYear.month).toBe('2026-11');

    // Ensure orchestrator does NOT pass a bogus lookbackMonths for day-month or "N months ago".
    const noLookbackExec = vi.fn(async (_cmd: string, _input: unknown, _key?: string) => ({
      kind: 'close_intelligence_and_cap_guard_pack' as const,
      status: 'prepared' as const,
      legalEntityId: '22222222-2222-4222-8222-222222222222',
      idempotencyKey: 'ci-pack-nolb-0001',
      packKey: null,
      currency: 'VND',
      itemCount: 1,
      totalAmount: '0',
      createdProposalIds: ['33333333-3333-4333-8333-333333333333'],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0 as const,
      outboundSendsCreated: 0 as const,
      bankTransfersCreated: 0 as const,
      requiresHumanApproval: true as const,
      tainted: true,
    }));
    await orchestrateVyToLyDispatch(
      {
        runtime: makeRuntimePort(
          async (name) => (name === VY_LY_AGENT_READINESS_QUERY ? ACTIVE_READINESS : null),
          noLookbackExec,
        ),
        executeReadTool: vi.fn(async () => ({ ok: true })),
        config: null,
      },
      {
        taskText: 'Giải trình chênh lệch ngày 5 tháng 11/2026',
        idempotencyKey: 'ci-pack-nolb-0001',
        language: 'vi',
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
      },
    );
    expect(noLookbackExec).toHaveBeenCalledTimes(1);
    const passedInput = noLookbackExec.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(passedInput.month).toBe('2026-11');
    expect(passedInput.lookbackMonths).toBeUndefined();

    // AI rationale validator permits 3-6, 7, 1381, 211/213/242 tokens for Pack #13.
    const validated = validateVyLyDispatchPlanOutput(
      {
        kind: 'close_intelligence_and_cap_guard_pack',
        month: '2026-11',
        stage: null,
        readTools: ['ly_month_close'],
        rationale: 'Prepare review-only close intelligence for 2026-11 (3-6 month trends, 211/242 cap guard, 7 TB accounts, 1381 warning).',
      },
      {
        ...baseFacts,
        language: 'en',
        taskText: 'Close intelligence and capitalization guard for 2026-11',
      },
    );
    expect(validated.kind).toBe('ok');
    if (validated.kind === 'ok') {
      expect(validated.plan.kind).toBe('close_intelligence_and_cap_guard_pack');
      expect(validated.plan.month).toBe('2026-11');
    }

    // Orchestrator maps month and lookbackMonths cleanly with AI off.
    const execute = vi.fn(async () => ({
      kind: 'close_intelligence_and_cap_guard_pack' as const,
      status: 'prepared' as const,
      legalEntityId: '22222222-2222-4222-8222-222222222222',
      idempotencyKey: 'ci-pack-orch-0001',
      packKey: null,
      currency: 'VND',
      itemCount: 4,
      totalAmount: '45000000',
      createdProposalIds: ['33333333-3333-4333-8333-333333333333'],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0 as const,
      outboundSendsCreated: 0 as const,
      bankTransfersCreated: 0 as const,
      requiresHumanApproval: true as const,
      tainted: true,
    }));
    await orchestrateVyToLyDispatch(
      {
        runtime: makeRuntimePort(
          async (name) => (name === VY_LY_AGENT_READINESS_QUERY ? ACTIVE_READINESS : null),
          execute,
        ),
        executeReadTool: vi.fn(async () => ({ ok: true })),
        config: null,
      },
      {
        taskText: 'Prepare variance memo and capitalization guard with 3 months cashflow tax trend for 2026-11',
        idempotencyKey: 'ci-pack-orch-0001',
        language: 'en',
        todayIso: '2027-01-01',
        defaultMonth: '2027-01',
      },
    );
    expect(execute).toHaveBeenCalledWith(
      'finance.vy_ly.dispatch',
      expect.objectContaining({
        kind: 'close_intelligence_and_cap_guard_pack',
        month: '2026-11',
        lookbackMonths: 3,
      }),
      'ci-pack-orch-0001',
    );
  });

  it('Wave 51-4: routes reconciliation_requests_and_sync_health_pack in VI/EN with collision guard and AI rationale validation (#14413)', async () => {
    const baseFacts = {
      todayIso: '2027-01-02',
      defaultMonth: '2027-01',
      currency: 'VND',
    };

    const viPhrases = [
      'Tổng hợp xác nhận công nợ đang chờ',
      'Kiểm tra yêu cầu chứng từ sao kê quá hạn',
      'Theo dõi thông báo 04/SS-HDDT chờ nộp',
      'Kiểm tra sức khỏe đồng bộ MISA AMIS',
    ];
    for (const taskText of viPhrases) {
      const res = deterministicVyLyDispatchPlanFallback({
        ...baseFacts,
        language: 'vi',
        taskText,
      });
      expect(res.kind, taskText).toBe('reconciliation_requests_and_sync_health_pack');
      expect(res.readTools).toEqual(['ly_finance_overview']);
    }

    const enPhrases = [
      'Summarize balance confirmations aged over 7 days',
      'Check bank-line document requests overdue',
      'Review MISA AMIS sync health and ambiguous pushes',
    ];
    for (const taskText of enPhrases) {
      const res = deterministicVyLyDispatchPlanFallback({
        ...baseFacts,
        language: 'en',
        taskText,
      });
      expect(res.kind, taskText).toBe('reconciliation_requests_and_sync_health_pack');
    }

    // Collision with explicit month-end close returns null to ask for clarification.
    const collision = deterministicVyLyDispatchPlanFallback({
      ...baseFacts,
      language: 'vi',
      taskText: 'Khóa sổ cuối tháng và kiểm tra đồng bộ MISA AMIS',
    });
    expect(collision.kind).toBeNull();

    // AI rationale allows phrase-scoped 04/SS and >3/>7 day thresholds cleanly.
    const validated = validateVyLyDispatchPlanOutput(
      {
        kind: 'reconciliation_requests_and_sync_health_pack',
        month: null,
        stage: null,
        readTools: ['ly_finance_overview'],
        rationale:
          'Summarize balance confirmations (>7 days), document requests, 04/SS notices, and MISA AMIS pushes (>3 days ambiguous); review only.',
      },
      {
        ...baseFacts,
        language: 'en',
        taskText: 'Check sync health and balance confirmations',
      },
    );
    expect(validated.kind).toBe('ok');
    if (validated.kind === 'ok') {
      expect(validated.plan.kind).toBe('reconciliation_requests_and_sync_health_pack');
    }

    // Orchestration dispatches with asOfDate = todayIso and zero side effects.
    const execute = vi.fn(async () => ({
      kind: 'reconciliation_requests_and_sync_health_pack' as const,
      status: 'prepared' as const,
      legalEntityId: '11111111-1111-4111-8111-111111111111',
      idempotencyKey: 'rs-pack-orch-0001',
      packKey: null,
      currency: 'VND',
      itemCount: 3,
      totalAmount: '0',
      createdProposalIds: ['22222222-2222-4222-8222-222222222222'],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0 as const,
      outboundSendsCreated: 0 as const,
      bankTransfersCreated: 0 as const,
      requiresHumanApproval: true as const,
      tainted: true as const,
    }));
    await orchestrateVyToLyDispatch(
      {
        runtime: makeRuntimePort(
          async (name) => (name === VY_LY_AGENT_READINESS_QUERY ? ACTIVE_READINESS : null),
          execute,
        ),
        executeReadTool: vi.fn(async () => ({ ok: true })),
        config: null,
      },
      {
        taskText: 'Review balance confirmations and MISA AMIS sync health',
        idempotencyKey: 'rs-pack-orch-0001',
        language: 'en',
        todayIso: '2027-01-02',
        defaultMonth: '2027-01',
      },
    );
    expect(execute).toHaveBeenCalledWith(
      'finance.vy_ly.dispatch',
      expect.objectContaining({
        kind: 'reconciliation_requests_and_sync_health_pack',
      }),
      'rs-pack-orch-0001',
    );
    expect(
      (execute.mock.calls[0] as unknown as [string, Record<string, unknown>])[1],
    ).not.toHaveProperty('asOfDate');
  });

  it('scopes Pack #14 rationale digit exemptions to 04/SS and aging threshold phrases (#14447)', async () => {
    const baseFacts = {
      todayIso: '2027-01-02',
      defaultMonth: '2027-01',
      currency: 'VND',
    };

    const allowedCases: ReadonlyArray<{ language: 'vi' | 'en'; taskText: string; rationale: string }> = [
      {
        language: 'en',
        taskText: 'Check sync health and balance confirmations',
        rationale:
          'Summarize balance confirmations (over 7 days), 04/SS-HDDT notices, and MISA AMIS pushes (older than 3 days); review only.',
      },
      {
        language: 'en',
        taskText: 'Check sync health and balance confirmations',
        rationale:
          'Review confirmations (> 7 days), pending 04/SS filings, and pushes (more than 3 days); nothing sent.',
      },
      {
        language: 'vi',
        taskText: 'Tổng hợp xác nhận công nợ và thông báo 04/SS',
        rationale:
          'Tổng hợp xác nhận công nợ (trên 7 ngày), thông báo 04/SS-HĐĐT và đồng bộ MISA AMIS (quá 3 ngày); chỉ rà soát.',
      },
      {
        language: 'vi',
        taskText: 'Kiểm tra sức khỏe đồng bộ MISA AMIS',
        rationale:
          'Rà soát xác nhận công nợ >7 ngày, mẫu 04/SS và lượt đẩy MISA AMIS hơn 3 ngày; chưa gửi hay đẩy dữ liệu.',
      },
    ];
    for (const c of allowedCases) {
      const res = validateVyLyDispatchPlanOutput(
        {
          kind: 'reconciliation_requests_and_sync_health_pack',
          month: null,
          stage: null,
          readTools: ['ly_finance_overview'],
          rationale: c.rationale,
        },
        { ...baseFacts, language: c.language, taskText: c.taskText },
      );
      expect(res.kind, c.rationale).toBe('ok');
    }

    // Deterministic fallback rationales stay accepted in both languages.
    for (const language of ['vi', 'en'] as const) {
      const fallback = deterministicVyLyDispatchPlanFallback({
        ...baseFacts,
        language,
        taskText: language === 'en' ? 'Check balance confirmations' : 'Kiểm tra xác nhận công nợ',
      });
      expect(fallback.kind).toBe('reconciliation_requests_and_sync_health_pack');
      const res = validateVyLyDispatchPlanOutput(
        {
          kind: 'reconciliation_requests_and_sync_health_pack',
          month: null,
          stage: null,
          readTools: ['ly_finance_overview'],
          rationale: fallback.rationale,
        },
        {
          ...baseFacts,
          language,
          taskText: language === 'en' ? 'Check balance confirmations' : 'Kiểm tra xác nhận công nợ',
        },
      );
      expect(res.kind, `fallback-${language}`).toBe('ok');
    }

    const rejectedCases: ReadonlyArray<{ language: 'vi' | 'en'; rationale: string }> = [
      { language: 'vi', rationale: 'Có 7 yêu cầu chứng từ quá hạn' },
      { language: 'en', rationale: '3 errors found during sync check' },
      { language: 'en', rationale: '4 requests pending review' },
      { language: 'en', rationale: '04 pending notices' },
      { language: 'en', rationale: '7 overdue balance confirmations' },
      { language: 'vi', rationale: 'Có 7 yêu cầu quá 7 ngày' },
      { language: 'en', rationale: '04/SS notices and 7 overdue requests' },
      { language: 'en', rationale: 'Check 104/SS notices for review' },
      { language: 'en', rationale: 'Check 04/SS7 notices for review' },
      { language: 'en', rationale: 'Check 04/SS-12 notices for review' },
      { language: 'en', rationale: 'Review requests aged 7 days' },
      { language: 'en', rationale: 'Review pushes aged >7.5 days' },
      { language: 'en', rationale: 'Review pushes 10>7 days' },
      { language: 'en', rationale: 'Review confirmations <= 7 days' },
      { language: 'en', rationale: 'Review pushes < 3 days' },
      { language: 'en', rationale: 'Review pushes =>7 days' },
      { language: 'en', rationale: 'Review pushes <>7 days' },
      { language: 'en', rationale: 'Check 04/SSHDDT notices for review' },
      { language: 'en', rationale: 'Check 04/SS-hđdt notices for review' },
      // Flanking digits around a stripped phrase must not bridge into allowed date tokens (2027, 12, 02).
      { language: 'en', rationale: '20 04/SS 27 overdue requests' },
      { language: 'vi', rationale: 'Có 20 > 7 days 27 yêu cầu' },
      { language: 'en', rationale: '202 >7 days 7 errors' },
      { language: 'en', rationale: '0 04/SS 2 overdue requests' },
    ];
    for (const c of rejectedCases) {
      const res = validateVyLyDispatchPlanOutput(
        {
          kind: 'reconciliation_requests_and_sync_health_pack',
          month: null,
          stage: null,
          readTools: ['ly_finance_overview'],
          rationale: c.rationale,
        },
        {
          ...baseFacts,
          language: c.language,
          taskText: c.language === 'en' ? 'Check balance confirmations' : 'Kiểm tra xác nhận công nợ',
        },
      );
      expect(res, c.rationale).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });
    }

    // planVyToLyDispatch falls back safely on ungrounded count claims.
    const meter: AiMeter = { admit: async () => {}, record: async () => {} };
    const planRes = await withAiScope({ orgId: 'org-1', meter }, () =>
      planVyToLyDispatch(
        {
          config: null,
          generator: async () => ({
            output: {
              kind: 'reconciliation_requests_and_sync_health_pack',
              month: null,
              stage: null,
              readTools: ['ly_finance_overview'],
              rationale: 'Có 7 yêu cầu chứng từ quá hạn',
            },
            usage: { inputTokens: 15, outputTokens: 15 },
          }),
        },
        {
          ...baseFacts,
          language: 'vi',
          taskText: 'Kiểm tra yêu cầu chứng từ sao kê quá hạn',
        },
      ),
    );
    expect(planRes.ai).toBe('failed');
    expect(planRes.fallback).toBe(true);
    expect(planRes.tainted).toBe(false);
    expect(planRes.plan.kind).toBe('reconciliation_requests_and_sync_health_pack');
    expect(planRes.plan.rationale).not.toContain('7');

    // Pack #14 phrase exemptions do not leak into other dispatch kinds.
    const otherPack = validateVyLyDispatchPlanOutput(
      {
        kind: 'month_end_close_pack',
        month: '2027-01',
        stage: null,
        readTools: ['ly_month_close'],
        rationale: 'Close month 2027-01 and review 04/SS notices (>7 days).',
      },
      {
        ...baseFacts,
        language: 'en',
        taskText: 'Close month 2027-01',
      },
    );
    expect(otherPack).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });
  });
});
