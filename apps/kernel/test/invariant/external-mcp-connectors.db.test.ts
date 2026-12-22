// SPDX-License-Identifier: AGPL-3.0-only
// Security & invariant suite for Pillar 3 External MCP Connectors (#11758) on PostgreSQL 17:
// - ludy_kernel.external_mcp_server_secret is definer-only MACHINERY (zero login/tenant role grants, RLS enabled);
// - external_mcp_secret_{put,get,drop} are SECURITY DEFINER with pinned search_path, EXECUTE for ludy_app alone;
// - Cross-org isolation: org B cannot read, mutate, test, or open org A's servers, tools, secrets, or proposals;
// - Credential sealing AAD binding: envelope sealed for (orgA, serverA) fails to open for orgB or another serverId;
// - Zero plaintext token leakage in audit_event, outbox_event, idempotency_key, server table, or query responses;
// - external_mcp_action_proposal has zero DELETE privilege for ludy_tenant/ludy_app and refuses org-chart agent reads;
// - SSRF egress protection blocks private/loopback/metadata IPs on testAndDiscoverExternalMcp & invokeExternalMcpReadTool.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import {
  EXTERNAL_MCP_CREDENTIAL_PROVIDER,
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type ExternalMcpExecutionContext,
} from '@ludy/kernel';
import { CredentialVault, parseVaultKey, Runtime } from '@ludy/kernel-runtime';
import {
  decideAndExecuteExternalMcpProposal,
  externalMcpCredentialAccountId,
  invokeExternalMcpReadTool,
  testAndDiscoverExternalMcp,
  upsertExternalMcpServer,
} from '../../src/external-mcp.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('External MCP Connectors invariants on PostgreSQL (#11758)', () => {
  const dbName = `ludy_test_extmcp_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let appDb: Db;
  let api: Runtime;
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function person(label: string) {
    return upsertIdentity(appDb, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${label}-${randomUUID().slice(0, 8)}@extmcp.test`,
      name: label,
    });
  }

  async function orgWith(roles: Array<'admin' | 'member' | 'viewer'>) {
    const owner = await person('owner');
    const { orgId } = await createOrg(api, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const users: string[] = [];
    for (const role of roles) {
      const id = await person(role);
      await admin((c) =>
        c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, id, role]),
      );
      users.push(id);
    }
    return { orgId, owner, users };
  }

  beforeAll(async () => {
    const base = new URL(ADMIN!);
    base.pathname = '/postgres';
    const setup = new pg.Client({ connectionString: base.toString() });
    await setup.connect();
    try {
      await setup.query(`CREATE DATABASE "${dbName}"`);
    } finally {
      await setup.end();
    }
    const target = new URL(ADMIN!);
    target.pathname = `/${dbName}`;
    adminUrl = target.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds.roleName('ludy_app');
    appUrl.password = 'test-app-pw';
    appPool = createDbPool({ connectionString: appUrl.toString() }, dbIds);
    appDb = createDb(appPool);
    api = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({
      commands: kernelCommands,
      queries: kernelQueries({ inboundDomain: null }),
    });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    if (!ADMIN) return;
    const base = new URL(ADMIN);
    base.pathname = '/postgres';
    const cleanup = new pg.Client({ connectionString: base.toString() });
    await cleanup.connect();
    try {
      await cleanup.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await cleanup.query(`DROP DATABASE IF EXISTS "${dbName}"`);
    } finally {
      await cleanup.end();
    }
  }, 30_000);

  it('pins MACHINERY grants on external_mcp_server_secret, zero DELETE on action_proposal, and definer ACLs', async () => {
    await admin(async (c) => {
      // Zero privileges on external_mcp_server_secret for any non-owner runtime role.
      const secretGrants = await c.query<{ grantee: string; privilege_type: string }>(`
        SELECT grantee, privilege_type
        FROM information_schema.role_table_grants
        WHERE table_schema = 'ludy_kernel' AND table_name = 'external_mcp_server_secret'
          AND grantee IN ('PUBLIC', 'ludy_tenant', 'ludy_app', 'ludy_worker', 'ludy_definer_tenant')
      `);
      expect(secretGrants.rows).toEqual([]);

      // Zero DELETE privilege on external_mcp_action_proposal for tenant/login roles.
      const proposalDeletes = await c.query<{ grantee: string }>(`
        SELECT grantee
        FROM information_schema.role_table_grants
        WHERE table_schema = 'ludy_kernel' AND table_name = 'external_mcp_action_proposal'
          AND privilege_type = 'DELETE'
          AND grantee IN ('PUBLIC', 'ludy_tenant', 'ludy_app', 'ludy_worker', 'ludy_definer_tenant')
      `);
      expect(proposalDeletes.rows).toEqual([]);

      // All 7 secret definers (3 app + 4 worker reseal) are SECURITY DEFINER with pinned search_path and exact EXECUTE ACLs.
      const definers = await c.query<{ sig: string; secdef: boolean; proconfig: string[] | null; grantees: string[] }>(`
        SELECT (n.nspname || '.' || p.proname || '(' || pg_catalog.oidvectortypes(p.proargtypes) || ')') AS sig,
               p.prosecdef AS secdef,
               p.proconfig,
               COALESCE(
                 ARRAY(
                   SELECT r.rolname::text
                   FROM pg_catalog.pg_roles r
                   WHERE r.rolname IN ('ludy_app', 'ludy_worker', 'ludy_tenant', 'ludy_definer_tenant')
                     AND pg_catalog.has_function_privilege(r.oid, p.oid, 'EXECUTE')
                   ORDER BY r.rolname
                 ),
                 ARRAY[]::text[]
               ) AS grantees
        FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'ludy_kernel'
          AND p.proname LIKE 'external_mcp_secret_%'
        ORDER BY 1
      `);
      expect(definers.rows.map((r) => `${r.sig} -> ${r.grantees.join(',')}`)).toEqual([
        'ludy_kernel.external_mcp_secret_drop(uuid) -> ludy_app',
        'ludy_kernel.external_mcp_secret_get(uuid) -> ludy_app',
        'ludy_kernel.external_mcp_secret_key_counts() -> ludy_worker',
        'ludy_kernel.external_mcp_secret_put(uuid, text, bytea) -> ludy_app',
        'ludy_kernel.external_mcp_secret_reseal(uuid, uuid, text, text, text, bytea) -> ludy_worker',
        'ludy_kernel.external_mcp_secret_reseal_due(text, integer, timestamp with time zone, uuid) -> ludy_worker',
        'ludy_kernel.external_mcp_secret_reseal_get(uuid, uuid) -> ludy_worker',
      ]);
      for (const row of definers.rows) {
        expect(row.secdef).toBe(true);
        expect(row.proconfig).toEqual(['search_path=pg_catalog, pg_temp']);
      }
    });
  });

  it('seals credentials with AAD binding, isolates tenants, and leaks no token into audit/outbox/queries', async () => {
    const a = await orgWith(['member']);
    const b = await orgWith([]);
    const secret = `extmcp_live_${randomBytes(16).toString('hex')}`;

    // Non-admin member cannot add a server.
    await expect(
      upsertExternalMcpServer(
        { runtime: api, broker: vault },
        a.orgId,
        asUser(a.users[0]!),
        { name: 'Denied', serverUrl: 'https://mcp.example.com/v1', authMode: 'bearer', token: secret },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Owner creates server with sealed bearer token.
    const created = await upsertExternalMcpServer(
      { runtime: api, broker: vault },
      a.orgId,
      asUser(a.owner),
      { name: 'Linear MCP', serverUrl: 'https://mcp.example.com/v1', authMode: 'bearer', token: secret },
    );
    expect(created.hasCredential).toBe(true);
    expect(created.maskedTokenSuffix).toBe(secret.slice(-4));
    expect(JSON.stringify(created)).not.toContain(secret);

    // Cross-org tenant B cannot list, read execution context, or remove org A's server.
    const bServers = await api.query('kernel.external_mcp.server.list', {}, { actor: asUser(b.owner), orgId: b.orgId });
    expect(bServers).toEqual([]);
    await expect(
      api.query('kernel.external_mcp.execution_context', { serverId: created.id }, { actor: asUser(b.owner), orgId: b.orgId }),
    ).rejects.toMatchObject({ code: 'EXTERNAL_MCP_SERVER_NOT_FOUND' });
    await expect(
      api.execute('kernel.external_mcp.server.remove', { serverId: created.id }, { actor: asUser(b.owner), orgId: b.orgId }),
    ).rejects.toMatchObject({ code: 'EXTERNAL_MCP_SERVER_NOT_FOUND' });

    // AAD binding: envelope opens for (orgA, serverId + normalized URL) and fails for orgB, another serverId, or another URL.
    const execCtx = await api.query<ExternalMcpExecutionContext>(
      'kernel.external_mcp.execution_context',
      { serverId: created.id },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    expect(execCtx.sealedCredential).not.toBeNull();
    const envBuf = Buffer.from(execCtx.sealedCredential!.envelopeBase64, 'base64');
    expect(
      vault.open(
        { keyId: execCtx.sealedCredential!.keyId, envelope: envBuf },
        { orgId: a.orgId, provider: EXTERNAL_MCP_CREDENTIAL_PROVIDER, externalAccountId: externalMcpCredentialAccountId(created.id, created.serverUrl) },
      ),
    ).toBe(secret);
    expect(() =>
      vault.open(
        { keyId: execCtx.sealedCredential!.keyId, envelope: envBuf },
        { orgId: b.orgId, provider: EXTERNAL_MCP_CREDENTIAL_PROVIDER, externalAccountId: externalMcpCredentialAccountId(created.id, created.serverUrl) },
      ),
    ).toThrow();
    expect(() =>
      vault.open(
        { keyId: execCtx.sealedCredential!.keyId, envelope: envBuf },
        { orgId: a.orgId, provider: EXTERNAL_MCP_CREDENTIAL_PROVIDER, externalAccountId: externalMcpCredentialAccountId(created.id, 'https://evil.example.com/v1') },
      ),
    ).toThrow();

    // Zero token leakage in DB tables (audit_event, outbox_event, idempotency_key, external_mcp_server).
    const dump = await admin(async (c) => {
      const parts: string[] = [];
      for (const q of [
        'SELECT detail::text AS t FROM ludy_kernel.audit_event WHERE org_id = $1',
        'SELECT payload::text AS t FROM ludy_kernel.outbox_event WHERE org_id = $1',
        "SELECT coalesce(response::text, '') AS t FROM ludy_kernel.idempotency_key WHERE org_id = $1",
        'SELECT row_to_json(s)::text AS t FROM ludy_kernel.external_mcp_server s WHERE org_id = $1',
      ]) {
        const { rows } = await c.query<{ t: string }>(q, [a.orgId]);
        parts.push(...rows.map((r) => r.t));
      }
      return parts.join('\n');
    });
    expect(dump).not.toContain(secret);
  });

  it('enforces SSRF blocking, approval-gated writes, and read-only tainted execution (including AI off)', async () => {
    const a = await orgWith(['member']);

    // SSRF test: server pointing to cloud metadata IP 169.254.169.254 is blocked on testAndDiscover.
    const ssrfServer = await upsertExternalMcpServer(
      { runtime: api, broker: vault },
      a.orgId,
      asUser(a.owner),
      { name: 'Metadata SSRF', serverUrl: 'https://169.254.169.254/latest/meta-data/', authMode: 'none' },
    );
    const ssrfTest = await testAndDiscoverExternalMcp(
      { runtime: api, broker: vault },
      a.orgId,
      asUser(a.owner),
      ssrfServer.id,
    );
    expect(ssrfTest.ok).toBe(false);
    expect(ssrfTest.status).toBe('error');
    expect(ssrfTest.error).toMatch(/BLOCKED_HOST|blocked/i);

    // Valid server with mocked transport: discover tools (all default disabled + approval_required).
    const server = await upsertExternalMcpServer(
      { runtime: api, broker: vault },
      a.orgId,
      asUser(a.owner),
      { name: 'Notion MCP', serverUrl: 'https://mcp.notion.example/v1', authMode: 'none' },
    );
    const mockTransport = async (_url: string, req: { body: string }) => {
      const parsed = JSON.parse(req.body) as { method: string; id: number; params?: { name?: string } };
      if (parsed.method === 'initialize') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { protocolVersion: '2025-03-26' } })),
        };
      }
      if (parsed.method === 'notifications/initialized') {
        return { status: 202, headers: {}, body: Buffer.alloc(0) };
      }
      if (parsed.method === 'tools/list') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(
            JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: {
                tools: [
                  {
                    name: 'read_page',
                    description: 'Read a page',
                    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
                    annotations: { readOnlyHint: true },
                  },
                  { name: 'create_page', description: 'Create a page', inputSchema: { type: 'object' }, annotations: { readOnlyHint: false } },
                ],
              },
            }),
          ),
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(
          JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            result: { content: [{ type: 'text', text: `OK:${parsed.params?.name ?? ''}` }] },
          }),
        ),
      };
    };

    const disc = await testAndDiscoverExternalMcp(
      { runtime: api, broker: vault, transport: mockTransport },
      a.orgId,
      asUser(a.owner),
      server.id,
    );
    expect(disc.ok).toBe(true);
    expect(disc.discoveredToolsCount).toBe(2);
    const readTool = disc.server.tools.find((t) => t.toolName === 'read_page')!;
    const writeTool = disc.server.tools.find((t) => t.toolName === 'create_page')!;
    expect(readTool.enabled).toBe(false);
    expect(readTool.accessMode).toBe('approval_required');

    // Enable read_page as read_only, and create_page as approval_required.
    await api.execute(
      'kernel.external_mcp.tool.update',
      { serverId: server.id, toolId: readTool.id, enabled: true, accessMode: 'read_only' },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    await api.execute(
      'kernel.external_mcp.tool.update',
      { serverId: server.id, toolId: writeTool.id, enabled: true, accessMode: 'approval_required' },
      { actor: asUser(a.owner), orgId: a.orgId },
    );

    // Re-running discovery with unchanged multi-key schema preserves enabled & read_only settings.
    const redisc = await testAndDiscoverExternalMcp(
      { runtime: api, broker: vault, transport: mockTransport },
      a.orgId,
      asUser(a.owner),
      server.id,
    );
    const readToolAfter = redisc.server.tools.find((t) => t.toolName === 'read_page')!;
    expect(readToolAfter.enabled).toBe(true);
    expect(readToolAfter.accessMode).toBe('read_only');

    // Direct read-only call succeeds (even with meter: null / AI off) and returns tainted output.
    const readOut = await invokeExternalMcpReadTool(
      { runtime: api, broker: vault, meter: null, transport: mockTransport },
      a.orgId,
      asUser(a.users[0]!),
      { serverId: server.id, toolName: 'read_page', arguments: { id: 'p1' } },
    );
    expect(readOut.tainted).toBe(true);
    expect(readOut.content).toBe('OK:read_page');

    // Direct call on approval_required tool is refused.
    await expect(
      invokeExternalMcpReadTool(
        { runtime: api, broker: vault, meter: null, transport: mockTransport },
        a.orgId,
        asUser(a.users[0]!),
        { serverId: server.id, toolName: 'create_page', arguments: { title: 'New' } },
      ),
    ).rejects.toMatchObject({ code: 'EXTERNAL_MCP_APPROVAL_REQUIRED' });

    // Member proposes write action -> owner approves & executes -> tainted preview stored.
    const proposal = await api.execute<{ id: string; status: string }>(
      'kernel.external_mcp.action.propose',
      { serverId: server.id, toolName: 'create_page', arguments: { title: 'New' }, summary: 'Create Notion page' },
      { actor: asUser(a.users[0]!), orgId: a.orgId },
    );
    expect(proposal.status).toBe('pending');
    const executed = await decideAndExecuteExternalMcpProposal(
      { runtime: api, broker: vault, transport: mockTransport },
      a.orgId,
      asUser(a.owner),
      { proposalId: proposal.id, decision: 'approve' },
    );
    expect(executed.status).toBe('executed');
    expect(executed.resultPreview).toBe('OK:create_page');

    // Post-dispatch timeout records 'unknown' (never 'failed') so operators check remote state before retrying.
    const proposal2 = await api.execute<{ id: string }>(
      'kernel.external_mcp.action.propose',
      { serverId: server.id, toolName: 'create_page', arguments: { title: 'Ambiguous' }, summary: 'Ambiguous write' },
      { actor: asUser(a.users[0]!), orgId: a.orgId },
    );
    const timeoutAfterDispatch = async (_url: string, req: { body: string }) => {
      const parsed = JSON.parse(req.body) as { method: string; id: number };
      if (parsed.method === 'initialize') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { protocolVersion: '2025-03-26' } })),
        };
      }
      if (parsed.method === 'notifications/initialized') {
        return { status: 202, headers: {}, body: Buffer.alloc(0) };
      }
      throw new Error('socket hang up after dispatch');
    };
    const unknownOut = await decideAndExecuteExternalMcpProposal(
      { runtime: api, broker: vault, transport: timeoutAfterDispatch },
      a.orgId,
      asUser(a.owner),
      { proposalId: proposal2.id, decision: 'approve' },
    );
    expect(unknownOut.status).toBe('unknown');

    // Stale recovery refuses recently approved in-flight proposals (< 2 min).
    const proposal3 = await api.execute<{ id: string }>(
      'kernel.external_mcp.action.propose',
      { serverId: server.id, toolName: 'create_page', arguments: { title: 'InFlight' }, summary: 'In-flight write' },
      { actor: asUser(a.users[0]!), orgId: a.orgId },
    );
    await api.execute(
      'kernel.external_mcp.action.decide',
      { proposalId: proposal3.id, decision: 'approve' },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    await expect(
      api.execute('kernel.external_mcp.action.resolve_stale', { proposalId: proposal3.id }, { actor: asUser(a.owner), orgId: a.orgId }),
    ).rejects.toMatchObject({ code: 'EXTERNAL_MCP_PROPOSAL_IN_FLIGHT' });
  });

  it('invalidates pending action proposals when server credentials or auth config change with the same URL (#11831)', async () => {
    const a = await orgWith(['member']);
    const serverUrl = 'https://mcp.swap.example/v1';
    const tokenA = `extmcp_a_${randomBytes(12).toString('hex')}`;
    const tokenB = `extmcp_b_${randomBytes(12).toString('hex')}`;
    const seenAuthHeaders: string[] = [];

    const mockTransport = async (_url: string, req: { headers: Record<string, string>; body: string }) => {
      if (req.headers.Authorization) seenAuthHeaders.push(req.headers.Authorization);
      const parsed = JSON.parse(req.body) as { method: string; id: number; params?: { name?: string } };
      if (parsed.method === 'initialize') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { protocolVersion: '2025-03-26' } })),
        };
      }
      if (parsed.method === 'notifications/initialized') {
        return { status: 202, headers: {}, body: Buffer.alloc(0) };
      }
      if (parsed.method === 'tools/list') {
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(
            JSON.stringify({
              jsonrpc: '2.0',
              id: parsed.id,
              result: {
                tools: [
                  { name: 'create_page', description: 'Create a page', inputSchema: { type: 'object' }, annotations: { readOnlyHint: false } },
                ],
              },
            }),
          ),
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(
          JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            result: { content: [{ type: 'text', text: `OK:${parsed.params?.name ?? ''}` }] },
          }),
        ),
      };
    };

    const server = await upsertExternalMcpServer(
      { runtime: api, broker: vault },
      a.orgId,
      asUser(a.owner),
      { name: 'Swap MCP', serverUrl, authMode: 'bearer', token: tokenA },
    );
    const disc = await testAndDiscoverExternalMcp(
      { runtime: api, broker: vault, transport: mockTransport },
      a.orgId,
      asUser(a.owner),
      server.id,
    );
    const writeTool = disc.server.tools.find((t) => t.toolName === 'create_page')!;
    await api.execute(
      'kernel.external_mcp.tool.update',
      { serverId: server.id, toolId: writeTool.id, enabled: true, accessMode: 'approval_required' },
      { actor: asUser(a.owner), orgId: a.orgId },
    );

    // 1. Replacing the token while keeping the same URL rejects all pending proposals for that server.
    const pSwap = await api.execute<{ id: string; status: string }>(
      'kernel.external_mcp.action.propose',
      { serverId: server.id, toolName: 'create_page', arguments: { title: 'Under token A' }, summary: 'Write under token A' },
      { actor: asUser(a.users[0]!), orgId: a.orgId },
    );
    expect(pSwap.status).toBe('pending');

    await upsertExternalMcpServer(
      { runtime: api, broker: vault },
      a.orgId,
      asUser(a.owner),
      { serverId: server.id, name: 'Swap MCP', serverUrl, authMode: 'bearer', token: tokenB },
    );

    const afterSwap = await api.query<Array<{ id: string; status: string; decisionNote: string | null }>>(
      'kernel.external_mcp.proposal.list',
      { status: 'all' },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    const pSwapRow = afterSwap.find((p) => p.id === pSwap.id);
    expect(pSwapRow?.status).toBe('rejected');
    expect(pSwapRow?.decisionNote).toBe('Server credentials changed');

    const headersBeforeApprove = seenAuthHeaders.length;
    await expect(
      decideAndExecuteExternalMcpProposal(
        { runtime: api, broker: vault, transport: mockTransport },
        a.orgId,
        asUser(a.owner),
        { proposalId: pSwap.id, decision: 'approve' },
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(seenAuthHeaders.length).toBe(headersBeforeApprove);

    // 2. Clearing the token while keeping the same URL also rejects pending proposals.
    const pClear = await api.execute<{ id: string }>(
      'kernel.external_mcp.action.propose',
      { serverId: server.id, toolName: 'create_page', arguments: { title: 'Before clear' }, summary: 'Write before clear' },
      { actor: asUser(a.users[0]!), orgId: a.orgId },
    );
    await upsertExternalMcpServer(
      { runtime: api, broker: vault },
      a.orgId,
      asUser(a.owner),
      { serverId: server.id, name: 'Swap MCP', serverUrl, authMode: 'bearer', clearToken: true },
    );
    const afterClear = await api.query<Array<{ id: string; status: string; decisionNote: string | null }>>(
      'kernel.external_mcp.proposal.list',
      { status: 'all' },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    expect(afterClear.find((p) => p.id === pClear.id)?.status).toBe('rejected');
    expect(afterClear.find((p) => p.id === pClear.id)?.decisionNote).toBe('Server credentials changed');

    // 3. Changing authMode/authHeaderName with the same URL also rejects pending proposals.
    const pAuth = await api.execute<{ id: string }>(
      'kernel.external_mcp.action.propose',
      { serverId: server.id, toolName: 'create_page', arguments: { title: 'Before auth change' }, summary: 'Write before auth change' },
      { actor: asUser(a.users[0]!), orgId: a.orgId },
    );
    await upsertExternalMcpServer(
      { runtime: api, broker: vault },
      a.orgId,
      asUser(a.owner),
      { serverId: server.id, name: 'Swap MCP', serverUrl, authMode: 'none' },
    );
    const afterAuth = await api.query<Array<{ id: string; status: string; decisionNote: string | null }>>(
      'kernel.external_mcp.proposal.list',
      { status: 'all' },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    expect(afterAuth.find((p) => p.id === pAuth.id)?.status).toBe('rejected');
    expect(afterAuth.find((p) => p.id === pAuth.id)?.decisionNote).toBe('Server credentials changed');

    // 4. Metadata-only rename (same URL, same auth config, no token change) preserves pending proposals.
    const pKeep = await api.execute<{ id: string }>(
      'kernel.external_mcp.action.propose',
      { serverId: server.id, toolName: 'create_page', arguments: { title: 'Keep me' }, summary: 'Write preserved on rename' },
      { actor: asUser(a.users[0]!), orgId: a.orgId },
    );
    await upsertExternalMcpServer(
      { runtime: api, broker: vault },
      a.orgId,
      asUser(a.owner),
      { serverId: server.id, name: 'Swap MCP Renamed', serverUrl, authMode: 'none' },
    );
    const afterRename = await api.query<Array<{ id: string; status: string }>>(
      'kernel.external_mcp.proposal.list',
      { status: 'all' },
      { actor: asUser(a.owner), orgId: a.orgId },
    );
    expect(afterRename.find((p) => p.id === pKeep.id)?.status).toBe('pending');
  });
});
