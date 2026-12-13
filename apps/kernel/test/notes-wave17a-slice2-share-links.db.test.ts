// SPDX-License-Identifier: AGPL-3.0-only
// Wave 17A Slice 2 (Refs #8344, Refs #8337): PostgreSQL 17 integration tests for Public Read-Only Share-to-Web
// Note Links (/-/note/:token) with expiry, revocation, auto-revoke on unshare/trash, optional 6-digit email OTP,
// anti-enumeration, app/entitlement gates, cross-org isolation, PDPL erasure, and nightly OTP cleanup.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  NOTE_SHARE_OTP_MAIL_TEMPLATE,
  NOTE_SHARE_SESSION_HEADER,
  NOTE_SHARE_TOKEN_PATTERN,
  type NoteShareLinkCreated,
  type NoteShareLinkItem,
  type NoteWritten,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type BlobStore } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { noteShareOtpMailTemplate } from '../src/note-share-otp-mail.ts';
import { sweepNoteShareOtpCleanup } from '../src/notes-worker.ts';
import { orgPurgeCommand } from '../src/org-purge.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SYSTEM = { type: 'system' as const, component: 'test.notes.share_links' };
const suite = ADMIN ? describe : describe.skip;

const sha256Hex = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

suite('Wave 17A Slice 2 (#8344, #8337): Public Read-Only Note Share Links on PG17', () => {
  const dbName = `ludy_test_notes_share_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let appDb: Db;
  let workerPool: pg.Pool;
  let app: Runtime;
  let unentitledApp: Runtime;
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

  const register = (db: Db, entitlements?: () => Promise<readonly string[]>) =>
    new Runtime(db, { manifests: TEST_MANIFESTS, ...(entitlements ? { entitlements } : {}) }).register({
      commands: [
        ...kernelCommands,
        ...notesCommands,
        orgPurgeCommand({ store: { deleteMany: async () => 0 } as unknown as BlobStore }),
      ],
      queries: [...kernelQueries({ inboundDomain: null }), ...notesQueries],
    });

  function buildHttp(targetRuntime: Runtime = app) {
    const config = loadConfig({
      DATABASE_URL: adminUrl,
      AUTH_JWT_SECRET: 'notes-share-test-jwt-secret-0123456789abcdef',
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
      noteShareLimits: {
        views: new RateLimiter({ perMinute: 1000 }),
        otpRequest: new RateLimiter({ perMinute: 1000 }),
        emailOtpRequest: new RateLimiter({ perMinute: 1000 }),
        otpVerify: new RateLimiter({ perMinute: 1000 }),
        emailOtpVerify: new RateLimiter({ perMinute: 1000 }),
      },
    });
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

  async function seedOrg() {
    const tag = randomUUID().slice(0, 8);
    const db = createDb(appPool);
    const person = (who: string) =>
      upsertIdentity(db, {
        issuer: 'test',
        subject: `${who}-${tag}`,
        email: `${who}-${tag}@noteshare.test`,
        name: `User ${who}`,
      });
    const owner = await person('owner');
    const member = await person('member');
    const outsider = await person('outsider');

    const { orgId } = await createOrg(app, asUser(owner), `Share Org ${tag}`);
    const { orgId: otherOrgId } = await createOrg(app, asUser(outsider), `Other Org ${tag}`);

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
        [orgId, member],
      );
    });

    const createNote = async (userId: string, visibility: 'private' | 'org', title: string, body: string) =>
      app.execute<NoteWritten>(
        'notes.note.create',
        { title, body, visibility, tags: ['handbook', 'public'] },
        { actor: asUser(userId), orgId, idempotencyKey: randomUUID() },
      );

    return { owner, member, outsider, orgId, otherOrgId, createNote };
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
    unentitledApp = register(appDb, async () => []);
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

  it('creates hashed capability links for shared org notes, refuses private/trashed notes, and serves sanitized read-only view', async () => {
    const { owner, member, orgId, otherOrgId, outsider, createNote } = await seedOrg();
    const priv = await createNote(owner, 'private', 'Secret diary', 'Do not leak');
    const shared = await createNote(owner, 'org', 'Company SOP', '# Onboarding\n\nWelcome to the team.');

    // Private note strictly refused.
    expect(
      await catchDomain(() =>
        app.execute('notes.share_link.create', { noteId: priv.noteId }, { actor: asUser(owner), orgId }),
      ),
    ).toMatchObject({ code: 'NOTE_SHARE_ORG_ONLY', status: 422 });

    // Non-author plain member cannot create a share link on another member's shared note.
    expect(
      await catchDomain(() =>
        app.execute('notes.share_link.create', { noteId: shared.noteId }, { actor: asUser(member), orgId }),
      ),
    ).toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Create share link on shared org note.
    const created = await app.execute<NoteShareLinkCreated>(
      'notes.share_link.create',
      { noteId: shared.noteId, expiresInDays: 30 },
      { actor: asUser(owner), orgId },
    );
    expect(NOTE_SHARE_TOKEN_PATTERN.test(created.token)).toBe(true);
    expect(created.link.active).toBe(true);
    expect(created.link.requireOtp).toBe(false);
    expect(created.link.expiresAt).toBeTruthy();

    // Only SHA-256 token_hash sits in DB, never plaintext token.
    const dbRow = await admin(async (c) => {
      const res = await c.query<{ token_hash: string }>(
        `SELECT token_hash FROM ludy_notes.note_share_link WHERE org_id = $1 AND id = $2`,
        [orgId, created.link.id],
      );
      return res.rows[0];
    });
    expect(dbRow?.token_hash).toBe(sha256Hex(created.token));
    expect(dbRow?.token_hash).not.toBe(created.token);

    // List never returns token or token_hash.
    const list = await app.query<NoteShareLinkItem[]>(
      'notes.share_link.list',
      { noteId: shared.noteId },
      { actor: asUser(owner), orgId },
    );
    expect(list).toHaveLength(1);
    expect(list[0]?.id).toBe(created.link.id);
    expect(JSON.stringify(list)).not.toContain(created.token);
    expect(JSON.stringify(list)).not.toContain(dbRow?.token_hash ?? '');

    // Cross-org cannot see or revoke org A's link.
    expect(
      await catchDomain(() =>
        app.execute('notes.share_link.revoke', { shareLinkId: created.link.id }, { actor: asUser(outsider), orgId: otherOrgId }),
      ),
    ).toMatchObject({ code: 'NOTE_SHARE_LINK_NOT_FOUND', status: 404 });

    // Public HTTP view returns sanitized note + security headers, zero internal IDs or author emails.
    const http = buildHttp();
    const res = await http.request('/api/notes/share/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: created.token }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      requiresEmailOtp: false,
      title: 'Company SOP',
      body: '# Onboarding\n\nWelcome to the team.',
      tags: ['handbook', 'public'],
    });
    expect(Object.keys(body).sort()).toEqual(['body', 'expiresAt', 'org', 'requiresEmailOtp', 'tags', 'title', 'updatedAt']);
    expect(JSON.stringify(body)).not.toContain(orgId);
    expect(JSON.stringify(body)).not.toContain(owner);
    expect(JSON.stringify(body)).not.toContain('@noteshare.test');

    // Query-string token is refused with 400.
    const qRes = await http.request(`/api/notes/share/view?token=${created.token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: created.token }),
    });
    expect(qRes.status).toBe(400);

    // Unentitled runtime returns opaque 404.
    const unentHttp = buildHttp(unentitledApp);
    const unentRes = await unentHttp.request('/api/notes/share/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: created.token }),
    });
    expect(unentRes.status).toBe(404);
  });

  it('auto-revokes active share links on unshare or trash, enforces expiry, and allows revoke while Notes is off', async () => {
    const { owner, orgId, createNote } = await seedOrg();
    const noteA = await createNote(owner, 'org', 'Unshare Test', 'Public text');
    const noteB = await createNote(owner, 'org', 'Trash Test', 'Trash text');
    const noteC = await createNote(owner, 'org', 'Expiry & AppOff Test', 'Live text');

    const linkA = await app.execute<NoteShareLinkCreated>(
      'notes.share_link.create',
      { noteId: noteA.noteId },
      { actor: asUser(owner), orgId },
    );
    const linkB = await app.execute<NoteShareLinkCreated>(
      'notes.share_link.create',
      { noteId: noteB.noteId },
      { actor: asUser(owner), orgId },
    );
    const linkC = await app.execute<NoteShareLinkCreated>(
      'notes.share_link.create',
      { noteId: noteC.noteId, expiresInDays: 7 },
      { actor: asUser(owner), orgId },
    );

    const http = buildHttp();
    const viewToken = (token: string) =>
      http.request('/api/notes/share/view', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token }),
      });

    // Unshare noteA -> trigger auto-revokes linkA -> opaque 404.
    await app.execute(
      'notes.note.set_visibility',
      { noteId: noteA.noteId, visibility: 'private' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect((await viewToken(linkA.token)).status).toBe(404);
    const revokedA = await admin((c) =>
      c.query<{ revoked_at: Date | null }>(`SELECT revoked_at FROM ludy_notes.note_share_link WHERE id = $1`, [linkA.link.id]),
    );
    expect(revokedA.rows[0]?.revoked_at).not.toBeNull();

    // Trash noteB -> trigger auto-revokes linkB -> opaque 404.
    await app.execute(
      'notes.note.delete',
      { noteId: noteB.noteId },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect((await viewToken(linkB.token)).status).toBe(404);

    // Turn Notes off -> view returns opaque 404, AND notes.share_link.revoke still runs (runsWhenOff)!
    await app.execute(
      'kernel.org.set_app',
      { module: 'notes', enabled: false },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect((await viewToken(linkC.token)).status).toBe(404);
    const revokedOff = await app.execute<{ id: string; revokedAt: string }>(
      'notes.share_link.revoke',
      { shareLinkId: linkC.link.id },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(revokedOff.id).toBe(linkC.link.id);
    expect(revokedOff.revokedAt).toBeTruthy();

    // Re-enable Notes: linkC stays revoked (404), and a new link forced expired in DB also returns 404.
    await app.execute(
      'kernel.org.set_app',
      { module: 'notes', enabled: true },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    expect((await viewToken(linkC.token)).status).toBe(404);

    const linkExp = await app.execute<NoteShareLinkCreated>(
      'notes.share_link.create',
      { noteId: noteC.noteId, expiresInDays: 1 },
      { actor: asUser(owner), orgId },
    );
    await admin((c) =>
      c.query(`UPDATE ludy_notes.note_share_link SET expires_at = now() - interval '1 minute' WHERE id = $1`, [linkExp.link.id]),
    );
    expect((await viewToken(linkExp.token)).status).toBe(404);
  });

  it('enforces 6-digit email OTP gate, 5-attempt lockout, PDPL erasure, and nightly OTP cleanup', async () => {
    const { owner, orgId, createNote } = await seedOrg();
    const note = await createNote(owner, 'org', 'Confidential Spec', 'OTP-protected Markdown body.');
    const allowedEmail = `partner-${randomUUID().slice(0, 6)}@client.test`;
    const unlistedEmail = `stranger-${randomUUID().slice(0, 6)}@client.test`;

    const created = await app.execute<NoteShareLinkCreated>(
      'notes.share_link.create',
      { noteId: note.noteId, requireOtp: true, allowedEmails: [allowedEmail], expiresInDays: 14 },
      { actor: asUser(owner), orgId },
    );
    expect(created.link.requireOtp).toBe(true);
    expect(created.link.allowedEmails).toEqual([allowedEmail]);

    // ludy_app has zero direct SELECT access on MACHINERY table ludy_notes.note_share_otp.
    await expect(appPool.query('SELECT count(*) FROM ludy_notes.note_share_otp')).rejects.toThrow();

    const http = buildHttp();

    // 1. Viewing without OTP session returns { requiresEmailOtp: true } with zero note content.
    const gateRes = await http.request('/api/notes/share/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: created.token }),
    });
    expect(gateRes.status).toBe(200);
    const gateJson = (await gateRes.json()) as Record<string, unknown>;
    expect(gateJson.requiresEmailOtp).toBe(true);
    expect(gateJson.title).toBeUndefined();
    expect(gateJson.body).toBeUndefined();

    // 2. Unlisted email gets identical { sent: true } without inserting OTP or queueing mail (anti-enumeration).
    const unlistedReq = await http.request('/api/notes/share/otp/request', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: created.token, email: unlistedEmail }),
    });
    expect(unlistedReq.status).toBe(200);
    expect(await unlistedReq.json()).toEqual({ sent: true });
    const unlistedMailCount = await admin((c) =>
      c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_kernel.mail_message WHERE org_id = $1 AND template_key = $2`,
        [orgId, NOTE_SHARE_OTP_MAIL_TEMPLATE],
      ),
    );
    expect(unlistedMailCount.rows[0]?.n).toBe(0);

    // 3. Allowed email requests OTP -> queues mail_message -> worker renders template & mints 6-digit code.
    const listedReq = await http.request('/api/notes/share/otp/request', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: created.token, email: allowedEmail }),
    });
    expect(listedReq.status).toBe(200);
    expect(await listedReq.json()).toEqual({ sent: true });

    const queuedMail = await admin((c) =>
      c.query<{ subject: string; payload: Record<string, unknown> }>(
        `SELECT subject, payload FROM ludy_kernel.mail_message
          WHERE org_id = $1 AND template_key = $2 ORDER BY created_at DESC LIMIT 1`,
        [orgId, NOTE_SHARE_OTP_MAIL_TEMPLATE],
      ),
    );
    expect(queuedMail.rows[0]).toBeTruthy();

    const rendered = await noteShareOtpMailTemplate.render({
      orgId,
      messageId: randomUUID(),
      publicUrl: 'https://app.ludy.test',
      inboundAddress: null,
      subject: queuedMail.rows[0]!.subject,
      payload: queuedMail.rows[0]!.payload,
      brand: 'Ludy',
      execute: <T,>(cmd: string, input: unknown) => worker.execute<T>(cmd, input, { actor: SYSTEM, orgId }),
    });
    expect(rendered).toBeTruthy();
    const codeMatch = /\b(\d{6})\b/.exec(rendered!.text);
    expect(codeMatch).toBeTruthy();
    const realCode = codeMatch![1]!;
    const wrongCode = realCode === '000000' ? '111111' : '000000';

    // 4. Wrong code fails with 401 and locks after 5 attempts.
    for (let i = 0; i < 5; i += 1) {
      const bad = await http.request('/api/notes/share/otp/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: created.token, email: allowedEmail, code: wrongCode }),
      });
      expect(bad.status).toBe(401);
      expect(await bad.json()).toEqual({ verified: false, reason: 'invalid' });
    }
    // Even the real code now fails because the OTP was locked at 5 attempts.
    const lockedVerify = await http.request('/api/notes/share/otp/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: created.token, email: allowedEmail, code: realCode }),
    });
    expect(lockedVerify.status).toBe(401);

    // 5. Request fresh OTP, render via worker, verify, and open the note with the signed session header.
    const freshReq = await http.request('/api/notes/share/otp/request', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: created.token, email: allowedEmail }),
    });
    expect(freshReq.status).toBe(200);
    const freshMail = await admin((c) =>
      c.query<{ subject: string; payload: Record<string, unknown> }>(
        `SELECT subject, payload FROM ludy_kernel.mail_message
          WHERE org_id = $1 AND template_key = $2 ORDER BY created_at DESC LIMIT 1`,
        [orgId, NOTE_SHARE_OTP_MAIL_TEMPLATE],
      ),
    );
    const freshRendered = await noteShareOtpMailTemplate.render({
      orgId,
      messageId: randomUUID(),
      publicUrl: 'https://app.ludy.test',
      inboundAddress: null,
      subject: freshMail.rows[0]!.subject,
      payload: freshMail.rows[0]!.payload,
      brand: 'Ludy',
      execute: <T,>(cmd: string, input: unknown) => worker.execute<T>(cmd, input, { actor: SYSTEM, orgId }),
    });
    const freshCode = /\b(\d{6})\b/.exec(freshRendered!.text)![1]!;

    const okVerify = await http.request('/api/notes/share/otp/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: created.token, email: allowedEmail, code: freshCode }),
    });
    expect(okVerify.status).toBe(200);
    expect(okVerify.headers.get('set-cookie')).toContain('ludy_note_share_session=');
    const verifiedBody = (await okVerify.json()) as { verified: boolean; sessionToken: string };
    expect(verifiedBody.verified).toBe(true);
    const tokenParts = verifiedBody.sessionToken.split('.');
    expect(tokenParts).toHaveLength(3);
    const decodedSessionRaw = Buffer.from(tokenParts[1]!, 'base64url').toString('utf8');
    const decodedSession = JSON.parse(decodedSessionRaw) as Record<string, unknown>;
    expect(Object.keys(decodedSession).sort()).toEqual(['emailHash', 'exp', 'iat', 'tokenHash']);
    expect(decodedSessionRaw).not.toContain(orgId);
    expect(decodedSessionRaw).not.toContain(created.link.id);

    const openRes = await http.request('/api/notes/share/view', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [NOTE_SHARE_SESSION_HEADER]: verifiedBody.sessionToken,
      },
      body: JSON.stringify({ token: created.token }),
    });
    expect(openRes.status).toBe(200);
    expect(await openRes.json()).toMatchObject({
      requiresEmailOtp: false,
      title: 'Confidential Spec',
      body: 'OTP-protected Markdown body.',
    });

    // 6. PDPL erasure removes note_share_otp rows AND strips allowed_emails + revokes link when allowlist empties.
    await app.execute(
      'kernel.personal_data.erase',
      { value: allowedEmail },
      { actor: asMfa(owner), orgId, idempotencyKey: randomUUID() },
    );
    const afterErase = await admin(async (c) => {
      const otps = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_notes.note_share_otp WHERE org_id = $1`,
        [orgId],
      );
      const link = await c.query<{ allowed_emails: string[] | null; revoked_at: Date | null }>(
        `SELECT allowed_emails, revoked_at FROM ludy_notes.note_share_link WHERE id = $1`,
        [created.link.id],
      );
      return { otps: otps.rows[0]?.n ?? 0, link: link.rows[0] };
    });
    expect(afterErase.otps).toBe(0);
    expect(afterErase.link?.allowed_emails).toBeNull();
    expect(afterErase.link?.revoked_at).not.toBeNull();

    // 7. Nightly OTP sweep prunes expired/invalidated rows.
    const link2 = await app.execute<NoteShareLinkCreated>(
      'notes.share_link.create',
      { noteId: note.noteId, requireOtp: true },
      { actor: asUser(owner), orgId },
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_notes.note_share_otp (org_id, share_link_id, email, email_hash, ip_hash, otp_sha256, expires_at, created_at)
         VALUES ($1, $2, 'old@client.test', $3, $4, $5, now() - interval '3 days', now() - interval '3 days')`,
        [orgId, link2.link.id, sha256Hex('old@client.test'), sha256Hex('127.0.0.1'), sha256Hex('123456')],
      ),
    );
    const swept = await sweepNoteShareOtpCleanup({ workerDb: createDb(workerPool), runtime: worker });
    expect(swept.deleted).toBeGreaterThanOrEqual(1);
  });
});
