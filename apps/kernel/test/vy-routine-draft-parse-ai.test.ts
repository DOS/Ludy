// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for API-side Vy Routine draft parse orchestration ('vy.routine_draft_parse', #13556, Refs #13366):
// verifies zero DB writes, vy.use permission enforcement, 4-level kill-switch and AI-budget fallback,
// DraftBudget rate-limit fallback, and mid-flight kill-switch discard.
import { describe, expect, it, vi } from 'vitest';
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  type AiMeter,
  type VyRoutineDraftParsed,
} from '@ludy/agent';
import type { VyRoutineDraftParseGate } from '@ludy/kernel';
import { DomainError, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { parseVyRoutineDraftRpc, vyRoutineDraftParseAi } from '../src/vy-routine-draft-parse-ai.ts';

const ACCEPTANCE_PROMPT =
  'Mỗi sáng thứ Hai 8h, nhờ Ly rà công nợ quá hạn + Dy rà deal kẹt trên 7 ngày, tổng hợp bảng đề xuất cho anh duyệt';

const USER_ACTOR: UserActor = {
  type: 'user',
  userId: '11111111-1111-4111-8111-111111111111',
  aal: 'aal1',
};
const ORG_ID = '22222222-2222-4222-8222-222222222222';

function makeRuntime(fn: () => Promise<VyRoutineDraftParseGate>): Pick<Runtime, 'query'> {
  return {
    query: vi.fn(fn) as unknown as Runtime['query'],
  };
}

function makeAiParsed(overrides: Partial<VyRoutineDraftParsed> = {}): VyRoutineDraftParsed {
  return {
    title: 'Rà công nợ & deal kẹt thứ Hai',
    description: 'Vy phối hợp Ly và Dy rà soát đầu tuần.',
    scheduleKind: 'weekly',
    cronExpr: '0 8 * * 1',
    scheduleSummary: 'Thứ Hai hàng tuần lúc 08:00 (Asia/Ho_Chi_Minh)',
    timezone: 'Asia/Ho_Chi_Minh',
    coworkers: ['gm', 'finance', 'sales'],
    coworkerPlan: [
      { stepKey: 'vy_today', coworkerKey: 'gm', domainRead: 'today_summary', actionKind: 'none' },
      { stepKey: 'ly_receivables', coworkerKey: 'finance', domainRead: 'finance_receivables', actionKind: 'review_task' },
      { stepKey: 'dy_sales', coworkerKey: 'sales', domainRead: 'crm_sales_week', actionKind: 'review_task' },
    ],
    goalPrompt: 'Nhờ Ly rà công nợ quá hạn + Dy rà deal kẹt trên 7 ngày, tổng hợp bảng đề xuất cho anh duyệt.',
    approvalMode: 'safe_default',
    unhiredPolicy: 'deterministic_fallback',
    maxProposalsPerRun: 15,
    source: 'ai',
    aiState: 'used',
    tainted: true,
    ...overrides,
  };
}

function makeMeter(): AiMeter {
  return {
    admit: vi.fn(async () => undefined),
    record: vi.fn(async () => undefined),
  };
}

describe('parseVyRoutineDraftRpc (#13556)', () => {
  it('refuses callers lacking vy.use via kernel.vy.routine.draft_parse_gate with zero AI calls', async () => {
    const parseVyRoutineDraft = vi.fn(async () => makeAiParsed());
    const runtime = makeRuntime(async () => {
      throw new DomainError('FORBIDDEN', 403, 'Bạn chưa được cấp quyền sử dụng Vy');
    });

    await expect(
      parseVyRoutineDraftRpc(
        vyRoutineDraftParseAi({ parseVyRoutineDraft }, new DraftBudget()),
        runtime,
        { prompt: ACCEPTANCE_PROMPT, locale: 'vi' },
        { actor: USER_ACTOR, orgId: ORG_ID },
        { meter: makeMeter() },
      ),
    ).rejects.toThrow(DomainError);

    expect(parseVyRoutineDraft).not.toHaveBeenCalled();
  });

  it('falls back deterministically with aiState=off when AI reader is unconfigured or kill switch is active', async () => {
    const openGate: VyRoutineDraftParseGate = {
      canUseVy: true,
      canCreateRoutine: true,
      aiStopped: false,
      aiBudgetSpent: false,
    };
    const runtimeOpen = makeRuntime(async () => openGate);

    const resNoReader = await parseVyRoutineDraftRpc(
      vyRoutineDraftParseAi(null, new DraftBudget()),
      runtimeOpen,
      { prompt: ACCEPTANCE_PROMPT, locale: 'vi' },
      { actor: USER_ACTOR, orgId: ORG_ID },
    );
    expect(resNoReader.source).toBe('deterministic');
    expect(resNoReader.aiState).toBe('off');
    expect(resNoReader.cronExpr).toBe('0 8 * * 1');
    expect(resNoReader.coworkers).toEqual(['gm', 'finance', 'sales']);
    expect(resNoReader.tainted).toBe(true);

    const parseSpy = vi.fn(async () => makeAiParsed());
    const runtimeStopped = makeRuntime(async () => ({ ...openGate, aiStopped: true }));
    const resStopped = await parseVyRoutineDraftRpc(
      vyRoutineDraftParseAi({ parseVyRoutineDraft: parseSpy }, new DraftBudget()),
      runtimeStopped,
      { prompt: ACCEPTANCE_PROMPT, locale: 'vi' },
      { actor: USER_ACTOR, orgId: ORG_ID },
      { meter: makeMeter() },
    );
    expect(resStopped.source).toBe('deterministic');
    expect(resStopped.aiState).toBe('off');
    expect(parseSpy).not.toHaveBeenCalled();

    // Viewer role (canCreateRoutine: false) gets deterministic preview with zero AI model calls.
    const runtimeViewer = makeRuntime(async () => ({ ...openGate, canCreateRoutine: false }));
    const resViewer = await parseVyRoutineDraftRpc(
      vyRoutineDraftParseAi({ parseVyRoutineDraft: parseSpy }, new DraftBudget()),
      runtimeViewer,
      { prompt: ACCEPTANCE_PROMPT, locale: 'vi' },
      { actor: USER_ACTOR, orgId: ORG_ID },
      { meter: makeMeter() },
    );
    expect(resViewer.source).toBe('deterministic');
    expect(resViewer.aiState).toBe('off');
    expect(parseSpy).not.toHaveBeenCalled();
  });

  it('falls back deterministically with aiState=budget when AI budget is exhausted', async () => {
    const parseSpy = vi.fn(async () => {
      throw new AiBudgetExhaustedError('module', null);
    });
    const runtime = makeRuntime(async () => ({
      canUseVy: true,
      canCreateRoutine: true,
      aiStopped: false,
      aiBudgetSpent: false,
    }));

    const res = await parseVyRoutineDraftRpc(
      vyRoutineDraftParseAi({ parseVyRoutineDraft: parseSpy }, new DraftBudget()),
      runtime,
      { prompt: ACCEPTANCE_PROMPT, locale: 'vi' },
      { actor: USER_ACTOR, orgId: ORG_ID },
      { meter: makeMeter() },
    );
    expect(res.source).toBe('deterministic');
    expect(res.aiState).toBe('budget');
    expect(res.cronExpr).toBe('0 8 * * 1');
  });

  it('falls back deterministically with aiState=busy when DraftBudget rate-limits the user', async () => {
    const budget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    const firstTicket = budget.take(ORG_ID, USER_ACTOR.userId);
    expect(firstTicket.allowed).toBe(true);

    const parseSpy = vi.fn(async () => makeAiParsed());
    const runtime = makeRuntime(async () => ({
      canUseVy: true,
      canCreateRoutine: true,
      aiStopped: false,
      aiBudgetSpent: false,
    }));

    const res = await parseVyRoutineDraftRpc(
      vyRoutineDraftParseAi({ parseVyRoutineDraft: parseSpy }, budget),
      runtime,
      { prompt: ACCEPTANCE_PROMPT, locale: 'vi' },
      { actor: USER_ACTOR, orgId: ORG_ID },
      { meter: makeMeter() },
    );
    expect(res.source).toBe('deterministic');
    expect(res.aiState).toBe('busy');
    expect(parseSpy).not.toHaveBeenCalled();
    if (firstTicket.allowed) firstTicket.release();
  });

  it('returns AI preview when enabled and discards AI result if kill switch engages mid-flight', async () => {
    let gateCalls = 0;
    const runtime = makeRuntime(async () => {
      gateCalls += 1;
      return {
        canUseVy: true,
        canCreateRoutine: true,
        aiStopped: false,
        aiBudgetSpent: false,
      };
    });
    const parseSpy = vi.fn(async () => makeAiParsed());

    const ok = await parseVyRoutineDraftRpc(
      vyRoutineDraftParseAi({ parseVyRoutineDraft: parseSpy }, new DraftBudget()),
      runtime,
      { prompt: ACCEPTANCE_PROMPT, locale: 'vi' },
      { actor: USER_ACTOR, orgId: ORG_ID },
      { meter: makeMeter() },
    );
    expect(ok.source).toBe('ai');
    expect(ok.aiState).toBe('used');
    expect(ok.tainted).toBe(true);
    expect(gateCalls).toBe(2);

    // Mid-flight kill switch engages right after model returns -> discard AI preview.
    let stopCalls = 0;
    const runtimeMidStop = makeRuntime(async () => {
      stopCalls += 1;
      return {
        canUseVy: true,
        canCreateRoutine: true,
        aiStopped: stopCalls >= 2,
        aiBudgetSpent: false,
      };
    });
    const discarded = await parseVyRoutineDraftRpc(
      vyRoutineDraftParseAi({ parseVyRoutineDraft: parseSpy }, new DraftBudget()),
      runtimeMidStop,
      { prompt: ACCEPTANCE_PROMPT, locale: 'vi' },
      { actor: USER_ACTOR, orgId: ORG_ID },
      { meter: makeMeter() },
    );
    expect(discarded.source).toBe('deterministic');
    expect(discarded.aiState).toBe('off');
  });

  it('rethrows AiMeterMissingError without swallowing', async () => {
    const parseSpy = vi.fn(async () => {
      throw new AiMeterMissingError('vy.routine_draft_parse');
    });
    const runtime = makeRuntime(async () => ({
      canUseVy: true,
      canCreateRoutine: true,
      aiStopped: false,
      aiBudgetSpent: false,
    }));

    await expect(
      parseVyRoutineDraftRpc(
        vyRoutineDraftParseAi({ parseVyRoutineDraft: parseSpy }, new DraftBudget()),
        runtime,
        { prompt: ACCEPTANCE_PROMPT, locale: 'vi' },
        { actor: USER_ACTOR, orgId: ORG_ID },
        { meter: makeMeter() },
      ),
    ).rejects.toThrow(AiMeterMissingError);
  });
});
