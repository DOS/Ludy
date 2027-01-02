// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests on real PostgreSQL 17 + LocalDiskStore for avatar storage reclamation (#13919):
// - Replacing or clearing a user's avatar deletes the superseded unreferenced user_avatar row from
//   ludy_kernel.file so active storage quota drops immediately and sweepOrgOrphanBlobs removes the
//   unreferenced org/<org_id>/<sha256> blob after ORG_ORPHAN_MAX_AGE_HOURS.
// - Re-uploading the exact same avatar bytes keeps the active row and blob intact.
// - Re-uploading previously cleared avatar bytes re-inserts the row and serves cleanly.
// - Identical avatar bytes in another org stay untouched (tenant isolation).
// - Superseded rows still referenced by another tenant_member, under retention hold (held_until),
//   or linked to ludy_kernel.extraction are kept intact and audited with previous_file_reclaimed: false.
// - Self-only authorization remains enforced (cross-user clear rejected without reclaiming owner's file).
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import {
  BlobNotFoundError,
  LocalDiskStore,
  Runtime,
} from '@ludy/kernel-runtime';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { ORG_ORPHAN_MAX_AGE_HOURS, sweepOrgOrphanBlobs } from '../src/retention.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';
import { enterUser } from './context-token.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const JWT_SECRET = 'test-only-jwt-secret-for-avatar-reclaim-13919-0123456789';
const ISSUER = 'ludy-auth';
const silent = { log: () => {}, error: () => {} };

const suite = ADMIN ? describe : describe.skip;

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let j = 0; j < 8; j += 1) {
      crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData), 0);
  return Buffer.concat([len, typeAndData, crc]);
}

