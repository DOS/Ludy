// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL 17 security invariants for ludy_crm.activity_log (#9550):
//   1) SQL privilege enforcement: DELETE revocation and column-level UPDATE locks on immutable identity/tenancy/audit columns
//   2) RESTRICTIVE activity_log_insert & activity_log_update RLS across owner, admin, member author vs peer member, viewer, and other orgs
//   3) Runtime crm.activity.* / crm.deal.timeline / crm.party.activity_list role, authorship, and cross-org isolation boundaries
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { CrmActivityItem, CrmPartyActivityPage, Deal } from '@ludy/kernel-contract';
import { Runtime, mintContextToken } from '@ludy/kernel-runtime';
import { crmCommands, crmManifest, crmQueries } from '../../src/index.ts';

type PoolHandle = ReturnType<typeof createPool>;
interface PoolClient {
  query: PoolHandle['query'];
}

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('crm.activity_log SQL RLS, column privilege, and role boundaries (#9550)', () => {
  const dbName = `ludy_test_crm_activity_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminPool: PoolHandle;
  let appPool: PoolHandle;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });

  const identity = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@activity-inv.test`,
      name: `User ${name}`,
    });

  async function setupOrg() {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Activity Sec Org ${randomUUID().slice(0, 6)}`);
    const adminUser = await identity('admin');
    const memberA = await identity('memberA');
    const memberB = await identity('memberB');
    const viewer = await identity('viewer');
    await adminPool.query(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')",
      [orgId, adminUser, memberA, memberB, viewer],
    );
    const party = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Khách bảo mật' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const deal = await rt.execute<Deal>(
      'crm.deal.create',
      { partyId: party.partyId, title: 'Cơ hội bảo mật', amount: '10000000', expectedClose: null },
      { actor: asUser(memberA), orgId, idempotencyKey: randomUUID() },
    );
    return { orgId, owner, adminUser, memberA, memberB, viewer, partyId: party.partyId, dealId: deal.id };
  }

  function userToken(orgId: string, userId: string): string {
    return mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? process.env.CROVE_CONTEXT_TOKEN_KEY ?? '', {
      userId,
      orgId,
      sessionId: null,
      aal: 'aal2',
      mfaAt: Math.floor(Date.now() / 1000),
    });
  }

  async function inUserTx<T>(orgId: string, userId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, userToken(orgId, userId)]);
      return await fn(client);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  }

  async function expectSqlPrivilegeOrRlsDenied(orgId: string, userId: string, sqlText: string, params: readonly unknown[]): Promise<void> {
    await inUserTx(orgId, userId, async (client) => {
      await expect(client.query(sqlText, [...params])).rejects.toMatchObject({ code: '42501' });
    });
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    const adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    appPool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(appPool);
    rt = new Runtime(db, { manifests: [kernelManifest.tables, crmManifest.tables] }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  }, 60_000);

  afterAll(async () => {
    if (!ADMIN) return;
    await appPool?.end();
    await adminPool?.end();
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('enforces DELETE revocation and column-level UPDATE locks on ludy_crm.activity_log', async () => {
    const orgA = await setupOrg();
    const orgB = await setupOrg();

    const created = await rt.execute<CrmActivityItem>(
      'crm.activity.create',
      { partyId: orgA.partyId, dealId: orgA.dealId, kind: 'note', title: 'Bản ghi khóa cột SQL' },
      { actor: asUser(orgA.memberA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    // Direct DELETE fails even for owner in app context (DELETE privilege is revoked from tenant roles).
    await expectSqlPrivilegeOrRlsDenied(orgA.orgId, orgA.owner, 'DELETE FROM ludy_crm.activity_log WHERE org_id = $1 AND id = $2', [
      orgA.orgId,
      created.id,
    ]);

    // Immutable identity, tenancy, party, and creation-audit columns reject UPDATE even by owner.
    await expectSqlPrivilegeOrRlsDenied(orgA.orgId, orgA.owner, 'UPDATE ludy_crm.activity_log SET party_id = $1 WHERE id = $2', [
      orgA.partyId,
      created.id,
    ]);
    await expectSqlPrivilegeOrRlsDenied(orgA.orgId, orgA.owner, 'UPDATE ludy_crm.activity_log SET created_by_user_id = $1 WHERE id = $2', [
      orgA.memberB,
      created.id,
    ]);
    await expectSqlPrivilegeOrRlsDenied(orgA.orgId, orgA.owner, 'UPDATE ludy_crm.activity_log SET org_id = $1 WHERE id = $2', [
      orgB.orgId,
      created.id,
    ]);
    await expectSqlPrivilegeOrRlsDenied(orgA.orgId, orgA.owner, 'UPDATE ludy_crm.activity_log SET id = $1 WHERE id = $2', [
      randomUUID(),
      created.id,
    ]);
    await expectSqlPrivilegeOrRlsDenied(orgA.orgId, orgA.owner, 'UPDATE ludy_crm.activity_log SET created_at = now() WHERE id = $1', [created.id]);
  });

  it('enforces RESTRICTIVE activity_log_insert and activity_log_update RLS across roles, authors, and orgs', async () => {
    const orgA = await setupOrg();
    const orgB = await setupOrg();

    const memberARow = await rt.execute<CrmActivityItem>(
      'crm.activity.create',
      { partyId: orgA.partyId, dealId: orgA.dealId, kind: 'call', title: 'Cuộc gọi của memberA' },
      { actor: asUser(orgA.memberA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    // INSERT RLS: viewer refused, forged created_by_user_id refused, cross-org INSERT refused.
    await expectSqlPrivilegeOrRlsDenied(
      orgA.orgId,
      orgA.viewer,
      'INSERT INTO ludy_crm.activity_log (org_id, kind, party_id, title, created_by_user_id) VALUES ($1, $2, $3, $4, $5)',
      [orgA.orgId, 'note', orgA.partyId, 'Viewer insert tamper', orgA.viewer],
    );
    await expectSqlPrivilegeOrRlsDenied(
      orgA.orgId,
      orgA.memberB,
      'INSERT INTO ludy_crm.activity_log (org_id, kind, party_id, title, created_by_user_id) VALUES ($1, $2, $3, $4, $5)',
      [orgA.orgId, 'note', orgA.partyId, 'Forged author insert', orgA.memberA],
    );
    await expectSqlPrivilegeOrRlsDenied(
      orgB.orgId,
      orgB.owner,
      'INSERT INTO ludy_crm.activity_log (org_id, kind, party_id, title, created_by_user_id) VALUES ($1, $2, $3, $4, $5)',
      [orgA.orgId, 'note', orgA.partyId, 'Cross-org insert', orgB.owner],
    );

    // UPDATE RLS: peer memberB updates & soft-deletes 0 rows; viewer updates 0 rows; cross-org updates & reads 0 rows.
    const peerUpdateCount = await inUserTx(orgA.orgId, orgA.memberB, async (client) => {
      const res = await client.query('UPDATE ludy_crm.activity_log SET summary = $1 WHERE org_id = $2 AND id = $3', ['Peer tamper', orgA.orgId, memberARow.id]);
      return res.rowCount ?? -1;
    });
    expect(peerUpdateCount).toBe(0);

    const peerSoftDeleteCount = await inUserTx(orgA.orgId, orgA.memberB, async (client) => {
      const res = await client.query('UPDATE ludy_crm.activity_log SET deleted_at = now() WHERE org_id = $1 AND id = $2', [orgA.orgId, memberARow.id]);
      return res.rowCount ?? -1;
    });
    expect(peerSoftDeleteCount).toBe(0);

    const viewerUpdateCount = await inUserTx(orgA.orgId, orgA.viewer, async (client) => {
      const res = await client.query('UPDATE ludy_crm.activity_log SET summary = $1 WHERE org_id = $2 AND id = $3', ['Viewer tamper', orgA.orgId, memberARow.id]);
      return res.rowCount ?? -1;
    });
    expect(viewerUpdateCount).toBe(0);

    const crossOrgCounts = await inUserTx(orgB.orgId, orgB.owner, async (client) => {
      const sel = await client.query('SELECT id FROM ludy_crm.activity_log WHERE id = $1', [memberARow.id]);
      const upd = await client.query('UPDATE ludy_crm.activity_log SET summary = $1 WHERE id = $2', ['Cross-org tamper', memberARow.id]);
      return { selected: sel.rowCount ?? -1, updated: upd.rowCount ?? -1 };
    });
    expect(crossOrgCounts).toEqual({ selected: 0, updated: 0 });

    // Author (memberA), admin, and owner can update permitted mutable columns via SQL (rolled back after check).
    for (const allowedUser of [orgA.memberA, orgA.adminUser, orgA.owner]) {
      const count = await inUserTx(orgA.orgId, allowedUser, async (client) => {
        const res = await client.query('UPDATE ludy_crm.activity_log SET summary = $1 WHERE org_id = $2 AND id = $3', ['Allowed SQL update', orgA.orgId, memberARow.id]);
        return res.rowCount ?? 0;
      });
      expect(count).toBe(1);
    }

    // Runtime boundary check: peer memberB & viewer refusals, cross-org refusals, and viewer read-only capability flags.
    await expect(
      rt.execute('crm.activity.update', { activityId: memberARow.id, title: 'Peer command edit' }, { actor: asUser(orgA.memberB), orgId: orgA.orgId, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ code: 'ACTIVITY_FORBIDDEN', status: 403 });
    await expect(
      rt.execute('crm.activity.delete', { activityId: memberARow.id }, { actor: asUser(orgA.memberB), orgId: orgA.orgId, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ code: 'ACTIVITY_FORBIDDEN', status: 403 });
    await expect(
      rt.execute('crm.activity.create', { partyId: orgA.partyId, kind: 'note', title: 'Viewer blocked' }, { actor: asUser(orgA.viewer), orgId: orgA.orgId, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      rt.execute('crm.activity.update', { activityId: memberARow.id, title: 'Cross-org RPC tamper' }, { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ code: 'ACTIVITY_NOT_FOUND', status: 404 });
    await expect(
      rt.execute('crm.activity.update', { activityId: memberARow.id, title: 'Non-member org tamper' }, { actor: asUser(orgB.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ code: 'NOT_A_MEMBER', status: 403 });
    await expect(
      rt.query('crm.deal.timeline', { dealId: orgA.dealId, filter: 'all' }, { actor: asUser(orgB.owner), orgId: orgB.orgId }),
    ).rejects.toMatchObject({ code: 'DEAL_NOT_FOUND', status: 404 });
    await expect(
      rt.query('crm.deal.timeline', { dealId: orgA.dealId, filter: 'all' }, { actor: asUser(orgB.owner), orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'NOT_A_MEMBER', status: 403 });

    const viewerList = await rt.query<CrmPartyActivityPage>('crm.party.activity_list', { partyId: orgA.partyId }, { actor: asUser(orgA.viewer), orgId: orgA.orgId });
    expect(viewerList.items).toHaveLength(1);
    expect(viewerList.items[0]?.canEdit).toBe(false);
    expect(viewerList.items[0]?.canDelete).toBe(false);

    // Soft-deleted rows are hidden from RPC reads and reject subsequent updates/deletes (preserving immutable history row).
    await rt.execute('crm.activity.delete', { activityId: memberARow.id }, { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() });
    await expect(
      rt.execute('crm.activity.update', { activityId: memberARow.id, title: 'Edit after delete' }, { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ code: 'ACTIVITY_NOT_FOUND', status: 404 });
    await expect(
      rt.execute('crm.activity.delete', { activityId: memberARow.id }, { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ code: 'ACTIVITY_NOT_FOUND', status: 404 });
  });
});
