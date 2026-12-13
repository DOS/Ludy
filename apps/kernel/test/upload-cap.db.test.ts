// SPDX-License-Identifier: AGPL-3.0-only
// The per-org daily upload cap on PostgreSQL 17 (#7253): kernel.file.upload.admit counts the bytes members upload over a
// sliding 24 hours before a path writes a blob, reserves them under a per-org lock, refuses past the limit with
// UPLOAD_LIMIT_REACHED and a Vietnamese message that says when uploads open again, and adds nothing for a file the org
// already stores. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { MAX_ORG_USAGE_INTEGER_BYTES, admitUploadCommand, buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, fileKey, sha256Hex, type UserActor } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('the per-org upload cap on PostgreSQL (#7253)', () => {
  const dbName = `ludy_test_upload_cap_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  const MB = 1024 * 1024;
  // A cap of 10 MB, so the cases stay small.
  const LIMIT = 10 * MB;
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

  async function org(): Promise<{ orgId: string; owner: string }> {
    const owner = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-${randomUUID().slice(0, 8)}@upload.test`, name: null });
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    return { orgId, owner };
  }

  const admit = (o: { orgId: string; owner: string }, sizeBytes: number, sha256?: string) =>
    rt.execute<{ counted: boolean }>('kernel.file.upload.admit', { sizeBytes, ...(sha256 === undefined ? {} : { sha256 }) }, { actor: asUser(o.owner), orgId: o.orgId });
  const usedBytes = (orgId: string) =>
    admin(async (c) => Number((await c.query<{ s: string }>("SELECT coalesce(sum(amount), 0)::text AS s FROM ludy_kernel.org_usage WHERE org_id = $1 AND metric = 'upload_bytes'", [orgId])).rows[0]?.s ?? '0'));
  const usedAgo = (orgId: string, amount: number, hoursAgo: number) =>
    admin((c) => c.query("INSERT INTO ludy_kernel.org_usage (org_id, metric, amount, created_at) VALUES ($1, 'upload_bytes', $2, now() - make_interval(secs => $3 * 3600))", [orgId, amount, hoursAgo]));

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
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    pool = createPool({ connectionString: app.toString(), max: 8 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: buildKernelCommands({ uploadBytesPerDay: String(LIMIT) }),
      queries: kernelQueries({ inboundDomain: 'in.test' }),
    });
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('counts what it admits and refuses past the limit, in Vietnamese, with when uploads open again', async () => {
    const o = await org();
    expect(await admit(o, 6 * MB)).toEqual({ counted: true });
    expect(await admit(o, 4 * MB)).toEqual({ counted: true });
    expect(await usedBytes(o.orgId)).toBe(10 * MB);

    const refusal = await admit(o, 1).catch((error: unknown) => error);
    expect(refusal).toMatchObject({ code: 'UPLOAD_LIMIT_REACHED', status: 429, details: { rule: 'upload_bytes_per_day', limitMb: 10, usedMb: 10 } });
    // It names the limit and says how long to wait; the window is 24 hours from the first use.
    const message = (refusal as Error).message;
    expect(message).toContain('10 MB trong 24 giờ');
    expect(message).toMatch(/hãy thử lại sau \d+ giờ( \d+ phút)?/);
    const wait = (refusal as { details: { retryAfterSeconds: number } }).details.retryAfterSeconds;
    expect(wait).toBeGreaterThan(23 * 3600);
    expect(wait).toBeLessThanOrEqual(24 * 3600);
    // A refusal reserves nothing.
    expect(await usedBytes(o.orgId)).toBe(10 * MB);
  });

  it('counts only the last 24 hours and says when enough of them has passed', async () => {
    const o = await org();
    await usedAgo(o.orgId, 100 * MB, 25);
    await usedAgo(o.orgId, 6 * MB, 20);
    await usedAgo(o.orgId, 4 * MB, 1);
    // 10 MB used in the window: 5 MB does not fit until the 6 MB row leaves, in about 4 hours.
    const refusal = await admit(o, 5 * MB).catch((error: unknown) => error);
    expect(refusal).toMatchObject({ code: 'UPLOAD_LIMIT_REACHED', status: 429 });
    const wait = (refusal as { details: { retryAfterSeconds: number } }).details.retryAfterSeconds;
    expect(wait).toBeGreaterThan(4 * 3600 - 120);
    expect(wait).toBeLessThan(4 * 3600 + 120);
    // 4 MB fits once the 6 MB row has left; at 3 MB it fits now only if the window holds under 7 MB.
    await expect(admit(o, 3 * MB)).rejects.toMatchObject({ code: 'UPLOAD_LIMIT_REACHED' });
    await admin((c) => c.query("DELETE FROM ludy_kernel.org_usage WHERE org_id = $1 AND amount = $2", [o.orgId, 6 * MB]));
    expect(await admit(o, 3 * MB)).toEqual({ counted: true });
  });

  it('refuses a file larger than the whole limit with no wait to offer', async () => {
    const o = await org();
    const refusal = await admit(o, 11 * MB).catch((error: unknown) => error);
    expect(refusal).toMatchObject({ code: 'UPLOAD_LIMIT_REACHED', status: 429, details: { retryAfterSeconds: null } });
    expect((refusal as Error).message).toContain('Tệp lớn hơn giới hạn');
    expect(await usedBytes(o.orgId)).toBe(0);
  });

  it('adds nothing for a file the org already stores, and counts orgs apart', async () => {
    const o = await org();
    const other = await org();
    const bytes = new TextEncoder().encode(`%PDF-1.4 ${randomUUID()}`);
    const sha256 = sha256Hex(bytes);
    await rt.execute(
      'kernel.file.ingest',
      { filename: 'a.pdf', contentType: 'application/pdf', sizeBytes: bytes.byteLength, sha256, storageKey: fileKey(o.orgId, sha256), generation: `content:${sha256}`, source: 'upload' },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    // The org is at its limit, yet the same bytes again are admitted, and not counted.
    await usedAgo(o.orgId, LIMIT, 1);
    expect(await admit(o, 4 * MB, sha256)).toEqual({ counted: false });
    expect(await usedBytes(o.orgId)).toBe(LIMIT);
    await expect(admit(o, 4 * MB, sha256Hex(new TextEncoder().encode('other bytes')))).rejects.toMatchObject({ code: 'UPLOAD_LIMIT_REACHED' });
    // The same hash in another org is that org's own file: it is counted there, and the first org's use does not touch it.
    expect(await admit(other, 4 * MB, sha256)).toEqual({ counted: true });
    expect(await usedBytes(other.orgId)).toBe(4 * MB);
  });

  it('cannot be passed by uploads that run at once: the bytes are reserved under a lock', async () => {
    const o = await org();
    // Six uploads of 4 MB race for a 10 MB cap: exactly two are admitted.
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => admit(o, 4 * MB)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    expect(results.filter((r) => r.status === 'rejected' && (r.reason as { code?: string }).code === 'UPLOAD_LIMIT_REACHED')).toHaveLength(4);
    expect(await usedBytes(o.orgId)).toBe(8 * MB);
  });

  it('is for members only: the system and a stranger are refused, and a bad size is refused as input', async () => {
    const o = await org();
    const stranger = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `x-${randomUUID().slice(0, 8)}@upload.test`, name: null });
    await expect(rt.execute('kernel.file.upload.admit', { sizeBytes: 1 }, { actor: { type: 'system', component: 'test' }, orgId: o.orgId })).rejects.toMatchObject({ status: 403 });
    await expect(rt.execute('kernel.file.upload.admit', { sizeBytes: 1 }, { actor: asUser(stranger), orgId: o.orgId })).rejects.toMatchObject({ code: expect.any(String) });
    await expect(admit(o, 0)).rejects.toMatchObject({ status: 422 });
    await expect(admit(o, 1.5)).rejects.toMatchObject({ status: 422 });
    // #7274 N4: sizes >= 1e14 bytes cannot fit ludy_kernel.org_usage.amount numeric(20, 6); reject as 422 instead of 500 overflow.
    await expect(admit(o, MAX_ORG_USAGE_INTEGER_BYTES + 1)).rejects.toMatchObject({ status: 422 });
    expect(() => admitUploadCommand(String(MAX_ORG_USAGE_INTEGER_BYTES + 1))).toThrow(/14 digits/);
    expect(await usedBytes(o.orgId)).toBe(0);
  });

  it('refuses kernel.file.upload.begin staging grants once the org is at or over its cap, without creating a grant or counting usage (#7263)', async () => {
    const o = await org();
    const begin = () => rt.execute<{ uploadId: string; stagingKey: string; maxBytes: number }>('kernel.file.upload.begin', { purpose: 'document' }, { actor: asUser(o.owner), orgId: o.orgId });
    const grantCount = () =>
      admin(async (c) => Number((await c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_kernel.file_upload WHERE org_id = $1', [o.orgId])).rows[0]?.n ?? '0'));

    // One byte under the cap still allows opening a staging grant.
    await usedAgo(o.orgId, LIMIT - 1, 1);
    const openGrant = await begin();
    expect(openGrant.uploadId).toMatch(/^[0-9a-f-]{36}$/);
    expect(await grantCount()).toBe(1);

    // Reaching the cap closes kernel.file.upload.begin with UPLOAD_LIMIT_REACHED and Retry-After metadata.
    expect(await admit(o, 1)).toEqual({ counted: true });
    const refusal = await begin().catch((error: unknown) => error);
    expect(refusal).toMatchObject({ code: 'UPLOAD_LIMIT_REACHED', status: 429, details: { rule: 'upload_bytes_per_day', limitMb: 10, usedMb: 10 } });
    expect((refusal as { details: { retryAfterSeconds: number } }).details.retryAfterSeconds).toBeGreaterThan(0);
    // Read-only check: no staging grant row and no extra usage row were written.
    expect(await grantCount()).toBe(1);
    expect(await usedBytes(o.orgId)).toBe(LIMIT);

    // Once the older usage leaves the 24-hour window, begin succeeds again.
    await admin((c) => c.query("DELETE FROM ludy_kernel.org_usage WHERE org_id = $1 AND metric = 'upload_bytes'", [o.orgId]));
    const reopened = await begin();
    expect(reopened.uploadId).toMatch(/^[0-9a-f-]{36}$/);
    expect(await grantCount()).toBe(2);
  });

  it('counts browser extension and desktop meetings-scoped uploads in the shared org cap and refuses sha256 or non-meetings scopes (#7256)', async () => {
    const o = await org();
    const insertToken = async (id: string, scopes: readonly string[], client: 'extension' | 'desktop') => {
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_kernel.extension_token (org_id, id, user_id, token_hash, device_name, scopes, client, created_at, expires_at, created_by)
           VALUES ($1, $2, $3, $4, 'Test device', $5::text[], $6, now(), now() + interval '30 days', $3)`,
          [o.orgId, id, o.owner, createHash('sha256').update(randomBytes(32)).digest(), [...scopes], client],
        ),
      );
    };
    const extActor = (tokenId: string, scopes: readonly string[], client: 'extension' | 'desktop'): UserActor => ({
      type: 'user',
      userId: o.owner,
      aal: 'aal1',
      mfaAt: null,
      extension: { tokenId, scopes, client },
    });

    const extToken = randomUUID();
    const desktopToken = randomUUID();
    const notesToken = randomUUID();
    const zeroScopeDesktop = randomUUID();
    await insertToken(extToken, ['meetings'], 'extension');
    await insertToken(desktopToken, ['meetings'], 'desktop');
    await insertToken(notesToken, ['notes'], 'extension');
    await insertToken(zeroScopeDesktop, [], 'desktop');

    // Extension and desktop meetings-scoped tokens share the org's 24-hour cap with browser sessions.
    expect(await rt.execute<{ counted: boolean }>('kernel.file.upload.admit', { sizeBytes: 4 * MB }, { actor: extActor(extToken, ['meetings'], 'extension'), orgId: o.orgId })).toEqual({ counted: true });
    expect(await rt.execute<{ counted: boolean }>('kernel.file.upload.admit', { sizeBytes: 4 * MB }, { actor: extActor(desktopToken, ['meetings'], 'desktop'), orgId: o.orgId })).toEqual({ counted: true });
    expect(await usedBytes(o.orgId)).toBe(8 * MB);

    // Passing the cap is refused for both extension and desktop tokens, and reserves nothing.
    await expect(
      rt.execute('kernel.file.upload.admit', { sizeBytes: 3 * MB }, { actor: extActor(extToken, ['meetings'], 'extension'), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'UPLOAD_LIMIT_REACHED', status: 429 });
    await expect(
      rt.execute('kernel.file.upload.admit', { sizeBytes: 3 * MB }, { actor: extActor(desktopToken, ['meetings'], 'desktop'), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'UPLOAD_LIMIT_REACHED', status: 429 });
    expect(await usedBytes(o.orgId)).toBe(8 * MB);

    // Defense-in-depth: extension/desktop actors cannot pass sha256 (even for a file already stored in the org).
    const existingBytes = new TextEncoder().encode(`%PDF-1.4 ${randomUUID()}`);
    const existingHash = sha256Hex(existingBytes);
    await rt.execute(
      'kernel.file.ingest',
      { filename: 'stored.pdf', contentType: 'application/pdf', sizeBytes: existingBytes.byteLength, sha256: existingHash, storageKey: fileKey(o.orgId, existingHash), generation: `content:${existingHash}`, source: 'upload' },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    await expect(
      rt.execute('kernel.file.upload.admit', { sizeBytes: 1 * MB, sha256: existingHash }, { actor: extActor(extToken, ['meetings'], 'extension'), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403, details: { rule: 'extension_scope' } });
    await expect(
      rt.execute('kernel.file.upload.admit', { sizeBytes: 1 * MB, sha256: existingHash }, { actor: extActor(desktopToken, ['meetings'], 'desktop'), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403, details: { rule: 'extension_scope' } });

    // Non-meetings extension and zero-scope desktop tokens stay refused.
    await expect(
      rt.execute('kernel.file.upload.admit', { sizeBytes: 1024 }, { actor: extActor(notesToken, ['notes'], 'extension'), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403, details: { rule: 'extension_scope' } });
    await expect(
      rt.execute('kernel.file.upload.admit', { sizeBytes: 1024 }, { actor: extActor(zeroScopeDesktop, [], 'desktop'), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403, details: { rule: 'extension_scope' } });

    // Audit rows name the extension/desktop token on ok admissions.
    const audited = await admin(async (c) =>
      (await c.query<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event WHERE command = 'kernel.file.upload.admit' AND org_id = $1 AND outcome = 'ok'`,
        [o.orgId],
      )).rows.map((r) => r.detail.extensionToken),
    );
    expect(audited).toEqual(expect.arrayContaining([extToken, desktopToken]));
  });
});
