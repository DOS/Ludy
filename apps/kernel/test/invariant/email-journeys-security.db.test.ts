// SPDX-License-Identifier: AGPL-3.0-only
// Security, RLS, trigger guard, append-only step log, PDPL erasure, and org_purge invariants
// for Multi-Branch Customer Journeys (Wave J3, #13110).
// Self-contained under test/invariant/: imports only workspace packages, app source under test, and ./fixtures/*.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  EMAIL_JOURNEY_TEMPLATES,
  type EmailJourneyDetail,
  type EmailJourneyDryRunResult,
  type EmailTopic,
} from '@ludy/kernel-contract';
import { Runtime, type BlobStore } from '@ludy/kernel-runtime';
import { emailCommands, emailQueries } from '@ludy/mod-email';
import { orgPurgeCommand, purgeOrg } from '../../src/org-purge.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { contextToken } from './fixtures/context-token.ts';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const noBlobs: BlobStore = {
  put: async () => {
    throw new Error('not used');
  },
  get: async () => {
    throw new Error('not used');
  },
  delete: async () => {},
};

suite('Customer Journey Builder security, RLS, R2 guard, PDPL erasure, and org_purge invariants (#13110)', () => {
  const dbName = `ludy_test_inv_13110_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let api: Runtime;
  let worker: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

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

    const roleUrl = (name: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = dbIds ? dbIds.roleName(name) : name;
      u.password = pw;
      return u.toString();
    };
    appPool = createDbPool({ connectionString: roleUrl('ludy_app', 'test-app-pw'), max: 4 }, dbIds);
    workerPool = createDbPool({ connectionString: roleUrl('ludy_worker', 'test-worker-pw'), max: 2 }, dbIds);
    const reg = {
      commands: [...kernelCommands, ...emailCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...emailQueries],
    };
    api = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(reg);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS })
      .register(reg)
      .register({ commands: [orgPurgeCommand({ store: noBlobs })] });
  });

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces worker-only claim, cross-org RLS, zero-side-effect dry-run, PDPL erasure, and org_purge', async () => {
    // 1. journey_enrollments_due_claim is strictly ludy_worker-only (ludy_app refused).
    await expect(appPool.query('SELECT * FROM ludy_email.journey_enrollments_due_claim(10)')).rejects.toThrow(
      /permission denied/,
    );
    await expect(workerPool.query('SELECT * FROM ludy_email.journey_enrollments_due_claim(10)')).resolves.toBeDefined();

    // 2. Seed two orgs (A and B).
    const db = createDb(appPool);
    const ownerA = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: 'owner-a-13110@test.example',
      name: 'Owner A',
    });
    const ownerB = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: 'owner-b-13110@test.example',
      name: 'Owner B',
    });
    const { orgId: orgA } = await createOrg(api, asUser(ownerA), 'Org A 13110', randomUUID());
    const { orgId: orgB } = await createOrg(api, asUser(ownerB), 'Org B 13110', randomUUID());

    const topicA = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Welcome Topic A', preferenceText: 'Updates A', isDefault: true },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    const welcomeGraph = EMAIL_JOURNEY_TEMPLATES[0]!.buildGraph('vi');
    const journeyA = await api.execute<EmailJourneyDetail>(
      'email.journey.create',
      {
        name: 'Welcome Journey A',
        templateKey: 'welcome_new_customer',
        topicId: topicA.id,
        graph: welcomeGraph,
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    // 3. Dry-run preview produces full trace with ZERO DB side effects and 0 messages sent.
    const dryRun = await api.query<EmailJourneyDryRunResult>(
      'email.journey.dry_run',
      { journeyId: journeyA.id },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(dryRun.sideEffectsWritten).toBe(false);
    expect(dryRun.messagesSent).toBe(0);
    expect(dryRun.trace.length).toBeGreaterThan(2);

    // Submit and approve journey A (R2 human approval bound to contentHash).
    const submittedA = await api.execute<EmailJourneyDetail>(
      'email.journey.submit',
      { id: journeyA.id },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    await api.execute<EmailJourneyDetail>(
      'email.journey.decide',
      { id: journeyA.id, decision: 'approve', expectedContentHash: submittedA.contentHash },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    // Subscribing a contact auto-enrolls via z_journey_subscription_sync.
    const contactA = await api.execute<{ id: string }>(
      'email.contact.create',
      {
        email: 'erase-journey-13110@example.com',
        name: 'Erase Journey',
        topicIds: [topicA.id],
        consentBasis: 'in_person',
        consentSource: 'front_desk',
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    // 4. Cross-org RLS isolation: Org B cannot read Org A's journey.
    await expect(
      api.query('email.journey.get', { id: journeyA.id }, { actor: asUser(ownerB), orgId: orgB }),
    ).rejects.toMatchObject({ status: 404 });
    const listB = await api.query<{ journeys: unknown[] }>(
      'email.journey.list',
      {},
      { actor: asUser(ownerB), orgId: orgB },
    );
    expect(listB.journeys).toHaveLength(0);

    // 5. Same-org viewer role cannot read PII-bearing journey list, detail, or dry-run queries.
    const viewerA = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: 'viewer-a-13110@test.example',
      name: 'Viewer A',
    });

    // 6. Verify viewer denial, auto-enrollment, PDPL erasure, and org_purge across all 3 tables.
    const admin = createDbClient({ connectionString: adminUrl }, dbIds);
    await admin.connect();
    try {
      await admin.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')`,
        [orgA, viewerA],
      );
      await expect(
        api.query('email.journey.list', {}, { actor: asUser(viewerA), orgId: orgA }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        api.query('email.journey.get', { id: journeyA.id }, { actor: asUser(viewerA), orgId: orgA }),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        api.query(
          'email.journey.dry_run',
          { journeyId: journeyA.id, contactPointId: contactA.id },
          { actor: asUser(viewerA), orgId: orgA },
        ),
      ).rejects.toMatchObject({ status: 403 });

      const beforeErase = await admin.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM ludy_email.journey_enrollment WHERE org_id = $1 AND contact_point_id = $2`,
        [orgA, contactA.id],
      );
      expect(Number(beforeErase.rows[0]!.cnt)).toBe(1);

      await api.execute(
        'kernel.personal_data.erase',
        { value: 'erase-journey-13110@example.com' },
        { actor: asMfa(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      );

      const afterErase = await admin.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM ludy_email.journey_enrollment WHERE org_id = $1 AND contact_point_id = $2`,
        [orgA, contactA.id],
      );
      expect(Number(afterErase.rows[0]!.cnt)).toBe(0);

      // Prepare orgA for org_purge and verify all 3 journey tables are purged cleanly.
      await admin.query('BEGIN');
      await admin.query("SET LOCAL session_replication_role = 'replica'");
      await admin.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [orgA]);
      await admin.query('COMMIT');
      const dayMs = 24 * 60 * 60 * 1000;
      for (const [cmd, actorType, actorId, daysAgo, detail] of [
        ['kernel.org.offboard', 'user', ownerA, 40, {}],
        ['kernel.org.export.record', 'system', null, 35, { format: 'crove.org-export.v2' }],
      ] as const) {
        await admin.query(
          `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
           VALUES ($1, $2, $3, $4, $5, $6, 'ok', $7, $8)`,
          [
            orgA,
            new Date(Date.now() - daysAgo * dayMs),
            actorType,
            actorId,
            cmd,
            randomUUID(),
            '0'.repeat(64),
            JSON.stringify(detail),
          ],
        );
      }

      await expect(purgeOrg(worker, 30, { ref: orgA, reason: 'test' })).resolves.toMatchObject({
        kind: 'purged',
        orgId: orgA,
      });

      const left = await admin.query<{ n: string }>(
        `SELECT (
           (SELECT count(*) FROM ludy_email.journey WHERE org_id = $1) +
           (SELECT count(*) FROM ludy_email.journey_enrollment WHERE org_id = $1) +
           (SELECT count(*) FROM ludy_email.journey_step_log WHERE org_id = $1)
         )::text AS n`,
        [orgA],
      );
      expect(Number(left.rows[0]!.n)).toBe(0);
    } finally {
      await admin.end();
    }
  });

  it('enforces b_journey_guard R2 activation, b_journey_delete_guard, and append-only journey_step_log', async () => {
    const db = createDb(appPool);
    const owner = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: 'guard-owner-13110@test.example',
      name: 'Guard Owner',
    });
    const member = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: 'guard-member-13110@test.example',
      name: 'Guard Member',
    });
    const { orgId } = await createOrg(api, asUser(owner), 'Guard Org 13110', randomUUID());

    const admin = createDbClient({ connectionString: adminUrl }, dbIds);
    await admin.connect();
    try {
      await admin.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member') ON CONFLICT DO NOTHING`,
        [orgId, member],
      );
    } finally {
      await admin.end();
    }

    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Guard Topic', preferenceText: 'Updates', isDefault: true },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const journey = await api.execute<EmailJourneyDetail>(
      'email.journey.create',
      {
        name: 'Guard Journey',
        topicId: topic.id,
        graph: EMAIL_JOURNEY_TEMPLATES[0]!.buildGraph('vi'),
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    const runAsUser = async (userId: string, fn: (c: pg.PoolClient) => Promise<void>) => {
      const c = await appPool.connect();
      try {
        await c.query('BEGIN');
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]);
        await fn(c);
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        c.release();
      }
    };

    // 1. Member cannot activate journey directly (b_journey_guard refuses non-owner/admin).
    await expect(
      runAsUser(member, async (c) => {
        await c.query(
          `UPDATE ludy_email.journey
              SET status = 'active', approved_by = $1, approved_at = now(), approved_content_hash = content_hash
            WHERE org_id = $2 AND id = $3`,
          [member, orgId, journey.id],
        );
      }),
    ).rejects.toThrow(/JOURNEY_APPROVAL_ADMIN_ONLY/);

    // 2. Direct DELETE on ludy_email.journey is refused (no DELETE grant + b_journey_delete_guard).
    await expect(
      runAsUser(owner, async (c) => {
        await c.query(`DELETE FROM ludy_email.journey WHERE org_id = $1 AND id = $2`, [orgId, journey.id]);
      }),
    ).rejects.toThrow(/permission denied|JOURNEY_DELETE_FORBIDDEN/);

    // 3. Direct UPDATE on append-only ludy_email.journey_step_log is refused (no UPDATE privilege).
    await expect(
      runAsUser(owner, async (c) => {
        await c.query(`UPDATE ludy_email.journey_step_log SET outcome = 'exited' WHERE org_id = $1`, [orgId]);
      }),
    ).rejects.toThrow(/permission denied/);
  });

  it('refuses untrusted system actors from passing fast-path deferral hints to email.journey.dispatch_enrollment (#14326)', async () => {
    const db = createDb(appPool);
    const owner = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: 'owner-defer-auth-14326@test.example',
      name: 'Owner Defer Auth Journey',
    });
    const { orgId } = await createOrg(api, asUser(owner), 'Org Journey Defer Auth 14326', randomUUID());

    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Journey Defer Auth Topic', preferenceText: 'Updates', isDefault: true },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const journey = await api.execute<EmailJourneyDetail>(
      'email.journey.create',
      {
        name: 'Journey Defer Auth',
        topicId: topic.id,
        graph: EMAIL_JOURNEY_TEMPLATES[0]!.buildGraph('vi'),
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const sub = await api.execute<EmailJourneyDetail>(
      'email.journey.submit',
      { id: journey.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await api.execute<EmailJourneyDetail>(
      'email.journey.decide',
      { id: journey.id, decision: 'approve', expectedContentHash: sub.contentHash },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const contact = await api.execute<{ id: string }>(
      'email.contact.create',
      {
        email: 'journey-defer-auth-14326@example.com',
        name: 'Journey Defer Auth',
        topicIds: [topic.id],
        consentBasis: 'in_person',
        consentSource: 'front_desk',
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    const admin = createDbClient({ connectionString: adminUrl }, dbIds);
    await admin.connect();
    try {
      const enr = await admin.query<{ id: string }>(
        `SELECT id FROM ludy_email.journey_enrollment WHERE org_id = $1 AND journey_id = $2 AND contact_point_id = $3`,
        [orgId, journey.id, contact.id],
      );
      const enrollmentId = enr.rows[0]!.id;
      await admin.query(
        `UPDATE ludy_email.journey_enrollment SET next_run_at = now() - interval '1 minute' WHERE org_id = $1 AND id = $2`,
        [orgId, enrollmentId],
      );

      for (const untrustedComponent of ['other.component', 'email.sequence'] as const) {
        await expect(
          worker.execute(
            'email.journey.dispatch_enrollment',
            {
              enrollmentId,
              orgEmailDeferReason: 'guard_paused',
              orgEmailDeferUntil: new Date(Date.now() + 60 * 60_000).toISOString(),
            },
            { actor: { type: 'system', component: untrustedComponent }, orgId },
          ),
        ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      }

      const afterRefusal = await admin.query<{ status: string }>(
        `SELECT status FROM ludy_email.journey_enrollment WHERE org_id = $1 AND id = $2`,
        [orgId, enrollmentId],
      );
      expect(afterRefusal.rows[0]?.status).toBe('active');
    } finally {
      await admin.end();
    }
  });
});
