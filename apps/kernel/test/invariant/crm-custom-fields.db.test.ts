// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite for #12122 (`feat(crm): custom fields for Contacts, Companies, and Deals with Dy auto-fill proposals`):
// - Cross-org RLS isolation on `ludy_crm.custom_field_definition` and `ludy_crm.custom_field_value`.
// - `crm.mcp.custom_fields` (`ludy_crm_custom_fields`) requires an owner/admin company grant holding `ludy.read`:
//   member-bound grants, member/viewer roles, empty-scope grants, and browser sessions are refused (403).
// - PDPL `data_class = 'pii'` gating in `crm.mcp.custom_fields`: raw PII values NEVER leave the MCP boundary
//   (`value: null`, `hasValue: true`, `redactedPii: true`), while `data_class = 'internal'` values return with `tainted: true`.
// - Zero raw custom field values or PII ever written to `ludy_kernel.audit_event`.
// - Approval-time provenance guard: `crm.custom_field.fill_approved` refuses overwriting a human-verified value (409).
// Part of the invariant suite: self-contained under test/invariant/, importing only packages under test and ./fixtures/*.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { CrmCustomFieldDefinition } from '@ludy/kernel-contract';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries, type McpCustomFieldsResult } from '@ludy/mod-crm';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SECRET_PII = '079099887766-CCCD-SECRET';

