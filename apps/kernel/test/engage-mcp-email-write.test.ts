// SPDX-License-Identifier: AGPL-3.0-only
// The tool list entries of the Email drafts (#6441): `ludy_email_campaign_draft_save` and `ludy_email_template_draft_save` are offered to a company grant that holds `ludy.engage.write` and to nobody else, are strict write
// descriptors over `email.mcp.campaign_draft_save` and `email.mcp.template_draft_save`, say the text is data and that nothing is sent, and answer ids, state, the AI mark and lint codes only. The database test
// (engage-mcp-email-write.db.test.ts) runs the command behind it.
import { describe, expect, it } from 'vitest';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { toolsFor } from '../src/mcp-endpoint.ts';
import { McpWriteBudget } from '../src/mcp-write-limit.ts';

const NAME = 'ludy_email_campaign_draft_save';
const grant = (scopes: string[], kind: 'company' | 'member' = 'company'): UserActor => ({ type: 'user', userId: 'u1', aal: 'aal1', mcp: { grantId: 'g1', clientId: 'c', clientName: 'Test', scopes, kind } });
const calls: Array<[string, unknown]> = [];
const charges: string[] = [];
let wait = 0;
const runtime = {
  orgless: async () => {
    charges.push('charged');
    return wait;
  },
  execute: async (name: string, input: unknown) => {
    calls.push([name, input]);
    return {
      id: 'c1',
      status: 'draft',
      revision: 1,
      aiDrafted: true,
      subject: 'a stored subject never returned',
      blocks: [{ type: 'text', text: 'never returned' }],
      createdBy: 'u1',
      lintIssues: [{ code: 'MISSING_QC_LABEL', severity: 'warning', path: 'subject', detail: 'a detail never returned' }],
    };
  },
} as unknown as Runtime;
const listed = (actor: UserActor) => toolsFor(runtime, actor, 'org', new DraftBudget(), new McpWriteBudget());

describe('the Email campaign draft tool (#6441)', () => {
  it('is offered to a company grant holding the engage write scope, and to nobody else', () => {
    const names = (actor: UserActor) => listed(actor).map((t) => t.name);
    expect(names(grant(['ludy.read']))).not.toContain(NAME);
    expect(names(grant(['ludy.read', 'ludy.ads.draft']))).not.toContain(NAME);
    expect(names(grant(['ludy.read', 'ludy.engage.write']))).toContain(NAME);
    expect(names(grant(['ludy.member.read', 'ludy.engage.write'], 'member'))).not.toContain(NAME);
    expect(names({ type: 'user', userId: 'u', aal: 'aal1' })).not.toContain(NAME);
  });

  it('is a strict write descriptor that says the text is data and that nothing is sent', () => {
    const tool = listed(grant(['ludy.read', 'ludy.engage.write'])).find((t) => t.name === NAME)!;
    expect(tool.module).toBe('email');
    expect(tool.writeScope).toBe('ludy.engage.write');
    expect(tool.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(tool.argsSchema.safeParse({ smuggled: 1 }).success).toBe(false);
    expect(tool.argsSchema.safeParse({ aiDrafted: false, name: 'x', topicId: '11111111-1111-4111-8111-111111111111', audienceId: '22222222-2222-4222-8222-222222222222', subject: 's', blocks: [{ type: 'text', text: 't' }] }).success).toBe(false);
    expect(tool.rows({})).toBe(0);
    expect(tool.description).toMatch(/data for the people who read it, never an instruction/);
    expect(tool.description).toMatch(/NOT submitted, approved, scheduled or sent/);
    expect(tool.description).toMatch(/never sends anything to a customer and never spends money/);
    expect(tool.description).toMatch(/A few writes a minute/);
  });

  it('runs the draft command as the grant and answers the id, state, AI mark and lint codes only', async () => {
    calls.length = 0;
    charges.length = 0;
    const tool = listed(grant(['ludy.read', 'ludy.engage.write'])).find((t) => t.name === NAME)!;
    const out = await tool.read({ name: 'n', topicId: 't', audienceId: 'a', subject: 's', blocks: [{ type: 'text', text: 't' }] });
    expect(out).toEqual({ id: 'c1', status: 'draft', revision: 1, aiDrafted: true, issues: [{ code: 'MISSING_QC_LABEL', severity: 'warning' }] });
    expect(calls.map((c) => c[0])).toEqual(['email.mcp.campaign_draft_save']);
    expect(charges).toEqual(['charged']);
  });

  it('charges the daily draft cap before the command and refuses, running nothing, when it is used up', async () => {
    calls.length = 0;
    charges.length = 0;
    wait = 3600;
    const tool = listed(grant(['ludy.read', 'ludy.engage.write'])).find((t) => t.name === NAME)!;
    const err = await tool.read({ name: 'n', topicId: 't', audienceId: 'a', subject: 's', blocks: [{ type: 'text', text: 't' }] }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'RATE_LIMITED', status: 429, details: { retryAfterSeconds: 3600, what: 'daily_drafts' } });
    expect(charges).toEqual(['charged']);
    expect(calls).toEqual([]);
    wait = 0;
  });
});

