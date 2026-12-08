// SPDX-License-Identifier: AGPL-3.0-only
// ludy_meetings.automation_meeting_reader against what a member reads through the app (#7134, of #7090) on PostgreSQL 17: for every row of the matrix below the worker's check and the app read path
// (meetings.result.get under the member's own sealed context, which is what the policies meeting_read and meeting_result_read decide) give the same answer, and nothing is readable to the check that the app path
// refuses. The matrix: the recorder, an explicit reader, an owner, an admin, a plain member and a member with an org-wide role assignment on an org-visible meeting; a member limited to one legal entity, a viewer, a
// non-member and a removed member; a private meeting; minutes that are not published; an org that is offboarding. A member's legal-entity scope is a property of the member (their role assignments), not of the
// meeting: a meeting has no legal entity. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const MEETING_TITLE = 'Họp chốt giá riêng cho khách Bình Minh';
// Everyone, and who joins the org as what (the owner makes the org; `outsider` never joins; `removed` joins and is removed in the last test).
const PEOPLE = ['owner', 'admin', 'recorder', 'member', 'wide', 'scoped', 'scopedReader', 'plainReader', 'viewer', 'removed', 'outsider'] as const;
const JOINED: ReadonlyArray<readonly [string, 'admin' | 'member' | 'viewer']> = [
  ['admin', 'admin'],
  ['recorder', 'member'],
  ['member', 'member'],
  ['wide', 'member'],
  ['scoped', 'member'],
  ['scopedReader', 'member'],
  ['plainReader', 'member'],
  ['viewer', 'viewer'],
  ['removed', 'member'],
];

