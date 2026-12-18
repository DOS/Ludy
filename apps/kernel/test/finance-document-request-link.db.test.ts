// SPDX-License-Identifier: AGPL-3.0-only
// Wave 4B Step 2-1 (#9725): DB + HTTP integration tests for Finance public document-request upload links.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { DOCUMENT_REQUEST_TOKEN_PATTERN } from '@ludy/kernel-contract';
import { Runtime, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { autoCloseDocumentRequestsForBankLines, financeCommands, financeQueries } from '@ludy/mod-finance';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-doc-request-link-0123456789';
const ISSUER = 'ludy-auth';

// Minimal valid magic-byte payloads for sniffType()
const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0x25, 0x45, 0x4f, 0x46]);
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const XML_BYTES = new TextEncoder().encode('<?xml version="1.0" encoding="UTF-8"?><HDon><DLHDon/></HDon>');
const SPOOFED_BYTES = new TextEncoder().encode('not a real pdf file at all, just plain text');

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error('missing blob');
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

const suite = ADMIN ? describe : describe.skip;

suite('finance document request public upload link (#9725)', () => {
  const dbName = `ludy_docreq_link_${randomUUID().slice(0, 8)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let store: MemoryStore;
  let app: ReturnType<typeof createHttpApp>;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function setupOrg(label: string): Promise<{ orgId: string; ownerId: string; legalEntityId: string }> {
    const ownerId = await upsertIdentity(db, {
      issuer: ISSUER,
      subject: randomUUID(),
      email: `${label}-${randomUUID().slice(0, 8)}@test.local`,
      name: label,
    });
    const { orgId } = await createOrg(rt, asUser(ownerId), `Org ${label} ${randomUUID().slice(0, 6)}`);
    const legalEntityId = await admin(async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC LIMIT 1`,
        [orgId],
      );
      return r.rows[0]!.id;
    });
    return { orgId, ownerId, legalEntityId };
  }

  async function seedBankLines(orgId: string, legalEntityId: string, count: number): Promise<string[]> {
    const importId = randomUUID();
    return admin(async (c) => {
      const ids: string[] = [];
      for (let i = 0; i < count; i++) {
        const res = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.bank_line (org_id, legal_entity_id, bank_account, import_id, position, value_date, amount, description)
           VALUES ($1, $2, '1121', $3, $4, '2026-02-10', '-2500000', $5)
           RETURNING id`,
          [orgId, legalEntityId, importId, i + 1, `Thanh toan hoa don ${i + 1}`],
        );
        ids.push(res.rows[0]!.id);
      }
      return ids;
    });
  }

  async function postView(body: unknown, query = '') {
    return app.request(`/api/finance/document-request/view${query}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async function postUpload(params: {
    token?: string;
    itemId?: string;
    fileBytes?: Uint8Array;
    filename?: string;
    mimeType?: string;
    headerToken?: string;
  }) {
    const form = new FormData();
    if (params.token !== undefined) form.append('token', params.token);
    if (params.itemId !== undefined) form.append('itemId', params.itemId);
    if (params.fileBytes !== undefined) {
      const blob = new Blob([Buffer.from(params.fileBytes)], { type: params.mimeType ?? 'application/octet-stream' });
      form.append('file', blob, params.filename ?? 'invoice.pdf');
    }
    const headers: Record<string, string> = {};
    if (params.headerToken) headers['x-document-request-token'] = params.headerToken;
    return app.request('/api/finance/document-request/upload', {
      method: 'POST',
      headers,
      body: form,
    });
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end();
    }

    const u = new URL(ADMIN as string);
    u.pathname = `/${dbName}`;
    adminUrl = u.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 5 });
    db = createDb(pool);

    rt = new Runtime(db, {
      manifests: TEST_MANIFESTS,
    }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });

    store = new MemoryStore();
    const config = loadConfig({
      DATABASE_URL: appUrl.toString(),
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    const authenticate = createAuthenticator(config, db);
    app = createHttpApp({
      config,
      runtime: rt,
      store,
      authenticate,
      pool,
      aiEnabled: false,
      documentRequestLinkLimits: {
        views: new RateLimiter({ perMinute: 1000 }),
        tokenViews: new RateLimiter({ perMinute: 1000 }),
        uploads: new RateLimiter({ perMinute: 1000 }),
        tokenUploads: new RateLimiter({ perMinute: 1000 }),
      },
    });
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  });

  it('stores only SHA-256 token hash at rest, exposes non-secret metadata, and returns safe public view', async () => {
    const { orgId, ownerId, legalEntityId } = await setupOrg('alpha');
    const bankLineIds = await seedBankLines(orgId, legalEntityId, 2);

    const created = await rt.execute<{ id: string; uploadToken?: string; linkExpiresAt?: string | null }>(
      'finance.document_request.create',
      {
        legalEntityId,
        bankLineIds,
        recipientName: 'Nha cung cap Bi Mat',
        recipientEmail: 'secret-vendor@example.test',
        channel: 'link',
        note: 'Vui long gui hoa don VAT thang 2',
      },
      { actor: asUser(ownerId), orgId },
    );

    expect(created.uploadToken).toBeDefined();
    expect(created.uploadToken).toMatch(DOCUMENT_REQUEST_TOKEN_PATTERN);
    expect(created.linkExpiresAt).toBeTruthy();

    // DB stores ONLY sha256 hash, never plaintext token (and no idempotency_key.response row persists it)
    const dbRow = await admin(async (c) => {
      const r = await c.query<{ link_token_hash: string }>(
        `SELECT link_token_hash FROM ludy_finance.document_request WHERE org_id = $1 AND id = $2`,
        [orgId, created.id],
      );
      const idem = await c.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM ludy_kernel.idempotency_key WHERE org_id = $1 AND response::text LIKE $2`,
        [orgId, `%${created.uploadToken}%`],
      );
      return { link_token_hash: r.rows[0]!.link_token_hash, idemMatches: Number(idem.rows[0]!.cnt) };
    });
    expect(dbRow.link_token_hash).toBe(sha256Hex(created.uploadToken!));
    expect(dbRow.link_token_hash).not.toBe(created.uploadToken);
    expect(dbRow.idemMatches).toBe(0);

    // list and by_bank_lines expose non-secret metadata and never link_token_hash
    const listed = await rt.query<Array<Record<string, unknown>>>(
      'finance.document_request.list',
      { legalEntityId },
      { actor: asUser(ownerId), orgId },
    );
    expect(listed).toHaveLength(1);
    expect(listed[0]?.hasActiveLink).toBe(true);
    expect(listed[0]?.uploadCount).toBe(0);
    expect(listed[0]?.maxUploads).toBe(20);
    expect('link_token_hash' in listed[0]!).toBe(false);

    const byLines = await rt.query<Array<Record<string, unknown>>>(
      'finance.document_request.by_bank_lines',
      { bankLineIds },
      { actor: asUser(ownerId), orgId },
    );
    expect(byLines).toHaveLength(2);
    expect(byLines[0]?.hasActiveLink).toBe(true);
    expect(byLines[0]?.receivedCount).toBe(0);
    expect('link_token_hash' in byLines[0]!).toBe(false);

    // Public view returns safe projection with security headers and zero PII/internal IDs
    const viewRes = await postView({ token: created.uploadToken });
    expect(viewRes.status).toBe(200);
    expect(viewRes.headers.get('referrer-policy')).toBe('no-referrer');
    expect(viewRes.headers.get('cache-control')).toBe('no-store');
    expect(viewRes.headers.get('x-content-type-options')).toBe('nosniff');

    const viewBody = await viewRes.json();
    expect(viewBody.orgName).toContain('Org alpha');
    expect(viewBody.note).toBe('Vui long gui hoa don VAT thang 2');
    expect(viewBody.uploadCount).toBe(0);
    expect(viewBody.maxUploads).toBe(20);
    expect(viewBody.items).toHaveLength(2);
    const serialized = JSON.stringify(viewBody);
    expect(serialized).not.toContain(orgId);
    expect(serialized).not.toContain(legalEntityId);
    expect(serialized).not.toContain('Nha cung cap Bi Mat');
    expect(serialized).not.toContain('secret-vendor@example.test');
    expect(serialized).not.toContain(dbRow.link_token_hash);
  });

  it('enforces rotate, revoke, cancel, expiry, disabled creator, and uniform opaque 404', async () => {
    const { orgId, ownerId, legalEntityId } = await setupOrg('lifecycle');
    const bankLineIds = await seedBankLines(orgId, legalEntityId, 1);

    const memberId = await upsertIdentity(db, {
      issuer: ISSUER,
      subject: randomUUID(),
      email: `member-${randomUUID().slice(0, 8)}@test.local`,
      name: 'Lifecycle Member',
    });
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
        [orgId, memberId],
      );
    });

    const created = await rt.execute<{ id: string; uploadToken?: string }>(
      'finance.document_request.create',
      {
        legalEntityId,
        bankLineIds,
        recipientName: 'Vendor B',
        channel: 'link',
      },
      { actor: asUser(memberId), orgId },
    );
    const token1 = created.uploadToken!;

    // Malformed & unknown & query-string tokens -> uniform opaque 404
    const malformed = await postView({ token: 'bad-token' });
    expect(malformed.status).toBe(404);
    expect((await malformed.json()).code).toBe('DOCUMENT_REQUEST_LINK_INVALID');
    expect(malformed.headers.get('referrer-policy')).toBe('no-referrer');

    const queryAttempt = await postView({ token: token1 }, `?token=${token1}`);
    expect(queryAttempt.status).toBe(404);
    expect((await queryAttempt.json()).code).toBe('DOCUMENT_REQUEST_LINK_INVALID');

    // Rotate invalidates token1 and activates token2
    const rotated = await rt.execute<{ requestId: string; uploadToken: string; linkExpiresAt: string }>(
      'finance.document_request.link_rotate',
      { requestId: created.id },
      { actor: asUser(ownerId), orgId },
    );
    expect(rotated.uploadToken).not.toBe(token1);
    expect((await postView({ token: token1 })).status).toBe(404);
    expect((await postView({ token: rotated.uploadToken })).status).toBe(200);

    // Revoke invalidates token2
    await rt.execute(
      'finance.document_request.link_revoke',
      { requestId: created.id },
      { actor: asUser(ownerId), orgId },
    );
    const afterRevoke = await postView({ token: rotated.uploadToken });
    expect(afterRevoke.status).toBe(404);
    expect((await afterRevoke.json()).code).toBe('DOCUMENT_REQUEST_LINK_INVALID');

    // Rotate after revoke re-enables with token3 (issued by memberId)
    const rotated2 = await rt.execute<{ uploadToken: string }>(
      'finance.document_request.link_rotate',
      { requestId: created.id },
      { actor: asUser(memberId), orgId },
    );
    expect((await postView({ token: rotated2.uploadToken })).status).toBe(200);

    // Expiry -> opaque 404
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_finance.document_request SET link_expires_at = pg_catalog.now() - interval '1 minute' WHERE org_id = $1 AND id = $2`,
        [orgId, created.id],
      );
    });
    expect((await postView({ token: rotated2.uploadToken })).status).toBe(404);

    // Restore expiry, then disable issuer -> opaque 404
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_finance.document_request SET link_expires_at = pg_catalog.now() + interval '7 days' WHERE org_id = $1 AND id = $2`,
        [orgId, created.id],
      );
      await c.query(`UPDATE ludy_kernel.user_account SET disabled_at = pg_catalog.now() WHERE id = $1`, [memberId]);
    });
    expect((await postView({ token: rotated2.uploadToken })).status).toBe(404);

    // Re-enable issuer, then demote issuer to viewer -> opaque 404
    await admin(async (c) => {
      await c.query(`UPDATE ludy_kernel.user_account SET disabled_at = NULL WHERE id = $1`, [memberId]);
      await c.query(`UPDATE ludy_kernel.tenant_member SET role = 'viewer' WHERE org_id = $1 AND user_id = $2`, [orgId, memberId]);
    });
    expect((await postView({ token: rotated2.uploadToken })).status).toBe(404);

    // Restore member role, then cancel -> opaque 404
    await admin(async (c) => {
      await c.query(`UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2`, [orgId, memberId]);
    });
    expect((await postView({ token: rotated2.uploadToken })).status).toBe(200);

    await rt.execute(
      'finance.document_request.cancel',
      { requestId: created.id },
      { actor: asUser(ownerId), orgId },
    );
    expect((await postView({ token: rotated2.uploadToken })).status).toBe(404);
  });

  it('rejects magic-byte spoofing, enforces 10 MiB & maxUploads cap, ingests into Finance Inbox, and handles received -> matched/completed handoff', async () => {
    const { orgId, ownerId, legalEntityId } = await setupOrg('uploads');
    const bankLineIds = await seedBankLines(orgId, legalEntityId, 2);

    const created = await rt.execute<{ id: string; uploadToken?: string }>(
      'finance.document_request.create',
      {
        legalEntityId,
        bankLineIds,
        recipientName: 'Vendor Upload',
        channel: 'link',
        maxUploads: 2,
      },
      { actor: asUser(ownerId), orgId },
    );
    const token = created.uploadToken!;

    // Fetch public view to get item IDs
    const viewRes = await postView({ token });
    expect(viewRes.status).toBe(200);
    const view = await viewRes.json();
    const firstItemId = view.items[0].id as string;

    // 1. Magic-byte spoofing rejected (415)
    const spoofRes = await postUpload({
      token,
      itemId: firstItemId,
      fileBytes: SPOOFED_BYTES,
      filename: 'fake-invoice.pdf',
      mimeType: 'application/pdf',
    });
    expect(spoofRes.status).toBe(415);
    expect((await spoofRes.json()).code).toBe('UNSUPPORTED_TYPE');

    // 2. Oversize (> 10 MiB) rejected (413)
    const bigBytes = new Uint8Array(10 * 1024 * 1024 + 16);
    bigBytes.set(PDF_BYTES, 0);
    const bigRes = await postUpload({
      token,
      itemId: firstItemId,
      fileBytes: bigBytes,
      filename: 'huge.pdf',
      mimeType: 'application/pdf',
    });
    expect(bigRes.status).toBe(413);

    // 3. Valid PDF upload for item 1 -> 201, enters Finance Inbox (ludy_kernel.file), marks item received & request partially_received
    const upload1 = await postUpload({
      token,
      itemId: firstItemId,
      fileBytes: PDF_BYTES,
      filename: 'hoa-don-001.pdf',
      mimeType: 'application/pdf',
    });
    const body1 = await upload1.json();
    expect(upload1.status, JSON.stringify(body1)).toBe(201);
    expect(body1).toEqual({
      uploaded: true,
      itemId: firstItemId,
      uploadCount: 1,
      maxUploads: 2,
    });
    expect('duplicate' in body1).toBe(false);

    // Verify Finance Inbox file row + document_request state
    const fileCheck = await admin(async (c) => {
      const f = await c.query<{ id: string; source: string; upload_entity_id: string; content_type: string }>(
        `SELECT id, source, upload_entity_id, content_type FROM ludy_kernel.file WHERE org_id = $1 AND sha256 = $2`,
        [orgId, sha256Hex(PDF_BYTES)],
      );
      const req = await c.query<{ status: string; upload_count: number }>(
        `SELECT status, upload_count FROM ludy_finance.document_request WHERE org_id = $1 AND id = $2`,
        [orgId, created.id],
      );
      const item = await c.query<{ status: string; received_file_ids: string[]; received_at: Date | null }>(
        `SELECT status, received_file_ids, received_at FROM ludy_finance.document_request_item WHERE org_id = $1 AND id = $2`,
        [orgId, firstItemId],
      );
      return { file: f.rows[0], req: req.rows[0], item: item.rows[0] };
    });
    expect(fileCheck.file).toBeDefined();
    expect(fileCheck.file!.source).toBe('upload');
    expect(fileCheck.file!.upload_entity_id).toBe(legalEntityId);
    expect(fileCheck.file!.content_type).toBe('application/pdf');
    expect(fileCheck.req!.status).toBe('partially_received');
    expect(fileCheck.req!.upload_count).toBe(1);
    expect(fileCheck.item!.status).toBe('received');
    expect(fileCheck.item!.received_file_ids).toContain(fileCheck.file!.id);
    expect(fileCheck.item!.received_at).not.toBeNull();

    // 3b. Retrying the exact same file on the same item does NOT burn uploadCount
    const upload1Retry = await postUpload({
      token,
      itemId: firstItemId,
      fileBytes: PDF_BYTES,
      filename: 'hoa-don-001.pdf',
      mimeType: 'application/pdf',
    });
    expect(upload1Retry.status).toBe(201);
    const body1Retry = await upload1Retry.json();
    expect(body1Retry).toEqual({
      uploaded: true,
      itemId: firstItemId,
      uploadCount: 1,
      maxUploads: 2,
    });

    // 4. Valid XML general upload (no itemId) -> 201, appends to general_file_ids, reaches cap (2/2)
    const upload2 = await postUpload({
      token,
      fileBytes: XML_BYTES,
      filename: 'einvoice.xml',
      mimeType: 'application/xml',
    });
    expect(upload2.status).toBe(201);
    const body2 = await upload2.json();
    expect(body2).toMatchObject({ uploaded: true, itemId: null, uploadCount: 2, maxUploads: 2 });

    // 5. Third upload rejected by maxUploads cap (422 DOCUMENT_REQUEST_UPLOAD_LIMIT)
    const upload3 = await postUpload({
      token,
      fileBytes: PNG_BYTES,
      filename: 'receipt.png',
      mimeType: 'image/png',
    });
    expect(upload3.status).toBe(422);
    expect((await upload3.json()).code).toBe('DOCUMENT_REQUEST_UPLOAD_LIMIT');

    // 6. Auto-close handoff: received -> matched, request -> completed, public link now returns opaque 404
    const adminPool = createPool({ connectionString: adminUrl, max: 2 });
    const adminDb = createDb(adminPool);
    try {
      await adminDb.transaction().execute(async (trx) => {
        await autoCloseDocumentRequestsForBankLines(trx, orgId, bankLineIds);
      });
    } finally {
      await adminPool.end();
    }

    const finalReq = await admin(async (c) => {
      const r = await c.query<{ status: string }>(
        `SELECT status FROM ludy_finance.document_request WHERE org_id = $1 AND id = $2`,
        [orgId, created.id],
      );
      const items = await c.query<{ status: string }>(
        `SELECT status FROM ludy_finance.document_request_item WHERE org_id = $1 AND request_id = $2`,
        [orgId, created.id],
      );
      return { status: r.rows[0]!.status, itemStatuses: items.rows.map((i) => i.status) };
    });
    expect(finalReq.status).toBe('completed');
    expect(finalReq.itemStatuses).toEqual(['matched', 'matched']);

    // Completed request link is now dead -> opaque 404, and link_revoke rejects with 404
    expect((await postView({ token })).status).toBe(404);
    await expect(
      rt.execute('finance.document_request.link_revoke', { requestId: created.id }, { actor: asUser(ownerId), orgId }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('enforces cross-org isolation, le_scope isolation, link_revoke guards, and ludy_app-only upload definer', async () => {
    const orgA = await setupOrg('isoA');
    const orgB = await setupOrg('isoB');
    const linesA = await seedBankLines(orgA.orgId, orgA.legalEntityId, 1);

    // Create a second legal entity in orgA and a member scoped ONLY to legalEntity2
    const le2Id = await admin(async (c) => {
      const r = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Entity Two', 'branch', $2)
         RETURNING id`,
        [orgA.orgId, orgA.ownerId],
      );
      return r.rows[0]!.id;
    });
    const scopedMemberId = await upsertIdentity(db, {
      issuer: ISSUER,
      subject: randomUUID(),
      email: `scoped-${randomUUID().slice(0, 8)}@test.local`,
      name: 'Scoped Member',
    });
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member')`,
        [orgA.orgId, scopedMemberId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [orgA.orgId, scopedMemberId, le2Id, orgA.ownerId],
      );
    });

    const reqA = await rt.execute<{ id: string; uploadToken?: string }>(
      'finance.document_request.create',
      {
        legalEntityId: orgA.legalEntityId,
        bankLineIds: linesA,
        recipientName: 'Vendor A',
        channel: 'link',
      },
      { actor: asUser(orgA.ownerId), orgId: orgA.orgId },
    );

    // Cross-org cannot rotate or revoke orgA's request
    await expect(
      rt.execute(
        'finance.document_request.link_rotate',
        { requestId: reqA.id },
        { actor: asUser(orgB.ownerId), orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ status: 404 });

    await expect(
      rt.execute(
        'finance.document_request.link_revoke',
        { requestId: reqA.id },
        { actor: asUser(orgB.ownerId), orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // Member scoped to le2 cannot rotate or revoke le1's request (le_scope RLS)
    await expect(
      rt.execute(
        'finance.document_request.link_rotate',
        { requestId: reqA.id },
        { actor: asUser(scopedMemberId), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // Request without a link cannot be revoked (404)
    const noLinkLines = await seedBankLines(orgA.orgId, orgA.legalEntityId, 1);
    const emailReq = await rt.execute<{ id: string }>(
      'finance.document_request.create',
      {
        legalEntityId: orgA.legalEntityId,
        bankLineIds: noLinkLines,
        recipientName: 'Email Vendor',
        recipientEmail: 'email-only@example.test',
        channel: 'email',
      },
      { actor: asUser(orgA.ownerId), orgId: orgA.orgId },
    );
    await expect(
      rt.execute(
        'finance.document_request.link_revoke',
        { requestId: emailReq.id },
        { actor: asUser(orgA.ownerId), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // Cancelled request cannot be revoked (404)
    await rt.execute(
      'finance.document_request.cancel',
      { requestId: reqA.id },
      { actor: asUser(orgA.ownerId), orgId: orgA.orgId },
    );
    await expect(
      rt.execute(
        'finance.document_request.link_revoke',
        { requestId: reqA.id },
        { actor: asUser(orgA.ownerId), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ status: 404 });

    // ludy_tenant cannot execute the ludy_app-only upload SECURITY DEFINER directly
    await expect(
      admin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('SET LOCAL ROLE ludy_tenant');
          await c.query(
            `SELECT ludy_finance.document_request_public_record_upload($1, NULL, 'a.pdf', 'application/pdf', 10, $2, $3, $4)`,
            [
              sha256Hex(reqA.uploadToken!),
              sha256Hex(PDF_BYTES),
              `org/${orgA.orgId}/${sha256Hex(PDF_BYTES)}`,
              `content:${sha256Hex(PDF_BYTES)}`,
            ],
          );
        } finally {
          await c.query('ROLLBACK');
        }
      }),
    ).rejects.toMatchObject({ code: '42501' });
  });
});