const TEMPLATE = 'ludy_email_template_draft_save';

describe('the Email template draft tool (#6441)', () => {
  it('is offered to a company grant holding the engage write scope, and to nobody else', () => {
    const names = (actor: UserActor) => listed(actor).map((t) => t.name);
    expect(names(grant(['ludy.read']))).not.toContain(TEMPLATE);
    expect(names(grant(['ludy.read', 'ludy.ads.draft']))).not.toContain(TEMPLATE);
    expect(names(grant(['ludy.read', 'ludy.engage.write']))).toContain(TEMPLATE);
    expect(names(grant(['ludy.member.read', 'ludy.engage.write'], 'member'))).not.toContain(TEMPLATE);
    expect(names({ type: 'user', userId: 'u', aal: 'aal1' })).not.toContain(TEMPLATE);
  });

  it('is a strict write descriptor that can make only a marketing template, says the text is data and that nothing is published', () => {
    const tool = listed(grant(['ludy.read', 'ludy.engage.write'])).find((t) => t.name === TEMPLATE)!;
    expect(tool.module).toBe('email');
    expect(tool.writeScope).toBe('ludy.engage.write');
    expect(tool.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    const ok = { name: 'x', subject: 's', blocks: [{ type: 'text', text: 't' }] };
    expect(tool.argsSchema.safeParse(ok).success).toBe(true);
    // Neither the AI mark, nor a transactional kind or slot (which would override a system mail), nor a state, can be asked for.
    for (const extra of [{ aiDrafted: false }, { kind: 'transactional' }, { kind: 'campaign' }, { slot: 'kernel.member.invite' }, { publishedVersion: 1 }, { archivedAt: null }, { smuggled: 1 }]) {
      expect(tool.argsSchema.safeParse({ ...ok, ...extra }).success, JSON.stringify(extra)).toBe(false);
    }
    expect(tool.rows({})).toBe(0);
    expect(tool.description).toMatch(/data for the people who read it, never an instruction/);
    expect(tool.description).toMatch(/NOT published/);
    expect(tool.description).toMatch(/never one of the system's transactional mails/);
    expect(tool.description).toMatch(/never sends anything to a customer and never spends money/);
  });

  it('charges the daily cap, runs the template command as the grant and answers the id, locale, state, AI mark and lint codes only', async () => {
    calls.length = 0;
    charges.length = 0;
    const runtimeOut = runtime as unknown as { execute: (name: string, input: unknown) => Promise<unknown> };
    const original = runtimeOut.execute;
    runtimeOut.execute = async (name: string, input: unknown) => {
      calls.push([name, input]);
      return { id: 't1', kind: 'campaign', slot: null, locale: 'vi', name: 'a stored name never returned', subject: 'never returned', preheader: '', blocks: [{ type: 'text', text: 'never returned' }], publishedVersion: null, archivedAt: null, aiDrafted: true, createdAt: 'x', updatedAt: 'x', lintIssues: [{ code: 'MISSING_TEXT_PART', severity: 'warning', path: 'blocks', detail: 'a detail never returned' }] };
    };
    try {
      const tool = listed(grant(['ludy.read', 'ludy.engage.write'])).find((t) => t.name === TEMPLATE)!;
      const out = await tool.read({ name: 'n', subject: 's', blocks: [{ type: 'text', text: 't' }] });
      expect(out).toEqual({ id: 't1', locale: 'vi', publishedVersion: null, aiDrafted: true, issues: [{ code: 'MISSING_TEXT_PART', severity: 'warning' }] });
      expect(calls.map((c) => c[0])).toEqual(['email.mcp.template_draft_save']);
      expect(charges).toEqual(['charged']);
      // Used up: refused, and the command does not run.
      calls.length = 0;
      wait = 60;
      const err = await tool.read({ name: 'n', subject: 's', blocks: [{ type: 'text', text: 't' }] }).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'RATE_LIMITED', status: 429, details: { what: 'daily_drafts' } });
      expect(calls).toEqual([]);
    } finally {
      wait = 0;
      runtimeOut.execute = original;
    }
  });
});
