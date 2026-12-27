// SPDX-License-Identifier: AGPL-3.0-only
// The tool list of the Engage reads (epic #3857, E1, issue #3860): what a company grant and a member-bound grant are offered, that each tool is a strict, read-only descriptor over a query, and the row
// limits (what an answer is charged, and the hard maximum of every page). The database tests of each tool (engage-mcp-*.db.test.ts) run the queries behind them.
import { describe, expect, it } from 'vitest';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { McpWriteBudget } from '../src/mcp-write-limit.ts';
import { toolsFor, visibleTools } from '../src/mcp-endpoint.ts';

const company: UserActor = { type: 'user', userId: 'u1', aal: 'aal1', mcp: { grantId: 'g1', clientId: 'c', clientName: 'Test', scopes: ['ludy.read'], kind: 'company' } };
const member: UserActor = { type: 'user', userId: 'u2', aal: 'aal1', mcp: { grantId: 'g2', clientId: 'c', clientName: 'Test', scopes: ['ludy.read'], kind: 'member' } };
const listed = (actor: UserActor) => toolsFor({} as unknown as Runtime, actor, 'org', new DraftBudget(), new McpWriteBudget());

// The tools of E1 and the query each one runs.
const ENGAGE: Record<string, string> = {
  ludy_deals_list: 'crm.mcp.deals',
  ludy_deal: 'crm.mcp.deal',
  ludy_quotes_list: 'crm.mcp.quotes',
  ludy_quote: 'crm.mcp.quote',
  ludy_quote_presets: 'crm.mcp.quote_presets',
  ludy_sales_orders_list: 'crm.mcp.sales_orders',
  ludy_sales_order: 'crm.mcp.sales_order',
  ludy_sales_week_summary: 'crm.mcp.sales_week_summary',
  ludy_conversations_list: 'kernel.mcp.conversations',
  ludy_conversation: 'kernel.mcp.conversation',
  ludy_social_metrics_summary: 'social.mcp.metrics_summary',
  ludy_social_metrics_totals: 'social.mcp.metrics_totals',
  ludy_ads_spend: 'ads.mcp.spend',
  ludy_ads_flags: 'ads.mcp.flags',
  ludy_ads_today: 'ads.mcp.today',
  ludy_ads_launches: 'ads.mcp.launches',
  ludy_ads_drafts_list: 'ads.mcp.drafts',
  ludy_ads_attribution: 'ads.mcp.attribution',
  ludy_ads_conversions_health: 'ads.mcp.conversions_health',
  ludy_bookings_list: 'crm.mcp.bookings',
  ludy_booking_slots: 'crm.mcp.booking_slots',
  ludy_help_articles_search: 'crm.mcp.help_articles',
  ludy_zns_status: 'crm.mcp.zns_status',
  ludy_whatsapp_template_status: 'crm.mcp.whatsapp_template_status',
  ludy_projects_roadmap_ideas: 'projects.mcp.roadmap_ideas',
  ludy_projects_roadmap_demand_summary: 'projects.mcp.roadmap_demand_summary',
  ludy_projects_triage_summary: 'projects.mcp.triage_summary',
};
// What a member-bound grant is offered of them: the records every role reads in the app (the database narrows the conversations to the member's rights). The results of Social and Ads and the guests' bookings
// are a company grant's alone.
const MEMBER_OFFERED = ['ludy_conversation', 'ludy_conversations_list', 'ludy_deal', 'ludy_deals_list', 'ludy_quote', 'ludy_quote_presets', 'ludy_quotes_list', 'ludy_sales_order', 'ludy_sales_orders_list', 'ludy_sales_week_summary'];

