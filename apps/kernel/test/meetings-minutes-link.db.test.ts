// SPDX-License-Identifier: AGPL-3.0-only
// The link to the published minutes for people outside the org (#4822) on a real database: the org's switch is off until an owner turns it on; only the recorder of a meeting with published minutes
// makes a link, at most 10 live ones; the token is shown once and only its hash is kept; the public read answers the published summary, decisions and action items and nothing else (no draft, no
// transcript), shows a republish at once, counts the open, and gives ONE answer (null) for a malformed, unknown, revoked, expired, switched-off or unpublished link; revoking works with the switch off;
// the audit rows hold ids and never the token; only the API login may run the definer; and the public route answers an org whose Meetings is not entitled (ADR-0053, #4903) like an unknown link,
// before the definer runs (#5851).
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { MinutesLinkCreated, MinutesLinkItems, OrgMinutesLinkList } from '@ludy/kernel-contract';
import { Runtime, defineQuery, type BlobStore } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { minutesView } from '../src/minutes-link.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

// A probe: the link rows the caller's own row security shows, selected straight from the table (what a query of the module, or a later one, would see before its handler decides anything).
const linkRowsProbe = defineQuery({
  name: 'test.minutes_link_rows',
  input: z.strictObject({}),
  access: ['owner', 'admin', 'member', 'viewer'],
  handler: async (ctx) => (await ctx.trx.selectFrom('ludy_meetings.minutes_link').select('id').orderBy('id').execute()).map((r) => r.id),
});

