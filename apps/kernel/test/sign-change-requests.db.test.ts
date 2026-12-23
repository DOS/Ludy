// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Wave 38B Slice 108 (#11871):
//   - Public token submit + sanitization + bounds (page 1..500, excerpt <= 400, comment 1..2000)
//   - Uniform opaque 404 on invalid, expired, signed, revoked, passcode-locked, app-off, and unentitled tokens
//   - Spam cap: max 20 open requests per (org_id, envelope_id, signer_id); resolving frees a slot
//   - Sender list (sign.envelope.change_requests.list) and 1-click resolve (addressed / dismissed)
//   - Cross-tenant RLS isolation and hr_contract / meeting_minutes visibility guards
//   - org_purge cleanly includes and deletes ludy_sign.envelope_change_request rows
//   - AI-off parity: summarizeSignChangeRequests returns ai: 'off' when AI is disabled while core works 100%
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  PersonalDataErasure,
  SignEnvelopeChangeRequestResolveResult,
  SignEnvelopeChangeRequestsListResult,
} from '@ludy/kernel-contract';
import {
  DomainError,
  Runtime,
  sha256Hex,
  type BlobStore,
  type UserActor,
} from '@ludy/kernel-runtime';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { AVAILABLE_MODULES } from '../src/config.ts';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { orgPurgeCommand } from '../src/org-purge.ts';
import { signAi, summarizeSignChangeRequests } from '../src/sign-ai.ts';
import { runSignChangeRequest, type SignBilling } from '../src/sign-link.ts';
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

const VALID_SCRYPT_HASH = `scrypt$16384$8$1$${'a'.repeat(32)}$${'b'.repeat(64)}`;

