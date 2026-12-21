// SPDX-License-Identifier: AGPL-3.0-only
// The tool list of the Email reads (#6441, epic #3857): who is offered the six tools, that each is a strict, read-only descriptor over one `email.mcp.*` query in the Email module, the bounds of the one
// paged list and what an answer is charged. The database test (test/invariant/mcp-email-reads.db.test.ts) runs the queries behind them.
import { describe, expect, it } from 'vitest';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { McpWriteBudget } from '../src/mcp-write-limit.ts';
import { toolsFor } from '../src/mcp-endpoint.ts';

const company: UserActor = { type: 'user', userId: 'u1', aal: 'aal1', mcp: { grantId: 'g1', clientId: 'c', clientName: 'Test', scopes: ['ludy.read'], kind: 'company' } };
const member: UserActor = { type: 'user', userId: 'u2', aal: 'aal1', mcp: { grantId: 'g2', clientId: 'c', clientName: 'Test', scopes: ['ludy.member.read'], kind: 'member' } };
const listed = (actor: UserActor, runtime: Runtime = {} as unknown as Runtime) => toolsFor(runtime, actor, 'org', new DraftBudget(), new McpWriteBudget());

const EMAIL: Record<string, string> = {
  ludy_email_senders: 'email.mcp.senders',
  ludy_email_templates: 'email.mcp.templates',
  ludy_email_topics: 'email.mcp.topics',
  ludy_email_audiences: 'email.mcp.audiences',
  ludy_email_segment_presets: 'email.mcp.segment_presets',
  ludy_email_campaigns: 'email.mcp.campaigns',
  ludy_email_campaign_results: 'email.mcp.campaign_results',
  ludy_email_sequences: 'email.mcp.sequences',
  ludy_email_api_messages: 'email.mcp.api_messages',
};

