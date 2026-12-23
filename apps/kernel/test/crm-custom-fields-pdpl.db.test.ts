// SPDX-License-Identifier: AGPL-3.0-only
// Cross-module PDPL erasure tests for CRM custom fields (#12122, Wave D2):
// - Documented persons matched only by contact_point (retained on accounting books via ludy_finance.purchase_document)
//   still have PII custom fields erased and pending fill_approved proposals swept/rejected.
// - Merged duplicate persons have PII custom fields erased when the kept party is erased.
// - Approved fill_approved proposals never retain raw custom-field PII in proposal.result or idempotency_key.response,
//   and PDPL erasure clears proposal.payload and proposal.result.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { CrmCustomFieldDefinition, Deal, PipelineStage } from '@ludy/kernel-contract';
import { Runtime, type Actor, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmManifest, crmQueries } from '@ludy/mod-crm';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('CRM custom fields cross-module PDPL erasure (#12122)', () => {
  const dbName = `ludy_test_crm_cf_pdpl_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      email: `${prefix}-${randomUUID().slice(0, 8)}@crm-cf-pdpl.example`,
      name: displayName,
    });

  async function createTestOrg() {
    const owner = await identity('owner', 'Nguyễn Chủ Doanh Nghiệp');
    const { orgId } = await createOrg(rt, asUser(owner), `CRM CF PDPL Org ${randomUUID().slice(0, 6)}`);
    const admin = await identity('admin', 'Lê Quản Trị');
    await adminPool.query(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')",
      [orgId, admin],
    );
    return { orgId, owner, admin };
  }

  type OrgCtx = Awaited<ReturnType<typeof createTestOrg>>;

  const exec = <T>(o: OrgCtx, name: string, input: unknown, actor: Actor = asUser(o.owner)) =>
    rt.execute<T>(name, input, { actor, orgId: o.orgId, idempotencyKey: randomUUID() });

  const query = <T>(o: OrgCtx, name: string, input: unknown, actor: Actor = asUser(o.owner)) =>
    rt.query<T>(name, input, { actor, orgId: o.orgId });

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
    appPool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(appPool);
    rt = new Runtime(db, { manifests: [kernelManifest.tables, crmManifest.tables] }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  }, 300_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    try {
      await rootPool.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [dbName]);
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await rootPool.end();
    }
  });

  it('erases PII custom fields and sweeps fill_approved proposals for documented, merged, and approved-fill persons', async () => {
    const o = await createTestOrg();
    const cfContactPii = await exec<CrmCustomFieldDefinition>(o, 'crm.custom_field.create', {
      entityType: 'contact',
      name: 'CCCD khách hàng',
      fieldType: 'text',
      dataClass: 'pii',
    });
    const cfDealPii = await exec<CrmCustomFieldDefinition>(o, 'crm.custom_field.create', {
      entityType: 'deal',
      name: 'Số tài khoản cá nhân',
      fieldType: 'text',
      dataClass: 'pii',
    });
    await exec<PipelineStage[]>(o, 'crm.pipeline.setup', {});
    const stages = await query<PipelineStage[]>(o, 'crm.stage.list', {});
    const stageId = stages.find((s) => s.kind === 'open')!.id;

    // 1. Documented person matched ONLY via contact_point and referenced on a purchase_document keeps the party row
    // (erased_at NULL), while PII custom fields and BOTH pending fill_approved proposals are erased & rejected.
    const { partyId } = await exec<{ partyId: string }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Nguyễn Văn Sổ Sách',
    });
    const deal = await exec<Deal>(o, 'crm.deal.create', {
      title: 'Cơ hội khách trên sổ sách',
      stageId,
      partyId,
      amount: '1000000',
      expectedClose: '2026-12-31',
    });
    await exec(o, 'crm.custom_field.set_values', {
      entityType: 'contact',
      entityId: partyId,
      values: [{ fieldId: cfContactPii.id, value: 'SYNTH-ID-001' }],
    });

    const contactPropId = randomUUID();
    const dealPropId = randomUUID();
    const c = await adminPool.connect();
    try {
      await c.query('BEGIN');
      await c.query("SET LOCAL session_replication_role = 'replica'");
      const { rows: legalEntities } = await c.query<{ id: string }>(
        'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1',
        [o.orgId],
      );
      const legalEntityId = legalEntities[0]!.id;
      await c.query(
        `INSERT INTO ludy_kernel.contact_point (org_id, party_id, kind, value_norm)
         VALUES ($1, $2, 'email', 'doc-cp-only@example.test')`,
        [o.orgId, partyId],
      );
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, legal_entity_id, party_id, invoice_series, invoice_number, invoice_date, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, 'C26TAA', '901', '2026-09-01', 100, 10, 110)`,
        [o.orgId, legalEntityId, partyId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.proposal (org_id, legal_entity_id, id, kind, command, title, payload, eligible_approvers, authors, status)
         VALUES ($1, $2, $3, 'crm.custom_field_fill', 'crm.custom_field.fill_approved', 'Đề xuất điền trường tùy chỉnh', $4::jsonb, ARRAY[$5]::uuid[], '[]'::jsonb, 'pending'),
                ($1, $2, $6, 'crm.custom_field_fill', 'crm.custom_field.fill_approved', 'Đề xuất điền trường tùy chỉnh', $7::jsonb, ARRAY[$5]::uuid[], '[]'::jsonb, 'pending')`,
        [
          o.orgId,
          legalEntityId,
          contactPropId,
          JSON.stringify({
            entityType: 'contact',
            entityId: partyId,
            values: [{ fieldId: cfContactPii.id, value: 'SYNTH-ID-002', citation: 'Mã hồ sơ mới SYNTH-ID-002' }],
          }),
          o.owner,
          dealPropId,
          JSON.stringify({
            entityType: 'deal',
            entityId: deal.id,
            values: [{ fieldId: cfDealPii.id, value: 'SYNTH-ACCT-001', citation: 'Mã tài khoản SYNTH-ACCT-001' }],
          }),
        ],
      );
      await c.query('COMMIT');
    } catch (error) {
      await c.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      c.release();
    }

    await exec(o, 'kernel.personal_data.erase', { value: 'doc-cp-only@example.test' });

    const partyAfter = await adminPool.query<{ name: string; erased_at: Date | null }>(
      'SELECT name, erased_at FROM ludy_kernel.party WHERE org_id = $1 AND id = $2',
      [o.orgId, partyId],
    );
    expect(partyAfter.rows[0]?.name).toBe('Nguyễn Văn Sổ Sách');
    expect(partyAfter.rows[0]?.erased_at).toBeNull();

    const piiLeft = await adminPool.query<{ c: string }>(
      'SELECT count(*)::text AS c FROM ludy_crm.custom_field_value WHERE org_id = $1 AND entity_id = $2',
      [o.orgId, partyId],
    );
    expect(piiLeft.rows[0]?.c).toBe('0');

    const propsAfter = await adminPool.query<{ id: string; status: string; payload: unknown; decision_note: string | null }>(
      'SELECT id, status, payload, decision_note FROM ludy_kernel.proposal WHERE org_id = $1 AND id = ANY($2::uuid[]) ORDER BY id',
      [o.orgId, [contactPropId, dealPropId]],
    );
    expect(propsAfter.rows).toHaveLength(2);
    for (const row of propsAfter.rows) {
      expect(row.status).toBe('rejected');
      expect(row.payload).toEqual({ erased: true });
      expect(row.decision_note).toBe('party erased');
    }

    // 2. Merged duplicate person: PII custom field values on the duplicate row are also erased when the kept party is erased.
    const { partyId: keptId } = await exec<{ partyId: string }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Trần Khách Giữ',
      email: 'kept-merge@example.test',
    });
    const { partyId: dupId } = await exec<{ partyId: string }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Trần Khách Trùng',
      email: 'dup-other@example.test',
    });
    await exec(o, 'crm.custom_field.set_values', {
      entityType: 'contact',
      entityId: dupId,
      values: [{ fieldId: cfContactPii.id, value: 'SYNTH-ID-003' }],
    });
    await exec(o, 'kernel.party.mark_duplicate', {
      partyId: dupId,
      keepId: keptId,
    });
    await exec(o, 'kernel.personal_data.erase', { value: 'kept-merge@example.test' });
    const dupPiiLeft = await adminPool.query<{ c: string }>(
      'SELECT count(*)::text AS c FROM ludy_crm.custom_field_value WHERE org_id = $1 AND entity_id = $2',
      [o.orgId, dupId],
    );
    expect(dupPiiLeft.rows[0]?.c).toBe('0');

    // 3. Approved fill proposal on a contact holding a PII custom field never persists raw values in
    // proposal.result or idempotency_key.response, and PDPL erasure clears proposal.payload and proposal.result.
    const cfContactInternal = await exec<CrmCustomFieldDefinition>(o, 'crm.custom_field.create', {
      entityType: 'contact',
      name: 'Nhóm ưu tiên',
      fieldType: 'text',
      dataClass: 'internal',
    });
    const { partyId: approvedPartyId } = await exec<{ partyId: string }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Phạm Khách Duyệt',
      email: 'approved-fill-erase@example.test',
    });
    const secretPiiMarker = 'PII-SECRET-DO-NOT-PERSIST-9988';
    await exec(o, 'crm.custom_field.set_values', {
      entityType: 'contact',
      entityId: approvedPartyId,
      values: [{ fieldId: cfContactPii.id, value: secretPiiMarker }],
    });
    const grantId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Dy', 'dy.example.test', ARRAY['ludy.read', 'ludy.engage.write']::text[], $5, now(), now() + interval '30 days', $3, 'company', NULL)`,
      [o.orgId, grantId, o.owner, `client-${grantId}`, `oauth-${grantId}`],
    );
    const mcpActor: UserActor = {
      type: 'user',
      userId: o.owner,
      aal: 'aal1',
      mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Dy', scopes: ['ludy.read', 'ludy.engage.write'], kind: 'company' },
    };
    const proposedFill = await rt.execute<{ proposalId: string }>(
      'crm.custom_field.fill_approved',
      {
        payload: {
          entityType: 'contact',
          entityId: approvedPartyId,
          values: [{ fieldId: cfContactInternal.id, value: 'VIP', citation: 'Khách VIP' }],
        },
      },
      { actor: mcpActor, orgId: o.orgId },
    );
    const approveKey = randomUUID();
    await rt.execute(
      'kernel.proposal.approve',
      { id: proposedFill.proposalId, revision: 1 },
      { actor: asUser(o.admin), orgId: o.orgId, idempotencyKey: approveKey },
    );

    const idemRow = await adminPool.query<{ response: unknown }>(
      'SELECT response FROM ludy_kernel.idempotency_key WHERE org_id = $1 AND key = $2',
      [o.orgId, approveKey],
    );
    expect(JSON.stringify(idemRow.rows[0]?.response ?? null)).not.toContain(secretPiiMarker);

    const propBeforeErase = await adminPool.query<{ result: unknown }>(
      'SELECT result FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2',
      [o.orgId, proposedFill.proposalId],
    );
    expect(JSON.stringify(propBeforeErase.rows[0]?.result ?? null)).not.toContain(secretPiiMarker);

    await exec(o, 'kernel.personal_data.erase', { value: 'approved-fill-erase@example.test' });
    const propAfterErase = await adminPool.query<{ payload: unknown; result: unknown }>(
      'SELECT payload, result FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2',
      [o.orgId, proposedFill.proposalId],
    );
    expect(propAfterErase.rows[0]?.payload).toEqual({ erased: true });
    expect(propAfterErase.rows[0]?.result).toBeNull();
  });
});
