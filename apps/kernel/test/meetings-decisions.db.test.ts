// SPDX-License-Identifier: AGPL-3.0-only
// The decision register (Meetings #6257, slice 1) on a real database: the decisions of the PUBLISHED minutes the caller reads, newest meeting first, read at the time of the question under the caller's own row
// security. An attendees-only meeting the caller does not read is not a row (and not in a series count), another organization's decisions are never there, the recorder's draft is never shown, a redacted
// line shows its mark, and a deleted meeting or one past its text date is gone with no code of its own. Nothing is stored: the tests change the minutes and read again.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { Deal, DecisionAskLines, DecisionRegister } from '@ludy/kernel-contract';
import { DomainError, Runtime, defineQuery } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const DAY_MS = 86_400_000;
const VN_MS = 7 * 3_600_000;

// The Vietnam calendar day `offset` days from now, and the instant 09:00 of it.
const vnDay = (offset: number): string => new Date(Date.now() + VN_MS + offset * DAY_MS).toISOString().slice(0, 10);
const vnInstant = (day: string): string => new Date(Date.parse(`${day}T00:00:00Z`) - VN_MS + 9 * 3_600_000).toISOString();

suite('the decision register (#6257)', () => {
  const dbName = `ludy_test_decisions_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let otherOrgId = '';
  let runtime: Runtime;
  let runtimeWithModules: Runtime;
  let appDb: ReturnType<typeof createDb>;
  let auditKey: Buffer;
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const list = (who: string, input: Record<string, unknown> = {}, org = orgId) => runtime.query<DecisionRegister>('meetings.decisions.list', input, { actor: asUser(who), orgId: org });
  const listWithModules = (who: string, input: Record<string, unknown> = {}, org = orgId) =>
    runtimeWithModules.query<DecisionRegister>('meetings.decisions.list', input, { actor: asUser(who), orgId: org });
  const askLinesWithModules = (who: string, input: Record<string, unknown>, org = orgId) =>
    runtimeWithModules.query<DecisionAskLines>('meetings.decisions.ask_lines', input, { actor: asUser(who), orgId: org });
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
  const texts = (r: DecisionRegister): string[] => r.rows.map((row) => row.text);

  // A meeting recorded by `rec`, held at 09:00 in Vietnam `daysAgo` days ago, readable by `readers` when it is attendees-only, with the decisions of its published minutes (and a draft's, when asked).
  async function meeting(
    over: { daysAgo?: number; visibility?: 'attendees' | 'org'; readers?: string[]; title?: string; seriesId?: string | null; decisions?: unknown[]; draft?: unknown[]; org?: string; recorder?: string } = {},
  ): Promise<string> {
    const id = randomUUID();
    const org = over.org ?? orgId;
    const recorder = over.recorder ?? 'rec';
    const held = vnInstant(vnDay(-(over.daysAgo ?? 1)));
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date, series_id)
       VALUES ($1, $2, $5, 'vi', $4::timestamptz, $4::timestamptz + interval '1 hour', 3600, $3, $6, 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365, $7)`,
      [org, id, users[recorder], held, over.title ?? `Họp ${id.slice(0, 4)}`, over.visibility ?? 'org', over.seriesId ?? null],
    );
    for (const who of over.readers ?? []) await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [org, randomUUID(), id, users[who]]);
    if (over.decisions !== undefined) await result(id, 'published', over.decisions, org);
    if (over.draft !== undefined) await result(id, 'draft', over.draft, org);
    return id;
  }
  async function result(meetingId: string, stage: 'draft' | 'published', decisions: unknown[], org = orgId): Promise<void> {
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_result (org_id, id, meeting_id, summary, decisions, feature, stage, tainted) VALUES ($1, $2, $3, 'Tóm tắt', $4::jsonb, 'manual', $5, false)`,
      [org, randomUUID(), meetingId, JSON.stringify(decisions), stage],
    );
  }
  async function link(meetingId: string, column: 'deal_id' | 'project_id', targetId: string): Promise<void> {
    await sqlAdmin(`INSERT INTO ludy_meetings.meeting_link (org_id, id, meeting_id, ${column}, created_by) VALUES ($1, $2, $3, $4, $5)`, [orgId, randomUUID(), meetingId, targetId, users.rec]);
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
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    const appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    pools.push(appPool);
    appDb = createDb(appPool);
    const registry = { commands: [...kernelCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries] };
    // The key a sensitive read is hashed under: without it the audit row holds no hash of the input.
    auditKey = randomBytes(32);
    runtime = new Runtime(appDb, { manifests: TEST_MANIFESTS, readAuditKey: auditKey }).register(registry);
    runtimeWithModules = new Runtime(appDb, { manifests: TEST_MANIFESTS, readAuditKey: auditKey }).register({
      commands: [...kernelCommands, ...crmCommands, ...meetingsCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...meetingsQueries, ...projectsQueries],
    });
    for (const key of ['owner', 'rec', 'lan', 'other', 'out']) users[key] = await upsertIdentity(createDb(appPool), { issuer: 'dec', subject: key, email: `${key}@dec.test`, name: key });
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Sổ Quyết Định')).orgId;
    otherOrgId = (await createOrg(runtime, asUser('out'), 'Công ty Khác')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member')`, [orgId, users.rec, users.lan, users.other]);
    // `rec` also records in the other organization's name for the cross-organization case: a member of it.
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [otherOrgId, users.rec]);
  }, 300_000);

  beforeEach(async () => {
    await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE org_id = ANY($1::uuid[])', [[orgId, otherOrgId]]);
  });

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('lists the decisions of the published minutes, newest meeting first and in the order of the minutes, with the meeting, its day and its place', async () => {
    const older = await meeting({ daysAgo: 5, title: 'Họp cũ', decisions: ['Chọn nhà cung cấp A', 'Dừng chạy quảng cáo'] });
    const newer = await meeting({ daysAgo: 1, title: 'Họp mới', decisions: ['Tăng giá 5%'] });
    const r = await list('lan');
    expect(texts(r)).toEqual(['Tăng giá 5%', 'Chọn nhà cung cấp A', 'Dừng chạy quảng cáo']);
    expect(r.rows[0]).toMatchObject({ meetingId: newer, meetingTitle: 'Họp mới', heldOn: vnDay(-1), position: 1, seriesId: null });
    expect(r.rows[1]).toMatchObject({ meetingId: older, heldOn: vnDay(-5), position: 1 });
    expect(r.rows[2]).toMatchObject({ meetingId: older, position: 2 });
    expect(r.hasMore).toBe(false);
  });

  it('never shows the recorder\'s draft, whatever the recorder can read, and nothing of a meeting with no published decisions', async () => {
    await meeting({ title: 'Đã công bố', decisions: ['Quyết định đã công bố'], draft: ['Quyết định nháp chưa công bố'] });
    await meeting({ title: 'Chỉ có bản nháp', draft: ['Chỉ ở bản nháp'] });
    await meeting({ title: 'Không có quyết định', decisions: [] });
    for (const who of ['rec', 'owner', 'lan']) expect(texts(await list(who))).toEqual(['Quyết định đã công bố']);
  });

  it('shows an attendees-only meeting only to its recorder and readers, and counts it for no one else (not even in a series)', async () => {
    const series = randomUUID();
    await meeting({ daysAgo: 3, visibility: 'org', title: 'Họp tuần của cả công ty', seriesId: series, decisions: ['Quyết định mở cho cả công ty'] });
    await meeting({ daysAgo: 2, visibility: 'attendees', readers: ['lan'], title: 'Họp riêng ban giám đốc', seriesId: randomUUID(), decisions: ['Quyết định riêng của ban giám đốc'] });
    expect(texts(await list('rec'))).toEqual(['Quyết định riêng của ban giám đốc', 'Quyết định mở cho cả công ty']);
    expect(texts(await list('lan'))).toEqual(['Quyết định riêng của ban giám đốc', 'Quyết định mở cho cả công ty']);
    for (const who of ['other', 'owner']) {
      const r = await list(who);
      expect(texts(r)).toEqual(['Quyết định mở cho cả công ty']);
      // The private meeting's series and its title are not offered either.
      expect(r.series).toEqual([{ seriesId: series, title: 'Họp tuần của cả công ty', meetings: 1 }]);
      expect(JSON.stringify(r)).not.toContain('ban giám đốc');
    }
  });

  it('never shows another organization\'s decisions, and a series of another organization matches nothing', async () => {
    const foreignSeries = randomUUID();
    await meeting({ org: otherOrgId, recorder: 'out', seriesId: foreignSeries, title: 'Họp của công ty khác', decisions: ['Quyết định của công ty khác'] });
    await meeting({ title: 'Họp của chúng ta', decisions: ['Quyết định của chúng ta'] });
    // The same person, a member of both, sees each organization's decisions only in that organization.
    expect(texts(await list('rec'))).toEqual(['Quyết định của chúng ta']);
    expect(texts(await list('rec', {}, otherOrgId))).toEqual(['Quyết định của công ty khác']);
    expect((await list('lan', { seriesId: foreignSeries })).rows).toEqual([]);
    expect(JSON.stringify(await list('lan'))).not.toContain('khác');
  });

  it('filters by series, by a linked deal, by a linked project and by the days the meeting was held', async () => {
    const series = randomUUID();
    const deal = randomUUID();
    const project = randomUUID();
    const a = await meeting({ daysAgo: 10, title: 'Họp A', seriesId: series, decisions: ['Quyết định A'] });
    const b = await meeting({ daysAgo: 6, title: 'Họp B', seriesId: series, decisions: ['Quyết định B'] });
    const c = await meeting({ daysAgo: 2, title: 'Họp C', decisions: ['Quyết định C'] });
    await link(a, 'deal_id', deal);
    await link(c, 'project_id', project);
    expect(texts(await list('lan', { seriesId: series }))).toEqual(['Quyết định B', 'Quyết định A']);
    expect(texts(await list('lan', { dealId: deal }))).toEqual(['Quyết định A']);
    expect(texts(await list('lan', { projectId: project }))).toEqual(['Quyết định C']);
    expect(texts(await list('lan', { from: vnDay(-6), to: vnDay(-2) }))).toEqual(['Quyết định C', 'Quyết định B']);
    expect(texts(await list('lan', { from: vnDay(-6) }))).toEqual(['Quyết định C', 'Quyết định B']);
    expect(texts(await list('lan', { to: vnDay(-6) }))).toEqual(['Quyết định B', 'Quyết định A']);
    expect(texts(await list('lan', { seriesId: series, dealId: deal, from: vnDay(-10), to: vnDay(-10) }))).toEqual(['Quyết định A']);
    // The filters a person can choose: the series and the linked deals and projects of the meetings they read.
    const r = await list('lan');
    expect(r.series).toEqual([{ seriesId: series, title: 'Họp B', meetings: 2 }]);
    expect(r.deals).toEqual([deal]);
    expect(r.projects).toEqual([project]);
    expect(b).toBeTruthy();
  });

  it('shows a link only to the readers of its meeting: no deal or project of an attendees-only meeting is offered to another member', async () => {
    const deal = randomUUID();
    const m = await meeting({ visibility: 'attendees', readers: ['lan'], decisions: ['Quyết định riêng'] });
    await link(m, 'deal_id', deal);
    expect((await list('lan')).deals).toEqual([deal]);
    expect((await list('other')).deals).toEqual([]);
    expect((await list('other', { dealId: deal })).rows).toEqual([]);
  });

  it('finds words with or without Vietnamese marks and in any case, needs every word, and reads no typed character as a pattern', async () => {
    await meeting({ daysAgo: 4, decisions: ['Chiết khấu 10% cho khách cũ', 'Giá trị_tối thiểu là 5 triệu'] });
    await meeting({ daysAgo: 3, decisions: ['Chiết khấu bậc thang cho đại lý'] });
    expect(texts(await list('lan', { q: 'chiet khau' }))).toEqual(['Chiết khấu bậc thang cho đại lý', 'Chiết khấu 10% cho khách cũ']);
    expect(texts(await list('lan', { q: 'CHIẾT KHẤU đại' }))).toEqual(['Chiết khấu bậc thang cho đại lý']);
    expect(texts(await list('lan', { q: 'chiet khau dai ly khach' }))).toEqual([]);
    // `%` and `_` are not patterns: a word is folded as search folds it (every run of other characters is a space), so "10%" is the word 10 and "trị_tối" the two words trị tối.
    expect(texts(await list('lan', { q: '10%' }))).toEqual(['Chiết khấu 10% cho khách cũ']);
    expect(texts(await list('lan', { q: 'tri_toi' }))).toEqual(['Giá trị_tối thiểu là 5 triệu']);
    // A word that folds to nothing is no filter (never a match of everything by accident, never a hidden one).
    expect(texts(await list('lan', { q: '%' }))).toHaveLength(3);
    expect(texts(await list('lan', { q: '_' }))).toHaveLength(3);
    expect(texts(await list('lan', { q: '- 10%' }))).toEqual(['Chiết khấu 10% cho khách cũ']);
    // Spaces only is no filter.
    expect((await list('lan', { q: '   ' })).rows).toHaveLength(3);
  });

  it('pages the list: a page, whether there is a next one, the next page, and an offset beyond the cap is refused', async () => {
    await meeting({ daysAgo: 3, decisions: ['Một', 'Hai', 'Ba'] });
    await meeting({ daysAgo: 1, decisions: ['Bốn', 'Năm'] });
    const first = await list('lan', { limit: 2 });
    expect(texts(first)).toEqual(['Bốn', 'Năm']);
    expect(first.hasMore).toBe(true);
    const second = await list('lan', { limit: 2, offset: 2 });
    expect(texts(second)).toEqual(['Một', 'Hai']);
    expect(second.hasMore).toBe(true);
    const third = await list('lan', { limit: 2, offset: 4 });
    expect(texts(third)).toEqual(['Ba']);
    expect(third.hasMore).toBe(false);
    expect(await refuses(list('lan', { offset: 1001 }))).not.toBeNull();
    expect(await refuses(list('lan', { limit: 51 }))).not.toBeNull();
    expect(await refuses(list('lan', { from: vnDay(-1), to: vnDay(-3) }))).not.toBeNull();
    // A day that is not on the calendar is refused as input, not as a database error.
    expect(await refuses(list('lan', { from: '2026-02-31' }))).toBe('VALIDATION');
    // The last reachable page never says there is a next one.
    expect((await list('lan', { limit: 50, offset: 1000 })).hasMore).toBe(false);
  });

  it('leaves an audit row for the read that holds no word typed', async () => {
    await meeting({ decisions: ['Quyết định có từ khóa riêng'] });
    await list('lan', { q: 'tukhoa-rieng-qqzz' });
    await list('lan', { q: 'tukhoa-khac-wwxx' });
    const rows = (await sqlAdmin<{ row: string; input_sha256: string }>(`SELECT row_to_json(a)::text AS row, a.input_sha256 FROM ludy_kernel.audit_event a WHERE a.org_id = $1 AND a.command = 'meetings.decisions.list'`, [orgId])).rows;
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(r.row).not.toContain('qqzz');
      expect(r.row).not.toContain('wwxx');
      // What the row holds of the input is a hash, and two different questions leave two different hashes (#7574).
      expect(r.input_sha256).toMatch(/^h1:[0-9a-f]{64}$/);
    }
    expect(new Set(rows.map((r) => r.input_sha256)).size).toBeGreaterThanOrEqual(2);
  });

  it('skips a blank line, and shows a redacted line with its mark exactly as it is stored', async () => {
    // (The table keeps every line a string, so a blank one is the only line with no decision in it.)
    const m = await meeting({ decisions: ['   ', 'Quyết định thật'] });
    expect(texts(await list('lan'))).toEqual(['Quyết định thật']);
    // A person's erasure rewrites the line in place; the register shows what is there, never the original.
    await sqlAdmin(`UPDATE ludy_meetings.meeting_result SET decisions = '["Giao hàng cho [đã che] vào thứ Sáu"]'::jsonb WHERE org_id = $1 AND meeting_id = $2 AND stage = 'published'`, [orgId, m]);
    expect(texts(await list('lan'))).toEqual(['Giao hàng cho [đã che] vào thứ Sáu']);
  });

  it('drops the rows of a meeting that is deleted and of one past its text date, with nothing else done', async () => {
    const gone = await meeting({ daysAgo: 3, title: 'Họp sẽ xóa', decisions: ['Quyết định của họp sẽ xóa'] });
    const old = await meeting({ daysAgo: 2, title: 'Họp quá hạn', decisions: ['Quyết định của họp quá hạn'] });
    await meeting({ daysAgo: 1, title: 'Họp còn', decisions: ['Quyết định của họp còn'] });
    expect(texts(await list('lan'))).toHaveLength(3);
    await runtime.execute('meetings.meeting.delete', { meetingId: gone }, { actor: asUser('rec'), orgId });
    expect(texts(await list('lan'))).toEqual(['Quyết định của họp còn', 'Quyết định của họp quá hạn']);
    // Past its text date the meeting is gone for every reader, though the nightly purge has not run.
    await sqlAdmin(`UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 1 WHERE org_id = $1 AND id = $2`, [orgId, old]);
    expect(texts(await list('lan'))).toEqual(['Quyết định của họp còn']);
  });

  it('writes nothing: the read leaves the minutes, the results and the meeting table as they were', async () => {
    const m = await meeting({ decisions: ['Quyết định bất biến'] });
    const snapshot = async () => (await sqlAdmin<{ s: string }>(`SELECT pg_catalog.md5(string_agg(r::text, '|' ORDER BY r.id)) AS s FROM ludy_meetings.meeting_result r WHERE r.org_id = $1`, [orgId])).rows[0]!.s;
    const before = await snapshot();
    await list('lan');
    await list('rec', { q: 'bat bien' });
    expect(await snapshot()).toBe(before);
    expect(m).toBeTruthy();
  });

  it('batch-resolves dealOptions and projectOptions under caller RLS and omits missing, private, or off-module targets (#6566)', async () => {
    const partyId = (
      await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, 'Công ty Minh Anh', 'organization') RETURNING id`,
        [orgId],
      )
    ).rows[0]!.id;
    await runtimeWithModules.execute('crm.pipeline.setup', {}, { actor: asUser('rec'), orgId });
    const olderDeal = (
      await runtimeWithModules.execute<Deal>(
        'crm.deal.create',
        { partyId, title: 'Gói A', amount: '1000000', expectedClose: '2026-12-31' },
        { actor: asUser('rec'), orgId },
      )
    ).id;
    const newerDeal = (
      await runtimeWithModules.execute<Deal>(
        'crm.deal.create',
        { partyId, title: 'Gói B', amount: '2000000', expectedClose: '2026-12-31' },
        { actor: asUser('rec'), orgId },
      )
    ).id;
    const missingDeal = randomUUID();

    const publicProject = (
      await runtimeWithModules.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Dự án Chung', visibility: 'org' },
        { actor: asUser('rec'), orgId },
      )
    ).projectId;
    const privateProject = (
      await runtimeWithModules.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Dự án Kín', visibility: 'private' },
        { actor: asUser('rec'), orgId },
      )
    ).projectId;

    const mOld = await meeting({ daysAgo: 5, decisions: ['Quyết định 1'] });
    const mMid = await meeting({ daysAgo: 3, decisions: ['Quyết định 2'] });
    const mNew = await meeting({ daysAgo: 1, decisions: ['Quyết định 3'] });
    await link(mOld, 'deal_id', olderDeal);
    await link(mMid, 'deal_id', missingDeal);
    await link(mNew, 'deal_id', newerDeal);
    await link(mOld, 'project_id', publicProject);
    await link(mNew, 'project_id', privateProject);

    const recList = await runtimeWithModules.query<DecisionRegister>('meetings.decisions.list', {}, { actor: asUser('rec'), orgId });
    // The ids are the ones that resolved (#7571): the missing deal is named by nobody and takes no place.
    expect(recList.deals).toEqual([newerDeal, olderDeal]);
    expect(recList.dealOptions).toEqual([
      { id: newerDeal, name: 'Gói B (Công ty Minh Anh)' },
      { id: olderDeal, name: 'Gói A (Công ty Minh Anh)' },
    ]);
    expect(recList.projects).toEqual([privateProject, publicProject]);
    expect(recList.projectOptions).toEqual([
      { id: privateProject, name: 'Dự án Kín' },
      { id: publicProject, name: 'Dự án Chung' },
    ]);

    // A member who is not in the private project sees only the org-visible project in projectOptions.
    const lanList = await runtimeWithModules.query<DecisionRegister>('meetings.decisions.list', {}, { actor: asUser('lan'), orgId });
    expect(lanList.projectOptions).toEqual([{ id: publicProject, name: 'Dự án Chung' }]);
    expect(JSON.stringify(lanList.projectOptions)).not.toContain('Dự án Kín');

    // Without CRM/Projects installed, options are cleanly empty while raw link ids remain intact.
    const noModules = await list('rec');
    expect(noModules.deals).toEqual([newerDeal, missingDeal, olderDeal]);
    expect(noModules.dealOptions).toEqual([]);
    expect(noModules.projectOptions).toEqual([]);
  });
  // #7574: an attendees-only meeting reached through a deal or a project is still only for its real readers.
  it('lists a decision of an attendees-only meeting through a deal or a project only for its recorder and its readers (#7574)', async () => {
    const deal = randomUUID();
    const project = randomUUID();
    const m = await meeting({ visibility: 'attendees', readers: ['lan'], decisions: ['Quyết định kín tìm qua liên kết'] });
    await link(m, 'deal_id', deal);
    await link(m, 'project_id', project);
    for (const scope of [{ dealId: deal }, { projectId: project }]) {
      expect(texts(await list('lan', scope))).toEqual(['Quyết định kín tìm qua liên kết']);
      expect(texts(await list('rec', scope))).toEqual(['Quyết định kín tìm qua liên kết']);
      expect(texts(await list('other', scope))).toEqual([]);
    }
  });

  // #7574: the recorder's real delete takes the decisions out of the register with the meeting.
  it('drops the decisions of a meeting the recorder deletes with the real command (#7574)', async () => {
    const m = await meeting({ decisions: ['Quyết định sẽ mất cùng cuộc họp'] });
    expect(texts(await list('lan'))).toEqual(['Quyết định sẽ mất cùng cuộc họp']);
    await runtime.execute('meetings.meeting.delete', { meetingId: m }, { actor: asUser('rec'), orgId });
    expect(texts(await list('lan'))).toEqual([]);
  });

  // #7571: the filter list names the newest 30 series, but a card of an older one still shows its series.
  it('names the series of every card on the page, also one past the newest 30 series (#7571)', async () => {
    const seriesIds = Array.from({ length: 31 }, () => randomUUID());
    for (let i = 0; i < 31; i += 1) await meeting({ daysAgo: 60 - i, title: `Chuỗi số ${i}`, seriesId: seriesIds[i] as string, decisions: [`Quyết định của chuỗi ${i}`] });
    const all = await list('lan', { limit: 50 });
    expect(all.rows).toHaveLength(31);
    expect(all.series).toHaveLength(30);
    expect(all.series.map((s) => s.seriesId)).not.toContain(seriesIds[0]);
    expect(all.rowSeries).toEqual([{ seriesId: seriesIds[0], title: 'Chuỗi số 0', meetings: 1 }]);
    // A page of the newest rows needs no extra name.
    expect((await list('lan', { limit: 5 })).rowSeries).toBeUndefined();
  });

  // #7571: a deal the caller cannot read must not take one of the 10 places from one they can.
  it('keeps the first 10 linked deals the caller can read after naming them, so unreadable ones take no place (#7571)', async () => {
    const partyId = (await sqlAdmin<{ id: string }>(`INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, 'Công ty Hạn Mười', 'organization') RETURNING id`, [orgId])).rows[0]!.id;
    await runtimeWithModules.execute('crm.pipeline.setup', {}, { actor: asUser('rec'), orgId }).catch(() => undefined);
    const readable = (await runtimeWithModules.execute<Deal>('crm.deal.create', { partyId, title: 'Gói đọc được', amount: '1000000', expectedClose: '2026-12-31' }, { actor: asUser('rec'), orgId })).id;
    const oldest = await meeting({ daysAgo: 40, decisions: ['Quyết định của họp cũ nhất'] });
    await link(oldest, 'deal_id', readable);
    // The 11 newest meetings are linked to deals that do not exist for anyone.
    for (let i = 0; i < 11; i += 1) {
      const m = await meeting({ daysAgo: 12 - i, decisions: [`Quyết định số ${i}`] });
      await link(m, 'deal_id', randomUUID());
    }
    const out = await runtimeWithModules.query<DecisionRegister>('meetings.decisions.list', {}, { actor: asUser('rec'), orgId });
    expect(out.dealOptions).toEqual([{ id: readable, name: 'Gói đọc được (Công ty Hạn Mười)' }]);
    expect(out.deals).toEqual([readable]);
  });

  // #7574: LINKS_READ (50) is tied by hand to the .max(50) of crm.deal.titles and projects.project.titles; if either side drifts, the names fall back to nothing and this fails loudly.
  it('names the readable deals and projects among the 50 newest links, so the read size and the titles queries cannot drift apart (#7574)', async () => {
    const partyId = (await sqlAdmin<{ id: string }>(`INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, 'Công ty Năm Mươi', 'organization') RETURNING id`, [orgId])).rows[0]!.id;
    await runtimeWithModules.execute('crm.pipeline.setup', {}, { actor: asUser('rec'), orgId }).catch(() => undefined);
    const realDeals: string[] = [];
    const realProjects: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      realDeals.push((await runtimeWithModules.execute<Deal>('crm.deal.create', { partyId, title: `Gói số ${i}`, amount: '1000000', expectedClose: '2026-12-31' }, { actor: asUser('rec'), orgId })).id);
      realProjects.push((await runtimeWithModules.execute<{ projectId: string }>('projects.project.create', { name: `Dự án số ${i}`, visibility: 'org' }, { actor: asUser('rec'), orgId })).projectId);
    }
    // 50 meetings, each linked to one deal and one project: the 12 real ones sit on the oldest meetings, 38 ids nobody can read on the newest.
    for (let i = 0; i < 50; i += 1) {
      const m = await meeting({ daysAgo: 60 - i, decisions: [`Quyết định liên kết ${i}`] });
      await link(m, 'deal_id', i < 12 ? (realDeals[i] as string) : randomUUID());
      await link(m, 'project_id', i < 12 ? (realProjects[i] as string) : randomUUID());
    }
    const out = await runtimeWithModules.query<DecisionRegister>('meetings.decisions.list', {}, { actor: asUser('rec'), orgId });
    expect(out.dealOptions).toHaveLength(10);
    expect(out.deals).toHaveLength(10);
    expect(out.projectOptions).toHaveLength(10);
    expect(out.projects).toHaveLength(10);
    // The newest 10 readable ones, by their meeting: the oldest two of the 12 are left out.
    expect(out.dealOptions.map((d) => d.id)).toEqual(realDeals.slice(2).reverse());
    expect(out.projectOptions.map((p) => p.id)).toEqual(realProjects.slice(2).reverse());
  });

  // #7574: a series is named by the newest meeting the caller can read, never by one they cannot.
  it('names a series past the newest 30 by its newest readable meeting when the newest of it is attendees-only (#7574)', async () => {
    const seriesIds = Array.from({ length: 31 }, () => randomUUID());
    // The oldest series holds an older readable meeting and the newest meeting of all, an attendees-only one nobody but its recorder reads.
    await meeting({ daysAgo: 80, title: 'Họp cũ đọc được', seriesId: seriesIds[0] as string, decisions: ['Quyết định đọc được'] });
    await meeting({ daysAgo: 1, title: 'Họp mới chỉ người dự', seriesId: seriesIds[0] as string, visibility: 'attendees', decisions: ['Quyết định kín'] });
    for (let i = 1; i < 31; i += 1) await meeting({ daysAgo: 60 - i, title: `Chuỗi số ${i}`, seriesId: seriesIds[i] as string, decisions: [`Quyết định của chuỗi ${i}`] });
    const asOther = await list('other', { limit: 50 });
    expect(asOther.rows).toHaveLength(31);
    expect(asOther.series.map((s) => s.seriesId)).not.toContain(seriesIds[0]);
    expect(asOther.rowSeries).toEqual([{ seriesId: seriesIds[0], title: 'Họp cũ đọc được', meetings: 1 }]);
    expect(JSON.stringify(asOther)).not.toContain('Họp mới chỉ người dự');
    // Its recorder reads the hidden meeting, so for them this series is the newest one and is listed; the oldest other series takes its place in rowSeries.
    const asRecorder = await list('rec', { limit: 50 });
    expect(asRecorder.series.map((s) => s.seriesId)).toContain(seriesIds[0]);
    expect(asRecorder.rowSeries).toEqual([{ seriesId: seriesIds[1], title: 'Chuỗi số 1', meetings: 1 }]);
  });

  it('uses the first 8 different words of a search and ignores the ninth (#7571)', async () => {
    await meeting({ decisions: ['một hai ba bốn năm sáu bảy tám chín mười quyết định'] });
    expect(texts(await list('lan', { q: 'một hai ba bốn năm sáu bảy tám zzkhongcoo' }))).toEqual(['một hai ba bốn năm sáu bảy tám chín mười quyết định']);
    // The eighth word still counts: a text without it does not match.
    expect(texts(await list('lan', { q: 'một hai ba bốn năm sáu bảy zzkhongcoo' }))).toEqual([]);
  });

  // #7574: the register stops at the offset cap; the answer says so instead of stopping with no word.
  it('says when more decisions match than the pages reach, and only then (#7574)', async () => {
    const fifty = Array.from({ length: 50 }, (_, i) => `Quyết định số ${i + 1}`);
    for (let i = 0; i < 22; i += 1) await meeting({ daysAgo: 1 + i, decisions: fifty });
    const last = await list('lan', { limit: 50, offset: 1000 });
    expect(last.rows).toHaveLength(50);
    expect(last.hasMore).toBe(false);
    expect(last.capped).toBe(true);
    const before = await list('lan', { limit: 50, offset: 950 });
    expect(before.hasMore).toBe(true);
    expect(before.capped).toBeUndefined();
    expect((await list('lan')).capped).toBeUndefined();
  });

  // #10077: filtering by a private project or unreadable deal must not reveal links on org-visible meetings.
  it('blocks link-existence probing on unreadable projectId and dealId filters in both list and ask_lines (#10077)', async () => {
    const partyId = (
      await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, 'Công ty Bảo Mật', 'organization') RETURNING id`,
        [orgId],
      )
    ).rows[0]!.id;
    const otherPartyId = (
      await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, 'Công ty Ngoài', 'organization') RETURNING id`,
        [otherOrgId],
      )
    ).rows[0]!.id;
    await runtimeWithModules.execute('crm.pipeline.setup', {}, { actor: asUser('rec'), orgId }).catch(() => undefined);
    await runtimeWithModules.execute('crm.pipeline.setup', {}, { actor: asUser('out'), orgId: otherOrgId }).catch(() => undefined);

    const readableDeal = (
      await runtimeWithModules.execute<Deal>(
        'crm.deal.create',
        { partyId, title: 'Gói Hợp Lệ', amount: '1000000', expectedClose: '2026-12-31' },
        { actor: asUser('rec'), orgId },
      )
    ).id;
    const unreadableForeignDeal = (
      await runtimeWithModules.execute<Deal>(
        'crm.deal.create',
        { partyId: otherPartyId, title: 'Gói Công Ty Khác', amount: '2000000', expectedClose: '2026-12-31' },
        { actor: asUser('out'), orgId: otherOrgId },
      )
    ).id;

    const privateProject = (
      await runtimeWithModules.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Dự án Riêng Tư', visibility: 'private' },
        { actor: asUser('rec'), orgId },
      )
    ).projectId;
    const publicProject = (
      await runtimeWithModules.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Dự án Công Khai', visibility: 'org' },
        { actor: asUser('rec'), orgId },
      )
    ).projectId;

    const mPriv = await meeting({ daysAgo: 2, visibility: 'org', title: 'Họp công khai gắn dự án kín', decisions: ['Quyết định dự án kín'] });
    const mForeignDeal = await meeting({ daysAgo: 1, visibility: 'org', title: 'Họp công khai gắn deal lạ', decisions: ['Quyết định deal không đọc được'] });
    const mPublic = await meeting({ daysAgo: 3, visibility: 'org', title: 'Họp công khai gắn mục đọc được', decisions: ['Quyết định đọc được bình thường'] });
    await link(mPriv, 'project_id', privateProject);
    await link(mForeignDeal, 'deal_id', unreadableForeignDeal);
    await link(mPublic, 'deal_id', readableDeal);
    await link(mPublic, 'project_id', publicProject);

    // Non-member `lan` cannot probe privateProject or unreadableForeignDeal (lowercase or uppercase UUID) via list or ask_lines.
    for (const id of [privateProject, privateProject.toUpperCase()]) {
      const probedList = await listWithModules('lan', { projectId: id });
      expect(probedList.rows).toEqual([]);
      expect(probedList.hasMore).toBe(false);
      expect(probedList.projectOptions).toEqual([{ id: publicProject, name: 'Dự án Công Khai' }]);

      const probedAskKeywords = await askLinesWithModules('lan', { question: 'Quyết định dự án kín là gì?', projectId: id });
      expect(probedAskKeywords.lines).toEqual([]);
      const probedAskGeneral = await askLinesWithModules('lan', { question: 'Có gì?', projectId: id });
      expect(probedAskGeneral.lines).toEqual([]);
    }

    for (const id of [unreadableForeignDeal, unreadableForeignDeal.toUpperCase()]) {
      const probedList = await listWithModules('lan', { dealId: id });
      expect(probedList.rows).toEqual([]);
      expect(probedList.hasMore).toBe(false);

      const probedAskKeywords = await askLinesWithModules('lan', { question: 'Quyết định deal không đọc được là gì?', dealId: id });
      expect(probedAskKeywords.lines).toEqual([]);
      const probedAskGeneral = await askLinesWithModules('lan', { question: 'Có gì?', dealId: id });
      expect(probedAskGeneral.lines).toEqual([]);
    }

    // Owner/member `rec` of privateProject and reader `lan` of publicProject/readableDeal still get matching rows (including uppercase UUIDs).
    expect(texts(await listWithModules('rec', { projectId: privateProject.toUpperCase() }))).toEqual(['Quyết định dự án kín']);
    expect((await askLinesWithModules('rec', { question: 'Quyết định dự án kín?', projectId: privateProject })).lines.map((r) => r.text)).toEqual([
      'Quyết định dự án kín',
    ]);
    expect(texts(await listWithModules('lan', { dealId: readableDeal.toUpperCase() }))).toEqual(['Quyết định đọc được bình thường']);
    expect((await askLinesWithModules('lan', { question: 'Quyết định đọc được?', dealId: readableDeal })).lines.map((r) => r.text)).toEqual([
      'Quyết định đọc được bình thường',
    ]);
  });

  // #10077: FORBIDDEN from CRM or Projects must not crash meetings.decisions.list and must clear that module's filter ids/options.
  it('handles FORBIDDEN from cross-module title lookups gracefully without crashing list or ask_lines (#10077)', async () => {
    const dealId = randomUUID();
    const projectId = randomUUID();
    const m = await meeting({ daysAgo: 1, title: 'Họp có liên kết', decisions: ['Quyết định vẫn phải hiển thị'] });
    await link(m, 'deal_id', dealId);
    await link(m, 'project_id', projectId);

    const forbiddenCrmTitles = defineQuery({
      name: 'crm.deal.titles',
      input: z.strictObject({ dealIds: z.array(z.string()).max(50) }),
      access: ['owner', 'admin', 'member'],
      handler: async () => {
        throw new DomainError('FORBIDDEN', 403, 'CRM access denied');
      },
    });
    const forbiddenProjectTitles = defineQuery({
      name: 'projects.project.titles',
      input: z.strictObject({ projectIds: z.array(z.string()).max(50) }),
      access: ['owner', 'admin', 'member'],
      handler: async () => {
        throw new DomainError('FORBIDDEN', 403, 'Projects access denied');
      },
    });
    const okProjectTitles = defineQuery({
      name: 'projects.project.titles',
      input: z.strictObject({ projectIds: z.array(z.string()).max(50) }),
      access: ['owner', 'admin', 'member'],
      handler: async (_ctx, input) => input.projectIds.map((id) => ({ id, name: 'Dự án Cho Phép' })),
    });

    const rtBothForbidden = new Runtime(appDb, { manifests: TEST_MANIFESTS, readAuditKey: auditKey }).register({
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries, forbiddenCrmTitles, forbiddenProjectTitles],
    });
    const resBoth = await rtBothForbidden.query<DecisionRegister>('meetings.decisions.list', {}, { actor: asUser('lan'), orgId });
    expect(texts(resBoth)).toEqual(['Quyết định vẫn phải hiển thị']);
    expect(resBoth.deals).toEqual([]);
    expect(resBoth.dealOptions).toEqual([]);
    expect(resBoth.projects).toEqual([]);
    expect(resBoth.projectOptions).toEqual([]);
    expect((await rtBothForbidden.query<DecisionRegister>('meetings.decisions.list', { dealId }, { actor: asUser('lan'), orgId })).rows).toEqual([]);
    expect((await rtBothForbidden.query<DecisionRegister>('meetings.decisions.list', { projectId }, { actor: asUser('lan'), orgId })).rows).toEqual([]);
    expect(
      (
        await rtBothForbidden.query<DecisionAskLines>(
          'meetings.decisions.ask_lines',
          { question: 'Quyết định vẫn phải hiển thị?', dealId },
          { actor: asUser('lan'), orgId },
        )
      ).lines,
    ).toEqual([]);
    expect(
      (
        await rtBothForbidden.query<DecisionAskLines>(
          'meetings.decisions.ask_lines',
          { question: 'Quyết định vẫn phải hiển thị?', projectId },
          { actor: asUser('lan'), orgId },
        )
      ).lines,
    ).toEqual([]);

    // Partial FORBIDDEN: CRM forbidden clears deals/dealOptions while Projects still resolves normally.
    const rtCrmForbidden = new Runtime(appDb, { manifests: TEST_MANIFESTS, readAuditKey: auditKey }).register({
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries, forbiddenCrmTitles, okProjectTitles],
    });
    const resPartial = await rtCrmForbidden.query<DecisionRegister>('meetings.decisions.list', {}, { actor: asUser('lan'), orgId });
    expect(texts(resPartial)).toEqual(['Quyết định vẫn phải hiển thị']);
    expect(resPartial.deals).toEqual([]);
    expect(resPartial.dealOptions).toEqual([]);
    expect(resPartial.projects).toEqual([projectId]);
    expect(resPartial.projectOptions).toEqual([{ id: projectId, name: 'Dự án Cho Phép' }]);
  });

  // #10077: non-Latin / CJK / Cyrillic / emoji searches isolate matching decisions instead of matching everything.
  it('isolates non-Latin, CJK, Cyrillic, and emoji search terms while keeping punctuation tokens as no-ops (#10077)', async () => {
    await meeting({ daysAgo: 4, decisions: ['Mở chi nhánh 東京 trong quý 3', 'Triển khai đối tác Москва tuần tới'] });
    await meeting({ daysAgo: 2, decisions: ['Phát hành bản 🚀 cho khách hàng', 'Chốt chiết khấu 10% cho đại lý'] });

    expect(texts(await list('lan', { q: '東京' }))).toEqual(['Mở chi nhánh 東京 trong quý 3']);
    expect(texts(await list('lan', { q: '大阪' }))).toEqual([]);
    // Case-insensitive Cyrillic matching.
    expect(texts(await list('lan', { q: 'москва' }))).toEqual(['Triển khai đối tác Москва tuần tới']);
    expect(texts(await list('lan', { q: 'МОСКВА' }))).toEqual(['Triển khai đối tác Москва tuần tới']);
    expect(texts(await list('lan', { q: '🚀' }))).toEqual(['Phát hành bản 🚀 cho khách hàng']);
    // Mixed Latin + non-Latin requires both parts.
    expect(texts(await list('lan', { q: 'chi東京' }))).toEqual(['Mở chi nhánh 東京 trong quý 3']);
    expect(texts(await list('lan', { q: 'dai東京' }))).toEqual([]);
    // Non-Latin keyword ask_lines also isolates matching decisions.
    const askCyrillic = await runtime.query<DecisionAskLines>(
      'meetings.decisions.ask_lines',
      { question: 'Quyết định về Москва là gì?' },
      { actor: asUser('lan'), orgId },
    );
    expect(askCyrillic.lines.map((r) => r.text)).toEqual(['Triển khai đối tác Москва tuần tới']);
    // Pinned punctuation-only tokens remain no-ops.
    expect(texts(await list('lan', { q: '%' }))).toHaveLength(4);
    expect(texts(await list('lan', { q: '_' }))).toHaveLength(4);
  });

  // #10077: meetings whose decisions array has only blank/empty strings (meeting_result_decisions_strings already enforces string elements in Postgres) must not appear in series, rowSeries, or linkedTargets.
  it('excludes blank-only decision arrays from series, rowSeries, deals, and projects (#10077)', async () => {
    const phantomSeries = randomUUID();
    const mixedSeries = randomUUID();
    const phantomDeal = randomUUID();
    const phantomProject = randomUUID();
    const realDeal = randomUUID();
    const realProject = randomUUID();

    const mBlankOnly = await meeting({ daysAgo: 1, title: 'Họp chỉ có dòng trống', seriesId: phantomSeries, decisions: ['   ', '\t\n'] });
    const mEmptyStr = await meeting({ daysAgo: 2, title: 'Họp chỉ có chuỗi rỗng', seriesId: mixedSeries, decisions: ['', '  '] });
    const mReal = await meeting({ daysAgo: 5, title: 'Họp có quyết định thật', seriesId: mixedSeries, decisions: ['Quyết định thật duy nhất'] });
    await link(mBlankOnly, 'deal_id', phantomDeal);
    await link(mEmptyStr, 'project_id', phantomProject);
    await link(mReal, 'deal_id', realDeal);
    await link(mReal, 'project_id', realProject);

    const r = await list('lan');
    expect(texts(r)).toEqual(['Quyết định thật duy nhất']);
    // phantomSeries is omitted; mixedSeries counts only mReal and takes mReal's title (not the newer blank-only mEmptyStr).
    expect(r.series).toEqual([{ seriesId: mixedSeries, title: 'Họp có quyết định thật', meetings: 1 }]);
    expect(r.deals).toEqual([realDeal]);
    expect(r.projects).toEqual([realProject]);

    // Also verify rowSeries past the newest 30 series excludes blank-only meetings from count and title.
    // mixedSeries + 29 new series fill DECISIONS_SERIES_MAX (30), pushing olderSeries into rowSeries.
    const olderSeries = randomUUID();
    await meeting({ daysAgo: 90, title: 'Chuỗi cũ thật', seriesId: olderSeries, decisions: ['Quyết định chuỗi cũ'] });
    await meeting({ daysAgo: 85, title: 'Chuỗi cũ rỗng', seriesId: olderSeries, decisions: ['   ', '\t'] });
    for (let i = 0; i < 29; i += 1) {
      await meeting({ daysAgo: 60 - i, title: `Chuỗi mới ${i}`, seriesId: randomUUID(), decisions: [`Quyết định mới ${i}`] });
    }
    const wide = await list('lan', { limit: 50 });
    expect(wide.series.map((s) => s.seriesId)).not.toContain(olderSeries);
    expect(wide.series.map((s) => s.seriesId)).not.toContain(phantomSeries);
    expect(wide.rowSeries).toEqual([{ seriesId: olderSeries, title: 'Chuỗi cũ thật', meetings: 1 }]);
  });

  // #10077: blank or whitespace-only partyName renders deal.title without trailing "()".
  it('formats dealOptions without empty parentheses when partyName is blank (#10077)', async () => {
    const blankPartyId = (
      await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, '   ', 'organization') RETURNING id`,
        [orgId],
      )
    ).rows[0]!.id;
    const namedPartyId = (
      await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, '  Công ty Sao Mai  ', 'organization') RETURNING id`,
        [orgId],
      )
    ).rows[0]!.id;
    await runtimeWithModules.execute('crm.pipeline.setup', {}, { actor: asUser('rec'), orgId }).catch(() => undefined);

    const blankPartyDeal = (
      await runtimeWithModules.execute<Deal>(
        'crm.deal.create',
        { partyId: blankPartyId, title: 'Gói Không Tên Khách', amount: '1000000', expectedClose: '2026-12-31' },
        { actor: asUser('rec'), orgId },
      )
    ).id;
    const namedPartyDeal = (
      await runtimeWithModules.execute<Deal>(
        'crm.deal.create',
        { partyId: namedPartyId, title: 'Gói Có Khách', amount: '2000000', expectedClose: '2026-12-31' },
        { actor: asUser('rec'), orgId },
      )
    ).id;

    const m1 = await meeting({ daysAgo: 2, decisions: ['Quyết định gói 1'] });
    const m2 = await meeting({ daysAgo: 1, decisions: ['Quyết định gói 2'] });
    await link(m1, 'deal_id', blankPartyDeal);
    await link(m2, 'deal_id', namedPartyDeal);

    const out = await listWithModules('rec');
    expect(out.dealOptions).toEqual([
      { id: namedPartyDeal, name: 'Gói Có Khách (Công ty Sao Mai)' },
      { id: blankPartyDeal, name: 'Gói Không Tên Khách' },
    ]);
  });
});
