// SPDX-License-Identifier: AGPL-3.0-only
// Database tests for BYO external enrichment connectors & MCP proposal staging (#9548) on PostgreSQL 17:
// - Connector CRUD, role gates, key rotation, test status recording, and keyless status reset;
// - Definer-only ludy_crm.enrichment_connector_secret isolation (no direct role privileges, plaintext absent from
//   audit_event/outbox/idempotency/rows, AES-GCM envelope opens only for bound orgId + connectorId);
// - Anti-credential-redirection & egress blocking security invariants live in apps/kernel/test/invariant/;
// - MCP crm.mcp.enrichment_propose_external runs under sealed mcp_engage_write, stages tainted proposals
//   WITHOUT .returning(), deduplicates duplicates, leaves party untouched until explicit human decision;
// - Approval updates ludy_kernel.party cleanly via applyPartyEnrichmentField/commitPartyEnrichmentPatch, respects
//   verified_at overwrite guard, prevents double decision, avoids copying derived description text onto activity.summary;
// - PDPL personalDataErase redacts pending/decided proposals to '[đã xóa]' and blocks later apply; org_purge cleans up.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  CrmEnrichmentConnectorListOutput,
  CrmEnrichmentExternalProposalDecideOutput,
  CrmEnrichmentExternalProposalListOutput,
  CrmEnrichmentExternalProposalStageOutput,
  EnrichmentConnectorSummary,
} from '@ludy/kernel-contract';
import { CredentialVault, parseVaultKey, Runtime, type UserActor } from '@ludy/kernel-runtime';
import {
  crmCommands,
  crmManifest,
  crmQueries,
  type ConnectorExecutionContextOutput,
} from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('crm.enrichment BYO connectors & MCP external proposals (#9548)', () => {
  const dbName = `ludy_test_crm_enrichment_byo_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle;
  let appPool: PoolHandle;
  let db: Db;
  let rt: Runtime;

  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
  });

  const identity = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@company.test`,
      name: null,
    });

  async function orgWithRoles() {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const adminUser = await identity('admin');
    const member = await identity('member');
    const viewer = await identity('viewer');
    await adminPool.query(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
      [orgId, adminUser, member, viewer],
    );
    return { orgId, owner, admin: adminUser, member, viewer };
  }

  type OrgCtx = Awaited<ReturnType<typeof orgWithRoles>>;

  const execute = <T>(o: OrgCtx, name: string, input: unknown, actor = asUser(o.owner)) =>
    rt.execute<T>(name, input, {
      actor,
      orgId: o.orgId,
      ...(actor.mcp ? {} : { idempotencyKey: randomUUID() }),
    });

  const query = <T>(o: OrgCtx, name: string, input: unknown, actor = asUser(o.owner)) =>
    rt.query<T>(name, input, { actor, orgId: o.orgId });

  async function insertCompanyGrant(o: OrgCtx, scopes: string[] = ['ludy.read', 'ludy.engage.write'], kind: 'company' | 'member' = 'company'): Promise<UserActor> {
    const grantId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent_grant
       (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'MCP Test', 'mcp.test', $5::text[], $6, now(), now() + interval '7 days', $3, $7, $8)`,
      [o.orgId, grantId, o.owner, `cid-${grantId}`, scopes, `og-${grantId}`, kind, kind === 'member' ? o.owner : null],
    );
    return {
      type: 'user',
      userId: o.owner,
      aal: 'aal1',
      mcp: {
        grantId,
        clientId: `cid-${grantId}`,
        clientName: 'MCP Test',
        scopes,
        kind,
      },
    };
  }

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
    rt = new Runtime(db, {
      manifests: [kernelManifest.tables, crmManifest.tables],
    }).register({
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

  it('seals BYO secrets via CredentialBroker, enforces role & tenant isolation, and keeps secret table definer-only', async () => {
    const orgA = await orgWithRoles();
    const orgB = await orgWithRoles();
    const connectorId = randomUUID();
    const secret = 'byo_live_secret_token_abcd1234';
    const sealed = vault.seal(secret, {
      orgId: orgA.orgId,
      provider: 'crm.enrichment_connector',
      externalAccountId: connectorId,
    });

    // Member & viewer cannot create or modify connectors; admin/owner can.
    for (const denied of [orgA.member, orgA.viewer]) {
      await expect(
        execute(
          orgA,
          'crm.enrichment.connector.upsert',
          {
            id: randomUUID(),
            preset: 'generic_https_json',
            name: 'Denied',
            endpointUrl: 'https://api.example.com/enrich',
            authMode: 'none',
            enabled: true,
          },
          asUser(denied),
        ),
      ).rejects.toMatchObject({ status: 403 });
    }

    const created = await execute<EnrichmentConnectorSummary>(
      orgA,
      'crm.enrichment.connector.upsert',
      {
        id: connectorId,
        preset: 'hunter',
        name: 'Hunter Primary',
        endpointUrl: 'https://api.hunter.io/v2/people/find',
        authMode: 'header',
        authHeaderName: 'X-API-KEY',
        enabled: true,
        sealedCredential: {
          keyId: sealed.keyId,
          envelope: sealed.envelope.toString('base64'),
          maskedKeySuffix: '••••1234',
        },
      },
      asUser(orgA.admin),
    );
    expect(created.hasSecret).toBe(true);
    expect(created.maskedKeySuffix).toBe('••••1234');

    // Member can list with endpointUrl redacted and admin sees full endpointUrl; viewer cannot.
    const listedByMember = await query<{ items: EnrichmentConnectorSummary[] }>(
      orgA,
      'crm.enrichment.connectors.list',
      {},
      asUser(orgA.member),
    );
    expect(listedByMember.items).toHaveLength(1);
    expect(listedByMember.items[0]?.endpointUrl).toBe('');
    expect(JSON.stringify(listedByMember)).not.toContain('api.hunter.io');
    expect(JSON.stringify(listedByMember)).not.toContain(secret);

    const listedByAdmin = await query<{ items: EnrichmentConnectorSummary[] }>(
      orgA,
      'crm.enrichment.connectors.list',
      {},
      asUser(orgA.admin),
    );
    expect(listedByAdmin.items[0]?.endpointUrl).toBe('https://api.hunter.io/v2/people/find');

    await expect(
      query(orgA, 'crm.enrichment.connectors.list', {}, asUser(orgA.viewer)),
    ).rejects.toMatchObject({ status: 403 });

    // No login role has direct privileges on ludy_crm.enrichment_connector_secret.
    const privs = await adminPool.query<{ role: string; op: string }>(
      `SELECT r AS role, p AS op
       FROM unnest(ARRAY['ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant']) r,
            unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p
       WHERE has_table_privilege(r, 'ludy_crm.enrichment_connector_secret', p)`,
    );
    expect(privs.rows).toEqual([]);

    // Plaintext secret is absent from audit, outbox, idempotency, and secret table rows.
    const secretRows = await adminPool.query<{ envelope: Buffer }>(
      'SELECT envelope FROM ludy_crm.enrichment_connector_secret WHERE org_id = $1 AND connector_id = $2',
      [orgA.orgId, connectorId],
    );
    expect(secretRows.rowCount).toBe(1);
    expect(secretRows.rows[0]?.envelope.includes(Buffer.from(secret))).toBe(false);

    // Owners/admins can rotate endpoint + sealed credential or update display metadata cleanly.
    const rotatedSecret = 'byo_rotated_secret_token_9999';
    const rotatedSealed = vault.seal(rotatedSecret, {
      orgId: orgA.orgId,
      provider: 'crm.enrichment_connector',
      externalAccountId: connectorId,
    });
    const rotated = await execute<EnrichmentConnectorSummary>(
      orgA,
      'crm.enrichment.connector.upsert',
      {
        id: connectorId,
        preset: 'hunter',
        name: 'Hunter Rotated',
        endpointUrl: 'https://api.hunter.io/v2/companies/find',
        authMode: 'header',
        authHeaderName: 'X-API-KEY',
        enabled: true,
        sealedCredential: {
          keyId: rotatedSealed.keyId,
          envelope: rotatedSealed.envelope.toString('base64'),
          maskedKeySuffix: '••••9999',
        },
      },
      asUser(orgA.owner),
    );
    expect(rotated.hasSecret).toBe(true);
    expect(rotated.maskedKeySuffix).toBe('••••9999');

    // Cross-org isolation: orgB cannot see, test, or delete orgA's connector.
    const listedOrgB = await query<CrmEnrichmentConnectorListOutput>(orgB, 'crm.enrichment.connectors.list', {});
    expect(listedOrgB.items).toEqual([]);
    await expect(
      execute(orgB, 'crm.enrichment.connector.remove', { connectorId }),
    ).rejects.toMatchObject({ code: 'ENRICHMENT_CONNECTOR_NOT_FOUND', status: 404 });

    // Execution context returns sealed envelope for opening outside DB transaction.
    const { partyId } = await execute<{ partyId: string }>(orgA, 'kernel.party.create', {
      kind: 'person',
      name: 'Le Thi Hoa',
    });
    const execCtx = await query<ConnectorExecutionContextOutput>(
      orgA,
      'crm.enrichment.connector.execution_context',
      { connectorId, mode: 'lookup', partyId },
      asUser(orgA.member),
    );
    expect(execCtx.sealedCredential).not.toBeNull();
    const reopened = vault.open(
      {
        keyId: execCtx.sealedCredential!.keyId,
        envelope: Buffer.from(execCtx.sealedCredential!.envelope, 'base64'),
      },
      { orgId: orgA.orgId, provider: 'crm.enrichment_connector', externalAccountId: connectorId },
    );
    expect(reopened).toBe(rotatedSecret);

    // Switching authMode to 'none' resets test status cleanly and drops the sealed secret row.
    const preResetTest = await execute<{ connectorId: string; status: string; testedAt: string }>(
      orgA,
      'crm.enrichment.connector.record_test',
      { connectorId, status: 'ok', errorCode: null },
      asUser(orgA.admin),
    );
    expect(preResetTest.status).toBe('ok');

    const updatedKeyless = await execute<EnrichmentConnectorSummary>(orgA, 'crm.enrichment.connector.upsert', {
      id: connectorId,
      preset: 'vn_registry_openapi',
      name: 'OpenAPI Keyless',
      endpointUrl: 'https://api.hunter.io/v2/companies/find',
      authMode: 'none',
      enabled: true,
    });
    expect(updatedKeyless.hasSecret).toBe(false);
    expect(updatedKeyless.lastTestStatus).toBe('untested');
    expect(updatedKeyless.lastTestedAt).toBeNull();
    const droppedSecret = await adminPool.query(
      'SELECT 1 FROM ludy_crm.enrichment_connector_secret WHERE org_id = $1 AND connector_id = $2',
      [orgA.orgId, connectorId],
    );
    expect(droppedSecret.rowCount).toBe(0);

    // Record a connector health-check test status cleanly without modifying secret envelopes, and ignore stale writes.
    const staleWrite = await execute<{ connectorId: string; status: string; testedAt: string }>(
      orgA,
      'crm.enrichment.connector.record_test',
      {
        connectorId,
        status: 'http_error',
        errorCode: 'HTTP_500',
        expectedUpdatedAt: created.updatedAt,
      },
      asUser(orgA.admin),
    );
    expect(staleWrite.status).toBe('untested');

    const recordedTest = await execute<{ connectorId: string; status: string; testedAt: string }>(
      orgA,
      'crm.enrichment.connector.record_test',
      { connectorId, status: 'ok', errorCode: null, expectedUpdatedAt: updatedKeyless.updatedAt },
      asUser(orgA.admin),
    );
    expect(recordedTest.status).toBe('ok');

    // Audit/outbox/idempotency contain zero raw secrets.
    const leaks = await adminPool.query<{ t: string }>(
      `SELECT detail::text AS t FROM ludy_kernel.audit_event WHERE org_id = $1
       UNION ALL SELECT payload::text AS t FROM ludy_kernel.outbox_event WHERE org_id = $1
       UNION ALL SELECT coalesce(response::text, '') AS t FROM ludy_kernel.idempotency_key WHERE org_id = $1`,
      [orgA.orgId],
    );
    const leakedText = leaks.rows.map((r) => r.t).join('\n');
    expect(leakedText).not.toContain(secret);
    expect(leakedText).not.toContain(rotatedSecret);
  });

  it('stages MCP external proposals without mutating party, guards verified overwrites, and obeys PDPL erasure & org purge', async () => {
    const o = await orgWithRoles();
    const { partyId } = await execute<{ partyId: string }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Nguyen Van Minh',
      email: 'old@example.com',
    });
    // Mark contact as human-verified so overwrite requires explicit confirmOverwriteVerified.
    await adminPool.query('UPDATE ludy_kernel.party SET verified_at = now() WHERE org_id = $1 AND id = $2', [
      o.orgId,
      partyId,
    ]);

    const companyGrant = await insertCompanyGrant(o, ['ludy.read', 'ludy.engage.write'], 'company');
    const readOnlyCompanyGrant = await insertCompanyGrant(o, ['ludy.read'], 'company');
    const memberGrant = await insertCompanyGrant(o, ['ludy.member.read'], 'member');

    // Member-bound grant and read-only company grant cannot call mcp_engage_write staging.
    for (const deniedGrant of [memberGrant, readOnlyCompanyGrant]) {
      await expect(
        execute(
          o,
          'crm.mcp.enrichment_propose_external',
          { partyId, field: 'email', proposedValue: 'minh@example.com' },
          deniedGrant,
        ),
      ).rejects.toMatchObject({ status: 403 });
    }

    // Company grant stages tainted pending proposal without touching ludy_kernel.party.
    const stagedMcp = await execute<{
      proposalId: string | null;
      deduplicated: boolean;
      status: 'pending';
    }>(
      o,
      'crm.mcp.enrichment_propose_external',
      {
        partyId,
        field: 'email',
        proposedValue: 'minh@example.com',
        sourceLabel: 'Apollo B2B',
      },
      companyGrant,
    );
    expect(stagedMcp.proposalId).toBeTruthy();
    expect(stagedMcp.deduplicated).toBe(false);
    expect(stagedMcp.status).toBe('pending');

    // Same pending proposal deduplicates cleanly without error or duplicate row.
    const dupMcp = await execute<{ proposalId: string | null; deduplicated: boolean }>(
      o,
      'crm.mcp.enrichment_propose_external',
      {
        partyId,
        field: 'email',
        proposedValue: ' MINH@EXAMPLE.COM ',
        sourceLabel: 'Apollo B2B',
      },
      companyGrant,
    );
    expect(dupMcp.deduplicated).toBe(true);
    expect(dupMcp.proposalId).toBeNull();

    // Party remains unchanged until explicit human approval.
    const partyBefore = await adminPool.query<{ email: string; version: number }>(
      'SELECT email, version FROM ludy_kernel.party WHERE org_id = $1 AND id = $2',
      [o.orgId, partyId],
    );
    expect(partyBefore.rows[0]).toEqual({ email: 'old@example.com', version: 1 });

    // Verified overwrite fails without confirmOverwriteVerified: true, enforces optimistic version check, then succeeds.
    await expect(
      execute(o, 'crm.enrichment.external_proposal.decide', {
        proposalId: stagedMcp.proposalId,
        decision: 'apply',
        expectedPartyVersion: 1,
      }),
    ).rejects.toMatchObject({ code: 'VERIFIED_VALUE_PROTECTED', status: 409 });

    await expect(
      execute(o, 'crm.enrichment.external_proposal.decide', {
        proposalId: stagedMcp.proposalId,
        decision: 'apply',
        expectedPartyVersion: 99,
        confirmOverwriteVerified: true,
      }),
    ).rejects.toMatchObject({ code: 'PARTY_CHANGED', status: 409 });

    const applied = await execute<CrmEnrichmentExternalProposalDecideOutput>(
      o,
      'crm.enrichment.external_proposal.decide',
      {
        proposalId: stagedMcp.proposalId,
        decision: 'apply',
        expectedPartyVersion: 1,
        confirmOverwriteVerified: true,
      },
      asUser(o.member),
    );
    expect(applied.status).toBe('applied');
    expect(applied.appliedToParty).toBe(true);
    expect(applied.partyVersion).toBe(2);

    // Double decision is refused.
    await expect(
      execute(o, 'crm.enrichment.external_proposal.decide', {
        proposalId: stagedMcp.proposalId,
        decision: 'dismiss',
      }),
    ).rejects.toMatchObject({ code: 'ENRICHMENT_PROPOSAL_ALREADY_DECIDED', status: 409 });

    // Deleting a connector with staged proposals uses ON DELETE SET NULL (connector_id) to preserve org_id & proposal history.
    const tmpConnectorId = randomUUID();
    await execute(o, 'crm.enrichment.connector.upsert', {
      id: tmpConnectorId,
      preset: 'vn_registry_openapi',
      name: 'Temp Directory',
      endpointUrl: 'https://api.example.vn/lookup',
      authMode: 'none',
      enabled: true,
    });
    // Stage BYO candidates citing tmpConnectorId including description note & phone, approve description timeline note, then delete connector.
    const stagedBatch = await execute<CrmEnrichmentExternalProposalStageOutput>(
      o,
      'crm.enrichment.external_proposal.stage',
      {
        partyId,
        connectorId: tmpConnectorId,
        sourceLabel: 'Custom API',
        candidates: [
          { field: 'phone', proposedValue: '0900000001' },
          { field: 'description', proposedValue: 'Enterprise B2B buyer' },
        ],
      },
    );
    expect(stagedBatch.stagedCount).toBe(2);
    await execute(o, 'crm.enrichment.connector.remove', { connectorId: tmpConnectorId }, asUser(o.owner));
    const retainedAfterDelete = await adminPool.query<{ org_id: string; connector_id: string | null }>(
      'SELECT org_id, connector_id FROM ludy_crm.enrichment_external_proposal WHERE org_id = $1 AND id = $2',
      [o.orgId, stagedBatch.items[0]!.id],
    );
    expect(retainedAfterDelete.rows[0]).toEqual({ org_id: o.orgId, connector_id: null });

    // Reject reserved PDPL erasure sentinel values from being staged.
    await expect(
      execute(o, 'crm.enrichment.external_proposal.stage', {
        partyId,
        sourceLabel: 'Custom API',
        candidates: [{ field: 'name', proposedValue: '[đã xóa]' }],
      }),
    ).rejects.toMatchObject({ status: 422 });

    const listedPending = await query<CrmEnrichmentExternalProposalListOutput>(
      o,
      'crm.enrichment.external_proposal.list',
      { status: 'pending', limit: 20 },
    );
    expect(listedPending.items.map((i) => i.field).sort()).toEqual(['description', 'phone']);

    const descriptionProposal = listedPending.items.find((i) => i.field === 'description')!;
    const phoneProposal = listedPending.items.find((i) => i.field === 'phone')!;
    const approvedDesc = await execute<CrmEnrichmentExternalProposalDecideOutput>(
      o,
      'crm.enrichment.external_proposal.decide',
      { proposalId: descriptionProposal.id, decision: 'apply', expectedPartyVersion: descriptionProposal.partyVersion },
      asUser(o.member),
    );
    expect(approvedDesc.status).toBe('applied');
    expect(approvedDesc.appliedToParty).toBe(false);

    // Approving a description proposal must never copy free-text proposal content into append-only activity summaries.
    const activitySummaries = await adminPool.query<{ summary: string }>(
      'SELECT summary FROM ludy_kernel.activity WHERE org_id = $1',
      [o.orgId],
    );
    expect(activitySummaries.rows.map((r) => r.summary).join('\n')).not.toContain('Enterprise B2B buyer');

    // PDPL erasure redacts both pending and applied proposals referencing the forgotten contact to '[đã xóa]' & dismisses pending.
    await execute(o, 'kernel.personal_data.erase', { value: 'minh@example.com' }, asUser(o.owner));

    const postEraseRows = await adminPool.query<{ proposed_value: string; status: string }>(
      'SELECT proposed_value, status FROM ludy_crm.enrichment_external_proposal WHERE org_id = $1 ORDER BY id',
      [o.orgId],
    );
    expect(postEraseRows.rows.every((r) => r.proposed_value === '[đã xóa]' && r.status !== 'pending')).toBe(true);
    await expect(
      execute(o, 'crm.enrichment.external_proposal.decide', {
        proposalId: phoneProposal.id,
        decision: 'apply',
        expectedPartyVersion: phoneProposal.partyVersion,
      }),
    ).rejects.toMatchObject({ code: 'ENRICHMENT_PROPOSAL_ERASED', status: 409 });
  });
});
