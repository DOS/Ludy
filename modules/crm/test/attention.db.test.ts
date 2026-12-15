// SPDX-License-Identifier: AGPL-3.0-only
// Database tests for E1 mst_status_changed & E2 customer_bounced CRM attention alerts & follow-up sources (#9083):
// - Emits mst_status_changed and customer_bounced items on crm.party.attention under strict org_id isolation;
// - Resolves duplicate_of canonical records and excludes erased parties / erased contact_points;
// - Rejects crm.party.attention_seen on non-dismissible shield kinds cleanly at validation boundary;
// - Provides Dy crm.followup.source facts for customer_bounced & mst_status_changed while rejecting clean/erased/agent calls.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { PartyAttentionList } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmManifest, crmQueries, type FollowupSource } from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('crm.party.attention E1/E2 risk shield (#9083)', () => {
  const dbName = `ludy_test_crm_hygiene_att_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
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
      email: `${name}-${randomUUID().slice(0, 8)}@company.test`,
      name: null,
    });

  async function org() {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const member = await identity('member');
    const viewer = await identity('viewer');
    await adminPool.query(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')",
      [orgId, member, viewer],
    );
    return { orgId, owner, member, viewer };
  }

  type OrgCtx = Awaited<ReturnType<typeof org>>;

  const exec = <T>(o: OrgCtx, name: string, input: unknown, user = o.owner) =>
    rt.execute<T>(name, input, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1, resetOnRelease: false });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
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
  });

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1, resetOnRelease: false });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('emits mst_status_changed and customer_bounced, protects non-dismissible shield kinds, and feeds crm.followup.source', async () => {
    const orgA = await org();
    const orgB = await org();
    await exec(orgA, 'crm.pipeline.setup', {});
    const stages = await rt.query<Array<{ id: string; kind: string }>>('crm.stage.list', {}, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    const openStage = stages.find((s) => s.kind === 'open')!;

    // Synthetic invalid VN tax code (10 digits) for test DB isolation.
    const company = await exec<{ partyId: string; version: number }>(orgA, 'kernel.party.create', {
      kind: 'organization',
      name: 'Cong ty Hung Thinh',
      taxCode: '0109998887',
      address: '12 Quang Trung, Ha Noi',
      email: 'finance@hungthinh.test',
    });
    const deal = await exec<{ id: string }>(orgA, 'crm.deal.create', {
      partyId: company.partyId,
      title: 'Gia han hop dong 2027',
      amount: '42000000',
      stageId: openStage.id,
      expectedClose: null,
    });

    await adminPool.query(
      "INSERT INTO ludy_kernel.tax_lookup_cache (org_id, tax_code, found, name, address, status_text, source, fetched_at, expires_at, updated_at) VALUES ($1, '0109998887', true, 'Cong ty Hung Thinh', '12 Quang Trung, Ha Noi', 'Người nộp thuế không hoạt động tại địa chỉ đã đăng ký', 'casso', now(), now() + interval '1 day', now())",
      [orgA.orgId],
    );
    await adminPool.query(
      "INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason) VALUES ($1, ludy_kernel.mail_address_hash('finance@hungthinh.test'), 'all', 'hard_bounce')",
      [orgA.orgId],
    );

    // Merged duplicate points to `company` and still yields its shield items.
    const dupRes = await adminPool.query<{ id: string }>(
      "INSERT INTO ludy_kernel.party (org_id, kind, name, duplicate_of) VALUES ($1, 'organization', 'Hung Thinh Dup', $2) RETURNING id",
      [orgA.orgId, company.partyId],
    );
    const dupId = dupRes.rows[0]!.id;

    const list = await rt.query<PartyAttentionList>(
      'crm.party.attention',
      { partyId: company.partyId },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(list.items.map((i) => i.kind).sort()).toEqual(['customer_bounced', 'mst_status_changed']);
    const mstItem = list.items.find((i) => i.kind === 'mst_status_changed')!;
    const bounceItem = list.items.find((i) => i.kind === 'customer_bounced')!;
    expect(mstItem.dealId).toBe(deal.id);
    expect(bounceItem.dealId).toBe(deal.id);

    const dupList = await rt.query<PartyAttentionList>(
      'crm.party.attention',
      { partyId: dupId },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(dupList.items.map((i) => i.kind).sort()).toEqual(['customer_bounced', 'mst_status_changed']);

    // Cross-tenant isolation: Org B gets 404 for Org A's party.
    await expect(
      rt.query('crm.party.attention', { partyId: company.partyId }, { actor: asUser(orgB.owner), orgId: orgB.orgId }),
    ).rejects.toMatchObject({ status: 404 });

    // Non-dismissible shield kinds cannot be written into ludy_crm.party_attention_seen (refused cleanly with 422).
    await expect(
      exec(orgA, 'crm.party.attention_seen', {
        partyId: company.partyId,
        kind: 'mst_status_changed',
        targetId: mstItem.targetId,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
    await expect(
      exec(orgA, 'crm.party.attention_seen', {
        partyId: company.partyId,
        kind: 'customer_bounced',
        targetId: bounceItem.targetId,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });

    // Followup source provides safe facts for both shield reasons without sending email/taxCode PII to model prompts.
    const bounceFacts = await rt.query<FollowupSource>(
      'crm.followup.source',
      { reason: 'customer_bounced', partyId: company.partyId, dealId: deal.id },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(bounceFacts).toMatchObject({
      reason: 'customer_bounced',
      dealId: deal.id,
      contactName: 'Cong ty Hung Thinh',
      contactEmail: null,
      quote: null,
    });

    const mstFacts = await rt.query<FollowupSource>(
      'crm.followup.source',
      { reason: 'mst_status_changed', partyId: company.partyId },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(mstFacts).toMatchObject({
      reason: 'mst_status_changed',
      dealId: deal.id,
      contactName: 'Cong ty Hung Thinh',
      contactEmail: 'finance@hungthinh.test',
      quote: null,
    });

    // Clean party returns NO_ACTIVE_HYGIENE_RISK for shield followup drafting.
    const cleanParty = await exec<{ partyId: string }>(orgA, 'kernel.party.create', {
      kind: 'person',
      name: 'Khach Sach Se',
      email: 'clean@hungthinh.test',
    });
    await expect(
      rt.query('crm.followup.source', { reason: 'customer_bounced', partyId: cleanParty.partyId }, { actor: asUser(orgA.member), orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'NO_ACTIVE_HYGIENE_RISK', status: 409 });

    // Viewer & agent actors are refused on followup.source; agents refused on crm.party.attention.
    await expect(
      rt.query('crm.followup.source', { reason: 'customer_bounced', partyId: company.partyId }, { actor: asUser(orgA.viewer), orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      rt.query('crm.party.attention', { partyId: company.partyId }, { actor: { type: 'agent', agentId: randomUUID(), runId: randomUUID() }, orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Once party contact_point is erased, crm.party.attention returns empty shield items and followup.source returns 404.
    await adminPool.query(
      'UPDATE ludy_kernel.contact_point SET erased_at = now(), value_norm = NULL WHERE org_id = $1 AND party_id = $2',
      [orgA.orgId, company.partyId],
    );
    const afterErase = await rt.query<PartyAttentionList>(
      'crm.party.attention',
      { partyId: company.partyId },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(afterErase.items).toHaveLength(0);
    await expect(
      rt.query('crm.followup.source', { reason: 'customer_bounced', partyId: company.partyId }, { actor: asUser(orgA.member), orgId: orgA.orgId }),
    ).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });
  });
});
