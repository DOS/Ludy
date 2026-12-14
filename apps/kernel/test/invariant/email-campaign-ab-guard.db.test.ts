// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (Decision 7): database-level A/B test guards on ludy_email.campaign and
// ludy_email.campaign_recipient (#8769). Verifies CHECK constraints, b_campaign_guard immutability &
// role checks for ab_winner / ab_test_started_at / Variant B content freeze, and
// b_campaign_recipient_guard immutability on ab_phase & ab_variant.
// Self-contained: migrates its own database and probes through real login roles.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { contextToken } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('email campaign A/B test database guards (#8769)', () => {
  const dbName = `ludy_test_ab_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let runtime: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function withClient<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: url }, dbIds);
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function probeUser(userId: string, orgId: string, sqlText: string, params: unknown[] = []): Promise<string | null> {
    return withClient(appUrl, async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]);
        await c.query(sqlText, params);
        await c.query('COMMIT');
        return null;
      } catch (error) {
        await c.query('ROLLBACK').catch(() => {});
        return error instanceof Error ? error.message : String(error);
      }
    });
  }

  async function probeSystem(orgId: string, sqlText: string, params: unknown[] = []): Promise<string | null> {
    return withClient(workerUrl, async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
        await c.query(sqlText, params);
        await c.query('COMMIT');
        return null;
      } catch (error) {
        await c.query('ROLLBACK').catch(() => {});
        return error instanceof Error ? error.message : String(error);
      }
    });
  }

  beforeAll(async () => {
    const root = createDbClient({ connectionString: ADMIN as string });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const makeUrl = (u: string, p: string) => {
      const url = new URL(adminUrl);
      url.username = dbIds ? dbIds.roleName(u) : u;
      url.password = p;
      return url.toString();
    };
    appUrl = makeUrl('ludy_app', 'test-app-pw');
    workerUrl = makeUrl('ludy_worker', 'test-worker-pw');
    pool = createDbPool({ connectionString: appUrl, max: 4 }, dbIds);
    runtime = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register({
      commands: kernelCommands,
      queries: kernelQueries({ inboundDomain: null }),
    });
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = createDbClient({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces A/B constraints, content freeze on Variant B, manager-only winner pick, and winner immutability', async () => {
    const owner = await upsertIdentity(createDb(pool), {
      issuer: 'test',
      subject: `ab-owner-${randomUUID().slice(0, 8)}`,
      email: `ab-owner-${randomUUID().slice(0, 8)}@example.test`,
      name: 'Owner',
    });
    const member = await upsertIdentity(createDb(pool), {
      issuer: 'test',
      subject: `ab-mem-${randomUUID().slice(0, 8)}`,
      email: `ab-mem-${randomUUID().slice(0, 8)}@example.test`,
      name: 'Member',
    });
    const org = await createOrg(runtime, asUser(owner), 'AB Invariant Org');
    const topicId = randomUUID();
    const audienceId = randomUUID();
    const campaignId = randomUUID();
    const cpId = randomUUID();
    const recTestId = randomUUID();
    const recRemId = randomUUID();
    const hash = 'a'.repeat(64);

    await withClient(adminUrl, async (c) => {
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [org.orgId, member]);
      await c.query(`INSERT INTO ludy_email.topic (org_id, id, name, preference_text) VALUES ($1, $2, 'T', 'Pref')`, [org.orgId, topicId]);
      await c.query(`INSERT INTO ludy_email.audience (org_id, id, kind, name, created_by) VALUES ($1, $2, 'list', 'A', $3)`, [org.orgId, audienceId, owner]);
      await c.query(
        `INSERT INTO ludy_email.campaign (
           org_id, id, name, topic_id, audience_id, subject, blocks, revision, content_hash, status,
           recipient_snapshot_done, created_by, ab_enabled, ab_subject_b, ab_split_percent, ab_wait_hours, ab_winner_metric
         ) VALUES (
           $1, $2, 'AB Camp', $3, $4, '[QC] A', '[{"type":"text","text":"Hi"}]'::jsonb, 1, $5, 'sending',
           true, $6, true, '[QC] B', 20, 4, 'clicks'
         )`,
        [org.orgId, campaignId, topicId, audienceId, hash, owner],
      );
      await c.query(
        `INSERT INTO ludy_email.campaign_approval (org_id, campaign_id, revision, content_hash, decision, decided_by, snapshot)
         VALUES ($1, $2, 1, $3, 'approved', $4, '{}'::jsonb)`,
        [org.orgId, campaignId, hash, owner],
      );
      const partyId = randomUUID();
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, name) VALUES ($1, $2, 'P1')`, [org.orgId, partyId]);
      const cp2Id = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.contact_point (org_id, id, party_id, kind, value_norm, source_trust)
         VALUES ($1, $2, $3, 'email', 'p1@ab.test', 'user'), ($1, $4, $3, 'email', 'p2@ab.test', 'user')`,
        [org.orgId, cpId, partyId, cp2Id],
      );
      await c.query(
        `INSERT INTO ludy_email.campaign_recipient (org_id, id, campaign_id, contact_point_id, status, ab_phase, ab_variant)
         VALUES ($1, $2, $3, $4, 'pending', 'test', 'A'), ($1, $5, $3, $6, 'pending', 'remainder', NULL)`,
        [org.orgId, recTestId, campaignId, cpId, recRemId, cp2Id],
      );
    });

    // 1. Editing ab_subject_b on a sending campaign is refused (content frozen).
    expect(
      await probeUser(owner, org.orgId, `UPDATE ludy_email.campaign SET ab_subject_b = '[QC] Tampered' WHERE org_id = $1 AND id = $2`, [org.orgId, campaignId]),
    ).toMatch(/CAMPAIGN_CONTENT_FROZEN/);

    // 2. Non-system user cannot set ab_test_started_at.
    expect(
      await probeUser(owner, org.orgId, `UPDATE ludy_email.campaign SET ab_test_started_at = now() WHERE org_id = $1 AND id = $2`, [org.orgId, campaignId]),
    ).toMatch(/CAMPAIGN_PROGRESS_SYSTEM_ONLY/);

    // 3. Member cannot pick ab_winner.
    expect(
      await probeUser(
        member,
        org.orgId,
        `UPDATE ludy_email.campaign SET ab_winner = 'A', ab_winner_decided_at = now(), ab_winner_reason = 'manual_pick' WHERE org_id = $1 AND id = $2`,
        [org.orgId, campaignId],
      ),
    ).toMatch(/CAMPAIGN_AB_WINNER_FORBIDDEN/);

    // 4. Owner can pick ab_winner once; second mutation is refused as immutable.
    expect(
      await probeUser(
        owner,
        org.orgId,
        `UPDATE ludy_email.campaign SET ab_winner = 'B', ab_winner_decided_at = now(), ab_winner_reason = 'manual_pick' WHERE org_id = $1 AND id = $2`,
        [org.orgId, campaignId],
      ),
    ).toBeNull();
    expect(
      await probeUser(
        owner,
        org.orgId,
        `UPDATE ludy_email.campaign SET ab_winner = 'A', ab_winner_decided_at = now(), ab_winner_reason = 'manual_pick' WHERE org_id = $1 AND id = $2`,
        [org.orgId, campaignId],
      ),
    ).toMatch(/CAMPAIGN_AB_WINNER_IMMUTABLE/);
    expect(
      await probeSystem(
        org.orgId,
        `UPDATE ludy_email.campaign SET ab_winner = 'A', ab_winner_decided_at = now(), ab_winner_reason = 'higher_click_rate' WHERE org_id = $1 AND id = $2`,
        [org.orgId, campaignId],
      ),
    ).toMatch(/CAMPAIGN_AB_WINNER_IMMUTABLE/);

    // 5. campaign_recipient_guard refuses mutating test ab_variant and allows system NULL -> 'winner' on remainder only.
    expect(
      await probeSystem(org.orgId, `UPDATE ludy_email.campaign_recipient SET ab_variant = 'B' WHERE org_id = $1 AND id = $2`, [org.orgId, recTestId]),
    ).toMatch(/CAMPAIGN_RECIPIENT_IMMUTABLE/);
    expect(
      await probeSystem(org.orgId, `UPDATE ludy_email.campaign_recipient SET ab_variant = 'winner' WHERE org_id = $1 AND id = $2`, [org.orgId, recRemId]),
    ).toBeNull();
  });
});
