// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL 17 security invariant suite for isolated Messenger attachments (#13802 Slice 2):
// - Uses ludy_messenger.message_attachment and messenger/<org_id>/<id> BlobStore namespace
//   (never touches ludy_kernel.file: zero cross-user/cross-module sha256 collisions)
// - Posting a PDF in chat first does NOT block/swallow the exact same PDF uploaded to Finance (ludy_kernel.file)
// - Two different users can independently upload the exact same bytes in chat
// - EXIF/APP1 metadata stripped on JPEG before hashing & storing
// - Safe document upload (PDF) served as attachment disposition with CSP: default-src 'none'; sandbox, nosniff, private no-store
// - Blocks SVG, HTML, XHTML, XML, JS, CSS, .vbs, .html\x00, .html., spoofed MIME, and random binary (415)
// - Blocks oversized image (> 10 MiB) with JSON 413
// - Enforces cross-org isolation (404), non-member private channel isolation (404), draft privacy (404),
//   cross-channel attachment IDOR denial (404), viewer upload denial (403), and archived channel denial (409)
// - Blocks cross-user draft theft (422 when hidden by RLS, 403 when visible) and raw SQL trigger tamper
// - Deleting a draft removes both row & blob; deleting a message removes attachment rows & blobs and hides from Files tab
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
import { sweepMessengerAttachmentBlobs } from '../../src/messenger-attachments-worker.ts';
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

function makeMemoryBlobStore(): {
  store: BlobStore;
  blobs: Map<string, Uint8Array>;
  failDeleteOnce: Set<string>;
} {
  const blobs = new Map<string, Uint8Array>();
  const failDeleteOnce = new Set<string>();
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
      if (failDeleteOnce.delete(key)) {
        throw new Error('simulated transient delete failure');
      }
      blobs.delete(key);
    },
  };
  return { store, blobs, failDeleteOnce };
}

interface Account {
  subject: string;
  email: string;
  session: string;
  userId: string;
}

type Role = 'owner' | 'admin' | 'member' | 'viewer';

