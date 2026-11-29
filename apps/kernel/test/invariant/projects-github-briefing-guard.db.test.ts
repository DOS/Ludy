// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (#5190, #5168 follow-up, ADR-0049, ADR-0060):
// Rejects member_briefing sealed contexts inside ludy_projects.github_webhook_hook_status(uuid)
// and ludy_projects.github_sync_delivery_list(uuid, integer), even for org-visible projects or
// owner-bound briefing contexts, while preserving existing user/system/non-member-agent behavior
// and pinned SECURITY DEFINER privileges.
// Part of the invariant suite: self-contained (imports only workspace packages under test and ./fixtures/*).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, type UserActor } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { aiRunFeature } from './fixtures/ai-run-feature.ts';
import { contextToken } from './fixtures/context-token.ts';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const SEARCH_PATH = 'search_path=pg_catalog, pg_temp';
const suite = ADMIN ? describe : describe.skip;

const GUARDED_DEFINERS = [
  'crove_projects.github_webhook_hook_status(uuid)',
  'crove_projects.github_sync_delivery_list(uuid, integer)',
] as const;

const canonicalRole = (role: string): string => role.replace(/^(crove|ludy)_/, 'crove_');

suite('ludy_projects github read helpers reject member_briefing context (#5190)', () => {
  const dbName = `ludy_inv_gh_brief_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let workerUrl = '';
  let dbIds!: DbIdentifiers;
  const pools: pg.Pool[] = [];

  let orgId = '';
  let ownerId = '';
  let memberId = '';
  const ownerEmail = 'gh-brief-owner@example.test';
  const memberEmail = 'gh-brief-member@example.test';

  let orgProjectId = '';
  let privateProjectId = '';
  let orgPatConnId = '';
  let privPatConnId = '';
  let ownerMailId = '';
  let memberMailId = '';
  let vyAgentId = '';
  let vyRunId = '';
  let mcpGrantId = '';

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  const withRole = async <T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> => {
    const c = createDbClient({ connectionString: url }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  };

  const withTx = async <T>(
    url: string,
    enter: (c: pg.Client) => Promise<unknown>,
    fn: (c: pg.Client) => Promise<T>,
    opts: { readOnly?: boolean; setTenantRole?: boolean } = {},
  ): Promise<T> =>
    withRole(url, async (c) => {
      await c.query(opts.readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
      try {
        await enter(c);
        if (opts.setTenantRole) {
          await c.query('SET LOCAL ROLE crove_tenant');
        }
        return await fn(c);
      } finally {
        await c.query('ROLLBACK').catch(() => {});
      }
    });

  const attempt = async (
    c: pg.Client,
    sqlText: string,
    params: unknown[],
  ): Promise<{ ok: true; rowCount: number } | { ok: false; code: string; message: string }> => {
    await c.query('SAVEPOINT sp_gh_brief');
    try {
      const res = await c.query(sqlText, params);
      await c.query('RELEASE SAVEPOINT sp_gh_brief');
      return { ok: true, rowCount: res.rowCount ?? 0 };
    } catch (err: unknown) {
      await c.query('ROLLBACK TO SAVEPOINT sp_gh_brief');
      await c.query('RELEASE SAVEPOINT sp_gh_brief');
      const pgErr = err as { code?: string; message?: string };
      return { ok: false, code: pgErr.code ?? '', message: pgErr.message ?? '' };
    }
  };

  const enterUser = (userId: string) => (c: pg.Client) =>
    c.query('SELECT crove_kernel.enter_user_context($1::uuid, $2::text)', [
      orgId,
      contextToken(userId, orgId),
    ]);

  const enterSystem = () => (c: pg.Client) =>
    c.query('SELECT crove_kernel.enter_system_context($1::uuid)', [orgId]);

  const enterBriefing = (userId: string, mailId: string) => (c: pg.Client) =>
    c.query('SELECT crove_kernel.enter_member_briefing_context($1::uuid, $2::uuid, $3::uuid)', [
      orgId,
      userId,
      mailId,
    ]);

  const enterVy = () => (c: pg.Client) =>
    c.query('SELECT crove_kernel.enter_member_vy_context($1::uuid, $2::uuid, $3::uuid)', [
      orgId,
      vyAgentId,
      vyRunId,
    ]);

  const enterMcp = () => (c: pg.Client) =>
    c.query('SELECT crove_kernel.enter_mcp_member_context($1::uuid, $2::uuid)', [orgId, mcpGrantId]);

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end();
    }

    const parsed = new URL(ADMIN as string);
    parsed.pathname = `/${dbName}`;
    adminUrl = parsed.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { crove_app: 'test-app-pw', crove_worker: 'test-worker-pw' }, dbIds);

    const login = (logicalRole: 'crove_app' | 'crove_worker', password: string) => {
      const u = new URL(adminUrl);
      u.username = dbIds.roleName(logicalRole);
      u.password = password;
      return u.toString();
    };
    appUrl = login('crove_app', 'test-app-pw');
    workerUrl = login('crove_worker', 'test-worker-pw');

    const appPool = createDbPool({ connectionString: appUrl, max: 4 }, dbIds);
    pools.push(appPool);
    const db = createDb(appPool);
    const rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.test' }), ...projectsQueries],
    });

    ownerId = await upsertIdentity(db, {
      issuer: 'gh-brief-inv',
      subject: 'owner',
      email: ownerEmail,
      name: 'GH Brief Owner',
    });
    memberId = await upsertIdentity(db, {
      issuer: 'gh-brief-inv',
      subject: 'member',
      email: memberEmail,
      name: 'GH Brief Member',
    });

    orgId = (await createOrg(rt, asUser(ownerId), 'Briefing GitHub Guard Org')).orgId;

    await withRole(adminUrl, async (c) => {
      await c.query(
        `INSERT INTO crove_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
        [orgId, memberId],
      );
      await c.query(`UPDATE crove_kernel.tenant SET mcp_member_grants = true WHERE org_id = $1`, [orgId]);
    });

    orgProjectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Org Visible GitHub Project', visibility: 'org' },
        { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

    privateProjectId = (
      await rt.execute<{ projectId: string }>(
        'projects.project.create',
        { name: 'Private GitHub Project', visibility: 'private' },
        { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
      )
    ).projectId;

    const sealed = 'AAECAwQFBgcICQoLDA0ODw==';
    orgPatConnId = (
      await rt.execute<{ connectionId: string }>(
        'kernel.channel.connect',
        {
          provider: 'github_pat',
          externalAccountId: `pat-org-${randomUUID().slice(0, 8)}`,
          displayName: 'Org PAT Connection',
          scopes: [],
          expiresAt: null,
          credential: { keyId: 'k1', envelope: sealed },
        },
        { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
      )
    ).connectionId;

    privPatConnId = (
      await rt.execute<{ connectionId: string }>(
        'kernel.channel.connect',
        {
          provider: 'github_pat',
          externalAccountId: `pat-priv-${randomUUID().slice(0, 8)}`,
          displayName: 'Private PAT Connection',
          scopes: [],
          expiresAt: null,
          credential: { keyId: 'k1', envelope: sealed },
        },
        { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
      )
    ).connectionId;

    await rt.execute(
      'projects.github.hook_set',
      { connectionId: orgPatConnId, hookKeySha256: 'a'.repeat(64) },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'projects.github.hook_set',
      { connectionId: privPatConnId, hookKeySha256: 'b'.repeat(64) },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );

    await rt.execute(
      'projects.github.binding.save',
      { projectId: orgProjectId, channelConnectionId: orgPatConnId, githubEnabled: true },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'projects.github.binding.save',
      { projectId: privateProjectId, channelConnectionId: privPatConnId, githubEnabled: true },
      { actor: asUser(ownerId), orgId, idempotencyKey: randomUUID() },
    );

    await withRole(workerUrl, async (c) => {
      await c.query('BEGIN');
      try {
        await enterSystem()(c);
        for (const [projId, repoName, summary] of [
          [orgProjectId, 'acme/org-repo', 'Org project delivery'],
          [privateProjectId, 'acme/private-repo', 'Private project delivery'],
        ] as const) {
          const begin = await c.query<{ id: string }>(
            `SELECT crove_projects.github_sync_delivery_begin($1::uuid, $2::uuid, 'inbound', $3, 'issues', $4, 1) AS id`,
            [orgId, projId, `del-${randomUUID()}`, repoName],
          );
          const deliveryId = begin.rows[0]?.id;
          if (!deliveryId) throw new Error('Expected seeded github_sync_delivery id');
          await c.query(
            `SELECT crove_projects.github_sync_delivery_finish($1::uuid, $2::uuid, 'applied', NULL::uuid, NULL::text, $3)`,
            [orgId, deliveryId, summary],
          );
        }
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK').catch(() => {});
        throw err;
      }
    });

    let feat: { cols: string; vals: string } = { cols: '', vals: '' };
    await withRole(adminUrl, async (c) => {
      const noticeCols = await c.query<{ column_name: string }>(
        `SELECT column_name
           FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = 'morning_notice'`,
        [dbIds.schema('meetings')],
      );
      const colNames = new Set(noticeCols.rows.map((r) => r.column_name));
      for (const [uid, email] of [
        [ownerId, ownerEmail],
        [memberId, memberEmail],
      ] as const) {
        const cols = ['org_id', 'user_id', 'send_minute', 'time_zone', 'language'];
        const vals = ['$1', '$2', '420', "'Asia/Ho_Chi_Minh'", "'vi'"];
        const updates = ['send_minute = EXCLUDED.send_minute', 'time_zone = EXCLUDED.time_zone'];
        const params: unknown[] = [orgId, uid];
        if (colNames.has('enabled')) {
          cols.push('enabled');
          params.push(true);
          vals.push(`$${params.length}`);
          updates.push('enabled = EXCLUDED.enabled');
        }
        if (colNames.has('content')) {
          cols.push('content');
          params.push('full');
          vals.push(`$${params.length}`);
          updates.push('content = EXCLUDED.content');
        }
        await c.query(
          `INSERT INTO crove_meetings.morning_notice (${cols.join(', ')})
           VALUES (${vals.join(', ')})
           ON CONFLICT (org_id, user_id) DO UPDATE SET ${updates.join(', ')}`,
          params,
        );

        const mailId = randomUUID();
        const payload = JSON.stringify({
          lang: 'vi',
          org: 'Briefing GitHub Guard Org',
          path: '/o/briefing-github-guard-org/meetings',
          day: '2026-11-29',
        });
        await c.query(
          `INSERT INTO crove_kernel.mail_message
             (org_id, id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status, created_by, created_at)
           VALUES
             ($1, $2, 'transactional', 'meetings.morning', $3, 'meetings.morning', $4, crove_kernel.mail_address_hash($4),
              'Daily morning briefing', $5::jsonb, $6, 'queued', NULL, now())`,
          [orgId, mailId, uid, email, payload, `<${mailId}@ludy.test>`],
        );
        if (uid === ownerId) ownerMailId = mailId;
        else memberMailId = mailId;
      }

      feat = await aiRunFeature(c, 'notes.summary');
      mcpGrantId = randomUUID();
      await c.query(
        `INSERT INTO crove_kernel.agent_grant
           (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
         VALUES
           ($1, $2, $3, $4, 'MCP Briefing Guard', 'mcp-guard.example.test', ARRAY['ludy.read'], $5, now(), now() + interval '30 days', $3, 'member', $3)`,
        [orgId, mcpGrantId, memberId, `cli-${mcpGrantId}`, `oauth-${mcpGrantId}`],
      );
    });

    vyAgentId = randomUUID();
    vyRunId = randomUUID();
    await withRole(appUrl, async (uc) => {
      await uc.query('BEGIN');
      try {
        await enterUser(memberId)(uc);
        await uc.query(
          `INSERT INTO crove_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by)
           VALUES ($1, $2, 'kernel.member_vy', 'Vy Briefing Guard', 'member_vy', $3, $3)`,
          [orgId, vyAgentId, memberId],
        );
        await uc.query(
          `INSERT INTO crove_kernel.ai_run (org_id, id, agent_id, module, status, started_at, expires_at${feat.cols})
           VALUES ($1, $2, $3, 'notes', 'running', now(), now() + interval '1 hour'${feat.vals})`,
          [orgId, vyRunId, vyAgentId],
        );
        await uc.query('COMMIT');
      } catch (err) {
        await uc.query('ROLLBACK').catch(() => {});
        throw err;
      }
    });
  }, 120_000);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  });

  it('keeps both GitHub read helpers STABLE SECURITY DEFINER with pinned search_path and tenant-only EXECUTE grants', async () => {
    await withRole(adminUrl, async (c) => {
      for (const logicalSig of GUARDED_DEFINERS) {
        const activeSig = dbIds.rewriteSql(logicalSig);
        const { rows: fnRows } = await c.query<{
          prosecdef: boolean;
          provolatile: string;
          proconfig: string[] | null;
          auth_exec: boolean;
          grantees: string[];
        }>(
          `SELECT p.prosecdef,
                  p.provolatile,
                  p.proconfig,
                  pg_catalog.has_function_privilege('crove_auth_reader', p.oid, 'EXECUTE') AS auth_exec,
                  COALESCE(
                    (SELECT pg_catalog.array_agg(DISTINCT (
                       CASE WHEN x.grantee = 0 THEN 'PUBLIC'
                            ELSE (SELECT r.rolname FROM pg_catalog.pg_roles r WHERE r.oid = x.grantee)::text
                       END
                     )::text)
                       FROM pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) x
                      WHERE x.grantee <> p.proowner),
                    '{}'::text[]
                  ) AS grantees
             FROM pg_catalog.pg_proc p
            WHERE p.oid = pg_catalog.to_regprocedure($1)`,
          [activeSig],
        );
        expect(fnRows[0]?.prosecdef, `${logicalSig} SECURITY DEFINER`).toBe(true);
        expect(fnRows[0]?.provolatile, `${logicalSig} STABLE`).toBe('s');
        expect(fnRows[0]?.proconfig, `${logicalSig} pinned search_path`).toContain(SEARCH_PATH);
        expect(fnRows[0]?.auth_exec, `${logicalSig} revoked from crove_auth_reader`).toBe(false);
        expect(
          (fnRows[0]?.grantees ?? []).map((g) => canonicalRole(g)),
          `${logicalSig} direct grantees strictly limited to crove_tenant`,
        ).toEqual(['crove_tenant']);

        const { rows: grantRows } = await c.query<{ rolname: string }>(
          `SELECT r.rolname
             FROM pg_catalog.pg_roles r
            WHERE (r.rolname LIKE 'ludy\\_%' OR r.rolname LIKE 'crove\\_%' OR r.rolname IN ('anon', 'authenticated', 'service_role'))
              AND pg_catalog.has_function_privilege(r.oid, pg_catalog.to_regprocedure($1), 'EXECUTE')`,
          [activeSig],
        );
        const granted = grantRows.map((g) => canonicalRole(g.rolname));
        expect(granted, `${logicalSig} grants`).toEqual(expect.arrayContaining(['crove_tenant']));
        expect(granted).not.toContain('anon');
        expect(granted).not.toContain('authenticated');
        expect(granted).not.toContain('service_role');

        const { rows: pubRows } = await c.query<{ ok: boolean }>(
          `SELECT pg_catalog.has_function_privilege('public', pg_catalog.to_regprocedure($1), 'EXECUTE') AS ok`,
          [activeSig],
        );
        expect(pubRows[0]?.ok, `${logicalSig} revoked from PUBLIC`).toBe(false);
      }
    });
  });

  it('refuses member_briefing context with AGENT_FORBIDDEN (42501) on both helpers for org-visible, private, unknown, and NULL targets', async () => {
    for (const [label, userId, mailId] of [
      ['member briefing', memberId, memberMailId],
      ['owner briefing', ownerId, ownerMailId],
    ] as const) {
      for (const readOnly of [true, false] as const) {
        for (const setTenantRole of [false, true] as const) {
          await withTx(
            workerUrl,
            enterBriefing(userId, mailId),
            async (c) => {
              for (const [targetLabel, connId] of [
                ['org-visible PAT connection', orgPatConnId],
                ['private PAT connection', privPatConnId],
                ['unknown connection UUID', randomUUID()],
                ['NULL connection UUID', null],
              ] as const) {
                const hookRes = await attempt(
                  c,
                  `SELECT * FROM crove_projects.github_webhook_hook_status($1::uuid)`,
                  [connId],
                );
                expect(
                  hookRes,
                  `${label} readOnly=${readOnly} role=${setTenantRole} github_webhook_hook_status(${targetLabel})`,
                ).toMatchObject({
                  ok: false,
                  code: '42501',
                  message: expect.stringMatching(/AGENT_FORBIDDEN/),
                });
              }

              for (const [targetLabel, projId] of [
                ['org-visible project', orgProjectId],
                ['private project', privateProjectId],
                ['unknown project UUID', randomUUID()],
                ['NULL project UUID', null],
              ] as const) {
                const listRes = await attempt(
                  c,
                  `SELECT * FROM crove_projects.github_sync_delivery_list($1::uuid, 10)`,
                  [projId],
                );
                expect(
                  listRes,
                  `${label} readOnly=${readOnly} role=${setTenantRole} github_sync_delivery_list(${targetLabel})`,
                ).toMatchObject({
                  ok: false,
                  code: '42501',
                  message: expect.stringMatching(/AGENT_FORBIDDEN/),
                });
              }
            },
            { readOnly, setTenantRole },
          );
        }
      }
    }
  });

  it('preserves user, system, no-context, and non-member agent behavior across org-visible and private projects', async () => {
    // Org member and org owner can still inspect org-visible project status and deliveries.
    for (const [label, userId] of [
      ['owner', ownerId],
      ['member', memberId],
    ] as const) {
      await withTx(
        appUrl,
        enterUser(userId),
        async (c) => {
          expect(
            await attempt(c, `SELECT * FROM crove_projects.github_webhook_hook_status($1::uuid)`, [orgPatConnId]),
            `${label} github_webhook_hook_status(org)`,
          ).toEqual({ ok: true, rowCount: 1 });
          expect(
            await attempt(c, `SELECT * FROM crove_projects.github_sync_delivery_list($1::uuid, 10)`, [orgProjectId]),
            `${label} github_sync_delivery_list(org)`,
          ).toEqual({ ok: true, rowCount: 1 });
        },
        { setTenantRole: true },
      );
    }

    // System context continues to work.
    await withTx(
      workerUrl,
      enterSystem(),
      async (c) => {
        expect(
          await attempt(c, `SELECT * FROM crove_projects.github_webhook_hook_status($1::uuid)`, [orgPatConnId]),
        ).toEqual({ ok: true, rowCount: 1 });
        expect(
          await attempt(c, `SELECT * FROM crove_projects.github_sync_delivery_list($1::uuid, 10)`, [orgProjectId]),
        ).toEqual({ ok: true, rowCount: 1 });
      },
      { setTenantRole: true },
    );

    // No-context calls still raise their existing 42501 context errors.
    for (const url of [appUrl, workerUrl]) {
      await withRole(url, async (c) => {
        await c.query('BEGIN');
        try {
          expect(
            await attempt(c, `SELECT * FROM crove_projects.github_webhook_hook_status($1::uuid)`, [orgPatConnId]),
          ).toMatchObject({ ok: false, code: '42501', message: expect.stringMatching(/GITHUB_HOOK_FORBIDDEN/) });
          expect(
            await attempt(c, `SELECT * FROM crove_projects.github_sync_delivery_list($1::uuid, 10)`, [orgProjectId]),
          ).toMatchObject({
            ok: false,
            code: '42501',
            message: expect.stringMatching(/GITHUB_SYNC_CONTEXT_REQUIRED/),
          });
        } finally {
          await c.query('ROLLBACK').catch(() => {});
        }
      });
    }

    // Non-project member_vy and mcp_member actors on private project preserve projects-private.db.test.ts invariants.
    for (const [label, url, enter] of [
      ['member_vy', workerUrl, enterVy()],
      ['mcp_member', appUrl, enterMcp()],
    ] as const) {
      await withTx(
        url,
        enter,
        async (c) => {
          expect(
            await attempt(c, `SELECT * FROM crove_projects.github_sync_delivery_list($1::uuid, 10)`, [privateProjectId]),
            `${label} github_sync_delivery_list(private) returns 0 rows`,
          ).toEqual({ ok: true, rowCount: 0 });
          expect(
            await attempt(c, `SELECT * FROM crove_projects.github_webhook_hook_status($1::uuid)`, [privPatConnId]),
            `${label} github_webhook_hook_status(private) raises GITHUB_HOOK_FORBIDDEN`,
          ).toMatchObject({ ok: false, code: '42501', message: expect.stringMatching(/GITHUB_HOOK_FORBIDDEN/) });
        },
        { setTenantRole: true },
      );
    }
  });
});
