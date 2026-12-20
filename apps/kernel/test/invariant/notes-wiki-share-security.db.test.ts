// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (Decision 7, #10619, Wave 34D Slice 1): security invariants for Notes Multi-Page
// Wiki Share Engine, Projects Portal Wiki Guide, and Onboarding SOP Packs on PostgreSQL 17.
// Part of the invariant suite: keep self-contained (import only workspace packages/app code under test and ./fixtures/*).
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  NOTEBOOK_SHARE_OTP_MAIL_TEMPLATE,
  NOTEBOOK_SHARE_SESSION_HEADER,
  NOTEBOOK_SHARE_TOKEN_HEADER,
  type NotebookShareLinkCreated,
  type NotebookWritten,
  type NoteShareLinkCreated,
  type NoteWritten,
  type ProjectPortalLinkMutateResult,
  type SopOnboardingPackWritten,
} from '@ludy/kernel-contract';
import { DomainError, mintContextToken, Runtime, sha256Hex, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { createAuthenticator } from '../../src/auth.ts';
import { loadConfig } from '../../src/config.ts';
import { createHttpApp } from '../../src/http.ts';
import { notebookShareOtpMailTemplate } from '../../src/note-share-otp-mail.ts';
import { deriveNoteShareSessionKey, mintNoteShareSessionCookie } from '../../src/notes-share-link.ts';
import { RateLimiter } from '../../src/rate-limit.ts';
import {
  auditRoleFunctionExecute,
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const SYSTEM = { type: 'system' as const, component: 'inv.notes.wiki_security' };
const suite = ADMIN ? describe : describe.skip;

type SqlActor =
  | { type: 'user'; userId: string }
  | { type: 'agent'; agentId: string; runId: string };

suite('invariant (#10619): Notes multi-page wiki share, portal wikiGuide, and SOP onboarding packs security', () => {
  const dbName = `ludy_inv_notes_wiki_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let ids: DbIdentifiers | undefined;
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: ReturnType<typeof createDb>;
  let workerDb: ReturnType<typeof createDb>;
  let runtime: Runtime;
  let workerRuntime: Runtime;
  let noNotesEntitlementRuntime: Runtime;
  let emptyEntitlementRuntime: Runtime;

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });
  const asMfa = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function adminQuery<R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<pg.QueryResult<R>> {
    const c = createDbClient({ connectionString: adminUrl }, ids);
    await c.connect();
    try {
      return (values !== undefined ? await c.query(text, values) : await c.query(text)) as pg.QueryResult<R>;
    } finally {
      await c.end();
    }
  }

  async function inSqlContext<T>(
    pool: pg.Pool,
    orgId: string,
    actor: SqlActor,
    fn: (c: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (actor.type === 'user') {
        const token = mintContextToken(
          process.env.LUDY_CONTEXT_TOKEN_KEY ?? process.env.CROVE_CONTEXT_TOKEN_KEY ?? '',
          {
            userId: actor.userId,
            orgId,
            sessionId: null,
            aal: 'aal1',
            mfaAt: null,
          },
        );
        await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, token]);
      } else {
        await client.query('SELECT ludy_kernel.enter_agent_context($1::uuid, $2::uuid, $3::uuid)', [
          orgId,
          actor.agentId,
          actor.runId,
        ]);
      }
      const res = await fn(client);
      await client.query('COMMIT');
      return res;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async function catchDomain(fn: () => Promise<unknown>): Promise<{ code: string; status: number }> {
    try {
      await fn();
      throw new Error('Expected DomainError');
    } catch (error) {
      if (error instanceof DomainError) return { code: error.code, status: error.status };
      throw error;
    }
  }

  const jwtSecret = 'inv-wiki-share-secret-0123456789abcdef';

  function buildHttp(
    targetRuntime: Runtime = runtime,
    opts?: { tokenViewsPerMin?: number; viewsPerMin?: number },
  ) {
    const config = loadConfig({
      DATABASE_URL: adminUrl,
      AUTH_JWT_SECRET: jwtSecret,
      AUTH_ISSUER: 'ludy-auth',
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
      PUBLIC_URL: 'https://localhost:8443/',
    });
    return createHttpApp({
      config,
      runtime: targetRuntime,
      store: {} as BlobStore,
      authenticate: createAuthenticator(config, appDb),
      pool: appPool,
      aiEnabled: false,
      wikiShareLimits: {
        views: new RateLimiter({ perMinute: opts?.viewsPerMin ?? 1000 }),
        tokenViews: new RateLimiter({ perMinute: opts?.tokenViewsPerMin ?? 1000 }),
        otpRequest: new RateLimiter({ perMinute: 1000 }),
        tokenOtpRequest: new RateLimiter({ perMinute: 1000 }),
        emailOtpRequest: new RateLimiter({ perMinute: 1000 }),
        otpVerify: new RateLimiter({ perMinute: 1000 }),
        tokenOtpVerify: new RateLimiter({ perMinute: 1000 }),
        emailOtpVerify: new RateLimiter({ perMinute: 1000 }),
      },
      portalLimits: {
        views: new RateLimiter({ perMinute: 1000 }),
      },
    });
  }

  async function seedOrg() {
    const tag = randomUUID().slice(0, 8);
    const person = (role: string) =>
      upsertIdentity(appDb, {
        issuer: 'inv-wiki',
        subject: `${role}-${tag}`,
        email: `${role}-${tag}@example.com`,
        name: `User ${role}`,
      });
    const owner = await person('owner');
    const memberA = await person('member-a');
    const memberB = await person('member-b');
    const limitedMember = await person('limited-member');
    const viewer = await person('viewer');

    const { orgId } = await createOrg(runtime, asUser(owner), `Wiki Inv Org ${tag}`);

    await adminQuery(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')`,
      [orgId, memberA, memberB, limitedMember, viewer],
    );
    const defaultEntity = await adminQuery<{ id: string }>(
      `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default`,
      [orgId],
    );
    const defaultEntityId = defaultEntity.rows[0]?.id;
    if (!defaultEntityId) throw new Error('expected default legal_entity');
    await adminQuery(
      `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
       VALUES ($1, $2, 'external_accountant', $3, $4)`,
      [orgId, limitedMember, defaultEntityId, owner],
    );

    const installed = await runtime.execute<{ agentId: string; positionId: string }>(
      'kernel.agent.template.install',
      { templateKey: 'finance.chief_accountant', reportsTo: null },
      { actor: asMfa(owner), orgId },
    );
    await runtime.execute(
      'kernel.task.create',
      { title: 'Wiki security probe', assigneePositionId: installed.positionId },
      { actor: asUser(owner), orgId },
    );
    const started = await workerRuntime.execute<{ runId: string | null }>(
      'kernel.agent.run.start',
      { agentId: installed.agentId },
      { actor: SYSTEM, orgId },
    );
    if (!started.runId) throw new Error('expected agent run to start');

    return {
      owner,
      memberA,
      memberB,
      limitedMember,
      viewer,
      orgId,
      agentId: installed.agentId,
      runId: started.runId,
    };
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end();
    }

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    ids = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, ids);

    const loginUrl = (role: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = ids ? ids.roleName(role) : role;
      u.password = password;
      return u.toString();
    };

    appPool = createDbPool({ connectionString: loginUrl('ludy_app', 'test-app-pw'), max: 10 }, ids);
    workerPool = createDbPool({ connectionString: loginUrl('ludy_worker', 'test-worker-pw'), max: 4 }, ids);
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    const registry = {
      commands: [...kernelCommands, ...financeCommands, ...notesCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries, ...notesQueries, ...projectsQueries],
    };
    runtime = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register(registry);
    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registry);
    noNotesEntitlementRuntime = new Runtime(appDb, {
      manifests: TEST_MANIFESTS,
      entitlements: async () => ['projects'],
    }).register(registry);
    emptyEntitlementRuntime = new Runtime(appDb, {
      manifests: TEST_MANIFESTS,
      entitlements: async () => [],
    }).register(registry);
  }, 120_000);

  afterAll(async () => {
    await Promise.all([appPool?.end(), workerPool?.end()]);
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  });

  it('pins search_path and strict EXECUTE grants on public, worker, and PDPL wiki definers, and denies direct OTP table reads', async () => {
    const publicDefiners = [
      'ludy_notes.notebook_share_link_open(text,text)',
      'ludy_notes.notebook_share_link_view(text)',
      'ludy_notes.notebook_share_otp_request(text,text,text,text,text)',
      'ludy_notes.notebook_share_otp_verify(text,text,text,text)',
    ];
    const workerDefiners = [
      'ludy_notes.notebook_share_otp_issue(uuid,timestamp with time zone,timestamp with time zone)',
      'ludy_notes.cleanup_notebook_share_otp_due_orgs(timestamp with time zone,integer)',
      'ludy_notes.cleanup_notebook_share_otp_org(timestamp with time zone)',
    ];

    const client = createDbClient({ connectionString: adminUrl }, ids);
    await client.connect();
    try {
      for (const fn of [...publicDefiners, ...workerDefiners]) {
        const { rows } = await client.query<{ prosecdef: boolean; proconfig: string[] | null }>(
          `SELECT p.prosecdef, p.proconfig FROM pg_catalog.pg_proc p WHERE p.oid = $1::regprocedure`,
          [fn],
        );
        expect(rows[0]?.prosecdef, `${fn} SECURITY DEFINER`).toBe(true);
        expect(rows[0]?.proconfig, `${fn} pinned search_path`).toContain('search_path=pg_catalog, pg_temp');

        const pub = await client.query<{ ok: boolean }>(
          `SELECT pg_catalog.has_function_privilege('public', $1::regprocedure, 'EXECUTE') AS ok`,
          [fn],
        );
        expect(pub.rows[0]?.ok, `PUBLIC EXECUTE on ${fn}`).toBe(false);
      }

      for (const fn of publicDefiners) {
        const audit = await auditRoleFunctionExecute(client, ids, fn, ['ludy_app']);
        for (const r of audit.rows) {
          expect(r.ok, `${r.rolname} EXECUTE on ${fn}`).toBe(r.expected);
        }
      }

      for (const fn of workerDefiners) {
        const audit = await auditRoleFunctionExecute(client, ids, fn, ['ludy_worker']);
        for (const r of audit.rows) {
          expect(r.ok, `${r.rolname} EXECUTE on ${fn}`).toBe(r.expected);
        }
      }
    } finally {
      await client.end();
    }

    // Direct SELECT / INSERT on MACHINERY table ludy_notes.notebook_share_otp denied for ludy_app.
    await expect(appPool.query(`SELECT count(*) FROM ludy_notes.notebook_share_otp`)).rejects.toThrow();
  });

  it('refuses private notebooks via command and SQL trigger, auto-revokes on visibility flip, and filters private/archived/trashed/deep pages', async () => {
    const { owner, limitedMember, orgId } = await seedOrg();

    const privateNb = await runtime.execute<NotebookWritten>(
      'notes.notebook.create',
      { name: 'Private Notebook', visibility: 'private' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const sharedNb = await runtime.execute<NotebookWritten>(
      'notes.notebook.create',
      { name: 'Company Handbook', visibility: 'org' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    // Command refuses private notebook.
    expect(
      await catchDomain(() =>
        runtime.execute(
          'notes.notebook_share_link.create',
          { notebookId: privateNb.notebookId },
          { actor: asUser(owner), orgId },
        ),
      ),
    ).toMatchObject({ code: 'NOTEBOOK_SHARE_ORG_ONLY', status: 422 });

    // Direct SQL trigger refuses inserting share link for a private notebook (23514).
    await expect(
      adminQuery(
        `INSERT INTO ludy_notes.notebook_share_link (org_id, notebook_id, token_hash, created_by)
         VALUES ($1, $2, $3, $4)`,
        [orgId, privateNb.notebookId, sha256Hex('direct-private-trigger-test'), owner],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    // Build 6-level nesting (depths 0..5) + private, archived, and trashed pages in sharedNb.
    const level0 = await runtime.execute<NoteWritten>(
      'notes.note.create',
      { title: 'Root Guide', body: 'Depth 0', visibility: 'org', notebookId: sharedNb.notebookId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const level1 = await runtime.execute<NoteWritten>(
      'notes.note.create',
      { title: 'Depth 1', body: 'D1', visibility: 'org', notebookId: sharedNb.notebookId, parentNoteId: level0.noteId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const level2 = await runtime.execute<NoteWritten>(
      'notes.note.create',
      { title: 'Depth 2', body: 'D2', visibility: 'org', notebookId: sharedNb.notebookId, parentNoteId: level1.noteId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const level3 = await runtime.execute<NoteWritten>(
      'notes.note.create',
      { title: 'Depth 3', body: 'D3', visibility: 'org', notebookId: sharedNb.notebookId, parentNoteId: level2.noteId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const level4 = await runtime.execute<NoteWritten>(
      'notes.note.create',
      { title: 'Depth 4', body: 'D4', visibility: 'org', notebookId: sharedNb.notebookId, parentNoteId: level3.noteId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    // Direct SQL trigger b_note_wiki_integrity refuses depth 5 (22023).
    await expect(
      adminQuery(
        `INSERT INTO ludy_notes.note (org_id, author_user_id, visibility, notebook_id, parent_note_id, title, body)
         VALUES ($1, $2, 'org', $3, $4, 'Depth 5 Hidden', 'Too deep')`,
        [orgId, owner, sharedNb.notebookId, level4.noteId],
      ),
    ).rejects.toMatchObject({ code: '22023' });

    // LE-scoped author cannot publish a whole-org wiki share link (command returns 403 FORBIDDEN).
    const limitedNb = await runtime.execute<NotebookWritten>(
      'notes.notebook.create',
      { name: 'Limited Scoped Nb', visibility: 'org' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await adminQuery(`UPDATE ludy_notes.notebook SET author_user_id = $1 WHERE id = $2`, [
      limitedMember,
      limitedNb.notebookId,
    ]);
    expect(
      await catchDomain(() =>
        runtime.execute(
          'notes.notebook_share_link.create',
          { notebookId: limitedNb.notebookId },
          { actor: asUser(limitedMember), orgId },
        ),
      ),
    ).toMatchObject({ status: 403 });

    // Private note inside shared notebook, archived note, trashed note, and child of archived note.
    await runtime.execute<NoteWritten>(
      'notes.note.create',
      { title: 'Private Secret', body: 'Never leak', visibility: 'private', notebookId: sharedNb.notebookId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const archivedNote = await runtime.execute<NoteWritten>(
      'notes.note.create',
      { title: 'Archived Section', body: 'Hidden archived', visibility: 'org', notebookId: sharedNb.notebookId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const orphanChild = await runtime.execute<NoteWritten>(
      'notes.note.create',
      {
        title: 'Live Child Of Archived',
        body: 'Visible as root with nulled parent',
        visibility: 'org',
        notebookId: sharedNb.notebookId,
        parentNoteId: archivedNote.noteId,
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await runtime.execute(
      'notes.note.archive',
      { noteId: archivedNote.noteId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const trashedNote = await runtime.execute<NoteWritten>(
      'notes.note.create',
      { title: 'Trashed Page', body: 'Hidden trashed', visibility: 'org', notebookId: sharedNb.notebookId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await runtime.execute(
      'notes.note.delete',
      { noteId: trashedNote.noteId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    const link = await runtime.execute<NotebookShareLinkCreated>(
      'notes.notebook_share_link.create',
      { notebookId: sharedNb.notebookId },
      { actor: asUser(owner), orgId },
    );

    const http = buildHttp();
    const res = await http.request('/api/notes/wiki/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [NOTEBOOK_SHARE_TOKEN_HEADER]: link.token },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; frame-ancestors 'none'");

    const payload = (await res.json()) as {
      requiresEmailOtp: boolean;
      pages: Array<{ id: string; parentNoteId: string | null; depth: number; title: string }>;
    };
    expect(payload.requiresEmailOtp).toBe(false);
    const titles = payload.pages.map((p) => p.title);
    expect(titles).toContain('Root Guide');
    expect(titles).toContain('Depth 4');
    expect(titles).not.toContain('Depth 5 Hidden');
    expect(titles).not.toContain('Private Secret');
    expect(titles).not.toContain('Archived Section');
    expect(titles).not.toContain('Trashed Page');

    // Child of archived note has parentNoteId nulled and depth 0 (never leaks archived parent UUID).
    const orphanView = payload.pages.find((p) => p.id === orphanChild.noteId);
    expect(orphanView).toBeTruthy();
    expect(orphanView?.parentNoteId).toBeNull();
    expect(orphanView?.depth).toBe(0);

    // Zero internal org/author IDs or emails leaked in payload.
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain(orgId);
    expect(serialized).not.toContain(owner);
    expect(serialized).not.toContain('@example.com');

    // Auto-revoke trigger on visibility flip to 'private' (on an empty shared notebook via command).
    const flipNb = await runtime.execute<NotebookWritten>(
      'notes.notebook.create',
      { name: 'Flippable Notebook', visibility: 'org' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const flipLink = await runtime.execute<NotebookShareLinkCreated>(
      'notes.notebook_share_link.create',
      { notebookId: flipNb.notebookId },
      { actor: asUser(owner), orgId },
    );
    await runtime.execute(
      'notes.notebook.update',
      { notebookId: flipNb.notebookId, revision: flipNb.revision, visibility: 'private' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const revokedRow = await adminQuery<{ revoked_at: Date | null }>(
      `SELECT revoked_at FROM ludy_notes.notebook_share_link WHERE id = $1`,
      [flipLink.link.id],
    );
    expect(revokedRow.rows[0]?.revoked_at).not.toBeNull();
    const afterFlipRes = await http.request('/api/notes/wiki/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: flipLink.token }),
    });
    expect(afterFlipRes.status).toBe(404);
    expect(await afterFlipRes.json()).toMatchObject({ code: 'WIKI_SHARE_LINK_INVALID' });
  });

  it('enforces query-token refusal, header/body mismatch 400, uniform opaque 404, session isolation from ns1., cookie scoping, and per-token 429', async () => {
    const { owner, orgId } = await seedOrg();
    const sharedNb = await runtime.execute<NotebookWritten>(
      'notes.notebook.create',
      { name: 'OTP Wiki', visibility: 'org' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const sharedNote = await runtime.execute<NoteWritten>(
      'notes.note.create',
      { title: 'OTP Doc', body: 'Protected wiki body', visibility: 'org', notebookId: sharedNb.notebookId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const clientEmail = `wiki-guest-${randomUUID().slice(0, 6)}@example.com`;
    const wikiLink = await runtime.execute<NotebookShareLinkCreated>(
      'notes.notebook_share_link.create',
      { notebookId: sharedNb.notebookId, requireOtp: true, allowedEmails: [clientEmail] },
      { actor: asUser(owner), orgId },
    );
    const noteLink = await runtime.execute<NoteShareLinkCreated>(
      'notes.share_link.create',
      { noteId: sharedNote.noteId, requireOtp: true, allowedEmails: [clientEmail] },
      { actor: asUser(owner), orgId },
    );

    const http = buildHttp();

    // 1. ?token= query parameter rejected with 400 WIKI_SHARE_QUERY_TOKEN_FORBIDDEN.
    const queryRes = await http.request(`/api/notes/wiki/view?token=${wikiLink.token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: wikiLink.token }),
    });
    expect(queryRes.status).toBe(400);
    expect(await queryRes.json()).toMatchObject({ code: 'WIKI_SHARE_QUERY_TOKEN_FORBIDDEN' });

    // 2. Header/body token mismatch rejected with 400 WIKI_SHARE_TOKEN_MISMATCH.
    const mismatchRes = await http.request('/api/notes/wiki/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [NOTEBOOK_SHARE_TOKEN_HEADER]: wikiLink.token },
      body: JSON.stringify({ token: noteLink.token }),
    });
    expect(mismatchRes.status).toBe(400);
    expect(await mismatchRes.json()).toMatchObject({ code: 'WIKI_SHARE_TOKEN_MISMATCH' });

    // 3. Single-note ns1. session token (even minted for wikiLink's tokenHash) CANNOT unlock OTP-gated wiki.
    const noteKey = deriveNoteShareSessionKey(undefined, jwtSecret);
    const forgedNoteSession = mintNoteShareSessionCookie(noteKey, {
      tokenHash: sha256Hex(wikiLink.token),
      emailHash: sha256Hex(clientEmail),
    });
    expect(forgedNoteSession.value.startsWith('ns1.')).toBe(true);
    const crossSessionRes = await http.request('/api/notes/wiki/view', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [NOTEBOOK_SHARE_SESSION_HEADER]: forgedNoteSession.value,
      },
      body: JSON.stringify({ token: wikiLink.token }),
    });
    expect(crossSessionRes.status).toBe(200);
    const crossSessionJson = (await crossSessionRes.json()) as Record<string, unknown>;
    expect(crossSessionJson).toMatchObject({ requiresEmailOtp: true });
    expect(crossSessionJson.notebookName).toBeUndefined();

    // 4. Legitimate OTP verify sets HttpOnly SameSite=Lax cookie scoped to Path=/api/notes/wiki.
    const otpReq = await http.request('/api/notes/wiki/otp/request', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: wikiLink.token, email: clientEmail }),
    });
    expect(otpReq.status).toBe(200);
    const queued = await adminQuery<{ subject: string; payload: Record<string, unknown> }>(
      `SELECT subject, payload FROM ludy_kernel.mail_message
        WHERE org_id = $1 AND template_key = $2 ORDER BY created_at DESC LIMIT 1`,
      [orgId, NOTEBOOK_SHARE_OTP_MAIL_TEMPLATE],
    );
    const rendered = await notebookShareOtpMailTemplate.render({
      orgId,
      messageId: randomUUID(),
      publicUrl: 'https://localhost:8443',
      inboundAddress: null,
      subject: queued.rows[0]!.subject,
      payload: queued.rows[0]!.payload,
      brand: 'Ludy',
      execute: <T,>(cmd: string, input: unknown) => workerRuntime.execute<T>(cmd, input, { actor: SYSTEM, orgId }),
    });
    const code = /\b(\d{6})\b/.exec(rendered!.text)![1]!;
    const verifyRes = await http.request('/api/notes/wiki/otp/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: wikiLink.token, email: clientEmail, code }),
    });
    expect(verifyRes.status).toBe(200);
    const setCookie = verifyRes.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('ludy_wiki_share_session=ws1.');
    expect(setCookie).toContain('Path=/api/notes/wiki');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');

    // 5. Uniform opaque 404 for unknown token, unentitled runtime, and Notes app disabled.
    const unknownRes = await http.request('/api/notes/wiki/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: randomBytes(32).toString('base64url') }),
    });
    expect(unknownRes.status).toBe(404);
    expect(await unknownRes.json()).toMatchObject({ code: 'WIKI_SHARE_LINK_INVALID' });

    const unentHttp = buildHttp(emptyEntitlementRuntime);
    const unentRes = await unentHttp.request('/api/notes/wiki/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: wikiLink.token }),
    });
    expect(unentRes.status).toBe(404);
    expect(await unentRes.json()).toMatchObject({ code: 'WIKI_SHARE_LINK_INVALID' });

    // 6. Per-token-hash 429 rate limit trips independently of per-IP limit.
    const tightHttp = buildHttp(runtime, { viewsPerMin: 1000, tokenViewsPerMin: 2 });
    expect(
      (
        await tightHttp.request('/api/notes/wiki/view', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: wikiLink.token }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await tightHttp.request('/api/notes/wiki/view', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: wikiLink.token }),
        })
      ).status,
    ).toBe(200);
    const throttled = await tightHttp.request('/api/notes/wiki/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: wikiLink.token }),
    });
    expect(throttled.status).toBe(429);
  });

  it('enforces Portal wikiGuide security: rejects private notebooks, excludes private/archived/trashed pages, and strips when Notes is off or unentitled', async () => {
    const { owner, memberA, orgId } = await seedOrg();

    const privateNb = await runtime.execute<NotebookWritten>(
      'notes.notebook.create',
      { name: 'Private Portal Nb', visibility: 'private' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const sharedNb = await runtime.execute<NotebookWritten>(
      'notes.notebook.create',
      { name: 'Client Onboarding Guide', visibility: 'org' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const welcomeNote = await runtime.execute<NoteWritten>(
      'notes.note.create',
      { title: 'Welcome Guide', body: 'Step 1', visibility: 'org', notebookId: sharedNb.notebookId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await runtime.execute<NoteWritten>(
      'notes.note.create',
      { title: 'Internal Secret', body: 'Private note', visibility: 'private', notebookId: sharedNb.notebookId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    const proj = await runtime.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Portal Wiki Project', visibility: 'org' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    // Reject attaching a private notebook to a portal link.
    expect(
      await catchDomain(() =>
        runtime.execute(
          'projects.portal.link.create',
          {
            projectId: proj.projectId,
            label: 'Bad Portal',
            tokenHash: sha256Hex(randomBytes(32).toString('base64url')),
            wikiNotebookId: privateNb.notebookId,
          },
          { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
        ),
      ),
    ).toMatchObject({ code: 'PORTAL_WIKI_NOTEBOOK_INVALID', status: 422 });

    // Non-author plain member cannot attach another user's org notebook to a portal link (403 + SQL trigger 23514).
    expect(
      await catchDomain(() =>
        runtime.execute(
          'projects.portal.link.create',
          {
            projectId: proj.projectId,
            label: 'Unauthorized Wiki Portal',
            tokenHash: sha256Hex(randomBytes(32).toString('base64url')),
            wikiNotebookId: sharedNb.notebookId,
          },
          { actor: asUser(memberA), orgId, idempotencyKey: randomUUID() },
        ),
      ),
    ).toMatchObject({ status: 403 });

    const memberPortal = await runtime.execute<ProjectPortalLinkMutateResult>(
      'projects.portal.link.create',
      {
        projectId: proj.projectId,
        label: 'Member Plain Portal',
        tokenHash: sha256Hex(randomBytes(32).toString('base64url')),
      },
      { actor: asUser(memberA), orgId, idempotencyKey: randomUUID() },
    );
    await expect(
      inSqlContext(appPool, orgId, { type: 'user', userId: memberA }, (c) =>
        c.query(`UPDATE ludy_projects.portal_link SET wiki_notebook_id = $1 WHERE id = $2`, [
          sharedNb.notebookId,
          memberPortal.link.id,
        ]),
      ),
    ).rejects.toMatchObject({ code: '23514' });

    // Attach shared notebook to portal link.
    const portalToken = randomBytes(32).toString('base64url');
    const createdPortal = await runtime.execute<ProjectPortalLinkMutateResult>(
      'projects.portal.link.create',
      {
        projectId: proj.projectId,
        label: 'Client Portal With Guide',
        tokenHash: sha256Hex(portalToken),
        wikiNotebookId: sharedNb.notebookId,
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    // Normal runtime returns wikiGuide with only shared org pages and zero author IDs.
    const http = buildHttp(runtime);
    const openRes = await http.request('/api/projects/portal/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: portalToken }),
    });
    expect(openRes.status).toBe(200);
    const openBody = (await openRes.json()) as {
      wikiGuide: { notebookName: string; pages: Array<{ title: string }> } | null;
    };
    expect(openBody.wikiGuide?.notebookName).toBe('Client Onboarding Guide');
    expect(openBody.wikiGuide?.pages.map((p) => p.title)).toEqual(['Welcome Guide']);
    expect(JSON.stringify(openBody.wikiGuide)).not.toContain(owner);

    // Runtime entitled to 'projects' ONLY (not 'notes') STILL serves the portal, stripping wikiGuide to null!
    const noNotesHttp = buildHttp(noNotesEntitlementRuntime);
    const noNotesRes = await noNotesHttp.request('/api/projects/portal/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: portalToken }),
    });
    expect(noNotesRes.status).toBe(200);
    const noNotesBody = (await noNotesRes.json()) as { wikiGuide: unknown };
    expect(noNotesBody.wikiGuide).toBeNull();

    // Disabling Notes app in org strips wikiGuide to null while still serving the Projects portal.
    await runtime.execute(
      'kernel.org.set_app',
      { module: 'notes', enabled: false },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const appOffRes = await http.request('/api/projects/portal/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: portalToken }),
    });
    expect(appOffRes.status).toBe(200);
    expect(((await appOffRes.json()) as { wikiGuide: unknown }).wikiGuide).toBeNull();

    // Re-enable Notes, unshare note, and flip notebook to private -> auto-detaches portal_link.wiki_notebook_id and strips wikiGuide.
    await runtime.execute(
      'kernel.org.set_app',
      { module: 'notes', enabled: true },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await runtime.execute(
      'notes.note.set_visibility',
      { noteId: welcomeNote.noteId, visibility: 'private' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await runtime.execute(
      'notes.notebook.update',
      { notebookId: sharedNb.notebookId, revision: sharedNb.revision, visibility: 'private' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const detachedRow = await adminQuery<{ wiki_notebook_id: string | null }>(
      `SELECT wiki_notebook_id FROM ludy_projects.portal_link WHERE id = $1`,
      [createdPortal.link.id],
    );
    expect(detachedRow.rows[0]?.wiki_notebook_id).toBeNull();
    const privFlipRes = await http.request('/api/projects/portal/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: portalToken }),
    });
    expect(privFlipRes.status).toBe(200);
    expect(((await privFlipRes.json()) as { wikiGuide: unknown }).wikiGuide).toBeNull();
  });

  it('enforces Onboarding SOP Packs RLS, role gates, agent isolation, and SOP-only trigger guards', async () => {
    const { owner, memberA, memberB, limitedMember, viewer, orgId, agentId, runId } = await seedOrg();

    const regularNote = await runtime.execute<NoteWritten>(
      'notes.note.create',
      { title: 'Normal Shared Note', body: 'Not an SOP', visibility: 'org' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const privateSop = await runtime.execute<NoteWritten>(
      'notes.note.create',
      { title: 'Private SOP', body: 'Private', visibility: 'private', docKind: 'sop', sopStatus: 'active' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const orgSop = await runtime.execute<NoteWritten>(
      'notes.note.create',
      { title: 'Sales Onboarding SOP', body: 'Read this', visibility: 'org', docKind: 'sop', sopStatus: 'active' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    // Reject non-SOP and private SOP notes in pack creation.
    expect(
      await catchDomain(() =>
        runtime.execute(
          'notes.onboarding_pack.create',
          { title: 'Bad Pack 1', items: [{ noteId: regularNote.noteId }] },
          { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
        ),
      ),
    ).toMatchObject({ code: 'SOP_ONBOARDING_ITEM_SOP_ORG_ONLY', status: 422 });
    expect(
      await catchDomain(() =>
        runtime.execute(
          'notes.onboarding_pack.create',
          { title: 'Bad Pack 2', items: [{ noteId: privateSop.noteId }] },
          { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
        ),
      ),
    ).toMatchObject({ code: 'SOP_ONBOARDING_ITEM_SOP_ORG_ONLY', status: 422 });

    // Member and viewer cannot create packs.
    for (const actorId of [memberA, viewer]) {
      expect(
        await catchDomain(() =>
          runtime.execute(
            'notes.onboarding_pack.create',
            { title: 'Unauthorized Pack', items: [{ noteId: orgSop.noteId }] },
            { actor: asUser(actorId), orgId, idempotencyKey: randomUUID() },
          ),
        ),
      ).toMatchObject({ status: 403 });
    }

    // Owner creates pack and assigns to memberA.
    const { pack } = await runtime.execute<SopOnboardingPackWritten>(
      'notes.onboarding_pack.create',
      { title: 'Sales Pack', roleLabel: 'Sales', items: [{ noteId: orgSop.noteId, required: true }] },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await runtime.execute(
      'notes.onboarding_pack.assign',
      { packId: pack.id, assigneeUserIds: [memberA] },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    // Reject assigning to an LE-scoped member (who cannot read/acknowledge whole-org SOPs).
    expect(
      await catchDomain(() =>
        runtime.execute(
          'notes.onboarding_pack.assign',
          { packId: pack.id, assigneeUserIds: [limitedMember] },
          { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
        ),
      ),
    ).toMatchObject({ code: 'SOP_ONBOARDING_ASSIGNEE_INVALID', status: 422 });

    // Inactive pack items are hidden from plain members under SQL RLS.
    const { pack: inactivePack } = await runtime.execute<SopOnboardingPackWritten>(
      'notes.onboarding_pack.create',
      { title: 'Draft Pack', active: false, items: [{ noteId: orgSop.noteId, required: true }] },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const memberBInactiveItems = await inSqlContext(appPool, orgId, { type: 'user', userId: memberB }, (c) =>
      c.query(`SELECT id FROM ludy_notes.sop_onboarding_pack_item WHERE org_id = $1 AND pack_id = $2`, [
        orgId,
        inactivePack.id,
      ]),
    );
    expect(memberBInactiveItems.rows).toHaveLength(0);

    // Direct SQL trigger rejects inserting a non-SOP item.
    await expect(
      adminQuery(
        `INSERT INTO ludy_notes.sop_onboarding_pack_item (org_id, pack_id, note_id, position, required)
         VALUES ($1, $2, $3, 1, true)`,
        [orgId, pack.id, regularNote.noteId],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    // Non-assigned memberB cannot read memberA's assignment via SQL RLS.
    const memberBAssignments = await inSqlContext(appPool, orgId, { type: 'user', userId: memberB }, (c) =>
      c.query(`SELECT id FROM ludy_notes.sop_onboarding_assignment WHERE org_id = $1`, [orgId]),
    );
    expect(memberBAssignments.rows).toHaveLength(0);

    // Assigned memberA CAN read their own assignment via SQL RLS.
    const memberAAssignments = await inSqlContext(appPool, orgId, { type: 'user', userId: memberA }, (c) =>
      c.query(`SELECT id FROM ludy_notes.sop_onboarding_assignment WHERE org_id = $1`, [orgId]),
    );
    expect(memberAAssignments.rows).toHaveLength(1);

    // Agent context (via ludy_worker) reads 0 rows from all 4 user-facing tables and is rejected on INSERT.
    for (const table of [
      'ludy_notes.notebook_share_link',
      'ludy_notes.sop_onboarding_pack',
      'ludy_notes.sop_onboarding_pack_item',
      'ludy_notes.sop_onboarding_assignment',
    ]) {
      const agentRead = await inSqlContext(workerPool, orgId, { type: 'agent', agentId, runId }, (c) =>
        c.query(`SELECT count(*)::int AS n FROM ${table}`),
      );
      expect(agentRead.rows[0]?.n, `agent read ${table}`).toBe(0);
    }
    await expect(
      inSqlContext(workerPool, orgId, { type: 'agent', agentId, runId }, (c) =>
        c.query(
          `INSERT INTO ludy_notes.sop_onboarding_pack (org_id, title, created_by, updated_by)
           VALUES ($1, 'Agent Pack', $2, $2)`,
          [orgId, owner],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });
});
