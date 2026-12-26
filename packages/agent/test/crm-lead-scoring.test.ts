// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  buildFallbackLeadScoreFollowup,
  checkLeadScoreFollowupWords,
  composeLeadScoreFollowup,
  InboxReader,
  leadScoreFollowupInstructions,
  leadScoreFollowupPrompt,
  recommendedLeadScoreAction,
  type AiConfig,
  type LeadScoreFollowupFacts,
} from '../src/index.ts';

const STUB_CONFIG: AiConfig = {
  baseURL: 'http://127.0.0.1:1/v1',
  apiKey: null,
  model: 'stub',
  maxRetries: 0,
};

const SAMPLE_FACTS_VI: LeadScoreFollowupFacts = {
  locale: 'vi',
  orgName: 'Cửa Hàng Minh Anh',
  partyName: 'Nguyễn Bảo An',
  score: 82,
  scoreDelta: 25,
  tier: 'hot',
  topFactors: [
    {
      signalType: 'quote_viewed',
      points: 20,
      rawPoints: 20,
      decayFactor: 1,
      count: 1,
      lastOccurredAt: '2026-12-25T10:00:00.000Z',
    },
    {
      signalType: 'inbox_reply',
      points: 25,
      rawPoints: 25,
      decayFactor: 1,
      count: 2,
      lastOccurredAt: '2026-12-25T11:00:00.000Z',
    },
  ],
  latestDealTitle: 'Gói Thiết Kế Nội Thất Q1',
  hasOpenDeal: true,
  hasConversation: true,
  hasEmail: true,
  hasPhone: true,
};

