// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL 17 security invariants for crm.contact.bulk_update & party_profile (#11198):
//   1) Cross-org IDOR, missing, merged, and PDPL-erased party IDs roll back the entire batch atomically (404 PARTY_NOT_FOUND)
//   2) Role/actor guards: viewer, system, and MCP actors refused with 403 FORBIDDEN; foreign org owner rejected with 422 MEMBER_NOT_FOUND
//   3) Bounded batch size (PARTY_BULK_MAX + 1 refused) and zero-PII audit event detail
//   4) Vy/Dy MCP read surface (kernel.mcp.parties) never leaks private target_notes and reflects PDPL erasure of party_profile.tags
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  PARTY_BULK_MAX,
  type Contact,
  type PartyBulkUpdateResult,
  type PersonalDataErasure,
  type PipelineStage,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type Actor, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmManifest, crmQueries } from '../../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

interface McpPartyRow {
  id: string;
  tags: string[];
  lifecycleStage: string;
  ownerUserId: string | null;
  archived: boolean;
}

interface McpPartiesResult {
  parties: McpPartyRow[];
}

suite('crm.contact.bulk_update security invariants (#11198)', () => {
  const dbName = `ludy_test_crm_contact_bulk_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle;
  let appPool: PoolHandle;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
  });

  const identity = (prefix: string, displayName: string | null = null) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${prefix}-${randomUUID().slice(0, 8)}@contact-bulk-inv.test`,
      name: displayName,
    });

  async function createTestOrg() {
    const owner = await identity('owner', 'Owner Inv');
    const { orgId } = await createOrg(rt, asUser(owner), `Contact Bulk Inv Org ${randomUUID().slice(0, 6)}`);
    const member = await identity('member', 'Member Inv');
    const viewer = await identity('viewer', 'Viewer Inv');
    await adminPool.query(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')",
      [orgId, member, viewer],
    );
    await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asUser(owner), orgId, idempotencyKey: randomUUID() });
    return { orgId, owner, member, viewer };
  }

  type OrgCtx = Awaited<ReturnType<typeof createTestOrg>>;

  const exec = <T>(o: OrgCtx, name: string, input: unknown, actor: Actor = asUser(o.owner)) =>
    rt.execute<T>(name, input, { actor, orgId: o.orgId, idempotencyKey: randomUUID() });

  const query = <T>(o: OrgCtx, name: string, input: unknown, actor: Actor = asUser(o.owner)) =>
    rt.query<T>(name, input, { actor, orgId: o.orgId });

  async function makeParty(o: OrgCtx, kind: 'person' | 'organization', name: string, email?: string): Promise<string> {
    const res = await exec<{ partyId: string }>(o, 'kernel.party.create', {
      kind,
      name,
      ...(email ? { email } : {}),
    });
    return res.partyId;
  }

  async function insertMcpGrant(orgId: string, userId: string): Promise<string> {
    const id = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by)
       VALUES ($1, $2, $3, $4, 'Vy Test', 'vy.example.test', ARRAY['ludy.read'], $5, now(), now() + interval '30 days', $3)`,
      [orgId, id, userId, `client-${id}`, `oauth-${id}`],
    );
    return id;
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    appPool = createPool({ connectionString: app.toString(), max: 6 });
    db = createDb(appPool);
    rt = new Runtime(db, { manifests: [kernelManifest.tables, crmManifest.tables] }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  });

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('atomically rolls back cross-org IDOR, missing, merged, and PDPL-erased party IDs with zero partial mutation', async () => {
    const orgA = await createTestOrg();
    const orgB = await createTestOrg();
    const validA = await makeParty(orgA, 'person', 'Valid Party Org A');
    const foreignB = await makeParty(orgB, 'person', 'Foreign Party Org B');
    const mergedTarget = await makeParty(orgA, 'person', 'Merged Target A');
    const mergedDup = await makeParty(orgA, 'person', 'Merged Duplicate A');
    const erasedA = await makeParty(orgA, 'person', 'Erased Party A');

    await adminPool.query(`UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2`, [
      orgA.orgId,
      mergedDup,
      mergedTarget,
    ]);
    await adminPool.query(`UPDATE ludy_kernel.party SET erased_at = now() WHERE org_id = $1 AND id = $2`, [
      orgA.orgId,
      erasedA,
    ]);

    await expect(
      exec(orgA, 'crm.contact.bulk_update', {
        action: 'add_tags',
        partyIds: [validA, foreignB],
        tags: ['idor-canary'],
      }),
    ).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });

    await expect(
      exec(orgA, 'crm.contact.bulk_update', {
        action: 'set_lifecycle_stage',
        partyIds: [validA, randomUUID()],
        lifecycleStage: 'customer',
      }),
    ).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });

    await expect(
      exec(orgA, 'crm.contact.bulk_update', {
        action: 'archive',
        partyIds: [validA, mergedDup],
      }),
    ).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });

    await expect(
      exec(orgA, 'crm.contact.bulk_update', {
        action: 'assign_owner',
        partyIds: [validA, erasedA],
        ownerUserId: orgA.owner,
      }),
    ).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });

    const { rows: profilesA } = await adminPool.query(
      `SELECT party_id FROM ludy_crm.party_profile WHERE org_id = $1 AND party_id = $2`,
      [orgA.orgId, validA],
    );
    expect(profilesA).toHaveLength(0);
    const { rows: profilesB } = await adminPool.query(
      `SELECT party_id FROM ludy_crm.party_profile WHERE org_id = $1 AND party_id = $2`,
      [orgB.orgId, foreignB],
    );
    expect(profilesB).toHaveLength(0);
  });

  it('refuses viewer, system, MCP actors, cross-org owners, and batches above PARTY_BULK_MAX', async () => {
    const orgA = await createTestOrg();
    const orgB = await createTestOrg();
    const p1 = await makeParty(orgA, 'person', 'Guard Party A');

    await expect(
      exec(orgA, 'crm.contact.bulk_update', { action: 'archive', partyIds: [p1] }, asUser(orgA.viewer)),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      exec(orgA, 'crm.contact.bulk_update', { action: 'archive', partyIds: [p1] }, { type: 'system', component: 'test' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const grantId = await insertMcpGrant(orgA.orgId, orgA.owner);
    const mcpActor: UserActor = {
      type: 'user',
      userId: orgA.owner,
      aal: 'aal1',
      mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Vy Test', scopes: ['ludy.read'] },
    };
    await expect(
      exec(orgA, 'crm.contact.bulk_update', { action: 'archive', partyIds: [p1] }, mcpActor),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      exec(orgA, 'crm.contact.bulk_update', {
        action: 'assign_owner',
        partyIds: [p1],
        ownerUserId: orgB.owner,
      }),
    ).rejects.toMatchObject({ code: 'MEMBER_NOT_FOUND', status: 422 });

    const p1After = await query<Contact>(orgA, 'crm.contact.get', { partyId: p1 });
    expect(p1After.profile).toBeUndefined();

    const tooManyIds = Array.from({ length: PARTY_BULK_MAX + 1 }, () => randomUUID());
    await expect(
      exec(orgA, 'crm.contact.bulk_update', { action: 'archive', partyIds: tooManyIds }),
    ).rejects.toBeInstanceOf(DomainError);
  });

  it('writes zero-PII audit rows, hides private target_notes from MCP, and clears/redacts tags on PDPL erasure', async () => {
    const o = await createTestOrg();
    const pdplEmail = `pdpl-inv-${randomUUID().slice(0, 8)}@example.test`;
    const personId = await makeParty(o, 'person', 'CanaryInvPerson881', pdplEmail);
    const companyId = await makeParty(o, 'organization', 'CanaryInvCompany882');

    const added = await exec<PartyBulkUpdateResult>(o, 'crm.contact.bulk_update', {
      action: 'add_tags',
      partyIds: [personId, companyId],
      tags: ['CanaryTag883', 'keep-safe'],
    });
    expect(added.updatedIds.sort()).toEqual([personId, companyId].sort());

    await exec(o, 'crm.contact.bulk_update', {
      action: 'add_tags',
      partyIds: [companyId],
      tags: [pdplEmail],
    });
    await exec(o, 'crm.party_profile.set', {
      partyId: companyId,
      lifecycleStage: 'prospect',
      targetNotes: 'SecretTargetNoteNeverExpose999',
    });

    const { rows: auditRows } = await adminPool.query<{ detail: Record<string, unknown> }>(
      `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'crm.contact.bulk_update' ORDER BY occurred_at ASC`,
      [o.orgId],
    );
    expect(auditRows.length).toBeGreaterThanOrEqual(2);
    const serializedAudit = JSON.stringify(auditRows);
    expect(serializedAudit).not.toContain('CanaryInvPerson881');
    expect(serializedAudit).not.toContain('CanaryInvCompany882');
    expect(serializedAudit).not.toContain('CanaryTag883');
    expect(serializedAudit).not.toContain(pdplEmail);

    const grantId = await insertMcpGrant(o.orgId, o.owner);
    const mcpActor: UserActor = {
      type: 'user',
      userId: o.owner,
      aal: 'aal1',
      mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Vy Test', scopes: ['ludy.read'] },
    };

    const preEraseMcp = await query<McpPartiesResult>(o, 'kernel.mcp.parties', { limit: 20 }, mcpActor);
    expect(JSON.stringify(preEraseMcp)).not.toContain('SecretTargetNoteNeverExpose999');

    const erased = await exec<PersonalDataErasure>(o, 'kernel.personal_data.erase', { value: pdplEmail });
    expect(erased.erased).toContainEqual({ column: 'ludy_crm.party_profile.tags', rows: 2 });

    const postEraseMcp = await query<McpPartiesResult>(o, 'kernel.mcp.parties', { limit: 20 }, mcpActor);
    expect(postEraseMcp.parties.find((p) => p.id === companyId)?.tags).toEqual(['CanaryTag883', 'keep-safe']);
    expect(JSON.stringify(postEraseMcp)).not.toContain(pdplEmail);

    const erasedListRow = (await query<{ items: Contact[]; next: string | null }>(o, 'crm.contact.list', {})).items.find(
      (c) => c.id === personId,
    );
    expect(typeof erasedListRow?.erasedAt).toBe('string');
  });
});