suite('messenger isolated attachments security invariants (#13802 Slice 2)', () => {
  const dbName = `ludy_test_msg_att_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let runtime: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  let store: BlobStore;
  let blobs: Map<string, Uint8Array>;
  let failDeleteOnce: Set<string>;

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

  async function deleteDraftFromChannel(who: Account, slug: string, channelId: string, fileId: string) {
    return app.request(`/api/messenger/channels/${channelId}/attachments/${fileId}`, {
      method: 'DELETE',
      headers: {
        authorization: `Bearer ${await tokenFor(who)}`,
        'x-ludy-org': slug,
      },
    });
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
    const workerUrl = new URL(adminUrl);
    workerUrl.username = dbIds ? dbIds.roleName('ludy_worker') : 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createDbPool({ connectionString: workerUrl.toString(), max: 2 }, dbIds);
    workerDb = createDb(workerPool);
    const mem = makeMemoryBlobStore();
    store = mem.store;
    blobs = mem.blobs;
    failDeleteOnce = mem.failDeleteOnce;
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
    await workerPool?.end().catch(() => undefined);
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

  it('isolates attachments from ludy_kernel.file, enforces RLS/MIME/EXIF/IDOR, and cleans blobs on draft/message delete', async () => {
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

    // 1. Viewer cannot upload (403); archived channel refuses upload (409); non-member private / cross-org denied (404).
    expect((await uploadToChannel(viewer, orgA.slug, publicChannelId, PNG_1X1, 'v.png', 'image/png')).status).toBe(403);
    expect((await uploadToChannel(owner, orgA.slug, archivedChannelId, PNG_1X1, 'a.png', 'image/png')).status).toBe(409);
    expect((await uploadToChannel(member, orgA.slug, privateChannelId, PNG_1X1, 'p.png', 'image/png')).status).toBe(404);
    expect((await uploadToChannel(outsider, orgB.slug, publicChannelId, PNG_1X1, 'o.png', 'image/png')).status).toBe(404);

    // 2. Reject active/spoofed payloads (including .vbs, .html\x00, .html.) with 415.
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
    expect((await uploadToChannel(owner, orgA.slug, publicChannelId, bigImg, 'big.png', 'image/png')).status).toBe(413);

    // 4. Draft upload to private channel, EXIF stripped, hidden from non-member until bound and after bound.
    const jpegRes = await uploadToChannel(owner, orgA.slug, privateChannelId, jpegWithExifMarker(), 'photo.jpg', 'image/jpeg');
    expect(jpegRes.status).toBe(201);
    const jpegFileId = String(jpegRes.body?.attachment?.fileId);
    const jpegKey = `messenger/${orgA.orgId}/${jpegFileId}`;
    expect(blobs.has(jpegKey)).toBe(true);
    expect(Buffer.from(blobs.get(jpegKey)!).includes(Buffer.from('MSG_EXIF_SECRET'))).toBe(false);

    // Unattached draft is not downloadable yet (404).
    expect((await downloadFromChannel(owner, orgA.slug, privateChannelId, jpegFileId)).status).toBe(404);

    // Send attachment-only message in private channel.
    const sendPriv = await rpc(
      'messenger/messageSend',
      ownerTok,
      { channelId: privateChannelId, body: '', attachmentFileIds: [jpegFileId] },
      orgA.slug,
    );
    expect(sendPriv.status).toBe(200);
    const privateMessageId = String(sendPriv.body?.message?.id);

    // Verify inline headers + strict sandbox CSP.
    const dlPrivOwner = await downloadFromChannel(owner, orgA.slug, privateChannelId, jpegFileId);
    expect(dlPrivOwner.status).toBe(200);
    expect(dlPrivOwner.headers.get('content-type')).toBe('image/jpeg');
    expect(dlPrivOwner.headers.get('content-disposition')).toMatch(/^inline;/);
    expect(dlPrivOwner.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(dlPrivOwner.headers.get('x-content-type-options')).toBe('nosniff');
    expect(dlPrivOwner.headers.get('cache-control')).toBe('private, no-store');

    // Non-member, cross-org outsider, and cross-channel IDOR all return 404.
    expect((await downloadFromChannel(member, orgA.slug, privateChannelId, jpegFileId)).status).toBe(404);
    expect((await downloadFromChannel(outsider, orgB.slug, privateChannelId, jpegFileId)).status).toBe(404);
    expect((await downloadFromChannel(owner, orgA.slug, publicChannelId, jpegFileId)).status).toBe(404);

    // Hidden private-channel attachment cannot be stolen via messenger.message.send (422 under RLS).
    const stealPrivate = await rpc(
      'messenger/messageSend',
      memberTok,
      { channelId: publicChannelId, body: 'steal', attachmentFileIds: [jpegFileId] },
      orgA.slug,
    );
    expect(stealPrivate.status).toBe(422);

    // Direct SQL RLS check: non-member cannot read private-channel row in ludy_messenger.message_attachment.
    const hiddenRows = await admin(async (client) => {
      await client.query('BEGIN');
      try {
        await client.query(`SET LOCAL ROLE ${dbIds ? dbIds.roleName('ludy_app') : 'ludy_app'}`);
        await enterUser(client, member.userId, orgA.orgId);
        const { rows } = await client.query(
          'SELECT id FROM ludy_messenger.message_attachment WHERE org_id = $1::uuid AND id = $2::uuid',
          [orgA.orgId, jpegFileId],
        );
        await client.query('COMMIT');
        return rows;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    });
    expect(hiddenRows).toEqual([]);

    // 5. Same PDF uploaded independently by BOTH owner and member succeeds with zero sha256 collision,
    //    AND ludy_kernel.file remains completely untouched (chat never swallows Finance/email documents).
    const pdfOwner = await uploadToChannel(owner, orgA.slug, publicChannelId, PDF_BYTES, 'invoice-a.pdf', 'application/pdf');
    expect(pdfOwner.status).toBe(201);
    const pdfMember = await uploadToChannel(member, orgA.slug, publicChannelId, PDF_BYTES, 'invoice-b.pdf', 'application/pdf');
    expect(pdfMember.status).toBe(201);
    const pdfOwnerId = String(pdfOwner.body?.attachment?.fileId);
    const pdfMemberId = String(pdfMember.body?.attachment?.fileId);
    expect(pdfOwnerId).not.toBe(pdfMemberId);

    const kernelFileCount = await admin(async (client) => {
      const { rows } = await client.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM ludy_kernel.file WHERE org_id = $1::uuid',
        [orgA.orgId],
      );
      return Number(rows[0]?.n ?? 0);
    });
    expect(kernelFileCount).toBe(0);

    // Send owner's PDF to public channel, verify attachment disposition + Files tab listing.
    const sendPub = await rpc(
      'messenger/messageSend',
      ownerTok,
      { channelId: publicChannelId, body: 'Invoice', attachmentFileIds: [pdfOwnerId] },
      orgA.slug,
    );
    expect(sendPub.status).toBe(200);
    const dlPubViewer = await downloadFromChannel(viewer, orgA.slug, publicChannelId, pdfOwnerId);
    expect(dlPubViewer.status).toBe(200);
    expect(dlPubViewer.headers.get('content-disposition')).toMatch(/^attachment;/);
    expect(dlPubViewer.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");

    const listPub = await rpc('messenger/attachmentList', viewerTok, { channelId: publicChannelId, limit: 20 }, orgA.slug);
    expect(listPub.status).toBe(200);
    const pubItems = Array.isArray(listPub.body?.items) ? (listPub.body.items as Array<{ fileId?: string }>) : [];
    expect(pubItems.some((item) => item.fileId === pdfOwnerId)).toBe(true);
    expect((await rpc('messenger/attachmentList', memberTok, { channelId: privateChannelId, limit: 20 }, orgA.slug)).status).toBe(404);

    // 6. Cross-user unbound draft theft in the same public channel is blocked (422 under RLS).
    const stealDraft = await rpc(
      'messenger/messageSend',
      ownerTok,
      { channelId: publicChannelId, body: 'steal draft', attachmentFileIds: [pdfMemberId] },
      orgA.slug,
    );
    expect(stealDraft.status).toBe(422);

    // Direct SQL trigger test: mutating storage_key or message_id on a bound row is blocked.
    await expect(
      admin(async (client) => {
        await client.query(
          `UPDATE ludy_messenger.message_attachment
              SET storage_key = $1
            WHERE org_id = $2::uuid AND id = $3::uuid`,
          [`messenger/${orgA.orgId}/${randomUUID()}`, orgA.orgId, pdfOwnerId],
        );
      }),
    ).rejects.toThrow(/MESSENGER_ATTACHMENT_IMMUTABLE/);

    // Direct SQL trigger test: binding member's draft to owner's message is blocked.
    const ownerPubMsgId = String(sendPub.body?.message?.id);
    await expect(
      admin(async (client) => {
        await client.query(
          `UPDATE ludy_messenger.message_attachment
              SET message_id = $1::uuid
            WHERE org_id = $2::uuid AND id = $3::uuid`,
          [ownerPubMsgId, orgA.orgId, pdfMemberId],
        );
      }),
    ).rejects.toThrow(/MESSENGER_ATTACHMENT_FORBIDDEN|MESSENGER_ATTACHMENT_MESSAGE_MISMATCH/);

    // Worker sweep deletes expired unattached drafts and preserves fresh drafts & bound rows.
    const expiredDraftId = randomUUID();
    const expiredDraftKey = `messenger/${orgA.orgId}/${expiredDraftId}`;
    blobs.set(expiredDraftKey, PDF_BYTES);
    await admin(async (client) => {
      await client.query(
        `INSERT INTO ludy_messenger.message_attachment
           (org_id, id, channel_id, message_id, author_user_id, filename, content_type, size_bytes, sha256, storage_key, created_at)
         VALUES
           ($1::uuid, $2::uuid, $3::uuid, NULL, $4::uuid, 'old.pdf', 'application/pdf', $5, $6, $7, pg_catalog.now() - interval '25 hours')`,
        [
          orgA.orgId,
          expiredDraftId,
          publicChannelId,
          member.userId,
          PDF_BYTES.byteLength,
          createHash('sha256').update(PDF_BYTES).digest('hex'),
          expiredDraftKey,
        ],
      );
    });
    const sweptKeys = await admin(async (client) => {
      await client.query('BEGIN');
      try {
        await client.query(`SET LOCAL ROLE ${dbIds ? dbIds.roleName('ludy_worker') : 'ludy_worker'}`);
        const { rows } = await client.query<{ storage_key: string }>(
          'SELECT storage_key FROM ludy_messenger.message_attachment_sweep_drafts(24, 100)',
        );
        await client.query('COMMIT');
        return rows.map((r) => r.storage_key);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    });
    expect(sweptKeys).toContain(expiredDraftKey);
    expect(sweptKeys).not.toContain(`messenger/${orgA.orgId}/${pdfMemberId}`);
    expect(sweptKeys).not.toContain(`messenger/${orgA.orgId}/${pdfOwnerId}`);

    // 7. Deleting an unattached draft atomically enqueues its blob key for durable cleanup.
    const memberDraftKey = `messenger/${orgA.orgId}/${pdfMemberId}`;
    expect(blobs.has(memberDraftKey)).toBe(true);
    expect((await deleteDraftFromChannel(member, orgA.slug, publicChannelId, pdfMemberId)).status).toBe(200);

    // 8. Deleting the private message removes attachment row, download access, and Files tab entry,
    //    and atomically enqueues jpegKey in ludy_messenger.message_attachment_blob_cleanup.
    expect((await rpc('messenger/messageDelete', ownerTok, { messageId: privateMessageId }, orgA.slug)).status).toBe(200);
    expect((await downloadFromChannel(owner, orgA.slug, privateChannelId, jpegFileId)).status).toBe(404);
    const listPrivAfter = await rpc('messenger/attachmentList', ownerTok, { channelId: privateChannelId, limit: 20 }, orgA.slug);
    expect(listPrivAfter.status).toBe(200);
    expect(listPrivAfter.body?.items).toEqual([]);

    const queuedKeys = await admin(async (client) => {
      const { rows } = await client.query<{ storage_key: string }>(
        'SELECT storage_key FROM ludy_messenger.message_attachment_blob_cleanup WHERE org_id = $1::uuid',
        [orgA.orgId],
      );
      return rows.map((r) => r.storage_key);
    });
    expect(queuedKeys).toContain(expiredDraftKey);
    expect(queuedKeys).toContain(memberDraftKey);
    expect(queuedKeys).toContain(jpegKey);

    // 9. Durable retry test: transient store.delete failure leaves blob + row leased until retry succeeds.
    failDeleteOnce.add(jpegKey);
    await sweepMessengerAttachmentBlobs({ workerDb, store, force: true });
    expect(blobs.has(jpegKey)).toBe(true);
    expect(blobs.has(memberDraftKey)).toBe(false);
    expect(blobs.has(expiredDraftKey)).toBe(false);

    const remainingAfterFail = await admin(async (client) => {
      const { rows } = await client.query<{ storage_key: string; attempts: number }>(
        'SELECT storage_key, attempts FROM ludy_messenger.message_attachment_blob_cleanup WHERE org_id = $1::uuid',
        [orgA.orgId],
      );
      return rows;
    });
    expect(remainingAfterFail).toHaveLength(1);
    expect(remainingAfterFail[0]?.storage_key).toBe(jpegKey);
    expect(remainingAfterFail[0]?.attempts).toBe(1);

    // Simulate lease expiry and retry sweep -> succeeds and empties queue.
    await admin(async (client) => {
      await client.query(
        `UPDATE ludy_messenger.message_attachment_blob_cleanup
            SET claimed_until = pg_catalog.now() - interval '1 second'
          WHERE org_id = $1::uuid AND storage_key = $2`,
        [orgA.orgId, jpegKey],
      );
    });
    await sweepMessengerAttachmentBlobs({ workerDb, store, force: true });
    expect(blobs.has(jpegKey)).toBe(false);
    const remainingFinal = await admin(async (client) => {
      const { rows } = await client.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM ludy_messenger.message_attachment_blob_cleanup WHERE org_id = $1::uuid',
        [orgA.orgId],
      );
      return Number(rows[0]?.n ?? 0);
    });
    expect(remainingFinal).toBe(0);
  });
});