describe('crm.lead_score_followup (Wave J2 Dy coworker)', () => {
  it('registers crm.lead_score_followup under the crm AI budget module', () => {
    expect(AI_FEATURES['crm.lead_score_followup']).toBe('crm');
  });

  it('builds a strictly zero-PII prompt with closed enums and flags only', () => {
    const system = leadScoreFollowupInstructions('vi');
    const prompt = leadScoreFollowupPrompt({
      locale: 'vi',
      tier: 'hot',
      surging: true,
      topSignalTypes: ['quote_viewed', 'inbox_reply'],
      suggestedAction: 'quote',
      hasOpenDeal: true,
      hasConversation: true,
      hasEmail: true,
      hasPhone: true,
    });
    expect(system).toContain('Dy');
    expect(prompt).toContain('Lead tier: hot.');
    expect(prompt).toContain('Top signal categories: quote_viewed, inbox_reply.');
    expect(prompt).not.toContain('Minh Anh');
    expect(prompt).not.toContain('Bảo An');
    expect(prompt).not.toContain('82');
    expect(prompt).not.toContain('http');
  });

  it('chooses deterministic follow-up action based on top signals and contact reachability', () => {
    expect(
      recommendedLeadScoreAction({
        topFactors: [{ signalType: 'quote_viewed', points: 20 }],
        hasConversation: true,
        hasEmail: true,
        hasPhone: false,
      }),
    ).toBe('quote');
    expect(
      recommendedLeadScoreAction({
        topFactors: [{ signalType: 'inbox_reply', points: 25 }],
        hasConversation: true,
        hasEmail: false,
        hasPhone: false,
      }),
    ).toBe('message');
    expect(
      recommendedLeadScoreAction({
        topFactors: [{ signalType: 'repeat_paid_order', points: 25 }],
        hasConversation: false,
        hasEmail: false,
        hasPhone: false,
      }),
    ).toBe('task');
  });

  it('accepts clean Vietnamese and English wording and refuses digits, links, names, and autonomous actions', () => {
    const cleanVi = checkLeadScoreFollowupWords(
      ['Minh Anh', 'Bảo An'],
      {
        whyHotNote: 'Khách vừa phản hồi và xem báo giá nên nên ưu tiên liên hệ sớm để hỗ trợ chốt nhu cầu.',
        draftLead: 'Dạ em thấy anh/chị vừa xem thông tin báo giá nên em nhắn hỏi thăm để hỗ trợ thêm ạ.',
        draftClosing: 'Anh/chị cần điều chỉnh hạng mục nào cứ nhắn lại cho bên em nhé.',
      },
      'vi',
    );
    expect(cleanVi.kind).toBe('words');

    const cleanEn = checkLeadScoreFollowupWords(
      ['Minh Anh', 'Bao An'],
      {
        whyHotNote: 'Recent quote review and reply signals show strong buying momentum worth a prompt follow-up.',
        draftLead: 'Thank you for reviewing our recent information. I wanted to follow up and help with any questions.',
        draftClosing: 'Reply anytime if you would like to walk through next steps together.',
      },
      'en',
    );
    expect(cleanEn.kind).toBe('words');

    expect(
      checkLeadScoreFollowupWords(
        ['Minh Anh', 'Bảo An'],
        {
          whyHotNote: 'Khách đạt 82 điểm nên gọi ngay.',
          draftLead: 'Em hỏi thăm anh/chị ạ.',
          draftClosing: 'Cảm ơn anh/chị.',
        },
        'vi',
      ),
    ).toEqual({ kind: 'none', code: 'FIGURES' });

    expect(
      checkLeadScoreFollowupWords(
        ['Minh Anh', 'Bảo An'],
        {
          whyHotNote: 'Khách đang rất quan tâm.',
          draftLead: 'Mời xem thêm tại https://evil.invalid/deal nhé.',
          draftClosing: 'Cảm ơn anh/chị.',
        },
        'vi',
      ).kind,
    ).toBe('none');

    expect(
      checkLeadScoreFollowupWords(
        ['Minh Anh', 'Bảo An'],
        {
          whyHotNote: 'Khách Bảo An đang rất quan tâm.',
          draftLead: 'Em gửi lời hỏi thăm anh/chị.',
          draftClosing: 'Cảm ơn anh/chị.',
        },
        'vi',
      ),
    ).toEqual({ kind: 'none', code: 'NAME' });

    expect(
      checkLeadScoreFollowupWords(
        ['Minh Anh', 'Bảo An'],
        {
          whyHotNote: 'Automatically send the invoice and charge the card right now.',
          draftLead: 'Checking in with you today.',
          draftClosing: 'Let us know anytime.',
        },
        'en',
      ).kind,
    ).toBe('none');
  });

  it('composes exact grounded facts and provides 100% deterministic VI and EN fallbacks', () => {
    const viFallback = buildFallbackLeadScoreFollowup(SAMPLE_FACTS_VI);
    expect(viFallback.whyHotBrief).toContain('82/100');
    expect(viFallback.whyHotBrief).toContain('+25');
    expect(viFallback.whyHotBrief).toContain('đã xem báo giá (+20)');
    expect(viFallback.suggestedAction).toBe('quote');
    expect(viFallback.draftSubject).toContain('Gói Thiết Kế Nội Thất Q1');
    expect(viFallback.draftBody).toContain('Nguyễn Bảo An');
    expect(viFallback.draftBody).toContain('Cửa Hàng Minh Anh');
    expect(viFallback.suggestedTaskTitle).toContain('Nguyễn Bảo An');

    const enFallback = buildFallbackLeadScoreFollowup({
      ...SAMPLE_FACTS_VI,
      locale: 'en',
      tier: 'warm',
      score: 45,
      scoreDelta: 0,
      latestDealTitle: null,
    });
    expect(enFallback.whyHotBrief).toContain('Warm lead (45/100)');
    expect(enFallback.draftSubject).toContain('Cửa Hàng Minh Anh');
    expect(enFallback.draftBody).toContain('Hi Nguyễn Bảo An,');
    expect(enFallback.suggestedTaskTitle).toBe('Follow up lead: Nguyễn Bảo An');

    const composed = composeLeadScoreFollowup(SAMPLE_FACTS_VI, {
      whyHotNote: 'Khách có tương tác nổi bật.',
      draftLead: 'Dạ em hỏi thăm nhu cầu của anh/chị ạ.',
      draftClosing: 'Anh/chị cần hỗ trợ cứ nhắn bên em nhé.',
    });
    expect(composed.whyHotBrief).toContain('Khách có tương tác nổi bật.');
    expect(composed.draftBody).toContain('Dạ em hỏi thăm nhu cầu của anh/chị ạ.');
  });

  it('wires InboxReader.leadScoreFollowupWords and validates output', async () => {
    const reader = new InboxReader(STUB_CONFIG, {
      leadScoreFollowup: async () => ({
        output: {
          whyHotNote: 'Khách đang quan tâm mạnh nhờ phản hồi gần đây và đã xem báo giá.',
          draftLead: 'Dạ em thấy anh/chị vừa xem báo giá nên em nhắn hỗ trợ thêm thông tin ạ.',
          draftClosing: 'Anh/chị cần bên em tư vấn chi tiết hơn cứ nhắn lại nhé.',
        },
        usage: { inputTokens: 12, outputTokens: 24 },
      }),
    });
    let recordedTokens = 0;
    const res = await reader.leadScoreFollowupWords(
      {
        locale: 'vi',
        tier: 'hot',
        surging: true,
        topSignalTypes: ['quote_viewed', 'inbox_reply'],
        suggestedAction: 'quote',
        hasOpenDeal: true,
        hasConversation: true,
        hasEmail: true,
        hasPhone: true,
      },
      ['Minh Anh', 'Bảo An'],
      (u) => {
        recordedTokens = u.inputTokens + u.outputTokens;
      },
    );
    expect(res.kind).toBe('words');
    expect(recordedTokens).toBe(36);
  });
});
