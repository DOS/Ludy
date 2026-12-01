// SPDX-License-Identifier: AGPL-3.0-only
// Quote letterhead logo authorization and token-keyed public resolver invariants (#2864, follow-up of #2858 / #2814) on PostgreSQL 17:
// - Only owner and admin may run crm.quote_setting.logo_set and crm.quote_setting.logo_remove (member and viewer are refused).
// - Cross-org files, non-library files (source <> 'social'), unsupported types, oversized files and invalid dimensions are refused,
//   and the database composite FKs (quote_setting_logo_fk, quote_seller_logo_fk) and freeze check (quote_seller_logo_ck) hold even under direct SQL.
// - ludy_crm.quote_link_logo(text) is STABLE SECURITY DEFINER with pinned search_path, executable by ludy_app alone, and returns NULL for
//   bad, unknown, revoked, expired, superseded, offboarding-org, non-social, wrong-type and cross-org tokens.
// Part of the invariant suite; it imports only package/source code under test and fixtures inside test/invariant/.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { Deal, PipelineStage, Quote, QuoteLinkCreated, QuoteSent } from '@ludy/kernel-contract';
import { Runtime, contentGeneration, fileKey, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { quoteLogo } from '../../src/quote-link.ts';
import { contextToken } from './fixtures/context-token.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1]);
const ITEM = { kind: 'item' as const, description: 'Dịch vụ tư vấn', unit: 'gói', quantity: '1', unitPrice: '1000000', vatRate: '10%' };

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return contentGeneration(sha256Hex(bytes));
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

interface TestOrg {
  orgId: string;
  owner: string;
  adminUser: string;
  member: string;
  viewer: string;
  dealId: string;
  exec: <T>(userId: string, command: string, input: unknown) => Promise<T>;
  readyDraft: () => Promise<Quote>;
  send: (quote: Quote) => Promise<QuoteSent>;
  link: (quoteId: string) => Promise<QuoteLinkCreated>;
}

suite('quote logo authorization and quote_link_logo refusals on PostgreSQL (#2864)', () => {
  const dbName = `ludy_test_quote_logo_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let appUrl = '';
  let workerUrl = '';
  const pools: pg.Pool[] = [];
  let db: Db;
  let rt: Runtime;
  const store = new MemoryStore();
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function inContext<T>(url: string, enter: ((c: pg.Client) => Promise<unknown>) | null, fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: url }, dbIds);
    await c.connect();
    try {
      await c.query('BEGIN');
      if (enter) await enter(c);
      return await fn(c);
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      await c.end();
    }
  }

  const outcome = (p: Promise<pg.QueryResult>) =>
    p.then(
      (r) => ({ rows: r.rowCount ?? 0, code: '' }),
      (error: { code?: string }) => ({ rows: -1, code: error.code ?? '?' }),
    );

  const person = (role: string) =>
    upsertIdentity(db, { issuer: 'quote-logo-inv', subject: `${role}-${randomUUID()}`, email: `${role}-${randomUUID().slice(0, 8)}@quote-logo-inv.test`, name: null });

  async function makeFile(
    orgId: string,
    bytes: Uint8Array,
    over: { source?: string; contentType?: string; size?: number; width?: number | null; height?: number | null } = {},
  ): Promise<string> {
    const sha = sha256Hex(bytes);
    const key = fileKey(orgId, sha);
    await store.put(key, bytes);
    const inserted = await admin((c) =>
      c.query<{ id: string }>(
        "INSERT INTO ludy_kernel.file (org_id, sha256, storage_key, generation, filename, content_type, size_bytes, source, image_width, image_height) VALUES ($1, $2, $3, $4, 'logo', $5, $6, $7, $8, $9) RETURNING id",
        [
          orgId,
          sha,
          key,
          contentGeneration(sha),
          over.contentType ?? 'image/png',
          over.size ?? bytes.byteLength,
          over.source ?? 'social',
          over.width === undefined ? 120 : over.width,
          over.height === undefined ? 40 : over.height,
        ],
      ),
    );
    return inserted.rows[0]!.id;
  }

  async function makeOrg(label: string): Promise<TestOrg> {
    const owner = await person(`owner-${label}`);
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty ${label}`);
    const adminUser = await person(`admin-${label}`);
    const member = await person(`member-${label}`);
    const viewer = await person(`viewer-${label}`);
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')", [orgId, adminUser, member, viewer]),
    );
    const partyId = await admin((c) =>
      c
        .query<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind, tax_code, address) VALUES ($1, 'Khách hàng', 'organization', '0312345678', '12 Lê Lợi') RETURNING id", [orgId])
        .then((r) => r.rows[0]!.id),
    );
    const exec = <T>(userId: string, command: string, input: unknown) => rt.execute<T>(command, input, { actor: asUser(userId), orgId });
    await exec<PipelineStage[]>(owner, 'crm.pipeline.setup', {});
    const deal = await exec<Deal>(member, 'crm.deal.create', { partyId, title: `Cơ hội ${label}`, amount: '1000000', expectedClose: '2026-12-31' });
    const readyDraft = async () => {
      const q = await exec<Quote>(member, 'crm.quote.save', { dealId: deal.id, lines: [] });
      return exec<Quote>(member, 'crm.quote.save', { quoteId: q.id, version: q.version, lines: [ITEM] });
    };
    const send = (quote: Quote) => exec<QuoteSent>(member, 'crm.quote.send', { quoteId: quote.id, version: quote.version, via: 'link' });
    const link = (quoteId: string) => exec<QuoteLinkCreated>(member, 'crm.quote.create_link', { quoteId });
    return { orgId, owner, adminUser, member, viewer, dealId: deal.id, exec, readyDraft, send, link };
  }

  const sqlQuoteLinkLogo = (token: string | null) =>
    inContext(appUrl, null, (c) => c.query<{ logo: Record<string, unknown> | null }>('SELECT ludy_crm.quote_link_logo($1::text) AS logo', [token]).then((r) => r.rows[0]?.logo ?? null));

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
    const pool = createDbPool({ connectionString: appUrl, max: 4 }, dbIds);
    pools.push(pool);
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  });

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('allows only owner and admin to set or remove the quote logo, and enforces file boundaries and composite FKs', async () => {
    const a = await makeOrg('A-auth');
    const b = await makeOrg('B-auth');
    const pngA = await makeFile(a.orgId, PNG_BYTES);
    const pngB = await makeFile(b.orgId, PNG_BYTES);

    // Member and viewer are refused before any settings row exists.
    await expect(a.exec(a.member, 'crm.quote_setting.logo_set', { fileId: pngA })).rejects.toMatchObject({ status: 403 });
    await expect(a.exec(a.viewer, 'crm.quote_setting.logo_set', { fileId: pngA })).rejects.toMatchObject({ status: 403 });
    expect(await admin((c) => c.query('SELECT logo_file_id FROM ludy_crm.quote_setting WHERE org_id = $1', [a.orgId]).then((r) => r.rows))).toEqual([]);

    // Owner and admin succeed.
    expect(await a.exec(a.owner, 'crm.quote_setting.logo_set', { fileId: pngA })).toMatchObject({ logoFileId: pngA });
    const jpegA = await makeFile(a.orgId, JPEG_BYTES, { contentType: 'image/jpeg' });
    expect(await a.exec(a.adminUser, 'crm.quote_setting.logo_set', { fileId: jpegA })).toMatchObject({ logoFileId: jpegA });

    // Member and viewer cannot remove an existing logo (neither via command nor via direct SQL in their user context).
    await expect(a.exec(a.member, 'crm.quote_setting.logo_remove', {})).rejects.toMatchObject({ status: 403 });
    await expect(a.exec(a.viewer, 'crm.quote_setting.logo_remove', {})).rejects.toMatchObject({ status: 403 });
    for (const userId of [a.member, a.viewer]) {
      const res = await inContext(
        appUrl,
        (c) => c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [a.orgId, contextToken(userId, a.orgId)]),
        (c) => outcome(c.query('UPDATE ludy_crm.quote_setting SET logo_file_id = NULL WHERE org_id = $1', [a.orgId])),
      );
      expect(res).toEqual({ rows: 0, code: '' });
    }
    expect(await admin((c) => c.query<{ logo_file_id: string | null }>('SELECT logo_file_id FROM ludy_crm.quote_setting WHERE org_id = $1', [a.orgId]).then((r) => r.rows[0]?.logo_file_id))).toBe(jpegA);

    // Cross-org file, non-social source, disallowed MIME type, oversized file and invalid dimensions are refused even for owner.
    await expect(a.exec(a.owner, 'crm.quote_setting.logo_set', { fileId: pngB })).rejects.toMatchObject({ code: 'QUOTE_LOGO_NOT_FOUND', status: 404 });
    await expect(a.exec(a.owner, 'crm.quote_setting.logo_set', { fileId: await makeFile(a.orgId, new Uint8Array([1, 2, 3, 4, 1]), { source: 'upload' }) })).rejects.toMatchObject({ code: 'QUOTE_LOGO_NOT_FOUND', status: 404 });
    await expect(a.exec(a.owner, 'crm.quote_setting.logo_set', { fileId: await makeFile(a.orgId, new Uint8Array([1, 2, 3, 4, 2]), { contentType: 'image/svg+xml' }) })).rejects.toMatchObject({ code: 'QUOTE_LOGO_TYPE', status: 422 });
    await expect(a.exec(a.owner, 'crm.quote_setting.logo_set', { fileId: await makeFile(a.orgId, new Uint8Array([1, 2, 3, 4, 3]), { size: 512 * 1024 + 1 }) })).rejects.toMatchObject({ code: 'QUOTE_LOGO_TOO_LARGE', status: 422 });
    await expect(a.exec(a.owner, 'crm.quote_setting.logo_set', { fileId: await makeFile(a.orgId, new Uint8Array([1, 2, 3, 4, 4]), { width: 1025, height: 100 }) })).rejects.toMatchObject({ code: 'QUOTE_LOGO_DIMENSIONS', status: 422 });
    await expect(a.exec(a.owner, 'crm.quote_setting.logo_set', { fileId: await makeFile(a.orgId, new Uint8Array([1, 2, 3, 4, 5]), { width: null, height: null }) })).rejects.toMatchObject({ code: 'QUOTE_LOGO_DIMENSIONS', status: 422 });

    // Composite FKs reject cross-org logo references even under direct SQL in owner or system context.
    const draftA = await a.readyDraft();
    const asOwnerA = <T>(fn: (c: pg.Client) => Promise<T>) =>
      inContext(appUrl, (c) => c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [a.orgId, contextToken(a.owner, a.orgId)]), fn);
    const asSystemA = <T>(fn: (c: pg.Client) => Promise<T>) => inContext(workerUrl, (c) => c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [a.orgId]), fn);
    for (const as of [asOwnerA, asSystemA]) {
      expect(await as((c) => outcome(c.query('UPDATE ludy_crm.quote_setting SET logo_file_id = $2 WHERE org_id = $1', [a.orgId, pngB])))).toEqual({ rows: -1, code: '23503' });
    }
    expect(await asSystemA((c) => outcome(c.query('UPDATE ludy_crm.quote SET seller_logo_frozen = true, seller_logo_file_id = $3 WHERE org_id = $1 AND id = $2', [a.orgId, draftA.id, pngB])))).toEqual({ rows: -1, code: '23503' });
    // Freeze CHECK refuses setting seller_logo_file_id when seller_logo_frozen is false.
    expect(await asSystemA((c) => outcome(c.query('UPDATE ludy_crm.quote SET seller_logo_frozen = false, seller_logo_file_id = $3 WHERE org_id = $1 AND id = $2', [a.orgId, draftA.id, pngA])))).toEqual({ rows: -1, code: '23514' });

    // Admin can remove the logo cleanly.
    expect(await a.exec(a.adminUser, 'crm.quote_setting.logo_remove', {})).toMatchObject({ logoFileId: null });
  });

  it('pins quote_link_logo definer grants and refuses bad, revoked, expired, superseded, offboarding and cross-org tokens', async () => {
    // Definer security properties and EXECUTE grant matrix (ludy_app alone).
    const meta = await admin((c) =>
      c.query<{ prosecdef: boolean; provolatile: string; proconfig: string[] | null }>(
        "SELECT p.prosecdef, p.provolatile, p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'ludy_crm' AND p.proname = 'quote_link_logo'",
      ),
    );
    expect(meta.rows).toHaveLength(1);
    expect(meta.rows[0]?.prosecdef).toBe(true);
    expect(meta.rows[0]?.provolatile).toBe('s');
    expect(meta.rows[0]?.proconfig).toContain('search_path=pg_catalog, pg_temp');

    const grants = await admin((c) =>
      c.query<{ role: string; can: boolean }>(
        `SELECT r.role, has_function_privilege(r.role, 'ludy_crm.quote_link_logo(text)', 'EXECUTE') AS can
         FROM (VALUES ('ludy_app'), ('ludy_worker'), ('ludy_tenant'), ('ludy_definer_tenant'), ('public')) AS r(role)`,
      ),
    );
    expect(grants.rows.map((g) => [g.role, g.can])).toEqual([
      ['ludy_app', true],
      ['ludy_worker', false],
      ['ludy_tenant', false],
      ['ludy_definer_tenant', false],
      ['public', false],
    ]);
    // Runtime check: ludy_worker cannot execute quote_link_logo directly.
    expect(await inContext(workerUrl, null, (c) => outcome(c.query('SELECT ludy_crm.quote_link_logo($1::text)', ['x'.repeat(43)])))).toEqual({ rows: -1, code: '42501' });

    const a = await makeOrg('A-token');
    const b = await makeOrg('B-token');
    const pngA = await makeFile(a.orgId, PNG_BYTES);
    const jpegB = await makeFile(b.orgId, JPEG_BYTES, { contentType: 'image/jpeg' });
    await a.exec(a.owner, 'crm.quote_setting.logo_set', { fileId: pngA });
    await b.exec(b.owner, 'crm.quote_setting.logo_set', { fileId: jpegB });

    const sentA = (await a.send(await a.readyDraft())).quote;
    const linkA = await a.link(sentA.id);
    const sentB = (await b.send(await b.readyDraft())).quote;
    const linkB = await b.link(sentB.id);

    // Positive controls: each token resolves only its own org's frozen logo bytes.
    const gotA = await quoteLogo(rt, store, { token: linkA.token });
    expect(gotA?.contentType).toBe('image/png');
    expect([...(gotA?.bytes ?? [])]).toEqual([...PNG_BYTES]);
    const gotB = await quoteLogo(rt, store, { token: linkB.token });
    expect(gotB?.contentType).toBe('image/jpeg');
    expect([...(gotB?.bytes ?? [])]).toEqual([...JPEG_BYTES]);
    expect(await sqlQuoteLinkLogo(linkA.token)).toMatchObject({ contentType: 'image/png', storageKey: expect.stringContaining(a.orgId) });
    expect(await sqlQuoteLinkLogo(linkB.token)).toMatchObject({ contentType: 'image/jpeg', storageKey: expect.stringContaining(b.orgId) });

    // Bad, malformed and unknown tokens all return NULL.
    for (const bad of [null, '', 'abc', 'x'.repeat(43), 'x'.repeat(44), `${linkA.token.slice(0, 42)}!`]) {
      expect(await sqlQuoteLinkLogo(bad), String(bad)).toBeNull();
      expect(await quoteLogo(rt, store, { token: bad }), String(bad)).toBeNull();
    }

    // A quote sent without a logo keeps returning NULL even after the org adds one later.
    await a.exec(a.owner, 'crm.quote_setting.logo_remove', {});
    const sentNoLogo = (await a.send(await a.readyDraft())).quote;
    const linkNoLogo = await a.link(sentNoLogo.id);
    await a.exec(a.owner, 'crm.quote_setting.logo_set', { fileId: pngA });
    expect(await sqlQuoteLinkLogo(linkNoLogo.token)).toBeNull();
    expect(await quoteLogo(rt, store, { token: linkNoLogo.token })).toBeNull();

    // Revoked link refusal.
    await a.exec(a.member, 'crm.quote.revoke_link', { linkId: linkA.linkId });
    expect(await sqlQuoteLinkLogo(linkA.token)).toBeNull();
    expect(await quoteLogo(rt, store, { token: linkA.token })).toBeNull();

    // Expired link refusal.
    const linkA2 = await a.link(sentA.id);
    expect(await sqlQuoteLinkLogo(linkA2.token)).not.toBeNull();
    await admin((c) =>
      c.query("UPDATE ludy_crm.quote_link SET created_at = now() - interval '3 days', expires_at = now() - interval '1 day' WHERE org_id = $1 AND id = $2", [a.orgId, linkA2.linkId]),
    );
    expect(await sqlQuoteLinkLogo(linkA2.token)).toBeNull();
    expect(await quoteLogo(rt, store, { token: linkA2.token })).toBeNull();

    // Superseded quote refusal (both via link revocation and via quote status check).
    const linkA3 = await a.link(sentA.id);
    expect(await sqlQuoteLinkLogo(linkA3.token)).not.toBeNull();
    const rev = await a.exec<Quote>(a.member, 'crm.quote.revise', { quoteId: sentA.id });
    const revSaved = await a.exec<Quote>(a.member, 'crm.quote.save', { quoteId: rev.id, version: rev.version, lines: [ITEM] });
    await a.send(revSaved);
    expect(await sqlQuoteLinkLogo(linkA3.token)).toBeNull();
    // Even if revoked_at/revoked_by were cleared on the superseded quote's link, quote_link_logo still refuses because quote status is superseded.
    await admin((c) => c.query('UPDATE ludy_crm.quote_link SET revoked_at = NULL, revoked_by = NULL WHERE org_id = $1 AND id = $2', [a.orgId, linkA3.linkId]));
    expect(await sqlQuoteLinkLogo(linkA3.token)).toBeNull();

    // Offboarding tenant refusal (org B's token stops resolving when tenant is not active).
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query("UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1", [b.orgId]);
      await c.query('COMMIT');
    });
    try {
      expect(await sqlQuoteLinkLogo(linkB.token)).toBeNull();
      expect(await quoteLogo(rt, store, { token: linkB.token })).toBeNull();
    } finally {
      await admin(async (c) => {
        await c.query('BEGIN');
        await c.query('SET LOCAL session_replication_role = replica');
        await c.query("UPDATE ludy_kernel.tenant SET status = 'active' WHERE org_id = $1", [b.orgId]);
        await c.query('COMMIT');
      });
    }
    expect(await sqlQuoteLinkLogo(linkB.token)).not.toBeNull();

    // Non-social file, non-logo content type, and sniff-mismatched bytes are refused even if pointed to directly in SQL.
    const uploadPng = await makeFile(b.orgId, new Uint8Array([...PNG_BYTES, 1]), { source: 'upload' });
    const webp = await makeFile(b.orgId, new Uint8Array([...PNG_BYTES, 2]), { contentType: 'image/webp' });
    const spoofed = await makeFile(b.orgId, new Uint8Array([...PNG_BYTES, 3]), { contentType: 'image/jpeg' });
    const pointB = (fileId: string) => admin((c) => c.query('UPDATE ludy_crm.quote SET seller_logo_file_id = $3 WHERE org_id = $1 AND id = $2', [b.orgId, sentB.id, fileId]));
    try {
      await pointB(uploadPng);
      expect(await sqlQuoteLinkLogo(linkB.token)).toBeNull();
      await pointB(webp);
      expect(await sqlQuoteLinkLogo(linkB.token)).toBeNull();
      await pointB(spoofed);
      expect(await quoteLogo(rt, store, { token: linkB.token })).toBeNull();
    } finally {
      await pointB(jpegB);
    }
  });
});
