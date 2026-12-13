// SPDX-License-Identifier: AGPL-3.0-only
// Owner/admin-only grant-to-coworker link invariants (#8293; follow-up of #8200, ADR-0051 decision 10):
//   - agent_grant.coworker accepts only canonical roster keys ('gm', 'finance', 'sales', 'marketing') or NULL, and
//     CHECK (kind = 'company' OR coworker IS NULL) prevents any member grant from claiming a company coworker identity;
//   - proposal.mcp_coworker is stamped solely by ludy_kernel.mcp_proposal_cap() from agent_grant.coworker (never from
//     caller-supplied values, always forced NULL when requested_by_grant IS NULL) and frozen on UPDATE by
//     proposal_keep_mcp_provenance() (and on terminal rows by proposal_status_guard());
//   - only an org owner or admin (with fresh MFA when aal2, never a member/viewer, never an MCP client, never another
//     org) may set/clear coworker on a live company grant via kernel.mcp.grant.set_coworker, at consent via
//     kernel.mcp.grant.approve, or via pairing code issuance/redemption;
//   - kernel.inbox.list and kernel.inbox.get surface requestedByMcp.coworker when stamped and omit it when unlinked;
//   - the new SECURITY DEFINER helpers pin search_path = pg_catalog, pg_temp and grant EXECUTE strictly to ludy_app,
//     while trigger functions revoke EXECUTE from PUBLIC and all runtime roles.
// Part of the invariant suite: self-contained under test/invariant/.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { PROPOSAL_PREPARERS, createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import {
  auditRoleFunctionExecute,
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const ENGAGE = 'ludy.engage.write';

const sha = (value: string) => createHash('sha256').update(value, 'utf8').digest();

const proposalCommand = (name: string) => ({
  name,
  input: z.strictObject({ payload: z.strictObject({ text: z.string().max(500) }), acceptFailedChecks: z.boolean().optional() }),
  risk: 'R2' as const,
  sideEffect: 'internal' as const,
  access: 'proposal' as const,
  proposalKind: `${name.split('.')[0]}.kind_${name.replaceAll('.', '_')}`,
  mcp: { scope: ENGAGE, mode: 'proposal' as const },
  target: () => ({ type: 'test.record', id: '00000000-0000-4000-8000-000000000001' }),
  handler: async () => ({ done: true }),
});

