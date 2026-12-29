// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL 17 security invariant suite for Messenger file/image attachments (#13802 Slice 2):
// - Safe raster upload (EXIF stripped on JPEG) + attachment-only message + inline download headers
// - Safe document upload (PDF) + attachment disposition + strict sandbox CSP, nosniff, private, no-store
// - Blocks SVG, HTML, XHTML, XML, JS, CSS, spoofed MIME/extension payloads, and random binary (415)
// - Blocks oversized image (> 10 MiB) with JSON 413
// - Enforces cross-org isolation (404), non-member private channel isolation (404),
//   cross-channel attachment IDOR denial (404), and direct /api/files/:id bypass denial (404)
// - Blocks viewer upload (403) and archived channel upload (409)
// - Blocks cross-user file theft via messenger.message.send (403) and raw SQL trigger
// - Message delete clears attachments (download returns 404 and Files tab no longer lists it)
// Part of the invariant suite (docs/security/invariant-suite.md): imports only code under test and ./fixtures/.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import { MESSENGER_IMAGE_MAX_BYTES } from '@ludy/kernel-contract';
import {
  Runtime,
  contentGeneration,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { messengerCommands, messengerQueries } from '@ludy/mod-messenger';
import { createAuthenticator } from '../../src/auth.ts';
import { loadConfig } from '../../src/config.ts';
import { createHttpApp } from '../../src/http.ts';
import { createSessionStatusSource } from '../../src/sessions.ts';
import { enterUser } from './fixtures/context-token.ts';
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
const SECRET = 'test-only-jwt-secret-for-messenger-attachments-0123456789';
const ISSUER = 'ludy-auth';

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

function jpegWithExifMarker(): Buffer {
  const soi = Buffer.from([0xff, 0xd8]);
  const exifPayload = Buffer.concat([
    Buffer.from('Exif\0\0', 'ascii'),
    Buffer.from('MM\0*\0\0\0\x08\0\0\0\0\0\0', 'latin1'),
    Buffer.from('MSG_EXIF_SECRET', 'ascii'),
  ]);
  const app1Len = Buffer.alloc(2);
  app1Len.writeUInt16BE(exifPayload.length + 2, 0);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1]), app1Len, exifPayload]);
  const sof0 = Buffer.from([
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00,
  ]);
  const sos = Buffer.from([
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x7f,
  ]);
  const eoi = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([soi, app1, sof0, sos, eoi]);
}

const PNG_1X1 = makeSolidPng(18, 92, 164);
const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'ascii');

function makeMemoryBlobStore(): { store: BlobStore; blobs: Map<string, Uint8Array> } {
  const blobs = new Map<string, Uint8Array>();
  const store: BlobStore = {
    async put(key, bytes) {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      blobs.set(key, copy);
      const sha = createHash('sha256').update(copy).digest('hex');
      return contentGeneration(sha);
    },
    async get(key) {
      const found = blobs.get(key);
      if (!found) throw new Error(`missing blob: ${key}`);
      return found;
    },
    async delete(key) {
      blobs.delete(key);
    },
  };
  return { store, blobs };
}

interface Account {
  subject: string;
  email: string;
  session: string;
  userId: string;
}

type Role = 'owner' | 'admin' | 'member' | 'viewer';

