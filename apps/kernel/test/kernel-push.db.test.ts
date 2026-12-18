// SPDX-License-Identifier: AGPL-3.0-only
// Browser push for the kernel's notifications on PostgreSQL 17 (#3736): a notice of a pushed kind (meetings.summary_ready) reaches the devices a member subscribed once for every app, through
// kernel.push.pending (what an event's dispatch wrote) and kernel.push.targets (system); the one mute switch, a read or old notice, a disabled account, a member who left and a kind that is not pushed
// get nothing; the line and path carry no text of the subject. The subscriptions themselves (limits, ownership, answers recorded) are covered with Social's in social-push.db.test.ts. The sender is a fake
// that records each request. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { PUSH_EVENTS, PUSH_KINDS, PUSH_MAX_AGE_HOURS, createOrg, kernelCommands, kernelQueries, upsertIdentity, type PushTargets } from '@ludy/kernel';
import { HR_NOTIFYING_EVENTS, MORNING_KIND, SUMMARY_READY_EVENT, SUMMARY_READY_KIND, TRACKER_ALERT_EVENT, TRACKER_ALERT_KIND, WEEKLY_KIND } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { createPushSender, generateVapidKeys, loadVapidKeys, runPushJob, type PushSender } from '../src/web-push.ts';
import { TEST_MANIFESTS } from './manifests.ts';
import { contextToken } from './context-token.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function browserKeys() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') };
}
const endpoint = () => `https://push.example.com/send/${randomUUID()}`;

