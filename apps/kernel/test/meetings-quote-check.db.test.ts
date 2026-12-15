// SPDX-License-Identifier: AGPL-3.0-only
// Checking a draft quote against published meeting minutes before sending (#6337) on PostgreSQL 17 with a fake model:
// - gates: CRM availability, draft-only quote, linked published meetings with minutes, auto_draft, Vy switch, vy.use, kill switch, monthly AI budget;
// - visibility and hygiene: excludes drafts, attendees-only meetings for non-readers, contact_in_title items, expired text_retention_date,
//   transcripts, typed notes, meeting titles, and summary; caps to newest 3 readable published meetings;
// - CANARY isolation, code-copied quoteSnippet and citations, counts-only storage in member_vy_result and audit_event, zero prose in logs.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AiMeter } from '@ludy/agent';
import type { ModelPort } from '@ludy/agent/member-vy';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { Deal, Quote, QuoteCheckAnswer, QuoteCheckFacts, QuoteCheckStatus } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { meetingsCommands, meetingsQueries, setSummaryEnabled } from '@ludy/mod-meetings';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { quoteCheckStatusOf, runMeetingQuoteCheck, type MeetingBriefDeps } from '../src/member-vy-ports.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const CANARY_TITLE = 'CANARY_TITLE_UNEXPOSED_771';
const CANARY_TRANSCRIPT = 'CANARY_TRANSCRIPT_UNEXPOSED_772';
const CANARY_NOTES = 'CANARY_NOTES_UNEXPOSED_773';
const CANARY_SUMMARY = 'CANARY_SUMMARY_UNEXPOSED_774';
const CANARY_DRAFT_DECISION = 'CANARY_DRAFT_DECISION_775';
const CANARY_PRIVATE_MEETING = 'CANARY_ATTENDEES_ONLY_776';
const CANARY_CONTACT_ITEM = 'Gọi cho anh Hùng 0901234567 về báo giá CANARY_CONTACT_777';
const CANARY_EXPIRED = 'CANARY_EXPIRED_RETENTION_778';