suite('automation_meeting_reader against the app read path (#7134, of #7090)', () => {
  const dbName = `ludy_test_meeting_reader_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let runtime: Runtime;
  const users: Record<string, string> = {};
  const emails: Record<string, string> = {};
  let orgId = '';
  let entityId = '';

  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const, sessionId: randomUUID() });
  const asMfa = (who: string) => ({ ...asUser(who), aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => admin((c) => c.query<R>(text, params)).then((r) => r.rows);

  // A meeting of `recorder`, with published minutes unless asked otherwise; org-visible or private (attendees only).
  async function seedMeeting(opts: { visibility: 'org' | 'attendees'; published?: boolean }): Promise<string> {
    const meetingId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, $4, 'vi', now(), now() + interval '30 minutes', 1800, $3, $5, 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
      [orgId, meetingId, users.recorder, MEETING_TITLE, opts.visibility],
    );
    if (opts.published !== false) {
      await sqlAdmin(
        `INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage) VALUES ($1, $2, 'Hai bên chốt giá và hẹn gửi báo giá.', '[]'::jsonb, 'manual', 'published')`,
        [orgId, meetingId],
      );
    }
    return meetingId;
  }
  const addReader = (meetingId: string, who: string) =>
    sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [orgId, randomUUID(), meetingId, users[who]]);
  // What the check says (the worker's login) and what the member reads through the app: the published minutes of the meeting, as meetings.result.get gives them under the member's own sealed context. Anything that
  // refuses the member (not a member, the meeting hidden by the policies, no published minutes) is "cannot read".
  const checkSays = async (who: string, meetingId: string): Promise<boolean> =>
    (await workerPool.query<{ ok: boolean }>('SELECT ludy_meetings.automation_meeting_reader($1::uuid, $2::uuid, $3::uuid) AS ok', [orgId, meetingId, users[who]])).rows[0]?.ok === true;
  const appReads = async (who: string, meetingId: string): Promise<boolean> => {
    try {
      const result = await runtime.query<{ published: unknown | null }>('meetings.result.get', { meetingId }, { actor: asUser(who), orgId });
      return result.published !== null;
    } catch {
      return false;
    }
  };
  // One row of the matrix: the two agree, and both say what the row expects.
  async function row(label: string, who: string, meetingId: string, expected: boolean): Promise<void> {
    const [check, app] = await Promise.all([checkSays(who, meetingId), appReads(who, meetingId)]);
    expect({ label, check, app }).toEqual({ label, check: expected, app: expected });
  }

  async function person(key: string) {
    emails[key] = `${key}-${randomUUID().slice(0, 6)}@meeting-reader.test`;
    users[key] = await upsertIdentity(createDb(appPool), { issuer: 'meeting-reader', subject: randomUUID(), email: emails[key], name: key });
  }
  async function join(key: string, role: 'admin' | 'member' | 'viewer') {
    // An invitation carries admin or member only: a viewer joins as a member and is set to viewer, the way the other db tests seed one.
    const inv = await runtime.execute<{ acceptPath: string }>('kernel.member.invite.create', { email: emails[key], role: role === 'viewer' ? 'member' : role }, { actor: asMfa('owner'), orgId, idempotencyKey: randomUUID() });
    await runtime.executeOrgless('kernel.member.invite.accept', { token: inv.acceptPath.split('#')[1] }, { actor: asUser(key) });
    if (role === 'viewer') await sqlAdmin("UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2", [orgId, users[key]]);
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
    await setRolePasswords(adminUrl, { ludy_app: 'reader-app-pw', ludy_worker: 'reader-worker-pw' });
    const login = (user: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = user;
      url.password = password;
      return url.toString();
    };
    appPool = createPool({ connectionString: login('ludy_app', 'reader-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'reader-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);
    const registry = { commands: [...kernelCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries] };
    runtime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS, stepUp: 'required' }).register(registry);
    for (const key of PEOPLE) await person(key);
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Họp Tự động')).orgId;
    for (const [key, role] of JOINED) await join(key, role);
    entityId = (await sqlAdmin<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at LIMIT 1', [orgId]))[0]!.id;
    // Role assignments: `wide` holds one for the whole org (an org-scoped role, finance.viewer), `scoped` and `scopedReader` one for a single legal entity only (the way the app limits a member to some entities).
    await sqlAdmin("INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'finance.viewer', NULL, $3)", [orgId, users.wide, users.owner]);
    for (const who of ['scoped', 'scopedReader']) {
      await sqlAdmin("INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)", [orgId, users[who], entityId, users.owner]);
    }
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('agrees with the app path for the recorder, an explicit reader, and every member of an org-visible meeting whose whole org is in scope', async () => {
    const orgPub = await seedMeeting({ visibility: 'org' });
    const privPub = await seedMeeting({ visibility: 'attendees' });
    await addReader(privPub, 'plainReader');
    await addReader(privPub, 'scopedReader');
    await row('recorder, org-visible', 'recorder', orgPub, true);
    await row('recorder, private', 'recorder', privPub, true);
    await row('explicit reader, private', 'plainReader', privPub, true);
    await row('plain member, org-visible', 'member', orgPub, true);
    await row('admin, org-visible', 'admin', orgPub, true);
    await row('owner, org-visible', 'owner', orgPub, true);
    await row('member with an org-wide role assignment, org-visible', 'wide', orgPub, true);
    await row('explicit reader limited to one legal entity, private', 'scopedReader', privPub, true);
  });

  it('refuses what the app path refuses: a private meeting without a reader row, a member limited to one legal entity, a viewer and a non-member', async () => {
    const orgPub = await seedMeeting({ visibility: 'org' });
    const privPub = await seedMeeting({ visibility: 'attendees' });
    await row('plain member, private', 'member', privPub, false);
    await row('admin without a reader row, private', 'admin', privPub, false);
    await row('member limited to one legal entity, org-visible', 'scoped', orgPub, false);
    await row('viewer, org-visible', 'viewer', orgPub, false);
    await row('viewer, private', 'viewer', privPub, false);
    await row('non-member, org-visible', 'outsider', orgPub, false);
    // A reader row of another meeting is no reader of this one.
    const other = await seedMeeting({ visibility: 'attendees' });
    await addReader(other, 'plainReader');
    await row('reader of another meeting, private', 'plainReader', privPub, false);
    // A member limited to one legal entity reads an org-visible meeting only through a reader row of it.
    const orgPubForScoped = await seedMeeting({ visibility: 'org' });
    await addReader(orgPubForScoped, 'scopedReader');
    await row('limited member with a reader row, org-visible', 'scopedReader', orgPubForScoped, true);
    await row('limited member without one, org-visible', 'scoped', orgPubForScoped, false);
  });

  it('answers false for minutes that are not published, whoever asks, and the app path shows no published minutes either', async () => {
    const orgDraft = await seedMeeting({ visibility: 'org', published: false });
    const privDraft = await seedMeeting({ visibility: 'attendees', published: false });
    await addReader(privDraft, 'plainReader');
    for (const who of ['recorder', 'owner', 'admin', 'member', 'wide', 'plainReader']) {
      await row(`${who}, unpublished org-visible`, who, orgDraft, false);
      await row(`${who}, unpublished private`, who, privDraft, false);
    }
  });

  it('answers false for a removed member (the app path refuses them too) and for a non-owner of an org that is offboarding', async () => {
    const orgPub = await seedMeeting({ visibility: 'org' });
    await row('member before the removal', 'removed', orgPub, true);
    await runtime.execute('kernel.member.remove', { userId: users.removed }, { actor: asMfa('owner'), orgId, idempotencyKey: randomUUID() });
    await row('removed member', 'removed', orgPub, false);
    // Moved as staff, without the triggers: the move's own audit check belongs to kernel.org.offboard (the way the credential reseal tests set it).
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query("UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1", [orgId]);
      await c.query('COMMIT');
    });
    try {
      await row('plain member, offboarding org', 'member', orgPub, false);
      await row('admin, offboarding org', 'admin', orgPub, false);
      // The owner can still enter an org that is offboarding; the check is stricter on purpose and says false (it never starts a rule for an org that is closing).
      expect(await checkSays('owner', orgPub)).toBe(false);
    } finally {
      await sqlAdmin("UPDATE ludy_kernel.tenant SET status = 'active' WHERE org_id = $1", [orgId]);
    }
    await row('plain member, active again', 'member', orgPub, true);
  });

  it('is the worker\'s: the app login is refused, and a null argument answers false', async () => {
    const orgPub = await seedMeeting({ visibility: 'org' });
    await expect(appPool.query('SELECT ludy_meetings.automation_meeting_reader($1::uuid, $2::uuid, $3::uuid)', [orgId, orgPub, users.owner])).rejects.toMatchObject({ code: '42501' });
    for (const args of [[null, orgPub, users.owner], [orgId, null, users.owner], [orgId, orgPub, null]]) {
      const res = await workerPool.query<{ ok: boolean }>('SELECT ludy_meetings.automation_meeting_reader($1::uuid, $2::uuid, $3::uuid) AS ok', args);
      expect(res.rows[0]?.ok).toBe(false);
    }
  });
});
