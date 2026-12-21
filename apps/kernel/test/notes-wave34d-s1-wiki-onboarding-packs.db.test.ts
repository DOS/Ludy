// SPDX-License-Identifier: AGPL-3.0-only
// Wave 34D Slice 1 (#10619): PostgreSQL 17 integration tests for:
// 1. Multi-Page Notebook Wiki Share Links (CRUD, runsWhenOff revoke, header & body token views, nested tree order,
//    full 6-digit email OTP lifecycle, 5-attempt lockout, nightly OTP sweep, PDPL email erasure).
// 2. Projects Portal wikiGuide attachment/detachment, /api/projects/portal/view, and org export scrub on private flip.
// 3. Onboarding SOP Packs end-to-end (create/update/assign/unassign/delete, live completion via notes.sop.acknowledge,
//    outdated flip on revision bump, PDPL find & erase, and cumulative kernel.org.purge).
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  NOTEBOOK_SHARE_OTP_MAIL_TEMPLATE,
  NOTEBOOK_SHARE_SESSION_HEADER,
  NOTEBOOK_SHARE_TOKEN_HEADER,
  NOTEBOOK_SHARE_TOKEN_PATTERN,
  type NotebookShareLinkCreated,
  type NotebookShareLinkItem,
  type NotebookWritten,
  type NoteSopAcknowledged,
  type NoteWritten,
  type PersonalDataErasure,
  type PersonalDataResult,
  type ProjectPortalLinkMutateResult,
  type SopOnboardingMyPendingResult,
  type SopOnboardingPackAssigned,
  type SopOnboardingPackDeleted,
  type SopOnboardingPackProgress,
  type SopOnboardingPackSummary,
  type SopOnboardingPackUnassigned,
  type SopOnboardingPackWritten,
} from '@ludy/kernel-contract';
import { Runtime, type BlobStore } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { notebookShareOtpMailTemplate } from '../src/note-share-otp-mail.ts';
import { sweepNoteShareOtpCleanup } from '../src/notes-worker.ts';
import { orgPurgeCommand } from '../src/org-purge.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SYSTEM = { type: 'system' as const, component: 'test.notes.wave34d_s1' };
const suite = ADMIN ? describe : describe.skip;

const sha256Hex = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

