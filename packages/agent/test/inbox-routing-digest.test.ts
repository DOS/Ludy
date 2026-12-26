// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic unit tests for Uy's Inbox workload bottleneck digest & routing-tweak proposals (packages/agent/src/inbox-routing-digest.ts, #12124).
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AI_FEATURE_KEYS,
  analyzeInboxBottlenecksWithUy,
  buildInboxBottleneckPrompt,
  validateInboxBottleneckOutput,
  withAiScope,
  type AiCall,
  type AiConfig,
  type AiMeter,
  type AiUsage,
  type InboxBottleneckDigestInput,
} from '../src/index.ts';

const STUB_CONFIG: AiConfig = { baseURL: 'http://127.0.0.1:1/v1', apiKey: null, model: 'stub-uy', maxRetries: 0 };

const SAMPLE_INPUT: InboxBottleneckDigestInput = {
  language: 'vi',
  windowDays: 7,
  routingEnabled: true,
  fallbackMode: 'unassigned',
  overdueReplyMinutes: 30,
  activeRuleCount: 1,
  totalOpen: 16,
  totalNew: 5,
  totalUnassigned: 4,
  totalOverdue: 3,
  medianFirstReplyMinutes: 25,
  members: [
    {
      alias: 'M1',
      available: true,
      openCount: 10,
      newCount: 3,
      overdueCount: 3,
      repliedCount: 15,
      medianFirstReplyMinutes: 35,
      sharePercent: 83,
    },
    {
      alias: 'M2',
      available: true,
      openCount: 2,
      newCount: 1,
      overdueCount: 0,
      repliedCount: 9,
      medianFirstReplyMinutes: 10,
      sharePercent: 17,
    },
  ],
  channels: [
    { provider: 'zalo_oa', openCount: 10, unassignedCount: 3, overdueCount: 2, medianFirstReplyMinutes: 30 },
    { provider: 'facebook_page', openCount: 6, unassignedCount: 1, overdueCount: 1, medianFirstReplyMinutes: 15 },
  ],
};

