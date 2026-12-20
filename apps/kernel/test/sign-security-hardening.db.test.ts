// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 security regression tests for eSign Wave 36A (#10561):
//   - P0 Embedded Signing cross-tenant CSP / org binding (embedOrgSlug must match token org AND embed_enabled = true)
//   - P1 Signer passcode gate on 2-arg email public_request_otp and public_verify_otp (Node + SQL definers)
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, sha256Hex, type BlobStore, type UserActor } from '@ludy/kernel-runtime';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { AVAILABLE_MODULES } from '../src/config.ts';
import { orgPurgeCommand } from '../src/org-purge.ts';
import { runSignOtpRequest, runSignOtpVerify, runSignView, type SignBilling } from '../src/sign-link.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const found = this.blobs.get(key);
    if (!found) throw new Error(`missing blob: ${key}`);
    return found;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

suite('eSign Wave 36A P0 security hardening on PostgreSQL 17 (#10561)', () => {
  const dbName = `ludy_test_sign_sec36a_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let runtime: Runtime;
  const store = new MemoryStore();
  const billing: SignBilling = {
    entitlements: async () => AVAILABLE_MODULES,
  };

  let victimOrgId = '';
  let attackerOrgId = '';
  let victimOwnerId = '';
  let attackerOwnerId = '';
  const victimSlug = 'victim-embed-org';
  const attackerSlug = 'attacker-embed-org';

  const actorFor = (userId: string): UserActor => ({
    type: 'user',
    userId,
    sessionId: randomUUID(),
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function adminSql<R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    params: unknown[] = [],
  ): Promise<pg.QueryResult<R>> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await client.query<R>(text, params);
    } finally {
      await client.end();
    }
  }

  async function seedSignerToken(opts: {
    orgId: string;
    ownerId: string;
    requireEmailOtp?: boolean;
    passcodeHash?: string | null;
  }) {
    const fileId = randomUUID();
    const envelopeId = randomUUID();
    const signerId = randomUUID();
    const tokenId = randomUUID();
    const rawToken = randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(rawToken);
    const sourceSha = sha256Hex(`pdf-${envelopeId}`);
    const storageKey = `org/${opts.orgId}/${sourceSha}`;
    const generation = `content:${sourceSha}`;

    await adminSql(
      `INSERT INTO ludy_kernel.file (
         org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes, source, created_by
       ) VALUES ($1, $2, $3, $4, $5, 'doc.pdf', 'application/pdf', 128, 'upload', $6)`,
      [opts.orgId, fileId, sourceSha, storageKey, generation, opts.ownerId],
    );
    await adminSql(
      `INSERT INTO ludy_sign.envelope (
         org_id, id, title, status, source_kind, routing_mode, allow_delegation,
         source_file_id, source_storage_key, source_generation, source_sha256, inspect_status, page_count,
         created_by
       ) VALUES ($1, $2, 'Hop dong bao mat', 'sent', 'standalone', 'parallel', false, $3, $4, $5, $6, 'passed', 1, $7)`,
      [opts.orgId, envelopeId, fileId, storageKey, generation, sourceSha, opts.ownerId],
    );
    await adminSql(
      `INSERT INTO ludy_sign.signer (
         org_id, id, envelope_id, routing_order, signer_role, role_label, name, email,
         require_email_otp, passcode_hash, status
       ) VALUES ($1, $2, $3, 1, 'signer', 'Signer', 'Nguyen Van A', 'signer@example.test', $4, $5, 'pending')`,
      [opts.orgId, signerId, envelopeId, opts.requireEmailOtp ?? false, opts.passcodeHash ?? null],
    );
    await adminSql(
      `INSERT INTO ludy_sign.signing_token (
         org_id, id, envelope_id, signer_id, token_sha256, expires_at, created_by
       ) VALUES ($1, $2, $3, $4, $5, now() + interval '7 days', $6)`,
      [opts.orgId, tokenId, envelopeId, signerId, tokenHash, opts.ownerId],
    );
    return { envelopeId, signerId, tokenId, rawToken, tokenHash };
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
    await setRolePasswords(adminUrl, { ludy_app: 'sec36a-app-pw', ludy_worker: 'sec36a-worker-pw' });

    const login = (role: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = role;
      u.password = pw;
      return u.toString();
    };

    pool = createPool({ connectionString: login('ludy_app', 'sec36a-app-pw'), max: 6 });
    db = createDb(pool);

    const kernelCmds = [
      ...buildKernelCommands({ shippedModules: AVAILABLE_MODULES }),
      orgPurgeCommand({ store }),
    ];
    const kernelQrys = kernelQueries({
      inboundDomain: null,
      apps: {
        shipped: AVAILABLE_MODULES,
        deployment: AVAILABLE_MODULES,
        entitlements: async () => AVAILABLE_MODULES,
      },
    });

    runtime = new Runtime(db, {
      manifests: TEST_MANIFESTS,
    })
      .register({ commands: kernelCmds, queries: kernelQrys })
      .register({ commands: signCommands, queries: signQueries });

    victimOwnerId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: 'victim@sec36a.test',
      name: 'Victim Owner',
    });
    attackerOwnerId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: 'attacker@sec36a.test',
      name: 'Attacker Owner',
    });

    const victimOrg = await createOrg(runtime, actorFor(victimOwnerId), 'Victim Org');
    victimOrgId = victimOrg.orgId;
    const attackerOrg = await createOrg(runtime, actorFor(attackerOwnerId), 'Attacker Org');
    attackerOrgId = attackerOrg.orgId;

    await adminSql(`UPDATE ludy_kernel.tenant SET slug = $2 WHERE org_id = $1`, [victimOrgId, victimSlug]);
    await adminSql(`UPDATE ludy_kernel.tenant SET slug = $2 WHERE org_id = $1`, [attackerOrgId, attackerSlug]);

    // Attacker org enables embed on attacker origin; victim org keeps embed disabled initially.
    await adminSql(
      `INSERT INTO ludy_sign.brand_settings (org_id, embed_enabled, embed_allowed_origins, updated_by)
       VALUES ($1, true, ARRAY['https://attacker.example.com'], $2)
       ON CONFLICT (org_id) DO UPDATE
       SET embed_enabled = EXCLUDED.embed_enabled,
           embed_allowed_origins = EXCLUDED.embed_allowed_origins,
           updated_by = EXCLUDED.updated_by`,
      [attackerOrgId, attackerOwnerId],
    );
    await adminSql(
      `INSERT INTO ludy_sign.brand_settings (org_id, embed_enabled, embed_allowed_origins, updated_by)
       VALUES ($1, false, ARRAY[]::text[], $2)
       ON CONFLICT (org_id) DO UPDATE
       SET embed_enabled = EXCLUDED.embed_enabled,
           embed_allowed_origins = EXCLUDED.embed_allowed_origins,
           updated_by = EXCLUDED.updated_by`,
      [victimOrgId, victimOwnerId],
    );
  });

  afterAll(async () => {
    await pool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await root.end();
    }
  });

  it('rejects cross-tenant embedOrgSlug and embed_enabled=false with opaque 404 without recording view', async () => {
    const seeded = await seedSignerToken({ orgId: victimOrgId, ownerId: victimOwnerId });
    const meta = { ip: '203.0.113.10', userAgent: 'Mozilla/5.0' };

    // 1. Cross-tenant mismatch: attacker org slug with victim token fails closed with opaque 404.
    const crossTenant = await runSignView(
      runtime,
      billing,
      { token: seeded.rawToken, embedOrgSlug: attackerSlug },
      meta,
    );
    expect(crossTenant).toEqual({ status: 'not_found' });

    // 2. Same org slug but embed_enabled = false also fails closed with opaque 404.
    const embedDisabled = await runSignView(
      runtime,
      billing,
      { token: seeded.rawToken, embedOrgSlug: victimSlug },
      meta,
    );
    expect(embedDisabled).toEqual({ status: 'not_found' });

    // Neither rejected embed attempt should have transitioned signer to viewed.
    const signerRow = await adminSql<{ status: string }>(
      `SELECT status FROM ludy_sign.signer WHERE org_id = $1 AND id = $2`,
      [victimOrgId, seeded.signerId],
    );
    expect(signerRow.rows[0]?.status).toBe('pending');

    // 3. Standalone (no embedOrgSlug) still works when embed_enabled = false.
    const standalone = await runSignView(runtime, billing, { token: seeded.rawToken }, meta);
    expect(standalone.status).toBe('ok');

    // 4. Once victim enables embed_enabled = true with valid HTTPS origins, matching embedOrgSlug succeeds.
    await adminSql(
      `UPDATE ludy_sign.brand_settings
       SET embed_enabled = true, embed_allowed_origins = ARRAY['https://portal.victim.example.com']
       WHERE org_id = $1`,
      [victimOrgId],
    );
    const embedAllowed = await runSignView(
      runtime,
      billing,
      { token: seeded.rawToken, embedOrgSlug: victimSlug },
      meta,
    );
    expect(embedAllowed.status).toBe('ok');

    // Cross-tenant attacker slug STILL fails closed even after victim enables embed.
    const stillCrossTenant = await runSignView(
      runtime,
      billing,
      { token: seeded.rawToken, embedOrgSlug: attackerSlug },
      meta,
    );
    expect(stillCrossTenant).toEqual({ status: 'not_found' });
  });

  it('blocks email public_request_otp and public_verify_otp until passcode is verified (Node + SQL definers)', async () => {
    const fakeSalt = 'a'.repeat(32);
    const fakeHash = `scrypt$16384$8$1$${fakeSalt}$${'b'.repeat(64)}`;
    const seeded = await seedSignerToken({
      orgId: victimOrgId,
      ownerId: victimOwnerId,
      requireEmailOtp: true,
      passcodeHash: fakeHash,
    });
    const meta = { ip: '203.0.113.11', userAgent: 'Mozilla/5.0' };

    // 1. Node edge helpers fail closed with opaque not_found before passcode verification.
    const reqBefore = await runSignOtpRequest(runtime, billing, { token: seeded.rawToken, channel: 'email' });
    expect(reqBefore).toEqual({ status: 'not_found' });

    const verifyBefore = await runSignOtpVerify(
      runtime,
      billing,
      { token: seeded.rawToken, code: '123456' },
      meta,
    );
    expect(verifyBefore).toEqual({ status: 'not_found' });

    // 2. SQL definers directly return NULL before passcode verification (defense-in-depth).
    const sqlReqBefore = await runtime.orgless(async (conn) => {
      const { rows } = await sql<{ res: unknown }>`
        SELECT ludy_sign.public_request_otp(${seeded.tokenHash}, 'ludy.invalid') AS res
      `.execute(conn);
      return rows[0]?.res ?? null;
    });
    expect(sqlReqBefore).toBeNull();

    const sqlVerifyBefore = await runtime.orgless(async (conn) => {
      const { rows } = await sql<{ res: unknown }>`
        SELECT ludy_sign.public_verify_otp(${seeded.tokenHash}, '123456', NULL, NULL) AS res
      `.execute(conn);
      return rows[0]?.res ?? null;
    });
    expect(sqlVerifyBefore).toBeNull();

    // No OTP email should have been queued.
    const mailCountBefore = await adminSql<{ c: string }>(
      `SELECT count(*)::text AS c FROM ludy_kernel.mail_message WHERE org_id = $1 AND source = 'sign.public.request_otp'`,
      [victimOrgId],
    );
    expect(Number(mailCountBefore.rows[0]?.c ?? 0)).toBe(0);

    // 3. After passcode_verified_at is set, email OTP request and verify proceed normally.
    await adminSql(
      `UPDATE ludy_sign.signer SET passcode_verified_at = now() WHERE org_id = $1 AND id = $2`,
      [victimOrgId, seeded.signerId],
    );

    const reqAfter = await runSignOtpRequest(runtime, billing, { token: seeded.rawToken, channel: 'email' });
    expect(reqAfter.status).toBe('ok');

    const verifyAfter = await runSignOtpVerify(
      runtime,
      billing,
      { token: seeded.rawToken, code: '123456' },
      meta,
    );
    expect(verifyAfter.status).toBe('result');
  });
});