suite('Wave 34D Slice 1 (#10619): Multi-page wiki share, portal wikiGuide, and onboarding SOP packs on PG17', () => {
  const dbName = `ludy_test_wave34d_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let appDb: Db;
  let workerPool: pg.Pool;
  let app: Runtime;
  let worker: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const register = (db: Db) =>
    new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [
        ...kernelCommands,
        ...notesCommands,
        ...projectsCommands,
        orgPurgeCommand({ store: { deleteMany: async () => 0 } as unknown as BlobStore }),
      ],
      queries: [...kernelQueries({ inboundDomain: null }), ...notesQueries, ...projectsQueries],
    });

  function buildHttp(targetRuntime: Runtime = app) {
    const config = loadConfig({
      DATABASE_URL: adminUrl,
      AUTH_JWT_SECRET: 'wave34d-s1-test-jwt-secret-0123456789abcdef',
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
        views: new RateLimiter({ perMinute: 1000 }),
        tokenViews: new RateLimiter({ perMinute: 1000 }),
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
    const db = createDb(appPool);
    const person = (who: string) =>
      upsertIdentity(db, {
        issuer: 'test-wave34d',
        subject: `${who}-${tag}`,
        email: `${who}-${tag}@example.com`,
        name: `User ${who}`,
      });
    const owner = await person('owner');
    const alice = await person('alice');
    const bob = await person('bob');

    const { orgId } = await createOrg(app, asUser(owner), `Wave34D Org ${tag}`);

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'member')`,
        [orgId, alice, bob],
      );
    });

    return { owner, alice, bob, orgId };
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';

    appPool = createPool({ connectionString: appUrl.toString(), max: 6 });
    appDb = createDb(appPool);
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });
    app = register(appDb);
    worker = register(createDb(workerPool));
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  });

  it('runs full Multi-Page Wiki Share lifecycle: CRUD, nested tree, header/body views, runsWhenOff revoke, OTP, lockout, cleanup, and PDPL erasure', async () => {
    const { owner, orgId } = await seedOrg();

    const nb = await app.execute<NotebookWritten>(
      'notes.notebook.create',
      { name: 'Product Playbook', visibility: 'org' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const rootPage = await app.execute<NoteWritten>(
      'notes.note.create',
      { title: '1. Start Here', body: 'Welcome to the wiki.', visibility: 'org', notebookId: nb.notebookId, tags: ['guide'] },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const childPage = await app.execute<NoteWritten>(
      'notes.note.create',
      {
        title: '1.1 Quick Setup',
        body: 'Setup instructions.',
        visibility: 'org',
        notebookId: nb.notebookId,
        parentNoteId: rootPage.noteId,
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const grandChildPage = await app.execute<NoteWritten>(
      'notes.note.create',
      {
        title: '1.1.1 Credentials',
        body: 'Safe public instructions.',
        visibility: 'org',
        notebookId: nb.notebookId,
        parentNoteId: childPage.noteId,
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    // 1. Open link CRUD + list redaction + view via header AND body.
    const openLink = await app.execute<NotebookShareLinkCreated>(
      'notes.notebook_share_link.create',
      { notebookId: nb.notebookId, expiresInDays: 30 },
      { actor: asUser(owner), orgId },
    );
    expect(NOTEBOOK_SHARE_TOKEN_PATTERN.test(openLink.token)).toBe(true);
    expect(openLink.link.active).toBe(true);
    expect(openLink.link.requireOtp).toBe(false);

    const listed = await app.query<NotebookShareLinkItem[]>(
      'notes.notebook_share_link.list',
      { notebookId: nb.notebookId },
      { actor: asUser(owner), orgId },
    );
    expect(listed).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain(openLink.token);

    const http = buildHttp();
    for (const req of [
      http.request('/api/notes/wiki/view', {
        method: 'POST',
        headers: { 'content-type': 'application/json', [NOTEBOOK_SHARE_TOKEN_HEADER]: openLink.token },
        body: JSON.stringify({}),
      }),
      http.request('/api/notes/wiki/view', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: openLink.token }),
      }),
    ]) {
      const res = await req;
      expect(res.status).toBe(200);
      const view = (await res.json()) as {
        requiresEmailOtp: boolean;
        notebookName: string;
        pages: Array<{ id: string; parentNoteId: string | null; depth: number; title: string }>;
      };
      expect(view.requiresEmailOtp).toBe(false);
      expect(view.notebookName).toBe('Product Playbook');
      expect(view.pages.map((p) => ({ id: p.id, parentNoteId: p.parentNoteId, depth: p.depth }))).toEqual([
        { id: rootPage.noteId, parentNoteId: null, depth: 0 },
        { id: childPage.noteId, parentNoteId: rootPage.noteId, depth: 1 },
        { id: grandChildPage.noteId, parentNoteId: childPage.noteId, depth: 2 },
      ]);
    }

    // 2. runsWhenOff revoke while Notes app is disabled.
    await app.execute(
      'kernel.org.set_app',
      { module: 'notes', enabled: false },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const revokedOff = await app.execute<{ id: string; revokedAt: string }>(
      'notes.notebook_share_link.revoke',
      { shareLinkId: openLink.link.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(revokedOff.id).toBe(openLink.link.id);
    expect(revokedOff.revokedAt).toBeTruthy();

    await app.execute(
      'kernel.org.set_app',
      { module: 'notes', enabled: true },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(
      (
        await http.request('/api/notes/wiki/view', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: openLink.token }),
        })
      ).status,
    ).toBe(404);

    // 3. Full 6-digit email OTP lifecycle + 5-attempt lockout + cookie & header session views.
    const guestEmail = `partner-${randomUUID().slice(0, 6)}@example.com`;
    const strangerEmail = `stranger-${randomUUID().slice(0, 6)}@example.com`;
    const otpLink = await app.execute<NotebookShareLinkCreated>(
      'notes.notebook_share_link.create',
      { notebookId: nb.notebookId, requireOtp: true, allowedEmails: [guestEmail], expiresInDays: 14 },
      { actor: asUser(owner), orgId },
    );

    const gateRes = await http.request('/api/notes/wiki/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: otpLink.token }),
    });
    expect(gateRes.status).toBe(200);
    const gateJson = (await gateRes.json()) as Record<string, unknown>;
    expect(gateJson).toMatchObject({ requiresEmailOtp: true });
    expect(gateJson.notebookName).toBeUndefined();

    // Unlisted email gets identical { sent: true } without queueing mail.
    const strangerReq = await http.request('/api/notes/wiki/otp/request', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: otpLink.token, email: strangerEmail }),
    });
    expect(strangerReq.status).toBe(200);
    expect(await strangerReq.json()).toEqual({ sent: true });
    const mailCountBefore = await admin((c) =>
      c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_kernel.mail_message WHERE org_id = $1 AND template_key = $2`,
        [orgId, NOTEBOOK_SHARE_OTP_MAIL_TEMPLATE],
      ),
    );
    expect(mailCountBefore.rows[0]?.n).toBe(0);

    // Listed email requests OTP -> render via worker -> 5 bad attempts lock OTP -> fresh OTP succeeds.
    const requestAndRenderCode = async (): Promise<string> => {
      const req = await http.request('/api/notes/wiki/otp/request', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: otpLink.token, email: guestEmail }),
      });
      expect(req.status).toBe(200);
      const mail = await admin((c) =>
        c.query<{ subject: string; payload: Record<string, unknown> }>(
          `SELECT subject, payload FROM ludy_kernel.mail_message
            WHERE org_id = $1 AND template_key = $2 ORDER BY created_at DESC LIMIT 1`,
          [orgId, NOTEBOOK_SHARE_OTP_MAIL_TEMPLATE],
        ),
      );
      const rendered = await notebookShareOtpMailTemplate.render({
        orgId,
        messageId: randomUUID(),
        publicUrl: 'https://localhost:8443',
        inboundAddress: null,
        subject: mail.rows[0]!.subject,
        payload: mail.rows[0]!.payload,
        brand: 'Ludy',
        execute: <T,>(cmd: string, input: unknown) => worker.execute<T>(cmd, input, { actor: SYSTEM, orgId }),
      });
      return /\b(\d{6})\b/.exec(rendered!.text)![1]!;
    };

    const firstCode = await requestAndRenderCode();
    const wrongCode = firstCode === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i += 1) {
      const bad = await http.request('/api/notes/wiki/otp/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: otpLink.token, email: guestEmail, code: wrongCode }),
      });
      expect(bad.status).toBe(401);
    }
    const lockedRes = await http.request('/api/notes/wiki/otp/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: otpLink.token, email: guestEmail, code: firstCode }),
    });
    expect(lockedRes.status).toBe(401);

    const freshCode = await requestAndRenderCode();
    const okVerify = await http.request('/api/notes/wiki/otp/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: otpLink.token, email: guestEmail, code: freshCode }),
    });
    expect(okVerify.status).toBe(200);
    const setCookie = okVerify.headers.get('set-cookie') ?? '';
    const cookiePair = setCookie.split(';')[0]!;
    const verified = (await okVerify.json()) as { verified: boolean; sessionToken: string };
    expect(verified.verified).toBe(true);
    expect(verified.sessionToken.startsWith('ws1.')).toBe(true);

    // View via session header AND via Cookie header both unlock the wiki pages.
    for (const headers of [
      { 'content-type': 'application/json', [NOTEBOOK_SHARE_SESSION_HEADER]: verified.sessionToken },
      { 'content-type': 'application/json', cookie: cookiePair },
    ]) {
      const unlocked = await http.request('/api/notes/wiki/view', {
        method: 'POST',
        headers,
        body: JSON.stringify({ token: otpLink.token }),
      });
      expect(unlocked.status).toBe(200);
      const body = (await unlocked.json()) as { requiresEmailOtp: boolean; pages: Array<{ id: string }> };
      expect(body.requiresEmailOtp).toBe(false);
      expect(body.pages).toHaveLength(3);
    }

    // 4. Nightly sweep prunes expired notebook_share_otp rows.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_notes.notebook_share_otp (org_id, share_link_id, email, email_hash, ip_hash, otp_sha256, expires_at, created_at)
         VALUES ($1, $2, 'stale-otp@example.com', $3, $4, $5, now() - interval '3 days', now() - interval '3 days')`,
        [orgId, otpLink.link.id, sha256Hex('stale-otp@example.com'), sha256Hex('127.0.0.1'), sha256Hex('654321')],
      ),
    );
    const swept = await sweepNoteShareOtpCleanup({ workerDb: createDb(workerPool), runtime: worker });
    expect(swept.deleted).toBeGreaterThanOrEqual(1);

    // 5. PDPL email erasure strips allowed_emails, revokes emptied link, and deletes notebook_share_otp rows.
    await app.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: guestEmail },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );
    const afterErase = await admin(async (c) => {
      const otps = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_notes.notebook_share_otp WHERE org_id = $1 AND email = $2`,
        [orgId, guestEmail],
      );
      const link = await c.query<{ allowed_emails: string[] | null; revoked_at: Date | null }>(
        `SELECT allowed_emails, revoked_at FROM ludy_notes.notebook_share_link WHERE id = $1`,
        [otpLink.link.id],
      );
      return { otps: otps.rows[0]?.n ?? -1, link: link.rows[0] };
    });
    expect(afterErase.otps).toBe(0);
    expect(afterErase.link?.allowed_emails).toBeNull();
    expect(afterErase.link?.revoked_at).not.toBeNull();
  });

  it('attaches and detaches Portal wikiGuide and scrubs wiki_notebook_id in org export when notebook flips to private', async () => {
    const { owner, orgId } = await seedOrg();

    const nb = await app.execute<NotebookWritten>(
      'notes.notebook.create',
      { name: 'Portal Client Guide', visibility: 'org' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const howWeWorkNote = await app.execute<NoteWritten>(
      'notes.note.create',
      { title: 'How We Work', body: 'Weekly updates every Friday.', visibility: 'org', notebookId: nb.notebookId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const proj = await app.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Website Redesign', visibility: 'org' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    const token = randomBytes(32).toString('base64url');
    const created = await app.execute<ProjectPortalLinkMutateResult>(
      'projects.portal.link.create',
      {
        projectId: proj.projectId,
        label: 'Client Portal',
        tokenHash: sha256Hex(token),
        wikiNotebookId: nb.notebookId,
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(created.link.wikiNotebookId).toBe(nb.notebookId);

    const http = buildHttp();
    const res1 = await http.request('/api/projects/portal/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    expect(res1.status).toBe(200);
    expect(((await res1.json()) as { wikiGuide: { notebookName: string } | null }).wikiGuide?.notebookName).toBe(
      'Portal Client Guide',
    );

    // Detach wikiNotebookId -> null -> wikiGuide disappears.
    const detached = await app.execute<ProjectPortalLinkMutateResult>(
      'projects.portal.link.update',
      { portalLinkId: created.link.id, wikiNotebookId: null },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(detached.link.wikiNotebookId).toBeNull();
    const res2 = await http.request('/api/projects/portal/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    expect(res2.status).toBe(200);
    expect(((await res2.json()) as { wikiGuide: unknown }).wikiGuide).toBeNull();

    // Re-attach, unshare note, and force a stale private wiki_notebook_id via replica mode ->
    // kernel.org.export.snapshot defense-in-depth scrubs wiki_notebook_id to null!
    await app.execute<ProjectPortalLinkMutateResult>(
      'projects.portal.link.update',
      { portalLinkId: created.link.id, wikiNotebookId: nb.notebookId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await app.execute(
      'notes.note.set_visibility',
      { noteId: howWeWorkNote.noteId, visibility: 'private' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_notes.notebook SET visibility = 'private' WHERE id = $1`, [nb.notebookId]);
      await c.query('COMMIT');
    });

    const exportedPortalLinks: Array<Record<string, unknown>> = [];
    await worker.stream(
      'kernel.org.export.snapshot',
      { table: 'projects.portal_link' },
      { actor: { type: 'system', component: 'org-export' }, orgId },
      async (raw) => {
        for (const line of (raw as { lines: string[] }).lines) {
          exportedPortalLinks.push(JSON.parse(line) as Record<string, unknown>);
        }
      },
    );
    const exportedLink = exportedPortalLinks.find((r) => r.id === created.link.id);
    expect(exportedLink).toBeTruthy();
    expect(exportedLink?.wiki_notebook_id).toBeNull();
  });

  it('runs Onboarding SOP Packs end-to-end: progress live flip, outdated detection, PDPL redaction, and cumulative org.purge', async () => {
    const { owner, alice, bob, orgId } = await seedOrg();

    const sop1 = await app.execute<NoteWritten>(
      'notes.note.create',
      { title: 'Security Policy SOP', body: 'Use MFA.', visibility: 'org', docKind: 'sop', sopStatus: 'active' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const sop2 = await app.execute<NoteWritten>(
      'notes.note.create',
      { title: 'Expense Policy SOP', body: 'Keep VAT receipts.', visibility: 'org', docKind: 'sop', sopStatus: 'active' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );

    const piiEmail = `hire-contact-${randomUUID().slice(0, 6)}@example.com`;
    const created = await app.execute<SopOnboardingPackWritten>(
      'notes.onboarding_pack.create',
      {
        title: `New Hire Pack (${piiEmail})`,
        description: `Contact ${piiEmail} for onboarding help.`,
        roleLabel: `Ops ${piiEmail}`,
        items: [
          { noteId: sop1.noteId, required: true },
          { noteId: sop2.noteId, required: false },
        ],
      },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const packId = created.pack.id;
    expect(created.pack.itemCount).toBe(2);
    expect(created.pack.requiredItemCount).toBe(1);

    // Update pack metadata cleanly.
    const updated = await app.execute<SopOnboardingPackWritten>(
      'notes.onboarding_pack.update',
      { packId, active: true },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(updated.pack.id).toBe(packId);

    // List packs.
    const packs = await app.query<SopOnboardingPackSummary[]>(
      'notes.onboarding_pack.list',
      {},
      { actor: asUser(alice), orgId },
    );
    expect(packs.map((p) => p.id)).toContain(packId);

    // Assign to alice and bob with a due date.
    const assigned = await app.execute<SopOnboardingPackAssigned>(
      'notes.onboarding_pack.assign',
      { packId, assigneeUserIds: [alice, bob], dueOn: '2027-07-01' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(assigned.assignments).toHaveLength(2);

    // Alice checks my_pending -> 1 required item pending, completed: false.
    const pending1 = await app.query<SopOnboardingMyPendingResult>(
      'notes.onboarding_pack.my_pending',
      {},
      { actor: asUser(alice), orgId },
    );
    expect(pending1.packs).toHaveLength(1);
    expect(pending1.packs[0]?.completed).toBe(false);
    expect(pending1.packs[0]?.pendingCount).toBe(2);

    // Alice acknowledges required sop1 -> pack immediately flips to completed: true!
    await app.execute<NoteSopAcknowledged>(
      'notes.sop.acknowledge',
      { noteId: sop1.noteId },
      { actor: asUser(alice), orgId, idempotencyKey: randomUUID() },
    );
    const pending2 = await app.query<SopOnboardingMyPendingResult>(
      'notes.onboarding_pack.my_pending',
      {},
      { actor: asUser(alice), orgId },
    );
    expect(pending2.packs[0]?.completed).toBe(true);
    expect(pending2.packs[0]?.requiredAcknowledgedCount).toBe(1);

    // Owner updates sop1 (bumps revision to 2) -> Alice's status flips to outdated and completed: false!
    await app.execute<NoteWritten>(
      'notes.note.update',
      { noteId: sop1.noteId, revision: sop1.revision, body: 'Use MFA + hardware key.' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const progress = await app.query<SopOnboardingPackProgress>(
      'notes.onboarding_pack.progress',
      { packId },
      { actor: asUser(owner), orgId },
    );
    const aliceProg = progress.assignees.find((a) => a.assigneeUserId === alice);
    expect(aliceProg?.completed).toBe(false);
    expect(aliceProg?.outdatedCount).toBe(1);
    expect(aliceProg?.items.find((i) => i.noteId === sop1.noteId)?.status).toBe('outdated');

    // Unassign bob cleanly.
    const unassigned = await app.execute<SopOnboardingPackUnassigned>(
      'notes.onboarding_pack.unassign',
      { packId, assigneeUserId: bob },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(unassigned.removed).toBe(true);

    // PDPL find + erase redacts sop_onboarding_pack.{title,description,role_label}.
    const found = await app.execute<PersonalDataResult>(
      'kernel.personal_data.find',
      { value: piiEmail },
      { actor: asUser(owner), orgId },
    );
    const matchedCols = new Set(found.matches.map((m) => m.column));
    expect(matchedCols.has('ludy_notes.sop_onboarding_pack.title')).toBe(true);
    expect(matchedCols.has('ludy_notes.sop_onboarding_pack.description')).toBe(true);
    expect(matchedCols.has('ludy_notes.sop_onboarding_pack.role_label')).toBe(true);

    await app.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: piiEmail },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );
    const packRowAfter = await admin((c) =>
      c.query<{ title: string; description: string | null; role_label: string | null }>(
        `SELECT title, description, role_label FROM ludy_notes.sop_onboarding_pack WHERE id = $1`,
        [packId],
      ),
    );
    expect(packRowAfter.rows[0]?.title).not.toContain(piiEmail);
    expect(packRowAfter.rows[0]?.description).not.toContain(piiEmail);
    expect(packRowAfter.rows[0]?.role_label).not.toContain(piiEmail);

    // Also test pack delete on a second pack.
    const pack2 = await app.execute<SopOnboardingPackWritten>(
      'notes.onboarding_pack.create',
      { title: 'Temp Pack', items: [{ noteId: sop2.noteId }] },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const deletedPack = await app.execute<SopOnboardingPackDeleted>(
      'notes.onboarding_pack.delete',
      { packId: pack2.pack.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(deletedPack).toEqual({ packId: pack2.pack.id, deleted: true });

    // Create a wiki share link + OTP row too so kernel.org.purge verifies all 5 new tables!
    const nb = await app.execute<NotebookWritten>(
      'notes.notebook.create',
      { name: 'Purge Wiki Nb', visibility: 'org' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const wikiLink = await app.execute<NotebookShareLinkCreated>(
      'notes.notebook_share_link.create',
      { notebookId: nb.notebookId, requireOtp: true },
      { actor: asUser(owner), orgId },
    );
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_notes.notebook_share_otp (org_id, share_link_id, email, email_hash, ip_hash, otp_sha256, expires_at)
         VALUES ($1, $2, 'purge@example.com', $3, $4, $5, now() + interval '10 minutes')`,
        [orgId, wikiLink.link.id, sha256Hex('purge@example.com'), sha256Hex('127.0.0.1'), sha256Hex('123456')],
      );
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query("UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1", [orgId]);
      await c.query('COMMIT');
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, now() - interval '40 days', 'user', $2, 'kernel.org.offboard', $3, 'ok', $5, '{}'::jsonb),
                ($1, now() - interval '31 days', 'system', NULL, 'kernel.org.export.record', $4, 'ok', $5, $6)`,
        [orgId, owner, randomUUID(), randomUUID(), '0'.repeat(64), JSON.stringify({ format: 'crove.org-export.v2', file_count: 1 })],
      );
    });

    const purged = await worker.execute<{ counts: { deleted: Record<string, number> } }>(
      'kernel.org.purge',
      { minDays: 30, reason: 'Owner closed org' },
      { actor: { type: 'system', component: 'operator' }, orgId },
    );
    expect(purged.counts.deleted['ludy_notes.notebook_share_otp']).toBe(1);
    expect(purged.counts.deleted['ludy_notes.notebook_share_link']).toBe(1);
    expect(purged.counts.deleted['ludy_notes.sop_onboarding_assignment']).toBe(1);
    expect(purged.counts.deleted['ludy_notes.sop_onboarding_pack_item']).toBe(2);
    expect(purged.counts.deleted['ludy_notes.sop_onboarding_pack']).toBe(1);
  });
});
