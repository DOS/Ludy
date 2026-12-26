// SPDX-License-Identifier: AGPL-3.0-only
// Keyset paging of the meetings linked to a target (#9579) on PostgreSQL 17: `meetings.link.by_target` caps at 50 rows and, with `keyset`, pages by (the meeting's day, the link id) so the CRM deal
// timeline reads past the newest 50 links. The default answer (no keyset) is unchanged; every page is read under the row policies (an unreadable meeting is no row and never shortens a page); the
// order is total on ties; and `crm.deal.timeline` shows every linked meeting across its own pages, newest first, with no repeat. `onlyOpenItems` (#12260) keeps only the meetings with an open item, as the card counts them,
// and only narrows: the same rows, order and cursor as the unfiltered listing, under the same policies.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { CrmDealTimeline, Deal, MeetingOfTarget } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('keyset paging of the meetings linked to a target on PostgreSQL (#9579)', () => {
  const dbName = `ludy_test_link_paging_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: ReturnType<typeof createDb>;
  let rt: Runtime;
  let orgId = '';
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const exec = <T>(who: string, name: string, input: unknown) => rt.execute<T>(name, input, { actor: asUser(who), orgId });
  const query = <T>(who: string, name: string, input: unknown) => rt.query<T>(name, input, { actor: asUser(who), orgId });
  const refuses = async (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => (error as { code?: string }).code ?? 'ERR');

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  // A meeting on a day (null: no start time, so the day it was made), linked to the deal as the recorder.
  const linkedMeeting = async (recorder: string, dealId: string, title: string, day: string | null, visibility: 'attendees' | 'org' = 'org'): Promise<{ meetingId: string; linkId: string }> => {
    const meetingId = randomUUID();
    const linkId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, created_at, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
         VALUES ($1, $2, $3, 'vi', $4::timestamptz, COALESCE($4::timestamptz, $5::timestamptz), $6, $7, 'ready', 'told_at_start', $6, now(), '1.0', current_date + 30, current_date + 365)`,
        [orgId, meetingId, title, day, '2026-01-01T00:00:00Z', users[recorder], visibility],
      );
      await c.query('INSERT INTO ludy_meetings.meeting_link (org_id, id, meeting_id, deal_id, created_by) VALUES ($1, $2, $3, $4, $5)', [orgId, linkId, meetingId, dealId, users[recorder]]);
    });
    return { meetingId, linkId };
  };
  // A published action item of a meeting (#12260). `task` makes it an accepted item with a task of that status; `hiddenTask` puts that task in a private project the caller is not part of, so its status is not readable.
  const openItem = async (meetingId: string, over: { stage?: string; status?: string; task?: string; hiddenTask?: boolean } = {}): Promise<void> => {
    await admin(async (c) => {
      let taskId: string | null = null;
      if (over.task !== undefined) {
        taskId = randomUUID();
        await c.query("INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type, status) VALUES ($1, $2, 'Việc của họp', 'human', 'system', $3)", [orgId, taskId, over.task]);
        if (over.hiddenTask === true) {
          const project = (await c.query<{ id: string }>("INSERT INTO ludy_projects.project (org_id, name, visibility, owner_user_id, created_by) VALUES ($1, 'Dự án riêng', 'private', $2, $2) RETURNING id", [orgId, users.owner])).rows[0]!.id;
          await c.query('INSERT INTO ludy_projects.project_task (org_id, project_id, task_id, added_by) VALUES ($1, $2, $3, $4)', [orgId, project, taskId, users.owner]);
        }
      }
      // A dismissed item carries who dismissed it and when, and no task (the table's check).
      const dismissed = (over.status ?? '') === 'dismissed';
      await c.query(
        `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, when_drafted, stage, status, task_id, tainted, transcript_seconds, dismissed_at, dismissed_by)
         VALUES ($1, $2, $3, 'Việc cần làm', 'Lan', 'thứ sáu', $4, $5, $6, false, 10, CASE WHEN $7::boolean THEN now() END, CASE WHEN $7::boolean THEN $8::uuid END)`,
        [orgId, randomUUID(), meetingId, over.stage ?? 'published', over.status ?? (taskId === null ? 'suggested' : 'accepted'), taskId, dismissed, users.recorder],
      );
    });
  };
  const party = (name: string) => admin((c) => c.query<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, $2, 'organization') RETURNING id", [orgId, name]).then((r) => r.rows[0]!.id));
  const deal = async (who: string, partyId: string) => {
    await exec(who, 'crm.pipeline.setup', {});
    return (await exec<Deal>(who, 'crm.deal.create', { partyId, title: 'Gói kế toán năm', amount: '15000000', expectedClose: '2026-12-31' })).id;
  };
  // Every row of a target, page by page, as the viewer reads them.
  const pagesOf = async (who: string, dealId: string, limit: number): Promise<MeetingOfTarget[][]> => {
    const pages: MeetingOfTarget[][] = [];
    let before: { at: string; linkId: string } | undefined;
    for (let guard = 0; guard < 200; guard += 1) {
      const rows = await query<MeetingOfTarget[]>(who, 'meetings.link.by_target', { kind: 'deal', targetId: dealId, limit, keyset: before === undefined ? {} : { before } });
      pages.push(rows);
      const last = rows[rows.length - 1];
      if (rows.length < limit || last === undefined) return pages;
      before = { at: last.sortAt as string, linkId: last.linkId };
    }
    throw new Error('paging did not end');
  };
  const dayOf = (n: number): string => new Date(Date.UTC(2026, 5, 1, 0, 0, 0) + n * 3_600_000).toISOString();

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
    const login = new URL(adminUrl);
    login.username = 'ludy_app';
    login.password = 'test-app-pw';
    pool = createPool({ connectionString: login.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands, ...meetingsCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...meetingsQueries, ...projectsQueries],
    });
    for (const key of ['owner', 'recorder', 'other']) {
      users[key] = await upsertIdentity(db, { issuer: 'paging', subject: key, email: `${key}@paging.test`, name: null });
    }
    orgId = (await createOrg(rt, asUser('owner'), 'Paging')).orgId;
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member')", [orgId, users.recorder, users.other]));
  }, 300_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('keeps the answer without `keyset` as it was: the newest 50, no `sortAt`, ties by the meeting id', async () => {
    const p = await party('Công ty mặc định');
    const d = await deal('recorder', p);
    const made: Array<{ meetingId: string; linkId: string }> = [];
    for (let i = 0; i < 55; i += 1) made.push(await linkedMeeting('recorder', d, `Họp ${i}`, dayOf(i)));
    const rows = await query<MeetingOfTarget[]>('recorder', 'meetings.link.by_target', { kind: 'deal', targetId: d });
    expect(rows).toHaveLength(50);
    expect(rows.map((r) => r.title)).toEqual(Array.from({ length: 50 }, (_, i) => `Họp ${54 - i}`));
    expect(rows.every((r) => !('sortAt' in r))).toBe(true);
    const limited = await query<MeetingOfTarget[]>('recorder', 'meetings.link.by_target', { kind: 'deal', targetId: d, limit: 3 });
    expect(limited.map((r) => r.title)).toEqual(['Họp 54', 'Họp 53', 'Họp 52']);
  });

  it('pages past 50 links: every link once, newest first, each row with its sortAt, and `before` is exclusive', async () => {
    const p = await party('Công ty nhiều họp');
    const d = await deal('recorder', p);
    for (let i = 0; i < 120; i += 1) await linkedMeeting('recorder', d, `Họp ${i}`, dayOf(i));
    const pages = await pagesOf('recorder', d, 50);
    expect(pages.map((page) => page.length)).toEqual([50, 50, 20]);
    const all = pages.flat();
    expect(all.map((r) => r.title)).toEqual(Array.from({ length: 120 }, (_, i) => `Họp ${119 - i}`));
    expect(new Set(all.map((r) => r.linkId)).size).toBe(120);
    expect(all.every((r) => typeof r.sortAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(r.sortAt))).toBe(true);
    // A page of one, from the last row of a page: the next row only.
    const first = pages[0]![49]!;
    const next = await query<MeetingOfTarget[]>('recorder', 'meetings.link.by_target', { kind: 'deal', targetId: d, limit: 1, keyset: { before: { at: first.sortAt as string, linkId: first.linkId } } });
    expect(next.map((r) => r.title)).toEqual([pages[1]![0]!.title]);
  });

  it('does not split or repeat a tie: meetings on one instant page by their link id, in pages of 3', async () => {
    const p = await party('Công ty trùng giờ');
    const d = await deal('recorder', p);
    const same = dayOf(500);
    for (let i = 0; i < 10; i += 1) await linkedMeeting('recorder', d, `Trùng ${i}`, same);
    await linkedMeeting('recorder', d, 'Sớm hơn', dayOf(499));
    await linkedMeeting('recorder', d, 'Muộn hơn', dayOf(501));
    const all = (await pagesOf('recorder', d, 3)).flat();
    expect(all).toHaveLength(12);
    expect(new Set(all.map((r) => r.linkId)).size).toBe(12);
    expect(all[0]!.title).toBe('Muộn hơn');
    expect(all[11]!.title).toBe('Sớm hơn');
    const tied = all.slice(1, 11).map((r) => r.linkId);
    expect(tied).toEqual([...tied].sort().reverse());
  });

  it('keys a meeting with no start time by the day it was made, the same key the order uses', async () => {
    const p = await party('Công ty không giờ');
    const d = await deal('recorder', p);
    await linkedMeeting('recorder', d, 'Có giờ', '2026-03-10T00:00:00Z');
    const bare = await linkedMeeting('recorder', d, 'Không giờ', null);
    const rows = (await pagesOf('recorder', d, 1)).flat();
    // The helper makes the meeting with no start time on 2026-01-01: before the March one.
    expect(rows.map((r) => r.title)).toEqual(['Có giờ', 'Không giờ']);
    expect(rows[1]).toMatchObject({ linkId: bare.linkId, startedAt: null, sortAt: '2026-01-01T00:00:00.000000Z' });
  });

  it('reads every page under the row policies: an attendees-only meeting of another recorder is no row and never shortens a page', async () => {
    const p = await party('Công ty có họp kín');
    const d = await deal('recorder', p);
    const visible: string[] = [];
    for (let i = 0; i < 30; i += 1) {
      // Two hidden meetings between every readable one.
      await linkedMeeting('recorder', d, `Kín ${i}a`, dayOf(1000 + i * 3 + 1), 'attendees');
      await linkedMeeting('recorder', d, `Kín ${i}b`, dayOf(1000 + i * 3 + 2), 'attendees');
      await linkedMeeting('recorder', d, `Mở ${i}`, dayOf(1000 + i * 3), 'org');
      visible.push(`Mở ${i}`);
    }
    const pages = await pagesOf('other', d, 5);
    expect(pages.slice(0, -1).every((page) => page.length === 5)).toBe(true);
    const all = pages.flat();
    expect(all.map((r) => r.title)).toEqual([...visible].reverse());
    expect(JSON.stringify(all)).not.toContain('Kín');
    // The recorder reads all 90.
    expect((await pagesOf('recorder', d, 40)).flat()).toHaveLength(90);
  });

  it('refuses a cursor that is not a timestamp and a link id that is not an id, and a keyset on a target the caller cannot read lists nothing', async () => {
    const p = await party('Công ty con trỏ');
    const d = await deal('recorder', p);
    await linkedMeeting('recorder', d, 'Một', dayOf(1));
    expect(await refuses(query('recorder', 'meetings.link.by_target', { kind: 'deal', targetId: d, keyset: { before: { at: 'not a time', linkId: randomUUID() } } }))).not.toBeNull();
    expect(await refuses(query('recorder', 'meetings.link.by_target', { kind: 'deal', targetId: d, keyset: { before: { at: dayOf(2), linkId: 'x' } } }))).not.toBeNull();
    expect(await refuses(query('recorder', 'meetings.link.by_target', { kind: 'deal', targetId: d, keyset: { after: {} } }))).not.toBeNull();
    // A year the database cannot hold is refused at the input, not as a failed cast; the first year it can hold is a plain cursor.
    expect(await refuses(query('recorder', 'meetings.link.by_target', { kind: 'deal', targetId: d, keyset: { before: { at: '0000-01-01T00:00:00Z', linkId: randomUUID() } } }))).not.toBeNull();
    expect(await query('recorder', 'meetings.link.by_target', { kind: 'deal', targetId: d, keyset: { before: { at: '0001-01-01T00:00:00Z', linkId: randomUUID() } } })).toEqual([]);
    expect(await query('recorder', 'meetings.link.by_target', { kind: 'deal', targetId: randomUUID(), keyset: {} })).toEqual([]);
  });

  it('shows every linked meeting on the deal timeline across its pages, newest first, once each (more than 50 links)', async () => {
    const p = await party('Công ty dòng thời gian');
    const d = await deal('recorder', p);
    for (let i = 0; i < 130; i += 1) await linkedMeeting('recorder', d, `Họp ${i}`, dayOf(2000 + i));
    const titles: string[] = [];
    let cursor: { at: string; id: string } | null = null;
    for (let guard = 0; guard < 20; guard += 1) {
      const page: CrmDealTimeline = await query<CrmDealTimeline>('recorder', 'crm.deal.timeline', { dealId: d, filter: 'meetings', cursor });
      for (const item of page.items) if (item.source === 'ai_meeting') titles.push(item.title);
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    expect(titles).toEqual(Array.from({ length: 130 }, (_, i) => `Họp ${129 - i}`));
  });

  it('keeps the tasks filter correct past the first meetings page: a meeting with no open item is not shown, the cap of pages is not hit', async () => {
    const p = await party('Công ty việc mở');
    const d = await deal('recorder', p);
    for (let i = 0; i < 60; i += 1) await linkedMeeting('recorder', d, `Không việc ${i}`, dayOf(3000 + i));
    const page = await query<CrmDealTimeline>('recorder', 'crm.deal.timeline', { dealId: d, filter: 'tasks' });
    expect(page.items.filter((item) => item.source === 'ai_meeting')).toEqual([]);
    expect(page.nextCursor).toBeNull();
  });

  it('keeps only the meetings with an open item under `onlyOpenItems`, as the card counts them, and only narrows: the same rows, order and cursor, the unchanged answer when omitted or false (#12260)', async () => {
    const p = await party('Công ty việc mở nguồn');
    const d = await deal('recorder', p);
    const mk = async (title: string, day: number, visibility: 'attendees' | 'org' = 'org') => (await linkedMeeting('recorder', d, title, dayOf(4000 + day), visibility)).meetingId;
    await openItem(await mk('A mở', 1));
    await mk('B không việc', 2);
    await openItem(await mk('C đã bỏ', 3), { status: 'dismissed' });
    await openItem(await mk('D nháp', 4), { stage: 'draft' });
    await openItem(await mk('E việc đã xong', 5), { task: 'done' });
    await openItem(await mk('F việc đang làm', 6), { task: 'todo' });
    await openItem(await mk('G việc ẩn đã xong', 7), { task: 'done', hiddenTask: true });
    await openItem(await mk('H kín', 8, 'attendees'));
    const all = (await pagesOf('recorder', d, 50)).flat();
    const flagged = async (who: string, limit: number, before?: { at: string; linkId: string }) =>
      query<MeetingOfTarget[]>(who, 'meetings.link.by_target', { kind: 'deal', targetId: d, limit, keyset: before === undefined ? {} : { before }, onlyOpenItems: true });
    // The recorder: A, F, G, H are open (a dismissed or draft item, a done task and no item are not; a task the caller cannot read keeps its item open), newest first.
    const first = await flagged('recorder', 50);
    expect(first.map((r) => r.title)).toEqual(['H kín', 'G việc ẩn đã xong', 'F việc đang làm', 'A mở']);
    // The flag only narrows: every flagged row is the same row of the unfiltered listing, in its order, and every dropped row has no open item.
    expect(first).toEqual(all.filter((r) => (r.openItems ?? 0) > 0));
    expect(all.filter((r) => (r.openItems ?? 0) === 0).map((r) => r.title).sort()).toEqual(['B không việc', 'C đã bỏ', 'D nháp', 'E việc đã xong']);
    // The cursor is the one of the unfiltered listing: pages of one walk the same rows.
    const walked: string[] = [];
    let before: { at: string; linkId: string } | undefined;
    for (let guard = 0; guard < 10; guard += 1) {
      const page = await flagged('recorder', 1, before);
      if (page.length === 0) break;
      walked.push(page[0]!.title);
      before = { at: page[0]!.sortAt as string, linkId: page[0]!.linkId };
    }
    expect(walked).toEqual(first.map((r) => r.title));
    // Another member does not read the attendees-only meeting: the flag never brings it back, and a title never leaks.
    const other = await flagged('other', 50);
    expect(other.map((r) => r.title)).toEqual(['G việc ẩn đã xong', 'F việc đang làm', 'A mở']);
    expect(JSON.stringify(other)).not.toContain('kín');
    // Omitted and false are the unchanged answer, with no `sortAt` and every meeting.
    const plain = await query<MeetingOfTarget[]>('recorder', 'meetings.link.by_target', { kind: 'deal', targetId: d });
    const off = await query<MeetingOfTarget[]>('recorder', 'meetings.link.by_target', { kind: 'deal', targetId: d, onlyOpenItems: false });
    expect(off).toEqual(plain);
    expect(plain).toHaveLength(8);
    // A target the caller cannot read lists nothing with the flag too, and a flag that is not a boolean is refused.
    expect(await query('recorder', 'meetings.link.by_target', { kind: 'deal', targetId: randomUUID(), onlyOpenItems: true })).toEqual([]);
    expect(await refuses(query('recorder', 'meetings.link.by_target', { kind: 'deal', targetId: d, onlyOpenItems: 'yes' }))).not.toBeNull();
  });

  it('never lists the meeting of another org, with or without `onlyOpenItems`: each org sees only its own deal, and the other org\'s deal id lists nothing (#12260)', async () => {
    const orgA = orgId;
    const dA = await deal('recorder', await party('Công ty org A'));
    const mA = await linkedMeeting('recorder', dA, 'Họp org A', dayOf(5000));
    await openItem(mA.meetingId);
    // A second org with the same setup: a deal, a linked meeting, an open item.
    users.ownerB = await upsertIdentity(db, { issuer: 'paging', subject: 'ownerB', email: 'ownerb@paging.test', name: null });
    const orgB = (await createOrg(rt, asUser('ownerB'), 'Paging B')).orgId;
    let dB = '';
    try {
      orgId = orgB;
      dB = await deal('ownerB', await party('Công ty org B'));
      const mB = await linkedMeeting('ownerB', dB, 'Họp org B', dayOf(5001));
      await openItem(mB.meetingId);
    } finally {
      orgId = orgA;
    }
    const titles = (rows: MeetingOfTarget[]) => rows.map((r) => r.title);
    for (const onlyOpenItems of [true, false]) {
      // Org A: its own deal lists its own meeting; org B's deal id lists nothing.
      expect(titles(await query<MeetingOfTarget[]>('recorder', 'meetings.link.by_target', { kind: 'deal', targetId: dA, onlyOpenItems }))).toEqual(['Họp org A']);
      expect(await query('recorder', 'meetings.link.by_target', { kind: 'deal', targetId: dB, onlyOpenItems })).toEqual([]);
    }
    const timelineA = await query<CrmDealTimeline>('recorder', 'crm.deal.timeline', { dealId: dA, filter: 'tasks' });
    expect(JSON.stringify(timelineA)).not.toContain('org B');
    try {
      orgId = orgB;
      for (const onlyOpenItems of [true, false]) {
        expect(titles(await query<MeetingOfTarget[]>('ownerB', 'meetings.link.by_target', { kind: 'deal', targetId: dB, onlyOpenItems }))).toEqual(['Họp org B']);
        expect(await query('ownerB', 'meetings.link.by_target', { kind: 'deal', targetId: dA, onlyOpenItems })).toEqual([]);
      }
    } finally {
      orgId = orgA;
    }
  });

  it('shows the one meeting with an open item under the tasks filter of a deal with 1,200 linked meetings, in one read (#12260)', async () => {
    const p = await party('Công ty 1.200 họp');
    const d = await deal('recorder', p);
    const ids = Array.from({ length: 1200 }, () => randomUUID());
    const links = Array.from({ length: 1200 }, () => randomUUID());
    const nums = Array.from({ length: 1200 }, (_, i) => i);
    await admin(async (c) => {
      // Meeting n is n minutes before 2027-01-01, so number 1199 is the oldest.
      await c.query(
        `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, created_at, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
         SELECT $1, u.id, 'Họp ' || u.n, 'vi', '2027-01-01T00:00:00Z'::timestamptz - (u.n || ' minutes')::interval, '2026-01-01T00:00:00Z', $4, 'org', 'ready', 'told_at_start', $4, now(), '1.0', current_date + 30, current_date + 365
         FROM unnest($2::uuid[], $3::int[]) AS u(id, n)`,
        [orgId, ids, nums, users.recorder],
      );
      await c.query('INSERT INTO ludy_meetings.meeting_link (org_id, id, meeting_id, deal_id, created_by) SELECT $1, u.link_id, u.id, $4, $5 FROM unnest($2::uuid[], $3::uuid[]) AS u(id, link_id)', [orgId, ids, links, d, users.recorder]);
    });
    await openItem(ids[1199]!);
    const flagged = await query<MeetingOfTarget[]>('recorder', 'meetings.link.by_target', { kind: 'deal', targetId: d, limit: 50, keyset: {}, onlyOpenItems: true });
    expect(flagged.map((r) => r.title)).toEqual(['Họp 1199']);
    const tasks = await query<CrmDealTimeline>('recorder', 'crm.deal.timeline', { dealId: d, filter: 'tasks' });
    expect(tasks.items.filter((item) => item.source === 'ai_meeting').map((item) => (item.source === 'ai_meeting' ? item.title : ''))).toEqual(['Họp 1199']);
    expect(tasks.nextCursor).toBeNull();
    // The default listing still pages all 1,200 links.
    expect((await pagesOf('recorder', d, 50)).flat()).toHaveLength(1200);
  }, 120_000);

  it('uses the meeting day as the timeline key, so a meeting with no start time sits where the source orders it', async () => {
    const p = await party('Công ty khóa sắp xếp');
    const d = await deal('recorder', p);
    await linkedMeeting('recorder', d, 'Mới', '2026-06-01T00:00:00Z');
    await linkedMeeting('recorder', d, 'Không giờ', null);
    const page = await query<CrmDealTimeline>('recorder', 'crm.deal.timeline', { dealId: d, filter: 'meetings' });
    const meetings = page.items.filter((item) => item.source === 'ai_meeting');
    expect(meetings.map((item) => (item.source === 'ai_meeting' ? item.title : ''))).toEqual(['Mới', 'Không giờ']);
    expect(meetings[1]!.at).toBe('2026-01-01T00:00:00.000000Z');
  });
});
