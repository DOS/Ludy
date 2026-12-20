// SPDX-License-Identifier: AGPL-3.0-only
// Labels on a meeting (#4955) on a real database: the recorder puts up to five short plain-text labels on a meeting; the same label twice (whatever the case) is one label; the meeting's readers read them, a member who
// cannot read the meeting finds no meeting and an owner has no extra right to it; only the recorder adds and removes; a text that looks like an address, a phone number or an ID is refused; the labels across the readable
// meetings are listed with their counts and leave out a meeting past its text date; the labels go with the meeting; the audit rows hold ids, never the text; and the export reader is the worker's alone.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { MEETING_LABELS_MAX, type LabelAdded, type LabelRemoved, type MeetingLabels, type MeetingLabelsInUse, type MeetingListItem } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries, vnDay } from '@ludy/mod-meetings';
import { aggregateLabelsInUse, clockNow, labelsOfMeetings, meetingLabelLockKey } from '../../../modules/meetings/src/labels.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Meeting labels (#4955)', () => {
  const dbName = `ludy_test_meeting_label_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let runtime: Runtime;
  let workerRuntime: Runtime;
  const users: Record<string, string> = {};
  const NAMES: Record<string, string> = { owner: 'Chủ Công Ty', rec: 'Phạm Quang Minh', lan: 'Trần Thị Lan', nam: 'Nguyễn Văn Nam', other: 'Bạn Không Đọc', solo: 'Thành Viên Riêng', viewer: 'Người Xem' };
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const put = (who: string, meetingId: string, label: string) => runtime.execute<LabelAdded>('meetings.label.add', { meetingId, label }, { actor: asUser(who), orgId });
  const take = (who: string, meetingId: string, labelId: string) => runtime.execute<LabelRemoved>('meetings.label.remove', { meetingId, labelId }, { actor: asUser(who), orgId });
  const list = (who: string, meetingId: string) => runtime.query<MeetingLabels>('meetings.label.list', { meetingId }, { actor: asUser(who), orgId });
  const inUse = (who: string, limit?: number) => runtime.query<MeetingLabelsInUse>('meetings.label.in_use', limit === undefined ? {} : { limit }, { actor: asUser(who), orgId });
  // The meetings list: each row carries the labels of its meeting (#4966).
  const rows = (who: string) => runtime.query<MeetingListItem[]>('meetings.meeting.list', { limit: 200 }, { actor: asUser(who), orgId });
  const texts = async (who: string, meetingId: string) => (await list(who, meetingId)).labels.map((l) => l.label);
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

  // A meeting held on Wednesday 25 November 2026 (Vietnam time), recorded by `rec` and read by `lan` and `nam`; its text period ends in a year, or yesterday for an expired one.
  async function meeting(
    title: string,
    opts: { readers?: string[]; expired?: boolean; visibility?: 'attendees' | 'org'; startedAt?: string | null; createdAt?: string; textRetentionDate?: string } = {},
  ): Promise<string> {
    const id = randomUUID();
    const startedAt = opts.startedAt === undefined ? '2026-11-25T03:00:00Z' : opts.startedAt;
    const textRetentionExpr = opts.textRetentionDate !== undefined ? '$7::date' : opts.expired ? 'current_date - 1' : 'current_date + 365';
    const params: unknown[] = [orgId, id, users.rec, title, opts.visibility ?? 'attendees', startedAt];
    if (opts.textRetentionDate !== undefined) params.push(opts.textRetentionDate);
    const createdAtParam = opts.createdAt !== undefined ? `$${params.length + 1}::timestamptz` : 'now()';
    if (opts.createdAt !== undefined) params.push(opts.createdAt);
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date, created_at)
       VALUES ($1, $2, $4, 'vi', $6::timestamptz, $6::timestamptz + interval '1 hour', 3600, $3, $5, 'ready', 'told_at_start', $3, now(), '1.0', current_date - 1, ${textRetentionExpr}, ${createdAtParam})`,
      params,
    );
    for (const reader of opts.readers ?? ['lan', 'nam']) await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [orgId, randomUUID(), id, users[reader]]);
    return id;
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const url = new URL(adminUrl);
    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    const appPool = createPool({ connectionString: url.toString(), max: 4 });
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    const workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });
    pools.push(appPool, workerPool);
    const db = createDb(appPool);
    const registry = { commands: [...kernelCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries] };
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registry);
    workerRuntime = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registry);
    for (const key of Object.keys(NAMES)) users[key] = await upsertIdentity(db, { issuer: 'lb', subject: key, email: `${key}@lb.test`, name: NAMES[key] as string });
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Nhãn Họp')).orgId;
    await sqlAdmin(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'member'), ($1, $7, 'viewer')`, [orgId, users.rec, users.lan, users.nam, users.other, users.solo, users.viewer]);
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('the recorder labels a meeting; the same label twice is one, whatever the case and the spaces; the readers read the labels in the order they were added', async () => {
    const id = await meeting('Họp khách Hoa Sen');
    const first = await put('rec', id, '  Khách   Hoa Sen ');
    expect(first).toMatchObject({ meetingId: id, label: 'Khách Hoa Sen', created: true });
    const again = await put('rec', id, 'khách hoa sen');
    expect(again).toEqual({ meetingId: id, labelId: first.labelId, label: 'Khách Hoa Sen', created: false });
    await put('rec', id, 'Dự án website');
    for (const who of ['rec', 'lan', 'nam']) expect(await texts(who, id), who).toEqual(['Khách Hoa Sen', 'Dự án website']);
  });

  it('a meeting has at most five labels, and a label that is already there is still answered at the limit', async () => {
    const id = await meeting('Họp đủ năm nhãn');
    for (let i = 1; i <= MEETING_LABELS_MAX; i++) await put('rec', id, `Nhãn ${i}`);
    await expect(put('rec', id, 'Nhãn sáu')).rejects.toMatchObject({ code: 'MEETING_LABEL_LIMIT' });
    expect((await put('rec', id, 'NHÃN 3')).created).toBe(false);
    expect(await texts('rec', id)).toHaveLength(MEETING_LABELS_MAX);
  });

  it('refuses a text that is empty, too long, has a line break, an "@" or a run of seven digits', async () => {
    const id = await meeting('Họp nhãn không hợp lệ');
    for (const bad of ['   ', 'x'.repeat(41), 'một\nhai', 'khach@example.com', 'Gọi 0901 234 567', 'MST 1234567890']) {
      await expect(put('rec', id, bad), JSON.stringify(bad)).rejects.toMatchObject({ code: 'MEETING_LABEL_INVALID' });
    }
    // A short number or a month and year is fine.
    expect((await put('rec', id, 'Quý 4 - 2026')).created).toBe(true);
    expect(await texts('rec', id)).toEqual(['Quý 4 - 2026']);
  });

  it('only the recorder adds and removes; a reader may not, and an unknown label is not found', async () => {
    const id = await meeting('Họp chỉ người ghi gắn nhãn');
    const made = await put('rec', id, 'Họp tuần');
    await expect(put('lan', id, 'Của Lan')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(take('lan', id, made.labelId)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await texts('nam', id)).toEqual(['Họp tuần']);
    expect(await take('rec', id, made.labelId)).toEqual({ meetingId: id, labelId: made.labelId });
    expect(await texts('rec', id)).toEqual([]);
    await expect(take('rec', id, made.labelId)).rejects.toMatchObject({ code: 'MEETING_LABEL_NOT_FOUND' });
  });

  it('a member who cannot read the meeting finds no meeting, and an owner has no extra right to it', async () => {
    const id = await meeting('Họp riêng của nhóm');
    const made = await put('rec', id, 'Bí mật nhóm');
    for (const who of ['other', 'owner']) {
      await expect(list(who, id), `list ${who}`).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND' });
      await expect(put(who, id, 'Chen vào'), `add ${who}`).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND' });
      await expect(take(who, id, made.labelId), `remove ${who}`).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND' });
      expect((await rows(who)).flatMap((m) => m.labels), `list ${who}`).not.toContain('Bí mật nhóm');
    }
    expect(await texts('lan', id)).toEqual(['Bí mật nhóm']);
  });

  it('the meetings list carries each meeting\'s labels in the order they were added, an empty list for a meeting with none, and leaves out a meeting the caller cannot read or one past its text date (#4966)', async () => {
    const a = await meeting('Họp A', { readers: ['lan'] });
    const b = await meeting('Họp B', { readers: ['lan'] });
    const bare = await meeting('Họp không nhãn', { readers: ['lan'] });
    const hidden = await meeting('Họp C của người khác', { readers: ['nam'] });
    const expired = await meeting('Họp D đã hết hạn', { readers: ['lan'], expired: true });
    await put('rec', a, 'Chỉ ở họp A');
    await put('rec', b, 'chỉ ở họp A');
    await put('rec', b, 'Riêng họp B');
    await put('rec', hidden, 'Riêng của Nam');
    await sqlAdmin('INSERT INTO ludy_meetings.meeting_label (org_id, meeting_id, label, created_by) VALUES ($1, $2, $3, $4)', [orgId, expired, 'Đã hết hạn', users.rec]);
    const seen = await rows('lan');
    expect(seen.find((m) => m.id === a)?.labels).toEqual(['Chỉ ở họp A']);
    expect(seen.find((m) => m.id === b)?.labels).toEqual(['chỉ ở họp A', 'Riêng họp B']);
    expect(seen.find((m) => m.id === bare)?.labels).toEqual([]);
    // Not the meeting nor its label when Lan does not read it, and not a meeting past its text date.
    expect(seen.find((m) => m.id === hidden)).toBeUndefined();
    expect(seen.find((m) => m.id === expired)).toBeUndefined();
    expect(seen.flatMap((m) => m.labels)).not.toContain('Riêng của Nam');
    expect(seen.flatMap((m) => m.labels)).not.toContain('Đã hết hạn');
    // The recorder reads the labels of all their meetings.
    expect((await rows('rec')).find((m) => m.id === hidden)?.labels).toEqual(['Riêng của Nam']);
    // Every meeting of the page answers with its own labels, however many are labelled: no cap besides the page.
    for (const m of seen) expect(m.labels.length).toBeLessThanOrEqual(MEETING_LABELS_MAX);
  });

  it('the labels go with the meeting', async () => {
    const id = await meeting('Họp bị xóa');
    await put('rec', id, 'Sẽ biến mất');
    await put('rec', id, 'Cùng với họp');
    const count = () => sqlAdmin<{ n: number }>('SELECT count(*)::int AS n FROM ludy_meetings.meeting_label WHERE org_id = $1 AND meeting_id = $2', [orgId, id]);
    expect((await count()).rows[0]).toEqual({ n: 2 });
    await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2', [orgId, id]);
    expect((await count()).rows[0]).toEqual({ n: 0 });
  });

  it('the audit rows hold ids, never the text of a label', async () => {
    const id = await meeting('Họp kiểm toán nhãn');
    const made = await put('rec', id, 'Nhãn rất riêng');
    await take('rec', id, made.labelId);
    const audit = await sqlAdmin<{ row: string }>(
      `SELECT audit_event::text AS row FROM ludy_kernel.audit_event WHERE org_id = $1 AND audit_event::text LIKE '%meetings.label.%' AND audit_event::text LIKE $2`,
      [orgId, `%${id}%`],
    );
    expect(audit.rows.length).toBeGreaterThanOrEqual(2);
    const text = audit.rows.map((r) => r.row).join('\n');
    for (const secret of ['rất riêng', 'Họp kiểm toán']) expect(text, secret).not.toContain(secret);
    expect(text).toContain(made.labelId);
  });

  it('a login role cannot edit a label, and the export reader is the worker login\'s alone', async () => {
    const id = await meeting('Họp quyền hạn nhãn');
    await put('rec', id, 'Nhãn quyền');
    const privileges = await sqlAdmin<{ tenant_update: boolean; tenant_exec: boolean; worker_exec: boolean; public_exec: boolean }>(
      `SELECT pg_catalog.has_table_privilege('ludy_tenant', 'ludy_meetings.meeting_label', 'UPDATE') AS tenant_update,
              pg_catalog.has_function_privilege('ludy_tenant', 'ludy_kernel.meeting_label_export_rows()', 'EXECUTE') AS tenant_exec,
              pg_catalog.has_function_privilege('ludy_worker', 'ludy_kernel.meeting_label_export_rows()', 'EXECUTE') AS worker_exec,
              pg_catalog.has_function_privilege('public', 'ludy_kernel.meeting_label_export_rows()', 'EXECUTE') AS public_exec`,
    );
    expect(privileges.rows[0]).toEqual({ tenant_update: false, tenant_exec: false, worker_exec: true, public_exec: false });
  });

  it('lists distinct labels in use on readable non-expired meetings, grouped case-insensitively and sorted most used first, enforcing RLS and limits (#5039)', async () => {
    const oldMeeting = await meeting('Họp cũ', { readers: ['solo'], startedAt: '2026-11-20T03:00:00Z' });
    const midMeeting = await meeting('Họp giữa', { readers: ['solo'], startedAt: '2026-11-22T03:00:00Z' });
    const newMeeting = await meeting('Họp mới', { readers: ['solo'], startedAt: '2026-11-24T03:00:00Z' });
    const orgMeeting = await meeting('Họp chung công ty', { readers: [], visibility: 'org', startedAt: '2026-11-19T03:00:00Z' });
    const hidden = await meeting('Họp kín của Nam', { readers: ['nam'], startedAt: '2026-11-25T03:00:00Z' });
    const expired = await meeting('Họp hết hạn của Solo', { readers: ['solo'], expired: true, startedAt: '2026-11-25T05:00:00Z' });

    await put('rec', oldMeeting, 'Khách A');
    await put('rec', oldMeeting, 'Nhãn Cũ');
    await put('rec', midMeeting, 'khách a');
    await put('rec', newMeeting, 'KHÁCH A');
    await put('rec', newMeeting, 'Nhãn Z');
    await put('rec', newMeeting, 'Nhãn A');
    await put('rec', orgMeeting, 'Chung Công Ty');
    await put('rec', hidden, 'Bí mật riêng');
    await sqlAdmin('INSERT INTO ludy_meetings.meeting_label (org_id, meeting_id, label, created_by) VALUES ($1, $2, $3, $4)', [orgId, expired, 'Nhãn Hết Hạn', users.rec]);

    // Grouped case-insensitively with earliest-seen spelling and first-appearance order on count ties, matching meeting.list + labelsInUse.
    expect(await inUse('solo')).toEqual({
      labels: [
        { label: 'KHÁCH A', count: 3 },
        { label: 'Nhãn Z', count: 1 },
        { label: 'Nhãn A', count: 1 },
        { label: 'Nhãn Cũ', count: 1 },
        { label: 'Chung Công Ty', count: 1 },
      ],
    });
    expect(await inUse('solo', 2)).toEqual({
      labels: [
        { label: 'KHÁCH A', count: 3 },
        { label: 'Nhãn Z', count: 1 },
      ],
    });

    // Owner reads org-visible meetings' labels, never attendees-only or expired meetings.
    expect(await inUse('owner')).toEqual({
      labels: [{ label: 'Chung Công Ty', count: 1 }],
    });

    // Recorder reads their hidden meeting's label and org-visible meeting's label, minus expired.
    const recLabels = (await inUse('rec')).labels.map((l) => l.label);
    expect(recLabels).toContain('Bí mật riêng');
    expect(recLabels).toContain('Chung Công Ty');
    expect(recLabels).not.toContain('Nhãn Hết Hạn');

    // Invalid limits, viewer role, and system context (via ludy_worker pool) are refused.
    await expect(inUse('solo', 0)).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(inUse('solo', 51)).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(inUse('viewer')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(workerRuntime.query('meetings.label.in_use', {}, { actor: { type: 'system', component: 'test.label-in-use' }, orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // A meeting with NULL started_at falls back to created_at (COALESCE(started_at, created_at) DESC, matching meeting_held_idx and meeting.list)
    // instead of floating ahead of newer dated meetings via PostgreSQL NULLS FIRST, and the 200-meeting CTE cap drops older meetings beyond the 200 newest.
    const nullStarted = await meeting('Họp chưa có giờ', { readers: ['solo'], startedAt: null, createdAt: '2026-11-21T03:00:00Z' });
    await put('rec', nullStarted, 'Chưa Ghi Giờ');
    expect((await inUse('solo')).labels.map((l) => l.label)).toEqual([
      'KHÁCH A',
      'Nhãn Z',
      'Nhãn A',
      'Chưa Ghi Giờ',
      'Nhãn Cũ',
      'Chung Công Ty',
    ]);

    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       SELECT $1, ludy_kernel.uuid_v7(), 'Họp mới ' || g, 'vi', '2026-11-26T00:00:00Z'::timestamptz + pg_catalog.make_interval(mins => g), '2026-11-26T01:00:00Z'::timestamptz + pg_catalog.make_interval(mins => g), 3600, $2, 'attendees', 'ready', 'told_at_start', $2, now(), '1.0', current_date - 1, current_date + 365
       FROM pg_catalog.generate_series(1, 200) AS g`,
      [orgId, users.solo],
    );
    expect(await inUse('solo')).toEqual({ labels: [] });

    // A genuinely newer undated meeting (created_at after the 200 dated rows) still enters the 200-meeting window by created_at.
    const recentNullStarted = await meeting('Họp chưa có giờ mới', { readers: ['solo'], startedAt: null, createdAt: '2026-11-27T00:00:00Z' });
    await put('rec', recentNullStarted, 'Chưa Ghi Giờ Mới');
    expect(await inUse('solo')).toEqual({
      labels: [{ label: 'Chưa Ghi Giờ Mới', count: 1 }],
    });
  });

  it('enforces ctx.now Vietnam retention cutoffs across labelAdd, labelRemove, labelList, and labelInUse (#10730)', async () => {
    const retentionDay = vnDay(new Date(Date.now() + 15 * 86_400_000));
    const retentionStartMs = Date.parse(`${retentionDay}T00:00:00Z`) - 7 * 3_600_000;
    const justBeforeCutoff = new Date(retentionStartMs - 1_000);
    const atCutoff = new Date(retentionStartMs);

    const id = await meeting('Họp kiểm tra mốc lưu giữ', { readers: ['other'], textRetentionDate: retentionDay });
    const first = await put('rec', id, 'Nhãn Giữ Hạn');

    // clockNow honors a valid injected ctx.now and falls back cleanly on invalid Date values.
    const fakeCtx = { trx: {} as never, orgId };
    expect(clockNow({ ...fakeCtx, now: justBeforeCutoff })).toBe(justBeforeCutoff);
    expect(Number.isFinite(clockNow({ ...fakeCtx, now: new Date(Number.NaN) }).getTime())).toBe(true);

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // 23:59:59+07:00 on the day before retentionDay: still readable and mutable.
      vi.setSystemTime(justBeforeCutoff);
      expect(await texts('other', id)).toEqual(['Nhãn Giữ Hạn']);
      expect((await inUse('other')).labels.map((l) => l.label)).toContain('Nhãn Giữ Hạn');
      const second = await put('rec', id, 'Trước Nửa Đêm');
      expect(second.created).toBe(true);

      // 00:00:00+07:00 on retentionDay: text_retention_date <= vnDay(now) fails closed everywhere.
      vi.setSystemTime(atCutoff);
      await expect(list('rec', id)).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND' });
      await expect(list('other', id)).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND' });
      await expect(put('rec', id, 'Sau Nửa Đêm')).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND' });
      await expect(take('rec', id, first.labelId)).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND' });
      const expiredInUse = (await inUse('other')).labels.map((l) => l.label);
      expect(expiredInUse).not.toContain('Nhãn Giữ Hạn');
      expect(expiredInUse).not.toContain('Trước Nửa Đêm');
    } finally {
      vi.useRealTimers();
    }
  });

  it('deduplicates and bounds labelsOfMeetings, and guards aggregateLabelsInUse against invalid counts and ties (#10730)', async () => {
    const idA = await meeting('Họp lô A', { readers: [] });
    const idB = await meeting('Họp lô B', { readers: [] });
    const overLimitId = await meeting('Họp vượt ngưỡng thử', { readers: [] });
    for (let i = 1; i <= MEETING_LABELS_MAX; i += 1) await put('rec', idA, `Lô A ${i}`);
    await put('rec', idB, 'Lô B 1');
    await put('rec', idB, 'Lô B 2');
    for (let i = 1; i <= MEETING_LABELS_MAX + 1; i += 1) {
      await sqlAdmin('INSERT INTO ludy_meetings.meeting_label (org_id, meeting_id, label, created_by) VALUES ($1, $2, $3, $4)', [orgId, overLimitId, `Vượt ${i}`, users.rec]);
    }

    const adminPool = createPool({ connectionString: adminUrl, max: 2 });
    try {
      const adminDb = createDb(adminPool);
      await adminDb.transaction().execute(async (trx) => {
        expect((await labelsOfMeetings(trx, orgId, [])).size).toBe(0);
        expect((await labelsOfMeetings(trx, orgId, ['', '   ', '\t'])).size).toBe(0);

        const deduped = await labelsOfMeetings(trx, orgId, [idA, idA.toUpperCase(), `  ${idA}  `, '', '   ', idB, idB]);
        expect(deduped.size).toBe(2);
        expect(deduped.get(idA)).toEqual(['Lô A 1', 'Lô A 2', 'Lô A 3', 'Lô A 4', 'Lô A 5']);
        expect(deduped.get(idB)).toEqual(['Lô B 1', 'Lô B 2']);

        // Repeated meeting IDs collapse to uniqueIds.length === 1, so the SQL query is capped at 1 * MEETING_LABELS_MAX rows.
        const bounded = await labelsOfMeetings(trx, orgId, [overLimitId, overLimitId.toUpperCase(), ` ${overLimitId} `]);
        expect(bounded.get(overLimitId)).toHaveLength(MEETING_LABELS_MAX);
      });
    } finally {
      await adminPool.end();
      await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2', [orgId, overLimitId]);
    }

    expect(
      aggregateLabelsInUse(
        [
          { label: 'Bị Bỏ 0', uses: 0, first_ord: 1 },
          { label: 'Bị Bỏ Âm', uses: -2, first_ord: 1 },
          { label: 'Bị Bỏ NaN', uses: Number.NaN, first_ord: 1 },
          { label: 'Zeta', uses: 2, first_ord: -5 },
          { label: 'Beta', uses: 2, first_ord: -1 },
          { label: 'Alpha', uses: 2, first_ord: 5 },
          { label: 'Gamma', uses: 2, first_ord: Number.POSITIVE_INFINITY },
          { label: 'alpha', uses: 1, first_ord: 1 },
        ],
        10,
      ),
    ).toEqual([
      { label: 'alpha', count: 3 },
      { label: 'Beta', count: 2 },
      { label: 'Zeta', count: 2 },
      { label: 'Gamma', count: 2 },
    ]);
  });

  it('serializes concurrent labelAdd and labelRemove under the org-scoped advisory lock and fails closed on concurrent delete or expiry (#10730)', async () => {
    const settle = <T>(promise: Promise<T>) =>
      promise.then(
        (value) => ({ ok: true as const, value }),
        (err: unknown) => ({ ok: false as const, err }),
      );

    const waitForLockWaiters = async (blockingPid: number, expectedCount = 1): Promise<void> => {
      for (let i = 0; i < 80; i += 1) {
        const res = await sqlAdmin<{ n: string }>(
          `SELECT count(*)::text AS n
           FROM pg_catalog.pg_stat_activity
           WHERE datname = $1
             AND wait_event_type = 'Lock'
             AND $2::int = ANY(pg_catalog.pg_blocking_pids(pid))`,
          [dbName, blockingPid],
        );
        if (Number(res.rows[0]?.n ?? 0) >= expectedCount) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`Timed out waiting for ${expectedCount} label command(s) to block on advisory lock`);
    };

    const withAdvisoryLock = async (lockKey: string, fn: (client: pg.Client, pid: number) => Promise<void>): Promise<void> => {
      const locker = new pg.Client({ connectionString: adminUrl });
      await locker.connect();
      try {
        await locker.query('BEGIN');
        const pidRes = await locker.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid');
        const pid = pidRes.rows[0]?.pid;
        if (pid === undefined) throw new Error('Missing locker backend pid');
        await locker.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))', [lockKey]);
        await fn(locker, pid);
        await locker.query('COMMIT');
      } finally {
        await locker.query('ROLLBACK').catch(() => undefined);
        await locker.end();
      }
    };

    // 1. Advisory lock is org-scoped: another org's lock on the same meetingId does not block this org.
    const expiringId = await meeting('Họp khóa theo tổ chức', { readers: [] });
    await withAdvisoryLock(meetingLabelLockKey(randomUUID(), expiringId), async () => {
      const added = await put('rec', expiringId, 'Khác Tổ Chức');
      expect(added.created).toBe(true);
    });

    // 2. Concurrent retention expiry while labelAdd waits on the advisory lock fails closed with MEETING_NOT_FOUND.
    let pendingAdd!: Promise<{ ok: true; value: LabelAdded } | { ok: false; err: unknown }>;
    await withAdvisoryLock(meetingLabelLockKey(orgId, expiringId), async (locker, pid) => {
      pendingAdd = settle(put('rec', expiringId, 'Sau Hết Hạn'));
      await waitForLockWaiters(pid, 1);
      await locker.query(`UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 2 WHERE org_id = $1 AND id = $2`, [orgId, expiringId]);
    });
    expect(await pendingAdd).toMatchObject({ ok: false, err: { code: 'MEETING_NOT_FOUND' } });

    // 3. Concurrent meeting delete while labelRemove waits on the advisory lock fails closed with MEETING_NOT_FOUND.
    const deletingId = await meeting('Họp xóa đồng thời nhãn', { readers: [] });
    const toDelete = await put('rec', deletingId, 'Nhãn Sắp Xóa');
    let pendingRemove!: Promise<{ ok: true; value: LabelRemoved } | { ok: false; err: unknown }>;
    await withAdvisoryLock(meetingLabelLockKey(orgId, deletingId), async (locker, pid) => {
      pendingRemove = settle(take('rec', deletingId, toDelete.labelId));
      await waitForLockWaiters(pid, 1);
      await locker.query('DELETE FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2', [orgId, deletingId]);
    });
    expect(await pendingRemove).toMatchObject({ ok: false, err: { code: 'MEETING_NOT_FOUND' } });

    // 4. Concurrent case-variant duplicate adds and concurrent adds at the 5-label limit serialize cleanly.
    const raceId = await meeting('Họp đua gắn nhãn', { readers: [] });
    await put('rec', raceId, 'Nhãn 1');
    await put('rec', raceId, 'Nhãn 2');
    await put('rec', raceId, 'Nhãn 3');

    const [dupA, dupB] = await Promise.all([put('rec', raceId, 'trùng nhau'), put('rec', raceId, 'TRÙNG NHAU')]);
    expect(dupA.labelId).toBe(dupB.labelId);
    expect([dupA.created, dupB.created].sort()).toEqual([false, true]);

    const raceAtLimit = await Promise.allSettled([put('rec', raceId, 'Nhãn 5A'), put('rec', raceId, 'Nhãn 5B')]);
    const fulfilled = raceAtLimit.filter((r) => r.status === 'fulfilled');
    const rejected = raceAtLimit.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'MEETING_LABEL_LIMIT' });
    expect(await texts('rec', raceId)).toHaveLength(MEETING_LABELS_MAX);

    // 5. Concurrent remove and add at the limit serialize under the shared advisory lock without exceeding MEETING_LABELS_MAX.
    let queuedRemove!: Promise<{ ok: true; value: LabelRemoved } | { ok: false; err: unknown }>;
    let queuedAdd!: Promise<{ ok: true; value: LabelAdded } | { ok: false; err: unknown }>;
    await withAdvisoryLock(meetingLabelLockKey(orgId, raceId), async (_locker, pid) => {
      queuedRemove = settle(take('rec', raceId, dupA.labelId));
      queuedAdd = settle(put('rec', raceId, 'Nhãn Thay Thế'));
      await waitForLockWaiters(pid, 2);
    });
    const [removedResult, addResult] = await Promise.all([queuedRemove, queuedAdd]);
    expect(removedResult).toEqual({ ok: true, value: { meetingId: raceId, labelId: dupA.labelId } });
    if (addResult.ok) {
      expect(addResult.value.created).toBe(true);
      expect(await texts('rec', raceId)).toHaveLength(MEETING_LABELS_MAX);
    } else {
      expect(addResult.err).toMatchObject({ code: 'MEETING_LABEL_LIMIT' });
      expect(await texts('rec', raceId)).toHaveLength(MEETING_LABELS_MAX - 1);
    }
  });
});
