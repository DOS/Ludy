// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for deterministic Inbox smart routing matchers and Uy workload bottleneck digest orchestrator (#12124, Wave D4).
import { describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, type InboxBottleneckDigestInput } from '@ludy/agent';
import {
  matchRoutingRule,
  normalizeRoutingText,
  pickNextRoundRobin,
  type RoutingRuleCandidate,
} from '@ludy/kernel';
import type { ConversationWorkloadDigest } from '@ludy/kernel-contract';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { runInboxWorkloadDigestAi, type InboxBottleneckAnalyzer } from '../src/inbox-routing-ai.ts';

const U1 = '00000000-0000-4000-8000-000000000001';
const U2 = '00000000-0000-4000-8000-000000000002';
const U3 = '00000000-0000-4000-8000-000000000003';
const CONN1 = '11111111-1111-4111-8111-111111111111';
const ORG1 = '22222222-2222-4222-8222-222222222222';

const ACTOR: UserActor = {
  type: 'user',
  userId: U1,
  aal: 'aal1',
  sessionId: '33333333-3333-4333-8333-333333333333',
};

const SAMPLE_DIGEST: ConversationWorkloadDigest = {
  windowDays: 7,
  generatedAt: '2026-12-23T12:00:00.000Z',
  routingEnabled: true,
  fallbackMode: 'round_robin',
  overdueReplyMinutes: 30,
  activeRuleCount: 2,
  totalOpen: 18,
  totalNew: 6,
  totalUnassigned: 4,
  totalOverdue: 5,
  medianFirstReplyMinutes: 22,
  members: [
    {
      userId: U1,
      displayName: 'Nguyễn Minh An',
      available: true,
      openCount: 12,
      newCount: 4,
      overdueCount: 4,
      repliedCount: 20,
      medianFirstReplyMinutes: 34,
      sharePercent: 86,
    },
    {
      userId: U2,
      displayName: 'Trần Thu Hà',
      available: true,
      openCount: 2,
      newCount: 1,
      overdueCount: 0,
      repliedCount: 8,
      medianFirstReplyMinutes: 9,
      sharePercent: 14,
    },
  ],
  channels: [
    { provider: 'zalo_oa', openCount: 11, unassignedCount: 3, overdueCount: 4, medianFirstReplyMinutes: 28 },
    { provider: 'facebook_page', openCount: 7, unassignedCount: 1, overdueCount: 1, medianFirstReplyMinutes: 14 },
  ],
};

function makeRuntime(overrides?: { stopped?: boolean; meterState?: 'none' | 'ok' | 'warn' | 'stop' }): Runtime {
  return {
    query: vi.fn(async (name: string) => {
      if (name === 'kernel.conversation.workload_digest') return SAMPLE_DIGEST;
      if (name === 'kernel.conversation.routing_ai_gate') return { stopped: overrides?.stopped ?? false };
      if (name === 'kernel.ai.meter.status') return { state: overrides?.meterState ?? 'ok' };
      throw new Error(`Unexpected query: ${name}`);
    }),
  } as unknown as Runtime;
}

describe('deterministic Inbox smart routing helpers', () => {
  it('normalizes Vietnamese diacritics and đ/Đ deterministically', () => {
    expect(normalizeRoutingText('  Đặt Hàng   Báo Giá   Gấp! ')).toBe('dat hang bao gia gap!');
    expect(normalizeRoutingText('Khiếu nại ĐƠN HÀNG')).toBe('khieu nai don hang');
  });

  it('evaluates ordered rules deterministically and skips disabled rules', () => {
    const rules: RoutingRuleCandidate[] = [
      {
        id: 'r-disabled',
        priority: 1,
        enabled: false,
        channelProvider: 'zalo_oa',
        channelConnectionId: null,
        conversationKind: null,
        keywordTags: ['báo giá'],
        assignMode: 'member',
        assigneeUserId: U1,
        poolUserIds: [],
      },
      {
        id: 'r-quote',
        priority: 10,
        enabled: true,
        channelProvider: 'zalo_oa',
        channelConnectionId: CONN1,
        conversationKind: 'direct',
        keywordTags: ['báo giá', 'đặt hàng'],
        assignMode: 'member',
        assigneeUserId: U2,
        poolUserIds: [],
      },
      {
        id: 'r-catchall',
        priority: 100,
        enabled: true,
        channelProvider: 'zalo_oa',
        channelConnectionId: null,
        conversationKind: null,
        keywordTags: [],
        assignMode: 'round_robin',
        assigneeUserId: null,
        poolUserIds: [U1, U2],
      },
    ];

    const matched = matchRoutingRule(rules, {
      channelProvider: 'zalo_oa',
      channelConnectionId: CONN1,
      conversationKind: 'direct',
      inboundText: 'Shop ơi gửi bao gia mẫu mới giúp em',
    });
    expect(matched?.id).toBe('r-quote');

    const fallback = matchRoutingRule(rules, {
      channelProvider: 'zalo_oa',
      channelConnectionId: CONN1,
      conversationKind: 'direct',
      inboundText: 'Xin chào shop',
    });
    expect(fallback?.id).toBe('r-catchall');
  });

  it('picks next round-robin member in sorted UUID order with wraparound', () => {
    expect(pickNextRoundRobin([], null)).toBeNull();
    expect(pickNextRoundRobin([U3, U1, U2], null)).toBe(U1);
    expect(pickNextRoundRobin([U3, U1, U2], U1)).toBe(U2);
    expect(pickNextRoundRobin([U3, U1, U2], U2)).toBe(U3);
    expect(pickNextRoundRobin([U3, U1, U2], U3)).toBe(U1);
  });
});

