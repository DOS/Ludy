// SPDX-License-Identifier: AGPL-3.0-only
// Database read guard on ludy_kernel.inbound_message (#2302): viewers and legal-entity-limited members,
// all member_vy contexts (across every role including owners/admins/whole-org members via member_vy_sealed_closed
// #5556), entity-limited, paused, retired, deleted, cross-org, or synthetic org-chart agent contexts, sealed
// MCP/briefing contexts, unauthenticated connections, and foreign orgs read no row (and no body_text);
// owners, admins, whole-org members, active whole-org org-chart agents, and the system context keep reading
// their org's rows, and kernel.inbound.text / kernel.inbound.recent behave identically.
// Self-contained inside test/invariant/ (imports only packages under test and local fixtures).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { contextToken } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

interface MailRow {
  id: string;
  from_address: string | null;
  subject: string | null;
  body_text: string | null;
}

suite('ludy_kernel.inbound_message read guard (#2302)', () => {
  const dbName = `ludy_test_inbound_read_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let db: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  let orgA = '';
  let orgB = '';
  let branchId = '';
  let mailAId = '';
  let mailBId = '';

  const SECRET_FROM_A = 'seller-a@vendor.example';
  const SECRET_SUBJECT_A = 'Hoa don dien tu A';
  const SECRET_BODY_A = 'Ma tra cuu bi mat INV-2302-ALPHA';
  const SECRET_BODY_B = 'Ma tra cuu bi mat INV-2302-BETA';

  const users = {
    owner: '',
    admin: '',
    member: '',
    limited: '',
    viewer: '',
    orphanMember: '',
    foreignOwner: '',
  };

  const vyActors = {
    owner: { agentId: '', runId: '' },
    member: { agentId: '', runId: '' },
    limited: { agentId: '', runId: '' },
    viewer: { agentId: '', runId: '' },
    orphan: { agentId: '', runId: '' },
  };

  let orgChartAgent = { agentId: '', positionId: '', runId: '' };
  let orgBAgentId = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const systemActor = { type: 'system' as const, component: 'inbound-read-inv' };

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function inContext<T>(url: string, enter: (c: pg.Client) => Promise<unknown>, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: url }, dbIds);
    await c.connect();
    try {
      await c.query('BEGIN');
      await enter(c);
      return await fn(c);
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      await c.end();
    }
  }

  async function asSealed<T>(ctx: Record<string, unknown>, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.ctx_write($1::jsonb)', [JSON.stringify(ctx)]);
      const tenantRole = dbIds ? dbIds.roleName('ludy_tenant') : 'ludy_tenant';
      await c.query(`SET LOCAL ROLE ${tenantRole}`);
      return await fn(c);
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      await c.end();
    }
  }

  const readMails = (c: pg.Client) =>
    c
      .query<MailRow>('SELECT id, from_address, subject, body_text FROM ludy_kernel.inbound_message ORDER BY id')
      .then((r) => r.rows);

  const readBodies = (c: pg.Client) =>
    c
      .query<{ body_text: string | null }>('SELECT body_text FROM ludy_kernel.inbound_message ORDER BY id')
      .then((r) => r.rows);

  const enterMember = (orgId: string, userId: string) => (c: pg.Client) =>
    c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]);

  const enterSystem = (orgId: string) => (c: pg.Client) =>
    c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);

  const enterMemberVy = (orgId: string, agentId: string, runId: string) => (c: pg.Client) =>
    c.query('SELECT ludy_kernel.enter_member_vy_context($1::uuid, $2::uuid, $3::uuid)', [orgId, agentId, runId]);

  const enterOrgAgent = (orgId: string, agentId: string, runId: string) => (c: pg.Client) =>
    c.query('SELECT ludy_kernel.enter_agent_context($1::uuid, $2::uuid, $3::uuid)', [orgId, agentId, runId]);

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

    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = dbIds ? dbIds.roleName(username) : username;
      url.password = password;
      return url.toString();
    };
    appUrl = login('ludy_app', 'test-app-pw');
    workerUrl = login('ludy_worker', 'test-worker-pw');

    const appPool = createDbPool({ connectionString: appUrl, max: 4 }, dbIds);
    const workerPool = createDbPool({ connectionString: workerUrl, max: 2 }, dbIds);
    pools.push(appPool, workerPool);
    db = createDb(appPool);

    const registry = {
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.test' }), ...financeQueries],
    };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registry);
    workerRt = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registry);

    const tag = randomUUID().slice(0, 8);
    for (const key of Object.keys(users) as Array<keyof typeof users>) {
      users[key] = await upsertIdentity(db, {
        issuer: 'inbound-read-inv',
        subject: `${key}-${tag}`,
        email: `${key}-${tag}@inbound-read.test`,
        name: null,
      });
    }

    orgA = (await createOrg(rt, asUser(users.owner), `Inbound Guard A ${tag}`)).orgId;
    orgB = (await createOrg(rt, asUser(users.foreignOwner), `Inbound Guard B ${tag}`)).orgId;

    await admin(async (c) => {
      branchId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Branch Guard', 'branch', $2) RETURNING id`,
          [orgA, users.owner],
        )
      ).rows[0]?.id as string;

      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer'), ($1, $6, 'member')`,
        [orgA, users.admin, users.member, users.limited, users.viewer, users.orphanMember],
      );
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [orgA, users.limited, branchId, users.owner],
      );
      // Grant vy.use to the viewer so we prove member_vy inherits the viewer denial on inbound_message.
      await c.query(
        `INSERT INTO ludy_kernel.member_permission_override (org_id, user_id, permission, allowed, set_by, set_by_owner)
         VALUES ($1, $2, 'vy.use', true, $3, true)`,
        [orgA, users.viewer, users.owner],
      );

      mailAId = randomUUID();
      mailBId = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.inbound_message (org_id, id, message_id, from_address, subject, body_text)
         VALUES ($1, $2, $3, $4, $5, $6), ($7, $8, $9, 'foreign@vendor.example', 'Foreign', $10)`,
        [
          orgA,
          mailAId,
          `<${mailAId}@inbound-read.test>`,
          SECRET_FROM_A,
          SECRET_SUBJECT_A,
          SECRET_BODY_A,
          orgB,
          mailBId,
          `<${mailBId}@inbound-read.test>`,
          SECRET_BODY_B,
        ],
      );
    });

    const startVyRun = async (userId: string) => {
      const started = await rt.execute<{ runId: string }>(
        'kernel.member_vy.run.start',
        { feature: 'notes.todo_plan', subjectType: 'member', subjectId: randomUUID() },
        { actor: asUser(userId), orgId: orgA },
      );
      const agentId = await admin((c) =>
        c
          .query<{ id: string }>(
            `SELECT id FROM ludy_kernel.agent WHERE org_id = $1 AND kind = 'member_vy' AND member_user_id = $2`,
            [orgA, userId],
          )
          .then((r) => r.rows[0]?.id as string),
      );
      return { agentId, runId: started.runId };
    };

    vyActors.owner = await startVyRun(users.owner);
    vyActors.member = await startVyRun(users.member);
    vyActors.limited = await startVyRun(users.limited);
    vyActors.viewer = await startVyRun(users.viewer);
    vyActors.orphan = await startVyRun(users.orphanMember);

    // Delete orphanMember from tenant_member so vyActors.orphan tests the fail-closed NOT EXISTS / JOIN branch.
    await admin((c) =>
      c.query(`DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2`, [orgA, users.orphanMember]),
    );

    const installed = await rt.execute<{ agentId: string; positionId: string }>(
      'kernel.agent.template.install',
      { templateKey: 'finance.chief_accountant', reportsTo: null },
      { actor: asMfa(users.owner), orgId: orgA },
    );
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.position SET le_scope = ARRAY['*']::text[] WHERE org_id = $1 AND id = $2`, [orgA, installed.positionId]),
    );
    await rt.execute(
      'kernel.task.create',
      { title: 'Inbound guard check', assigneePositionId: installed.positionId },
      { actor: asUser(users.owner), orgId: orgA },
    );
    const startedAgent = await workerRt.execute<{ runId: string | null }>(
      'kernel.agent.run.start',
      { agentId: installed.agentId },
      { actor: systemActor, orgId: orgA },
    );
    orgChartAgent = {
      agentId: installed.agentId,
      positionId: installed.positionId,
      runId: startedAgent.runId as string,
    };

    const installedB = await rt.execute<{ agentId: string; positionId: string }>(
      'kernel.agent.template.install',
      { templateKey: 'finance.chief_accountant', reportsTo: null },
      { actor: asMfa(users.foreignOwner), orgId: orgB },
    );
    orgBAgentId = installedB.agentId;
  }, 300_000);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('registers inbound_message_read as a restrictive SELECT policy for ludy_tenant', async () => {
    const { rows } = await admin((c) =>
      c.query<{ name: string; permissive: boolean; cmd: string; roles: string[] }>(
        `SELECT p.polname AS name, p.polpermissive AS permissive, p.polcmd::text AS cmd,
                ARRAY(SELECT CASE WHEN o = 0 THEN 'public' ELSE pg_catalog.pg_get_userbyid(o) END
                      FROM pg_catalog.unnest(p.polroles) o ORDER BY 1)::text[] AS roles
         FROM pg_catalog.pg_policy p
         WHERE p.polrelid = 'ludy_kernel.inbound_message'::regclass AND p.polname = 'inbound_message_read'`,
      ),
    );
    expect(rows).toEqual([{ name: 'inbound_message_read', permissive: false, cmd: 'r', roles: ['ludy_tenant'] }]);
  });

  it('blocks raw DB reads by viewers, entity-limited members, sealed contexts, unauthenticated roles, and foreign orgs', async () => {
    // Viewer and legal-entity-limited member read zero rows (and zero body_text) in user context.
    expect(await inContext(appUrl, enterMember(orgA, users.viewer), readMails)).toEqual([]);
    expect(await inContext(appUrl, enterMember(orgA, users.viewer), readBodies)).toEqual([]);
    expect(await inContext(appUrl, enterMember(orgA, users.limited), readMails)).toEqual([]);
    expect(await inContext(appUrl, enterMember(orgA, users.limited), readBodies)).toEqual([]);

    // All member_vy runs read zero rows on inbound_message via member_vy_sealed_closed (#5556), regardless of member role.
    for (const vy of [vyActors.owner, vyActors.member, vyActors.limited, vyActors.viewer]) {
      expect(await inContext(workerUrl, enterMemberVy(orgA, vy.agentId, vy.runId), readMails)).toEqual([]);
    }

    // Orphaned member_vy (whose tenant_member row was removed) fails closed both on entry and under a sealed context.
    await expect(
      inContext(workerUrl, enterMemberVy(orgA, vyActors.orphan.agentId, vyActors.orphan.runId), readMails),
    ).rejects.toThrow(/MEMBER_NOT_ACTIVE/);
    expect(
      await asSealed(
        {
          v: 1,
          org: orgA,
          actor: 'agent',
          user: null,
          role: 'member',
          agent: vyActors.orphan.agentId,
          run: vyActors.orphan.runId,
          position: null,
          module: 'notes',
          max_risk: 'R0',
          tainted: true,
          le_scope: ['*'],
          flags: [],
          kind: 'member_vy',
          member: users.orphanMember,
        },
        readMails,
      ),
    ).toEqual([]);

    // Removed member (tenant_member row deleted) fails closed in ordinary user context, on entry and when sealed with le_scope ['*'].
    await expect(inContext(appUrl, enterMember(orgA, users.orphanMember), readMails)).rejects.toThrow(/NOT_A_MEMBER/);
    for (const claimedRole of ['member', 'owner'] as const) {
      expect(
        await asSealed(
          {
            v: 1,
            org: orgA,
            actor: 'user',
            user: users.orphanMember,
            role: claimedRole,
            le_scope: ['*'],
            flags: [],
          },
          readMails,
        ),
      ).toEqual([]);
      expect(
        await asSealed(
          {
            v: 1,
            org: orgA,
            actor: 'user',
            user: users.orphanMember,
            role: claimedRole,
            le_scope: ['*'],
            flags: [],
          },
          readBodies,
        ),
      ).toEqual([]);
    }

    // Temporary member and secondary owner read org A while in tenant_member, then fail closed once removed.
    const removedTag = randomUUID().slice(0, 8);
    for (const role of ['member', 'owner'] as const) {
      const tempUserId = await upsertIdentity(db, {
        issuer: 'inbound-read-inv',
        subject: `removed-${role}-${removedTag}`,
        email: `removed-${role}-${removedTag}@inbound-read.test`,
        name: null,
      });
      await admin((c) =>
        c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)`, [
          orgA,
          tempUserId,
          role,
        ]),
      );
      try {
        const sealedRemovedUser = {
          v: 1,
          org: orgA,
          actor: 'user',
          user: tempUserId,
          role,
          le_scope: ['*'],
          flags: [],
        };
        expect((await asSealed(sealedRemovedUser, readMails)).map((r) => r.id)).toEqual([mailAId]);
        await admin((c) =>
          c.query(`DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2`, [orgA, tempUserId]),
        );
        await expect(inContext(appUrl, enterMember(orgA, tempUserId), readMails)).rejects.toThrow(/NOT_A_MEMBER/);
        expect(await asSealed(sealedRemovedUser, readMails)).toEqual([]);
        expect(await asSealed(sealedRemovedUser, readBodies)).toEqual([]);
      } finally {
        await admin((c) =>
          c.query(`DELETE FROM ludy_kernel.tenant_member WHERE org_id = $1 AND user_id = $2`, [orgA, tempUserId]),
        );
      }
    }

    // Sealed user context for an active member with empty, NULL, or omitted le_scope fails closed.
    const emptyScopeCases: Array<{ ctx: Record<string, unknown>; expectedScope: string[] | null }> = [
      {
        ctx: { v: 1, org: orgA, actor: 'user', user: users.member, role: 'member', le_scope: [], flags: [] },
        expectedScope: [],
      },
      {
        ctx: { v: 1, org: orgA, actor: 'user', user: users.member, role: 'member', le_scope: null, flags: [] },
        expectedScope: null,
      },
      {
        ctx: { v: 1, org: orgA, actor: 'user', user: users.member, role: 'member', flags: [] },
        expectedScope: null,
      },
    ];
    for (const { ctx, expectedScope } of emptyScopeCases) {
      const probe = await asSealed(ctx, async (c) => ({
        scope: (await c.query<{ scope: string[] | null }>('SELECT ludy_kernel.ctx_le_scope() AS scope')).rows[0]?.scope,
        mails: await readMails(c),
        bodies: await readBodies(c),
      }));
      expect(probe.scope).toEqual(expectedScope);
      expect(probe.mails).toEqual([]);
      expect(probe.bodies).toEqual([]);
    }

    // Sealed MCP and member_briefing contexts read zero rows.
    expect(
      await asSealed(
        {
          v: 1,
          org: orgA,
          actor: 'agent',
          user: null,
          role: 'owner',
          agent: randomUUID(),
          run: randomUUID(),
          position: null,
          module: 'kernel',
          max_risk: 'R0',
          tainted: true,
          le_scope: ['*'],
          flags: [],
          kind: 'mcp_company',
        },
        readMails,
      ),
    ).toEqual([]);
    expect(
      await asSealed(
        {
          v: 1,
          org: orgA,
          actor: 'agent',
          user: null,
          role: 'owner',
          agent: randomUUID(),
          run: randomUUID(),
          position: null,
          module: 'meetings',
          max_risk: 'R0',
          tainted: true,
          le_scope: ['*'],
          flags: [],
          kind: 'member_briefing',
          member: users.owner,
        },
        readMails,
      ),
    ).toEqual([]);

    // Sealed agent context with NULL agent id, synthetic/nonexistent agent id, or cross-org active org_chart agent id fails closed.
    for (const badAgent of [null, randomUUID(), orgBAgentId]) {
      expect(
        await asSealed(
          {
            v: 1,
            org: orgA,
            actor: 'agent',
            user: null,
            role: 'member',
            agent: badAgent,
            run: randomUUID(),
            position: null,
            module: 'kernel',
            max_risk: 'R0',
            tainted: false,
            le_scope: ['*'],
            flags: [],
          },
          readMails,
        ),
      ).toEqual([]);
    }

    // Unauthenticated app and worker connections read zero rows.
    expect(await inContext(appUrl, async () => undefined, readMails)).toEqual([]);
    expect(await inContext(workerUrl, async () => undefined, readMails)).toEqual([]);

    // Foreign org owner reads only org B, never org A.
    const foreignRows = await inContext(appUrl, enterMember(orgB, users.foreignOwner), readMails);
    expect(foreignRows.map((r) => ({ id: r.id, body_text: r.body_text }))).toEqual([{ id: mailBId, body_text: SECRET_BODY_B }]);
  });

  it('allows owners, admins, whole-org members, active whole-org org-chart agents, and system context; blocks entity-limited, paused, retired, and deleted org-chart agents', async () => {
    const expectedOrgA: MailRow[] = [
      { id: mailAId, from_address: SECRET_FROM_A, subject: SECRET_SUBJECT_A, body_text: SECRET_BODY_A },
    ];

    for (const userId of [users.owner, users.admin, users.member]) {
      expect(await inContext(appUrl, enterMember(orgA, userId), readMails)).toEqual(expectedOrgA);
    }
    expect(await inContext(workerUrl, enterSystem(orgA), readMails)).toEqual(expectedOrgA);

    // Whole-org active org-chart agent keeps its read (mcp-mail-closed, #5567); scoping the position to one entity blocks it.
    expect(
      await inContext(workerUrl, enterOrgAgent(orgA, orgChartAgent.agentId, orgChartAgent.runId), readMails),
    ).toEqual(expectedOrgA);

    await admin((c) =>
      c.query(`UPDATE ludy_kernel.position SET le_scope = ARRAY[$3]::text[] WHERE org_id = $1 AND id = $2`, [
        orgA,
        orgChartAgent.positionId,
        branchId,
      ]),
    );
    expect(
      await inContext(workerUrl, enterOrgAgent(orgA, orgChartAgent.agentId, orgChartAgent.runId), readMails),
    ).toEqual([]);

    // Paused, retired, and deleted org_chart agents fail closed even under a whole-org sealed agent context.
    const ephemeralOrgAgentId = randomUUID();
    const sealedEphemeralAgent = {
      v: 1,
      org: orgA,
      actor: 'agent',
      user: null,
      role: 'member',
      agent: ephemeralOrgAgentId,
      run: randomUUID(),
      position: null,
      module: 'kernel',
      max_risk: 'R0',
      tainted: false,
      le_scope: ['*'],
      flags: [],
    };
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, created_by, kind, status)
         VALUES ($1, $2, 'finance.chief_accountant', 'Ephemeral Check', $3, 'org_chart', 'active')`,
        [orgA, ephemeralOrgAgentId, users.owner],
      );
      await c.query('COMMIT');
    });
    expect(await asSealed(sealedEphemeralAgent, readMails)).toEqual(expectedOrgA);

    for (const status of ['paused', 'retired'] as const) {
      await admin((c) =>
        c.query(`UPDATE ludy_kernel.agent SET status = $3 WHERE org_id = $1 AND id = $2`, [orgA, ephemeralOrgAgentId, status]),
      );
      expect(await asSealed(sealedEphemeralAgent, readMails)).toEqual([]);
    }

    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`DELETE FROM ludy_kernel.agent WHERE org_id = $1 AND id = $2`, [orgA, ephemeralOrgAgentId]);
      await c.query('COMMIT');
    });
    expect(await asSealed(sealedEphemeralAgent, readMails)).toEqual([]);
  });

  it('keeps kernel.inbound.recent and kernel.inbound.text working for whole-org readers and closed for viewers and limited members', async () => {
    for (const userId of [users.owner, users.admin, users.member]) {
      const recent = await rt.query<Array<{ id: string; from: string | null; subject: string | null; hasText: boolean }>>(
        'kernel.inbound.recent',
        {},
        { actor: asUser(userId), orgId: orgA },
      );
      expect(recent).toEqual([
        expect.objectContaining({ id: mailAId, from: SECRET_FROM_A, subject: SECRET_SUBJECT_A, hasText: true }),
      ]);

      const text = await rt.query<{ subject: string | null; text: string | null }>(
        'kernel.inbound.text',
        { id: mailAId },
        { actor: asUser(userId), orgId: orgA },
      );
      expect(text).toEqual({ subject: SECRET_SUBJECT_A, text: SECRET_BODY_A });
    }

    await expect(
      rt.query('kernel.inbound.recent', {}, { actor: asUser(users.viewer), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      rt.query('kernel.inbound.text', { id: mailAId }, { actor: asUser(users.viewer), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const limitedRecent = await rt.query<Array<{ id: string }>>(
      'kernel.inbound.recent',
      {},
      { actor: asUser(users.limited), orgId: orgA },
    );
    expect(limitedRecent).toEqual([]);

    await expect(
      rt.query('kernel.inbound.text', { id: mailAId }, { actor: asUser(users.limited), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('registers inbound_message_insert, inbound_message_update, and inbound_message_delete as restrictive policies for ludy_tenant', async () => {
    const { rows } = await admin((c) =>
      c.query<{ name: string; permissive: boolean; cmd: string; roles: string[] }>(
        `SELECT p.polname AS name, p.polpermissive AS permissive, p.polcmd::text AS cmd,
                ARRAY(SELECT CASE WHEN o = 0 THEN 'public' ELSE pg_catalog.pg_get_userbyid(o) END
                      FROM pg_catalog.unnest(p.polroles) o ORDER BY 1)::text[] AS roles
         FROM pg_catalog.pg_policy p
         WHERE p.polrelid = 'ludy_kernel.inbound_message'::regclass
           AND p.polname IN ('inbound_message_insert', 'inbound_message_update', 'inbound_message_delete')
         ORDER BY p.polname`,
      ),
    );
    expect(rows).toEqual([
      { name: 'inbound_message_delete', permissive: false, cmd: 'd', roles: ['ludy_tenant'] },
      { name: 'inbound_message_insert', permissive: false, cmd: 'a', roles: ['ludy_tenant'] },
      { name: 'inbound_message_update', permissive: false, cmd: 'w', roles: ['ludy_tenant'] },
    ]);
  });

  it('blocks blind INSERT/UPDATE/DELETE for viewers, members, admins, org_chart agents, and member_vy while allowing system and owner within their own org only', async () => {
    type WriteOutcome = { ok: true; rowCount: number } | { ok: false; code: string; message: string };
    const runAttempt = (
      url: string,
      enter: (c: pg.Client) => Promise<unknown>,
      sql: string,
      params: unknown[] = [],
    ): Promise<WriteOutcome> =>
      inContext(url, enter, async (c) => {
        try {
          const r = await c.query(sql, params);
          return { ok: true as const, rowCount: r.rowCount ?? 0 };
        } catch (err) {
          const pgErr = err as { code?: string; message?: string };
          return { ok: false as const, code: pgErr.code ?? '', message: pgErr.message ?? '' };
        }
      });

    const runSealedAttempt = (ctx: Record<string, unknown>, sql: string, params: unknown[] = []): Promise<WriteOutcome> =>
      asSealed(ctx, async (c) => {
        try {
          const r = await c.query(sql, params);
          return { ok: true as const, rowCount: r.rowCount ?? 0 };
        } catch (err) {
          const pgErr = err as { code?: string; message?: string };
          return { ok: false as const, code: pgErr.code ?? '', message: pgErr.message ?? '' };
        }
      });

    // Restore whole-org scope on orgChartAgent so it can read orgA inbound_message, proving the write guard blocks writes even when reads succeed.
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.position SET le_scope = ARRAY['*']::text[] WHERE org_id = $1 AND id = $2`, [
        orgA,
        orgChartAgent.positionId,
      ]),
    );

    const blockedActors: Array<{ label: string; url: string; enter: (c: pg.Client) => Promise<unknown> }> = [
      { label: 'viewer', url: appUrl, enter: enterMember(orgA, users.viewer) },
      { label: 'entity-limited member', url: appUrl, enter: enterMember(orgA, users.limited) },
      { label: 'whole-org member', url: appUrl, enter: enterMember(orgA, users.member) },
      { label: 'admin', url: appUrl, enter: enterMember(orgA, users.admin) },
      { label: 'org_chart agent', url: workerUrl, enter: enterOrgAgent(orgA, orgChartAgent.agentId, orgChartAgent.runId) },
      { label: 'member_vy', url: workerUrl, enter: enterMemberVy(orgA, vyActors.owner.agentId, vyActors.owner.runId) },
    ];

    for (const actor of blockedActors) {
      const ins = await runAttempt(
        actor.url,
        actor.enter,
        `INSERT INTO ludy_kernel.inbound_message (org_id, message_id) VALUES ($1, $2)`,
        [orgA, `<blocked-${randomUUID()}@inbound-read.test>`],
      );
      expect(ins, `${actor.label}: INSERT`).toMatchObject({ ok: false, code: '42501' });

      const upd = await runAttempt(actor.url, actor.enter, `UPDATE ludy_kernel.inbound_message SET body_text = NULL`);
      expect(upd, `${actor.label}: blind UPDATE`).toEqual({ ok: true, rowCount: 0 });

      const del = await runAttempt(actor.url, actor.enter, `DELETE FROM ludy_kernel.inbound_message`);
      expect(del, `${actor.label}: blind DELETE`).toEqual({ ok: true, rowCount: 0 });
    }

    const readBody = async (id: string) =>
      admin((c) => c.query<{ body_text: string | null }>(`SELECT body_text FROM ludy_kernel.inbound_message WHERE id = $1`, [id])).then(
        (r) => r.rows[0]?.body_text,
      );

    expect(await readBody(mailAId)).toBe(SECRET_BODY_A);
    expect(await readBody(mailBId)).toBe(SECRET_BODY_B);

    const allowedActors: Array<{ label: string; url: string; enter: (c: pg.Client) => Promise<unknown> }> = [
      { label: 'system', url: workerUrl, enter: enterSystem(orgA) },
      { label: 'owner', url: appUrl, enter: enterMember(orgA, users.owner) },
    ];

    for (const actor of allowedActors) {
      expect(
        await runAttempt(
          actor.url,
          actor.enter,
          `INSERT INTO ludy_kernel.inbound_message (org_id, message_id, body_text) VALUES ($1, $2, 'Allowed')`,
          [orgA, `<allowed-${randomUUID()}@inbound-read.test>`],
        ),
        `${actor.label}: own-org INSERT`,
      ).toEqual({ ok: true, rowCount: 1 });

      expect(
        await runAttempt(
          actor.url,
          actor.enter,
          `UPDATE ludy_kernel.inbound_message SET body_text = NULL WHERE id = $1`,
          [mailAId],
        ),
        `${actor.label}: own-org UPDATE`,
      ).toEqual({ ok: true, rowCount: 1 });

      expect(
        await runAttempt(
          actor.url,
          actor.enter,
          `DELETE FROM ludy_kernel.inbound_message WHERE id = $1`,
          [mailAId],
        ),
        `${actor.label}: own-org DELETE`,
      ).toEqual({ ok: true, rowCount: 1 });

      expect(
        await runAttempt(
          actor.url,
          actor.enter,
          `INSERT INTO ludy_kernel.inbound_message (org_id, message_id) VALUES ($1, $2)`,
          [orgB, `<cross-org-${randomUUID()}@inbound-read.test>`],
        ),
        `${actor.label}: cross-org INSERT`,
      ).toMatchObject({ ok: false, code: '42501' });

      expect(
        await runAttempt(
          actor.url,
          actor.enter,
          `UPDATE ludy_kernel.inbound_message SET body_text = NULL WHERE org_id = $1`,
          [orgB],
        ),
        `${actor.label}: cross-org UPDATE`,
      ).toEqual({ ok: true, rowCount: 0 });

      expect(
        await runAttempt(
          actor.url,
          actor.enter,
          `DELETE FROM ludy_kernel.inbound_message WHERE org_id = $1`,
          [orgB],
        ),
        `${actor.label}: cross-org DELETE`,
      ).toEqual({ ok: true, rowCount: 0 });
    }

    // Even under a sealed context for orgB, orgA's owner is not a member of orgB and cannot write orgB rows.
    const sealedOrgAOwnerOnOrgB = {
      v: 1,
      org: orgB,
      actor: 'user',
      user: users.owner,
      role: 'owner',
      le_scope: ['*'],
      flags: [],
    };
    expect(
      await runSealedAttempt(
        sealedOrgAOwnerOnOrgB,
        `INSERT INTO ludy_kernel.inbound_message (org_id, message_id) VALUES ($1, $2)`,
        [orgB, `<sealed-cross-org-${randomUUID()}@inbound-read.test>`],
      ),
    ).toMatchObject({ ok: false, code: '42501' });
    expect(
      await runSealedAttempt(sealedOrgAOwnerOnOrgB, `UPDATE ludy_kernel.inbound_message SET body_text = NULL WHERE org_id = $1`, [
        orgB,
      ]),
    ).toEqual({ ok: true, rowCount: 0 });
    expect(
      await runSealedAttempt(sealedOrgAOwnerOnOrgB, `DELETE FROM ludy_kernel.inbound_message WHERE org_id = $1`, [orgB]),
    ).toEqual({ ok: true, rowCount: 0 });

    expect(await readBody(mailAId)).toBe(SECRET_BODY_A);
    expect(await readBody(mailBId)).toBe(SECRET_BODY_B);
  });
});