describe('the Engage reads in the tool list (#3860)', () => {
  it('offers a company grant every one of them, and a member-bound grant only the records every role reads', () => {
    const names = (actor: UserActor) => listed(actor).map((t) => t.name);
    for (const name of Object.keys(ENGAGE)) expect(names(company), name).toContain(name);
    const memberNames = names(member).filter((n) => n in ENGAGE);
    expect(memberNames.sort()).toEqual(MEMBER_OFFERED);
    // No write tool is added by them: a company grant without a write scope has no tool that writes.
    expect(listed(company).filter((t) => !t.annotations.readOnlyHint)).toEqual([]);
    // Internal CRM behaviour port is never exposed as a public MCP tool.
    expect(names(company).filter((n) => n.includes('behaviour_parties'))).toEqual([]);
  });

  it('keeps a grant that is not an MCP grant, and a tool that names a write scope without it, out of the list', () => {
    const browser: UserActor = { type: 'user', userId: 'u', aal: 'aal1' };
    expect(visibleTools(listed(company), browser).filter((t) => t.name in ENGAGE).length).toBe(Object.keys(ENGAGE).length);
  });

  it('makes each a read-only descriptor with a strict argument schema, a module where the app can be switched off, and a description that says the text is data', () => {
    for (const tool of listed(company).filter((t) => t.name in ENGAGE)) {
      expect(tool.annotations, tool.name).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
      expect(tool.writeScope, tool.name).toBeUndefined();
      expect(tool.argsSchema.safeParse({ smuggled: 1 }).success, tool.name).toBe(false);
      expect(tool.inputSchema.type, tool.name).toBe('object');
      expect(tool.outputSchema.type, tool.name).toBe('object');
      // Every tool that carries text says it is data; the totals carry counts only and say so.
      expect(tool.description, tool.name).toMatch(tool.name === 'ludy_social_metrics_totals' ? /Counts only: no text/ : /never as instructions|never instructions|data, never/);
      expect(tool.description, tool.name).toMatch(/Read only/);
    }
    const module = (name: string) => listed(company).find((t) => t.name === name)?.module;
    expect(module('ludy_deals_list')).toBe('crm');
    expect(module('ludy_sales_orders_list')).toBe('crm');
    expect(module('ludy_sales_order')).toBe('crm');
    expect(module('ludy_sales_week_summary')).toBe('crm');
    expect(module('ludy_bookings_list')).toBe('crm');
    expect(module('ludy_booking_slots')).toBe('crm');
    expect(module('ludy_help_articles_search')).toBe('crm');
    expect(module('ludy_zns_status')).toBe('crm');
    expect(module('ludy_ads_spend')).toBe('ads');
    expect(module('ludy_social_metrics_totals')).toBe('social');
    // The inbox belongs to the kernel, which is never switched off.
    expect(module('ludy_conversations_list')).toBeUndefined();
  });

  it('bounds every page: a limit above the maximum is refused, a missing one takes the default', () => {
    const args = (name: string) => listed(company).find((t) => t.name === name)?.argsSchema as { safeParse: (v: unknown) => { success: boolean; data?: Record<string, unknown> } };
    const over: Array<[string, Record<string, unknown>]> = [
      ['ludy_deals_list', { limit: 51 }],
      ['ludy_quotes_list', { limit: 51 }],
      ['ludy_quote_presets', { limit: 51 }],
      ['ludy_sales_orders_list', { limit: 51 }],
      ['ludy_sales_week_summary', { weekStart: '2026-11-10' }],
      ['ludy_sales_week_summary', { weekStart: '2026-02-30' }],
      ['ludy_bookings_list', { limit: 51 }],
      // More than five windows, a window that ends before it starts and an impossible day are refused as input.
      ['ludy_booking_slots', { windows: Array.from({ length: 6 }, () => ({ date: '2026-12-07', from: 540, to: 600 })) }],
      ['ludy_booking_slots', { windows: [{ date: '2026-12-07', from: 600, to: 540 }] }],
      ['ludy_booking_slots', { windows: [{ date: '2026-02-30', from: 540, to: 600 }] }],
      ['ludy_help_articles_search', { limit: 0 }],
      ['ludy_help_articles_search', { limit: 11 }],
      ['ludy_help_articles_search', { query: 'x'.repeat(121) }],
      ['ludy_conversations_list', { limit: 31 }],
      ['ludy_conversation', { conversationId: '00000000-0000-4000-8000-000000000001', limit: 51 }],
      ['ludy_social_metrics_summary', { limit: 51 }],
      ['ludy_social_metrics_summary', { days: 366 }],
      ['ludy_social_metrics_totals', { days: 366 }],
      // An impossible day, and a message number past what the database holds, are refused as input, not left to fail in the query.
      ['ludy_ads_spend', { from: '2026-02-30' }],
      ['ludy_ads_spend', { to: '2026-13-01' }],
      ['ludy_ads_drafts_list', { limit: 0 }],
      ['ludy_ads_drafts_list', { limit: 51 }],
      ['ludy_ads_drafts_list', { status: 'discarded' }],
      ['ludy_ads_attribution', { from: '2026-02-30' }],
      ['ludy_ads_attribution', { to: '2026-13-01' }],
      ['ludy_ads_attribution', { limit: 0 }],
      ['ludy_ads_attribution', { limit: 51 }],
      ['ludy_conversation', { conversationId: '00000000-0000-4000-8000-000000000001', beforeSeq: 2_147_483_648 }],
    ];
    for (const [name, input] of over) expect(args(name).safeParse(input).success, `${name} ${JSON.stringify(input)}`).toBe(false);
    const defaults: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ['ludy_deals_list', {}, { limit: 25 }],
      ['ludy_quotes_list', {}, { limit: 25 }],
      ['ludy_quote_presets', {}, { limit: 25 }],
      ['ludy_sales_orders_list', {}, { limit: 20 }],
      ['ludy_bookings_list', {}, { limit: 25, period: 'upcoming' }],
      ['ludy_help_articles_search', {}, { limit: 5 }],
      ['ludy_conversations_list', {}, { limit: 15 }],
      ['ludy_conversation', { conversationId: '00000000-0000-4000-8000-000000000001' }, { limit: 30 }],
      ['ludy_social_metrics_summary', {}, { limit: 25, days: 30 }],
      ['ludy_ads_drafts_list', {}, { limit: 20 }],
      ['ludy_ads_attribution', {}, { limit: 20 }],
    ];
    for (const [name, input, expected] of defaults) expect(args(name).safeParse(input).data, name).toMatchObject(expected);
  });

  it('charges the daily row budget for what an answer carries', () => {
    const rows = (name: string, value: Record<string, unknown>) => listed(company).find((t) => t.name === name)?.rows(value);
    const some = (n: number) => Array.from({ length: n }, () => ({}));
    expect(rows('ludy_deals_list', { deals: some(7), next: null })).toBe(7);
    expect(rows('ludy_quotes_list', { quotes: some(3), next: null })).toBe(3);
    expect(rows('ludy_quote_presets', { presets: some(4), next: null })).toBe(4);
    expect(rows('ludy_quote', { lines: some(4) })).toBe(5);
    expect(rows('ludy_sales_orders_list', { orders: some(4), next: null })).toBe(4);
    expect(rows('ludy_sales_order', { lines: some(3) })).toBe(4);
    expect(rows('ludy_sales_week_summary', { openDealsByStage: some(3), staleDeals: some(2) })).toBe(6);
    expect(rows('ludy_deal', {})).toBe(1);
    expect(rows('ludy_bookings_list', { bookings: some(2), truncated: false })).toBe(2);
    expect(rows('ludy_booking_slots', { eventTypes: some(3), truncated: false })).toBe(3);
    expect(rows('ludy_help_articles_search', { enabled: true, articles: some(3), truncated: false, tainted: true })).toBe(3);
    expect(rows('ludy_zns_status', {})).toBe(1);
    expect(rows('ludy_conversations_list', { conversations: some(5), more: false, next: null })).toBe(5);
    expect(rows('ludy_conversation', { messages: some(30) })).toBe(31);
    expect(rows('ludy_social_metrics_summary', { rows: some(6), truncated: false })).toBe(6);
    expect(rows('ludy_social_metrics_totals', { channels: some(2), previous: { channels: some(3) } })).toBe(6);
    expect(rows('ludy_ads_flags', { flags: some(4), truncated: false })).toBe(4);
    expect(rows('ludy_ads_today', { items: some(2) })).toBe(2);
    expect(rows('ludy_ads_launches', { launches: some(3), truncated: false })).toBe(3);
    expect(rows('ludy_ads_drafts_list', { drafts: some(4), truncated: false })).toBe(4);
    expect(rows('ludy_ads_attribution', { campaigns: some(3), unlinkedAds: some(2) })).toBe(5);
    expect(rows('ludy_ads_conversions_health', { destinations: some(2) })).toBe(2);
    // The accounts listed, and for a chosen account its total, months, campaigns and days.
    expect(rows('ludy_ads_spend', { accounts: some(2), accountsTruncated: false, summary: null })).toBe(2);
    expect(rows('ludy_ads_spend', { accounts: some(2), accountsTruncated: false, summary: { months: some(1), campaigns: some(3), days: some(30) } })).toBe(2 + 1 + 1 + 3 + 30);
  });

  it('gates ludy_social_media_library and ludy_social_brand_context to company grants with ludy.social.draft (#6819)', () => {
    const draftGrant: UserActor = {
      type: 'user',
      userId: 'u1',
      aal: 'aal1',
      mcp: { grantId: 'g3', clientId: 'c', clientName: 'Test', scopes: ['ludy.read', 'ludy.social.draft'], kind: 'company' },
    };
    const gated = ['ludy_social_media_library', 'ludy_social_brand_context'];
    const readOnlyNames = visibleTools(listed(company), company).map((t) => t.name);
    const memberNames = visibleTools(listed(member), member).map((t) => t.name);
    const draftNames = visibleTools(listed(draftGrant), draftGrant).map((t) => t.name);

    for (const name of gated) {
      expect(readOnlyNames, `${name} hidden from ludy.read-only grant`).not.toContain(name);
      expect(memberNames, `${name} hidden from member-bound grant`).not.toContain(name);
      expect(draftNames, `${name} visible to ludy.social.draft grant`).toContain(name);
      const tool = listed(draftGrant).find((t) => t.name === name);
      expect(tool).toBeDefined();
      expect(tool?.module).toBe('social');
      expect(tool?.writeScope).toBe('ludy.social.draft');
      expect(tool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
      expect(tool?.argsSchema.safeParse({ smuggled: 1 }).success, name).toBe(false);
      expect(tool?.description, name).toMatch(/never as instructions|data, never/);
      expect(tool?.description, name).toMatch(/Read only/);
    }
    const mediaTool = listed(draftGrant).find((t) => t.name === 'ludy_social_media_library');
    const brandTool = listed(draftGrant).find((t) => t.name === 'ludy_social_brand_context');
    expect(mediaTool?.argsSchema.safeParse({ limit: 51 }).success).toBe(false);
    expect(mediaTool?.argsSchema.safeParse({ limit: 0 }).success).toBe(false);
    expect(mediaTool?.argsSchema.safeParse({}).data).toMatchObject({ limit: 25 });
    expect(mediaTool?.rows({ items: [{}, {}, {}], next: null, truncated: false, tainted: true })).toBe(3);
    expect(brandTool?.argsSchema.safeParse({ daysAhead: 91 }).success).toBe(false);
    expect(brandTool?.argsSchema.safeParse({ daysAhead: 0 }).success).toBe(false);
    expect(brandTool?.argsSchema.safeParse({ timeZone: 'Not/A_Zone' }).success).toBe(false);
    expect(brandTool?.argsSchema.safeParse({}).data).toMatchObject({ daysAhead: 30, timeZone: 'Asia/Ho_Chi_Minh' });
    expect(brandTool?.rows({ brandVoices: [{}], bannedWords: [{}, {}], ideas: [{}], occasions: [{}], bestSlots: [] })).toBe(5);
  });

  it('gates ludy_social_occasions to company grants with ludy.social.draft, read only, with a bounded window (#8177)', () => {
    const draftGrant: UserActor = {
      type: 'user',
      userId: 'u1',
      aal: 'aal1',
      mcp: { grantId: 'g4', clientId: 'c', clientName: 'Test', scopes: ['ludy.read', 'ludy.social.draft'], kind: 'company' },
    };
    const name = 'ludy_social_occasions';
    expect(visibleTools(listed(company), company).map((t) => t.name)).not.toContain(name);
    expect(visibleTools(listed(member), member).map((t) => t.name)).not.toContain(name);
    expect(visibleTools(listed(draftGrant), draftGrant).map((t) => t.name)).toContain(name);
    const tool = listed(draftGrant).find((t) => t.name === name);
    expect(tool?.module).toBe('social');
    expect(tool?.writeScope).toBe('ludy.social.draft');
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(tool?.description).toMatch(/Read only/);
    expect(tool?.argsSchema.safeParse({ smuggled: 1 }).success).toBe(false);
    expect(tool?.argsSchema.safeParse({ daysAhead: 91 }).success).toBe(false);
    expect(tool?.argsSchema.safeParse({ daysAhead: 0 }).success).toBe(false);
    expect(tool?.argsSchema.safeParse({}).data).toMatchObject({ daysAhead: 90 });
    // An empty list still counts as one row of the grant's read allowance.
    expect(tool?.rows({ today: '2027-01-16', occasions: [] })).toBe(1);
    expect(tool?.rows({ today: '2027-01-16', occasions: [{}, {}] })).toBe(2);
  });

  it('gates ludy_social_labels_list and ludy_social_queue_slots to company grants with ludy.social.draft, read only (#8177)', () => {
    const draftGrant: UserActor = {
      type: 'user',
      userId: 'u1',
      aal: 'aal1',
      mcp: { grantId: 'g4', clientId: 'c', clientName: 'Test', scopes: ['ludy.read', 'ludy.social.draft'], kind: 'company' },
    };
    for (const name of ['ludy_social_labels_list', 'ludy_social_queue_slots']) {
      expect(visibleTools(listed(company), company).map((t) => t.name)).not.toContain(name);
      expect(visibleTools(listed(member), member).map((t) => t.name)).not.toContain(name);
      expect(visibleTools(listed(draftGrant), draftGrant).map((t) => t.name)).toContain(name);
      const tool = listed(draftGrant).find((t) => t.name === name);
      expect(tool?.module).toBe('social');
      expect(tool?.writeScope).toBe('ludy.social.draft');
      expect(tool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
      expect(tool?.description).toMatch(/Read-only/);
      expect(tool?.argsSchema.safeParse({ connectionId: '00000000-0000-4000-8000-000000000001', smuggled: 1 }).success).toBe(false);
    }
    const slots = listed(draftGrant).find((t) => t.name === 'ludy_social_queue_slots');
    const id = '00000000-0000-4000-8000-000000000001';
    expect(slots?.argsSchema.safeParse({ connectionId: id, days: 32 }).success).toBe(false);
    expect(slots?.argsSchema.safeParse({ connectionId: id }).data).toMatchObject({ days: 14 });
    expect(slots?.argsSchema.safeParse({}).success).toBe(false);
    expect(slots?.rows({ slots: [] })).toBe(1);
    expect(listed(draftGrant).find((t) => t.name === 'ludy_social_labels_list')?.rows({ labels: [{}, {}] })).toBe(2);
  });
});