describe('runInboxWorkloadDigestAi (Uy bottleneck orchestrator)', () => {
  it('returns ai_off when analyzer is null or org kill switch is active without calling AI', async () => {
    const budget = new DraftBudget();
    const off = await runInboxWorkloadDigestAi({
      runtime: makeRuntime(),
      orgId: ORG1,
      actor: ACTOR,
      days: 7,
      analyzer: null,
      budget,
    });
    expect(off).toMatchObject({ status: 'ai_off', tainted: true, reasonCode: 'AI_OFF', proposals: [] });

    const analyzer = vi.fn();
    const stopped = await runInboxWorkloadDigestAi({
      runtime: makeRuntime({ stopped: true }),
      orgId: ORG1,
      actor: ACTOR,
      days: 7,
      analyzer,
      budget,
    });
    expect(stopped).toMatchObject({ status: 'ai_off', tainted: true, reasonCode: 'KILL_SWITCH' });
    expect(analyzer).not.toHaveBeenCalled();
  });

  it('returns budget_exceeded when AI meter is stopped or analyzer throws AiBudgetExhaustedError', async () => {
    const budget = new DraftBudget();
    const analyzer = vi.fn();
    const stopRes = await runInboxWorkloadDigestAi({
      runtime: makeRuntime({ meterState: 'stop' }),
      orgId: ORG1,
      actor: ACTOR,
      days: 7,
      analyzer,
      budget,
    });
    expect(stopRes).toMatchObject({ status: 'budget_exceeded', tainted: true, reasonCode: 'AI_BUDGET_EXHAUSTED' });
    expect(analyzer).not.toHaveBeenCalled();

    const throwingAnalyzer: InboxBottleneckAnalyzer = vi.fn(async () => {
      throw new AiBudgetExhaustedError('module', null);
    });
    const thrownRes = await runInboxWorkloadDigestAi({
      runtime: makeRuntime({ meterState: 'ok' }),
      orgId: ORG1,
      actor: ACTOR,
      days: 7,
      analyzer: throwingAnalyzer,
      budget,
    });
    expect(thrownRes).toMatchObject({ status: 'budget_exceeded', tainted: true, reasonCode: 'AI_BUDGET_EXHAUSTED' });
  });

  it('strips all member PII before calling Uy and maps M1/M2 aliases back to real userIds and display names', async () => {
    const capturedInputs: InboxBottleneckDigestInput[] = [];
    const analyzer: InboxBottleneckAnalyzer = async (input) => {
      capturedInputs.push(input);
      return {
        kind: 'ok',
        digest: {
          summary: 'M1 đang gánh 86% hội thoại mở và có 4 hội thoại quá hạn trên Zalo OA.',
          bottlenecks: ['M1 phản hồi trung bình 34 phút, cao hơn nhiều so với M2 (9 phút).'],
          proposals: [
            {
              action: 'create_rule',
              title: 'Chia đều tin nhắn Zalo OA giữa M1 và M2',
              reason: 'Giảm quá tải cho M1 và rút ngắn thời gian phản hồi đầu tiên.',
              suggestedRule: {
                name: 'Zalo OA chia đều M1 và M2',
                channelProvider: 'zalo_oa',
                conversationKind: 'direct',
                assignMode: 'round_robin',
                assigneeAlias: null,
                poolAliases: ['M1', 'M2'],
              },
            },
          ],
        },
      };
    };

    const res = await runInboxWorkloadDigestAi({
      runtime: makeRuntime(),
      orgId: ORG1,
      actor: ACTOR,
      days: 7,
      analyzer,
      budget: new DraftBudget(),
      language: 'vi',
    });

    // Verify strictly PII-free payload sent to Uy (no names, no UUIDs).
    expect(capturedInputs).toHaveLength(1);
    const serialized = JSON.stringify(capturedInputs[0]);
    expect(serialized).not.toContain('Nguyễn Minh An');
    expect(serialized).not.toContain('Trần Thu Hà');
    expect(serialized).not.toContain(U1);
    expect(serialized).not.toContain(U2);
    expect(capturedInputs[0]?.members.map((m) => m.alias)).toEqual(['M1', 'M2']);

    // Verify response replaces aliases with display names and resolves UUIDs for human approval.
    expect(res.status).toBe('ok');
    expect(res.tainted).toBe(true);
    expect(res.summary).toContain('Nguyễn Minh An');
    expect(res.bottlenecks[0]).toContain('Trần Thu Hà');
    expect(res.proposals[0]?.suggestedRule).toEqual({
      name: 'Zalo OA chia đều Nguyễn Minh An và Trần Thu Hà',
      channelProvider: 'zalo_oa',
      conversationKind: 'direct',
      assignMode: 'round_robin',
      assigneeUserId: null,
      poolUserIds: [U1, U2],
    });
  });

  it('returns unavailable when Uy refuses unsafe output', async () => {
    const res = await runInboxWorkloadDigestAi({
      runtime: makeRuntime(),
      orgId: ORG1,
      actor: ACTOR,
      days: 7,
      analyzer: async () => ({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' }),
      budget: new DraftBudget(),
    });
    expect(res).toMatchObject({ status: 'unavailable', tainted: true, reasonCode: 'AI_OUTPUT_UNSAFE', proposals: [] });
  });
});