suite('grant-to-coworker link invariants (#8293)', () => {
  const dbName = `ludy_test_mcp_grant_coworker_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let runtime: Runtime;
  let orgA = '';
  let orgB = '';
  const users: Record<string, string> = {};
  const removedPreparers: Record<string, unknown> = {};

  const person = (who: string, opts: { aal?: 'aal1' | 'aal2'; mfaAt?: number } = {}): UserActor => ({
    type: 'user',
    userId: users[who] as string,
    aal: opts.aal ?? 'aal1',
    ...(opts.mfaAt !== undefined ? { mfaAt: opts.mfaAt } : {}),
  });
  const freshMfa = (who: string): UserActor => person(who, { aal: 'aal2', mfaAt: Math.floor(Date.now() / 1000) });
  const grantActor = (who: string, grantId: string, scopes: readonly string[] = ['ludy.read', ENGAGE], kind: 'company' | 'member' = 'company'): UserActor => ({
    type: 'user',
    userId: users[who] as string,
    aal: 'aal1',
    mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Self-declared Bot', scopes, kind },
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const q = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => admin((c) => c.query<R>(text, params));

  async function refusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      return error as DomainError;
    }
    throw new Error('expected refusal');
  }

  async function approveGrant(
    who: string,
    org: string,
    opts: { kind?: 'company' | 'member'; scopes?: string[]; coworker?: 'gm' | 'finance' | 'sales' | 'marketing' | null; clientName?: string } = {},
  ): Promise<string> {
    const id = randomUUID();
    const res = await runtime.execute<{ grantId: string }>(
      'kernel.mcp.grant.approve',
      {
        clientId: `client-${id}`,
        clientName: opts.clientName ?? 'Coworker Client',
        clientHost: 'coworker.example.test',
        scopes: opts.scopes ?? ['ludy.read', ENGAGE],
        oauthGrantId: `og-${id}`,
        kind: opts.kind ?? 'company',
        ...(opts.coworker !== undefined ? { coworker: opts.coworker } : {}),
      },
      { actor: freshMfa(who), orgId: org },
    );
    return res.grantId;
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    removedPreparers['ads.cap.set'] = (PROPOSAL_PREPARERS as Record<string, unknown>)['ads.cap.set'];
    delete (PROPOSAL_PREPARERS as Record<string, unknown>)['ads.cap.set'];
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    appUrl.password = 'test-app-pw';
    appPool = createDbPool({ connectionString: appUrl.toString(), max: 6 }, dbIds);
    const db = createDb(appPool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, proposalCommand('ads.cap.set') as never],
      queries: kernelQueries({ inboundDomain: null }),
    });
    for (const key of ['owner', 'admin', 'member', 'viewer', 'foreign']) {
      users[key] = await upsertIdentity(db, { issuer: 'mcp-grant-coworker', subject: key, email: `${key}@grant-coworker.test`, name: key });
    }
    orgA = (await createOrg(runtime, person('owner'), 'Org A')).orgId;
    orgB = (await createOrg(runtime, person('foreign'), 'Org B')).orgId;
    await q(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')`, [orgA, users.admin, users.member, users.viewer]);
    await q(`UPDATE ludy_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1`, [orgA]);
    await q(`INSERT INTO ludy_kernel.mcp_proposal_command (command, scope, kind, adr) VALUES ('ads.cap.set', $1, 'ads.kind_ads_cap_set', 'ADR-0051')`, [ENGAGE]);
  }, 300_000);

  afterAll(async () => {
    for (const [name, preparer] of Object.entries(removedPreparers)) (PROPOSAL_PREPARERS as Record<string, unknown>)[name] = preparer;
    await appPool?.end();
    if (!ADMIN || !adminUrl) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('enforces CHECK constraints on agent_grant.coworker (canonical keys, company grants only) and proposal.mcp_coworker', async () => {
    for (const bad of ['system', 'dy', 'uy', '', 'external']) {
      await expect(
        q(
          `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, coworker)
           VALUES ($1, $2, $3, $4, 'Bad', 'bad.test', ARRAY['ludy.read'], $5, now(), now() + interval '10 days', $3, 'company', $6)`,
          [orgA, randomUUID(), users.owner, `bad-${randomUUID()}`, `og-${randomUUID()}`, bad],
        ),
        `agent_grant bad coworker=${bad}`,
      ).rejects.toThrow(/agent_grant_coworker_ck/);
    }
    await expect(
      q(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id, coworker)
         VALUES ($1, $2, $3, $4, 'Mem', 'mem.test', ARRAY['ludy.read'], $5, now(), now() + interval '10 days', $3, 'member', $3, 'sales')`,
        [orgA, randomUUID(), users.owner, `mem-${randomUUID()}`, `og-${randomUUID()}`],
      ),
      'member grant cannot hold coworker',
    ).rejects.toThrow(/agent_grant_coworker_kind_ck/);

    // Direct non-MCP proposal with non-null mcp_coworker has mcp_coworker forced NULL by mcp_proposal_cap() before CHECK.
    const nonMcp = await q<{ mcp_coworker: string | null }>(
      `INSERT INTO ludy_kernel.proposal (org_id, kind, command, title, payload, eligible_approvers, authors, tainted, mcp_coworker)
       VALUES ($1, 'ads.kind_ads_cap_set', 'ads.cap.set', 'Person ask', '{}', ARRAY[$2::uuid], $3::jsonb, false, 'sales')
       RETURNING mcp_coworker`,
      [orgA, users.owner, JSON.stringify([{ type: 'user', id: users.owner }])],
    );
    expect(nonMcp.rows[0]?.mcp_coworker).toBeNull();
  });

  it('restricts setting and clearing coworker to org owners and admins on live company grants, blocking members, viewers, MCP clients, cross-org callers, and member grants', async () => {
    const companyGrant = await approveGrant('owner', orgA, { coworker: 'sales' });
    const memberGrant = await approveGrant('owner', orgA, { kind: 'member', scopes: ['ludy.read'] });

    // Owner/admin sees coworker in kernel.mcp.grant.list.
    const listed = await runtime.query<Array<{ id: string; kind: string; coworker: string | null }>>('kernel.mcp.grant.list', {}, { actor: person('admin'), orgId: orgA });
    expect(listed.find((g) => g.id === companyGrant)?.coworker).toBe('sales');
    expect(listed.find((g) => g.id === memberGrant)?.coworker).toBeNull();

    // Admin can reassign and clear coworker on a company grant, with audit events.
    const updated = await runtime.execute<{ grantId: string; coworker: string | null }>('kernel.mcp.grant.set_coworker', { grantId: companyGrant, coworker: 'marketing' }, { actor: freshMfa('admin'), orgId: orgA });
    expect(updated).toEqual({ grantId: companyGrant, coworker: 'marketing' });
    const audit = await q<{ detail: Record<string, unknown> }>(
      `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.mcp.grant.set_coworker' ORDER BY occurred_at DESC, id DESC LIMIT 1`,
      [orgA],
    );
    expect(audit.rows[0]?.detail).toMatchObject({ grantId: companyGrant, coworker: 'marketing' });

    // Fresh MFA required when aal2 has stale mfaAt.
    const staleMfa = await refusal(
      runtime.execute('kernel.mcp.grant.set_coworker', { grantId: companyGrant, coworker: 'finance' }, { actor: person('owner', { aal: 'aal2', mfaAt: Math.floor(Date.now() / 1000) - 600 }), orgId: orgA }),
    );
    expect([staleMfa.code, staleMfa.status]).toEqual(['STEP_UP_REQUIRED', 403]);

    // Member and viewer are forbidden.
    for (const role of ['member', 'viewer']) {
      const err = await refusal(runtime.execute('kernel.mcp.grant.set_coworker', { grantId: companyGrant, coworker: 'gm' }, { actor: freshMfa(role), orgId: orgA }));
      expect([err.code, err.status], role).toEqual(['FORBIDDEN', 403]);
    }

    // An MCP client can NEVER set coworker on its own grant (or any grant).
    const mcpErr = await refusal(runtime.execute('kernel.mcp.grant.set_coworker', { grantId: companyGrant, coworker: 'gm' }, { actor: grantActor('owner', companyGrant), orgId: orgA }));
    expect([mcpErr.code, mcpErr.status]).toEqual(['FORBIDDEN', 403]);

    // Another org's owner cannot modify orgA's grant.
    const crossOrg = await refusal(runtime.execute('kernel.mcp.grant.set_coworker', { grantId: companyGrant, coworker: 'gm' }, { actor: freshMfa('foreign'), orgId: orgB }));
    expect([crossOrg.code, crossOrg.status]).toEqual(['MCP_GRANT_NOT_FOUND', 404]);

    // Member grant cannot be linked via set_coworker OR grant.approve.
    const onMember = await refusal(runtime.execute('kernel.mcp.grant.set_coworker', { grantId: memberGrant, coworker: 'sales' }, { actor: freshMfa('owner'), orgId: orgA }));
    expect([onMember.code, onMember.status]).toEqual(['INVALID', 422]);
    const approveMemberWithCoworker = await refusal(approveGrant('owner', orgA, { kind: 'member', scopes: ['ludy.read'], coworker: 'sales' }));
    expect([approveMemberWithCoworker.code, approveMemberWithCoworker.status]).toEqual(['INVALID', 422]);

    // Clearing coworker works; setting coworker on a revoked grant returns 404.
    expect(await runtime.execute('kernel.mcp.grant.set_coworker', { grantId: companyGrant, coworker: null }, { actor: freshMfa('owner'), orgId: orgA })).toEqual({ grantId: companyGrant, coworker: null });
    await runtime.execute('kernel.mcp.grant.revoke', { grantId: companyGrant }, { actor: freshMfa('owner'), orgId: orgA });
    const onRevoked = await refusal(runtime.execute('kernel.mcp.grant.set_coworker', { grantId: companyGrant, coworker: 'sales' }, { actor: freshMfa('owner'), orgId: orgA }));
    expect([onRevoked.code, onRevoked.status]).toEqual(['MCP_GRANT_NOT_FOUND', 404]);
  });

  it('stamps proposal.mcp_coworker solely from agent_grant.coworker, keeps it immutable on UPDATE, and exposes it in inbox.list and inbox.get', async () => {
    const linkedGrant = await approveGrant('owner', orgA, { coworker: 'sales', clientName: 'Claw Dy' });
    const unlinkedGrant = await approveGrant('owner', orgA, { clientName: 'Outside Bot' });

    const linkedProp = await runtime.execute<{ proposalId: string }>('ads.cap.set', { payload: { text: 'Gửi trả lời' } }, { actor: grantActor('owner', linkedGrant), orgId: orgA });
    const unlinkedProp = await runtime.execute<{ proposalId: string }>('ads.cap.set', { payload: { text: 'External ask' } }, { actor: grantActor('owner', unlinkedGrant), orgId: orgA });

    const list = await runtime.query<Array<{ id: string; requestedByMcp: { client: string; host: string; coworker?: string | null } | null }>>('kernel.inbox.list', {}, { actor: person('owner'), orgId: orgA });
    expect(list.find((i) => i.id === linkedProp.proposalId)?.requestedByMcp).toEqual({ client: 'Claw Dy', host: 'coworker.example.test', coworker: 'sales' });
    expect(list.find((i) => i.id === unlinkedProp.proposalId)?.requestedByMcp).toEqual({ client: 'Outside Bot', host: 'coworker.example.test' });

    const linkedDetail = await runtime.query<{ requestedByMcp: { client: string; host: string; coworker?: string | null } | null }>('kernel.inbox.get', { id: linkedProp.proposalId }, { actor: person('owner'), orgId: orgA });
    expect(linkedDetail.requestedByMcp).toEqual({ client: 'Claw Dy', host: 'coworker.example.test', coworker: 'sales' });
    const unlinkedDetail = await runtime.query<{ requestedByMcp: { client: string; host: string; coworker?: string | null } | null }>('kernel.inbox.get', { id: unlinkedProp.proposalId }, { actor: person('owner'), orgId: orgA });
    expect(unlinkedDetail.requestedByMcp).toEqual({ client: 'Outside Bot', host: 'coworker.example.test' });

    // Forged mcp_coworker on INSERT is overwritten from agent_grant.coworker.
    const forged = await q<{ mcp_coworker: string | null }>(
      `INSERT INTO ludy_kernel.proposal (org_id, kind, command, title, payload, eligible_approvers, authors, tainted, requested_by_grant, mcp_client_name, mcp_client_host, mcp_coworker)
       VALUES ($1, 'ads.kind_ads_cap_set', 'ads.cap.set', 't', '{}', ARRAY[$2::uuid], $3::jsonb, true, $4, 'Fake', 'fake.test', 'marketing')
       RETURNING mcp_coworker`,
      [orgA, users.owner, JSON.stringify([{ type: 'agent', id: unlinkedGrant, run: unlinkedGrant }, { type: 'user', id: users.owner }]), unlinkedGrant],
    );
    expect(forged.rows[0]?.mcp_coworker).toBeNull();

    // mcp_coworker is immutable on UPDATE (proposal_keep_mcp_provenance).
    await expect(q(`UPDATE ludy_kernel.proposal SET mcp_coworker = 'marketing' WHERE id = $1`, [linkedProp.proposalId])).rejects.toThrow(/PROPOSAL_PROVENANCE/);
    await expect(q(`UPDATE ludy_kernel.proposal SET mcp_coworker = 'sales' WHERE id = $1`, [unlinkedProp.proposalId])).rejects.toThrow(/PROPOSAL_PROVENANCE/);

    // Clearing the grant's coworker does not mutate existing proposals; new proposals reflect the updated grant.
    await runtime.execute('kernel.mcp.grant.set_coworker', { grantId: linkedGrant, coworker: null }, { actor: freshMfa('owner'), orgId: orgA });
    const afterClearProp = await runtime.execute<{ proposalId: string }>('ads.cap.set', { payload: { text: 'After clear' } }, { actor: grantActor('owner', linkedGrant), orgId: orgA });
    const oldStillLinked = await runtime.query<{ requestedByMcp: { client: string; host: string; coworker?: string | null } | null }>('kernel.inbox.get', { id: linkedProp.proposalId }, { actor: person('owner'), orgId: orgA });
    const newUnlinked = await runtime.query<{ requestedByMcp: { client: string; host: string; coworker?: string | null } | null }>('kernel.inbox.get', { id: afterClearProp.proposalId }, { actor: person('owner'), orgId: orgA });
    expect(oldStillLinked.requestedByMcp?.coworker).toBe('sales');
    expect(newUnlinked.requestedByMcp).toEqual({ client: 'Claw Dy', host: 'coworker.example.test' });
  });

  it('propagates owner/admin-chosen coworker through pairing code issuance and redemption', async () => {
    const code = `LUDY-${randomBytes(8).toString('hex')}`;
    const token = `ludy_pair_${randomBytes(16).toString('hex')}`;
    await runtime.execute('kernel.mcp.pairing.issue', { label: 'Uy Pairing', codeHash: sha(code).toString('hex'), coworker: 'marketing' }, { actor: freshMfa('admin'), orgId: orgA });
    const redeemed = await appPool.query<{ grant_id: string }>(`SELECT grant_id FROM ludy_kernel.mcp_pairing_redeem($1::bytea, $2::bytea)`, [sha(code), sha(token)]);
    const grantId = redeemed.rows[0]?.grant_id;
    expect(grantId).toBeTruthy();
    const row = await q<{ coworker: string | null; kind: string }>(`SELECT coworker, kind FROM ludy_kernel.agent_grant WHERE org_id = $1 AND id = $2`, [orgA, grantId]);
    expect(row.rows[0]).toEqual({ coworker: 'marketing', kind: 'company' });
    const audit = await q<{ detail: Record<string, unknown> }>(
      `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.mcp.pairing_redeem' AND target_id = $2`,
      [orgA, grantId],
    );
    expect(audit.rows[0]?.detail).toMatchObject({ mcpCoworker: 'marketing' });
  });

  it('pins search_path and EXECUTE privileges for every new definer and trigger function', async () => {
    for (const fn of [
      'ludy_kernel.mcp_grant_coworkers()',
      'ludy_kernel.mcp_grant_set_coworker(uuid,text)',
      'ludy_kernel.mcp_pairing_issue_coworker(bytea,text,text)',
      'ludy_kernel.mcp_pairing_redeem(bytea,bytea)',
    ]) {
      const { rows: logins, activeAllowed } = await admin((c) => auditRoleFunctionExecute(c, dbIds, fn, ['crove_app'], 'non_system'));
      expect(logins.some((r) => r.rolname === activeAllowed[0] && r.ok), `${fn}: API login executes`).toBe(true);
      for (const { rolname, ok, expected } of logins) expect(ok, `${fn}: ${rolname}`).toBe(expected);
      expect((await q<{ ok: boolean }>(`SELECT has_function_privilege('public', '${fn}', 'EXECUTE') AS ok`)).rows[0]?.ok, `${fn}: public`).toBe(false);
      expect((await q(`SELECT proconfig, prosecdef FROM pg_proc WHERE oid = '${fn}'::regprocedure`)).rows[0], fn).toEqual({
        proconfig: ['search_path=pg_catalog, pg_temp'],
        prosecdef: true,
      });
    }
    for (const fn of ['ludy_kernel.mcp_proposal_cap()', 'ludy_kernel.proposal_keep_mcp_provenance()']) {
      const { rows: logins } = await admin((c) => auditRoleFunctionExecute(c, dbIds, fn, [], 'non_system'));
      for (const { rolname, ok } of logins) expect(ok, `${fn}: ${rolname}`).toBe(false);
      expect((await q<{ ok: boolean }>(`SELECT has_function_privilege('public', '${fn}', 'EXECUTE') AS ok`)).rows[0]?.ok, `${fn}: public`).toBe(false);
      expect((await q<{ proconfig: string[] }>(`SELECT proconfig FROM pg_proc WHERE oid = '${fn}'::regprocedure`)).rows[0]?.proconfig, fn).toEqual([
        'search_path=pg_catalog, pg_temp',
      ]);
    }
  });
});