suite('kernel browser push on PostgreSQL (#3736)', () => {
  const dbName = `ludy_test_kernel_push_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let workerPool: pg.Pool;
  let worker: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const system = { type: 'system' as const, component: 'test' };

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const one = async <T extends pg.QueryResultRow>(text: string, values: unknown[]) => admin(async (c) => (await c.query<T>(text, values)).rows);

  async function person(name: string) {
    return upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@push.test`, name: null });
  }
  type Org = { orgId: string; slug: string; owner: string; member: string };
  async function org(): Promise<Org> {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const member = await person('member');
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]));
    const slug = (await one<{ slug: string }>('SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1', [orgId]))[0]?.slug as string;
    return { orgId, slug, owner, member };
  }
  const exec = <O>(o: Org, user: string, name: string, input: unknown) => rt.execute<O>(name, input, { actor: asUser(user), orgId: o.orgId });
  const subscribe = (o: Org, user: string) => exec<{ id: string }>(o, user, 'kernel.push.subscribe', { endpoint: endpoint(), ...browserKeys(), label: 'Chrome trên Windows' });
  async function seedMeeting(
    o: Org,
    recorder: string,
    opts: { visibility?: 'attendees' | 'org'; readers?: string[]; textRetentionDays?: number } = {},
  ): Promise<string> {
    const meetingId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
         VALUES ($1, $2, 'Họp tuần', 'vi', '2026-11-10T03:00:00Z', '2026-11-10T03:30:00Z', 1800, $3, $4, 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + $5::int)`,
        [o.orgId, meetingId, recorder, opts.visibility ?? 'attendees', opts.textRetentionDays ?? 365],
      ),
    );
    for (const reader of opts.readers ?? []) {
      await admin((c) => c.query('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [o.orgId, randomUUID(), meetingId, reader]));
    }
    return meetingId;
  }
  // A notice as notifyMembers writes it, with or without an outbox event.
  async function notice(
    o: Org,
    user: string,
    opts: { kind?: string; eventId?: string | null; subjectType?: string | null; subjectId?: string | null; detail?: Record<string, string>; hoursAgo?: number } = {},
  ) {
    const id = randomUUID();
    const kind = opts.kind ?? SUMMARY_READY_KIND;
    const subjectType = opts.subjectType === undefined ? 'meetings.meeting' : opts.subjectType;
    const subjectId =
      opts.subjectId !== undefined
        ? opts.subjectId
        : subjectType === 'meetings.meeting' && (kind === SUMMARY_READY_KIND || kind === TRACKER_ALERT_KIND)
          ? await seedMeeting(o, user)
          : randomUUID();
    const eventId = opts.eventId === undefined ? randomUUID() : opts.eventId;
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.notification (org_id, id, user_id, kind, dedupe_key, event_id, subject_type, subject_id, detail, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, now() - make_interval(hours => $10::int))`,
        [o.orgId, id, user, kind, `test:${id}`, eventId, subjectType, subjectId, JSON.stringify(opts.detail ?? {}), opts.hoursAgo ?? 0],
      ),
    );
    return { id, subjectId };
  }
  const targets = (o: Org, notificationId: string) => worker.query<PushTargets | null>('kernel.push.targets', { notificationId }, { actor: system, orgId: o.orgId });
  const pending = (o: Org, eventId: string) => worker.query<string[]>('kernel.push.pending', { eventId }, { actor: system, orgId: o.orgId });

  function fakeService(statusOf: (url: string) => number = () => 201) {
    const pair = generateVapidKeys();
    const keys = loadVapidKeys({ VAPID_PUBLIC_KEY: pair.publicKey, VAPID_PRIVATE_KEY: pair.privateKey, VAPID_SUBJECT: 'mailto:ops@push.test' });
    if (!keys) throw new Error('no keys');
    const requests: { url: string }[] = [];
    const sender: PushSender = createPushSender(keys, {
      request: async (url) => {
        requests.push({ url });
        return { url, status: statusOf(url), contentType: null, body: Buffer.alloc(0), truncated: false };
      },
    });
    const payloads: string[] = [];
    return { sender: { publicKey: sender.publicKey, send: async (s: Parameters<PushSender['send']>[0], payload: string) => (payloads.push(payload), sender.send(s, payload)) } satisfies PushSender, requests, payloads };
  }
  const push = (sender: PushSender, o: Org, notificationId: string) => runPushJob({ runtime: worker, sender, brand: 'Ludy', source: 'kernel' }, { orgId: o.orgId, notificationId });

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
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    appUrl = app.toString();
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    const registry = { commands: [...kernelCommands], queries: [...kernelQueries({ inboundDomain: null })] };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registry);
    const asWorker = new URL(adminUrl);
    asWorker.username = 'ludy_worker';
    asWorker.password = 'test-worker-pw';
    workerUrl = asWorker.toString();
    workerPool = createPool({ connectionString: workerUrl, max: 2 });
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registry);
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('pushes a meetings notice to the devices the member subscribed once, with a fixed line and the meeting path and no text of it', async () => {
    const o = await org();
    await subscribe(o, o.member);
    await subscribe(o, o.member);
    const n = await notice(o, o.member);
    const t = await targets(o, n.id);
    expect(t?.subscriptions).toHaveLength(2);
    expect(t).toMatchObject({ line: PUSH_KINDS.get(SUMMARY_READY_KIND)?.line, path: `/${o.slug}/meetings/${n.subjectId}`, tag: `${SUMMARY_READY_KIND}:${n.subjectId}` });
    const service = fakeService();
    expect(await push(service.sender, o, n.id)).toEqual({ sent: 2, gone: 0, failed: 0 });
    expect(service.requests).toHaveLength(2);
    expect(JSON.parse(service.payloads[0] as string)).toEqual({ title: 'Ludy', body: PUSH_KINDS.get(SUMMARY_READY_KIND)?.line, url: `/${o.slug}/meetings/${n.subjectId}`, tag: `${SUMMARY_READY_KIND}:${n.subjectId}` });
    // The answers are recorded on the kernel's table: last used set, a 410 deletes.
    const used = await one<{ used: boolean }>('SELECT last_used_at IS NOT NULL AS used FROM ludy_kernel.push_subscription WHERE org_id = $1', [o.orgId]);
    expect(used.every((r) => r.used)).toBe(true);
    const gone = fakeService(() => 410);
    expect(await push(gone.sender, o, n.id)).toEqual({ sent: 0, gone: 2, failed: 0 });
    expect(await one('SELECT 1 FROM ludy_kernel.push_subscription WHERE org_id = $1', [o.orgId])).toHaveLength(0);
  });

  it('pushes meetings.morning with a fixed line and /<slug>/meetings path, zero title/count leak, and respects mute and read (#4082)', async () => {
    expect([...PUSH_EVENTS]).toEqual([SUMMARY_READY_EVENT, TRACKER_ALERT_EVENT, ...HR_NOTIFYING_EVENTS]);
    const o = await org();
    await subscribe(o, o.member);
    const n = await notice(o, o.member, {
      kind: MORNING_KIND,
      eventId: null,
      subjectType: null,
      subjectId: null,
      detail: { count: '3', title: 'Secret Board Meeting' },
    });
    const t = await targets(o, n.id);
    expect(t?.subscriptions).toHaveLength(1);
    expect(t).toMatchObject({ line: 'Hôm nay bạn có sự kiện trong lịch', path: `/${o.slug}/meetings`, tag: `${MORNING_KIND}:${n.id}` });
    const service = fakeService();
    expect(await push(service.sender, o, n.id)).toEqual({ sent: 1, gone: 0, failed: 0 });
    const sentPayload = JSON.parse(service.payloads[0] as string) as { title: string; body: string; url: string; tag: string };
    expect(sentPayload).toEqual({ title: 'Ludy', body: 'Hôm nay bạn có sự kiện trong lịch', url: `/${o.slug}/meetings`, tag: `${MORNING_KIND}:${n.id}` });
    expect(JSON.stringify(sentPayload)).not.toContain('Secret Board Meeting');
    expect(JSON.stringify(sentPayload)).not.toContain('count');
    // Event-based pending reads never pick up cron-triggered notifications without event_id.
    expect(await pending(o, randomUUID())).toEqual([]);
    // Muting meetings.morning skips push even for an existing unread notice.
    await exec(o, o.member, 'kernel.notification.mute', { kind: MORNING_KIND, muted: true });
    expect(await targets(o, n.id)).toBeNull();
    expect(await push(fakeService().sender, o, n.id)).toEqual({ sent: 0, gone: 0, failed: 0 });
    await exec(o, o.member, 'kernel.notification.mute', { kind: MORNING_KIND, muted: false });
    expect(await targets(o, n.id)).not.toBeNull();
    // Marking the notice read skips push.
    await exec(o, o.member, 'kernel.notification.read', { ids: [n.id] });
    expect(await targets(o, n.id)).toBeNull();
  });

  it('pushes meetings.weekly with a fixed line and the "this week" card path, no number and no title in the push, and respects mute and read (#4967)', async () => {
    const o = await org();
    await subscribe(o, o.member);
    const n = await notice(o, o.member, {
      kind: WEEKLY_KIND,
      eventId: null,
      subjectType: null,
      subjectId: null,
      detail: { meetings: '3', decisions: '4', open: '5', overdue: '2', cut: '0', title: 'Secret Board Meeting' },
    });
    const t = await targets(o, n.id);
    expect(t?.subscriptions).toHaveLength(1);
    expect(t).toMatchObject({ line: 'Tổng kết các cuộc họp tuần qua đã sẵn sàng', path: `/${o.slug}/meetings?tool=digest`, tag: `${WEEKLY_KIND}:${n.id}` });
    const service = fakeService();
    expect(await push(service.sender, o, n.id)).toEqual({ sent: 1, gone: 0, failed: 0 });
    const sentPayload = JSON.parse(service.payloads[0] as string) as { title: string; body: string; url: string; tag: string };
    expect(sentPayload).toEqual({ title: 'Ludy', body: 'Tổng kết các cuộc họp tuần qua đã sẵn sàng', url: `/${o.slug}/meetings?tool=digest`, tag: `${WEEKLY_KIND}:${n.id}` });
    expect(JSON.stringify(sentPayload)).not.toContain('Secret Board Meeting');
    // Muting meetings.weekly skips push even for an existing unread notice; marking it read skips it too.
    await exec(o, o.member, 'kernel.notification.mute', { kind: WEEKLY_KIND, muted: true });
    expect(await targets(o, n.id)).toBeNull();
    await exec(o, o.member, 'kernel.notification.mute', { kind: WEEKLY_KIND, muted: false });
    expect(await targets(o, n.id)).not.toBeNull();
    await exec(o, o.member, 'kernel.notification.read', { ids: [n.id] });
    expect(await targets(o, n.id)).toBeNull();
  });

  it('names what an event wrote: unread, of a pushed kind, within the day, and nothing for another event', async () => {
    const o = await org();
    const eventId = randomUUID();
    const fresh = await notice(o, o.member, { eventId });
    await notice(o, o.owner, { eventId, kind: 'kernel.task_assigned' });
    await notice(o, o.owner, { eventId, hoursAgo: PUSH_MAX_AGE_HOURS + 1 });
    const read = await notice(o, o.owner, { eventId });
    await admin((c) => c.query('UPDATE ludy_kernel.notification SET read_at = now() WHERE org_id = $1 AND id = $2', [o.orgId, read.id]));
    await notice(o, o.owner);
    expect(await pending(o, eventId)).toEqual([fresh.id]);
    expect(await pending(o, randomUUID())).toEqual([]);
  });

  it('pushes nothing for the one switch turned off, a read or old notice, another kind, a disabled account or a member who left', async () => {
    const o = await org();
    await subscribe(o, o.member);
    await subscribe(o, o.owner);
    // A kind that is not pushed.
    expect(await targets(o, (await notice(o, o.member, { kind: 'kernel.task_assigned' })).id)).toBeNull();
    // Turned off after the row was written: nothing, and back on, pushed again.
    const muted = await notice(o, o.member);
    await exec(o, o.member, 'kernel.notification.mute', { kind: SUMMARY_READY_KIND, muted: true });
    expect(await targets(o, muted.id)).toBeNull();
    expect(await push(fakeService().sender, o, muted.id)).toEqual({ sent: 0, gone: 0, failed: 0 });
    await exec(o, o.member, 'kernel.notification.mute', { kind: SUMMARY_READY_KIND, muted: false });
    expect(await targets(o, muted.id)).not.toBeNull();
    // Read, or older than a day.
    const read = await notice(o, o.owner);
    await exec(o, o.owner, 'kernel.notification.read', { ids: [read.id] });
    expect(await targets(o, read.id)).toBeNull();
    expect(await targets(o, (await notice(o, o.owner, { hoursAgo: PUSH_MAX_AGE_HOURS + 1 })).id)).toBeNull();
    // A disabled account: nothing; the subscription stays for when it is enabled again.
    const n = await notice(o, o.owner);
    await admin((c) => c.query('UPDATE ludy_kernel.user_account SET disabled_at = now() WHERE id = $1', [o.owner]));
    expect(await targets(o, n.id)).toBeNull();
    await admin((c) => c.query('UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id = $1', [o.owner]));
    expect(await targets(o, n.id)).not.toBeNull();
    // A member who left: the subscriptions go with the membership.
    const left = await notice(o, o.member);
    expect(await targets(o, left.id)).not.toBeNull();
    await admin((c) => c.query('DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2', [o.orgId, o.member]));
    expect(await targets(o, left.id)).toBeNull();
    expect(await one('SELECT 1 FROM ludy_kernel.push_subscription WHERE org_id = $1 AND user_id = $2', [o.orgId, o.member])).toHaveLength(0);
  });

  it('reads each member own subscriptions only: a notice reaches its own member devices, never another member', async () => {
    const o = await org();
    await subscribe(o, o.owner);
    const n = await notice(o, o.member);
    // The member has no device; the owner has one, and is not the notice's member.
    expect(await targets(o, n.id)).toBeNull();
    const own = await notice(o, o.owner);
    expect((await targets(o, own.id))?.subscriptions).toHaveLength(1);
  });

  it('keeps member A subscriptions from member B of the same org, in the commands and below them in the table (member contexts, as the API)', async () => {
    const o = await org();
    const b = await person('other-member');
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [o.orgId, b]));
    const a = await subscribe(o, o.member);
    const bRow = await subscribe(o, b);
    // The commands: B lists none of A's, cannot remove A's by id, and removing "its own" endpoint touches only its row.
    const aEndpoint = (await one<{ endpoint: string }>('SELECT endpoint FROM ludy_kernel.push_subscription WHERE id = $1', [a.id]))[0]?.endpoint as string;
    expect((await rt.query<{ devices: { id: string }[] }>('kernel.push.devices', { endpoint: aEndpoint }, { actor: asUser(b), orgId: o.orgId })).devices.map((d) => d.id)).toEqual([bRow.id]);
    expect(await exec(o, b, 'kernel.push.unsubscribe', { id: a.id })).toEqual({ removed: 0 });
    expect(await exec(o, b, 'kernel.push.unsubscribe', { endpoint: aEndpoint })).toEqual({ removed: 0 });
    // The table's own policy: in B's context a read, update and delete reach only B's row; an insert or a move of a row to A is refused.
    const asApp = async <T>(user: string, fn: (c: pg.Client) => Promise<T>) => {
      const client = new pg.Client({ connectionString: appUrl });
      await client.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [o.orgId, contextToken(user, o.orgId)]);
        return await fn(client);
      } finally {
        await client.query('ROLLBACK').catch(() => {});
        await client.end();
      }
    };
    expect((await asApp(b, (c) => c.query('SELECT id, endpoint, p256dh, auth FROM ludy_kernel.push_subscription'))).rows.map((r) => r.id)).toEqual([bRow.id]);
    expect(await asApp(b, async (c) => (await c.query('UPDATE ludy_kernel.push_subscription SET failure_count = 9 WHERE id = $1', [a.id])).rowCount)).toBe(0);
    expect(await asApp(b, async (c) => (await c.query('DELETE FROM ludy_kernel.push_subscription WHERE id = $1', [a.id])).rowCount)).toBe(0);
    await expect(asApp(b, (c) => c.query('INSERT INTO ludy_kernel.push_subscription (org_id, user_id, endpoint, p256dh, auth) VALUES ($1, $2, $3, $4, $5)', [o.orgId, o.member, endpoint(), browserKeys().p256dh, browserKeys().auth]))).rejects.toThrow(/row-level security/);
    expect((await one<{ failure_count: number }>('SELECT failure_count FROM ludy_kernel.push_subscription WHERE id = $1', [a.id]))[0]?.failure_count).toBe(0);
  });

  it('lets the login roles change a subscription only through the commands: no UPDATE of the endpoint or owner, no table grant to the worker', async () => {
    const grants = await one<{ column_name: string; ok: boolean }>(
      "SELECT c.column_name, has_column_privilege('ludy_tenant', 'ludy_kernel.push_subscription', c.column_name, 'UPDATE') AS ok FROM information_schema.columns c WHERE c.table_schema = 'ludy_kernel' AND c.table_name = 'push_subscription' ORDER BY c.column_name",
      [],
    );
    expect(grants.filter((g) => g.ok).map((g) => g.column_name)).toEqual(['auth', 'failure_count', 'last_used_at', 'p256dh', 'user_agent']);
    // The login roles hold no table privilege of their own: they write through ludy_tenant, whose rows the policies fence.
    const own = await one<{ role: string; priv: string }>(
      "SELECT r.rolname AS role, p.priv FROM pg_roles r CROSS JOIN (VALUES ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) p(priv) WHERE r.rolname IN ('ludy_app', 'ludy_worker') AND has_table_privilege(r.oid, 'ludy_kernel.push_subscription', p.priv) AND NOT pg_has_role(r.oid, 'ludy_tenant', 'MEMBER')",
      [],
    );
    expect(own).toEqual([]);
    expect(await one("SELECT 1 FROM pg_policies WHERE schemaname = 'ludy_kernel' AND tablename = 'push_subscription' AND policyname = 'own_push_subscription' AND permissive = 'RESTRICTIVE'", [])).toHaveLength(1);
    // TRUNCATE is no tenant privilege.
    expect((await one<{ ok: boolean }>("SELECT has_table_privilege('ludy_tenant', 'ludy_kernel.push_subscription', 'TRUNCATE') AS ok", []))[0]?.ok).toBe(false);
  });

  it('keeps the bookkeeping to the system and the member commands to users', async () => {
    const o = await org();
    const n = await notice(o, o.member);
    await expect(rt.query('kernel.push.targets', { notificationId: n.id }, { actor: asUser(o.owner), orgId: o.orgId })).rejects.toMatchObject({ status: 403 });
    await expect(rt.query('kernel.push.pending', { eventId: randomUUID() }, { actor: asUser(o.owner), orgId: o.orgId })).rejects.toMatchObject({ status: 403 });
    await expect(worker.execute('kernel.push.subscribe', { endpoint: endpoint(), ...browserKeys() }, { actor: system, orgId: o.orgId })).rejects.toMatchObject({ status: 403 });
  });

  it('re-checks meeting read access for meetings.summary_ready and meetings.tracker_alert before returning push targets (#4589)', async () => {
    const o = await org();
    const other = await org();
    await subscribe(o, o.owner);
    await subscribe(o, o.member);

    // 1. Active recorder receives push targets for meetings.summary_ready; deleting the meeting, expiring text_retention_date,
    //    turning off meetings app, demoting to viewer, or lacking a valid meeting subject drops the push targets.
    const summaryMeetingId = await seedMeeting(o, o.owner);
    const summaryNotice = await notice(o, o.owner, { kind: SUMMARY_READY_KIND, subjectId: summaryMeetingId });
    expect((await targets(o, summaryNotice.id))?.path).toBe(`/${o.slug}/meetings/${summaryMeetingId}`);

    // Missing/non-meeting subject fails closed.
    const missingSubject = await notice(o, o.owner, { kind: SUMMARY_READY_KIND, subjectType: null, subjectId: null });
    expect(await targets(o, missingSubject.id)).toBeNull();
    const wrongSubject = await notice(o, o.owner, { kind: SUMMARY_READY_KIND, subjectType: 'kernel.proposal', subjectId: summaryMeetingId });
    expect(await targets(o, wrongSubject.id)).toBeNull();

    // Cross-org meeting id is never readable.
    const foreignMeetingId = await seedMeeting(other, other.owner, { visibility: 'org' });
    const crossOrgNotice = await notice(o, o.owner, { kind: SUMMARY_READY_KIND, subjectId: foreignMeetingId });
    expect(await targets(o, crossOrgNotice.id)).toBeNull();

    // Expired text retention date hides the meeting.
    await admin((c) => c.query('UPDATE ludy_meetings.meeting SET text_retention_date = current_date WHERE org_id = $1 AND id = $2', [o.orgId, summaryMeetingId]));
    expect(await targets(o, summaryNotice.id)).toBeNull();
    await admin((c) => c.query('UPDATE ludy_meetings.meeting SET text_retention_date = current_date + 365 WHERE org_id = $1 AND id = $2', [o.orgId, summaryMeetingId]));
    expect(await targets(o, summaryNotice.id)).not.toBeNull();

    // Turning meetings off in tenant.apps_off blocks meeting-scoped push targets.
    await admin((c) => c.query("UPDATE ludy_kernel.tenant SET apps_off = ARRAY['meetings'] WHERE org_id = $1", [o.orgId]));
    expect(await targets(o, summaryNotice.id)).toBeNull();
    await admin((c) => c.query("UPDATE ludy_kernel.tenant SET apps_off = '{}' WHERE org_id = $1", [o.orgId]));
    expect(await targets(o, summaryNotice.id)).not.toBeNull();

    // Deleted meeting drops push targets and sends nothing.
    await admin((c) => c.query('DELETE FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2', [o.orgId, summaryMeetingId]));
    expect(await targets(o, summaryNotice.id)).toBeNull();
    expect(await push(fakeService().sender, o, summaryNotice.id)).toEqual({ sent: 0, gone: 0, failed: 0 });

    // 2. Explicit meeting_reader on an attendees-only meeting: receives push when active, loses push if removed or demoted to viewer.
    const attendeesMeetingId = await seedMeeting(o, o.owner, { visibility: 'attendees', readers: [o.member] });
    const readerNotice = await notice(o, o.member, { kind: TRACKER_ALERT_KIND, subjectId: attendeesMeetingId });
    expect((await targets(o, readerNotice.id))?.path).toBe(`/${o.slug}/meetings/${attendeesMeetingId}`);
    expect((await targets(o, readerNotice.id))?.line).toBe(PUSH_KINDS.get(TRACKER_ALERT_KIND)?.line);

    // Demoted to viewer: excluded even while meeting_reader row still exists.
    await admin((c) => c.query("UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2", [o.orgId, o.member]));
    expect(await targets(o, readerNotice.id)).toBeNull();
    await admin((c) => c.query("UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2", [o.orgId, o.member]));
    expect(await targets(o, readerNotice.id)).not.toBeNull();

    // Removed from meeting_reader: excluded immediately before send.
    await admin((c) => c.query('DELETE FROM ludy_meetings.meeting_reader WHERE org_id = $1 AND meeting_id = $2 AND user_id = $3', [o.orgId, attendeesMeetingId, o.member]));
    expect(await targets(o, readerNotice.id)).toBeNull();
    expect(await push(fakeService().sender, o, readerNotice.id)).toEqual({ sent: 0, gone: 0, failed: 0 });

    // 3. Org-visible meeting: whole-org member receives push; once scoped to a single legal entity, push is excluded.
    const orgMeetingId = await seedMeeting(o, o.owner, { visibility: 'org' });
    const orgNotice = await notice(o, o.member, { kind: TRACKER_ALERT_KIND, subjectId: orgMeetingId });
    expect(await targets(o, orgNotice.id)).not.toBeNull();
    const branchId = randomUUID();
    await admin((c) => c.query("INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, 'Chi nhánh', 'branch', $3)", [o.orgId, branchId, o.owner]));
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.role_assignment (org_id, id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, $3, 'external_accountant', $4, $5)", [
        o.orgId,
        randomUUID(),
        o.member,
        branchId,
        o.owner,
      ]),
    );
    expect(await targets(o, orgNotice.id)).toBeNull();

    // 4. SQL definer hardening for ludy_meetings.can_read_meeting_for_push: worker-only, pinned search_path, requires matching system context.
    const proc = (
      await one<{ secdef: boolean; config: string[] | null; pub: boolean; app: boolean; tenant: boolean; workerExec: boolean }>(
        `SELECT p.prosecdef AS secdef,
                p.proconfig AS config,
                has_function_privilege('public', p.oid, 'EXECUTE') AS pub,
                has_function_privilege('ludy_app', p.oid, 'EXECUTE') AS app,
                has_function_privilege('ludy_tenant', p.oid, 'EXECUTE') AS tenant,
                has_function_privilege('ludy_worker', p.oid, 'EXECUTE') AS "workerExec"
         FROM pg_catalog.pg_proc p
         WHERE p.oid = 'ludy_meetings.can_read_meeting_for_push(uuid, uuid, uuid, timestamptz)'::regprocedure`,
        [],
      )
    )[0];
    expect(proc).toMatchObject({ secdef: true, pub: false, app: false, tenant: false, workerExec: true });
    expect(proc?.config).toContain('search_path=pg_catalog, pg_temp');

    const wClient = new pg.Client({ connectionString: workerUrl });
    await wClient.connect();
    try {
      await expect(wClient.query('SELECT ludy_meetings.can_read_meeting_for_push($1::uuid, $2::uuid, $3::uuid, now())', [o.orgId, orgMeetingId, o.owner])).rejects.toThrow(/NO_CONTEXT/);
      await wClient.query('BEGIN');
      await wClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [other.orgId]);
      await expect(wClient.query('SELECT ludy_meetings.can_read_meeting_for_push($1::uuid, $2::uuid, $3::uuid, now())', [o.orgId, orgMeetingId, o.owner])).rejects.toThrow(/NO_CONTEXT/);
      await wClient.query('ROLLBACK');
    } finally {
      await wClient.end();
    }
  });
});
