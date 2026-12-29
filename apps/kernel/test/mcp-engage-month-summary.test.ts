// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Uy's monthly marketing report over MCP (#6826):
// - schedule.due date -> completed reportMonth resolution & monthDateRange boundaries;
// - deterministic figure checking (international & Vietnamese number formats, reportMonth date exemptions,
//   unmatched/hallucinated figure detection, visible review banner);
// - tool visibility gating (`ludy_marketing_month_summary` company-only; `ludy_notes_draft_create` requires
//   company grant + `ludy.notes.draft_write`, never read-only or member-bound);
// - end-to-end tool handler orchestration (server-side month-summary read + deterministic flagging + Runtime.execute).
import { describe, expect, it, vi } from 'vitest';
import { DomainError, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { toolsFor } from '../src/mcp-endpoint.ts';
import {
  applyUnmatchedFiguresBanner,
  checkReportDraftFigures,
  checkSalesWeekDraftFigures,
  collectSummaryFigures,
  isMonthlyReportScheduleDue,
  marketingReportTools,
  monthDateRange,
  previousReportMonthForScheduleDate,
  readMarketingMonthSummary,
  type MarketingMonthSummary,
} from '../src/mcp-engage-month-summary.ts';
import { McpWriteBudget } from '../src/mcp-write-limit.ts';

const grant = (scopes: string[], kind: 'company' | 'member' = 'company'): UserActor => ({
  type: 'user',
  userId: '00000000-0000-4000-8000-000000000001',
  aal: 'aal1',
  mcp: { grantId: '00000000-0000-4000-8000-000000000002', clientId: 'uy', clientName: 'Uy', scopes, kind },
});

describe('schedule.due monthly report calendar helpers (#6826)', () => {
  it('resolves the completed previous calendar month from a schedule.due date, including January rollover', () => {
    expect(previousReportMonthForScheduleDate('2026-12-01')).toBe('2026-11');
    expect(previousReportMonthForScheduleDate('2026-01-01')).toBe('2025-12');
    expect(previousReportMonthForScheduleDate('2026-03-15')).toBe('2026-02');
    expect(isMonthlyReportScheduleDue('2026-12-01')).toBe(true);
    expect(isMonthlyReportScheduleDue('2026-12-02')).toBe(false);
    expect(isMonthlyReportScheduleDue('2026-12-05', 5)).toBe(true);
  });

  it('computes exact calendar month bounds including leap years', () => {
    expect(monthDateRange('2026-11')).toEqual({ from: '2026-11-01', to: '2026-11-30', daysInMonth: 30 });
    expect(monthDateRange('2024-02')).toEqual({ from: '2024-02-01', to: '2024-02-29', daysInMonth: 29 });
    expect(monthDateRange('2026-02')).toEqual({ from: '2026-02-01', to: '2026-02-28', daysInMonth: 28 });
  });
});

describe('deterministic figure check on Uy monthly report drafts (#6826)', () => {
  const sampleBase = {
    reportMonth: '2026-11',
    from: '2026-11-01',
    to: '2026-11-30',
    social: {
      available: true,
      posts: 14,
      metrics: { impressions: 12500, reach: 8400, likes: 320 },
      clicks: 95,
      rows: [],
      truncated: false,
    },
    ads: {
      available: true,
      accounts: [
        {
          adAccountId: '00000000-0000-4000-8000-000000000010',
          adAccountName: 'Meta Main',
          currency: 'VND',
          spend: '4500000',
          impressions: 52000,
          clicks: 640,
          results: 45,
          costPerResult: '100000',
          campaigns: [],
        },
      ],
      accountsTruncated: false,
      spendByCurrency: { VND: '4500000' },
      totals: { impressions: 52000, clicks: 640, results: 45 },
      attribution: {
        crmAvailable: true,
        campaigns: [
          {
            adAccountId: '00000000-0000-4000-8000-000000000010',
            campaignName: 'CTM Fall',
            currency: 'VND',
            spend: '4500000',
            conversations: 30,
            wonDeals: 6,
            wonAmount: '18500000.5',
            costPerConversation: '150000',
            costPerWonDeal: '750000',
          },
        ],
        truncated: false,
      },
    },
    email: {
      available: true,
      campaignsSent: 3,
      totals: { total: 1200, sent: 1180, delivered: 1150, bounced: 30, complained: 0, skipped: 20, failed: 0, ambiguous: 0, unsubscribed: 5, totalClicks: 210 },
      campaigns: [],
      truncated: false,
    },
  };
  const summary: MarketingMonthSummary = { ...sampleBase, figures: collectSummaryFigures(sampleBase), tainted: true };

  it('passes when every figure in title and body matches the month-summary read (international and Vietnamese formats)', () => {
    const title = 'Báo cáo Marketing tháng 11/2026 (2026-11)';
    const body = [
      'Giai đoạn 01/11/2026 - 30/11/2026:',
      '- Social: 14 bài đăng, 12.500 lượt hiển thị, 8,400 tiếp cận, 320 lượt thích, 95 lượt nhấp.',
      '- Ads: chi tiêu 4.500.000 VND, 45 kết quả (100,000 VND/kết quả), 30 hội thoại, 6 đơn thắng trị giá 18.500.000,5 VND.',
      '- Email: 3 chiến dịch gửi 1.180 thư, giao thành công 1,150, 210 lượt nhấp.',
    ].join('\n');
    const checked = checkReportDraftFigures(title, body, summary);
    expect(checked.unmatched).toEqual([]);
    expect(checked.checkedCount).toBeGreaterThanOrEqual(12);
    expect(applyUnmatchedFiguresBanner(body, '2026-11', checked.unmatched)).toBe(body);
  });

  it('flags hallucinated or unmatched figures deterministically and prepends a visible Vietnamese review banner', () => {
    const title = 'Báo cáo Marketing tháng 11/2026';
    const body = 'Social đạt 14 bài đăng và 99,999 lượt tiếp cận (tăng 42.5%). Chi phí quảng cáo 4.500.000 VND, doanh thu ước tính 50.000.000 VND.';
    const checked = checkReportDraftFigures(title, body, summary);
    expect(checked.unmatched).toEqual(['99,999', '42.5', '50.000.000']);
    const flaggedBody = applyUnmatchedFiguresBanner(body, '2026-11', checked.unmatched);
    expect(flaggedBody).toContain('Cảnh báo kiểm tra số liệu (AI - Uy)');
    expect(flaggedBody).toContain('`99,999`');
    expect(flaggedBody).toContain('`42.5`');
    expect(flaggedBody).toContain('`50.000.000`');
    expect(flaggedBody).toContain(body);
  });

  it('catches and flags currency-prefixed and unit/multiplier-suffixed marketing figures while ignoring alphanumeric IDs', () => {
    const emptySummary: Pick<MarketingMonthSummary, 'reportMonth' | 'figures'> = { reportMonth: '2026-11', figures: ['14'] };
    const title = 'Báo cáo tháng 11/2026';
    const body = 'Chiến dịch campaign_1 (v2, T11, Q4): chi tiêu 12tr, 500k, 50M, ROAS 4.2x, 500000VND, 150USD, 4.500.000d, VND500000, và 14tr doanh thu ảo.';
    const checked = checkReportDraftFigures(title, body, emptySummary);
    expect(checked.unmatched).toEqual(['12tr', '500k', '50M', '4.2x', '500000VND', '150USD', '4.500.000d', 'VND500000', '14tr']);
    expect(checked.checkedCount).toBe(9);

    // Genuine alphanumeric IDs alone do not trigger false positives.
    const idsOnly = checkReportDraftFigures('Báo cáo tháng 11/2026', 'Chiến dịch campaign_1 bản v2 cho T11 và Q4 ổn định.', emptySummary);
    expect(idsOnly.checkedCount).toBe(0);
    expect(idsOnly.unmatched).toEqual([]);

    // Currency-suffixed and multiplier-shorthand figures whose scaled canonical value IS in summary.figures match cleanly.
    const matched = checkReportDraftFigures('Báo cáo tháng 11/2026', 'Chi phí quảng cáo 4.500.000d (tức 4.5tr hay VND4500000) cho 14 bài đăng.', summary);
    expect(matched.unmatched).toEqual([]);
    expect(matched.checkedCount).toBe(4);
  });
});

describe('MCP tool visibility and end-to-end orchestration (#6826)', () => {
  const stubRuntime = {} as unknown as Runtime;
  const listed = (actor: UserActor) => toolsFor(stubRuntime, actor, '00000000-0000-4000-8000-000000000099', new DraftBudget(), new McpWriteBudget()).map((t) => t.name);

  it('exposes ludy_notes_draft_create only to company grants holding ludy.notes.draft_write and ludy_marketing_month_summary only to company grants', () => {
    expect(listed(grant(['ludy.read']))).toContain('ludy_marketing_month_summary');
    expect(listed(grant(['ludy.read']))).not.toContain('ludy_notes_draft_create');
    expect(listed(grant(['ludy.read', 'ludy.notes.draft_write']))).toContain('ludy_notes_draft_create');
    expect(listed(grant(['ludy.read', 'ludy.engage.write']))).not.toContain('ludy_notes_draft_create');
    expect(listed(grant(['ludy.member.read'], 'member'))).not.toContain('ludy_marketing_month_summary');
    expect(listed(grant(['ludy.read', 'ludy.notes.draft_write'], 'member'))).not.toContain('ludy_notes_draft_create');
  });

  it('aggregates Social, Ads, and Email reads gracefully when one module is switched off (MODULE_OFF) and flags unmatched figures before calling notes.mcp.draft_create', async () => {
    const query = vi.fn(async (name: string) => {
      if (name === 'social.mcp.metrics_summary') {
        return {
          rows: [{ variantId: 'v1', postId: 'p1', provider: 'facebook_page', publishedAt: '2026-11-10T08:00:00.000Z', metrics: { impressions: 2500 }, clicks: 40 }],
          truncated: false,
        };
      }
      if (name === 'ads.mcp.spend') throw new DomainError('MODULE_OFF', 404, 'Ads off');
      if (name === 'email.mcp.campaigns') return { campaigns: [{ id: 'c1', name: 'Tháng 11', status: 'sent', sentAt: '2026-11-20T03:00:00.000Z' }], total: 1 };
      if (name === 'email.mcp.campaign_results') {
        return {
          campaignId: 'c1',
          name: 'Tháng 11',
          recipients: { total: 500, sent: 500, delivered: 490, bounced: 10, complained: 0, skipped: 0, failed: 0, ambiguous: 0 },
          unsubscribed: 2,
          clickTrackingEnabled: true,
          totalClicks: 75,
        };
      }
      throw new DomainError('QUERY_NOT_FOUND', 404, name);
    });
    const execute = vi.fn(async (_cmd: string, payload: Record<string, unknown>) => ({
      noteId: '00000000-0000-4000-8000-000000000123',
      revision: 1,
      created: true,
      reportMonth: payload.reportMonth,
      dedupeKey: `uy:monthly_marketing_report:${String(payload.reportMonth)}`,
    }));
    const rt = { query, execute } as unknown as Runtime;
    const actor = grant(['ludy.read', 'ludy.notes.draft_write']);
    const orgId = '00000000-0000-4000-8000-000000000099';

    const summary = await readMarketingMonthSummary(rt, actor, orgId, '2026-11', new Date('2026-12-01T02:00:00.000Z'));
    expect(summary.social.available).toBe(true);
    expect(summary.social.posts).toBe(1);
    expect(summary.ads.available).toBe(false);
    expect(summary.email.available).toBe(true);
    expect(summary.email.totals.delivered).toBe(490);
    expect(summary.figures).toContain('2500');
    expect(summary.figures).toContain('490');

    const tools = marketingReportTools(rt, actor, orgId, new McpWriteBudget(), async () => 0);
    const createTool = tools.find((t) => t.name === 'ludy_notes_draft_create');
    expect(createTool).toBeDefined();
    const res = await createTool!.read({
      reportMonth: '2026-11',
      title: 'Báo cáo tháng 11/2026',
      body: 'Social đạt 2,500 lượt hiển thị. Email giao 490 thư. Doanh số đoán 888,888 VND.',
    });
    expect(res).toMatchObject({
      noteId: '00000000-0000-4000-8000-000000000123',
      created: true,
      flagged: true,
      unmatchedFigures: ['888,888'],
      tainted: true,
    });
    expect(execute).toHaveBeenCalledTimes(1);
    const savedPayload = execute.mock.calls[0]?.[1] as { body: string };
    expect(savedPayload.body).toContain('Cảnh báo kiểm tra số liệu (AI - Uy)');
    expect(savedPayload.body).toContain('`888,888`');
  });

  it('refuses ludy_notes_draft_create before consuming rate/daily budgets or running reads when grant lacks ludy.notes.draft_write', async () => {
    const query = vi.fn();
    const execute = vi.fn();
    const chargeDailyDraft = vi.fn(async () => 0);
    const rt = { query, execute } as unknown as Runtime;
    const readOnlyActor = grant(['ludy.read']);
    const tools = marketingReportTools(rt, readOnlyActor, '00000000-0000-4000-8000-000000000099', new McpWriteBudget(), chargeDailyDraft);
    const createTool = tools.find((t) => t.name === 'ludy_notes_draft_create');
    expect(createTool).toBeDefined();
    await expect(
      createTool!.read({
        reportMonth: '2026-11',
        title: 'Báo cáo tháng 11/2026',
        body: 'Nội dung',
      }),
    ).rejects.toThrow(DomainError);
    expect(chargeDailyDraft).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('checks Dy sales_week drafts against ludy_sales_week_summary, refusing mismatches naming the field and saving matching drafts as dy (#8181)', async () => {
    expect(listed(grant(['ludy.read']))).toContain('ludy_sales_week_summary');
    expect(listed(grant(['ludy.read'], 'member'))).toContain('ludy_sales_week_summary');

    const salesSummary = {
      weekStart: '2026-12-07',
      weekEnd: '2026-12-13',
      newContacts: { total: 4, bySource: [{ source: 'facebook_page', count: 3 }, { source: 'manual', count: 1 }] },
      newDeals: 2,
      quotes: { sent: 3, accepted: 1, declined: 1, expired: 0 },
      orders: { count: 1, valueByCurrency: { VND: '15000000' } },
      deliveries: { delivered: 2, failed: 1 },
      openDealsByStage: [{ stageId: '00000000-0000-4000-8000-000000000011', stageName: 'Báo giá', position: 1, count: 2, valueByCurrency: { VND: '25000000' } }],
      staleDeals: [{ dealId: '00000000-0000-4000-8000-000000000012', stageId: '00000000-0000-4000-8000-000000000011', amount: '12000000', currency: 'VND', reason: 'past_close', sinceOn: '2026-11-15' }],
      figures: ['0', '1', '12000000', '15000000', '2', '25000000', '3', '4'],
      tainted: true as const,
    };

    const goodCheck = checkSalesWeekDraftFigures(
      'Báo cáo bán hàng tuần 07/12/2026 - 13/12/2026',
      'Tuần rồi (2026-12-07 đến 2026-12-13): 4 liên hệ mới (Facebook 3, thủ công 1), 2 cơ hội mới, 3 báo giá gửi (1 chấp nhận, 1 từ chối, 0 hết hạn), 1 đơn hàng trị giá 15.000.000 VND, 2 lượt giao thành công và 1 giao thất bại. Cơ hội chậm nhất trị giá 12.000.000 VND quá hạn chốt từ 15/11/2026 (2026-11-15).',
      salesSummary,
    );
    expect(goodCheck.mismatched).toEqual([]);
    expect(goodCheck.checkedCount).toBeGreaterThanOrEqual(11);

    const badCheck = checkSalesWeekDraftFigures(
      'Báo cáo bán hàng tuần 07/12/2026',
      'Tuần rồi có 99 đơn hàng, doanh thu 88.000.000 VND.',
      salesSummary,
    );
    expect(badCheck.mismatched).toEqual([
      { token: '99', field: 'orders.count', location: 'body' },
      { token: '88.000.000', field: 'orders.valueByCurrency', location: 'body' },
    ]);

    // Customer care (#13654): its numbers pass only in a clause about customer care, and a wrong one is refused naming its own field.
    const withSupport = { ...salesSummary, support: { inquiries: 12, answered: 10, waiting: 2, medianReplyMinutes: 95, partial: false } };
    const care = (body: string) => checkSalesWeekDraftFigures('Tuần 07/12/2026', body, withSupport).mismatched.map((m) => [m.token, m.field]);
    expect(care('Có 12 lượt khách nhắn, 10 lượt đã trả lời, thường sau 95 phút, còn 2 khách chờ trả lời.')).toEqual([]);
    expect(care('Có 77 lượt khách nhắn, 10 lượt đã trả lời, còn 2 khách chờ trả lời.')).toEqual([['77', 'support.inquiries']]);
    expect(care('Có 12 lượt khách nhắn, 77 lượt đã trả lời, còn 2 khách chờ trả lời.')).toEqual([['77', 'support.answered']]);
    expect(care('Có 12 lượt khách nhắn, 10 lượt đã trả lời, còn 77 khách chờ trả lời.')).toEqual([['77', 'support.waiting']]);
    expect(care('Thường trả lời sau 77 phút.')).toEqual([['77', 'support.medianReplyMinutes']]);
    expect(care('Có 77 cơ hội mới, 10 lượt đã trả lời.')).toEqual([['77', 'newDeals']]);
    // A number takes its own words, never a neighbour's, and is held to its own figure.
    expect(care('Tuần rồi có 12 khách mới và 10 lượt đã trả lời.').map(([token]) => token)).toEqual(['12']);
    expect(care('Tuần rồi có 12 giao thất bại và 10 lượt đã trả lời.').map(([token]) => token)).toEqual(['12']);
    expect(care('Có 4 khách mới và 10 lượt đã trả lời.')).toEqual([]);
    expect(care('Doanh thu 15.000.000 VND và 12 lượt khách nhắn.')).toEqual([]);
    expect(care('Đã trả lời 10/12 lượt khách nhắn, chờ trả lời: 2 khách.')).toEqual([]);
    expect(care('Đã trả lời 10 lượt khách nhắn.')).toEqual([]);
    expect(care('Đã trả lời 12 lượt khách nhắn.')).toEqual([['12', 'support.answered']]);
    expect(care('Chờ trả lời 2 lượt khách nhắn.')).toEqual([]);
    expect(care('Chờ trả lời 12 lượt khách nhắn.')).toEqual([['12', 'support.waiting']]);
    expect(care('Đã trả lời 2 báo giá của khách nhắn.')).toEqual([]);
    expect(care('Đã trả lời 77 báo giá của khách nhắn.')).toEqual([['77', 'quotes.sent']]);
    expect(care('Có 95 lượt khách nhắn.')).toEqual([['95', 'support.inquiries']]);
    expect(care('Có 3 báo giá đang chờ phản hồi.')).toEqual([]);
    // A reply time never vouches for an order count.
    expect(care('Tuần rồi có 95 đơn hàng.')).toEqual([['95', 'orders.count']]);

    // B1 regression: bare years, date-shaped money, and unprefixed ratios must never smuggle fabricated numbers.
    for (const smuggled of [
      'Doanh thu 2026.000.000 VND.',
      'Doanh thu 2026 triệu VND.',
      'Tuần rồi chốt 2026 đơn hàng.',
      'Doanh thu 7-12.000.000 VND.',
      'Doanh thu 12/2026.000 VND.',
      'Doanh thu 07/12 triệu VND.',
      'Tuần rồi có 7/12 đơn hàng.',
    ]) {
      const check = checkSalesWeekDraftFigures('Báo cáo bán hàng tuần 07/12/2026', smuggled, salesSummary);
      expect(check.mismatched.length, smuggled).toBeGreaterThan(0);
    }

    // B2 regression: space-separated Vietnamese multipliers and percentages fail closed when not in summary.figures,
    // while matching scaled amounts (15 triệu -> 15000000) and plain counts followed by single-letter words (4 đơn) pass.
    const summaryWithFive = { ...salesSummary, figures: [...salesSummary.figures, '5'] };
    for (const fabricated of [
      'Doanh thu 5 tỷ VND.',
      'Doanh thu 5 triệu VND.',
      'Doanh thu 5 nghìn VND.',
      'Tỷ lệ chốt tăng 5%.',
    ]) {
      const check = checkSalesWeekDraftFigures('Báo cáo bán hàng tuần 07/12/2026', fabricated, summaryWithFive);
      expect(check.mismatched.length, fabricated).toBeGreaterThan(0);
    }
    const spacedValid = checkSalesWeekDraftFigures(
      'Báo cáo bán hàng tuần 07/12/2026 - 13/12/2026',
      'Tuần rồi có 1 đơn hàng trị giá 15 triệu VND, 4 liên hệ mới và 2 cơ hội mới (năm 2026).',
      salesSummary,
    );
    expect(spacedValid.mismatched).toEqual([]);

    const query = vi.fn(async (name: string) => {
      if (name === 'crm.mcp.sales_week_summary') return salesSummary;
      throw new DomainError('QUERY_NOT_FOUND', 404, name);
    });
    const execute = vi.fn(async (_cmd: string, payload: Record<string, unknown>) => ({
      noteId: '00000000-0000-4000-8000-000000000222',
      revision: 1,
      created: true,
      kind: 'sales_week',
      weekStart: payload.weekStart,
      dedupeKey: `dy:sales_week:${String(payload.weekStart)}`,
    }));
    const rt = { query, execute } as unknown as Runtime;
    const actor = grant(['ludy.read', 'ludy.notes.draft_write']);
    const tools = marketingReportTools(rt, actor, '00000000-0000-4000-8000-000000000099', new McpWriteBudget(), async () => 0);
    const createTool = tools.find((t) => t.name === 'ludy_notes_draft_create')!;

    await expect(
      createTool.read({
        kind: 'sales_week',
        weekStart: '2026-12-07',
        title: 'Báo cáo bán hàng tuần 07/12/2026',
        body: 'Tuần rồi chốt 99 đơn hàng.',
      }),
    ).rejects.toMatchObject({
      code: 'SALES_WEEK_FIGURE_MISMATCH',
      status: 422,
      details: expect.objectContaining({ field: 'orders.count', weekStart: '2026-12-07' }),
    });
    expect(execute).not.toHaveBeenCalled();

    const saved = await createTool.read({
      kind: 'sales_week',
      weekStart: '2026-12-07',
      title: 'Báo cáo bán hàng tuần 07/12/2026',
      body: 'Tuần rồi có 4 liên hệ mới, 2 cơ hội mới, 1 đơn hàng 15.000.000 VND và 2 lượt giao hàng.',
    });
    expect(saved).toMatchObject({
      noteId: '00000000-0000-4000-8000-000000000222',
      created: true,
      kind: 'sales_week',
      weekStart: '2026-12-07',
      dedupeKey: 'dy:sales_week:2026-12-07',
      flagged: false,
      unmatchedFigures: [],
      tainted: true,
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[1]).toMatchObject({ kind: 'sales_week', weekStart: '2026-12-07', coworker: 'dy' });
  });
});
