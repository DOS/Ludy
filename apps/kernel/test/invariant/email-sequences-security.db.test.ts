// SPDX-License-Identifier: AGPL-3.0-only
// Security, RLS, PDPL erasure, and org_purge invariants for Email drip sequences (#8770).
// Self-contained under test/invariant/: imports only workspace packages, app source under test, and ./fixtures/*.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { EmailSequenceDetail, EmailTopic } from '@ludy/kernel-contract';
import { Runtime, type BlobStore } from '@ludy/kernel-runtime';
import { emailCommands, emailQueries } from '@ludy/mod-email';
import { orgPurgeCommand, purgeOrg } from '../../src/org-purge.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { contextToken } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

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

suite('Email drip sequence security, RLS, PDPL erasure, and org_purge invariants (#8770)', () => {
  const dbName = `ludy_test_inv_8770_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  it('enforces worker-only claim definer, cross-org RLS, PDPL contact erasure deletion, and org_purge cleanup', async () => {
    // 1. sequence_enrollments_due_claim is strictly ludy_worker-only (ludy_app refused).
    await expect(appPool.query('SELECT * FROM ludy_email.sequence_enrollments_due_claim(10)')).rejects.toThrow(/permission denied/);
    await expect(workerPool.query('SELECT * FROM ludy_email.sequence_enrollments_due_claim(10)')).resolves.toBeDefined();

    // 2. Seed two orgs (A and B) with active sequences and enrolled contacts.
    const db = createDb(appPool);
    const ownerA = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: 'owner-a-8770@test.example', name: 'Owner A' });
    const ownerB = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: 'owner-b-8770@test.example', name: 'Owner B' });
    const { orgId: orgA } = await createOrg(api, asUser(ownerA), 'Org A 8770', randomUUID());
    const { orgId: orgB } = await createOrg(api, asUser(ownerB), 'Org B 8770', randomUUID());

    const topicA = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Topic A', preferenceText: 'Updates A', isDefault: true },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const seqA = await api.execute<EmailSequenceDetail>(
      'email.sequence.create',
      {
        name: 'Sequence A',
        topicId: topicA.id,
        steps: [{ stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'Hello A', blocks: [{ type: 'text', text: 'Body A' }] }],
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const subA = await api.execute<EmailSequenceDetail>('email.sequence.submit', { id: seqA.id }, { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() });
    await api.execute<EmailSequenceDetail>(
      'email.sequence.decide',
      { id: seqA.id, decision: 'approve', expectedContentHash: subA.currentContentHash },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const contactA = await api.execute<{ id: string }>(
      'email.contact.create',
      { email: 'erase-me-8770@example.com', name: 'Erase Me', topicIds: [topicA.id], consentBasis: 'in_person', consentSource: 'front_desk' },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    // 3. Cross-org isolation: Org B cannot read Org A's sequence.
    await expect(api.query('email.sequence.get', { id: seqA.id }, { actor: asUser(ownerB), orgId: orgB })).rejects.toMatchObject({ status: 404 });
    const listB = await api.query<{ sequences: unknown[] }>('email.sequence.list', {}, { actor: asUser(ownerB), orgId: orgB });
    expect(listB.sequences).toHaveLength(0);

    // 4. PDPL erasure deletes enrollments cleanly.
    const admin = createDbClient({ connectionString: adminUrl }, dbIds);
    await admin.connect();
    try {
      const beforeErase = await admin.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM ludy_email.sequence_enrollment WHERE org_id = $1 AND contact_point_id = $2`,
        [orgA, contactA.id],
      );
      expect(Number(beforeErase.rows[0]!.cnt)).toBe(1);

      await api.execute(
        'kernel.personal_data.erase',
        { value: 'erase-me-8770@example.com' },
        { actor: asMfa(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      );

      const afterErase = await admin.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM ludy_email.sequence_enrollment WHERE org_id = $1 AND contact_point_id = $2`,
        [orgA, contactA.id],
      );
      expect(Number(afterErase.rows[0]!.cnt)).toBe(0);

      // 5. Hard-deleting contact_point also cascades enrollments via ON DELETE CASCADE.
      const contactA2 = await api.execute<{ id: string }>(
        'email.contact.create',
        { email: 'cascade-8770@example.com', name: 'Cascade', topicIds: [topicA.id], consentBasis: 'in_person', consentSource: 'front_desk' },
        { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
      );
      await admin.query('BEGIN');
      await admin.query("SET LOCAL session_replication_role = 'replica'");
      await admin.query('DELETE FROM ludy_email.subscription WHERE org_id = $1 AND contact_point_id = $2', [orgA, contactA2.id]);
      await admin.query('DELETE FROM ludy_email.consent_event WHERE org_id = $1 AND contact_point_id = $2', [orgA, contactA2.id]);
      await admin.query("SET LOCAL session_replication_role = 'origin'");
      await admin.query('DELETE FROM ludy_kernel.contact_point WHERE org_id = $1 AND id = $2', [orgA, contactA2.id]);
      await admin.query('COMMIT');

      const afterCascade = await admin.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM ludy_email.sequence_enrollment WHERE org_id = $1 AND contact_point_id = $2`,
        [orgA, contactA2.id],
      );
      expect(Number(afterCascade.rows[0]!.cnt)).toBe(0);

      // 6. org_purge deletes sequence tables cleanly for orgA without FK violations.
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
          [orgA, new Date(Date.now() - daysAgo * dayMs), actorType, actorId, cmd, randomUUID(), '0'.repeat(64), JSON.stringify(detail)],
        );
      }

      await expect(purgeOrg(worker, 30, { ref: orgA, reason: 'test' })).resolves.toMatchObject({
        kind: 'purged',
        orgId: orgA,
      });

      const left = await admin.query<{ n: string }>(
        `SELECT (
           (SELECT count(*) FROM ludy_email.sequence WHERE org_id = $1) +
           (SELECT count(*) FROM ludy_email.sequence_step WHERE org_id = $1) +
           (SELECT count(*) FROM ludy_email.sequence_enrollment WHERE org_id = $1)
         )::text AS n`,
        [orgA],
      );
      expect(Number(left.rows[0]!.n)).toBe(0);
    } finally {
      await admin.end();
    }
  });

  it('enforces b_sequence_guard R2 activation, non-draft insert refusal, approver match, and no GUC bypass', async () => {
    const db = createDb(appPool);
    const owner = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: 'guard-owner-8770@test.example', name: 'Guard Owner' });
    const member = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: 'guard-member-8770@test.example', name: 'Guard Member' });
    const { orgId } = await createOrg(api, asUser(owner), 'Guard Org 8770', randomUUID());

    // Add member role to org.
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
    const seq = await api.execute<EmailSequenceDetail>(
      'email.sequence.create',
      {
        name: 'Guard Seq',
        topicId: topic.id,
        steps: [{ stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'Hi', blocks: [{ type: 'text', text: 'Body' }] }],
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

    // 1. Direct INSERT as non-draft is refused by b_sequence_guard.
    await expect(
      runAsUser(owner, async (c) => {
        await c.query(
          `INSERT INTO ludy_email.sequence (org_id, name, topic_id, status, approved_content_hash, approved_by, approved_at, created_by)
           VALUES ($1, 'Bypass Insert', $2, 'active', $3, $4, now(), $4)`,
          [orgId, topic.id, 'a'.repeat(64), owner],
        );
      }),
    ).rejects.toThrow(/SEQUENCE_MUST_START_DRAFT/);

    // 2. Member role UPDATE to active is refused by b_sequence_guard.
    await expect(
      runAsUser(member, async (c) => {
        await c.query(
          `UPDATE ludy_email.sequence
              SET status = 'active', approved_content_hash = $3, approved_by = $4, approved_at = now()
            WHERE org_id = $1 AND id = $2`,
          [orgId, seq.id, 'a'.repeat(64), member],
        );
      }),
    ).rejects.toThrow(/SEQUENCE_APPROVAL_ADMIN_ONLY/);

    // 3. Approver mismatch (owner stamping another user id as approved_by) is refused.
    await expect(
      runAsUser(owner, async (c) => {
        await c.query(
          `UPDATE ludy_email.sequence
              SET status = 'active', approved_content_hash = $3, approved_by = $4, approved_at = now()
            WHERE org_id = $1 AND id = $2`,
          [orgId, seq.id, 'a'.repeat(64), member],
        );
      }),
    ).rejects.toThrow(/SEQUENCE_APPROVER_MISMATCH/);

    // 4. Setting ludy.org_purge GUC does NOT bypass b_sequence_guard for non-admin or system context.
    await expect(
      runAsUser(member, async (c) => {
        await c.query(`SELECT set_config('ludy.org_purge', 'on', true)`);
        await c.query(
          `UPDATE ludy_email.sequence
              SET status = 'active', approved_content_hash = $3, approved_by = $4, approved_at = now()
            WHERE org_id = $1 AND id = $2`,
          [orgId, seq.id, 'a'.repeat(64), member],
        );
      }),
    ).rejects.toThrow(/SEQUENCE_APPROVAL_ADMIN_ONLY/);

    // 5. System context (ludy_worker) cannot activate a sequence directly (human-only R2).
    const wClient = await workerPool.connect();
    try {
      await wClient.query('BEGIN');
      await wClient.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [orgId]);
      await expect(
        wClient.query(
          `UPDATE ludy_email.sequence
              SET status = 'active', approved_content_hash = $3, approved_by = $4, approved_at = now()
            WHERE org_id = $1 AND id = $2`,
          [orgId, seq.id, 'a'.repeat(64), owner],
        ),
      ).rejects.toThrow(/SEQUENCE_APPROVAL_HUMAN_ONLY/);
      await wClient.query('ROLLBACK');
    } finally {
      wClient.release();
    }

    // 6. b_sequence_step_guard refuses direct step mutation while parent sequence is active (even for org owner).
    const sub = await api.execute<EmailSequenceDetail>(
      'email.sequence.submit',
      { id: seq.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await api.execute<EmailSequenceDetail>(
      'email.sequence.decide',
      { id: seq.id, decision: 'approve', expectedContentHash: sub.currentContentHash },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await expect(
      runAsUser(owner, async (c) => {
        await c.query(
          `UPDATE ludy_email.sequence_step SET subject = 'Tampered post-approval' WHERE org_id = $1 AND sequence_id = $2`,
          [orgId, seq.id],
        );
      }),
    ).rejects.toThrow(/SEQUENCE_STEP_EDIT_REQUIRES_DRAFT/);

    // 7. Member CANNOT reset an active sequence back to draft (clearing approval to unlock steps).
    await expect(
      runAsUser(member, async (c) => {
        await c.query(
          `UPDATE ludy_email.sequence
              SET status = 'draft', approved_content_hash = NULL, approved_by = NULL, approved_at = NULL
            WHERE org_id = $1 AND id = $2`,
          [orgId, seq.id],
        );
      }),
    ).rejects.toThrow(/SEQUENCE_APPROVAL_ADMIN_ONLY/);

    // 8. Member CANNOT pause or archive an active sequence directly in SQL.
    await expect(
      runAsUser(member, async (c) => {
        await c.query(`UPDATE ludy_email.sequence SET status = 'paused' WHERE org_id = $1 AND id = $2`, [orgId, seq.id]);
      }),
    ).rejects.toThrow(/SEQUENCE_APPROVAL_ADMIN_ONLY/);
    await expect(
      runAsUser(member, async (c) => {
        await c.query(`UPDATE ludy_email.sequence SET status = 'archived' WHERE org_id = $1 AND id = $2`, [orgId, seq.id]);
      }),
    ).rejects.toThrow(/SEQUENCE_APPROVAL_ADMIN_ONLY/);

    // 9. System context (ludy_worker) CANNOT reset or pause an active sequence directly in SQL.
    const wClient2 = await workerPool.connect();
    try {
      await wClient2.query('BEGIN');
      await wClient2.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [orgId]);
      await expect(
        wClient2.query(
          `UPDATE ludy_email.sequence
              SET status = 'draft', approved_content_hash = NULL, approved_by = NULL, approved_at = NULL
            WHERE org_id = $1 AND id = $2`,
          [orgId, seq.id],
        ),
      ).rejects.toThrow(/SEQUENCE_APPROVAL_HUMAN_ONLY/);
      await wClient2.query('ROLLBACK');
    } finally {
      wClient2.release();
    }

    // 10. After owner pauses the sequence, member CANNOT mutate or reset the paused sequence.
    await api.execute<EmailSequenceDetail>(
      'email.sequence.pause',
      { id: seq.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await expect(
      runAsUser(member, async (c) => {
        await c.query(`UPDATE ludy_email.sequence SET name = 'Member Tampered Paused' WHERE org_id = $1 AND id = $2`, [orgId, seq.id]);
      }),
    ).rejects.toThrow(/SEQUENCE_APPROVAL_ADMIN_ONLY/);
    await expect(
      runAsUser(member, async (c) => {
        await c.query(
          `UPDATE ludy_email.sequence
              SET status = 'draft', approved_content_hash = NULL, approved_by = NULL, approved_at = NULL
            WHERE org_id = $1 AND id = $2`,
          [orgId, seq.id],
        );
      }),
    ).rejects.toThrow(/SEQUENCE_APPROVAL_ADMIN_ONLY/);

    // 11. Direct DELETE on ludy_email.sequence is refused for member, owner, and worker roles.
    await expect(
      runAsUser(member, async (c) => {
        await c.query(`DELETE FROM ludy_email.sequence WHERE org_id = $1 AND id = $2`, [orgId, seq.id]);
      }),
    ).rejects.toThrow(/permission denied|SEQUENCE_DELETE_FORBIDDEN/);
    await expect(
      runAsUser(owner, async (c) => {
        await c.query(`DELETE FROM ludy_email.sequence WHERE org_id = $1 AND id = $2`, [orgId, seq.id]);
      }),
    ).rejects.toThrow(/permission denied|SEQUENCE_DELETE_FORBIDDEN/);
    const wClient3 = await workerPool.connect();
    try {
      await wClient3.query('BEGIN');
      await wClient3.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [orgId]);
      await expect(
        wClient3.query(`DELETE FROM ludy_email.sequence WHERE org_id = $1 AND id = $2`, [orgId, seq.id]),
      ).rejects.toThrow(/permission denied|SEQUENCE_DELETE_FORBIDDEN/);
      await wClient3.query('ROLLBACK');
    } finally {
      wClient3.release();
    }
  });

  it('refuses untrusted system actors from passing fast-path deferral hints to email.sequence.dispatch_enrollment (#13350)', async () => {
    const db = createDb(appPool);
    const owner = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: 'owner-defer-auth-13350@test.example',
      name: 'Owner Defer Auth',
    });
    const { orgId } = await createOrg(api, asUser(owner), 'Org Defer Auth 13350', randomUUID());

    const topic = await api.execute<EmailTopic>(
      'email.topic.create',
      { name: 'Defer Auth Topic', preferenceText: 'Updates', isDefault: true },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const seq = await api.execute<EmailSequenceDetail>(
      'email.sequence.create',
      {
        name: 'Defer Auth Sequence',
        topicId: topic.id,
        steps: [{ stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'Hello', blocks: [{ type: 'text', text: 'Body' }] }],
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const sub = await api.execute<EmailSequenceDetail>(
      'email.sequence.submit',
      { id: seq.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await api.execute<EmailSequenceDetail>(
      'email.sequence.decide',
      { id: seq.id, decision: 'approve', expectedContentHash: sub.currentContentHash },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const contact = await api.execute<{ id: string }>(
      'email.contact.create',
      { email: 'defer-auth-13350@example.com', name: 'Defer Auth', topicIds: [topic.id], consentBasis: 'in_person', consentSource: 'front_desk' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    const admin = createDbClient({ connectionString: adminUrl }, dbIds);
    await admin.connect();
    let enrollmentId = '';
    try {
      const enr = await admin.query<{ id: string }>(
        `SELECT id FROM ludy_email.sequence_enrollment WHERE org_id = $1 AND sequence_id = $2 AND contact_point_id = $3`,
        [orgId, seq.id, contact.id],
      );
      enrollmentId = enr.rows[0]!.id;
      await admin.query(
        `UPDATE ludy_email.sequence_enrollment SET next_send_at = now() - interval '1 minute' WHERE org_id = $1 AND id = $2`,
        [orgId, enrollmentId],
      );

      const otherActor = { type: 'system', component: 'other.component' } as const;
      await expect(
        worker.execute(
          'email.sequence.dispatch_enrollment',
          {
            enrollmentId,
            orgEmailDeferReason: 'guard_paused',
            orgEmailDeferUntil: new Date(Date.now() + 60 * 60_000).toISOString(),
          },
          { actor: otherActor, orgId },
        ),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

      const afterRefusal = await admin.query<{ status: string }>(
        `SELECT status FROM ludy_email.sequence_enrollment WHERE org_id = $1 AND id = $2`,
        [orgId, enrollmentId],
      );
      expect(afterRefusal.rows[0]?.status).toBe('active');
    } finally {
      await admin.end();
    }
  });
});