suite('Vy checking a draft quote against published meeting minutes (#6337)', () => {
  const dbName = `ludy_test_quote_check_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let runtime: Runtime;
  let noCrm: Runtime;
  const users: Record<string, string> = {};
  const asUser = (who: string, aal: 'aal1' | 'aal2' = 'aal1') => ({
    type: 'user' as const,
    userId: users[who] as string,
    aal,
  });
  const exec = <O = unknown>(who: string, name: string, input: unknown, aal: 'aal1' | 'aal2' = 'aal1') =>
    runtime.execute<O>(name, input, { actor: asUser(who, aal), orgId });
  const refuses = (promise: Promise<unknown>) =>
    promise.then(() => null, (error: unknown) => (error as { code?: string }).code ?? 'ERR');

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) =>
    admin((c) => c.query<R>(text, params));

  let modelCalls = 0;
  const logged: string[] = [];
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' '))),
  );

  let answer = '';
  let lastPrompt: { system: string; user: string; feature?: string | undefined } | null = null;
  const model: ModelPort = {
    generate: async (_who, prompt) => {
      modelCalls += 1;
      lastPrompt = prompt;
      return { text: answer, usage: { inputTokens: 180, outputTokens: 70 } };
    },
  };
  const meter: AiMeter = { admit: async () => undefined, record: async () => undefined };
  const deps = (): MeetingBriefDeps => ({
    runtime,
    model,
    meter: () => meter,
    budget: new DraftBudget({ perUserPerMinute: 100, perOrgPerMinute: 100 }),
    price: { inputPerMTok: '1.5', outputPerMTok: '6' },
    timeoutMs: 2000,
  });

  afterEach(async () => {
    logged.length = 0;
    modelCalls = 0;
    lastPrompt = null;
    answer = '';
    setSummaryEnabled(true);
    await exec('owner', 'kernel.conversation.auto_draft_set', { autoDraft: true });
    await exec('owner', 'kernel.member.permission.set', { userId: users.seller, permission: 'vy.use', allowed: null }, 'aal2');
    await sqlAdmin('DELETE FROM ludy_kernel.kill_switch WHERE org_id = $1', [orgId]);
    await sqlAdmin('DELETE FROM ludy_kernel.budget_policy WHERE org_id = $1', [orgId]);
  });

  async function seedDealAndQuote(partyName = 'Khách Minh') {
    const partyId = await sqlAdmin<{ id: string }>(
      "INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, $2, 'organization') RETURNING id",
      [orgId, partyName],
    ).then((r) => r.rows[0]!.id);
    const deal = await exec<Deal>('seller', 'crm.deal.create', {
      partyId,
      title: 'Hợp đồng CRM',
      amount: '10000000',
      expectedClose: '2026-12-31',
    });
    const quote = await exec<Quote>('seller', 'crm.quote.save', {
      dealId: deal.id,
      validUntil: '2026-12-31',
      notes: 'Giao trong 14 ngày',
      terms: 'Thanh toán 100% sau nghiệm thu',
      lines: [
        {
          kind: 'item',
          description: 'Gói CRM tiêu chuẩn',
          unit: 'gói',
          quantity: '1',
          unitPrice: '10000000',
          discountPercent: '0',
          vatRate: '10%',
        },
      ],
    });
    return { partyId, deal, quote };
  }

  async function seedMeeting(opts: {
    dealId?: string;
    recorder?: string;
    visibility?: 'org' | 'attendees';
    publish?: boolean;
    startedAt?: string;
    retentionDays?: number;
    title?: string;
    summary?: string;
    decisions?: string[];
    transcriptText?: string;
    notesText?: string;
    items?: Array<{ title: string; who?: string; when?: string; contactInTitle?: boolean }>;
  }): Promise<string> {
    const recorderKey = opts.recorder ?? 'recorder';
    const meetingId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (
         org_id, id, title, language, started_at, ended_at, length_seconds,
         recorder_user_id, visibility, status, consent_method, consent_confirmed_by,
         consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date
       )
       VALUES ($1, $2, $3, 'vi', $4::timestamptz, $4::timestamptz + interval '30 minutes', 1800,
               $5, $6, 'ready', 'told_at_start', $5, now(), '1.0', current_date + 30, current_date + 365)`,
      [
        orgId,
        meetingId,
        opts.title ?? CANARY_TITLE,
        opts.startedAt ?? '2026-11-20T03:00:00Z',
        users[recorderKey],
        opts.visibility ?? 'org',
      ],
    );
    await sqlAdmin(
      `INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage)
       VALUES ($1, $2, $3, 0, 15, 'Khách', $4, 'published')`,
      [orgId, randomUUID(), meetingId, opts.transcriptText ?? CANARY_TRANSCRIPT],
    );
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_note (org_id, meeting_id, body) VALUES ($1, $2, $3)`,
      [orgId, meetingId, opts.notesText ?? CANARY_NOTES],
    );
    await exec(recorderKey, 'meetings.summary.save', {
      meetingId,
      summary: opts.summary ?? CANARY_SUMMARY,
      decisions: opts.decisions ?? ['Chốt giảm giá 10% cho Gói CRM tiêu chuẩn.'],
    });
    for (const item of opts.items ?? [{ title: 'Giao trong 7 ngày', who: 'Lan', when: 'thứ Sáu' }]) {
      const itemId = randomUUID();
      const flags = item.contactInTitle ? ['contact_in_title'] : [];
      await sqlAdmin(
        `INSERT INTO ludy_meetings.action_item (
           org_id, id, meeting_id, title, who_drafted, when_drafted, stage, flags
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
        [
          orgId,
          itemId,
          meetingId,
          item.title,
          item.who ?? 'Lan',
          item.when ?? 'tuần sau',
          opts.publish === false ? 'draft' : 'published',
          JSON.stringify(flags),
        ],
      );
    }
    if (opts.publish !== false) {
      await exec(recorderKey, 'meetings.result.publish', { meetingId, confirmed: true });
    }
    if (opts.dealId) {
      await exec(recorderKey, 'meetings.link.add', { meetingId, kind: 'deal', targetId: opts.dealId });
    }
    if (opts.retentionDays !== undefined) {
      // Update text_retention_date AFTER saving/publishing/linking because openMeeting enforces active retention during creation.
      await sqlAdmin(
        `UPDATE ludy_meetings.meeting SET text_retention_date = current_date + ($3::int) WHERE org_id = $1 AND id = $2`,
        [orgId, meetingId, Math.trunc(opts.retentionDays)],
      );
    }
    return meetingId;
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw' });
    const url = new URL(adminUrl);
    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    const pool = createPool({ connectionString: url.toString(), max: 4 });
    pools.push(pool);
    const db = createDb(pool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...meetingsQueries],
    });
    noCrm = new Runtime(db, { manifests: TEST_MANIFESTS, absentModules: ['crm'] }).register({
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries],
    });
    setSummaryEnabled(true);
    for (const key of ['owner', 'recorder', 'seller', 'viewer']) {
      users[key] = await upsertIdentity(db, {
        issuer: 'quote-check',
        subject: key,
        email: `${key}@quote-check.test`,
        name: key,
      });
    }
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Báo Giá')).orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgId, users.recorder, users.seller, users.viewer],
    );
    await exec('owner', 'crm.pipeline.setup', {});
  }, 300_000);

  afterAll(async () => {
    spies.forEach((s) => s.mockRestore());
    setSummaryEnabled(false);
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces availability gates (no_crm, not_draft, no_meetings, no_minutes) and access control', async () => {
    const { deal, quote } = await seedDealAndQuote('Khách Gate');
    // no_crm
    expect(await noCrm.query<QuoteCheckStatus>('meetings.quote_check.status', { quoteId: quote.id }, { actor: asUser('seller'), orgId })).toEqual({
      quoteId: quote.id,
      available: false,
      enabled: false,
      reason: 'no_crm',
      meetingCount: 0,
      estimate: null,
    });

    // no_meetings
    expect(await quoteCheckStatusOf(deps(), orgId, asUser('seller'), quote.id)).toEqual({
      quoteId: quote.id,
      available: false,
      enabled: false,
      reason: 'no_meetings',
      meetingCount: 0,
      estimate: null,
    });

    // Draft meeting only -> no_minutes
    await seedMeeting({ dealId: deal.id, publish: false, decisions: [CANARY_DRAFT_DECISION] });
    expect(await quoteCheckStatusOf(deps(), orgId, asUser('seller'), quote.id)).toEqual({
      quoteId: quote.id,
      available: false,
      enabled: false,
      reason: 'no_minutes',
      meetingCount: 0,
      estimate: null,
    });
    expect(await refuses(runMeetingQuoteCheck(deps(), orgId, asUser('seller'), quote.id))).toBe('QUOTE_CHECK_NO_MINUTES');

    // Attendees-only meeting that seller cannot read -> still no_minutes
    await seedMeeting({
      dealId: deal.id,
      visibility: 'attendees',
      decisions: [CANARY_PRIVATE_MEETING],
      startedAt: '2026-11-21T03:00:00Z',
    });
    expect(await quoteCheckStatusOf(deps(), orgId, asUser('seller'), quote.id)).toEqual({
      quoteId: quote.id,
      available: false,
      enabled: false,
      reason: 'no_minutes',
      meetingCount: 0,
      estimate: null,
    });

    // Expired text_retention_date -> excluded, still no_minutes
    await seedMeeting({
      dealId: deal.id,
      visibility: 'org',
      retentionDays: 0,
      decisions: [CANARY_EXPIRED],
      startedAt: '2026-11-22T03:00:00Z',
    });
    expect(await quoteCheckStatusOf(deps(), orgId, asUser('seller'), quote.id)).toEqual({
      quoteId: quote.id,
      available: false,
      enabled: false,
      reason: 'no_minutes',
      meetingCount: 0,
      estimate: null,
    });

    // Sent (not_draft) quote -> refused with zero model calls
    await seedMeeting({ dealId: deal.id, visibility: 'org', startedAt: '2026-11-23T03:00:00Z' });
    expect((await quoteCheckStatusOf(deps(), orgId, asUser('seller'), quote.id)).enabled).toBe(true);
    await sqlAdmin("UPDATE ludy_crm.quote SET status = 'sent' WHERE org_id = $1 AND id = $2", [orgId, quote.id]);
    expect(await quoteCheckStatusOf(deps(), orgId, asUser('seller'), quote.id)).toEqual({
      quoteId: quote.id,
      available: false,
      enabled: false,
      reason: 'not_draft',
      meetingCount: 0,
      estimate: null,
    });
    expect(await refuses(runMeetingQuoteCheck(deps(), orgId, asUser('seller'), quote.id))).toBe('QUOTE_NOT_DRAFT');

    // Viewer refused everywhere
    expect(await refuses(runtime.query('meetings.quote_check.status', { quoteId: quote.id }, { actor: asUser('viewer'), orgId }))).toBe('FORBIDDEN');
    expect(await refuses(runtime.query('meetings.quote_check.facts', { quoteId: quote.id }, { actor: asUser('viewer'), orgId }))).toBe('FORBIDDEN');
    expect(await refuses(runtime.execute('meetings.quote_check.start', { quoteId: quote.id }, { actor: asUser('viewer'), orgId }))).toBe('FORBIDDEN');
    expect(modelCalls).toBe(0);
  });

  it('enforces auto_draft, Vy switch, vy.use, kill switch, and monthly AI budget with zero model calls', async () => {
    const { deal, quote } = await seedDealAndQuote('Khách Gate AI');
    await seedMeeting({ dealId: deal.id, visibility: 'org' });

    const ready = await quoteCheckStatusOf(deps(), orgId, asUser('seller'), quote.id);
    expect(ready.available).toBe(true);
    expect(ready.enabled).toBe(true);
    expect(ready.meetingCount).toBe(1);
    expect(ready.estimate?.inputTokens).toBeGreaterThan(0);
    expect(ready.estimate?.cost).not.toBeNull();

    // auto_draft off
    await exec('owner', 'kernel.conversation.auto_draft_set', { autoDraft: false });
    expect(await quoteCheckStatusOf(deps(), orgId, asUser('seller'), quote.id)).toMatchObject({
      available: true,
      enabled: false,
      reason: 'off',
      estimate: null,
    });
    expect(await refuses(runMeetingQuoteCheck(deps(), orgId, asUser('seller'), quote.id))).toBe('QUOTE_CHECK_AUTO_DRAFT_OFF');
    expect(await refuses(runtime.query('meetings.quote_check.facts', { quoteId: quote.id }, { actor: asUser('seller'), orgId }))).toBe('QUOTE_CHECK_AUTO_DRAFT_OFF');
    await exec('owner', 'kernel.conversation.auto_draft_set', { autoDraft: true });

    // Vy global switch off
    setSummaryEnabled(false);
    expect(await quoteCheckStatusOf(deps(), orgId, asUser('seller'), quote.id)).toMatchObject({
      available: true,
      enabled: false,
      reason: 'off',
    });
    expect(await refuses(runMeetingQuoteCheck(deps(), orgId, asUser('seller'), quote.id))).toBe('QUOTE_CHECK_AUTO_DRAFT_OFF');
    setSummaryEnabled(true);

    // model === null
    expect(await quoteCheckStatusOf({ ...deps(), model: null }, orgId, asUser('seller'), quote.id)).toMatchObject({
      available: true,
      enabled: false,
      reason: 'off',
    });

    // vy.use revoked
    await exec('owner', 'kernel.member.permission.set', { userId: users.seller, permission: 'vy.use', allowed: false }, 'aal2');
    expect(await quoteCheckStatusOf(deps(), orgId, asUser('seller'), quote.id)).toMatchObject({
      available: true,
      enabled: false,
      reason: 'forbidden',
    });
    expect(await refuses(runMeetingQuoteCheck(deps(), orgId, asUser('seller'), quote.id))).toBe('VY_NOT_ALLOWED');
    await exec('owner', 'kernel.member.permission.set', { userId: users.seller, permission: 'vy.use', allowed: null }, 'aal2');

    // Kill switch engaged -> paused
    await sqlAdmin(
      "INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, engaged_by) VALUES ($1, 'module', 'meetings', $2)",
      [orgId, users.owner],
    );
    expect(await quoteCheckStatusOf(deps(), orgId, asUser('seller'), quote.id)).toMatchObject({
      available: true,
      enabled: false,
      reason: 'paused',
    });
    expect(await refuses(runMeetingQuoteCheck(deps(), orgId, asUser('seller'), quote.id))).toBe('AI_BUDGET_EXHAUSTED');
    await sqlAdmin('DELETE FROM ludy_kernel.kill_switch WHERE org_id = $1', [orgId]);

    // Monthly AI budget exhausted -> budget
    await sqlAdmin(
      `INSERT INTO ludy_kernel.budget_policy (org_id, scope, target, monthly_limit, hard_stop, updated_by)
       VALUES ($1, 'module', 'meetings', ludy_kernel.ai_budget_spent($1::uuid, 'module', 'meetings'), true, $2)`,
      [orgId, users.owner],
    );
    expect(await quoteCheckStatusOf(deps(), orgId, asUser('seller'), quote.id)).toMatchObject({
      available: true,
      enabled: false,
      reason: 'budget',
    });
    expect(await refuses(runMeetingQuoteCheck(deps(), orgId, asUser('seller'), quote.id))).toBe('AI_BUDGET_EXHAUSTED');
    expect(modelCalls).toBe(0);
  });

  it('counts the decisions and the action items the per-meeting caps leave out, and says nothing when nothing is cut (#7623)', async () => {
    const { deal, quote } = await seedDealAndQuote('Khách Nhiều Mục');
    const factsOf = () => runtime.query<QuoteCheckFacts>('meetings.quote_check.facts', { quoteId: quote.id }, { actor: asUser('seller'), orgId });
    // Under the caps: nothing is cut, and the field is absent.
    await seedMeeting({ dealId: deal.id, decisions: ['Chốt giảm giá 10%.'], items: [{ title: 'Giao trong 7 ngày' }], startedAt: '2026-11-20T03:00:00Z' });
    const under = await factsOf();
    expect(under.cut).toBeUndefined();
    // Over the caps: 32 decisions (cap 30) and 31 action items (cap 30) of the newest meeting, so 3 are not read.
    const decisions = Array.from({ length: 32 }, (_, i) => `Quyết định số ${i + 1} về giá.`);
    const items = Array.from({ length: 31 }, (_, i) => ({ title: `Việc số ${i + 1}` }));
    await seedMeeting({ dealId: deal.id, decisions, items, startedAt: '2026-11-21T03:00:00Z' });
    const over = await factsOf();
    expect(over.meetings[0]?.decisions).toHaveLength(30);
    expect(over.meetings[0]?.items).toHaveLength(30);
    expect(over.cut).toBe(3);
  });

  it('reads the published minutes alone when the caller is the recorder, and a meeting the caller reads by a reader row (#7597)', async () => {
    const { deal, quote } = await seedDealAndQuote('Khách Người Ghi');
    const factsOf = () => runtime.query<QuoteCheckFacts>('meetings.quote_check.facts', { quoteId: quote.id }, { actor: asUser('seller'), orgId });
    const noMinutes = { quoteId: quote.id, available: false, enabled: false, reason: 'no_minutes', meetingCount: 0, estimate: null };
    // In a one-person company the seller records the meeting and reads their own drafts: a draft is left out by the explicit published filters, not by row security. A meeting with a draft only has no minutes.
    await seedMeeting({ dealId: deal.id, recorder: 'seller', visibility: 'org', publish: false, decisions: [CANARY_DRAFT_DECISION], items: [{ title: CANARY_DRAFT_DECISION }], startedAt: '2026-11-20T03:00:00Z' });
    expect(await quoteCheckStatusOf(deps(), orgId, asUser('seller'), quote.id)).toEqual(noMinutes);
    // A meeting the seller recorded with published minutes and a newer draft over them: the published words only.
    const published = await seedMeeting({ dealId: deal.id, recorder: 'seller', visibility: 'org', decisions: ['Chốt giá 10% theo biên bản.'], startedAt: '2026-11-21T03:00:00Z' });
    await exec('seller', 'meetings.summary.save', { meetingId: published, summary: 'Bản nháp mới của người ghi.', decisions: [CANARY_DRAFT_DECISION] });
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, when_drafted, stage, flags) VALUES ($1, $2, $3, $4, 'Lan', 'tuần sau', 'draft', '[]'::jsonb)`,
      [orgId, randomUUID(), published, CANARY_DRAFT_DECISION],
    );
    const facts = await factsOf();
    expect(facts.meetings.map((m) => m.meetingId)).toEqual([published]);
    expect(facts.meetings[0]?.decisions.map((d) => d.text)).toEqual(['Chốt giá 10% theo biên bản.']);
    expect(JSON.stringify(facts)).not.toContain(CANARY_DRAFT_DECISION);
    expect(JSON.stringify(facts)).not.toContain('Bản nháp mới của người ghi.');
    // An attendees-only meeting of another recorder is read once the seller has a reader row, and not before.
    const shared = await seedMeeting({ dealId: deal.id, recorder: 'recorder', visibility: 'attendees', decisions: ['Quyết định chỉ người đọc thấy.'], startedAt: '2026-11-22T03:00:00Z' });
    expect((await factsOf()).meetings.map((m) => m.meetingId)).toEqual([published]);
    await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [orgId, randomUUID(), shared, users.seller]);
    const withReader = await factsOf();
    expect(withReader.meetings.map((m) => m.meetingId)).toEqual([shared, published]);
    expect(JSON.stringify(withReader)).not.toContain(CANARY_DRAFT_DECISION);
  });

  it('caps at newest 3 readable meetings, excludes contact_in_title & canaries, verifies output, and stores counts only', async () => {
    const { deal, quote } = await seedDealAndQuote('Khách Hợp Lệ');
    // Seed 4 org-visible meetings + 1 draft + 1 attendees-only + 1 expired retention
    const oldId = await seedMeeting({
      dealId: deal.id,
      visibility: 'org',
      startedAt: '2026-11-10T03:00:00Z',
      decisions: ['CANARY_OLDEST_FOURTH_DECISION'],
    });
    const m1 = await seedMeeting({
      dealId: deal.id,
      visibility: 'org',
      startedAt: '2026-11-15T03:00:00Z',
      decisions: ['Khách đề nghị giữ nguyên giá sau ngày 2026-11-30.'],
      items: [{ title: 'Giao hàng trong 7 ngày', who: 'Lan', when: 'tuần sau' }],
    });
    const m2 = await seedMeeting({
      dealId: deal.id,
      visibility: 'org',
      startedAt: '2026-11-18T03:00:00Z',
      decisions: ['Chốt điều khoản thanh toán 50% trước và 50% sau nghiệm thu.'],
      // The second item carries a phone number but its stored flag is empty (written before a rule change): the rule of today leaves it out too (#8989).
      items: [{ title: CANARY_CONTACT_ITEM, contactInTitle: true }, { title: 'CANARY_UNFLAGGED_CONTACT gọi 0912345678' }],
    });
    const m3 = await seedMeeting({
      dealId: deal.id,
      visibility: 'org',
      startedAt: '2026-11-22T03:00:00Z',
      decisions: ['Chốt giảm giá 10% cho Gói CRM tiêu chuẩn.'],
      items: [],
    });
    await seedMeeting({ dealId: deal.id, visibility: 'org', publish: false, decisions: [CANARY_DRAFT_DECISION], startedAt: '2026-11-24T03:00:00Z' });
    await seedMeeting({ dealId: deal.id, visibility: 'attendees', decisions: [CANARY_PRIVATE_MEETING], startedAt: '2026-11-25T03:00:00Z' });
    await seedMeeting({ dealId: deal.id, visibility: 'org', retentionDays: -1, decisions: [CANARY_EXPIRED], startedAt: '2026-11-26T03:00:00Z' });

    const facts = await runtime.query<QuoteCheckFacts>('meetings.quote_check.facts', { quoteId: quote.id }, { actor: asUser('seller'), orgId });
    expect(facts.meetings.map((m) => m.meetingId)).toEqual([m3, m2, m1]);
    expect(facts.meetings.map((m) => m.meetingId)).not.toContain(oldId);
    const serializedFacts = JSON.stringify(facts);
    for (const canary of [
      CANARY_TITLE,
      CANARY_TRANSCRIPT,
      CANARY_NOTES,
      CANARY_SUMMARY,
      CANARY_DRAFT_DECISION,
      CANARY_PRIVATE_MEETING,
      CANARY_CONTACT_ITEM,
      'CANARY_UNFLAGGED_CONTACT',
      CANARY_EXPIRED,
      'CANARY_OLDEST_FOURTH_DECISION',
    ]) {
      expect(serializedFacts).not.toContain(canary);
    }

    answer = JSON.stringify({
      discrepancies: [
        {
          field: 'line',
          lineNo: 1,
          ref: 'D1',
          why: 'Biên bản chốt giảm giá 10% cho Gói CRM tiêu chuẩn nhưng dòng 1 đang để chiết khấu 0%.',
        },
        {
          field: 'terms',
          lineNo: null,
          ref: 'D2',
          why: 'Biên bản nêu 99% nhưng không có trong dữ liệu.',
        },
      ],
    });

    const checked: QuoteCheckAnswer = await runMeetingQuoteCheck(deps(), orgId, asUser('seller'), quote.id);
    expect(modelCalls).toBe(1);
    expect(lastPrompt?.feature).toBe('meetings.quote_check');
    expect(checked.state).toBe('checked');
    expect(checked.dropped).toBe(1);
    expect(checked.discrepancies).toHaveLength(1);
    expect(checked.discrepancies[0]).toEqual({
      field: 'line',
      lineNo: 1,
      quoteSnippet: '#1: Gói CRM tiêu chuẩn | 1 gói | x 10000000 | =10000000',
      citation: {
        kind: 'decision',
        meetingId: m3,
        heldOn: '2026-11-22',
        decisionIndex: 1,
        text: 'Chốt giảm giá 10% cho Gói CRM tiêu chuẩn.',
      },
      why: 'Biên bản chốt giảm giá 10% cho Gói CRM tiêu chuẩn nhưng dòng 1 đang để chiết khấu 0%.',
    });

    const promptBlob = `${lastPrompt?.system ?? ''}\n${lastPrompt?.user ?? ''}`;
    for (const canary of [
      CANARY_TITLE,
      CANARY_TRANSCRIPT,
      CANARY_NOTES,
      CANARY_SUMMARY,
      CANARY_DRAFT_DECISION,
      CANARY_PRIVATE_MEETING,
      CANARY_CONTACT_ITEM,
      CANARY_EXPIRED,
      'CANARY_OLDEST_FOURTH_DECISION',
    ]) {
      expect(promptBlob).not.toContain(canary);
    }

    // member_vy_result holds counts only (never snippets, why, or citation prose)
    const resultRow = await sqlAdmin<{ status: string; body: string | null }>(
      "SELECT status, body FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND feature = 'meetings.quote_check' ORDER BY created_at DESC LIMIT 1",
      [orgId],
    ).then((r) => r.rows);
    expect(resultRow[0]?.status).toBe('ready');
    expect(JSON.parse(resultRow[0]?.body ?? '{}')).toEqual({
      meetingCount: 3,
      lineCount: 1,
      discrepanciesCount: 1,
      dropped: 1,
    });

    // audit_event holds ids/counts only
    const audits = await sqlAdmin<{ text: string }>(
      "SELECT audit_event::text AS text FROM ludy_kernel.audit_event WHERE org_id = $1 AND command IN ('meetings.quote_check.start', 'meetings.quote_check.facts')",
      [orgId],
    ).then((r) => r.rows);
    expect(audits.length).toBeGreaterThanOrEqual(2);
    const auditText = audits.map((r) => r.text).join('\n');
    expect(auditText).not.toContain('Gói CRM tiêu chuẩn');
    expect(auditText).not.toContain('chiết khấu 0%');

    // Console logs leak zero quote or minutes prose
    const logBlob = logged.join('\n');
    expect(logBlob).not.toContain('Gói CRM tiêu chuẩn');
    expect(logBlob).not.toContain('Chốt giảm giá 10%');

    // When all discrepancies are dropped by grounding checks, return QUOTE_CHECK_UNGROUNDED instead of 'none'.
    answer = JSON.stringify({
      discrepancies: [
        {
          field: 'terms',
          lineNo: null,
          ref: 'D2',
          why: 'Điều khoản có mức phạt 88% chưa có trong dữ liệu.',
        },
      ],
    });
    const allDroppedOut = await runMeetingQuoteCheck(deps(), orgId, asUser('seller'), quote.id);
    expect(allDroppedOut).toEqual({
      state: 'failed',
      errorCode: 'QUOTE_CHECK_UNGROUNDED',
      discrepancies: [],
      dropped: 1,
    });
  });

  it('finds an eligible published meeting even past 20 newer drafts (#6337)', async () => {
    const { deal, quote } = await seedDealAndQuote('Khách Nhiều Nháp');
    const publishedId = await seedMeeting({
      dealId: deal.id,
      visibility: 'org',
      startedAt: '2026-10-01T03:00:00Z',
      decisions: ['Chốt giá 10.000.000 cho gói cơ bản.'],
    });
    for (let i = 1; i <= 21; i += 1) {
      const day = String(i).padStart(2, '0');
      await seedMeeting({
        dealId: deal.id,
        visibility: 'org',
        publish: false,
        startedAt: `2026-11-${day}T03:00:00Z`,
        decisions: [`Nháp ${i}`],
      });
    }
    const status = await quoteCheckStatusOf(deps(), orgId, asUser('seller'), quote.id);
    expect(status.available).toBe(true);
    expect(status.enabled).toBe(true);
    expect(status.meetingCount).toBe(1);
    const facts = await runtime.query<QuoteCheckFacts>('meetings.quote_check.facts', { quoteId: quote.id }, { actor: asUser('seller'), orgId });
    expect(facts.meetings.map((m) => m.meetingId)).toEqual([publishedId]);

    // Stale quoteVersion is rejected before calling any model.
    expect(
      await refuses(runMeetingQuoteCheck(deps(), orgId, asUser('seller'), quote.id, { quoteVersion: quote.version + 1 })),
    ).toBe('STALE_VERSION');
  });
});