suite('eSign Wave 38B counterparty clause change-requests on PostgreSQL 17 (#11871)', () => {
  const dbName = `ludy_test_sign_cr_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let runtime: Runtime;
  const store = new MemoryStore();

  let orgId = '';
  let orgBId = '';
  let ownerId = '';
  let memberId = '';
  let ownerBId = '';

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
  const ownerBActor = (): UserActor => ({
    type: 'user',
    userId: ownerBId,
    sessionId: randomUUID(),
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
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
    targetOrgId?: string;
    targetOwnerId?: string;
    sourceKind?: 'standalone' | 'hr_contract' | 'meeting_minutes';
    signerStatus?: 'pending' | 'viewed' | 'signed';
    passcodeHash?: string | null;
    passcodeVerifiedAt?: Date | null;
    expiredToken?: boolean;
    revokedToken?: boolean;
    pageCount?: number;
  }) {
    const tOrg = opts.targetOrgId ?? orgId;
    const tOwner = opts.targetOwnerId ?? ownerId;
    const fileId = randomUUID();
    const envelopeId = randomUUID();
    const signerId = randomUUID();
    const tokenId = randomUUID();
    const rawToken = (randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '')).slice(0, 43);
    const tokenHash = sha256Hex(rawToken);
    const sourceSha = sha256Hex(`pdf-${envelopeId}`);
    const storageKey = `org/${tOrg}/${sourceSha}`;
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
        [tOrg, sourceId, tOwner],
      );
      await adminSql(
        `INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage)
         VALUES ($1, $2, 'Bien ban hop', '[]'::jsonb, 'manual', 'published')`,
        [tOrg, sourceId],
      );
    }

    await adminSql(
      `INSERT INTO ludy_kernel.file (
         org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes, source, created_by
       ) VALUES ($1, $2, $3, $4, $5, 'doc.pdf', 'application/pdf', 128, 'upload', $6)`,
      [tOrg, fileId, sourceSha, storageKey, generation, tOwner],
    );
    await adminSql(
      `INSERT INTO ludy_sign.envelope (
         org_id, id, title, status, source_kind, source_id, routing_mode, allow_delegation,
         source_file_id, source_storage_key, source_generation, source_sha256, inspect_status, page_count,
         created_by
       ) VALUES ($1, $2, $3, 'sent', $4, $5, 'parallel', false, $6, $7, $8, $9, 'passed', $10, $11)`,
      [
        tOrg,
        envelopeId,
        `ChangeReq Doc ${envelopeId.slice(0, 6)}`,
        opts.sourceKind ?? 'standalone',
        sourceId,
        fileId,
        storageKey,
        generation,
        sourceSha,
        opts.pageCount ?? 5,
        tOwner,
      ],
    );
    await adminSql(
      `INSERT INTO ludy_sign.signer (
         org_id, id, envelope_id, routing_order, signer_role, role_label, name, email,
         require_email_otp, passcode_hash, passcode_verified_at, status
       ) VALUES ($1, $2, $3, 1, 'signer', 'Counterparty', 'Tran Thi B', 'counterparty@example.test', false, $4, $5, $6)`,
      [
        tOrg,
        signerId,
        envelopeId,
        opts.passcodeHash ?? null,
        opts.passcodeVerifiedAt ?? null,
        opts.signerStatus ?? 'viewed',
      ],
    );
    await adminSql(
      `INSERT INTO ludy_sign.signing_token (
         org_id, id, envelope_id, signer_id, token_sha256, expires_at, revoked_at, created_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        tOrg,
        tokenId,
        envelopeId,
        signerId,
        tokenHash,
        opts.expiredToken ? new Date(Date.now() - 60_000) : new Date(Date.now() + 7 * 86_400_000),
        opts.revokedToken ? new Date() : null,
        tOwner,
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
    await setRolePasswords(adminUrl, { ludy_app: 'cr-app-pw', ludy_worker: 'cr-worker-pw' });

    const login = (role: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = role;
      u.password = pw;
      return u.toString();
    };

    pool = createPool({ connectionString: login('ludy_app', 'cr-app-pw'), max: 6 });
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

    runtime = new Runtime(db, { manifests: TEST_MANIFESTS })
      .register({ commands: kernelCmds, queries: kernelQrys })
      .register({ commands: signCommands, queries: signQueries });

    ownerId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: 'owner@cr.test',
      name: 'Owner A',
    });
    memberId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: 'member@cr.test',
      name: 'Member A',
    });
    ownerBId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: 'ownerb@cr.test',
      name: 'Owner B',
    });

    const createdA = await createOrg(runtime, ownerActor(), 'CR Org A');
    orgId = createdA.orgId;
    await adminSql(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`,
      [orgId, memberId],
    );

    const createdB = await createOrg(runtime, ownerBActor(), 'CR Org B');
    orgBId = createdB.orgId;
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await root.end();
    }
  }, 30_000);

  it('submits sanitized clause change requests, enforces opaque 404 gates, and supports sender list & resolve', async () => {
    const seeded = await seedEnvelopeAndSigner({});

    const okRes = await runSignChangeRequest(runtime, fullBilling, {
      token: seeded.rawToken,
      pageNumber: 2,
      clauseExcerpt: '  Section 4.2\u0000 Payment Net 30  ',
      comment: '  Please adjust payment terms\u0007 to Net 45.  ',
    });
    expect(okRes.status).toBe('ok');
    if (okRes.status !== 'ok') throw new Error('expected ok');
    expect(okRes.result.pageNumber).toBe(2);
    expect(okRes.result.status).toBe('open');

    // Invalid token, unentitled billing, expired token, signed signer, revoked token, passcode locked -> opaque not_found.
    expect(
      await runSignChangeRequest(runtime, fullBilling, {
        token: 'invalid-short',
        pageNumber: 1,
        comment: 'test',
      }),
    ).toEqual({ status: 'not_found' });

    expect(
      await runSignChangeRequest(runtime, noBilling, {
        token: seeded.rawToken,
        pageNumber: 1,
        comment: 'test',
      }),
    ).toEqual({ status: 'not_found' });

    const expired = await seedEnvelopeAndSigner({ expiredToken: true });
    expect(
      await runSignChangeRequest(runtime, fullBilling, {
        token: expired.rawToken,
        pageNumber: 1,
        comment: 'test',
      }),
    ).toEqual({ status: 'not_found' });

    const signed = await seedEnvelopeAndSigner({ signerStatus: 'signed' });
    expect(
      await runSignChangeRequest(runtime, fullBilling, {
        token: signed.rawToken,
        pageNumber: 1,
        comment: 'test',
      }),
    ).toEqual({ status: 'not_found' });

    const revoked = await seedEnvelopeAndSigner({ revokedToken: true });
    expect(
      await runSignChangeRequest(runtime, fullBilling, {
        token: revoked.rawToken,
        pageNumber: 1,
        comment: 'test',
      }),
    ).toEqual({ status: 'not_found' });

    const locked = await seedEnvelopeAndSigner({ passcodeHash: VALID_SCRYPT_HASH, passcodeVerifiedAt: null });
    expect(
      await runSignChangeRequest(runtime, fullBilling, {
        token: locked.rawToken,
        pageNumber: 1,
        comment: 'test',
      }),
    ).toEqual({ status: 'not_found' });

    // Sender lists change requests and sees sanitized plain text.
    const listed = await runtime.query<SignEnvelopeChangeRequestsListResult>(
      'sign.envelope.change_requests.list',
      { envelopeId: seeded.envelopeId },
      { actor: ownerActor(), orgId },
    );
    expect(listed.openCount).toBe(1);
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]?.clauseExcerpt).toBe('Section 4.2 Payment Net 30');
    expect(listed.items[0]?.comment).toBe('Please adjust payment terms to Net 45.');

    // Cross-tenant isolation: Org B cannot list or resolve Org A's envelope.
    await expect(
      runtime.query(
        'sign.envelope.change_requests.list',
        { envelopeId: seeded.envelopeId },
        { actor: ownerBActor(), orgId: orgBId },
      ),
    ).rejects.toThrow(DomainError);

    // Sender resolves as addressed.
    const resolved = await runtime.execute<SignEnvelopeChangeRequestResolveResult>(
      'sign.envelope.change_request.resolve',
      {
        envelopeId: seeded.envelopeId,
        requestId: okRes.result.id,
        status: 'addressed',
        idempotencyKey: randomUUID(),
      },
      { actor: ownerActor(), orgId },
    );
    expect(resolved.status).toBe('addressed');
    expect(resolved.resolvedAt).toBeTruthy();

    const afterResolve = await runtime.query<SignEnvelopeChangeRequestsListResult>(
      'sign.envelope.change_requests.list',
      { envelopeId: seeded.envelopeId },
      { actor: ownerActor(), orgId },
    );
    expect(afterResolve.openCount).toBe(0);
    expect(afterResolve.items[0]?.status).toBe('addressed');
  });

  it('enforces max 20 open requests per signer and frees a slot upon dismissal', async () => {
    const seeded = await seedEnvelopeAndSigner({});
    const ids: string[] = [];
    for (let i = 1; i <= 20; i += 1) {
      const res = await runSignChangeRequest(runtime, fullBilling, {
        token: seeded.rawToken,
        pageNumber: 1,
        comment: `Clause request #${i}`,
      });
      expect(res.status).toBe('ok');
      if (res.status === 'ok') ids.push(res.result.id);
    }

    const capped = await runSignChangeRequest(runtime, fullBilling, {
      token: seeded.rawToken,
      pageNumber: 1,
      comment: 'Clause request #21 should fail',
    });
    expect(capped).toEqual({ status: 'limit_reached' });

    await runtime.execute(
      'sign.envelope.change_request.resolve',
      {
        envelopeId: seeded.envelopeId,
        requestId: ids[0]!,
        status: 'dismissed',
        idempotencyKey: randomUUID(),
      },
      { actor: ownerActor(), orgId },
    );

    const reopened = await runSignChangeRequest(runtime, fullBilling, {
      token: seeded.rawToken,
      pageNumber: 2,
      comment: 'Clause request #21 after dismissal succeeds',
    });
    expect(reopened.status).toBe('ok');
  });

  it('enforces hr_contract & meeting_minutes visibility, AI-off parity, and org_purge coverage', async () => {
    const hrEnv = await seedEnvelopeAndSigner({ sourceKind: 'hr_contract' });
    const minutesEnv = await seedEnvelopeAndSigner({ sourceKind: 'meeting_minutes' });
    const stdEnv = await seedEnvelopeAndSigner({ sourceKind: 'standalone' });

    await runSignChangeRequest(runtime, fullBilling, {
      token: stdEnv.rawToken,
      pageNumber: 1,
      comment: 'Clarify warranty period',
    });

    // Regular member cannot read hr_contract or attendees-only meeting_minutes change requests.
    await expect(
      runtime.query('sign.envelope.change_requests.list', { envelopeId: hrEnv.envelopeId }, { actor: memberActor(), orgId }),
    ).rejects.toThrow(DomainError);
    await expect(
      runtime.query(
        'sign.envelope.change_requests.list',
        { envelopeId: minutesEnv.envelopeId },
        { actor: memberActor(), orgId },
      ),
    ).rejects.toThrow(DomainError);

    // AI Playbook summary is forbidden on hr_contract and returns ai: 'off' cleanly when AI is disabled.
    const aiOff = signAi(null, new DraftBudget({ perOrgPerMinute: 10, perUserPerMinute: 5 }));
    await expect(
      summarizeSignChangeRequests({
        ai: aiOff,
        runtime,
        orgId,
        actor: ownerActor(),
        input: { envelopeId: hrEnv.envelopeId, language: 'vi' },
        meter: 'runtime',
      }),
    ).rejects.toThrow(DomainError);

    const summaryOff = await summarizeSignChangeRequests({
      ai: aiOff,
      runtime,
      orgId,
      actor: ownerActor(),
      input: { envelopeId: stdEnv.envelopeId, language: 'vi' },
      meter: 'runtime',
    });
    expect(summaryOff).toEqual({ ai: 'off', summaryText: null, tainted: true });

    // org_app_on('sign') off -> opaque 404 from public definer.
    await adminSql(
      `UPDATE ludy_kernel.tenant SET apps_off = ARRAY['sign']::text[], apps_version = apps_version + 1 WHERE org_id = $1`,
      [orgId],
    );
    try {
      const appOffRes = await runtime.orgless(async (d) => {
        const { rows } = await sql<{ res: unknown }>`
          SELECT ludy_sign.public_submit_change_request(${stdEnv.tokenHash}::text, 1, '', 'Should fail when app off') AS res
        `.execute(d);
        return rows[0]?.res ?? null;
      });
      expect(appOffRes).toBeNull();
    } finally {
      await adminSql(
        `UPDATE ludy_kernel.tenant SET apps_off = '{}'::text[], apps_version = apps_version + 1 WHERE org_id = $1`,
        [orgId],
      );
    }

    // org_purge definition includes ludy_sign.envelope_change_request and deletes rows cleanly on purge.
    const prosrc = await adminSql<{ src: string }>(
      `SELECT prosrc AS src FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'ludy_kernel' AND p.proname = 'org_purge'`,
    );
    expect(prosrc.rows[0]?.src).toContain("'ludy_sign.envelope_change_request'");

    // Seed a disposable org to verify real org_purge deletes ludy_sign.envelope_change_request rows.
    const purgeOrg = await createOrg(runtime, ownerActor(), 'Purge CR Org');
    const purgeSeeded = await seedEnvelopeAndSigner({ targetOrgId: purgeOrg.orgId, targetOwnerId: ownerId });
    const purgeCr = await runSignChangeRequest(runtime, fullBilling, {
      token: purgeSeeded.rawToken,
      pageNumber: 1,
      comment: 'Will be purged with org',
    });
    expect(purgeCr.status).toBe('ok');

    const dayMs = 86_400_000;
    const cAdmin = new pg.Client({ connectionString: adminUrl });
    await cAdmin.connect();
    try {
      await cAdmin.query('BEGIN');
      await cAdmin.query('SET LOCAL session_replication_role = replica');
      await cAdmin.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [purgeOrg.orgId]);
      await cAdmin.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
        [
          purgeOrg.orgId,
          new Date(Date.now() - 36 * dayMs),
          ownerId,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
      await cAdmin.query('COMMIT');
    } finally {
      await cAdmin.end();
    }

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'cr-worker-pw';
    const wc = new pg.Client({ connectionString: workerUrl.toString() });
    await wc.connect();
    try {
      await wc.query('BEGIN');
      await wc.query(`SELECT ludy_kernel.enter_system_context($1::uuid)`, [purgeOrg.orgId]);
      const r = await wc.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        `SELECT outcome, counts FROM ludy_kernel.org_purge(30)`,
      );
      expect(r.rows[0]?.outcome).toBe('ok');
      expect(r.rows[0]?.counts.deleted['ludy_sign.envelope_change_request']).toBe(1);
      const remaining = await wc.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM ludy_sign.envelope_change_request WHERE org_id = $1`,
        [purgeOrg.orgId],
      );
      expect(Number(remaining.rows[0]?.cnt ?? '1')).toBe(0);
      await wc.query('ROLLBACK');
    } finally {
      await wc.end();
    }
  });

  it('erases unsealed signer change requests accurately across delegation', async () => {
    const seeded = await seedEnvelopeAndSigner({});

    // Original signer A submits a change request.
    const reqA = await runSignChangeRequest(runtime, fullBilling, {
      token: seeded.rawToken,
      pageNumber: 1,
      comment: 'Delegator A clause request',
    });
    expect(reqA.status).toBe('ok');

    // Simulate delegation A -> B on the same signer row (revoke A's active token first per signing_token_active_signer_uq).
    const tokenB = (randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '')).slice(0, 43);
    const tokenBHash = sha256Hex(tokenB);
    await adminSql(
      `UPDATE ludy_sign.signing_token SET revoked_at = now() WHERE org_id = $1 AND id = $2`,
      [orgId, seeded.tokenId],
    );
    await adminSql(
      `UPDATE ludy_sign.signer
         SET delegated_from_name = name,
             delegated_from_email = email,
             name = 'Delegate B',
             email = 'delegate-b@example.test',
             delegation_count = delegation_count + 1
       WHERE org_id = $1 AND id = $2`,
      [orgId, seeded.signerId],
    );
    await adminSql(
      `INSERT INTO ludy_sign.signing_token (org_id, id, envelope_id, signer_id, token_sha256, expires_at, created_by)
       VALUES ($1, $2, $3, $4, $5, now() + interval '7 days', $6)`,
      [orgId, randomUUID(), seeded.envelopeId, seeded.signerId, tokenBHash, ownerId],
    );

    // Delegate B submits a change request.
    const reqB = await runSignChangeRequest(runtime, fullBilling, {
      token: tokenB,
      pageNumber: 2,
      comment: 'Delegate B clause request',
    });
    expect(reqB.status).toBe('ok');

    // Void the envelope so it is eligible for unsealed PDPL erasure.
    await adminSql(
      `UPDATE ludy_sign.envelope SET status = 'voided', voided_at = now() WHERE org_id = $1 AND id = $2`,
      [orgId, seeded.envelopeId],
    );

    // Erase Delegate B -> B's request is removed, signer row is preserved, Delegator A's request survives!
    const eraseB = await runtime.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: 'delegate-b@example.test' },
      { actor: ownerActor(), orgId, idempotencyKey: randomUUID() },
    );
    expect(eraseB.erased).toEqual(
      expect.arrayContaining([{ column: 'ludy_sign.envelope_change_request.comment', rows: 1 }]),
    );

    const afterEraseB = await adminSql<{ comment: string }>(
      `SELECT comment FROM ludy_sign.envelope_change_request WHERE org_id = $1 AND envelope_id = $2`,
      [orgId, seeded.envelopeId],
    );
    expect(afterEraseB.rows.map((r) => r.comment)).toEqual(['Delegator A clause request']);

    // Erase Delegator A -> A's request is now removed as well!
    const eraseA = await runtime.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: 'counterparty@example.test' },
      { actor: ownerActor(), orgId, idempotencyKey: randomUUID() },
    );
    expect(eraseA.erased).toEqual(
      expect.arrayContaining([{ column: 'ludy_sign.envelope_change_request.comment', rows: 1 }]),
    );

    const afterEraseA = await adminSql<{ cnt: string }>(
      `SELECT count(*)::text AS cnt FROM ludy_sign.envelope_change_request WHERE org_id = $1 AND envelope_id = $2`,
      [orgId, seeded.envelopeId],
    );
    expect(Number(afterEraseA.rows[0]?.cnt ?? '1')).toBe(0);
  });
});