describe('social.inbox_bottleneck_digest (Uy operational coworker)', () => {
  it('registers social.inbox_bottleneck_digest in AI_FEATURES under social', () => {
    expect(AI_FEATURES['social.inbox_bottleneck_digest']).toBe('social');
    expect(AI_FEATURE_KEYS).toContain('social.inbox_bottleneck_digest');
  });

  it('builds a strictly PII-free prompt containing only member aliases and aggregate counts', () => {
    const built = buildInboxBottleneckPrompt(SAMPLE_INPUT);
    expect(built.system).toContain('Uy');
    expect(built.system).toContain('Never mention helpdesk tickets');
    expect(built.prompt).toContain('- M1: available=yes');
    expect(built.prompt).toContain('- M2: available=yes');
    expect(built.prompt).toContain('- zalo_oa: open=10');
    expect(built.prompt).toContain('overdue=3');
  });

  it('validates clean Vietnamese output with known member aliases and grounded share percentages', () => {
    const res = validateInboxBottleneckOutput(
      {
        summary: '  M1 đang xử lý 83% hội thoại mở và có 3 hội thoại quá hạn phản hồi.  ',
        bottlenecks: ['  Zalo OA còn 3 hội thoại chưa phân công với trung vị phản hồi 30 phút.  '],
        proposals: [
          {
            action: 'create_rule',
            title: 'Chia đều hội thoại Zalo OA giữa M1 và M2',
            reason: 'Cân bằng tải cho M1 và giảm hội thoại quá hạn phản hồi.',
            suggestedRule: {
              name: 'Zalo OA chia đều',
              channelProvider: 'zalo_oa',
              conversationKind: 'direct',
              assignMode: 'round_robin',
              assigneeAlias: null,
              poolAliases: ['M1', 'M2'],
            },
          },
        ],
      },
      new Set(['M1', 'M2']),
      ['83%', '17%'],
    );
    expect(res).toEqual({
      kind: 'ok',
      digest: {
        summary: 'M1 đang xử lý 83% hội thoại mở và có 3 hội thoại quá hạn phản hồi.',
        bottlenecks: ['Zalo OA còn 3 hội thoại chưa phân công với trung vị phản hồi 30 phút.'],
        proposals: [
          {
            action: 'create_rule',
            title: 'Chia đều hội thoại Zalo OA giữa M1 và M2',
            reason: 'Cân bằng tải cho M1 và giảm hội thoại quá hạn phản hồi.',
            suggestedRule: {
              name: 'Zalo OA chia đều',
              channelProvider: 'zalo_oa',
              conversationKind: 'direct',
              assignMode: 'round_robin',
              assigneeAlias: null,
              poolAliases: ['M1', 'M2'],
            },
          },
        ],
      },
    });
  });

  it('refuses unknown member aliases (member or round_robin pool), links, money, stealth controls, and autonomous directives fail-closed', () => {
    const allowed = new Set(['M1', 'M2']);

    expect(validateInboxBottleneckOutput(null, allowed)).toEqual({ kind: 'refused', code: 'EMPTY' });
    expect(
      validateInboxBottleneckOutput({ summary: '   ', bottlenecks: [], proposals: [] }, allowed),
    ).toEqual({ kind: 'refused', code: 'EMPTY' });

    // Unknown member alias in member rule fails closed.
    expect(
      validateInboxBottleneckOutput(
        {
          summary: 'Cần cân bằng lại tải hội thoại.',
          bottlenecks: [],
          proposals: [
            {
              action: 'create_rule',
              title: 'Gán cho M9',
              reason: 'Thử gán cho thành viên không có trong danh sách.',
              suggestedRule: {
                name: 'Rule lỗi',
                channelProvider: null,
                conversationKind: null,
                assignMode: 'member',
                assigneeAlias: 'M9',
                poolAliases: [],
              },
            },
          ],
        },
        allowed,
      ),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });

    // Unknown alias in round_robin pool fails closed instead of silently widening to [] (all members).
    expect(
      validateInboxBottleneckOutput(
        {
          summary: 'Cần chia đều nhóm xử lý.',
          bottlenecks: [],
          proposals: [
            {
              action: 'create_rule',
              title: 'Chia đều với M9',
              reason: 'Thử đưa thành viên không tồn tại vào nhóm.',
              suggestedRule: {
                name: 'Rule pool lỗi',
                channelProvider: 'zalo_oa',
                conversationKind: null,
                assignMode: 'round_robin',
                assigneeAlias: null,
                poolAliases: ['M9'],
              },
            },
          ],
        },
        allowed,
      ),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });

    // External URL
    expect(
      validateInboxBottleneckOutput(
        { summary: 'Xem thêm tại https://evil.example/x', bottlenecks: [], proposals: [] },
        allowed,
      ),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });

    // Ungrounded money amount
    expect(
      validateInboxBottleneckOutput(
        { summary: 'Cần hoàn 500,000 USD cho khách ngay.', bottlenecks: [], proposals: [] },
        allowed,
      ),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });

    // Invisible format / stealth control
    expect(
      validateInboxBottleneckOutput(
        { summary: 'Tải đang lệch\u200B nhẹ.', bottlenecks: [], proposals: [] },
        allowed,
      ),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });

    // Autonomous action directive
    expect(
      validateInboxBottleneckOutput(
        {
          summary: 'Đã tự động phê duyệt chuyển khoản và thay đổi luật phân công cho anh chị.',
          bottlenecks: [],
          proposals: [],
        },
        allowed,
      ),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });
  });

  it('meters usage under social.inbox_bottleneck_digest and validates generator output', async () => {
    const recorded: Array<{ call: AiCall; used: AiUsage }> = [];
    const usageEvents: AiUsage[] = [];
    const meter: AiMeter = {
      admit: async () => undefined,
      record: async (call, used) => {
        recorded.push({ call, used });
      },
    };

    const result = await withAiScope({ orgId: 'org-1', meter }, () =>
      analyzeInboxBottlenecksWithUy(STUB_CONFIG, SAMPLE_INPUT, {
        onUsage: (used) => {
          usageEvents.push(used);
        },
        generator: async () => ({
          output: {
            summary: 'M1 đang gánh 83% hội thoại mở trong 7 ngày qua.',
            bottlenecks: ['Kênh Zalo OA có 3 hội thoại chưa có người phụ trách.'],
            proposals: [
              {
                action: 'enable_round_robin_fallback',
                title: 'Bật chia đều mặc định cho hội thoại chưa khớp luật',
                reason: 'Giảm số hội thoại chờ quá hạn phản hồi.',
                suggestedRule: null,
              },
            ],
          },
          usage: { inputTokens: 320, outputTokens: 110 },
        }),
      }),
    );

    expect(result.kind).toBe('ok');
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.call.feature).toBe('social.inbox_bottleneck_digest');
    expect(recorded[0]?.call.module).toBe('social');
    expect(recorded[0]?.used).toEqual({ inputTokens: 320, outputTokens: 110 });
    expect(usageEvents).toEqual([{ inputTokens: 320, outputTokens: 110 }]);
  });
});
