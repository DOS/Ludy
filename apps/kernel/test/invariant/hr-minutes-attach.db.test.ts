// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for ADR-0063 (#5914, Slice B, O1):
// - ludy_kernel.tenant.hr_minutes_attach defaults to false and can only be changed inside a sealed user
//   context by an owner or admin of that exact org (refusing members, viewers, cross-org owners, system
//   context, and agent context via tenant_hr_minutes_attach_guard);
// - HR_MINUTES_APPROVED_NOTICE_VERSIONS remains empty and frozen until a reviewed PR records lawyer sign-off.
// Keep this directory self-contained: import only package code under test and ./fixtures/.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  HR_MINUTES_APPROVED_NOTICE_VERSIONS,
  HR_MINUTES_COPY_NOTICE_VERSION,
  isHrMinutesNoticeVersionApproved,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { enterUser } from './fixtures/context-token.ts';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('ADR-0063 hr_minutes_attach switch and O1 gate invariants (#5914)', () => {
  const dbName = `ludy_test_hr_min_att_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });

  const urlFor = (user: string, password: string) => {
    const u = new URL(adminUrl);
    u.username = dbIds ? dbIds.roleName(user) : user;
    u.password = password;
    return u.toString();
  };

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function inUserTx<T>(userId: string, orgId: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await enterUser(client, userId, orgId);
      const res = await fn(client);
      await client.query('ROLLBACK');
      return res;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async function seedOrg(label: string) {
    const tag = `${label}-${randomUUID().slice(0, 8)}`;
    const person = async (role: string) =>
      (await upsertIdentity(db, {
        issuer: 'hr-attach-inv',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@hr-attach-inv.test`,
        name: `${role} ${tag}`,
      })) as string;
    const [owner, admin, member, viewer] = await Promise.all([
      person('owner'),
      person('admin'),
      person('member'),
      person('viewer'),
    ]);
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${tag}`);
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
        [orgId, admin, member, viewer],
      );
    });
    return { orgId, owner, admin, member, viewer };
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
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    appPool = createDbPool({ connectionString: urlFor('ludy_app', 'test-app-pw'), max: 4 }, dbIds);
    workerPool = createDbPool({ connectionString: urlFor('ludy_worker', 'test-worker-pw'), max: 2 }, dbIds);
    db = createDb(appPool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: null })],
    });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('keeps HR_MINUTES_APPROVED_NOTICE_VERSIONS empty and frozen and blocks non-owner/admin, cross-org, system, and agent updates to hr_minutes_attach', async () => {
    expect(HR_MINUTES_APPROVED_NOTICE_VERSIONS).toEqual([]);
    expect(Object.isFrozen(HR_MINUTES_APPROVED_NOTICE_VERSIONS)).toBe(true);
    expect(isHrMinutesNoticeVersionApproved(HR_MINUTES_COPY_NOTICE_VERSION)).toBe(false);

    const o1 = await seedOrg('o1');
    const o2 = await seedOrg('o2');

    const init = await withAdmin(async (c) =>
      (await c.query<{ hr_minutes_attach: boolean }>('SELECT hr_minutes_attach FROM ludy_kernel.tenant WHERE org_id = $1', [o1.orgId])).rows[0],
    );
    expect(init?.hr_minutes_attach).toBe(false);

    // Members and viewers of the org cannot flip hr_minutes_attach.
    for (const actor of [o1.member, o1.viewer]) {
      await inUserTx(actor, o1.orgId, async (c) => {
        await expect(
          c.query('UPDATE ludy_kernel.tenant SET hr_minutes_attach = true WHERE org_id = $1', [o1.orgId]),
        ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/HR_MINUTES_ATTACH_FORBIDDEN/) });
      });
    }

    // Wrong-org owner cannot flip o1's hr_minutes_attach.
    await inUserTx(o2.owner, o2.orgId, async (c) => {
      const res = await c.query('UPDATE ludy_kernel.tenant SET hr_minutes_attach = true WHERE org_id = $1', [o1.orgId]);
      expect(res.rowCount).toBe(0);
    });

    // System context (worker) cannot flip hr_minutes_attach.
    const sysClient = await workerPool.connect();
    try {
      await sysClient.query('BEGIN');
      await sysClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [o1.orgId]);
      await expect(
        sysClient.query('UPDATE ludy_kernel.tenant SET hr_minutes_attach = true WHERE org_id = $1', [o1.orgId]),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringMatching(/HR_MINUTES_ATTACH_FORBIDDEN/) });
    } finally {
      await sysClient.query('ROLLBACK').catch(() => undefined);
      sysClient.release();
    }

    // Agent context (worker) cannot flip hr_minutes_attach.
    const { agentId, runId } = await withAdmin(async (c) => {
      const agentRes = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.agent (org_id, template_key, display_name, created_by)
         VALUES ($1::uuid, 'finance.chief_accountant', 'Probe HR Agent', $2::uuid)
         RETURNING id`,
        [o1.orgId, o1.owner],
      );
      const aId = agentRes.rows[0]!.id;
      const defaultLe = await c.query<{ id: string }>(
        'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1::uuid AND is_default LIMIT 1',
        [o1.orgId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.position (org_id, title, module, role_key, holder_agent_id, le_scope)
         VALUES ($1::uuid, 'Probe Seat', 'finance', 'finance.chief_accountant', $2::uuid, ARRAY[$3::text])`,
        [o1.orgId, aId, defaultLe.rows[0]!.id],
      );
      const runRes = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.ai_run (org_id, agent_id, module, status, expires_at)
         VALUES ($1::uuid, $2::uuid, 'finance', 'running', now() + interval '10 minutes')
         RETURNING id`,
        [o1.orgId, aId],
      );
      return { agentId: aId, runId: runRes.rows[0]!.id };
    });
    const agentClient = await workerPool.connect();
    try {
      await agentClient.query('BEGIN');
      await agentClient.query('SELECT ludy_kernel.enter_agent_context($1::uuid, $2::uuid, $3::uuid)', [o1.orgId, agentId, runId]);
      await expect(
        agentClient.query('UPDATE ludy_kernel.tenant SET hr_minutes_attach = true WHERE org_id = $1', [o1.orgId]),
      ).rejects.toMatchObject({ code: '42501', message: 'AGENT_FORBIDDEN' });
    } finally {
      await agentClient.query('ROLLBACK').catch(() => undefined);
      agentClient.release();
    }

    // Owner and admin in own org user context pass the SQL guard (Slice C additionally gates on O1 constant).
    for (const actor of [o1.owner, o1.admin]) {
      await inUserTx(actor, o1.orgId, async (c) => {
        const res = await c.query<{ hr_minutes_attach: boolean }>(
          'UPDATE ludy_kernel.tenant SET hr_minutes_attach = true WHERE org_id = $1 RETURNING hr_minutes_attach',
          [o1.orgId],
        );
        expect(res.rows[0]?.hr_minutes_attach).toBe(true);
      });
    }
  });

  it('restricts minutes_hr_link INSERT to owner/admin who is the recorder of an attendees-only meeting (H1, M3)', async () => {
    const o1 = await seedOrg('link-ins');
    const attendeesMemberMeetingId = randomUUID();
    const attendeesOwnerMeetingId = randomUUID();
    const orgOwnerMeetingId = randomUUID();

    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_meetings.meeting (org_id, id, recorder_user_id, visibility, title, consent_method, consent_confirmed_by, audio_retention_date, text_retention_date)
         VALUES ($1, $2, $3, 'attendees', 'Member Recorder Attendees', 'told_at_start', $3, '2027-05-01', '2027-05-01'),
                ($1, $4, $5, 'attendees', 'Owner Recorder Attendees', 'told_at_start', $5, '2027-05-01', '2027-05-01'),
                ($1, $6, $5, 'org', 'Owner Recorder Org Visible', 'told_at_start', $5, '2027-05-01', '2027-05-01')`,
        [o1.orgId, attendeesMemberMeetingId, o1.member, attendeesOwnerMeetingId, o1.owner, orgOwnerMeetingId],
      );
    });

    // Member who recorded an attendees-only meeting cannot insert minutes_hr_link (H1 requires owner/admin).
    await inUserTx(o1.member, o1.orgId, async (c) => {
      await expect(
        c.query(
          `INSERT INTO ludy_meetings.minutes_hr_link (org_id, id, meeting_id, copy_id, created_by)
           VALUES ($1, $2, $3, $4, $5)`,
          [o1.orgId, randomUUID(), attendeesMemberMeetingId, randomUUID(), o1.member],
        ),
      ).rejects.toMatchObject({ code: '42501' });
    });

    // Admin who is not the recorder of attendeesMemberMeetingId cannot insert minutes_hr_link.
    await inUserTx(o1.admin, o1.orgId, async (c) => {
      await expect(
        c.query(
          `INSERT INTO ludy_meetings.minutes_hr_link (org_id, id, meeting_id, copy_id, created_by)
           VALUES ($1, $2, $3, $4, $5)`,
          [o1.orgId, randomUUID(), attendeesMemberMeetingId, randomUUID(), o1.admin],
        ),
      ).rejects.toMatchObject({ code: '42501' });
    });

    // Owner who recorded an org-visible meeting cannot insert minutes_hr_link (M3 restricts markers to attendees-only meetings).
    await inUserTx(o1.owner, o1.orgId, async (c) => {
      await expect(
        c.query(
          `INSERT INTO ludy_meetings.minutes_hr_link (org_id, id, meeting_id, copy_id, created_by)
           VALUES ($1, $2, $3, $4, $5)`,
          [o1.orgId, randomUUID(), orgOwnerMeetingId, randomUUID(), o1.owner],
        ),
      ).rejects.toMatchObject({ code: '42501' });
    });

    // Owner who recorded an attendees-only meeting succeeds.
    await inUserTx(o1.owner, o1.orgId, async (c) => {
      const linkId = randomUUID();
      const res = await c.query<{ id: string }>(
        `INSERT INTO ludy_meetings.minutes_hr_link (org_id, id, meeting_id, copy_id, created_by)
         VALUES ($1, $2, $3, $4, $5) RETURNING id::text AS id`,
        [o1.orgId, linkId, attendeesOwnerMeetingId, randomUUID(), o1.owner],
      );
      expect(res.rows[0]?.id).toBe(linkId);
    });
  });
});
