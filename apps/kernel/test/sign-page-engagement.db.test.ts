// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Wave 37C Slice 105 (#11285):
//   - Passcode gate (fails closed before passcode_verified_at, succeeds after)
//   - Opaque 404 on invalid token, expired token, or unentitled org
//   - Page (1..500) and dwell (100..600000 ms) clamping + upsert accumulation
//   - Authenticated sign.envelope.engagement query (per-signer + aggregate + topPageNumber)
//   - Visibility isolation for hr_contract and attendees-only meeting_minutes
//   - org_purge cleanly deletes ludy_sign.signer_page_view rows
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { SignEnvelopeEngagementResult } from '@ludy/kernel-contract';
import {
  DomainError,
  Runtime,
  sha256Hex,
  type BlobStore,
  type UserActor,
} from '@ludy/kernel-runtime';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { AVAILABLE_MODULES } from '../src/config.ts';
import { orgPurgeCommand } from '../src/org-purge.ts';
import { runSignPageEngagement, type SignBilling } from '../src/sign-link.ts';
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

const VALID_SCRYPT_HASH = `scrypt:16384:8:1:${'a'.repeat(32)}:${'b'.repeat(64)}`;

suite('eSign Wave 37C privacy-preserving page engagement telemetry on PostgreSQL 17 (#11285)', () => {
  const dbName = `ludy_test_sign_eng_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let runtime: Runtime;
  let workerRuntime: Runtime;
  const store = new MemoryStore();

  let orgId = '';
  let ownerId = '';
  let memberId = '';

  const ownerActor = (): UserActor => ({
    type: 'user',
    userId: ownerId,
    sessionId: randomUUID(),
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const memberActor = (): UserActor => ({
    type: 'user',
    userId: memberId,
    sessionId: randomUUID(),
    aal: 'aal1',
    mfaAt: null,
  });

  const fullBilling: SignBilling = { entitlements: async () => ['full'] };
  const noBilling: SignBilling = { entitlements: async () => [] };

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

  async function seedEnvelopeAndSigner(opts: {
    sourceKind?: 'standalone' | 'hr_contract' | 'meeting_minutes';
    passcodeHash?: string | null;
    passcodeVerifiedAt?: Date | null;
    expiredToken?: boolean;
    pageCount?: number;
  }) {
    const fileId = randomUUID();
    const envelopeId = randomUUID();
    const signerId = randomUUID();
    const tokenId = randomUUID();
    const rawToken = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '').slice(0, 16);
    const tokenHash = sha256Hex(rawToken);
    const sourceSha = sha256Hex(`pdf-${envelopeId}`);
    const storageKey = `org/${orgId}/${sourceSha}`;
    const generation = `content:${sourceSha}`;

    let sourceId: string | null = null;
    if (opts.sourceKind === 'meeting_minutes') {
      sourceId = randomUUID();
      await adminSql(
        `INSERT INTO ludy_meetings.meeting (
           org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id,
           visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at,
           consent_notice_version, audio_retention_date, text_retention_date
         ) VALUES (
           $1, $2, 'Private Sync', 'vi', '2026-11-10T03:00:00Z', '2026-11-10T04:00:00Z', 3600, $3,
           'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365
         )`,
        [orgId, sourceId, ownerId],
      );
      await adminSql(
        `INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage)
         VALUES ($1, $2, 'Bien ban hop', '[]'::jsonb, 'manual', 'published')`,
        [orgId, sourceId],
      );
    }

    await adminSql(
      `INSERT INTO ludy_kernel.file (
         org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes, source, created_by
       ) VALUES ($1, $2, $3, $4, $5, 'doc.pdf', 'application/pdf', 128, 'upload', $6)`,
      [orgId, fileId, sourceSha, storageKey, generation, ownerId],
    );
    await adminSql(
      `INSERT INTO ludy_sign.envelope (
         org_id, id, title, status, source_kind, source_id, routing_mode, allow_delegation,
         source_file_id, source_storage_key, source_generation, source_sha256, inspect_status, page_count,
         created_by
       ) VALUES ($1, $2, $3, 'sent', $4, $5, 'parallel', false, $6, $7, $8, $9, 'passed', $10, $11)`,
      [
        orgId,
        envelopeId,
        `Engagement Doc ${envelopeId.slice(0, 6)}`,
        opts.sourceKind ?? 'standalone',
        sourceId,
        fileId,
        storageKey,
        generation,
        sourceSha,
        opts.pageCount ?? 5,
        ownerId,
      ],
    );
    await adminSql(
      `INSERT INTO ludy_sign.signer (
         org_id, id, envelope_id, routing_order, signer_role, role_label, name, email,
         require_email_otp, passcode_hash, passcode_verified_at, status
       ) VALUES ($1, $2, $3, 1, 'signer', 'Signer', 'Nguyen Van A', 'signer@example.test', false, $4, $5, 'viewed')`,
      [orgId, signerId, envelopeId, opts.passcodeHash ?? null, opts.passcodeVerifiedAt ?? null],
    );
    await adminSql(
      `INSERT INTO ludy_sign.signing_token (
         org_id, id, envelope_id, signer_id, token_sha256, expires_at, created_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        orgId,
        tokenId,
        envelopeId,
        signerId,
        tokenHash,
        opts.expiredToken ? new Date(Date.now() - 60_000) : new Date(Date.now() + 7 * 86_400_000),
        ownerId,
      ],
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
    await setRolePasswords(adminUrl, { ludy_app: 'eng-app-pw', ludy_worker: 'eng-worker-pw' });

    const login = (role: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = role;
      u.password = pw;
      return u.toString();
    };

    pool = createPool({ connectionString: login('ludy_app', 'eng-app-pw'), max: 6 });
    db = createDb(pool);
    workerPool = createPool({ connectionString: login('ludy_worker', 'eng-worker-pw'), max: 4 });
    workerDb = createDb(workerPool);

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

    runtime = new Runtime(db, { manifests: TEST_MANIFESTS })
      .register({ commands: kernelCmds, queries: kernelQrys })
      .register({ commands: signCommands, queries: signQueries });
    workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS })
      .register({ commands: kernelCmds, queries: kernelQrys })
      .register({ commands: signCommands, queries: signQueries });

    ownerId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: 'owner@eng.test',
      name: 'Owner',
    });
    memberId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: 'member@eng.test',
      name: 'Member',
    });
    const created = await createOrg(runtime, ownerActor(), 'Eng Org');
    orgId = created.orgId;
    await adminSql(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
      [orgId, memberId],
    );
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  }, 30_000);

  it('enforces passcode gate, opaque 404 on invalid/expired/unentitled tokens, and clamps page & dwell', async () => {
    const locked = await seedEnvelopeAndSigner({ passcodeHash: VALID_SCRYPT_HASH, passcodeVerifiedAt: null });

    // Direct SQL definer must fail closed while passcode is unverified.
    const sqlLocked = await runtime.orgless(async (d) => {
      const { rows } = await sql<{ ok: boolean }>`
        SELECT ludy_sign.public_record_page_engagement(${locked.tokenHash}::text, 2, 4000) AS ok
      `.execute(d);
      return rows[0]?.ok;
    });
    expect(sqlLocked).toBe(false);

    // HTTP helper must return opaque not_found while passcode is unverified.
    const httpLocked = await runSignPageEngagement(runtime, fullBilling, {
      token: locked.rawToken,
      pageNumber: 2,
      dwellMs: 4000,
    });
    expect(httpLocked).toEqual({ status: 'not_found' });

    // Unlock passcode -> succeeds and clamps out-of-range page/dwell values.
    await adminSql(
      `UPDATE ludy_sign.signer SET passcode_verified_at = now() WHERE org_id = $1 AND id = $2`,
      [orgId, locked.signerId],
    );

    const resLow = await runSignPageEngagement(runtime, fullBilling, {
      token: locked.rawToken,
      pageNumber: 0,
      dwellMs: 10,
    });
    expect(resLow).toEqual({ status: 'ok' });

    const resHigh = await runSignPageEngagement(runtime, fullBilling, {
      token: locked.rawToken,
      pageNumber: 999,
      dwellMs: 9_999_999,
    });
    expect(resHigh).toEqual({ status: 'ok' });

    // Second view on page 1 accumulates view_count and dwell_ms.
    const resAgain = await runSignPageEngagement(runtime, fullBilling, {
      token: locked.rawToken,
      pageNumber: 1,
      dwellMs: 2500,
    });
    expect(resAgain).toEqual({ status: 'ok' });

    // Unentitled billing returns opaque not_found.
    const unentitled = await runSignPageEngagement(runtime, noBilling, {
      token: locked.rawToken,
      pageNumber: 1,
      dwellMs: 1000,
    });
    expect(unentitled).toEqual({ status: 'not_found' });

    // Expired token returns opaque not_found.
    const expired = await seedEnvelopeAndSigner({ expiredToken: true });
    const expiredRes = await runSignPageEngagement(runtime, fullBilling, {
      token: expired.rawToken,
      pageNumber: 1,
      dwellMs: 1000,
    });
    expect(expiredRes).toEqual({ status: 'not_found' });

    // Authenticated query returns clamped & accumulated metrics with topPageNumber = 500 (600000ms > 2600ms).
    const engagement = await runtime.query<SignEnvelopeEngagementResult>(
      'sign.envelope.engagement',
      { envelopeId: locked.envelopeId },
      { actor: ownerActor(), orgId },
    );
    expect(engagement.topPageNumber).toBe(500);
    expect(engagement.totalViewCount).toBe(3);
    expect(engagement.totalDwellMs).toBe(602_600);
    expect(engagement.pages).toEqual([
      expect.objectContaining({ pageNumber: 1, viewCount: 2, dwellMs: 2600 }),
      expect.objectContaining({ pageNumber: 500, viewCount: 1, dwellMs: 600_000 }),
    ]);
    expect(engagement.signers).toHaveLength(1);
    expect(engagement.signers[0]?.topPageNumber).toBe(500);
  });

  it('enforces hr_contract and meeting_minutes visibility guards on sign.envelope.engagement', async () => {
    const hrEnv = await seedEnvelopeAndSigner({ sourceKind: 'hr_contract' });
    const minutesEnv = await seedEnvelopeAndSigner({ sourceKind: 'meeting_minutes' });

    await expect(
      runtime.query('sign.envelope.engagement', { envelopeId: hrEnv.envelopeId }, { actor: memberActor(), orgId }),
    ).rejects.toThrow(DomainError);

    await expect(
      runtime.query('sign.envelope.engagement', { envelopeId: minutesEnv.envelopeId }, { actor: memberActor(), orgId }),
    ).rejects.toThrow(DomainError);

    const ownerHr = await runtime.query<SignEnvelopeEngagementResult>(
      'sign.envelope.engagement',
      { envelopeId: hrEnv.envelopeId },
      { actor: ownerActor(), orgId },
    );
    expect(ownerHr.envelopeId).toBe(hrEnv.envelopeId);
  });

  it('removes signer_page_view rows during ludy_kernel.org_purge', async () => {
    const seeded = await seedEnvelopeAndSigner({});
    await runSignPageEngagement(runtime, fullBilling, {
      token: seeded.rawToken,
      pageNumber: 3,
      dwellMs: 12_000,
    });

    await adminSql(
      `UPDATE ludy_kernel.tenant SET status = 'offboarding', offboarding_started_at = now() - interval '40 days' WHERE org_id = $1`,
      [orgId],
    );
    const purgeResult = await workerRuntime.execute(
      'kernel.org.purge',
      { minDays: 30 },
      { actor: { type: 'system', component: 'sign.engagement.test' }, orgId },
    );
    expect(purgeResult).toBeTruthy();

    const remaining = await adminSql<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM ludy_sign.signer_page_view WHERE org_id = $1`,
      [orgId],
    );
    expect(remaining.rows[0]?.cnt).toBe('0');
  });
});