function makeSolidPng(r: number, g: number, b: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rawScanline = Buffer.from([0, r, g, b]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(rawScanline)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const PNG_A = makeSolidPng(10, 20, 30);
const PNG_B = makeSolidPng(200, 120, 40);
const PNG_C = makeSolidPng(55, 180, 90);
const PNG_D = makeSolidPng(140, 40, 210);
const PNG_E = makeSolidPng(80, 80, 200);
const PNG_F = makeSolidPng(220, 40, 110);
const PNG_G = makeSolidPng(30, 160, 210);
const PNG_H = makeSolidPng(190, 190, 30);
const PNG_I = makeSolidPng(120, 60, 160);
const PNG_J = makeSolidPng(15, 95, 45);

interface Account {
  subject: string;
  email: string;
  session: string;
  userId: string;
}

suite('user avatar storage reclamation on PostgreSQL (#13919)', () => {
  const dbName = `ludy_test_avatar_reclaim_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let rootDir = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let workerDb: Db;
  let runtime: Runtime;
  let store: LocalDiskStore;
  let app: ReturnType<typeof createHttpApp>;

  const makeAccount = (name: string): Account => ({
    subject: randomUUID(),
    email: `${name}-${randomUUID().slice(0, 8)}@avatar-reclaim.test`,
    session: randomUUID(),
    userId: '',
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

  async function tokenFor(who: Account, options: { mfa?: boolean } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const mfa = options.mfa ? { aal: 'aal2', amr: [{ method: 'totp', timestamp: now }] } : {};
    return new SignJWT({
      role: 'authenticated',
      email: who.email,
      session_id: who.session,
      aal: 'aal1',
      is_anonymous: false,
      ...mfa,
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(JWT_SECRET));
  }

  async function rpc(path: string, token: string, input: unknown, org: string | null) {
    const response = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(org ? { 'x-ludy-org': org } : {}),
      },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json().catch(() => null)) as
      | ({ json?: Record<string, unknown> } & Record<string, unknown>)
      | null;
    return {
      status: response.status,
      body: (body && 'json' in body ? body.json : body) as Record<string, any> | null,
    };
  }

  async function signIn(name: string): Promise<Account> {
    const who = makeAccount(name);
    const me = await rpc('me/get', await tokenFor(who), undefined, null);
    expect(me.status).toBe(200);
    who.userId = String(me.body?.userId);
    return who;
  }

  async function createOrgWith(owner: Account, members: Array<[Account, 'admin' | 'member' | 'viewer']>) {
    const created = await rpc(
      'org/create',
      await tokenFor(owner),
      { name: `Org ${randomUUID().slice(0, 6)}`, idempotencyKey: randomUUID() },
      null,
    );
    expect(created.status).toBe(200);
    const slug = String(created.body?.slug);
    const orgId = String(created.body?.orgId);
    const ownerToken = await tokenFor(owner, { mfa: true });
    for (const [who, role] of members) {
      const invited = await rpc('org/invite', ownerToken, { email: who.email, role }, slug);
      expect(invited.status).toBe(200);
      const token = String(invited.body?.acceptPath).split('#')[1];
      expect(await rpc('invites/accept', await tokenFor(who), { token }, null)).toMatchObject({
        status: 200,
        body: { slug },
      });
    }
    return { slug, orgId };
  }

  async function uploadAvatar(who: Account, slug: string, bytes: Uint8Array, filename: string) {
    const form = new FormData();
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    form.append('file', new File([copy], filename, { type: 'image/png' }));
    const res = await app.request('/api/me/avatar', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await tokenFor(who)}`,
        'x-ludy-org': slug,
      },
      body: form,
    });
    const body = (await res.json().catch(() => null)) as Record<string, any> | null;
    return { status: res.status, body };
  }

  async function clearAvatar(who: Account, slug: string) {
    const res = await app.request('/api/me/avatar', {
      method: 'DELETE',
      headers: {
        authorization: `Bearer ${await tokenFor(who)}`,
        'x-ludy-org': slug,
      },
    });
    const body = (await res.json().catch(() => null)) as Record<string, any> | null;
    return { status: res.status, body };
  }

  async function fileRow(orgId: string, fileId: string) {
    return admin(async (c) => {
      const { rows } = await c.query<{ id: string; storage_key: string; size_bytes: string }>(
        'SELECT id, storage_key, size_bytes::text FROM ludy_kernel.file WHERE org_id = $1 AND id = $2',
        [orgId, fileId],
      );
      return rows[0] ?? null;
    });
  }

  async function activeOrgBytes(orgId: string): Promise<bigint> {
    return admin(async (c) => {
      const { rows } = await c.query<{ total: string }>(
        'SELECT COALESCE(SUM(size_bytes), 0)::text AS total FROM ludy_kernel.file WHERE org_id = $1 AND original_deleted_at IS NULL',
        [orgId],
      );
      return BigInt(rows[0]?.total ?? '0');
    });
  }

  async function latestAvatarAudit(orgId: string, command: string) {
    return admin(async (c) => {
      const { rows } = await c.query<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = $2 AND outcome = 'ok'
          ORDER BY occurred_at DESC, id DESC
          LIMIT 1`,
        [orgId, command],
      );
      return rows[0]?.detail ?? null;
    });
  }

  async function blobExists(key: string): Promise<boolean> {
    try {
      await store.get(key);
      return true;
    } catch (error) {
      if (error instanceof BlobNotFoundError) return false;
      throw error;
    }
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = username;
      url.password = password;
      return url.toString();
    };
    const appUrl = login('ludy_app', 'test-app-pw');
    const workerUrl = login('ludy_worker', 'test-worker-pw');

    appPool = createPool({ connectionString: appUrl, max: 6 });
    workerPool = createPool({ connectionString: workerUrl, max: 4 });
    appDb = createDb(appPool);
    workerDb = createDb(workerPool);

    rootDir = await mkdtemp(join(tmpdir(), 'ludy-avatar-reclaim-'));
    store = new LocalDiskStore(rootDir);

    const config = loadConfig({
      DATABASE_URL: appUrl,
      AUTH_JWT_SECRET: JWT_SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    runtime = new Runtime(appDb, {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: null })],
    });
    app = createHttpApp({
      config,
      runtime,
      store,
      authenticate: createAuthenticator(config, appDb),
      pool: appPool,
      aiEnabled: false,
    });
  });

  afterAll(async () => {
    await appPool?.end().catch(() => undefined);
    await workerPool?.end().catch(() => undefined);
    if (rootDir) await rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await root.end();
    }
  });

  it('reclaims superseded avatar rows and orphan blobs on replace, same-bytes re-upload, and clear while isolating other orgs', async () => {
    const ownerA = await signIn('owner-a');
    const ownerB = await signIn('owner-b');
    const orgA = await createOrgWith(ownerA, []);
    const orgB = await createOrgWith(ownerB, []);

    // Upload the exact same bytes (PNG_A) in both Org A and Org B.
    const upA1 = await uploadAvatar(ownerA, orgA.slug, PNG_A, 'a1.png');
    expect(upA1.status).toBe(200);
    const fileA1Id = String(upA1.body?.avatarFileId);
    const rowA1 = await fileRow(orgA.orgId, fileA1Id);
    expect(rowA1).not.toBeNull();
    const bytesA1 = BigInt(rowA1!.size_bytes);
    expect(await activeOrgBytes(orgA.orgId)).toBe(bytesA1);

    const upB1 = await uploadAvatar(ownerB, orgB.slug, PNG_A, 'b1.png');
    expect(upB1.status).toBe(200);
    const fileB1Id = String(upB1.body?.avatarFileId);
    const rowB1 = await fileRow(orgB.orgId, fileB1Id);
    expect(rowB1).not.toBeNull();

    // Re-uploading the exact same bytes keeps the active row intact.
    const upA1Again = await uploadAvatar(ownerA, orgA.slug, PNG_A, 'a1-again.png');
    expect(upA1Again.status).toBe(200);
    expect(upA1Again.body?.avatarFileId).toBe(fileA1Id);
    expect(await fileRow(orgA.orgId, fileA1Id)).not.toBeNull();

    // Replacing Org A's avatar with PNG_B deletes fileA1 and frees its quota immediately.
    const upA2 = await uploadAvatar(ownerA, orgA.slug, PNG_B, 'a2.png');
    expect(upA2.status).toBe(200);
    const fileA2Id = String(upA2.body?.avatarFileId);
    expect(fileA2Id).not.toBe(fileA1Id);
    const rowA2 = await fileRow(orgA.orgId, fileA2Id);
    expect(rowA2).not.toBeNull();
    expect(await fileRow(orgA.orgId, fileA1Id)).toBeNull();
    expect(await activeOrgBytes(orgA.orgId)).toBe(BigInt(rowA2!.size_bytes));
    expect(await latestAvatarAudit(orgA.orgId, 'kernel.member.avatar.set')).toMatchObject({
      target_user: ownerA.userId,
      previous_file_id: fileA1Id,
      file_id: fileA2Id,
      previous_file_reclaimed: true,
    });

    // Org B's identical content-addressed row and blob remain untouched.
    expect(await fileRow(orgB.orgId, fileB1Id)).not.toBeNull();
    expect(await blobExists(rowB1!.storage_key)).toBe(true);

    // Aging both blobs past ORG_ORPHAN_MAX_AGE_HOURS sweeps only the unreferenced Org A blob.
    const pastGrace = new Date(Date.now() - (ORG_ORPHAN_MAX_AGE_HOURS + 2) * 3_600_000);
    await utimes(join(rootDir, rowA1!.storage_key), pastGrace, pastGrace);
    await utimes(join(rootDir, rowA2!.storage_key), pastGrace, pastGrace);
    await utimes(join(rootDir, rowB1!.storage_key), pastGrace, pastGrace);
    await sweepOrgOrphanBlobs(store, workerDb, new Date(), silent);

    expect(await blobExists(rowA1!.storage_key)).toBe(false);
    expect(await blobExists(rowA2!.storage_key)).toBe(true);
    expect(await blobExists(rowB1!.storage_key)).toBe(true);

    // Clearing Org A's avatar deletes fileA2, zeroes active storage bytes, and lets sweep remove its blob.
    const cleared = await clearAvatar(ownerA, orgA.slug);
    expect(cleared.status).toBe(200);
    expect(await fileRow(orgA.orgId, fileA2Id)).toBeNull();
    expect(await activeOrgBytes(orgA.orgId)).toBe(0n);
    expect(await latestAvatarAudit(orgA.orgId, 'kernel.member.avatar.clear')).toMatchObject({
      target_user: ownerA.userId,
      previous_file_id: fileA2Id,
      changed: true,
      previous_file_reclaimed: true,
    });

    await utimes(join(rootDir, rowA2!.storage_key), pastGrace, pastGrace);
    await sweepOrgOrphanBlobs(store, workerDb, new Date(), silent);
    expect(await blobExists(rowA2!.storage_key)).toBe(false);
    expect(await blobExists(rowB1!.storage_key)).toBe(true);

    // Re-uploading the previously cleared PNG_A succeeds cleanly and restores active serving.
    const reup = await uploadAvatar(ownerA, orgA.slug, PNG_A, 'a1-reup.png');
    expect(reup.status).toBe(200);
    const reupId = String(reup.body?.avatarFileId);
    expect(await fileRow(orgA.orgId, reupId)).not.toBeNull();
    const readBack = await app.request(`/api/org/members/${ownerA.userId}/avatar`, {
      headers: {
        authorization: `Bearer ${await tokenFor(ownerA)}`,
        'x-ludy-org': orgA.slug,
      },
    });
    expect(readBack.status).toBe(200);
  });

  it('preserves superseded avatar files still referenced by another member, retention hold, or extraction, and enforces self-only auth', async () => {
    const owner = await signIn('guard-owner');
    const member = await signIn('guard-member');
    const org = await createOrgWith(owner, [[member, 'member']]);

    // 1. Cross-user clear attempt fails and leaves owner's avatar row intact.
    const upOwner = await uploadAvatar(owner, org.slug, PNG_C, 'owner-c.png');
    expect(upOwner.status).toBe(200);
    const ownerFileId = String(upOwner.body?.avatarFileId);
    await expect(
      runtime.execute(
        'kernel.member.avatar.clear',
        { userId: owner.userId } as Record<string, unknown>,
        {
          actor: {
            type: 'user',
            userId: member.userId,
            sessionId: member.session,
            aal: 'aal1',
            mfaAt: null,
          },
          orgId: org.orgId,
        },
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
    expect(await fileRow(org.orgId, ownerFileId)).not.toBeNull();

    // Valid empty clear call by member only affects member's own avatar and leaves owner's intact.
    const memberClear = await clearAvatar(member, org.slug);
    expect(memberClear.status).toBe(200);
    expect(memberClear.body).toEqual({ userId: member.userId, avatarFileId: null });
    expect(await fileRow(org.orgId, ownerFileId)).not.toBeNull();

    // 2. If another tenant_member row references the same avatar file, owner's replace keeps it intact.
    await admin(async (c) => {
      await c.query('ALTER TABLE ludy_kernel.tenant_member DISABLE TRIGGER tenant_member_avatar_guard');
      try {
        await c.query(
          'UPDATE ludy_kernel.tenant_member SET avatar_file_id = $1 WHERE org_id = $2 AND user_id = $3',
          [ownerFileId, org.orgId, member.userId],
        );
      } finally {
        await c.query('ALTER TABLE ludy_kernel.tenant_member ENABLE ALWAYS TRIGGER tenant_member_avatar_guard');
      }
    });

    const upOwnerNext = await uploadAvatar(owner, org.slug, PNG_D, 'owner-d.png');
    expect(upOwnerNext.status).toBe(200);
    const ownerNextFileId = String(upOwnerNext.body?.avatarFileId);
    expect(await fileRow(org.orgId, ownerFileId)).not.toBeNull();
    expect(await latestAvatarAudit(org.orgId, 'kernel.member.avatar.set')).toMatchObject({
      target_user: owner.userId,
      previous_file_id: ownerFileId,
      file_id: ownerNextFileId,
      previous_file_reclaimed: false,
    });

    // Member still reads the shared avatar cleanly.
    const sharedRes = await app.request(`/api/org/members/${member.userId}/avatar`, {
      headers: {
        authorization: `Bearer ${await tokenFor(owner)}`,
        'x-ludy-org': org.slug,
      },
    });
    expect(sharedRes.status).toBe(200);

    // 3. Retention-held avatar file is not deleted on clear.
    await admin(async (c) => {
      await c.query('ALTER TABLE ludy_kernel.file DISABLE TRIGGER file_guard');
      try {
        await c.query(
          `UPDATE ludy_kernel.file SET held_until = pg_catalog.now() + interval '30 days'
            WHERE org_id = $1 AND id = $2`,
          [org.orgId, ownerNextFileId],
        );
      } finally {
        await c.query('ALTER TABLE ludy_kernel.file ENABLE TRIGGER file_guard');
      }
    });

    const clearedHeld = await clearAvatar(owner, org.slug);
    expect(clearedHeld.status).toBe(200);
    expect(await fileRow(org.orgId, ownerNextFileId)).not.toBeNull();
    expect(await latestAvatarAudit(org.orgId, 'kernel.member.avatar.clear')).toMatchObject({
      target_user: owner.userId,
      previous_file_id: ownerNextFileId,
      changed: true,
      previous_file_reclaimed: false,
    });

    // 4. Avatar file referenced by an extraction row is not deleted on clear (defense-in-depth).
    // Note: version is assigned by extraction_assign_version trigger.
    const upOwnerExtract = await uploadAvatar(owner, org.slug, PNG_E, 'owner-e.png');
    expect(upOwnerExtract.status).toBe(200);
    const ownerExtractFileId = String(upOwnerExtract.body?.avatarFileId);
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.extraction (org_id, file_id, version, method, status, result, checks)
         VALUES ($1, $2, 1, 'image_ai', 'done', '{}'::jsonb, '[]'::jsonb)`,
        [org.orgId, ownerExtractFileId],
      );
    });

    const clearedExtract = await clearAvatar(owner, org.slug);
    expect(clearedExtract.status).toBe(200);
    expect(await fileRow(org.orgId, ownerExtractFileId)).not.toBeNull();
    expect(await latestAvatarAudit(org.orgId, 'kernel.member.avatar.clear')).toMatchObject({
      target_user: owner.userId,
      previous_file_id: ownerExtractFileId,
      changed: true,
      previous_file_reclaimed: false,
    });
  });

  it('preserves legacy note and to-do links (including private items and viewer-hidden shared notes) on avatar replace/clear (#14406)', async () => {
    const owner = await signIn('legacy-link-owner');
    const viewer = await signIn('legacy-link-viewer');
    const org = await createOrgWith(owner, [[viewer, 'viewer']]);

    async function seedNoteLink(authorId: string, visibility: 'private' | 'org', fileId: string): Promise<string> {
      return admin(async (c) => {
        const noteRes = await c.query<{ id: string }>(
          `INSERT INTO ludy_notes.note (org_id, author_user_id, visibility, title)
           VALUES ($1, $2, $3, 'Legacy note')
           RETURNING id`,
          [org.orgId, authorId, visibility],
        );
        const noteId = noteRes.rows[0]!.id;
        const linkRes = await c.query<{ id: string }>(
          `INSERT INTO ludy_notes.link (org_id, note_id, target_type, target_id, file_id, created_by)
           VALUES ($1, $2, 'kernel.file', $3, $3, $4)
           RETURNING id`,
          [org.orgId, noteId, fileId, authorId],
        );
        return linkRes.rows[0]!.id;
      });
    }

    async function seedTodoLink(ownerId: string, fileId: string): Promise<string> {
      return admin(async (c) => {
        const todoRes = await c.query<{ id: string }>(
          `INSERT INTO ludy_notes.todo (org_id, owner_user_id, title, sort_key)
           VALUES ($1, $2, 'Legacy todo', 'a0')
           RETURNING id`,
          [org.orgId, ownerId],
        );
        const todoId = todoRes.rows[0]!.id;
        const linkRes = await c.query<{ id: string }>(
          `INSERT INTO ludy_notes.link (org_id, todo_id, target_type, target_id, file_id, created_by)
           VALUES ($1, $2, 'kernel.file', $3, $3, $4)
           RETURNING id`,
          [org.orgId, todoId, fileId, ownerId],
        );
        return linkRes.rows[0]!.id;
      });
    }

    async function linkExists(linkId: string): Promise<boolean> {
      return admin(async (c) => {
        const { rowCount } = await c.query(
          'SELECT 1 FROM ludy_notes.link WHERE org_id = $1 AND id = $2',
          [org.orgId, linkId],
        );
        return (rowCount ?? 0) > 0;
      });
    }

    // 1. Viewer replaces avatar linked from owner's private note (invisible under RLS): file & link preserved.
    const v1 = await uploadAvatar(viewer, org.slug, PNG_F, 'v1.png');
    expect(v1.status).toBe(200);
    const v1FileId = String(v1.body?.avatarFileId);
    const privateNoteLinkId = await seedNoteLink(owner.userId, 'private', v1FileId);

    const v2 = await uploadAvatar(viewer, org.slug, PNG_G, 'v2.png');
    expect(v2.status).toBe(200);
    const v2FileId = String(v2.body?.avatarFileId);
    expect(await fileRow(org.orgId, v1FileId)).not.toBeNull();
    expect(await linkExists(privateNoteLinkId)).toBe(true);
    expect(await latestAvatarAudit(org.orgId, 'kernel.member.avatar.set')).toMatchObject({
      target_user: viewer.userId,
      previous_file_id: v1FileId,
      file_id: v2FileId,
      previous_file_reclaimed: false,
    });

    // 2. Viewer replaces avatar linked from owner's private to-do (invisible under RLS): file & link preserved.
    const privateTodoLinkId = await seedTodoLink(owner.userId, v2FileId);
    const v3 = await uploadAvatar(viewer, org.slug, PNG_H, 'v3.png');
    expect(v3.status).toBe(200);
    const v3FileId = String(v3.body?.avatarFileId);
    expect(await fileRow(org.orgId, v2FileId)).not.toBeNull();
    expect(await linkExists(privateTodoLinkId)).toBe(true);
    expect(await latestAvatarAudit(org.orgId, 'kernel.member.avatar.set')).toMatchObject({
      target_user: viewer.userId,
      previous_file_id: v2FileId,
      file_id: v3FileId,
      previous_file_reclaimed: false,
    });

    // 3. Viewer clears avatar linked from a shared org note (also invisible to viewers under note_read): preserved.
    const sharedNoteLinkId = await seedNoteLink(owner.userId, 'org', v3FileId);
    const vClearLinked = await clearAvatar(viewer, org.slug);
    expect(vClearLinked.status).toBe(200);
    expect(await fileRow(org.orgId, v3FileId)).not.toBeNull();
    expect(await linkExists(sharedNoteLinkId)).toBe(true);
    expect(await latestAvatarAudit(org.orgId, 'kernel.member.avatar.clear')).toMatchObject({
      target_user: viewer.userId,
      previous_file_id: v3FileId,
      changed: true,
      previous_file_reclaimed: false,
    });

    // 4. Unlinked avatar uploaded and cleared by the same viewer is still reclaimed normally.
    const vUnlinked = await uploadAvatar(viewer, org.slug, PNG_I, 'v-unlinked.png');
    expect(vUnlinked.status).toBe(200);
    const vUnlinkedFileId = String(vUnlinked.body?.avatarFileId);
    const vClearUnlinked = await clearAvatar(viewer, org.slug);
    expect(vClearUnlinked.status).toBe(200);
    expect(await fileRow(org.orgId, vUnlinkedFileId)).toBeNull();
    expect(await latestAvatarAudit(org.orgId, 'kernel.member.avatar.clear')).toMatchObject({
      target_user: viewer.userId,
      previous_file_id: vUnlinkedFileId,
      changed: true,
      previous_file_reclaimed: true,
    });

    // 5. Security hardening checks for ludy_notes.file_has_link(uuid).
    const meta = await admin(async (c) => {
      const { rows } = await c.query<{
        prosecdef: boolean;
        provolatile: string;
        proconfig: string[] | null;
        tenant_exec: boolean;
        worker_exec: boolean;
        public_exec: boolean;
      }>(`
        SELECT p.prosecdef,
               p.provolatile,
               p.proconfig,
               pg_catalog.has_function_privilege('ludy_tenant', p.oid, 'EXECUTE') AS tenant_exec,
               pg_catalog.has_function_privilege('ludy_worker', p.oid, 'EXECUTE') AS worker_exec,
               pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec
          FROM pg_catalog.pg_proc p
         WHERE p.oid = 'ludy_notes.file_has_link(uuid)'::pg_catalog.regprocedure
      `);
      return rows[0];
    });
    expect(meta).toEqual({
      prosecdef: true,
      provolatile: 's',
      proconfig: ['search_path=pg_catalog, pg_temp'],
      tenant_exec: true,
      worker_exec: false,
      public_exec: false,
    });

    // Calling outside a sealed user context is refused.
    await expect(
      appPool.query('SELECT ludy_notes.file_has_link($1::uuid)', [v1FileId]),
    ).rejects.toMatchObject({ code: '42501' });

    // Owner probing viewer's avatar file is refused; NULL fails closed (true).
    const ownerUpload = await uploadAvatar(owner, org.slug, PNG_J, 'owner-probe.png');
    expect(ownerUpload.status).toBe(200);
    const nonAvatarFileId = await admin(async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.file (org_id, sha256, storage_key, filename, content_type, size_bytes, source, created_by)
         VALUES ($1, $2, $3, 'doc.pdf', 'application/pdf', 12, 'upload', $4)
         RETURNING id`,
        [org.orgId, 'a'.repeat(64), `org/${org.orgId}/${'a'.repeat(64)}`, owner.userId],
      );
      return rows[0]!.id;
    });

    async function asSealedUser<T>(userId: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
      const c = await appPool.connect();
      try {
        await c.query('BEGIN');
        await enterUser(c, userId, org.orgId);
        const result = await fn(c);
        await c.query('COMMIT');
        return result;
      } catch (err) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        c.release();
      }
    }

    const ownerAvatarFileId = String(ownerUpload.body?.avatarFileId);
    const ownerOwnUnlinked = await asSealedUser(owner.userId, (c) =>
      c.query<{ has_link: boolean }>('SELECT ludy_notes.file_has_link($1::uuid) AS has_link', [ownerAvatarFileId]),
    );
    expect(ownerOwnUnlinked.rows[0]?.has_link).toBe(false);

    const ownerLinkedId = await seedNoteLink(viewer.userId, 'private', ownerAvatarFileId);
    const ownerOwnLinked = await asSealedUser(owner.userId, (c) =>
      c.query<{ has_link: boolean }>('SELECT ludy_notes.file_has_link($1::uuid) AS has_link', [ownerAvatarFileId]),
    );
    expect(ownerOwnLinked.rows[0]?.has_link).toBe(true);
    expect(await linkExists(ownerLinkedId)).toBe(true);

    await expect(
      asSealedUser(owner.userId, (c) => c.query('SELECT ludy_notes.file_has_link($1::uuid)', [v1FileId])),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      asSealedUser(owner.userId, (c) => c.query('SELECT ludy_notes.file_has_link($1::uuid)', [nonAvatarFileId])),
    ).rejects.toMatchObject({ code: '42501' });
    const nullRes = await asSealedUser(owner.userId, (c) =>
      c.query<{ has_link: boolean }>('SELECT ludy_notes.file_has_link(NULL::uuid) AS has_link'),
    );
    expect(nullRes.rows[0]?.has_link).toBe(true);

    // Calling in a worker system context is also refused (no EXECUTE for ludy_worker).
    const wc = await workerPool.connect();
    try {
      await wc.query('BEGIN');
      await wc.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [org.orgId]);
      await expect(
        wc.query('SELECT ludy_notes.file_has_link($1::uuid)', [ownerAvatarFileId]),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await wc.query('ROLLBACK').catch(() => undefined);
      wc.release();
    }
  });
});