suite('the minutes link for people outside the org (#4822)', () => {
  const dbName = `ludy_test_minutes_link_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let db: ReturnType<typeof createDb>;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let runtime: Runtime;
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const exec = <O = unknown>(who: string, name: string, input: unknown) => runtime.execute<O>(name, input, { actor: asUser(who), orgId });
  const ask = <O = unknown>(who: string, name: string, input: unknown) => runtime.query<O>(name, input, { actor: asUser(who), orgId });
  const refuses = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => (error as { code?: string }).code ?? 'ERR');
  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => admin((c) => c.query<R>(text, params));
  const setSwitch = (enabled: boolean) => exec('owner', 'meetings.minutes_link.switch.set', { enabled });

  async function meeting(title: string, recorder = 'rec'): Promise<string> {
    const id = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, $4, 'vi', now() - interval '2 hours', now() - interval '1 hour', 3600, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
      [orgId, id, users[recorder], title],
    );
    return id;
  }
  const result = (meetingId: string, stage: 'draft' | 'published', summary: string, decisions: string[]) =>
    sqlAdmin(`INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage) VALUES ($1, $2, $3, $4::jsonb, 'manual', $5)`, [orgId, meetingId, summary, JSON.stringify(decisions), stage]);
  const item = (meetingId: string, title: string, stage: 'draft' | 'published') =>
    sqlAdmin(`INSERT INTO ludy_meetings.action_item (org_id, meeting_id, title, who_drafted, when_drafted, stage, transcript_seconds) VALUES ($1, $2, $3, 'Lan', 'thứ sáu', $4, 10)`, [orgId, meetingId, title, stage]);
  // A meeting with published minutes, a draft beside them, and a transcript line that must never come out.
  async function published(title = 'Họp với khách', recorder = 'rec'): Promise<string> {
    const id = await meeting(title, recorder);
    await result(id, 'published', 'Tóm tắt đã xuất bản', ['Chốt giá', 'Gửi hợp đồng']);
    await item(id, 'Gửi báo giá', 'published');
    await item(id, 'VIỆC NHÁP BÍ MẬT', 'draft');
    await sqlAdmin(`INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, start_seconds, end_seconds, speaker_label, text, stage) VALUES ($1, $2, $3, 0, 10, 'Người nói 1', 'LỜI NÓI BÍ MẬT', 'published')`, [orgId, randomUUID(), id]);
    return id;
  }
  // What the database keeps of a token: its SHA-256 in hex (the test's own copy of the rule, so a change of it shows here).
  const minutesTokenHash = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');
  const makeLink = (meetingId: string, who = 'rec') => exec<MinutesLinkCreated>(who, 'meetings.minutes_link.create', { meetingId });
  const view = (token: string) => minutesView(runtime, { token });

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const url = new URL(adminUrl);
    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    appPool = createPool({ connectionString: url.toString(), max: 4 });
    pools.push(appPool);
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });
    pools.push(workerPool);
    db = createDb(appPool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries] });
    for (const key of ['owner', 'rec', 'other', 'gone']) users[key] = await upsertIdentity(db, { issuer: 'mlink', subject: key, email: `${key}@mlink.test`, name: key });
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Chia Sẻ')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member')`, [orgId, users.rec, users.other, users.gone]);
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('is off until an owner turns it on: no link is made while it is off, and only an owner or admin changes it', async () => {
    const id = await published();
    expect(await ask('rec', 'meetings.minutes_link.switch.get', {})).toEqual({ enabled: false });
    expect(await refuses(makeLink(id))).toBe('MINUTES_LINK_OFF');
    expect(await refuses(exec('rec', 'meetings.minutes_link.switch.set', { enabled: true }))).not.toBeNull();
    expect(await setSwitch(true)).toEqual({ enabled: true });
    expect((await makeLink(id)).linkId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('lets only the recorder of a meeting with published minutes make a link, and at most 10 live ones', async () => {
    await setSwitch(true);
    const id = await published();
    // A member who cannot read the meeting does not even find it; one who reads it (an attendee) is refused.
    expect(await refuses(makeLink(id, 'other'))).toBe('MEETING_NOT_FOUND');
    await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [orgId, randomUUID(), id, users.other]);
    expect(await refuses(makeLink(id, 'other'))).toBe('FORBIDDEN');
    const draftOnly = await meeting('Chưa xuất bản');
    await result(draftOnly, 'draft', 'Bản nháp', []);
    expect(await refuses(makeLink(draftOnly))).toBe('MINUTES_NOT_PUBLISHED');
    for (let i = 0; i < 10; i += 1) await makeLink(id);
    expect(await refuses(makeLink(id))).toBe('MINUTES_LINK_LIMIT');
  });

  it('shows the token once and keeps only its hash; the list and the audit rows never hold it', async () => {
    await setSwitch(true);
    const id = await published();
    const link = await makeLink(id);
    expect(link.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(link.path).toBe(`/-/minutes#${link.token}`);
    const rows = await sqlAdmin<{ token_sha256: string }>('SELECT token_sha256 FROM ludy_meetings.minutes_link WHERE org_id = $1 AND id = $2', [orgId, link.linkId]);
    expect(rows.rows[0]?.token_sha256).toBe(minutesTokenHash(link.token));
    const listed = await ask<{ items: Array<Record<string, unknown>> }>('rec', 'meetings.minutes_link.list', { meetingId: id });
    expect(JSON.stringify(listed)).not.toContain(link.token);
    const audit = await sqlAdmin<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_kernel.audit_event WHERE org_id = $1 AND audit_event::text LIKE '%' || $2 || '%'`, [orgId, link.token]);
    expect(audit.rows[0]?.n).toBe('0');
    expect(await refuses(ask('other', 'meetings.minutes_link.list', { meetingId: id }))).toBe('MEETING_NOT_FOUND');
  });

  it('leaves out a published action item whose title holds a phone number, an email or a link, says how many as a count, and still shows a clean item (#7589)', async () => {
    await setSwitch(true);
    const id = await published('Họp có thông tin liên hệ');
    // Flagged the way the app flags a title (contact_in_title); a draft one and a clean one beside them.
    for (const title of ['Gọi anh Nam 0912345678', 'Gửi báo giá cho nam@example.com', 'Xem https://example.com/bao-gia-rieng']) {
      await sqlAdmin(
        `INSERT INTO ludy_meetings.action_item (org_id, meeting_id, title, who_drafted, when_drafted, stage, transcript_seconds, flags) VALUES ($1, $2, $3, 'Lan', 'thứ sáu', 'published', 20, '["contact_in_title"]'::jsonb)`,
        [orgId, id, title],
      );
    }
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, meeting_id, title, who_drafted, when_drafted, stage, transcript_seconds, flags) VALUES ($1, $2, 'Gọi 0987654321 (nháp)', 'Lan', 'thứ sáu', 'draft', 20, '["contact_in_title"]'::jsonb)`,
      [orgId, id],
    );
    const link = await makeLink(id);
    const page = await view(link.token);
    expect(page?.actionItems).toEqual([{ text: 'Gửi báo giá', due: 'thứ sáu' }]);
    // A count of the published items left out (a draft one is not counted), never their words.
    expect(page?.leftOut).toBe(3);
    const text = JSON.stringify(page);
    for (const secret of ['0912345678', 'nam@example.com', 'example.com', '0987654321', 'Gọi anh Nam']) expect(text, secret).not.toContain(secret);

    // A meeting with no such item says nothing was left out.
    const plain = await published('Họp không có liên hệ');
    expect((await view((await makeLink(plain)).token))?.leftOut).toBe(0);
  });

  it('leaves out an item whose title hides a phone number behind a zero-width character, a bracket or full-width digits, and keeps an amount (#8894)', async () => {
    await setSwitch(true);
    const id = await published('Họp số điện thoại ẩn');
    // The recorder's own command sets the stored flag the public page goes by; the items are then moved to published without publishing the draft item of the seed.
    const titles = ['Gọi anh Nam 090\u200b1234567', 'Gọi chị Lan (090) 1234567', 'Gọi ０９０１２３４５６７', 'Báo giá 1.500.000.000đ'];
    for (const title of titles) {
      await exec('rec', 'meetings.action_item.create', { meetingId: id, title, who: '', whoUserId: null, when: '', whenDate: null, transcriptSeconds: null });
    }
    await sqlAdmin(`UPDATE ludy_meetings.action_item SET stage = 'published' WHERE org_id = $1 AND meeting_id = $2 AND title = ANY($3::text[])`, [orgId, id, titles]);
    const page = await view((await makeLink(id)).token);
    expect(page?.actionItems.map((i) => i.text).sort()).toEqual(['Báo giá 1.500.000.000đ', 'Gửi báo giá']);
    expect(page?.leftOut).toBe(3);
    const text = JSON.stringify(page);
    for (const secret of ['1234567', '０９０', 'anh Nam', 'chị Lan']) expect(text, secret).not.toContain(secret);
  });

  it('does not send the due words of an action item that hold a phone number, an email or a link, and still sends a plain one (#8881)', async () => {
    await setSwitch(true);
    const id = await published('Họp có hạn ghi tay');
    // Titles the rule does not flag; the free text of the due words is what holds the contact detail, with no parsed date.
    const dues: Array<[string, string]> = [
      ['Việc A 8881', 'sau khi anh Nam (0901 234 567) duyệt'],
      ['Việc B 8881', 'hỏi nam@example.com'],
      ['Việc C 8881', 'xem https://example.com/han-rieng'],
      ['Việc D 8881', 'thứ ba tuần sau'],
    ];
    for (const [title, when] of dues) {
      await sqlAdmin(
        `INSERT INTO ludy_meetings.action_item (org_id, meeting_id, title, who_drafted, when_drafted, stage, transcript_seconds, flags) VALUES ($1, $2, $3, 'Lan', $4, 'published', 30, '[]'::jsonb)`,
        [orgId, id, title, when],
      );
    }
    const page = await view((await makeLink(id)).token);
    const dueOf = Object.fromEntries((page?.actionItems ?? []).map((i) => [i.text, i.due]));
    // The seed item keeps its plain due words; the three with a contact detail are still on the page, with no due text; the plain one keeps it.
    expect(dueOf).toEqual({ 'Gửi báo giá': 'thứ sáu', 'Việc A 8881': null, 'Việc B 8881': null, 'Việc C 8881': null, 'Việc D 8881': 'thứ ba tuần sau' });
    const text = JSON.stringify(page);
    for (const secret of ['0901 234 567', 'nam@example.com', 'example.com', 'anh Nam']) expect(text, secret).not.toContain(secret);
  });

  it('also leaves out an item with no stored flag whose title the rule of today flags, and counts it, while a clean item stays (#8903)', async () => {
    await setSwitch(true);
    const id = await published('Họp mục chưa gắn cờ');
    // Written with no stored flag (as before a fix of the rule): only the rule applied at read time can keep it out.
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, meeting_id, title, who_drafted, when_drafted, stage, transcript_seconds, flags) VALUES ($1, $2, 'Gọi anh Nam 0912345678', '', '', 'published', 20, '[]'::jsonb)`,
      [orgId, id],
    );
    // A second one hides its digits behind zero-width spaces: only the rule of today, applied at read time, catches it.
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, meeting_id, title, who_drafted, when_drafted, stage, transcript_seconds, flags) VALUES ($1, $2, $3, '', '', 'published', 21, '[]'::jsonb)`,
      [orgId, id, 'Gọi chị Ba 0912\u200b345\u200b678'],
    );
    const page = await view((await makeLink(id)).token);
    expect(page?.actionItems).toEqual([{ text: 'Gửi báo giá', due: 'thứ sáu' }]);
    expect(page?.leftOut).toBe(2);
    const text = JSON.stringify(page);
    for (const secret of ['0912345678', 'anh Nam', 'chị Ba']) expect(text, secret).not.toContain(secret);
  });

  it('answers the published summary, decisions and action items, counts the open, and never a draft or the transcript', async () => {
    await setSwitch(true);
    const id = await published('Họp với Công ty A');
    const link = await makeLink(id);
    const page = await view(link.token);
    expect(page).toMatchObject({ title: 'Họp với Công ty A', summary: 'Tóm tắt đã xuất bản', decisions: ['Chốt giá', 'Gửi hợp đồng'], orgName: 'Công ty Chia Sẻ' });
    // An item is its text and its due day: the owner's name ('Lan', who_drafted of the published item) does not reach a person outside the org (#7415).
    expect(page?.actionItems).toEqual([{ text: 'Gửi báo giá', due: 'thứ sáu' }]);
    const text = JSON.stringify(page);
    expect(text).not.toContain('Lan');
    expect(text).not.toContain('owner');
    expect(text).not.toContain('BÍ MẬT');
    await view(link.token);
    const row = await sqlAdmin<{ views: number; first_viewed_at: Date | null }>('SELECT views, first_viewed_at FROM ludy_meetings.minutes_link WHERE org_id = $1 AND id = $2', [orgId, link.linkId]);
    expect(row.rows[0]?.views).toBe(2);
    expect(row.rows[0]?.first_viewed_at).not.toBeNull();
    // A republish shows at once: the page reads the published rows when it is opened.
    await sqlAdmin(`UPDATE ludy_meetings.meeting_result SET summary = 'Tóm tắt mới' WHERE org_id = $1 AND meeting_id = $2 AND stage = 'published'`, [orgId, id]);
    expect((await view(link.token))?.summary).toBe('Tóm tắt mới');
  });

  it('gives the one answer (null) for a malformed, unknown, revoked, expired, switched-off or unpublished link', async () => {
    await setSwitch(true);
    const id = await published();
    const link = await makeLink(id);
    expect(await view(link.token)).not.toBeNull();
    for (const token of ['', 'short', 'x'.repeat(43) + '!', 'A'.repeat(43), 'A'.repeat(44)]) expect(await view(token), token).toBeNull();
    expect(await minutesView(runtime, { token: link.token, extra: 1 })).toBeNull();
    expect(await minutesView(runtime, null)).toBeNull();
    // Switch off.
    await setSwitch(false);
    expect(await view(link.token)).toBeNull();
    await setSwitch(true);
    expect(await view(link.token)).not.toBeNull();
    // Unpublished: the published row is gone.
    const gone = await published();
    const goneLink = await makeLink(gone);
    await sqlAdmin(`DELETE FROM ludy_meetings.meeting_result WHERE org_id = $1 AND meeting_id = $2 AND stage = 'published'`, [orgId, gone]);
    expect(await view(goneLink.token)).toBeNull();
    // Expired.
    const old = await makeLink(id);
    await sqlAdmin(`UPDATE ludy_meetings.minutes_link SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day' WHERE org_id = $1 AND id = $2`, [orgId, old.linkId]);
    expect(await view(old.token)).toBeNull();
    // Revoked.
    await exec('rec', 'meetings.minutes_link.revoke', { meetingId: id, linkId: link.linkId });
    expect(await view(link.token)).toBeNull();
  });

  it('a revoke that is still open when a reader arrives is waited for: the reader gets no page and no open is counted (#5850)', async () => {
    await setSwitch(true);
    const id = await published();
    const link = await makeLink(id);
    // A revoke in a second connection, not yet committed: it holds the link row.
    const revoker = new pg.Client({ connectionString: adminUrl });
    await revoker.connect();
    let reading: Promise<unknown> = Promise.resolve();
    try {
      await revoker.query('BEGIN');
      // revoked_at and revoked_by are set together (a CHECK ties them), as the revoke command does.
      await revoker.query('UPDATE ludy_meetings.minutes_link SET revoked_at = now(), revoked_by = $3 WHERE org_id = $1 AND id = $2', [orgId, link.linkId, users['rec']]);
      reading = view(link.token);
      // The reader is blocked on that row (a lock wait of the definer's own statement), not answered from a stale read.
      let blocked = 0;
      for (let i = 0; i < 100 && blocked < 1; i++) {
        blocked = Number(
          (await sqlAdmin<{ n: string }>("SELECT count(*)::text AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database() AND query ILIKE '%minutes_link_view%'")).rows[0]!.n,
        );
        if (blocked < 1) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(blocked).toBeGreaterThanOrEqual(1);
      await revoker.query('COMMIT');
      // The revoke committed first: the reader sees it. Before the fix the reader read the old row, waited on the count's update, and still returned the page.
      expect(await reading).toBeNull();
    } finally {
      await revoker.query('ROLLBACK').catch(() => undefined);
      await revoker.end();
      // Never leave the reader's promise unsettled if an assertion above failed.
      await reading.catch(() => undefined);
    }
    const row = await sqlAdmin<{ views: number; first_viewed_at: Date | null }>('SELECT views, first_viewed_at FROM ludy_meetings.minutes_link WHERE org_id = $1 AND id = $2', [orgId, link.linkId]);
    expect(row.rows[0]).toEqual({ views: 0, first_viewed_at: null });
    // Two readers that really contend: the row is held by a third connection, both readers are seen waiting, it lets go, and both are served (views 2). Each reader locks the row once and updates it under the same
    // lock, so they take turns; with a shared lock followed by an update they would deadlock and one would fail.
    const second = await makeLink(id);
    const holder = new pg.Client({ connectionString: adminUrl });
    await holder.connect();
    let readers: Promise<unknown[]> = Promise.resolve([]);
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM ludy_meetings.minutes_link WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [orgId, second.linkId]);
      readers = Promise.all([view(second.token), view(second.token)]);
      let waiting = 0;
      for (let i = 0; i < 100 && waiting < 2; i++) {
        waiting = Number(
          (await sqlAdmin<{ n: string }>("SELECT count(*)::text AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database() AND query ILIKE '%minutes_link_view%'")).rows[0]!.n,
        );
        if (waiting < 2) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(waiting).toBeGreaterThanOrEqual(2);
      await holder.query('COMMIT');
      const pages = await readers;
      expect(pages.every((page) => page !== null)).toBe(true);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
      await readers.catch(() => undefined);
    }
    expect((await sqlAdmin<{ views: number }>('SELECT views FROM ludy_meetings.minutes_link WHERE org_id = $1 AND id = $2', [orgId, second.linkId])).rows[0]?.views).toBe(2);
  });

  it('revokes with the switch off, by the recorder or an owner, not by another member, and a link cannot live longer than 30 days', async () => {
    await setSwitch(true);
    const id = await published();
    const a = await makeLink(id);
    const b = await makeLink(id);
    // A member who is not the recorder does not see the link at all (#5782): the same answer as for a link that is not there, not a refusal that tells them it exists.
    expect(await refuses(exec('other', 'meetings.minutes_link.revoke', { meetingId: id, linkId: a.linkId }))).toBe('MINUTES_LINK_NOT_FOUND');
    await setSwitch(false);
    expect(await exec('rec', 'meetings.minutes_link.revoke', { meetingId: id, linkId: a.linkId })).toEqual({ linkId: a.linkId, revoked: true });
    expect(await exec('owner', 'meetings.minutes_link.revoke', { meetingId: id, linkId: b.linkId })).toEqual({ linkId: b.linkId, revoked: true });
    expect(await refuses(sqlAdmin(`INSERT INTO ludy_meetings.minutes_link (org_id, meeting_id, token_sha256, expires_at, created_by, created_at) VALUES ($1, $2, $3, now() + interval '31 days', $4, now())`, [orgId, id, 'a'.repeat(64), users.rec]))).not.toBeNull();
  });

  it('shows a link row to the recorder of its meeting, an owner and an admin alone: not to another member, an attendee, a viewer or an agent or system context (#5782)', async () => {
    await setSwitch(true);
    for (const [key, role] of [['adm5782', 'admin'], ['plain5782', 'member'], ['viewer5782', 'viewer']] as const) {
      users[key] = await upsertIdentity(db, { issuer: 'mlink', subject: key, email: `${key}@mlink.test`, name: key });
      await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)`, [orgId, users[key], role]);
    }
    const mine = await published('Họp của người ghi', 'rec');
    const theirs = await published('Họp của người khác', 'other');
    const mineLink = await makeLink(mine, 'rec');
    const theirsLink = await makeLink(theirs, 'other');
    // An attendee (here the viewer) reads the first meeting and still no link of it.
    await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [orgId, randomUUID(), mine, users.viewer5782]);
    const probe = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries, linkRowsProbe],
    });
    const rows = (who: string) => probe.query<string[]>('test.minutes_link_rows', {}, { actor: asUser(who), orgId });
    const sees = async (who: string) => {
      const found = await rows(who);
      return { mine: found.includes(mineLink.linkId), theirs: found.includes(theirsLink.linkId) };
    };
    // Each recorder reads the links of their own meeting alone (other links of the org, made by earlier cases, are no business of this one); an owner and an admin read every link, whatever the meeting.
    expect(await sees('rec')).toEqual({ mine: true, theirs: false });
    expect(await sees('other')).toEqual({ mine: false, theirs: true });
    expect(await sees('owner')).toEqual({ mine: true, theirs: true });
    expect(await sees('adm5782')).toEqual({ mine: true, theirs: true });
    // A member who recorded nothing, and a viewer who reads the meeting, read no link at all.
    expect(await rows('plain5782')).toEqual([]);
    expect(await rows('viewer5782')).toEqual([]);
    // The handlers still do what they did: an owner lists the links of a meeting they do not read, the recorder lists their own.
    expect((await ask<{ items: Array<{ id: string }> }>('owner', 'meetings.minutes_link.list', { meetingId: theirs })).items.map((i) => i.id)).toEqual([theirsLink.linkId]);
    expect((await ask<{ items: Array<{ id: string }> }>('rec', 'meetings.minutes_link.list', { meetingId: mine })).items.map((i) => i.id)).toEqual([mineLink.linkId]);
    // A member who is not the recorder cannot revoke another's link by id (the row is not theirs to see, and the update policy says the same), and the link still serves; an admin ends it.
    expect(await refuses(exec('rec', 'meetings.minutes_link.revoke', { meetingId: theirs, linkId: theirsLink.linkId }))).toBe('MINUTES_LINK_NOT_FOUND');
    expect(await view(theirsLink.token)).not.toBeNull();
    expect(await exec('adm5782', 'meetings.minutes_link.revoke', { meetingId: theirs, linkId: theirsLink.linkId })).toEqual({ linkId: theirsLink.linkId, revoked: true });
    expect(await view(theirsLink.token)).toBeNull();
    // The public page reads a link of a meeting nobody else in the org reads (the definer, not the policy).
    expect(await view(mineLink.token)).not.toBeNull();
  });

  it('stops serving a meeting past its text retention date and a link whose maker left the org, and lets an owner list the links to end one', async () => {
    await setSwitch(true);
    const id = await published();
    const link = await makeLink(id);
    expect(await view(link.token)).not.toBeNull();
    // An owner who did not record the meeting lists its links (to end one) and a plain member who did not record it cannot.
    const listed = await ask<{ items: Array<{ id: string }> }>('owner', 'meetings.minutes_link.list', { meetingId: id });
    expect(listed.items.map((i) => i.id)).toContain(link.linkId);
    expect(await refuses(ask('other', 'meetings.minutes_link.list', { meetingId: id }))).toBe('MEETING_NOT_FOUND');
    // A meeting with no text retention date is kept until it is deleted, so its link still opens.
    await sqlAdmin(`UPDATE ludy_meetings.meeting SET text_retention_date = NULL WHERE org_id = $1 AND id = $2`, [orgId, id]);
    expect(await view(link.token)).not.toBeNull();
    // Retention: the meeting's text period has ended, so the page is gone before the nightly shred runs.
    await sqlAdmin(`UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 2 WHERE org_id = $1 AND id = $2`, [orgId, id]);
    expect(await view(link.token)).toBeNull();
    // The maker left the org: their link goes with them.
    const mine = await published('Họp của người đã rời', 'gone');
    const goneLink = await makeLink(mine, 'gone');
    expect(await view(goneLink.token)).not.toBeNull();
    await sqlAdmin('DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2', [orgId, users.gone]);
    expect(await view(goneLink.token)).toBeNull();
  });

  it('lets the API login run the definer and no other role', async () => {
    const rows = await sqlAdmin<{ app: boolean; tenant: boolean; worker: boolean; pub: boolean }>(
      `SELECT has_function_privilege('ludy_app', 'ludy_meetings.minutes_link_view(text)', 'EXECUTE') AS app,
              has_function_privilege('ludy_tenant', 'ludy_meetings.minutes_link_view(text)', 'EXECUTE') AS tenant,
              has_function_privilege('ludy_worker', 'ludy_meetings.minutes_link_view(text)', 'EXECUTE') AS worker,
              has_function_privilege('public', 'ludy_meetings.minutes_link_view(text)', 'EXECUTE') AS pub`,
    );
    expect(rows.rows[0]).toEqual({ app: true, tenant: false, worker: false, pub: false });
  });

  it('lists live org minutes links for owner and admin without leaking unreadable attendees-only titles, supports revoke, and refuses member and viewer (#4952)', async () => {
    const orgUsers: Record<string, string> = {};
    for (const [key, displayName] of [
      ['owner2', 'Chủ Doanh Nghiệp'],
      ['admin2', 'Quản Trị Viên'],
      ['rec2', 'Cô Lan'],
      ['member2', 'Thành Viên'],
      ['viewer2', 'Người Xem'],
    ] as const) {
      orgUsers[key] = await upsertIdentity(db, { issuer: 'mlink-4952', subject: key, email: `${key}@mlink.test`, name: displayName });
    }
    const asOrgUser = (who: string) => ({ type: 'user' as const, userId: orgUsers[who] as string, aal: 'aal1' as const });
    const exec2 = <O = unknown>(who: string, name: string, input: unknown) => runtime.execute<O>(name, input, { actor: asOrgUser(who), orgId: org2 });
    const ask2 = <O = unknown>(who: string, name: string, input: unknown) => runtime.query<O>(name, input, { actor: asOrgUser(who), orgId: org2 });
    const org2 = (await createOrg(runtime, asOrgUser('owner2'), 'Công ty Quản Trị Liên Kết')).orgId;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
      [org2, orgUsers.admin2, orgUsers.rec2, orgUsers.member2, orgUsers.viewer2],
    );
    await exec2('owner2', 'meetings.minutes_link.switch.set', { enabled: true });

    // Empty initially.
    expect(await ask2<OrgMinutesLinkList>('owner2', 'meetings.minutes_link.org_list', {})).toEqual({ items: [] });

    const seedPublished = async (title: string, visibility: 'attendees' | 'org', secretSummary: string): Promise<string> => {
      const mId = randomUUID();
      await sqlAdmin(
        `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
         VALUES ($1, $2, $4, 'vi', now() - interval '2 hours', now() - interval '1 hour', 3600, $3, $5, 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365)`,
        [org2, mId, orgUsers.rec2, title, visibility],
      );
      await sqlAdmin(
        `INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage)
         VALUES ($1, $2, $3, '["Quyết định nội bộ"]'::jsonb, 'manual', 'published')`,
        [org2, mId, secretSummary],
      );
      return mId;
    };

    // 1) Attendees-only meeting unreadable to both owner2 and admin2.
    const privateMeetingId = await seedPublished('Họp lương bí mật', 'attendees', 'Lương tháng 12 tăng');
    const privateLink = await exec2<MinutesLinkCreated>('rec2', 'meetings.minutes_link.create', { meetingId: privateMeetingId });
    await view(privateLink.token);

    // 2) Attendees-only meeting shared ONLY with admin2 (owner2 still cannot read it).
    const adminSharedMeetingId = await seedPublished('Họp chia sẻ cho quản trị', 'attendees', 'Nội dung riêng cho admin');
    await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [org2, randomUUID(), adminSharedMeetingId, orgUsers.admin2]);
    const adminSharedLink = await exec2<MinutesLinkCreated>('rec2', 'meetings.minutes_link.create', { meetingId: adminSharedMeetingId });
    await view(adminSharedLink.token);

    // 3) Org-wide meeting readable by both owner2 and admin2.
    const orgMeetingId = await seedPublished('Họp giao ban toàn công ty', 'org', 'Kế hoạch quý tới');
    const orgWideLink = await exec2<MinutesLinkCreated>('rec2', 'meetings.minutes_link.create', { meetingId: orgMeetingId });

    // 4) Expired link that must be excluded.
    const expiredLink = await exec2<MinutesLinkCreated>('rec2', 'meetings.minutes_link.create', { meetingId: orgMeetingId });
    await sqlAdmin(`UPDATE ludy_meetings.minutes_link SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day' WHERE org_id = $1 AND id = $2`, [org2, expiredLink.linkId]);

    // Member and viewer are refused (403 FORBIDDEN).
    expect(await refuses(ask2('member2', 'meetings.minutes_link.org_list', {}))).toBe('FORBIDDEN');
    expect(await refuses(ask2('viewer2', 'meetings.minutes_link.org_list', {}))).toBe('FORBIDDEN');

    // Owner sees all 3 live links: org-wide has title + canOpenMeeting=true; the two unreadable attendees-only ones have null title + canOpenMeeting=false and ZERO secret content/email/token leakage.
    const ownerList = await ask2<OrgMinutesLinkList>('owner2', 'meetings.minutes_link.org_list', {});
    expect(ownerList.items).toHaveLength(3);
    expect(new Set(ownerList.items.map((i) => i.id))).toEqual(new Set([orgWideLink.linkId, adminSharedLink.linkId, privateLink.linkId]));
    expect(new Date(ownerList.items[0]!.createdAt).getTime()).toBeGreaterThanOrEqual(new Date(ownerList.items[1]!.createdAt).getTime());
    expect(new Date(ownerList.items[1]!.createdAt).getTime()).toBeGreaterThanOrEqual(new Date(ownerList.items[2]!.createdAt).getTime());
    const ownerPrivate = ownerList.items.find((i) => i.id === privateLink.linkId);
    expect(ownerPrivate).toMatchObject({
      id: privateLink.linkId,
      meetingId: privateMeetingId,
      meetingTitle: null,
      canOpenMeeting: false,
      createdByName: 'Cô Lan',
      views: null,
      firstViewedAt: null,
    });
    expect(typeof ownerPrivate?.createdAt).toBe('string');
    expect(typeof ownerPrivate?.expiresAt).toBe('string');
    expect(ownerList.items.find((i) => i.id === adminSharedLink.linkId)).toMatchObject({
      meetingId: adminSharedMeetingId,
      meetingTitle: null,
      canOpenMeeting: false,
      views: null,
      firstViewedAt: null,
    });
    expect(ownerList.items.find((i) => i.id === orgWideLink.linkId)).toMatchObject({
      meetingId: orgMeetingId,
      meetingTitle: 'Họp giao ban toàn công ty',
      canOpenMeeting: true,
      createdByName: 'Cô Lan',
      views: 0,
      firstViewedAt: null,
    });
    const ownerSerialized = JSON.stringify(ownerList);
    expect(ownerSerialized).not.toContain('Họp lương bí mật');
    expect(ownerSerialized).not.toContain('Họp chia sẻ cho quản trị');
    expect(ownerSerialized).not.toContain('Lương tháng 12 tăng');
    expect(ownerSerialized).not.toContain('rec2@mlink.test');
    expect(ownerSerialized).not.toContain(privateLink.token);
    expect(ownerSerialized).not.toContain(orgWideLink.token);

    // Admin sees both org-wide and admin-shared titles (with exact views/firstViewedAt), while privateMeetingId remains redacted.
    const adminList = await ask2<OrgMinutesLinkList>('admin2', 'meetings.minutes_link.org_list', {});
    expect(adminList.items.find((i) => i.id === privateLink.linkId)).toMatchObject({
      meetingTitle: null,
      canOpenMeeting: false,
      views: null,
      firstViewedAt: null,
    });
    const adminShared = adminList.items.find((i) => i.id === adminSharedLink.linkId);
    expect(adminShared).toMatchObject({
      meetingTitle: 'Họp chia sẻ cho quản trị',
      canOpenMeeting: true,
      views: 1,
    });
    expect(adminShared?.firstViewedAt).not.toBeNull();
    expect(adminList.items.find((i) => i.id === orgWideLink.linkId)).toMatchObject({
      meetingTitle: 'Họp giao ban toàn công ty',
      canOpenMeeting: true,
      views: 0,
      firstViewedAt: null,
    });
    expect(JSON.stringify(adminList)).not.toContain('Họp lương bí mật');

    // Switch off still lets owner/admin list and revoke active links.
    await exec2('owner2', 'meetings.minutes_link.switch.set', { enabled: false });
    const afterSwitchOff = await ask2<OrgMinutesLinkList>('admin2', 'meetings.minutes_link.org_list', {});
    expect(afterSwitchOff.items).toHaveLength(3);

    // Admin revokes the unreadable attendees-only link; subsequent org_list excludes it and public view returns null.
    expect(await exec2('admin2', 'meetings.minutes_link.revoke', { meetingId: privateMeetingId, linkId: privateLink.linkId })).toEqual({
      linkId: privateLink.linkId,
      revoked: true,
    });
    const afterRevoke = await ask2<OrgMinutesLinkList>('owner2', 'meetings.minutes_link.org_list', {});
    expect(afterRevoke.items).toHaveLength(2);
    expect(new Set(afterRevoke.items.map((i) => i.id))).toEqual(new Set([orgWideLink.linkId, adminSharedLink.linkId]));
    expect(await view(privateLink.token)).toBeNull();

    // Cross-org isolation: orgId links never appear in org2.
    expect(afterRevoke.items.every((i) => i.meetingId === orgMeetingId || i.meetingId === adminSharedMeetingId)).toBe(true);

    // Past text retention date hides title, views, and firstViewedAt and marks canOpenMeeting=false.
    await sqlAdmin(`UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 2 WHERE org_id = $1 AND id = $2`, [org2, orgMeetingId]);
    const afterRetention = await ask2<OrgMinutesLinkList>('owner2', 'meetings.minutes_link.org_list', {});
    expect(afterRetention.items.find((i) => i.id === orgWideLink.linkId)).toMatchObject({
      meetingTitle: null,
      canOpenMeeting: false,
      views: null,
      firstViewedAt: null,
    });

    // Creator leaves the org: createdByName becomes null without exposing email.
    await sqlAdmin('DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2', [org2, orgUsers.rec2]);
    const afterCreatorLeft = await ask2<OrgMinutesLinkList>('owner2', 'meetings.minutes_link.org_list', {});
    expect(afterCreatorLeft.items.find((i) => i.id === orgWideLink.linkId)?.createdByName).toBeNull();
    expect(JSON.stringify(afterCreatorLeft)).not.toContain('rec2@mlink.test');

    // Sensitive read audit rows exist for owner2/admin2 calls and carry zero titles, IDs, or names.
    const auditRows = await sqlAdmin<{ row: string }>(
      `SELECT audit_event::text AS row FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.minutes_link.org_list'`,
      [org2],
    );
    expect(auditRows.rows.length).toBeGreaterThanOrEqual(4);
    const auditText = auditRows.rows.map((r) => r.row).join('\n');
    expect(auditText).not.toContain('Họp lương bí mật');
    expect(auditText).not.toContain('Họp giao ban toàn công ty');
    expect(auditText).not.toContain('Cô Lan');
    expect(auditText).not.toContain(privateMeetingId);
  });

  it('enforces ADR-0053 billing entitlement parity and public_page_org privileges without incrementing views (#4903)', async () => {
    const priv = await sqlAdmin<{ app: boolean; tenant: boolean; worker: boolean; definer: boolean; pub: boolean }>(
      `SELECT has_function_privilege('ludy_app', 'ludy_meetings.public_page_org(text,text)', 'EXECUTE') AS app,
              has_function_privilege('ludy_tenant', 'ludy_meetings.public_page_org(text,text)', 'EXECUTE') AS tenant,
              has_function_privilege('ludy_worker', 'ludy_meetings.public_page_org(text,text)', 'EXECUTE') AS worker,
              has_function_privilege('ludy_definer_tenant', 'ludy_meetings.public_page_org(text,text)', 'EXECUTE') AS definer,
              has_function_privilege('public', 'ludy_meetings.public_page_org(text,text)', 'EXECUTE') AS pub`,
    );
    expect(priv.rows[0]).toEqual({ app: true, tenant: false, worker: false, definer: false, pub: false });

    const meta = await sqlAdmin<{ prosecdef: boolean; provolatile: string; proconfig: string[] | null }>(
      `SELECT p.prosecdef, p.provolatile::text AS provolatile, p.proconfig
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'ludy_meetings' AND p.proname = 'public_page_org'`,
    );
    expect(meta.rows).toEqual([{ prosecdef: true, provolatile: 's', proconfig: ['search_path=pg_catalog, pg_temp'] }]);

    await setSwitch(true);
    const id = await published('Họp kiểm tra gói dịch vụ');
    const link = await makeLink(id);

    const lookup = (kind: string | null, key: string | null) =>
      runtime.orgless(async (conn) => (await sql<{ id: string | null }>`SELECT ludy_meetings.public_page_org(${kind}, ${key}) AS id`.execute(conn)).rows[0]?.id ?? null);

    await expect(appPool.query('SELECT ludy_meetings.public_page_org($1, $2)', ['unknown', link.token])).rejects.toMatchObject({ code: '22023' });
    await expect(appPool.query('SELECT ludy_meetings.public_page_org($1, $2)', [null, link.token])).rejects.toMatchObject({ code: '22023' });
    expect(await refuses(lookup('unknown', link.token))).toBe('INTERNAL');
    expect(await refuses(lookup(null, link.token))).toBe('INTERNAL');
    await expect(workerPool.query("SELECT ludy_meetings.public_page_org('minutes_link', $1)", [link.token])).rejects.toMatchObject({ code: '42501' });
    expect(await lookup('minutes_link', 'short')).toBeNull();
    expect(await lookup('minutes_link', null)).toBeNull();
    expect(await lookup('minutes_link', link.token)).toBe(orgId);

    // Parity with minutes_link_view: unpublished minutes, past text_retention_date, and departed creator return null.
    const parityUser = await upsertIdentity(db, { issuer: 'mlink-4903', subject: 'parity', email: 'parity@mlink.test', name: 'Parity' });
    users.parity = parityUser;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [orgId, parityUser]);
    const parityMeetingId = await published('Họp kiểm tra điều kiện hiển thị', 'parity');
    const parityLink = await makeLink(parityMeetingId, 'parity');
    expect(await lookup('minutes_link', parityLink.token)).toBe(orgId);

    await sqlAdmin(`UPDATE ludy_meetings.meeting_result SET stage = 'draft' WHERE org_id = $1 AND meeting_id = $2`, [orgId, parityMeetingId]);
    expect(await lookup('minutes_link', parityLink.token)).toBeNull();
    await sqlAdmin(`UPDATE ludy_meetings.meeting_result SET stage = 'published' WHERE org_id = $1 AND meeting_id = $2 AND summary = 'Tóm tắt đã xuất bản'`, [orgId, parityMeetingId]);
    expect(await lookup('minutes_link', parityLink.token)).toBe(orgId);

    await sqlAdmin(`UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 2 WHERE org_id = $1 AND id = $2`, [orgId, parityMeetingId]);
    expect(await lookup('minutes_link', parityLink.token)).toBeNull();
    await sqlAdmin(`UPDATE ludy_meetings.meeting SET text_retention_date = current_date + 365 WHERE org_id = $1 AND id = $2`, [orgId, parityMeetingId]);
    expect(await lookup('minutes_link', parityLink.token)).toBe(orgId);

    await sqlAdmin('DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2', [orgId, parityUser]);
    expect(await lookup('minutes_link', parityLink.token)).toBeNull();

    const tenantBefore = await sqlAdmin<{ apps_off: string[] }>('SELECT apps_off FROM ludy_kernel.tenant WHERE org_id = $1', [orgId]);
    expect(tenantBefore.rows[0]?.apps_off).toEqual([]);

    const unentitledRuntime = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      entitlements: async () => ['finance'],
    }).register({
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries],
    });
    const entitledRuntime = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      entitlements: async () => ['meetings'],
    }).register({
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries],
    });

    // Unentitled org (even with apps_off empty and switch on) gets the same opaque null without touching views.
    expect(await minutesView(unentitledRuntime, { token: link.token })).toBeNull();
    expect(await minutesView(unentitledRuntime, { token: 'u'.repeat(43) })).toBeNull();

    const afterUnentitled = await sqlAdmin<{ views: number; first_viewed_at: Date | null }>(
      'SELECT views, first_viewed_at FROM ludy_meetings.minutes_link WHERE org_id = $1 AND id = $2',
      [orgId, link.linkId],
    );
    expect(afterUnentitled.rows[0]).toEqual({ views: 0, first_viewed_at: null });

    // Org toggle off (apps_off includes 'meetings') also blocks public_page_org and minutesView without incrementing views.
    await sqlAdmin(`UPDATE ludy_kernel.tenant SET apps_off = ARRAY['meetings']::text[] WHERE org_id = $1`, [orgId]);
    try {
      expect(await lookup('minutes_link', link.token)).toBeNull();
      expect(await minutesView(entitledRuntime, { token: link.token })).toBeNull();
    } finally {
      await sqlAdmin(`UPDATE ludy_kernel.tenant SET apps_off = '{}'::text[] WHERE org_id = $1`, [orgId]);
    }

    const afterAppsOff = await sqlAdmin<{ views: number; first_viewed_at: Date | null }>(
      'SELECT views, first_viewed_at FROM ludy_meetings.minutes_link WHERE org_id = $1 AND id = $2',
      [orgId, link.linkId],
    );
    expect(afterAppsOff.rows[0]).toEqual({ views: 0, first_viewed_at: null });

    // Once entitled and switched on, minutesView serves the page and increments views.
    const okPage = await minutesView(entitledRuntime, { token: link.token });
    expect(okPage).toMatchObject({ title: 'Họp kiểm tra gói dịch vụ', orgName: 'Công ty Chia Sẻ' });
    const afterEntitled = await sqlAdmin<{ views: number; first_viewed_at: Date | null }>(
      'SELECT views, first_viewed_at FROM ludy_meetings.minutes_link WHERE org_id = $1 AND id = $2',
      [orgId, link.linkId],
    );
    expect(afterEntitled.rows[0]?.views).toBe(1);
    expect(afterEntitled.rows[0]?.first_viewed_at).not.toBeNull();
  });

  it('excludes disabled user accounts (u.disabled_at IS NULL) in public_page_org and minutes_link_view (#6591)', async () => {
    await setSwitch(true);
    const disabledUser = await upsertIdentity(db, {
      issuer: 'mlink-6591',
      subject: 'disabled-creator',
      email: 'disabled6591@mlink.test',
      name: 'Disabled Creator',
    });
    users.disabled6591 = disabledUser;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [orgId, disabledUser]);
    const disabledMeetingId = await published('Họp kiểm tra tài khoản bị vô hiệu hóa', 'disabled6591');
    const disabledLink = await makeLink(disabledMeetingId, 'disabled6591');

    expect(
      (await appPool.query<{ org_id: string | null }>("SELECT ludy_meetings.public_page_org('minutes_link', $1) AS org_id", [disabledLink.token])).rows[0]?.org_id,
    ).toBe(orgId);

    try {
      await sqlAdmin('UPDATE ludy_kernel.user_account SET disabled_at = pg_catalog.now() WHERE id = $1', [disabledUser]);
      expect(
        (await sqlAdmin('SELECT 1 FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2', [orgId, disabledUser])).rows,
      ).toHaveLength(1);
      expect(
        (await appPool.query<{ org_id: string | null }>("SELECT ludy_meetings.public_page_org('minutes_link', $1) AS org_id", [disabledLink.token])).rows[0]?.org_id,
      ).toBeNull();
      expect(
        (await appPool.query<{ page: unknown }>('SELECT page FROM ludy_meetings.minutes_link_view($1)', [disabledLink.token])).rows,
      ).toHaveLength(0);
      expect(
        (await sqlAdmin<{ views: number; first_viewed_at: Date | null }>(
          'SELECT views, first_viewed_at FROM ludy_meetings.minutes_link WHERE org_id = $1 AND id = $2',
          [orgId, disabledLink.linkId],
        )).rows[0],
      ).toEqual({ views: 0, first_viewed_at: null });

      await sqlAdmin('UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id = $1', [disabledUser]);
      expect(
        (await appPool.query<{ org_id: string | null }>("SELECT ludy_meetings.public_page_org('minutes_link', $1) AS org_id", [disabledLink.token])).rows[0]?.org_id,
      ).toBe(orgId);
      const restored = await appPool.query<{ page: unknown }>('SELECT page FROM ludy_meetings.minutes_link_view($1)', [disabledLink.token]);
      expect(restored.rows).toHaveLength(1);
      expect(restored.rows[0]?.page).toMatchObject({ title: 'Họp kiểm tra tài khoản bị vô hiệu hóa', orgName: 'Công ty Chia Sẻ' });
      const afterRestore = await sqlAdmin<{ views: number; first_viewed_at: Date | null }>(
        'SELECT views, first_viewed_at FROM ludy_meetings.minutes_link WHERE org_id = $1 AND id = $2',
        [orgId, disabledLink.linkId],
      );
      expect(afterRestore.rows[0]?.views).toBe(1);
      expect(afterRestore.rows[0]?.first_viewed_at).not.toBeNull();
    } finally {
      await sqlAdmin('UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id = $1', [disabledUser]);
    }
  });

  it('stops serving a link whose creator was stepped down to viewer, and serves it again once they are a member again (#8883)', async () => {
    await setSwitch(true);
    const creator = await upsertIdentity(db, {
      issuer: 'mlink-8883',
      subject: 'demoted-creator',
      email: 'demoted8883@mlink.test',
      name: 'Demoted Creator',
    });
    users.demoted8883 = creator;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [orgId, creator]);
    const meetingId = await published('Họp kiểm tra người tạo bị hạ quyền', 'demoted8883');
    const link = await makeLink(meetingId, 'demoted8883');
    const orgOf = async () =>
      (await appPool.query<{ org_id: string | null }>("SELECT ludy_meetings.public_page_org('minutes_link', $1) AS org_id", [link.token])).rows[0]?.org_id;
    const viewRows = async () => (await appPool.query<{ page: unknown }>('SELECT page FROM ludy_meetings.minutes_link_view($1)', [link.token])).rows;
    const views = async () =>
      (await sqlAdmin<{ views: number }>('SELECT views FROM ludy_meetings.minutes_link WHERE org_id = $1 AND id = $2', [orgId, link.linkId])).rows[0]?.views;
    const setRole = (role: string) => sqlAdmin('UPDATE ludy_kernel.tenant_member SET role = $3 WHERE org_id = $1 AND user_id = $2', [orgId, creator, role]);

    expect(await orgOf()).toBe(orgId);
    // A member, an admin and an owner may make a link, so the link of each keeps serving.
    for (const role of ['admin', 'owner', 'member']) {
      await setRole(role);
      expect(await orgOf(), role).toBe(orgId);
    }
    const servedBefore = await views();

    // Stepped down to viewer: the same nothing as a removed creator, and no view is counted.
    await setRole('viewer');
    expect(await orgOf()).toBeNull();
    expect(await viewRows()).toHaveLength(0);
    expect(await views()).toBe(servedBefore);

    // Made a member again: it opens again, and the view is counted.
    await setRole('member');
    expect(await orgOf()).toBe(orgId);
    const reopened = await viewRows();
    expect(reopened).toHaveLength(1);
    expect(reopened[0]?.page).toMatchObject({ title: 'Họp kiểm tra người tạo bị hạ quyền', orgName: 'Công ty Chia Sẻ' });
    expect(await views()).toBe((servedBefore ?? 0) + 1);
  });

  it('answers an org whose Meetings is not entitled with the same opaque 404 as an unknown token over HTTP, before the definer runs, and counts no view (#5851)', async () => {
    await setSwitch(true);
    const id = await published('Họp kiểm tra cổng của đường dẫn công khai');
    const link = await makeLink(id);
    const registry = { commands: [...kernelCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries] };
    const config = loadConfig({
      DATABASE_URL: adminUrl,
      AUTH_JWT_SECRET: 'test-only-jwt-secret-for-minutes-entitlement-0123456',
      AUTH_ISSUER: 'ludy-auth',
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
      PUBLIC_URL: 'http://localhost:8080/',
    });
    // A runtime per entitlement answer: the runtime keeps an org's entitlements for a minute, and the port given to it is the seam the route's gate (runtime.appEntitled) reads.
    const appFor = (entitled: readonly string[]) =>
      createHttpApp({
        config,
        runtime: new Runtime(db, { manifests: TEST_MANIFESTS, entitlements: async () => entitled }).register(registry),
        store: {} as BlobStore,
        authenticate: createAuthenticator(config, db),
        pool: appPool,
        aiEnabled: false,
      });
    const post = async (app: ReturnType<typeof createHttpApp>, token: string) => {
      const res = await app.request('/api/minutes/view', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
      return { status: res.status, body: await res.text(), headers: ['cache-control', 'referrer-policy', 'x-robots-tag', 'content-type'].map((h) => res.headers.get(h)) };
    };
    const counted = async () => (await sqlAdmin<{ views: number; first_viewed_at: Date | null }>('SELECT views, first_viewed_at FROM ludy_meetings.minutes_link WHERE org_id = $1 AND id = $2', [orgId, link.linkId])).rows[0];
    const unknown = 'u'.repeat(43);

    // Not entitled (the org holds other apps, its own switch and the link are all on): the live link is refused exactly as an unknown token is, and the definer, which counts the open, never ran.
    const unentitled = appFor(['finance', 'social', 'crm']);
    const refusedUnknown = await post(unentitled, unknown);
    expect(refusedUnknown.status).toBe(404);
    expect(JSON.parse(refusedUnknown.body)).toEqual({ code: 'MINUTES_LINK_INVALID', message: 'Liên kết biên bản không hợp lệ, đã bị thu hồi hoặc đã hết hạn' });
    expect(await post(unentitled, link.token)).toEqual(refusedUnknown);
    expect(await post(unentitled, link.token)).toEqual(refusedUnknown);
    expect(await counted()).toEqual({ views: 0, first_viewed_at: null });

    // An org that holds no key at all is refused the same way.
    expect(await post(appFor([]), link.token)).toEqual(refusedUnknown);
    expect(await counted()).toEqual({ views: 0, first_viewed_at: null });

    // Entitled: an unknown token still gets that answer, and the same link now serves its page and counts the open.
    const entitled = appFor(['meetings']);
    expect(await post(entitled, unknown)).toEqual(refusedUnknown);
    const served = await post(entitled, link.token);
    expect(served.status).toBe(200);
    expect(JSON.parse(served.body)).toMatchObject({ title: 'Họp kiểm tra cổng của đường dẫn công khai', orgName: 'Công ty Chia Sẻ' });
    expect((await counted())?.views).toBe(1);

    // `full` holds every app; and a runtime whose entitlement is off again refuses the link again, leaving the count where it was.
    expect((await post(appFor(['full']), link.token)).status).toBe(200);
    expect((await counted())?.views).toBe(2);
    expect(await post(unentitled, link.token)).toEqual(refusedUnknown);
    expect((await counted())?.views).toBe(2);
  });

  it('locks the tenant row FOR UPDATE on switch.set so concurrent toggles audit the committed previous state (#10287)', async () => {
    await setSwitch(false);
    const holder = new pg.Client({ connectionString: adminUrl });
    await holder.connect();
    let pending: Promise<unknown> = Promise.resolve();
    try {
      await holder.query('BEGIN');
      await holder.query('UPDATE ludy_kernel.tenant SET meeting_minutes_link = true WHERE org_id = $1', [orgId]);
      pending = exec('owner', 'meetings.minutes_link.switch.set', { enabled: false });
      let blocked = 0;
      for (let i = 0; i < 100 && blocked < 1; i++) {
        blocked = Number(
          (await sqlAdmin<{ n: string }>("SELECT count(*)::text AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database() AND query ILIKE '%meeting_minutes_link%'")).rows[0]!.n,
        );
        if (blocked < 1) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(blocked).toBeGreaterThanOrEqual(1);
      await holder.query('COMMIT');
      expect(await pending).toEqual({ enabled: false });
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
      await pending.catch(() => undefined);
    }
    const audit = await sqlAdmin<{ detail: Record<string, unknown> }>(
      `SELECT detail FROM ludy_kernel.audit_event
       WHERE org_id = $1 AND command = 'meetings.minutes_link.switch.set' AND outcome = 'ok'
       ORDER BY occurred_at DESC, id DESC LIMIT 1`,
      [orgId],
    );
    expect(audit.rows[0]?.detail).toMatchObject({ enabled: false, previous: true });
  });

  it('locks the meeting before switch/retention checks on create and refuses meetings at or past text_retention_date (#10287)', async () => {
    await setSwitch(true);
    const expired = await published('Họp hết hạn lưu trữ');
    // text_retention_date = VN today is already expired (parity with /api/minutes/view).
    await sqlAdmin(
      `UPDATE ludy_meetings.meeting SET text_retention_date = (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date WHERE org_id = $1 AND id = $2`,
      [orgId, expired],
    );
    expect(await refuses(makeLink(expired))).toBe('MEETING_NOT_FOUND');
    // A reader of an expired meeting also receives 404 without leaking existence.
    await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [orgId, randomUUID(), expired, users.other]);
    expect(await refuses(makeLink(expired, 'other'))).toBe('MEETING_NOT_FOUND');
    await sqlAdmin(
      `UPDATE ludy_meetings.meeting SET text_retention_date = (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 1 WHERE org_id = $1 AND id = $2`,
      [orgId, expired],
    );
    expect(await refuses(makeLink(expired))).toBe('MEETING_NOT_FOUND');
    // NULL text_retention_date means kept until deleted, so link creation succeeds.
    await sqlAdmin(`UPDATE ludy_meetings.meeting SET text_retention_date = NULL WHERE org_id = $1 AND id = $2`, [orgId, expired]);
    expect((await makeLink(expired)).linkId).toMatch(/^[0-9a-f-]{36}$/);

    // Concurrent retention expiry holding the meeting row: create waits on lockMeeting and observes the committed expiry.
    const racing = await published('Họp đang hết hạn đồng thời');
    const holder = new pg.Client({ connectionString: adminUrl });
    await holder.connect();
    let pending: Promise<unknown> = Promise.resolve();
    try {
      await holder.query('BEGIN');
      await holder.query(
        `UPDATE ludy_meetings.meeting SET text_retention_date = (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date WHERE org_id = $1 AND id = $2`,
        [orgId, racing],
      );
      pending = makeLink(racing);
      let blocked = 0;
      for (let i = 0; i < 100 && blocked < 1; i++) {
        blocked = Number(
          (await sqlAdmin<{ n: string }>("SELECT count(*)::text AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database() AND query ILIKE '%ludy_meetings%meeting%'")).rows[0]!.n,
        );
        if (blocked < 1) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(blocked).toBeGreaterThanOrEqual(1);
      await holder.query('COMMIT');
      expect(await refuses(pending)).toBe('MEETING_NOT_FOUND');
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
      await pending.catch(() => undefined);
    }
    const created = await sqlAdmin<{ n: string }>('SELECT count(*)::text AS n FROM ludy_meetings.minutes_link WHERE org_id = $1 AND meeting_id = $2', [orgId, racing]);
    expect(created.rows[0]?.n).toBe('0');
  });

  it('locks the link row FOR UPDATE and scopes meeting_id on revoke (#10287)', async () => {
    await setSwitch(true);
    const mA = await published('Họp thu hồi A');
    const mB = await published('Họp thu hồi B');
    const linkA = await makeLink(mA);
    const linkA2 = await makeLink(mA);

    // Wrong meetingId is rejected and leaves the link live.
    expect(await refuses(exec('rec', 'meetings.minutes_link.revoke', { meetingId: mB, linkId: linkA.linkId }))).toBe('MINUTES_LINK_NOT_FOUND');
    expect(await view(linkA.token)).not.toBeNull();

    // Concurrent revoke holding linkA: revoke waits on FOR UPDATE and skips writing/auditing once the holder commits.
    const holder = new pg.Client({ connectionString: adminUrl });
    await holder.connect();
    let pending: Promise<unknown> = Promise.resolve();
    try {
      await holder.query('BEGIN');
      await holder.query('UPDATE ludy_meetings.minutes_link SET revoked_at = pg_catalog.now(), revoked_by = $3 WHERE org_id = $1 AND id = $2', [orgId, linkA.linkId, users.rec]);
      pending = exec('rec', 'meetings.minutes_link.revoke', { meetingId: mA, linkId: linkA.linkId });
      let blocked = 0;
      for (let i = 0; i < 100 && blocked < 1; i++) {
        blocked = Number(
          (await sqlAdmin<{ n: string }>("SELECT count(*)::text AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database() AND query ILIKE '%ludy_meetings%minutes_link%'")).rows[0]!.n,
        );
        if (blocked < 1) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(blocked).toBeGreaterThanOrEqual(1);
      await holder.query('COMMIT');
      expect(await pending).toEqual({ linkId: linkA.linkId, revoked: true });
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
      await pending.catch(() => undefined);
    }
    const skippedAudit = await sqlAdmin<{ n: string }>(
      `SELECT count(*)::text AS n FROM ludy_kernel.audit_event
       WHERE org_id = $1 AND command = 'meetings.minutes_link.revoke' AND detail->>'linkId' = $2`,
      [orgId, linkA.linkId],
    );
    expect(skippedAudit.rows[0]?.n).toBe('0');

    // Fresh revoke writes and audits once; a repeated revoke is idempotent with no duplicate audit row.
    expect(await exec('rec', 'meetings.minutes_link.revoke', { meetingId: mA, linkId: linkA2.linkId })).toEqual({ linkId: linkA2.linkId, revoked: true });
    expect(await exec('rec', 'meetings.minutes_link.revoke', { meetingId: mA, linkId: linkA2.linkId })).toEqual({ linkId: linkA2.linkId, revoked: true });
    const auditedOnce = await sqlAdmin<{ n: string }>(
      `SELECT count(*)::text AS n FROM ludy_kernel.audit_event
       WHERE org_id = $1 AND command = 'meetings.minutes_link.revoke' AND detail->>'linkId' = $2`,
      [orgId, linkA2.linkId],
    );
    expect(auditedOnce.rows[0]?.n).toBe('1');
  });

  it('emits a sensitive-read audit with meeting target on list and orders live links ahead of >50 newer revoked/expired links (#10287)', async () => {
    await setSwitch(true);
    const mList = await published('Họp ưu tiên liên kết còn hạn');
    const liveOlder = await makeLink(mList);
    const liveNewer = await makeLink(mList);
    await sqlAdmin(
      `UPDATE ludy_meetings.minutes_link SET created_at = pg_catalog.now() - interval '3 days', expires_at = pg_catalog.now() + interval '10 days' WHERE org_id = $1 AND id = $2`,
      [orgId, liveOlder.linkId],
    );
    await sqlAdmin(
      `UPDATE ludy_meetings.minutes_link SET created_at = pg_catalog.now() - interval '2 days', expires_at = pg_catalog.now() + interval '10 days' WHERE org_id = $1 AND id = $2`,
      [orgId, liveNewer.linkId],
    );

    // Seed 52 newer revoked/expired rows so naive created_at DESC LIMIT 50 would starve both live links.
    for (let i = 0; i < 26; i += 1) {
      await sqlAdmin(
        `INSERT INTO ludy_meetings.minutes_link (org_id, meeting_id, token_sha256, created_by, created_at, expires_at)
         VALUES ($1, $2, $3, $4, pg_catalog.now() - interval '2 hours' + ($5::int * interval '1 minute'), pg_catalog.now() - interval '2 hours' + ($5::int * interval '1 minute') + interval '30 seconds')`,
        [orgId, mList, minutesTokenHash(`expired-10287-${mList}-${i}`), users.rec, i],
      );
      await sqlAdmin(
        `INSERT INTO ludy_meetings.minutes_link (org_id, meeting_id, token_sha256, created_by, created_at, expires_at, revoked_at, revoked_by)
         VALUES ($1, $2, $3, $4, pg_catalog.now() - interval '1 hour' + ($5::int * interval '1 minute'), pg_catalog.now() + interval '10 days', pg_catalog.now() - interval '1 hour' + ($5::int * interval '1 minute') + interval '1 second', $4)`,
        [orgId, mList, minutesTokenHash(`revoked-10287-${mList}-${i}`), users.rec, i],
      );
    }

    const listed = await ask<MinutesLinkItems>('rec', 'meetings.minutes_link.list', { meetingId: mList });
    expect(listed.enabled).toBe(true);
    expect(listed.items).toHaveLength(50);
    expect(listed.items[0]).toMatchObject({ id: liveNewer.linkId, state: 'live' });
    expect(listed.items[1]).toMatchObject({ id: liveOlder.linkId, state: 'live' });
    expect(listed.items.slice(2).every((item) => item.state === 'revoked' || item.state === 'expired')).toBe(true);
    for (let i = 2; i + 1 < listed.items.length; i += 1) {
      expect(new Date(listed.items[i]!.createdAt).getTime()).toBeGreaterThanOrEqual(new Date(listed.items[i + 1]!.createdAt).getTime());
    }
    const serialized = JSON.stringify(listed);
    expect(serialized).not.toContain(liveNewer.token);
    expect(serialized).not.toContain(liveOlder.token);

    // Sensitive-read audit row targets meetings.meeting:<meetingId> and never leaks link tokens.
    const audits = await sqlAdmin<{ target_type: string | null; target_id: string | null; outcome: string; detail: Record<string, unknown>; raw: string }>(
      `SELECT target_type, target_id, outcome, detail, audit_event::text AS raw
       FROM ludy_kernel.audit_event
       WHERE org_id = $1 AND command = 'meetings.minutes_link.list' AND target_id = $2
       ORDER BY occurred_at DESC, id DESC`,
      [orgId, mList],
    );
    expect(audits.rows.length).toBeGreaterThanOrEqual(1);
    expect(audits.rows[0]).toMatchObject({
      target_type: 'meetings.meeting',
      target_id: mList,
      outcome: 'ok',
      detail: expect.objectContaining({ read: 'sensitive', stage: 'before_read' }),
    });
    expect(audits.rows[0]?.raw).not.toContain(liveNewer.token);
    expect(audits.rows[0]?.raw).not.toContain(liveOlder.token);
  });

  it('uses a deterministic clock across list, org_list, and create when Date advances ahead of DB now() (#10287)', async () => {
    await setSwitch(true);
    const vnDayOf = (ms: number) => new Date(ms + 7 * 3_600_000).toISOString().slice(0, 10);
    const mClock = await published('Họp đồng hồ xác định');
    const realNow = Date.now();
    const retentionDay = vnDayOf(realNow + 5 * 86_400_000);
    await sqlAdmin(
      `UPDATE ludy_meetings.meeting SET visibility = 'org', text_retention_date = $3::date WHERE org_id = $1 AND id = $2`,
      [orgId, mClock, retentionDay],
    );
    const longLink = await makeLink(mClock);
    const shortLink = await makeLink(mClock);
    // shortLink has a NEWER created_at than longLink, so live-first ordering must demote it once mocked Date passes +2h.
    await sqlAdmin(
      `UPDATE ludy_meetings.minutes_link SET created_at = pg_catalog.now() - interval '10 minutes', expires_at = pg_catalog.now() + interval '20 days' WHERE org_id = $1 AND id = $2`,
      [orgId, longLink.linkId],
    );
    await sqlAdmin(
      `UPDATE ludy_meetings.minutes_link SET created_at = pg_catalog.now() - interval '1 minute', expires_at = pg_catalog.now() + interval '2 hours' WHERE org_id = $1 AND id = $2`,
      [orgId, shortLink.linkId],
    );

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // +3 hours: past shortLink.expires_at (while Postgres pg_catalog.now() is still ~2h before it), before text_retention_date.
      vi.setSystemTime(new Date(realNow + 3 * 3_600_000));
      const listed = await ask<MinutesLinkItems>('rec', 'meetings.minutes_link.list', { meetingId: mClock });
      expect(listed.items.map((item) => ({ id: item.id, state: item.state }))).toEqual([
        { id: longLink.linkId, state: 'live' },
        { id: shortLink.linkId, state: 'expired' },
      ]);
      const orgListed = await ask<OrgMinutesLinkList>('owner', 'meetings.minutes_link.org_list', {});
      expect(orgListed.items.find((item) => item.id === shortLink.linkId)).toBeUndefined();
      expect(orgListed.items.find((item) => item.id === longLink.linkId)).toMatchObject({
        meetingId: mClock,
        meetingTitle: 'Họp đồng hồ xác định',
        canOpenMeeting: true,
      });

      // +6 days: past text_retention_date (still before longLink.expires_at and before DB current_date + 5d).
      vi.setSystemTime(new Date(realNow + 6 * 86_400_000));
      const afterRetention = await ask<OrgMinutesLinkList>('owner', 'meetings.minutes_link.org_list', {});
      expect(afterRetention.items.find((item) => item.id === longLink.linkId)).toMatchObject({
        meetingId: mClock,
        meetingTitle: null,
        canOpenMeeting: false,
        views: null,
        firstViewedAt: null,
      });
      expect(await refuses(makeLink(mClock))).toBe('MEETING_NOT_FOUND');
    } finally {
      vi.useRealTimers();
    }
  });
});