suite('messenger attachments security invariants (#13802 Slice 2)', () => {
  const dbName = `ludy_test_msg_att_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let db: Db;
  let runtime: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  let blobs: Map<string, Uint8Array>;

  const account = (name: string): Account => ({
    subject: randomUUID(),
    email: `${name}-${randomUUID().slice(0, 8)}@msg-att.test`,
    session: randomUUID(),
    userId: '',
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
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
      .sign(new TextEncoder().encode(SECRET));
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
    const who = account(name);
    const me = await rpc('me/get', await tokenFor(who), undefined, null);
    expect(me.status).toBe(200);
    who.userId = String(me.body?.userId);
    return who;
  }

  async function createOrgWith(owner: Account, members: Array<[Account, Role]>) {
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
      const invited = await rpc(
        'org/invite',
        ownerToken,
        { email: who.email, role: role === 'owner' ? 'admin' : role },
        slug,
      );
      expect(invited.status).toBe(200);
      const token = String(invited.body?.acceptPath).split('#')[1];
      expect(await rpc('invites/accept', await tokenFor(who), { token }, null)).toMatchObject({
        status: 200,
        body: { slug },
      });
    }
    return { slug, orgId };
  }

  async function uploadToChannel(
    who: Account,
    slug: string,
    channelId: string,
    bytes: Uint8Array,
    filename: string,
    mime: string,
  ) {
    const form = new FormData();
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    form.append('file', new File([copy], filename, { type: mime }));
    const res = await app.request(`/api/messenger/channels/${channelId}/attachments`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await tokenFor(who)}`,
        'x-ludy-org': slug,
      },
      body: form,
    });
    const body = (await res.json().catch(() => null)) as Record<string, any> | null;
    return { status: res.status, body, headers: res.headers };
  }

  async function downloadFromChannel(who: Account, slug: string, channelId: string, fileId: string) {
    return app.request(`/api/messenger/channels/${channelId}/attachments/${fileId}`, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${await tokenFor(who)}`,
        'x-ludy-org': slug,
      },
    });
  }

  beforeAll(async () => {
    const base = new URL(ADMIN as string);
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(
      adminUrl,
      { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' },
      dbIds,
    );
    const appUrl = new URL(adminUrl);
    appUrl.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createDbPool({ connectionString: appUrl.toString(), max: 6 }, dbIds);
    db = createDb(pool);
    const mem = makeMemoryBlobStore();
    blobs = mem.blobs;
    const config = loadConfig({
      DATABASE_URL: appUrl.toString(),
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    runtime = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      sessions: createSessionStatusSource('off'),
      stepUp: 'required',
    }).register({
      commands: [...kernelCommands, ...messengerCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...messengerQueries],
    });
    app = createHttpApp({
      config,
      runtime,
      store: mem.store,
      authenticate: createAuthenticator(config, db),
      pool,
      aiEnabled: false,
    });
  });

  afterAll(async () => {
    await pool?.end().catch(() => undefined);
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

  it('enforces upload validation, metadata stripping, membership/cross-org isolation, direct-read blocks, and delete cleanup', async () => {
    const owner = await signIn('owner');
    const member = await signIn('member');
    const viewer = await signIn('viewer');
    const outsider = await signIn('outsider');

    const orgA = await createOrgWith(owner, [
      [member, 'member'],
      [viewer, 'viewer'],
    ]);
    const orgB = await createOrgWith(outsider, []);

    const ownerTok = await tokenFor(owner);
    const memberTok = await tokenFor(member);
    const viewerTok = await tokenFor(viewer);
    const outsiderTok = await tokenFor(outsider);

    const pubRes = await rpc('messenger/channelCreate', ownerTok, { kind: 'public', name: 'General' }, orgA.slug);
    expect(pubRes.status).toBe(200);
    const publicChannelId = String(pubRes.body?.id);

    const privRes = await rpc('messenger/channelCreate', ownerTok, { kind: 'private', name: 'HR Private' }, orgA.slug);
    expect(privRes.status).toBe(200);
    const privateChannelId = String(privRes.body?.id);

    const archRes = await rpc('messenger/channelCreate', ownerTok, { kind: 'public', name: 'Archived' }, orgA.slug);
    expect(archRes.status).toBe(200);
    const archivedChannelId = String(archRes.body?.id);
    expect((await rpc('messenger/channelArchive', ownerTok, { channelId: archivedChannelId, archived: true }, orgA.slug)).status).toBe(200);

    // 1. Viewer cannot upload (403); archived channel refuses upload (409); non-member cannot upload to private (404).
    expect((await uploadToChannel(viewer, orgA.slug, publicChannelId, PNG_1X1, 'v.png', 'image/png')).status).toBe(403);
    expect((await uploadToChannel(owner, orgA.slug, archivedChannelId, PNG_1X1, 'a.png', 'image/png')).status).toBe(409);
    expect((await uploadToChannel(member, orgA.slug, privateChannelId, PNG_1X1, 'p.png', 'image/png')).status).toBe(404);
    expect((await uploadToChannel(outsider, orgB.slug, publicChannelId, PNG_1X1, 'o.png', 'image/png')).status).toBe(404);

    // 2. Reject active/spoofed payloads (SVG, HTML, XHTML, XML, JS, CSS, spoofed .png with HTML) with 415.
    const badUploads: Array<[Uint8Array, string, string]> = [
      [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), 'x.svg', 'image/svg+xml'],
      [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), 'spoof.png', 'image/png'],
      [Buffer.from('<!doctype html><html><body><script>alert(1)</script></body></html>'), 'x.html', 'text/html'],
      [Buffer.from('<!doctype html><html><body>hi</body></html>'), 'spoof.txt', 'text/plain'],
      [Buffer.from('<?xml version="1.0"?><doc/>'), 'x.xml', 'application/xml'],
      [Buffer.from('console.log(1)'), 'x.js', 'text/plain'],
      [Buffer.from('body { color: red }'), 'x.css', 'text/plain'],
      [Buffer.from('MsgBox "x"'), 'x.vbs', 'text/plain'],
      [Buffer.from('hello'), 'evil.html\x00', 'text/plain'],
      [Buffer.from('hello'), 'evil.html.', 'text/plain'],
      [Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04]), 'x.bin', 'application/octet-stream'],
    ];
    for (const [bytes, name, mime] of badUploads) {
      const res = await uploadToChannel(owner, orgA.slug, publicChannelId, bytes, name, mime);
      expect(res.status, `expected 415 for ${name}`).toBe(415);
    }

    // 3. Reject oversized raster image (> 10 MiB) with JSON 413.
    const bigImg = Buffer.alloc(MESSENGER_IMAGE_MAX_BYTES + 1024);
    PNG_1X1.copy(bigImg, 0);
    const bigRes = await uploadToChannel(owner, orgA.slug, publicChannelId, bigImg, 'big.png', 'image/png');
    expect(bigRes.status).toBe(413);

    // 4. Upload JPEG with EXIF marker to private channel and attach as attachment-only message.
    const jpegRes = await uploadToChannel(owner, orgA.slug, privateChannelId, jpegWithExifMarker(), 'photo.jpg', 'image/jpeg');
    expect(jpegRes.status).toBe(201);
    const jpegFileId = String(jpegRes.body?.attachment?.fileId);
    expect(jpegRes.body?.attachment?.contentType).toBe('image/jpeg');

    const sendPriv = await rpc(
      'messenger/messageSend',
      ownerTok,
      { channelId: privateChannelId, body: '', attachmentFileIds: [jpegFileId] },
      orgA.slug,
    );
    expect(sendPriv.status).toBe(200);
    const privateMessageId = String(sendPriv.body?.message?.id);

    // Stored bytes must not retain the EXIF marker (look up the exact stored file row by id).
    const storedKey = await admin(async (client) => {
      const { rows } = await client.query<{ storage_key: string }>(
        'SELECT storage_key FROM ludy_kernel.file WHERE org_id = $1::uuid AND id = $2::uuid',
        [orgA.orgId, jpegFileId],
      );
      return rows[0]?.storage_key ?? '';
    });
    const storedBytes = blobs.get(storedKey);
    expect(storedBytes).toBeDefined();
    expect(Buffer.from(storedBytes!).includes(Buffer.from('MSG_EXIF_SECRET'))).toBe(false);

    // Direct SQL RLS check: non-member of private channel cannot read metadata from ludy_kernel.file.
    const hiddenFileRows = await admin(async (client) => {
      await client.query('BEGIN');
      try {
        await client.query(`SET LOCAL ROLE ${dbIds ? dbIds.roleName('ludy_app') : 'ludy_app'}`);
        await enterUser(client, member.userId, orgA.orgId);
        const { rows } = await client.query(
          'SELECT id FROM ludy_kernel.file WHERE org_id = $1::uuid AND id = $2::uuid',
          [orgA.orgId, jpegFileId],
        );
        await client.query('COMMIT');
        return rows;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    });
    expect(hiddenFileRows).toEqual([]);

    // Owner downloads inline JPEG with strict sandbox CSP + nosniff + private, no-store.
    const dlPrivOwner = await downloadFromChannel(owner, orgA.slug, privateChannelId, jpegFileId);
    expect(dlPrivOwner.status).toBe(200);
    expect(dlPrivOwner.headers.get('content-type')).toBe('image/jpeg');
    expect(dlPrivOwner.headers.get('content-disposition')).toMatch(/^inline;/);
    expect(dlPrivOwner.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(dlPrivOwner.headers.get('x-content-type-options')).toBe('nosniff');
    expect(dlPrivOwner.headers.get('cache-control')).toBe('private, no-store');

    // Non-member, cross-org outsider, cross-channel IDOR, and direct /api/files/:id bypass all return 404.
    expect((await downloadFromChannel(member, orgA.slug, privateChannelId, jpegFileId)).status).toBe(404);
    expect((await downloadFromChannel(outsider, orgB.slug, privateChannelId, jpegFileId)).status).toBe(404);
    expect((await downloadFromChannel(owner, orgA.slug, publicChannelId, jpegFileId)).status).toBe(404);
    expect(
      (
        await app.request(`/api/files/${jpegFileId}`, {
          method: 'GET',
          headers: { authorization: `Bearer ${ownerTok}`, 'x-ludy-org': orgA.slug },
        })
      ).status,
    ).toBe(404);

    // Member cannot steal owner's fileId to attach into public channel (403).
    const stealAttempt = await rpc(
      'messenger/messageSend',
      memberTok,
      { channelId: publicChannelId, body: 'steal', attachmentFileIds: [jpegFileId] },
      orgA.slug,
    );
    expect(stealAttempt.status).toBe(403);

    // Direct SQL attack as ludy_app -> enterUser -> ludy_tenant RLS: member tries inserting a message referencing owner's fileId -> blocked by trigger.
    await expect(
      admin(async (client) => {
        await client.query('BEGIN');
        try {
          await client.query(`SET LOCAL ROLE ${dbIds ? dbIds.roleName('ludy_app') : 'ludy_app'}`);
          await enterUser(client, member.userId, orgA.orgId);
          await client.query(
            `INSERT INTO ludy_messenger.message (org_id, channel_id, sender_kind, author_user_id, body, attachments)
             VALUES ($1::uuid, $2::uuid, 'user', $3::uuid, 'sql spoof', $4::jsonb)`,
            [
              orgA.orgId,
              publicChannelId,
              member.userId,
              JSON.stringify([{ fileId: jpegFileId, filename: 'photo.jpg', contentType: 'image/jpeg', sizeBytes: 100 }]),
            ],
          );
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        }
      }),
    ).rejects.toThrow(/MESSENGER_ATTACHMENT_FORBIDDEN|MESSENGER_ATTACHMENT_INVALID/);

    // 5. Upload PDF to public channel -> viewer can read it as attachment disposition; Files tab lists it.
    const pdfRes = await uploadToChannel(member, orgA.slug, publicChannelId, PDF_BYTES, 'report.pdf', 'application/pdf');
    expect(pdfRes.status).toBe(201);
    const pdfFileId = String(pdfRes.body?.attachment?.fileId);
    const sendPub = await rpc(
      'messenger/messageSend',
      memberTok,
      { channelId: publicChannelId, body: 'Report', attachmentFileIds: [pdfFileId] },
      orgA.slug,
    );
    expect(sendPub.status).toBe(200);

    const dlPubViewer = await downloadFromChannel(viewer, orgA.slug, publicChannelId, pdfFileId);
    expect(dlPubViewer.status).toBe(200);
    expect(dlPubViewer.headers.get('content-disposition')).toMatch(/^attachment;/);
    expect(dlPubViewer.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");

    const listPub = await rpc('messenger/attachmentList', viewerTok, { channelId: publicChannelId, limit: 20 }, orgA.slug);
    expect(listPub.status).toBe(200);
    expect((listPub.body?.items as Array<any>).some((item) => item.fileId === pdfFileId)).toBe(true);

    const listPrivAsMember = await rpc('messenger/attachmentList', memberTok, { channelId: privateChannelId, limit: 20 }, orgA.slug);
    expect(listPrivAsMember.status).toBe(404);

    // 6. Deleting the private message clears attachments -> download returns 404 and Files tab is empty.
    expect((await rpc('messenger/messageDelete', ownerTok, { messageId: privateMessageId }, orgA.slug)).status).toBe(200);
    expect((await downloadFromChannel(owner, orgA.slug, privateChannelId, jpegFileId)).status).toBe(404);
    const listPrivAfter = await rpc('messenger/attachmentList', ownerTok, { channelId: privateChannelId, limit: 20 }, orgA.slug);
    expect(listPrivAfter.status).toBe(200);
    expect(listPrivAfter.body?.items).toEqual([]);
  });
});