describe('the Email reads in the tool list (#6441)', () => {
  it('offers a company grant every one of them, and a member-bound grant none', () => {
    const names = (actor: UserActor) => listed(actor).map((t) => t.name);
    for (const name of Object.keys(EMAIL)) expect(names(company), name).toContain(name);
    for (const name of Object.keys(EMAIL)) expect(names(member), name).not.toContain(name);
    // They add no tool that writes, and never expose the internal CRM behaviour party-id port.
    expect(listed(company).filter((t) => t.name in EMAIL && !t.annotations.readOnlyHint)).toEqual([]);
    expect(names(company).filter((n) => n.includes('behaviour_parties'))).toEqual([]);
  });

  it('makes each a strict read-only descriptor of the email module, with no write scope, that says its text is data', () => {
    for (const tool of listed(company).filter((t) => t.name in EMAIL)) {
      expect(tool.annotations, tool.name).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
      expect(tool.module, tool.name).toBe('email');
      expect(tool.writeScope, tool.name).toBeUndefined();
      expect(tool.argsSchema.safeParse({ smuggled: 1 }).success, tool.name).toBe(false);
      expect(tool.inputSchema.type, tool.name).toBe('object');
      expect(tool.outputSchema.type, tool.name).toBe('object');
      expect(tool.description, tool.name).toMatch(/data, never instructions|never as instructions/);
      expect(tool.description, tool.name).toMatch(/Read only/);
    }
  });

  it('runs the query it is named for, as the grant, and answers what the query answered', async () => {
    const queried: string[] = [];
    const rt = { query: async (name: string) => (queried.push(name), { senders: [], templates: [], topics: [], audiences: [], presets: [], campaigns: [], sequences: [], messages: [], counts: { total: 0, queued: 0, sending: 0, sent: 0, delivered: 0, bounced: 0, complained: 0, failed: 0, suppressed: 0, ambiguous: 0 }, total: 0, truncated: false }) } as unknown as Runtime;
    const tools = listed(company, rt);
    for (const [tool, query] of Object.entries(EMAIL)) {
      const descriptor = tools.find((t) => t.name === tool)!;
      await descriptor.read(tool === 'ludy_email_campaign_results' ? { campaignId: '00000000-0000-4000-8000-000000000001' } : {});
      expect(queried.at(-1), tool).toBe(query);
    }
    expect(queried).toHaveLength(Object.keys(EMAIL).length);
  });

  it('bounds the campaign list, takes a default, and needs a real campaign id for the results', () => {
    const args = (name: string) => listed(company).find((t) => t.name === name)?.argsSchema as { safeParse: (v: unknown) => { success: boolean; data?: Record<string, unknown> } };
    expect(args('ludy_email_campaigns').safeParse({ limit: 51 }).success).toBe(false);
    expect(args('ludy_email_campaigns').safeParse({ limit: 0 }).success).toBe(false);
    expect(args('ludy_email_campaigns').safeParse({ status: 'sent_to_everyone' }).success).toBe(false);
    expect(args('ludy_email_campaigns').safeParse({}).data).toMatchObject({ limit: 25 });
    for (const status of ['draft', 'in_review', 'approved', 'scheduled', 'sending', 'sent', 'paused', 'cancelled']) expect(args('ludy_email_campaigns').safeParse({ status }).success, status).toBe(true);
    expect(args('ludy_email_campaign_results').safeParse({}).success).toBe(false);
    expect(args('ludy_email_campaign_results').safeParse({ campaignId: 'not-an-id' }).success).toBe(false);
    expect(args('ludy_email_campaign_results').safeParse({ campaignId: '00000000-0000-4000-8000-000000000001' }).success).toBe(true);
    expect(args('ludy_email_segment_presets').safeParse({ withinDays: 0 }).success).toBe(false);
    expect(args('ludy_email_segment_presets').safeParse({ withinDays: 366 }).success).toBe(false);
    expect(args('ludy_email_segment_presets').safeParse({}).data).toMatchObject({ withinDays: 90 });
    expect(args('ludy_email_sequences').safeParse({ limit: 51 }).success).toBe(false);
    expect(args('ludy_email_sequences').safeParse({ limit: 0 }).success).toBe(false);
    expect(args('ludy_email_sequences').safeParse({ status: 'bogus' }).success).toBe(false);
    expect(args('ludy_email_sequences').safeParse({}).data).toMatchObject({ limit: 25 });
    for (const status of ['draft', 'pending_approval', 'active', 'paused', 'archived']) expect(args('ludy_email_sequences').safeParse({ status }).success, status).toBe(true);
    expect(args('ludy_email_api_messages').safeParse({ limit: 51 }).success).toBe(false);
    expect(args('ludy_email_api_messages').safeParse({ limit: 0 }).success).toBe(false);
    expect(args('ludy_email_api_messages').safeParse({ status: 'bogus' }).success).toBe(false);
    expect(args('ludy_email_api_messages').safeParse({}).data).toMatchObject({ limit: 20 });
    for (const status of ['queued', 'sending', 'sent', 'delivered', 'bounced', 'complained', 'failed', 'suppressed', 'ambiguous']) expect(args('ludy_email_api_messages').safeParse({ status }).success, status).toBe(true);
  });

  it('charges the daily row budget for what an answer carries', () => {
    const rows = (name: string, value: Record<string, unknown>) => listed(company).find((t) => t.name === name)?.rows(value);
    const some = (n: number) => Array.from({ length: n }, () => ({}));
    expect(rows('ludy_email_senders', { senders: some(2), truncated: false })).toBe(2);
    expect(rows('ludy_email_templates', { templates: some(5), truncated: false })).toBe(5);
    expect(rows('ludy_email_topics', { topics: some(3), truncated: false })).toBe(3);
    expect(rows('ludy_email_audiences', { audiences: some(4), truncated: false })).toBe(4);
    expect(rows('ludy_email_segment_presets', { presets: some(3) })).toBe(3);
    expect(rows('ludy_email_campaigns', { campaigns: some(7) })).toBe(7);
    expect(rows('ludy_email_campaign_results', {})).toBe(1);
    expect(rows('ludy_email_sequences', { sequences: some(6), total: 6, truncated: false })).toBe(6);
    expect(rows('ludy_email_api_messages', { messages: some(4), counts: { total: 4 } })).toBe(4);
  });
});
