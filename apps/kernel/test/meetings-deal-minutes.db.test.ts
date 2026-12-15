// SPDX-License-Identifier: AGPL-3.0-only
// The published minutes of the meetings linked to a deal, for the sales coworker's quote lines (#5889) on a real database: only PUBLISHED summary, decisions and item titles (never a draft), only of
// meetings the asker reads (an attendees-only meeting the asker is not a reader of is not a row), none of a meeting past its text date, at most three meetings newest first, no meeting title and no
// owner name, each line cut, and an audit row naming the deal before the read.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { DEAL_MINUTES_DECISIONS_MAX, DEAL_MINUTES_LINE_CHARS, DEAL_MINUTES_MEETINGS_MAX, DEAL_MINUTES_SUMMARY_CHARS, type DealMinutes } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('the published minutes of a deal\'s meetings (#5889)', () => {
  const dbName = `ludy_test_dealmin_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let runtime: Runtime;
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const minutes = (who: string, dealId: string) => runtime.query<DealMinutes>('meetings.deal.minutes_excerpt', { dealId }, { actor: asUser(who), orgId });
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

  async function meeting(opts: { title: string; visibility?: 'attendees' | 'org'; readers?: string[]; startedAt: string; retention?: string }): Promise<string> {
    const id = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, $3, 'vi', $6, '2026-11-10T03:30:00Z', 1800, $4, $5, 'ready', 'told_at_start', $4, now(), '1.0', current_date + 20, ${opts.retention ?? 'current_date + 365'})`,
      [orgId, id, opts.title, users.recorder, opts.visibility ?? 'org', opts.startedAt],
    );
    for (const reader of opts.readers ?? []) await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [orgId, randomUUID(), id, users[reader]]);
    return id;
  }
  const link = (meetingId: string, dealId: string) => sqlAdmin('INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, deal_id, created_by) VALUES ($1, $2, $3, $4)', [orgId, meetingId, dealId, users.recorder]);
  const result = (meetingId: string, stage: 'draft' | 'published', summary: string, decisions: string[]) =>
    sqlAdmin(`INSERT INTO ludy_meetings.meeting_result (org_id, id, meeting_id, summary, decisions, feature, stage, tainted) VALUES ($1, $2, $3, $4, $5::jsonb, 'manual', $6, $7)`, [
      orgId,
      randomUUID(),
      meetingId,
      summary,
      JSON.stringify(decisions),
      stage,
      stage === 'draft',
    ]);
  const item = (meetingId: string, stage: 'draft' | 'published', title: string, owner = 'An', flags: string[] = []) =>
    sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, when_parsed, transcript_seconds, stage, status, flags, tainted)
       VALUES ($1, $2, $3, $4, $5, NULL, 'Thu sau', '2026-11-27', 60, $6, 'suggested', $8::jsonb, $7)`,
      [orgId, randomUUID(), meetingId, title, owner, stage, stage === 'draft', JSON.stringify(flags)],
    );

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
    const appPool = createPool({ connectionString: url.toString(), max: 4 });
    pools.push(appPool);
    runtime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries] });
    for (const key of ['owner', 'recorder', 'reader', 'outsider']) users[key] = await upsertIdentity(createDb(appPool), { issuer: 'dealmin', subject: key, email: `${key}@dealmin.test`, name: key });
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Hoa Mai')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member')`, [orgId, users.recorder, users.reader, users.outsider]);
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('gives the published summary, decisions and item titles only: no draft, no meeting title, no owner name', async () => {
    const deal = randomUUID();
    const m = await meeting({ title: 'TIEUDE-BI-MAT', startedAt: '2026-11-10T03:00:00Z' });
    await link(m, deal);
    await result(m, 'draft', 'DRAFT-SUMMARY', ['DRAFT-DECISION']);
    await result(m, 'published', 'Khách chốt đơn bộ quà Tết', ['Chốt 20 bộ', 'Giao trước 20 tháng 1']);
    await item(m, 'draft', 'DRAFT-ITEM');
    await item(m, 'published', 'Gửi báo giá trong tuần', 'TEN-NGUOI-PHU-TRACH');
    const got = await minutes('recorder', deal);
    expect(got.lines).toEqual([
      { kind: 'summary', text: 'Khách chốt đơn bộ quà Tết' },
      { kind: 'decision', text: 'Chốt 20 bộ' },
      { kind: 'decision', text: 'Giao trước 20 tháng 1' },
      { kind: 'item', text: 'Gửi báo giá trong tuần' },
    ]);
    const all = JSON.stringify(got);
    for (const secret of ['DRAFT', 'TIEUDE-BI-MAT', 'TEN-NGUOI-PHU-TRACH']) expect(all).not.toContain(secret);
  });

  it('leaves out an item whose title carries a contact (flag contact_in_title) but keeps one that was only asked aloud', async () => {
    const deal = randomUUID();
    const m = await meeting({ title: 'Họp', startedAt: '2026-11-13T03:00:00Z' });
    await link(m, deal);
    await item(m, 'published', 'Gọi 0912345678 chốt đơn', 'An', ['contact_in_title']);
    await item(m, 'published', 'Gửi báo giá bộ quà', 'An', ['asked_aloud']);
    await item(m, 'published', 'Chuẩn bị mẫu', 'An', ['asked_aloud', 'contact_in_title']);
    // Written before a rule change: the stored flag is empty, the rule of today still leaves the title out (#8989).
    await item(m, 'published', 'Gửi mail cho ceo@acme.example', 'An', []);
    await item(m, 'published', 'Xem 0987654321 hôm nay', 'An', ['asked_aloud']);
    const got = await minutes('recorder', deal);
    expect(got.lines).toEqual([{ kind: 'item', text: 'Gửi báo giá bộ quà' }]);
    expect(JSON.stringify(got)).not.toContain('0912345678');
    expect(JSON.stringify(got)).not.toContain('ceo@acme.example');
    expect(JSON.stringify(got)).not.toContain('0987654321');
  });

  it('leaves out an attendees-only meeting the asker is not a reader of, and gives it to a reader', async () => {
    const deal = randomUUID();
    const m = await meeting({ title: 'Riêng', visibility: 'attendees', readers: ['reader'], startedAt: '2026-11-11T03:00:00Z' });
    await link(m, deal);
    await result(m, 'published', 'Chỉ người tham dự đọc', []);
    expect((await minutes('outsider', deal)).lines).toEqual([]);
    expect((await minutes('reader', deal)).lines).toEqual([{ kind: 'summary', text: 'Chỉ người tham dự đọc' }]);
  });

  it('leaves out a meeting past its text date and a deal with no meeting', async () => {
    const deal = randomUUID();
    const m = await meeting({ title: 'Hết hạn', startedAt: '2026-11-12T03:00:00Z', retention: 'current_date - 1' });
    await link(m, deal);
    await result(m, 'published', 'Đã quá hạn giữ chữ', []);
    expect((await minutes('recorder', deal)).lines).toEqual([]);
    expect((await minutes('recorder', randomUUID())).lines).toEqual([]);
  });

  it('takes the newest meetings only, newest first, and cuts each line', async () => {
    const deal = randomUUID();
    // One link per meeting per deal kind (a deal link is unique per meeting), so the deal has several meetings through several links.
    for (let day = 1; day <= DEAL_MINUTES_MEETINGS_MAX + 1; day += 1) {
      const m = await meeting({ title: `Họp ${day}`, startedAt: `2026-10-0${day}T03:00:00Z` });
      await link(m, deal);
      await result(m, 'published', day === 1 ? 'x'.repeat(DEAL_MINUTES_SUMMARY_CHARS + 50) : `Tóm tắt ngày ${day}`, Array.from({ length: DEAL_MINUTES_DECISIONS_MAX + 2 }, (_, i) => (i === 0 ? 'y'.repeat(DEAL_MINUTES_LINE_CHARS + 50) : `Quyết định ${i}`)));
    }
    const got = await minutes('recorder', deal);
    const summaries = got.lines.filter((l) => l.kind === 'summary').map((l) => l.text);
    expect(summaries).toEqual(['Tóm tắt ngày 4', 'Tóm tắt ngày 3', 'Tóm tắt ngày 2']);
    expect(got.lines.filter((l) => l.kind === 'decision')).toHaveLength(DEAL_MINUTES_MEETINGS_MAX * DEAL_MINUTES_DECISIONS_MAX);
    expect(Math.max(...got.lines.map((l) => Array.from(l.text).length))).toBeLessThanOrEqual(DEAL_MINUTES_SUMMARY_CHARS);
    expect(got.lines.filter((l) => l.kind === 'decision').every((l) => Array.from(l.text).length <= DEAL_MINUTES_LINE_CHARS)).toBe(true);
  });

  it('leaves an audit row naming the deal', async () => {
    const deal = randomUUID();
    await minutes('recorder', deal);
    const audit = await sqlAdmin<{ n: string }>(`SELECT count(*)::text AS n FROM ludy_kernel.audit_event WHERE org_id = $1 AND audit_event::text LIKE '%meetings.deal.minutes_excerpt%' AND audit_event::text LIKE $2`, [orgId, `%${deal}%`]);
    expect(Number(audit.rows[0]?.n)).toBeGreaterThanOrEqual(1);
  });
});
