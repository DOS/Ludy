// SPDX-License-Identifier: AGPL-3.0-only
// Database tests for crm.contact.bulk_update (#11198):
// atomic add_tags / remove_tags (case-insensitive dedup, 50-tag limit rollback), assign_owner (active org member check),
// set_lifecycle_stage, safe archive / unarchive (default list exclusion, linked deals intact), tag filter in crm.contact.list,
// cross-org IDOR & invalid/merged/erased ID atomic rollback (404 PARTY_NOT_FOUND with zero partial mutation),
// viewer/MCP/system 403 guards, PARTY_BULK_MAX + 1 rejection, deadlock-safe opposite-order concurrency,
// single zero-PII audit row, and Vy/Dy MCP read parity via kernel.mcp.parties.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  PARTY_BULK_MAX,
  PARTY_TAGS_MAX_PER_PARTY,
  type Contact,
  type Deal,
  type PartyBulkUpdateResult,
  type PersonalDataErasure,
  type PipelineStage,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type Actor, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmManifest, crmQueries } from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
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

suite('crm.contact.bulk_update on PostgreSQL (#11198)', () => {
  const dbName = `ludy_test_crm_contact_bulk_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      email: `${prefix}-${randomUUID().slice(0, 8)}@contact-bulk.example`,
      name: displayName,
    });

  async function createTestOrg() {
    const owner = await identity('owner', 'Nguyễn Chủ Doanh Nghiệp');
    const { orgId } = await createOrg(rt, asUser(owner), `Contact Bulk Org ${randomUUID().slice(0, 6)}`);
    const admin = await identity('admin', 'Phạm Quản Trị');
    const member = await identity('member', 'Trần Nhân Viên');
    const viewer = await identity('viewer', 'Lê Người Xem');
    await adminPool.query(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
      [orgId, admin, member, viewer],
    );
    const stages = await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asUser(owner), orgId, idempotencyKey: randomUUID() });
    return { orgId, owner, admin, member, viewer, stages };
  }

  type OrgCtx = Awaited<ReturnType<typeof createTestOrg>>;

  const exec = <T>(o: OrgCtx, name: string, input: unknown, actor: Actor = asUser(o.owner)) =>
    rt.execute<T>(name, input, { actor, orgId: o.orgId, idempotencyKey: randomUUID() });

  const query = <T>(o: OrgCtx, name: string, input: unknown, actor: Actor = asUser(o.owner)) =>
    rt.query<T>(name, input, { actor, orgId: o.orgId });

  async function makeParty(o: OrgCtx, kind: 'person' | 'organization', name: string): Promise<string> {
    const res = await exec<{ partyId: string }>(o, 'kernel.party.create', { kind, name });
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

  it('adds and removes tags case-insensitively, supports tag filtering, enforces 50-tag cap atomically, and writes 1 zero-PII audit row', async () => {
    const o = await createTestOrg();
    const p1 = await makeParty(o, 'person', 'CanaryPersonName771');
    const p2 = await makeParty(o, 'organization', 'CanaryCompanyName772');

    // Add tags with duplicate IDs and mixed-case duplicates.
    const addRes = await exec<PartyBulkUpdateResult>(o, 'crm.contact.bulk_update', {
      action: 'add_tags',
      partyIds: [p2, p1, p2],
      tags: ['VIP', 'vip', 'Q2-2026'],
    });
    const sorted = [p1, p2].sort();
    expect(addRes).toEqual({ updatedIds: sorted, skippedIds: [] });

    // Re-adding the same tags case-insensitively is a no-op (all skipped).
    const repeatRes = await exec<PartyBulkUpdateResult>(o, 'crm.contact.bulk_update', {
      action: 'add_tags',
      partyIds: [p1, p2],
      tags: ['vip'],
    });
    expect(repeatRes).toEqual({ updatedIds: [], skippedIds: sorted });

    // Tag filter in crm.contact.list matches case-insensitively.
    const byTag = await query<{ items: Contact[]; next: string | null }>(o, 'crm.contact.list', {
      filters: { v: 1, all: [{ field: 'tag', op: 'is', value: 'vIp' }] },
    });
    expect(byTag.items.map((c) => c.id).sort()).toEqual(sorted);
    expect(byTag.items.find((c) => c.id === p1)?.profile?.tags).toEqual(['Q2-2026', 'VIP']);

    // Remove one tag case-insensitively, preserving the other tag.
    const removeRes = await exec<PartyBulkUpdateResult>(o, 'crm.contact.bulk_update', {
      action: 'remove_tags',
      partyIds: [p1, p2],
      tags: ['q2-2026'],
    });
    expect(removeRes).toEqual({ updatedIds: sorted, skippedIds: [] });

    const p1AfterRemove = await query<Contact>(o, 'crm.contact.get', { partyId: p1 });
    expect(p1AfterRemove.profile?.tags).toEqual(['VIP']);

    // Exceeding PARTY_TAGS_MAX_PER_PARTY (50) on p1 rolls back atomically so p2 is also unchanged.
    const fortyNineTags = Array.from({ length: PARTY_TAGS_MAX_PER_PARTY - 1 }, (_, i) => `tag-${i + 1}`);
    await exec(o, 'crm.party_profile.set', { partyId: p1, lifecycleStage: 'lead', tags: ['VIP', ...fortyNineTags] });
    await expect(
      exec(o, 'crm.contact.bulk_update', {
        action: 'add_tags',
        partyIds: [p2, p1],
        tags: ['overflow-tag'],
      }),
    ).rejects.toMatchObject({ code: 'PARTY_TAGS_LIMIT', status: 422 });

    // Confirm p2 did NOT receive 'overflow-tag' (atomic rollback).
    const p2AfterRollback = await query<Contact>(o, 'crm.contact.get', { partyId: p2 });
    expect(p2AfterRollback.profile?.tags).toEqual(['VIP']);

    // Single zero-PII audit row per bulk command: no party names or tag strings in audit detail.
    const { rows: auditRows } = await adminPool.query<{ detail: Record<string, unknown> }>(
      `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'crm.contact.bulk_update' ORDER BY occurred_at ASC`,
      [o.orgId],
    );
    expect(auditRows.length).toBeGreaterThanOrEqual(3);
    const serialized = JSON.stringify(auditRows);
    expect(serialized).not.toContain('CanaryPersonName771');
    expect(serialized).not.toContain('CanaryCompanyName772');
    expect(serialized).not.toContain('Q2-2026');
    expect(auditRows[0]?.detail).toMatchObject({
      action: 'add_tags',
      partyIds: sorted,
      skippedIds: [],
      count: 2,
      tagCount: 2,
    });
  });

  it('assigns/unassigns active org members, rejects cross-org/invalid owners atomically, and updates lifecycle stage', async () => {
    const orgA = await createTestOrg();
    const orgB = await createTestOrg();
    const p1 = await makeParty(orgA, 'person', 'Nguyễn An');
    const p2 = await makeParty(orgA, 'organization', 'Công ty Bình Minh');

    const assignRes = await exec<PartyBulkUpdateResult>(orgA, 'crm.contact.bulk_update', {
      action: 'assign_owner',
      partyIds: [p1, p2],
      ownerUserId: orgA.member,
    });
    expect(assignRes.updatedIds.sort()).toEqual([p1, p2].sort());

    // Rejects member from orgB with 422 MEMBER_NOT_FOUND and leaves existing owners intact.
    await expect(
      exec(orgA, 'crm.contact.bulk_update', {
        action: 'assign_owner',
        partyIds: [p1, p2],
        ownerUserId: orgB.owner,
      }),
    ).rejects.toMatchObject({ code: 'MEMBER_NOT_FOUND', status: 422 });

    const p1StillAssigned = await query<Contact>(orgA, 'crm.contact.get', { partyId: p1 });
    expect(p1StillAssigned.profile?.targetOwnerUserId).toBe(orgA.member);

    // Unassign owner with null.
    const unassignRes = await exec<PartyBulkUpdateResult>(orgA, 'crm.contact.bulk_update', {
      action: 'assign_owner',
      partyIds: [p1],
      ownerUserId: null,
    });
    expect(unassignRes).toEqual({ updatedIds: [p1], skippedIds: [] });

    // Update lifecycle stage and verify idempotent skip on repeat.
    const stageRes = await exec<PartyBulkUpdateResult>(orgA, 'crm.contact.bulk_update', {
      action: 'set_lifecycle_stage',
      partyIds: [p1, p2],
      lifecycleStage: 'customer',
    });
    expect(stageRes.updatedIds.sort()).toEqual([p1, p2].sort());

    const repeatStage = await exec<PartyBulkUpdateResult>(orgA, 'crm.contact.bulk_update', {
      action: 'set_lifecycle_stage',
      partyIds: [p1, p2],
      lifecycleStage: 'customer',
    });
    expect(repeatStage).toEqual({ updatedIds: [], skippedIds: [p1, p2].sort() });
  });

  it('safely archives and restores parties without corrupting linked deals, and filters archived out of default list', async () => {
    const o = await createTestOrg();
    const companyId = await makeParty(o, 'organization', 'Công ty Lưu Trữ An Toàn');
    const personId = await makeParty(o, 'person', 'Trần Thị Lưu Trữ');
    await adminPool.query(`UPDATE ludy_kernel.party SET company_id = $3 WHERE org_id = $1 AND id = $2`, [
      o.orgId,
      personId,
      companyId,
    ]);
    const deal = await exec<Deal>(o, 'crm.deal.create', {
      partyId: companyId,
      title: 'Deal gắn công ty lưu trữ',
      amount: '50000000',
      expectedClose: null,
    });

    const archiveRes = await exec<PartyBulkUpdateResult>(o, 'crm.contact.bulk_update', {
      action: 'archive',
      partyIds: [companyId, personId],
    });
    expect(archiveRes.updatedIds.sort()).toEqual([companyId, personId].sort());

    // Default crm.contact.list excludes archived parties; includeArchived includes them for duplicate checks.
    const defaultList = await query<{ items: Contact[]; next: string | null }>(o, 'crm.contact.list', {});
    expect(defaultList.items.map((c) => c.id)).not.toContain(companyId);
    expect(defaultList.items.map((c) => c.id)).not.toContain(personId);

    const withArchived = await query<{ items: Contact[]; next: string | null }>(o, 'crm.contact.list', {
      includeArchived: true,
    });
    expect(withArchived.items.map((c) => c.id).sort()).toEqual([companyId, personId].sort());
    // Company peopleCount excludes archived people.
    expect(withArchived.items.find((c) => c.id === companyId)?.peopleCount).toBe(0);

    // Explicit archived=true filter returns archived parties with archivedAt timestamp.
    const archivedList = await query<{ items: Contact[]; next: string | null }>(o, 'crm.contact.list', {
      filters: { v: 1, all: [{ field: 'archived', op: 'is', value: true }] },
    });
    expect(archivedList.items.map((c) => c.id).sort()).toEqual([companyId, personId].sort());
    expect(archivedList.items.every((c) => typeof c.profile?.archivedAt === 'string')).toBe(true);

    // Linked deal and ludy_kernel.party remain completely intact.
    const dealStillIntact = await query<Deal>(o, 'crm.deal.get', { dealId: deal.id });
    expect(dealStillIntact.partyId).toBe(companyId);
    expect(dealStillIntact.title).toBe('Deal gắn công ty lưu trữ');

    // Unarchive restores parties back to default list.
    const unarchiveRes = await exec<PartyBulkUpdateResult>(o, 'crm.contact.bulk_update', {
      action: 'unarchive',
      partyIds: [companyId, personId],
    });
    expect(unarchiveRes.updatedIds.sort()).toEqual([companyId, personId].sort());

    const restoredList = await query<{ items: Contact[]; next: string | null }>(o, 'crm.contact.list', {});
    expect(restoredList.items.map((c) => c.id).sort()).toEqual([companyId, personId].sort());
    expect(restoredList.items.every((c) => c.profile?.archivedAt === null)).toBe(true);
  });

  it('atomically rolls back the entire transaction on cross-org IDOR, missing, merged, or PDPL-erased IDs', async () => {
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

    // 1. Cross-org IDOR: [validA, foreignB] must reject with 404 PARTY_NOT_FOUND and leave BOTH untouched.
    await expect(
      exec(orgA, 'crm.contact.bulk_update', {
        action: 'add_tags',
        partyIds: [validA, foreignB],
        tags: ['idor-canary'],
      }),
    ).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });

    // 2. Non-existent UUID alongside validA must also roll back completely.
    await expect(
      exec(orgA, 'crm.contact.bulk_update', {
        action: 'set_lifecycle_stage',
        partyIds: [validA, randomUUID()],
        lifecycleStage: 'customer',
      }),
    ).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });

    // 3. Merged duplicate alongside validA must roll back completely.
    await expect(
      exec(orgA, 'crm.contact.bulk_update', {
        action: 'archive',
        partyIds: [validA, mergedDup],
      }),
    ).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });

    // 4. PDPL-erased party alongside validA must roll back completely.
    await expect(
      exec(orgA, 'crm.contact.bulk_update', {
        action: 'assign_owner',
        partyIds: [validA, erasedA],
        ownerUserId: orgA.owner,
      }),
    ).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });

    // Verify ZERO partial mutations exist on validA or foreignB.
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

  it('enforces role/actor guards, rejects PARTY_BULK_MAX + 1 IDs, stays deadlock-free under opposite-order concurrency, and exposes updated fields via MCP', async () => {
    const o = await createTestOrg();
    const p1 = await makeParty(o, 'person', 'Nguyễn Đồng Thời 1');
    const p2 = await makeParty(o, 'person', 'Nguyễn Đồng Thời 2');

    // Viewer, system, and MCP actors are refused with 403 FORBIDDEN.
    await expect(
      exec(o, 'crm.contact.bulk_update', { action: 'archive', partyIds: [p1] }, asUser(o.viewer)),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      exec(o, 'crm.contact.bulk_update', { action: 'archive', partyIds: [p1] }, { type: 'system', component: 'test' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const grantId = await insertMcpGrant(o.orgId, o.owner);
    const mcpActor: UserActor = {
      type: 'user',
      userId: o.owner,
      aal: 'aal1',
      mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Vy Test', scopes: ['ludy.read'] },
    };
    await expect(
      exec(o, 'crm.contact.bulk_update', { action: 'archive', partyIds: [p1] }, mcpActor),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Exceeding PARTY_BULK_MAX (100) fails input validation.
    const tooManyIds = Array.from({ length: PARTY_BULK_MAX + 1 }, () => randomUUID());
    await expect(
      exec(o, 'crm.contact.bulk_update', { action: 'archive', partyIds: tooManyIds }),
    ).rejects.toBeInstanceOf(DomainError);

    // Deadlock-free opposite-order concurrent bulk updates.
    const [r1, r2] = await Promise.all([
      exec<PartyBulkUpdateResult>(o, 'crm.contact.bulk_update', {
        action: 'add_tags',
        partyIds: [p1, p2],
        tags: ['vip', 'nha-phan-phoi'],
      }),
      exec<PartyBulkUpdateResult>(o, 'crm.contact.bulk_update', {
        action: 'assign_owner',
        partyIds: [p2, p1],
        ownerUserId: o.admin,
      }),
    ]);
    expect(r1.updatedIds.sort()).toEqual([p1, p2].sort());
    expect(r2.updatedIds.sort()).toEqual([p1, p2].sort());

    await exec(o, 'crm.contact.bulk_update', {
      action: 'set_lifecycle_stage',
      partyIds: [p1],
      lifecycleStage: 'prospect',
    });
    await exec(o, 'crm.contact.bulk_update', {
      action: 'archive',
      partyIds: [p2],
    });

    // Seed private target_notes to confirm kernel.mcp.parties never leaks target_notes.
    await exec(o, 'crm.party_profile.set', {
      partyId: p1,
      lifecycleStage: 'prospect',
      targetNotes: 'SecretTargetNoteNeverExpose999',
    });

    // Vy/Dy MCP read parity via kernel.mcp.parties.
    const mcpResult = await query<McpPartiesResult>(o, 'kernel.mcp.parties', { limit: 10 }, mcpActor);
    const mcpP1 = mcpResult.parties.find((p) => p.id === p1);
    const mcpP2 = mcpResult.parties.find((p) => p.id === p2);
    expect(mcpP1).toMatchObject({
      tags: ['nha-phan-phoi', 'vip'],
      lifecycleStage: 'prospect',
      ownerUserId: o.admin,
      archived: false,
    });
    expect(mcpP2).toMatchObject({
      tags: ['nha-phan-phoi', 'vip'],
      lifecycleStage: 'lead',
      ownerUserId: o.admin,
      archived: true,
    });
    expect(JSON.stringify(mcpResult)).not.toContain('SecretTargetNoteNeverExpose999');

    // PDPL erasure clears tags on the erased person party and removes PII-matching tags on other parties.
    const pdplEmail = `pdpl-tag-${randomUUID().slice(0, 8)}@example.test`;
    const pdplPerson = (
      await exec<{ partyId: string }>(o, 'kernel.party.create', {
        kind: 'person',
        name: 'Phạm Dữ Liệu Cá Nhân',
        email: pdplEmail,
      })
    ).partyId;
    const pdplCompany = await makeParty(o, 'organization', 'Công ty Liên Quan PDPL');
    await exec(o, 'crm.contact.bulk_update', {
      action: 'add_tags',
      partyIds: [pdplPerson],
      tags: ['vip-personal'],
    });
    await exec(o, 'crm.contact.bulk_update', {
      action: 'add_tags',
      partyIds: [pdplCompany],
      tags: ['keep-me', pdplEmail],
    });

    const erased = await exec<PersonalDataErasure>(o, 'kernel.personal_data.erase', { value: pdplEmail });
    expect(erased.erased).toContainEqual({ column: 'ludy_crm.party_profile.tags', rows: 2 });

    const postEraseMcp = await query<McpPartiesResult>(o, 'kernel.mcp.parties', { limit: 20 }, mcpActor);
    expect(postEraseMcp.parties.find((p) => p.id === pdplCompany)?.tags).toEqual(['keep-me']);
    expect(JSON.stringify(postEraseMcp)).not.toContain(pdplEmail);
    expect(JSON.stringify(postEraseMcp)).not.toContain('vip-personal');
  });
});
