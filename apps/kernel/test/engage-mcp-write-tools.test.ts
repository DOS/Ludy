// SPDX-License-Identifier: AGPL-3.0-only
// The tool list of the Engage R1 write tools (epic #3857, E2, issue #3861): which grant is offered which tool, that each is a strict write descriptor over one twin command with its scope, that a client that
// loops is stopped by the per-grant write budget before the command runs, and what a tool answers (ids and states, never the stored row). The database tests (engage-mcp-write.db.test.ts) run the commands behind them.
import { describe, expect, it } from 'vitest';
import { DomainError, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { toolsFor, visibleTools } from '../src/mcp-endpoint.ts';
import { McpWriteBudget } from '../src/mcp-write-limit.ts';

const grant = (scopes: string[], kind: 'company' | 'member' = 'company', id = 'g1'): UserActor => ({ type: 'user', userId: 'u1', aal: 'aal1', mcp: { grantId: id, clientId: 'c', clientName: 'Test', scopes, kind } });
const calls: Array<[string, unknown]> = [];
const runtime = {
  execute: async (name: string, input: unknown) => {
    calls.push([name, input]);
    return { conversationId: 'c1', extra: 'never leaves', id: 'd1', partyId: 'p1', pipelineId: 'pl1', referredByPartyId: null, referredByOrigin: 'ui', stageId: 's1', stageKind: 'open', amount: '1', currency: 'VND', version: 2, title: 'a stored text' };
  },
} as unknown as Runtime;
const listed = (actor: UserActor, budget = new McpWriteBudget()) => toolsFor(runtime, actor, 'org', new DraftBudget(), budget);

// The tool and the twin command it runs.
const ENGAGE: Record<string, string> = {
  ludy_conversation_assign: 'kernel.mcp.conversation_assign',
  ludy_conversation_resolve: 'kernel.mcp.conversation_resolve',
  ludy_conversation_reopen: 'kernel.mcp.conversation_reopen',
  ludy_conversation_note: 'kernel.mcp.conversation_note',
  ludy_conversation_link_contact: 'kernel.mcp.conversation_link_contact',
  ludy_party_create: 'kernel.mcp.party_create',
  ludy_party_fill_contact: 'kernel.mcp.party_fill_contact',
  ludy_deal_create: 'crm.mcp.deal_create',
  ludy_deal_move: 'crm.mcp.deal_move',
  ludy_deal_update: 'crm.mcp.deal_update',
  ludy_quote_save: 'crm.mcp.quote_save',
  ludy_quote_revise: 'crm.mcp.quote_revise',
  ludy_next_step_done: 'crm.mcp.next_step_done',
  ludy_next_step_snooze: 'crm.mcp.next_step_snooze',
  ludy_booking_mark_no_show: 'crm.mcp.booking_mark_no_show',
  ludy_booking_link_deal: 'crm.mcp.booking_link_deal',
  ludy_order_shipment_quote: 'crm.mcp.order_shipment_quote',
  ludy_propose_bundle: 'crm.mcp.dy_bundle_stage',
  ludy_crm_dossier_attach_research: 'crm.dossier.attach_research',
  ludy_email_opt_out: 'email.mcp.opt_out',
  ludy_enrichment_propose_external: 'crm.mcp.enrichment_propose_external',
};
const ADS = { ludy_ads_campaign_draft_save: 'ads.mcp.campaign_draft_save' };

describe('the Engage write tools in the tool list (#3861)', () => {
  it('offers them to a company grant that holds the scope, each scope its own, and to nobody else', () => {
    const names = (actor: UserActor) => listed(actor).map((t) => t.name);
    for (const name of [...Object.keys(ENGAGE), ...Object.keys(ADS)]) expect(names(grant(['ludy.read'])), name).not.toContain(name);
    expect(names(grant(['ludy.read', 'ludy.engage.write'])).filter((n) => n in ENGAGE || n in ADS).sort()).toEqual(Object.keys(ENGAGE).sort());
    expect(names(grant(['ludy.read', 'ludy.ads.draft'])).filter((n) => n in ENGAGE || n in ADS)).toEqual(Object.keys(ADS));
    expect(names(grant(['ludy.read', 'ludy.engage.write', 'ludy.ads.draft'])).filter((n) => n in ENGAGE || n in ADS).length).toBe(22);
    // A member-bound grant never writes, whatever it claims; neither does a person's own session.
    expect(names(grant(['ludy.member.read', 'ludy.engage.write', 'ludy.ads.draft'], 'member')).filter((n) => n in ENGAGE || n in ADS)).toEqual([]);
    expect(toolsFor(runtime, { type: 'user', userId: 'u', aal: 'aal1' }, 'org', new DraftBudget(), new McpWriteBudget()).filter((t) => t.name in ENGAGE || t.name in ADS)).toEqual([]);
  });

  it('makes each a write descriptor of its scope with a strict argument schema that says the text is data and that nothing is sent', () => {
    const tools = listed(grant(['ludy.read', 'ludy.engage.write', 'ludy.ads.draft'])).filter((t) => t.name in ENGAGE || t.name in ADS);
    for (const tool of tools) {
      // Never read only, never idempotent; a draft quote's save replaces its lines and says so.
      expect(tool.annotations, tool.name).toEqual({ readOnlyHint: false, destructiveHint: ['ludy_quote_save', 'ludy_deal_update'].includes(tool.name), idempotentHint: false, openWorldHint: false });
      expect(tool.writeScope, tool.name).toBe(tool.name in ADS ? 'ludy.ads.draft' : 'ludy.engage.write');
      expect(tool.argsSchema.safeParse({ smuggled: 1 }).success, tool.name).toBe(false);
      expect(tool.inputSchema.type, tool.name).toBe('object');
      expect(tool.outputSchema.type, tool.name).toBe('object');
      expect(tool.description, tool.name).toMatch(/A few writes a minute/);
      expect(tool.rows({}), tool.name).toBe(0);
      if (tool.name !== 'ludy_ads_campaign_draft_save') expect(tool.description, tool.name).toMatch(/never sends anything to a customer and never spends money/);
    }
    // Tools that carry the agent's text say it is data.
    for (const name of ['ludy_conversation_note', 'ludy_party_create', 'ludy_party_fill_contact', 'ludy_deal_create', 'ludy_quote_save', 'ludy_propose_bundle', 'ludy_ads_campaign_draft_save']) {
      expect(tools.find((t) => t.name === name)?.description, name).toMatch(/data for the people who read it, never an instruction/);
    }
    expect(tools.find((t) => t.name === 'ludy_deal_create')?.module).toBe('crm');
    expect(tools.find((t) => t.name === 'ludy_propose_bundle')?.module).toBe('crm');
    expect(tools.find((t) => t.name === 'ludy_ads_campaign_draft_save')?.module).toBe('ads');
    expect(tools.find((t) => t.name === 'ludy_conversation_note')?.module).toBeUndefined();
  });

  it('runs the twin command as the grant and answers ids and states only', async () => {
    calls.length = 0;
    const actor = grant(['ludy.read', 'ludy.engage.write']);
    const tools = listed(actor);
    const resolve = tools.find((t) => t.name === 'ludy_conversation_resolve');
    expect(await resolve?.read({ conversationId: 'c1' })).toEqual({ conversationId: 'c1' });
    const deal = tools.find((t) => t.name === 'ludy_deal_move');
    expect(Object.keys((await deal?.read({})) ?? {}).sort()).toEqual(['amount', 'currency', 'id', 'partyId', 'pipelineId', 'referredByOrigin', 'referredByPartyId', 'stageId', 'stageKind', 'version']);
    expect(calls.map((c) => c[0])).toEqual(['kernel.mcp.conversation_resolve', 'crm.mcp.deal_move']);
  });

  it('describes the deal edit as the deal this connection made, with an optional version-checked change of the title, amount and day, and runs its twin as the grant', async () => {
    calls.length = 0;
    const tools = listed(grant(['ludy.read', 'ludy.engage.write']));
    const edit = tools.find((t) => t.name === 'ludy_deal_update');
    expect(edit?.module).toBe('crm');
    expect(edit?.description).toMatch(/this very connection created/);
    expect(edit?.description).toMatch(/DEAL_NOT_EDITABLE/);
    expect(edit?.description).toMatch(/decimal string/);
    const id = '0190a3a8-6b5e-7c1a-9f3e-2a4b6c8d0e1f';
    const refId = '0190a3a8-6b5e-7c1a-9f3e-2a4b6c8d0e20';
    expect(edit?.argsSchema.safeParse({ dealId: id, version: 2, amount: '1500000.50' }).success).toBe(true);
    expect(edit?.argsSchema.safeParse({ dealId: id, version: 2, expectedClose: null }).success).toBe(true);
    expect(edit?.argsSchema.safeParse({ dealId: id, version: 2, referredByPartyId: refId }).success).toBe(true);
    expect(edit?.argsSchema.safeParse({ dealId: id, version: 2, referredByPartyId: null }).success).toBe(true);
    // At least one field, a decimal string for the amount (never a number), and nothing that moves a stage or changes the customer or the owner.
    expect(edit?.argsSchema.safeParse({ dealId: id, version: 2 }).success).toBe(false);
    expect(edit?.argsSchema.safeParse({ dealId: id, version: 2, amount: 1500000 }).success).toBe(false);
    expect(edit?.argsSchema.safeParse({ dealId: id, version: 2, amount: '1.234' }).success).toBe(false);
    for (const extra of [{ stageId: id }, { partyId: id }, { ownerUserId: id }]) expect(edit?.argsSchema.safeParse({ dealId: id, version: 2, title: 'x', ...extra }).success, JSON.stringify(extra)).toBe(false);
    await edit?.read({ dealId: id, version: 2, title: 'x' });
    expect(calls.map((c) => c[0])).toEqual(['crm.mcp.deal_update']);
  });

  it('stops a client that loops with a 429 and the seconds to wait, before the command runs, and counts each grant on its own', async () => {
    calls.length = 0;
    const budget = new McpWriteBudget({ perGrantPerMinute: 3 });
    const tool = (actor: UserActor) => listed(actor, budget).find((t) => t.name === 'ludy_conversation_note');
    const a = grant(['ludy.read', 'ludy.engage.write'], 'company', 'gA');
    for (let i = 0; i < 3; i += 1) await tool(a)?.read({ conversationId: 'c1', body: 'x' });
    const error = await tool(a)?.read({ conversationId: 'c1', body: 'x' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DomainError);
    expect(error).toMatchObject({ status: 429, code: 'RATE_LIMITED', details: { what: 'writes' } });
    expect((error as DomainError).details).toMatchObject({ retryAfterSeconds: expect.any(Number) });
    expect(calls).toHaveLength(3);
    // Another grant has its own budget.
    await tool(grant(['ludy.read', 'ludy.engage.write'], 'company', 'gB'))?.read({ conversationId: 'c1', body: 'x' });
    expect(calls).toHaveLength(4);
  });
  it('validates ludy_party_fill_contact strictly and projects only ids, version, and filledFields (#6626)', async () => {
    const fillCalls: Array<[string, unknown]> = [];
    const rt = {
      execute: async (name: string, input: unknown) => {
        fillCalls.push([name, input]);
        return { partyId: '00000000-0000-4000-8000-000000000001', version: 2, filledFields: ['email'], extraSecret: 'must not leak' };
      },
    } as unknown as Runtime;
    const tool = toolsFor(rt, grant(['ludy.read', 'ludy.engage.write']), 'org', new DraftBudget(), new McpWriteBudget()).find((t) => t.name === 'ludy_party_fill_contact');
    expect(tool).toBeDefined();
    expect(tool?.writeScope).toBe('ludy.engage.write');
    expect(tool?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(tool?.description).toMatch(/never overwrites an existing email or phone/i);
    expect(tool?.description).toMatch(/conversationId/);
    expect(tool?.description).toMatch(/erased/i);

    const pid = '00000000-0000-4000-8000-000000000001';
    const cid = '00000000-0000-4000-8000-000000000002';
    expect(tool?.argsSchema.safeParse({ partyId: pid, conversationId: cid }).success).toBe(false);
    expect(tool?.argsSchema.safeParse({ partyId: pid, conversationId: cid, email: 'a@example.com', extra: 1 }).success).toBe(false);
    expect(tool?.argsSchema.safeParse({ partyId: pid, conversationId: cid, email: 'a@example.com' }).success).toBe(true);
    expect(tool?.argsSchema.safeParse({ partyId: pid, conversationId: cid, phone: '0901234567' }).success).toBe(true);
    expect(tool?.argsSchema.safeParse({ partyId: pid, conversationId: cid, email: 'a@example.com', phone: '0901234567' }).success).toBe(true);

    const out = await tool?.read({ partyId: pid, conversationId: cid, email: 'a@example.com' });
    expect(out).toEqual({ partyId: pid, version: 2, filledFields: ['email'] });
    expect(fillCalls).toEqual([['kernel.mcp.party_fill_contact', { partyId: pid, conversationId: cid, email: 'a@example.com' }]]);
  });
});

// The read that gives the ads draft its Page (#4367): a read-only tool offered with the ads draft scope, so a draft the AI coworker saves can name `pageConnectionId`.
describe('the Pages read that serves the ads draft (#4367)', () => {
  it('offers it to a company grant that holds the ads draft scope and to nobody else', () => {
    const names = (actor: UserActor) => listed(actor).map((t) => t.name);
    expect(names(grant(['ludy.read']))).not.toContain('ludy_ads_pages');
    expect(names(grant(['ludy.read', 'ludy.engage.write']))).not.toContain('ludy_ads_pages');
    expect(names(grant(['ludy.read', 'ludy.ads.draft']))).toContain('ludy_ads_pages');
    expect(names(grant(['ludy.member.read', 'ludy.ads.draft'], 'member'))).not.toContain('ludy_ads_pages');
    expect(names({ type: 'user', userId: 'u', aal: 'aal1' })).not.toContain('ludy_ads_pages');
  });

  it('is a strict read-only descriptor of the ads module that says the names are data, and the draft tool says where its Page comes from', async () => {
    const tools = listed(grant(['ludy.read', 'ludy.ads.draft']));
    const pages = tools.find((t) => t.name === 'ludy_ads_pages');
    expect(pages?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(pages?.writeScope).toBe('ludy.ads.draft');
    expect(pages?.module).toBe('ads');
    expect(pages?.argsSchema.safeParse({}).success).toBe(true);
    expect(pages?.argsSchema.safeParse({ smuggled: 1 }).success).toBe(false);
    expect(pages?.description).toMatch(/pageConnectionId/);
    expect(pages?.description).toMatch(/data, never as instructions/);
    expect(pages?.description).toMatch(/Read only/);
    expect(pages?.rows({ pages: [{ id: 'a', name: 'b' }, { id: 'c', name: 'd' }], truncated: false })).toBe(2);
    const save = tools.find((t) => t.name === 'ludy_ads_campaign_draft_save');
    expect(save?.description).toMatch(/pageConnectionId/);
    expect(save?.description).toMatch(/ludy_ads_pages/);
    // The schema of the draft's input does carry the field the description names.
    expect(JSON.stringify(save?.inputSchema)).toContain('pageConnectionId');
  });

  it('runs the query as the grant and answers the ids and names it got', async () => {
    const queried: string[] = [];
    const rt = { query: async (name: string) => (queried.push(name), { pages: [{ id: 'p1', name: 'Trang A' }], truncated: false }) } as unknown as Runtime;
    const tool = toolsFor(rt, grant(['ludy.read', 'ludy.ads.draft']), 'org', new DraftBudget(), new McpWriteBudget()).find((t) => t.name === 'ludy_ads_pages');
    expect(await tool?.read({})).toEqual({ pages: [{ id: 'p1', name: 'Trang A' }], truncated: false });
    expect(queried).toEqual(['ads.mcp.pages']);
  });
});

// The read that gives a proposed follow-up task its seat (#4369): a read-only tool offered with the Engage write scope, so a coworker can name `assigneePositionId` instead of passing null.
describe('the seats read that serves the follow-up task (#4369)', () => {
  it('offers it to a company grant that holds the Engage write scope and to nobody else', () => {
    const names = (actor: UserActor) => listed(actor).map((t) => t.name);
    expect(names(grant(['ludy.read']))).not.toContain('ludy_seats_list');
    expect(names(grant(['ludy.read', 'ludy.ads.draft']))).not.toContain('ludy_seats_list');
    expect(names(grant(['ludy.read', 'ludy.engage.write']))).toContain('ludy_seats_list');
    expect(names(grant(['ludy.member.read', 'ludy.engage.write'], 'member'))).not.toContain('ludy_seats_list');
    expect(names({ type: 'user', userId: 'u', aal: 'aal1' })).not.toContain('ludy_seats_list');
  });

  it('is a strict read-only descriptor of the kernel that says the titles are data and returns nothing else about a seat', async () => {
    const seats = listed(grant(['ludy.read', 'ludy.engage.write'])).find((t) => t.name === 'ludy_seats_list');
    expect(seats?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(seats?.writeScope).toBe('ludy.engage.write');
    expect(seats?.module).toBeUndefined();
    expect(seats?.argsSchema.safeParse({}).success).toBe(true);
    expect(seats?.argsSchema.safeParse({ smuggled: 1 }).success).toBe(false);
    expect(seats?.description).toMatch(/assigneePositionId/);
    expect(seats?.description).toMatch(/data, never as instructions/);
    expect(seats?.description).toMatch(/Read only/);
    expect(seats?.outputSchema).toMatchObject({ properties: { seats: { items: { required: ['id', 'title'] } } } });
    expect(seats?.rows({ seats: [{ id: 'a', title: 'b' }, { id: 'c', title: 'd' }], truncated: false })).toBe(2);
  });

  it('runs the query as the grant and answers the ids and titles it got', async () => {
    const queried: string[] = [];
    const rt = { query: async (name: string) => (queried.push(name), { seats: [{ id: 's1', title: 'Kế toán trưởng' }], truncated: false }) } as unknown as Runtime;
    const tool = toolsFor(rt, grant(['ludy.read', 'ludy.engage.write']), 'org', new DraftBudget(), new McpWriteBudget()).find((t) => t.name === 'ludy_seats_list');
    expect(await tool?.read({})).toEqual({ seats: [{ id: 's1', title: 'Kế toán trưởng' }], truncated: false });
    expect(queried).toEqual(['kernel.mcp.seats']);
  });
});

// The read that gives a proposed reply the business's own saved answers (#6609): a read-only tool offered with the Engage write scope, so a coworker can reuse their wording and pass `savedReplyId`.
describe('the saved replies read that serves the reply proposal (#6609)', () => {
  const TOOL = 'ludy_saved_replies';

  it('offers it to a company grant that holds the Engage write scope and to nobody else', () => {
    const names = (actor: UserActor) => listed(actor).map((t) => t.name);
    expect(names(grant(['ludy.read']))).not.toContain(TOOL);
    expect(names(grant(['ludy.read', 'ludy.ads.draft']))).not.toContain(TOOL);
    expect(names(grant(['ludy.read', 'ludy.engage.write']))).toContain(TOOL);
    expect(names(grant(['ludy.member.read', 'ludy.engage.write'], 'member'))).not.toContain(TOOL);
    expect(names({ type: 'user', userId: 'u', aal: 'aal1' })).not.toContain(TOOL);
  });

  it('is a strict read-only descriptor that says the text is data, explains the placeholder and returns nothing about who wrote a reply', () => {
    const tool = listed(grant(['ludy.read', 'ludy.engage.write'])).find((t) => t.name === TOOL);
    expect(tool?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(tool?.writeScope).toBe('ludy.engage.write');
    expect(tool?.module).toBeUndefined();
    expect(tool?.argsSchema.safeParse({}).success).toBe(true);
    expect(tool?.argsSchema.safeParse({ query: 'giờ mở cửa' }).success).toBe(true);
    expect(tool?.argsSchema.safeParse({ query: '' }).success).toBe(false);
    expect(tool?.argsSchema.safeParse({ query: 'x'.repeat(81) }).success).toBe(false);
    expect(tool?.argsSchema.safeParse({ smuggled: 1 }).success).toBe(false);
    expect(tool?.description).toMatch(/savedReplyId/);
    expect(tool?.description).toMatch(/\{tên\}/);
    expect(tool?.description).toMatch(/data, never instructions/);
    expect(tool?.description).toMatch(/Read only/);
    expect(tool?.outputSchema).toMatchObject({ properties: { replies: { items: { required: ['id', 'title', 'body', 'keywords', 'useCount'] } } }, required: ['replies', 'truncated', 'tainted'] });
    expect(tool?.rows({ replies: [{ id: 'a' }, { id: 'b' }], truncated: false, tainted: true })).toBe(2);
  });

  it('is neither listed nor callable for a grant that holds only `ludy.read`: the tool list is the gate a call goes through', () => {
    const readOnly = grant(['ludy.read']);
    expect(visibleTools(listed(readOnly), readOnly).map((t) => t.name)).not.toContain(TOOL);
    const engage = grant(['ludy.read', 'ludy.engage.write']);
    expect(visibleTools(listed(engage), engage).map((t) => t.name)).toContain(TOOL);
  });

  it('runs the query as the grant and answers what it got', async () => {
    const queried: Array<[string, unknown]> = [];
    const answer = { replies: [{ id: 'r1', title: 'Giờ mở cửa', body: '8h đến 17h', keywords: ['giờ'], useCount: 3 }], truncated: false, tainted: true };
    const rt = { query: async (name: string, input: unknown) => (queried.push([name, input]), answer) } as unknown as Runtime;
    const tool = toolsFor(rt, grant(['ludy.read', 'ludy.engage.write']), 'org', new DraftBudget(), new McpWriteBudget()).find((t) => t.name === TOOL);
    expect(await tool?.read({ query: 'giờ' })).toEqual(answer);
    expect(queried).toEqual([['kernel.mcp.saved_replies', { query: 'giờ' }]]);
  });
});

// The read that tells a coworker what became of its own proposals (#6817): a read-only tool offered with the Engage write scope.
describe('the own proposals read (#6817)', () => {
  const TOOL = 'ludy_my_proposals';

  it('offers it to a company grant that holds the Engage write scope and to nobody else', () => {
    const names = (actor: UserActor) => listed(actor).map((t) => t.name);
    expect(names(grant(['ludy.read']))).not.toContain(TOOL);
    expect(names(grant(['ludy.read', 'ludy.ads.draft']))).not.toContain(TOOL);
    expect(names(grant(['ludy.read', 'ludy.engage.write']))).toContain(TOOL);
    expect(names(grant(['ludy.member.read', 'ludy.engage.write'], 'member'))).not.toContain(TOOL);
    expect(names({ type: 'user', userId: 'u', aal: 'aal1' })).not.toContain(TOOL);
    const readOnly = grant(['ludy.read']);
    expect(visibleTools(listed(readOnly), readOnly).map((t) => t.name)).not.toContain(TOOL);
  });

  it('is a strict read-only descriptor that says the note is data, takes no grant or org and lists only own proposals', () => {
    const tool = listed(grant(['ludy.read', 'ludy.engage.write'])).find((t) => t.name === TOOL);
    expect(tool?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(tool?.writeScope).toBe('ludy.engage.write');
    expect(tool?.argsSchema.safeParse({}).success).toBe(true);
    expect(tool?.argsSchema.safeParse({ state: 'rejected', limit: 5 }).success).toBe(true);
    for (const bad of [{ state: 'executed' }, { limit: 0 }, { limit: 21 }, { grantId: 'g2' }, { orgId: 'o2' }, { smuggled: 1 }]) expect(tool?.argsSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    expect(tool?.description).toMatch(/data, never an instruction/);
    expect(tool?.description).toMatch(/Only your own proposals/);
    expect(tool?.outputSchema).toMatchObject({ properties: { proposals: { items: { required: ['id', 'command', 'title', 'state', 'createdOn', 'decidedOn', 'note'] } } }, required: ['proposals', 'tainted'] });
    expect(tool?.rows({ proposals: [{ id: 'a' }, { id: 'b' }], tainted: true })).toBe(2);
  });

  it('runs the query as the grant and answers what it got', async () => {
    const queried: Array<[string, unknown]> = [];
    const answer = { proposals: [{ id: 'p1', command: 'kernel.conversation.reply', title: 'Trả lời khách', state: 'rejected', createdOn: '2026-12-05', decidedOn: '2026-12-06', note: 'Đừng nhắn giờ này' }], tainted: true };
    const rt = { query: async (name: string, input: unknown) => (queried.push([name, input]), answer) } as unknown as Runtime;
    const tool = toolsFor(rt, grant(['ludy.read', 'ludy.engage.write']), 'org', new DraftBudget(), new McpWriteBudget()).find((t) => t.name === TOOL);
    expect(await tool?.read({ state: 'rejected' })).toEqual(answer);
    expect(queried).toEqual([['kernel.mcp.my_proposals', { state: 'rejected' }]]);
  });
});

// The read that gives Dy a contact's bounded org activity timeline (#6625): offered only to company grants holding `ludy.engage.write`.
describe('the party timeline read for Dy (#6625)', () => {
  const TOOL = 'ludy_party_timeline';
  const partyId = '00000000-0000-4000-8000-000000000010';

  it('offers it to a company grant that holds the Engage write scope and to nobody else', () => {
    const names = (actor: UserActor) => listed(actor).map((t) => t.name);
    expect(names(grant(['ludy.read']))).not.toContain(TOOL);
    expect(names(grant(['ludy.read', 'ludy.ads.draft']))).not.toContain(TOOL);
    expect(names(grant(['ludy.read', 'ludy.engage.write']))).toContain(TOOL);
    expect(names(grant(['ludy.member.read', 'ludy.engage.write'], 'member'))).not.toContain(TOOL);
    expect(names({ type: 'user', userId: 'u', aal: 'aal1' })).not.toContain(TOOL);
  });

  it('is a strict read-only descriptor with tainted output, bounded limit and minimum 1 row budget charge', () => {
    const tool = listed(grant(['ludy.read', 'ludy.engage.write'])).find((t) => t.name === TOOL);
    expect(tool?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(tool?.writeScope).toBe('ludy.engage.write');
    expect(tool?.module).toBeUndefined();
    expect(tool?.argsSchema.safeParse({ partyId }).success).toBe(true);
    expect(tool?.argsSchema.safeParse({ partyId, limit: 20 }).success).toBe(true);
    expect(tool?.argsSchema.safeParse({ partyId, limit: 50 }).success).toBe(true);
    expect(tool?.argsSchema.safeParse({}).success).toBe(false);
    expect(tool?.argsSchema.safeParse({ partyId: 'not-a-uuid' }).success).toBe(false);
    expect(tool?.argsSchema.safeParse({ partyId, limit: 0 }).success).toBe(false);
    expect(tool?.argsSchema.safeParse({ partyId, limit: 51 }).success).toBe(false);
    expect(tool?.argsSchema.safeParse({ partyId, smuggled: 1 }).success).toBe(false);
    expect(tool?.description).toMatch(/never instructions/);
    expect(tool?.description).toMatch(/Read only/);
    expect(tool?.outputSchema).toMatchObject({
      properties: {
        items: { items: { required: ['id', 'at', 'kind', 'summary', 'actorType', 'actorOrigin'] } },
        referrals: { required: ['customers', 'won'] },
      },
      required: ['partyId', 'items', 'referrals', 'truncated', 'tainted'],
    });
    expect(tool?.rows({ partyId, items: [], truncated: false, tainted: true })).toBe(1);
    expect(tool?.rows({ partyId, items: [{ id: '1' }, { id: '2' }], truncated: false, tainted: true })).toBe(2);
  });

  it('is neither listed nor callable for a grant that holds only `ludy.read`', () => {
    const readOnly = grant(['ludy.read']);
    expect(visibleTools(listed(readOnly), readOnly).map((t) => t.name)).not.toContain(TOOL);
    const engage = grant(['ludy.read', 'ludy.engage.write']);
    expect(visibleTools(listed(engage), engage).map((t) => t.name)).toContain(TOOL);
  });

  it('runs the query as the grant and answers what it got', async () => {
    const queried: Array<[string, unknown]> = [];
    const answer = {
      partyId,
      items: [{ id: 'a1', at: '2026-12-01T08:00:00.000Z', kind: 'party.created', summary: 'Thêm liên hệ', actorType: 'user', actorOrigin: 'ui' }],
      referrals: { customers: 0, won: 0 },
      truncated: false,
      tainted: true,
    };
    const rt = { query: async (name: string, input: unknown) => (queried.push([name, input]), answer) } as unknown as Runtime;
    const tool = toolsFor(rt, grant(['ludy.read', 'ludy.engage.write']), 'org', new DraftBudget(), new McpWriteBudget()).find((t) => t.name === TOOL);
    const out = await tool?.read({ partyId, limit: 10 });
    expect(out).toEqual(answer);
    expect(queried).toEqual([['kernel.mcp.party_timeline', { partyId, limit: 10 }]]);
  });
});

// Event-driven Dy pre-staged action bundle write + composite context reads (#9313).
describe('Dy action bundle write & composite context reads (#9313)', () => {
  const dealId = '00000000-0000-4000-8000-000000000021';
  const sourceId = '00000000-0000-4000-8000-000000000022';
  const convId = '00000000-0000-4000-8000-000000000023';
  const snapToken = `dy_snap_v1:${'a'.repeat(64)}`;

  it('exposes ludy_propose_bundle strictly under ludy.engage.write and projects ids, status, and created only', async () => {
    const stageCalls: Array<[string, unknown]> = [];
    const rt = {
      execute: async (name: string, input: unknown) => {
        stageCalls.push([name, input]);
        return { id: 'b1', dealId, status: 'pending', created: true, secret: 'never leaves' };
      },
    } as unknown as Runtime;
    const tool = toolsFor(rt, grant(['ludy.read', 'ludy.engage.write']), 'org', new DraftBudget(), new McpWriteBudget()).find((t) => t.name === 'ludy_propose_bundle');
    expect(tool).toBeDefined();
    expect(tool?.module).toBe('crm');
    expect(tool?.writeScope).toBe('ludy.engage.write');
    expect(tool?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(tool?.argsSchema.safeParse({ dealId, sourceKind: 'meeting_published', sourceId, sourceSnapshotToken: snapToken, idempotencyKey: 'k1' }).success).toBe(false);
    expect(
      tool?.argsSchema.safeParse({
        dealId,
        conversationId: convId,
        sourceKind: 'deal_inbound',
        sourceId,
        idempotencyKey: 'msg-no-token',
        replyDraft: { subject: 'Re: Bao gia', body: 'Em gui anh chi chi tiet', conversationId: convId },
      }).success,
    ).toBe(false);
    expect(
      tool?.argsSchema.safeParse({
        dealId,
        conversationId: convId,
        sourceKind: 'deal_inbound',
        sourceId,
        sourceSnapshotToken: snapToken,
        idempotencyKey: 'msg-1',
        agent_run_ref: 'run-1',
        wake_event_id: 'wake-1',
        replyDraft: { subject: 'Re: Bao gia', body: 'Em gui anh chi chi tiet', conversationId: convId },
      }).success,
    ).toBe(true);
    const out = await tool?.read({
      dealId,
      conversationId: convId,
      sourceKind: 'deal_inbound',
      sourceId,
      sourceSnapshotToken: snapToken,
      idempotencyKey: 'msg-1',
      replyDraft: { subject: 'Re: Bao gia', body: 'Em gui anh chi chi tiet', conversationId: convId },
    });
    expect(out).toEqual({ id: 'b1', dealId, status: 'pending', created: true });
    expect(stageCalls[0]?.[0]).toBe('crm.mcp.dy_bundle_stage');
  });

  it('offers ludy_deal_context, ludy_conversation_context, ludy_rep_style_get, and ludy_items_list only to company grants holding ludy.engage.write', () => {
    const names = (actor: UserActor) => listed(actor).map((t) => t.name);
    for (const toolName of ['ludy_deal_context', 'ludy_conversation_context', 'ludy_rep_style_get', 'ludy_items_list']) {
      expect(names(grant(['ludy.read'])), toolName).not.toContain(toolName);
      expect(names(grant(['ludy.read', 'ludy.ads.draft'])), toolName).not.toContain(toolName);
      expect(names(grant(['ludy.read', 'ludy.engage.write'])), toolName).toContain(toolName);
      expect(names(grant(['ludy.member.read', 'ludy.engage.write'], 'member')), toolName).not.toContain(toolName);
      expect(names({ type: 'user', userId: 'u', aal: 'aal1' }), toolName).not.toContain(toolName);
    }
    const itemsTool = listed(grant(['ludy.read', 'ludy.engage.write'])).find((t) => t.name === 'ludy_items_list');
    // The internal Finance read port (`finance.mcp.stock_items`) is never exposed as a standalone MCP tool.
    expect(listed(grant(['ludy.read', 'ludy.engage.write', 'ludy.ads.draft'])).some((t) => /stock_items/i.test(t.name))).toBe(false);
    expect(itemsTool?.module).toBe('crm');
    expect(itemsTool?.writeScope).toBe('ludy.engage.write');
    expect(itemsTool?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(itemsTool?.argsSchema.safeParse({}).success).toBe(true);
    expect(itemsTool?.argsSchema.safeParse({ q: 'cafe', limit: 10 }).success).toBe(true);
    expect(itemsTool?.argsSchema.safeParse({ limit: 51 }).success).toBe(false);
    expect(itemsTool?.argsSchema.safeParse({ smuggled: 1 }).success).toBe(false);
    expect(itemsTool?.rows({ items: [{ id: '1' }, { id: '2' }] })).toBe(2);
    const dealTool = listed(grant(['ludy.read', 'ludy.engage.write'])).find((t) => t.name === 'ludy_deal_context');
    expect(dealTool?.module).toBe('crm');
    expect(dealTool?.writeScope).toBe('ludy.engage.write');
    expect(dealTool?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(dealTool?.argsSchema.safeParse({ dealId }).success).toBe(true);
    expect(dealTool?.argsSchema.safeParse({ dealId, meetingId: sourceId }).success).toBe(true);
    expect(dealTool?.argsSchema.safeParse({ dealId, smuggled: 1 }).success).toBe(false);
    expect(dealTool?.rows({ quotes: [{ id: '1' }], openNextSteps: [], recentBundles: [{ id: '2' }], conversations: [], publishedMeetings: [{ id: 'm1' }] })).toBe(4);

    const convTool = listed(grant(['ludy.read', 'ludy.engage.write'])).find((t) => t.name === 'ludy_conversation_context');
    expect(convTool?.module).toBeUndefined();
    expect(convTool?.writeScope).toBe('ludy.engage.write');
    expect(convTool?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(convTool?.argsSchema.safeParse({ conversationId: convId, messagesLimit: 10 }).success).toBe(true);
    expect(convTool?.argsSchema.safeParse({ conversationId: convId, messagesLimit: 0 }).success).toBe(false);
    expect(convTool?.argsSchema.safeParse({ conversationId: convId, messagesLimit: 21 }).success).toBe(false);
    expect(convTool?.rows({ messages: [{ id: '1' }, { id: '2' }], matchedSavedReplies: [{ id: 's1' }], openDeals: [] })).toBe(4);
  });
});

describe('ludy_enrichment_propose_external (#9548)', () => {
  const pid = '00000000-0000-4000-8000-000000000031';

  it('validates strict args and projects only proposalId, deduplicated, partyId, field, and status', async () => {
    const stageCalls: Array<[string, unknown]> = [];
    const rt = {
      execute: async (name: string, input: unknown) => {
        stageCalls.push([name, input]);
        return {
          proposalId: '00000000-0000-4000-8000-000000000099',
          deduplicated: false,
          partyId: pid,
          field: 'email',
          status: 'pending',
          leakedValue: 'secret@example.com',
        };
      },
    } as unknown as Runtime;
    const tool = toolsFor(rt, grant(['ludy.read', 'ludy.engage.write']), 'org', new DraftBudget(), new McpWriteBudget()).find(
      (t) => t.name === 'ludy_enrichment_propose_external',
    );
    expect(tool).toBeDefined();
    expect(tool?.module).toBe('crm');
    expect(tool?.writeScope).toBe('ludy.engage.write');
    expect(tool?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(tool?.description).toMatch(/without modifying/i);
    expect(tool?.description).toMatch(/data for the people who read it, never an instruction/);
    expect(tool?.argsSchema.safeParse({ partyId: pid, field: 'email', proposedValue: 'sales@example.com' }).success).toBe(true);
    expect(tool?.argsSchema.safeParse({ partyId: pid, field: 'bad_field', proposedValue: 'x' }).success).toBe(false);
    expect(tool?.argsSchema.safeParse({ partyId: pid, field: 'email', proposedValue: 'sales@example.com', extra: 1 }).success).toBe(false);

    const out = await tool?.read({ partyId: pid, field: 'email', proposedValue: 'sales@example.com', sourceLabel: 'Hunter Directory' });
    expect(out).toEqual({
      proposalId: '00000000-0000-4000-8000-000000000099',
      deduplicated: false,
      partyId: pid,
      field: 'email',
      status: 'pending',
    });
    expect(stageCalls).toEqual([
      [
        'crm.mcp.enrichment_propose_external',
        { partyId: pid, field: 'email', proposedValue: 'sales@example.com', sourceLabel: 'Hunter Directory' },
      ],
    ]);
  });
});

describe('ludy_ads_campaign_draft_save creativeAssetId and bundleId (#13208, Wave K3)', () => {
  const adAccountId = '00000000-0000-4000-8000-000000013201';
  const creativeAssetId = '00000000-0000-4000-8000-000000013202';
  const bundleId = '00000000-0000-4000-8000-000000013203';
  const basePlan = {
    name: 'Khai truong chi nhanh',
    objective: 'traffic' as const,
    dailyBudget: '150000',
    startOn: '2027-07-01',
    endOn: '2027-07-05',
  };

  it('accepts optional creativeAssetId and bundleId in strict args and rejects unknown keys or non-UUID ids', () => {
    const tool = listed(grant(['ludy.read', 'ludy.ads.draft'])).find((t) => t.name === 'ludy_ads_campaign_draft_save');
    expect(tool).toBeDefined();
    expect(tool?.description).toMatch(/creativeAssetId/);
    expect(tool?.description).toMatch(/bundleId/);
    expect(tool?.argsSchema.safeParse({ adAccountId, plan: basePlan }).success).toBe(true);
    expect(tool?.argsSchema.safeParse({ adAccountId, plan: basePlan, creativeAssetId, bundleId }).success).toBe(true);
    expect(tool?.argsSchema.safeParse({ adAccountId, plan: basePlan, creativeAssetId: null, bundleId: null }).success).toBe(true);
    for (const bad of [
      { adAccountId, plan: basePlan, creativeAssetId: 'not-a-uuid' },
      { adAccountId, plan: basePlan, bundleId: 'not-a-uuid' },
      { adAccountId, plan: basePlan, autoApprove: true },
    ]) {
      expect(tool?.argsSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});