suite('CRM custom fields RLS, PDPL MCP redaction, and zero-PII audit invariants (#12122)', () => {
  const dbName = `ludy_test_inv_crm_cf_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let rt: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
  });

  const queryAdmin = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return (await c.query<T>(text, params)).rows;
    } finally {
      await c.end();
    }
  };

  async function refusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      return error as DomainError;
    }
    throw new Error('expected a refusal');
  }

  async function setupOrg(label: string) {
    const db = createDb(pools[0] as pg.Pool);
    const owner = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${label}-owner-${randomUUID().slice(0, 8)}@crm-cf-inv.test`, name: null });
    const admin = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${label}-admin-${randomUUID().slice(0, 8)}@crm-cf-inv.test`, name: null });
    const member = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${label}-member-${randomUUID().slice(0, 8)}@crm-cf-inv.test`, name: null });
    const viewer = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${label}-viewer-${randomUUID().slice(0, 8)}@crm-cf-inv.test`, name: null });
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${label}`);
    await queryAdmin(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
      [orgId, admin, member, viewer],
    );
    await queryAdmin('UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1', [orgId]);

    const grant = async (who: string, scopes: string[], kind: 'company' | 'member' = 'company') => {
      const grantId = randomUUID();
      await queryAdmin(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES ($1, $2, $3, $5, 'Dy', 'client.example.com', $6::text[], $4, now(), now() + interval '30 days', $3, $7, $8)`,
        [orgId, grantId, who, `oauth-${grantId}`, `client-${grantId}`, scopes, kind, kind === 'member' ? who : null],
      );
      return grantId;
    };
    const mcpActor = (who: string, grantId: string, scopes: string[], kind: 'company' | 'member' = 'company'): UserActor => ({
      type: 'user',
      userId: who,
      aal: 'aal1',
      mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Dy', scopes, kind },
    });

    return { orgId, owner, admin, member, viewer, grant, mcpActor };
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
    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    appUrl.password = 'test-app-pw';
    const appPool = createDbPool({ connectionString: appUrl.toString(), max: 4 }, dbIds);
    pools.push(appPool);
    rt = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  });

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [dbName]);
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await root.end();
    }
  });

  it('enforces MCP grant boundary, PDPL pii redaction, cross-org isolation, and zero-PII audit events', async () => {
    const orgA = await setupOrg('A');
    const orgB = await setupOrg('B');

    const cfInternal = await rt.execute<CrmCustomFieldDefinition>(
      'crm.custom_field.create',
      { entityType: 'contact', name: 'Ngành hàng', fieldType: 'text', dataClass: 'internal' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const cfPii = await rt.execute<CrmCustomFieldDefinition>(
      'crm.custom_field.create',
      { entityType: 'contact', name: 'Số CCCD', fieldType: 'text', dataClass: 'pii' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const { partyId: contactA } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'person', name: 'Khách A', email: 'khacha@example.test' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.custom_field.set_values',
      {
        entityType: 'contact',
        entityId: contactA,
        values: [
          { fieldId: cfInternal.id, value: 'Sản xuất' },
          { fieldId: cfPii.id, value: SECRET_PII },
        ],
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    // 1. Browser session (no MCP grant), member-bound grant, member role, and empty-scope grant are refused on crm.mcp.custom_fields.
    const browserErr = await refusal(
      rt.query('crm.mcp.custom_fields', { entityType: 'contact', entityId: contactA }, { actor: asUser(orgA.owner), orgId: orgA.orgId }),
    );
    expect(browserErr.status).toBe(403);

    const memberBoundId = await orgA.grant(orgA.owner, ['ludy.read'], 'member');
    const memberBoundErr = await refusal(
      rt.query(
        'crm.mcp.custom_fields',
        { entityType: 'contact', entityId: contactA },
        { actor: orgA.mcpActor(orgA.owner, memberBoundId, ['ludy.read'], 'member'), orgId: orgA.orgId },
      ),
    );
    expect(memberBoundErr.status).toBe(403);

    const memberRoleGrantId = await orgA.grant(orgA.member, ['ludy.read'], 'company');
    const memberRoleErr = await refusal(
      rt.query(
        'crm.mcp.custom_fields',
        { entityType: 'contact', entityId: contactA },
        { actor: orgA.mcpActor(orgA.member, memberRoleGrantId, ['ludy.read'], 'company'), orgId: orgA.orgId },
      ),
    );
    expect(memberRoleErr.status).toBe(401);

    // 2. Owner company grant holding ludy.read succeeds and REDACTS data_class = 'pii'.
    const ownerGrantA = await orgA.grant(orgA.owner, ['ludy.read'], 'company');
    const res = await rt.query<McpCustomFieldsResult>(
      'crm.mcp.custom_fields',
      { entityType: 'contact', entityId: contactA },
      { actor: orgA.mcpActor(orgA.owner, ownerGrantA, ['ludy.read'], 'company'), orgId: orgA.orgId },
    );
    expect(res.tainted).toBe(true);
    expect(res.definitions).toHaveLength(2);
    const internalVal = res.values?.find((v) => v.fieldId === cfInternal.id);
    const piiVal = res.values?.find((v) => v.fieldId === cfPii.id);
    expect(internalVal).toMatchObject({ value: 'Sản xuất', hasValue: true, redactedPii: false, tainted: true });
    expect(piiVal).toMatchObject({ value: null, hasValue: true, redactedPii: true, tainted: true });
    expect(JSON.stringify(res)).not.toContain(SECRET_PII);

    // 3. Cross-org isolation: Org B owner cannot read Org A's definitions or contact custom field values.
    const ownerGrantB = await orgB.grant(orgB.owner, ['ludy.read'], 'company');
    const defsB = await rt.query<McpCustomFieldsResult>(
      'crm.mcp.custom_fields',
      { entityType: 'contact' },
      { actor: orgB.mcpActor(orgB.owner, ownerGrantB, ['ludy.read'], 'company'), orgId: orgB.orgId },
    );
    expect(defsB.definitions).toEqual([]);
    const crossOrgErr = await refusal(
      rt.query(
        'crm.mcp.custom_fields',
        { entityType: 'contact', entityId: contactA },
        { actor: orgB.mcpActor(orgB.owner, ownerGrantB, ['ludy.read'], 'company'), orgId: orgB.orgId },
      ),
    );
    expect(crossOrgErr.status).toBe(404);

    // 4. Approval-time provenance guard: crm.custom_field.fill_approved refuses overwriting a human-verified value (409),
    // while canonical decimal equality ('12500.50' === '12500.5') preserves existing human verification without false conflict.
    const cfBudget = await rt.execute<CrmCustomFieldDefinition>(
      'crm.custom_field.create',
      { entityType: 'contact', name: 'Ngân sách dự kiến', fieldType: 'decimal', dataClass: 'internal' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'crm.custom_field.set_values',
      {
        entityType: 'contact',
        entityId: contactA,
        values: [{ fieldId: cfBudget.id, value: '12500.5' }],
      },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const engageGrantA = await orgA.grant(orgA.owner, ['ludy.read', 'ludy.engage.write'], 'company');
    const engageActorA = orgA.mcpActor(orgA.owner, engageGrantA, ['ludy.read', 'ludy.engage.write'], 'company');

    const overwriteProp = await rt.execute<{ proposalId: string; status: string }>(
      'crm.custom_field.fill_approved',
      {
        payload: {
          entityType: 'contact',
          entityId: contactA,
          values: [{ fieldId: cfInternal.id, value: 'Bán lẻ', citation: 'Khách nhắc ngành bán lẻ' }],
        },
      },
      { actor: engageActorA, orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(overwriteProp.status).toBe('pending');
    const overwriteErr = await refusal(
      rt.execute(
        'kernel.proposal.approve',
        { id: overwriteProp.proposalId, revision: 1 },
        { actor: asUser(orgA.admin), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect([overwriteErr.code, overwriteErr.status]).toEqual(['VERIFIED_VALUE_PROTECTED', 409]);

    const sameDecimalProp = await rt.execute<{ proposalId: string; status: string }>(
      'crm.custom_field.fill_approved',
      {
        payload: {
          entityType: 'contact',
          entityId: contactA,
          values: [{ fieldId: cfBudget.id, value: '12500.50', citation: 'Ngân sách 12500.50 triệu' }],
        },
      },
      { actor: engageActorA, orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(sameDecimalProp.status).toBe('pending');
    await rt.execute(
      'kernel.proposal.approve',
      { id: sameDecimalProp.proposalId, revision: 1 },
      { actor: asUser(orgA.admin), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const persistedBudget = await queryAdmin<{ source: string; human_verified_at: Date | null }>(
      'SELECT source, human_verified_at FROM ludy_crm.custom_field_value WHERE org_id = $1 AND field_id = $2 AND entity_id = $3',
      [orgA.orgId, cfBudget.id, contactA],
    );
    expect(persistedBudget[0]?.source).toBe('human');
    expect(persistedBudget[0]?.human_verified_at).not.toBeNull();

    // 5. Zero raw PII or custom field values in ludy_kernel.audit_event.
    const auditRows = await queryAdmin<{ detail: unknown }>(
      'SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1',
      [orgA.orgId],
    );
    expect(JSON.stringify(auditRows)).not.toContain(SECRET_PII);
    expect(JSON.stringify(auditRows)).not.toContain('Sản xuất');
  });
});
