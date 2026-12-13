// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Wave 7 / Package W / Slice 40 (#7963):
//   - sign.envelope.signer_progress deterministic bucket classification
//     (not_opened, opened_not_signed, expiring_soon, signed)
//   - autoPaused flag for signed signers and channel availability (Email / Zalo OA)
//   - CC exclusion, active-envelope scoping, bucket filtering with full counts
//   - HR visibility & cross-org tenancy isolation
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelManifest,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import type { SignEnvelopeSignerProgressResult } from '@ludy/kernel-contract';
import { Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import {
  SIGNER_PROGRESS_ENVELOPE_SCAN_LIMIT,
  classifySignerProgressBucket,
  signCommands,
  signManifest,
  signQueries,
} from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

describe('classifySignerProgressBucket deterministic unit rules (#7963)', () => {
  const now = new Date('2026-12-10T12:00:00.000Z');

  it('classifies signed, expiring_soon, opened_not_signed, and not_opened deterministically', () => {
    expect(
      classifySignerProgressBucket({
        signerStatus: 'signed',
        viewedAt: '2026-12-10T10:00:00.000Z',
        expiresAt: '2026-12-11T12:00:00.000Z',
        now,
      }),
    ).toEqual({ bucket: 'signed', autoPaused: true });

    expect(
      classifySignerProgressBucket({
        signerStatus: 'pending',
        viewedAt: null,
        expiresAt: '2026-12-12T00:00:00.000Z',
        now,
      }),
    ).toEqual({ bucket: 'expiring_soon', autoPaused: false });

    expect(
      classifySignerProgressBucket({
        signerStatus: 'viewed',
        viewedAt: '2026-12-10T06:00:00.000Z',
        expiresAt: '2026-12-25T00:00:00.000Z',
        now,
      }),
    ).toEqual({ bucket: 'opened_not_signed', autoPaused: false });

    expect(
      classifySignerProgressBucket({
        signerStatus: 'pending',
        viewedAt: null,
        expiresAt: '2026-12-25T00:00:00.000Z',
        now,
      }),
    ).toEqual({ bucket: 'not_opened', autoPaused: false });
  });
});

suite('eSign Slice 40 signer progress tracking & auto-pause on PostgreSQL 17 (#7963)', () => {
  const dbName = `ludy_test_sign_s40_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let runtime: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let memberA = '';
  let ownerB = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function ingestPdf(actorUserId: string, orgId: string, tag: string) {
    const bytes = Uint8Array.from(
      Buffer.from(
        `%PDF-1.4\n% sign-s40-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`,
        'utf8',
      ),
    );
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(orgId, sha256);
    const generation = contentGeneration(sha256);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${tag}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey,
        generation,
        source: 'sign_document',
      },
      { actor: asUser(actorUserId), orgId },
    );
    return { fileId, sha256 };
  }

  async function adminReplica(queryText: string, params: unknown[]) {
    const client = await adminPool!.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      await client.query(queryText, params);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function createEnvelope(
    actorUserId: string,
    orgId: string,
    title: string,
    sourceKind: 'standalone' | 'hr_contract' = 'standalone',
  ): Promise<string> {
    const pdf = await ingestPdf(actorUserId, orgId, `${title.replace(/\s+/g, '-')}-${randomUUID()}`);
    const created = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title,
        routingMode: 'parallel',
        sourceKind,
        ...(sourceKind !== 'standalone' ? { sourceId: randomUUID() } : {}),
        sourceFileId: pdf.fileId,
      },
      { actor: asUser(actorUserId), orgId },
    );
    return created.envelopeId;
  }

  async function addSigner(
    actorUserId: string,
    orgId: string,
    envelopeId: string,
    name: string,
    email: string,
    options: { signerRole?: 'signer' | 'cc'; deliveryMode?: 'email' | 'link' } = {},
  ): Promise<string> {
    const res = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId,
        name,
        email,
        signerRole: options.signerRole ?? 'signer',
        deliveryMode: options.deliveryMode ?? 'email',
      },
      { actor: asUser(actorUserId), orgId },
    );
    return res.signerId;
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 's40-app-pw', ludy_worker: 's40-worker-pw' });

    const login = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };
    adminPool = createPool({ connectionString: adminUrl, max: 3 });
    appPool = createPool({ connectionString: login('ludy_app', 's40-app-pw'), max: 6 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(appDb, { issuer: 's40', subject: 'ownerA', email: 'ownera@example.com', name: 'Owner A' });
    memberA = await upsertIdentity(appDb, { issuer: 's40', subject: 'memberA', email: 'membera@example.com', name: 'Member A' });
    ownerB = await upsertIdentity(appDb, { issuer: 's40', subject: 'ownerB', email: 'ownerb@example.com', name: 'Owner B' });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Org Sign S40 A')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Org Sign S40 B')).orgId;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1::uuid, $2::uuid, 'member')`,
      [orgA, memberA],
    );
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const rootPool = createPool({ connectionString: ADMIN, max: 1 });
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootPool.end();
    }
  });

  it('classifies all 4 buckets, sets autoPaused for signed, enforces HR visibility and cross-org isolation', async () => {
    const nowMs = Date.now();
    const hoursFromNow = (h: number) => new Date(nowMs + h * 3_600_000).toISOString();
    const hoursAgo = (h: number) => new Date(nowMs - h * 3_600_000).toISOString();

    // Envelope 1: active in_progress envelope with 3 non-CC signers (not_opened, opened_not_signed, signed) + 1 CC
    const env1 = await createEnvelope(ownerA, orgA, 'Hop dong Dich vu A');
    const signerNotOpened = await addSigner(ownerA, orgA, env1, 'Nguyen Van A', 'a@example.com', { deliveryMode: 'email' });
    const signerOpened = await addSigner(ownerA, orgA, env1, 'Tran Thi B', 'b@example.com', { deliveryMode: 'link' });
    const signerSigned = await addSigner(ownerA, orgA, env1, 'Le Van C', 'c@example.com', { deliveryMode: 'email' });
    await addSigner(ownerA, orgA, env1, 'Observer CC', 'cc@example.com', { signerRole: 'cc', deliveryMode: 'email' });

    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'in_progress', sent_at = $3, expires_at = $4 WHERE org_id = $1 AND id = $2`,
      [orgA, env1, hoursAgo(48), hoursFromNow(240)],
    );
    await adminReplica(
      `UPDATE ludy_sign.signer SET status = 'pending', viewed_at = NULL WHERE org_id = $1 AND id = $2`,
      [orgA, signerNotOpened],
    );
    await adminReplica(
      `UPDATE ludy_sign.signer SET status = 'viewed', viewed_at = $3 WHERE org_id = $1 AND id = $2`,
      [orgA, signerOpened, hoursAgo(6)],
    );
    await adminReplica(
      `UPDATE ludy_sign.signer SET status = 'signed', viewed_at = $3, signed_at = $4 WHERE org_id = $1 AND id = $2`,
      [orgA, signerSigned, hoursAgo(5), hoursAgo(2)],
    );

    // Envelope 2: active sent envelope expiring in 24h (<= 72h -> expiring_soon)
    const env2 = await createEnvelope(ownerA, orgA, 'Bao gia Sap Het Han');
    const signerExpiring = await addSigner(ownerA, orgA, env2, 'Pham Thi D', 'd@example.com', { deliveryMode: 'email' });
    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'sent', sent_at = $3, expires_at = $4 WHERE org_id = $1 AND id = $2`,
      [orgA, env2, hoursAgo(24), hoursFromNow(24)],
    );
    await adminReplica(
      `UPDATE ludy_sign.signer SET status = 'pending', viewed_at = NULL WHERE org_id = $1 AND id = $2`,
      [orgA, signerExpiring],
    );

    // Envelope 3: confidential hr_contract (visible to ownerA, hidden from memberA, hasZalo must be false)
    const envHr = await createEnvelope(ownerA, orgA, 'HD Lao Dong Bao Mat', 'hr_contract');
    const signerHr = await addSigner(ownerA, orgA, envHr, 'Nhan su E', 'e@example.com', { deliveryMode: 'email' });
    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'sent', sent_at = $3, expires_at = $4 WHERE org_id = $1 AND id = $2`,
      [orgA, envHr, hoursAgo(12), hoursFromNow(240)],
    );
    await adminReplica(
      `UPDATE ludy_sign.signer SET status = 'pending', viewed_at = NULL WHERE org_id = $1 AND id = $2`,
      [orgA, signerHr],
    );

    // Envelope 4: draft envelope (must be excluded from waiting progress)
    const envDraft = await createEnvelope(ownerA, orgA, 'Ban nhap chua gui');
    await addSigner(ownerA, orgA, envDraft, 'Draft Signer', 'draft@example.com');

    // Envelope 5: orgB active envelope (must be isolated from orgA)
    const envB = await createEnvelope(ownerB, orgB, 'Hop dong Org B');
    const signerB = await addSigner(ownerB, orgB, envB, 'Khach Org B', 'orgb@example.com');
    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'sent', sent_at = $3 WHERE org_id = $1 AND id = $2`,
      [orgB, envB, hoursAgo(10)],
    );
    await adminReplica(
      `UPDATE ludy_sign.signer SET status = 'pending' WHERE org_id = $1 AND id = $2`,
      [orgB, signerB],
    );

    // Owner A sees all 5 non-CC signers across active envelopes in orgA
    const ownerRes = await runtime.query<SignEnvelopeSignerProgressResult>(
      'sign.envelope.signer_progress',
      {},
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(ownerRes.scanTruncated).toBe(false);
    expect(ownerRes.counts).toEqual({
      all: 5,
      not_opened: 2,
      opened_not_signed: 1,
      expiring_soon: 1,
      signed: 1,
    });
    expect(ownerRes.items.map((i) => i.signerId)).not.toContain(signerB);

    const byId = new Map(ownerRes.items.map((i) => [i.signerId, i]));
    expect(byId.get(signerNotOpened)).toMatchObject({
      bucket: 'not_opened',
      autoPaused: false,
      hasEmail: true,
      hasZalo: true,
    });
    expect(byId.get(signerOpened)).toMatchObject({
      bucket: 'opened_not_signed',
      autoPaused: false,
      hasEmail: false,
      hasZalo: true,
    });
    expect(byId.get(signerExpiring)).toMatchObject({
      bucket: 'expiring_soon',
      autoPaused: false,
      hasEmail: true,
      hasZalo: true,
    });
    expect(byId.get(signerSigned)).toMatchObject({
      bucket: 'signed',
      autoPaused: true,
    });
    expect(byId.get(signerHr)).toMatchObject({
      bucket: 'not_opened',
      autoPaused: false,
      hasEmail: true,
      hasZalo: false,
    });

    // Bucket filter returns only matching rows while preserving full counts
    const expiringOnly = await runtime.query<SignEnvelopeSignerProgressResult>(
      'sign.envelope.signer_progress',
      { bucket: 'expiring_soon' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(expiringOnly.items).toHaveLength(1);
    expect(expiringOnly.items[0]?.signerId).toBe(signerExpiring);
    expect(expiringOnly.counts.all).toBe(5);

    // Member A cannot see confidential hr_contract signer
    const memberRes = await runtime.query<SignEnvelopeSignerProgressResult>(
      'sign.envelope.signer_progress',
      {},
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(memberRes.counts.all).toBe(4);
    expect(memberRes.items.map((i) => i.signerId)).not.toContain(signerHr);

    // Org B sees only its own signer (strict cross-org isolation)
    const orgBRes = await runtime.query<SignEnvelopeSignerProgressResult>(
      'sign.envelope.signer_progress',
      {},
      { actor: asUser(ownerB), orgId: orgB },
    );
    expect(orgBRes.counts).toEqual({
      all: 1,
      not_opened: 1,
      opened_not_signed: 0,
      expiring_soon: 0,
      signed: 0,
    });
    expect(orgBRes.items[0]?.signerId).toBe(signerB);

    // Calling existing sign.envelope.remind updates lastRemindedAt
    await runtime.execute(
      'sign.envelope.remind',
      { envelopeId: env2, signerId: signerExpiring },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const afterRemind = await runtime.query<SignEnvelopeSignerProgressResult>(
      'sign.envelope.signer_progress',
      { bucket: 'expiring_soon' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(afterRemind.items[0]?.lastRemindedAt).not.toBeNull();
  });

  it('attributes createdBy/createdByName, filters by createdBy, and enforces HR and cross-org isolation (#8072)', async () => {
    const nowMs = Date.now();
    const hoursFromNow = (h: number) => new Date(nowMs + h * 3_600_000).toISOString();
    const hoursAgo = (h: number) => new Date(nowMs - h * 3_600_000).toISOString();

    // Member A creates an active standalone envelope in orgA
    const envMember = await createEnvelope(memberA, orgA, 'Hop dong Nhan vien A');
    const signerMember = await addSigner(memberA, orgA, envMember, 'Khach Member A', 'khach-m@example.com', {
      deliveryMode: 'email',
    });
    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'sent', sent_at = $3, expires_at = $4 WHERE org_id = $1 AND id = $2`,
      [orgA, envMember, hoursAgo(6), hoursFromNow(120)],
    );
    await adminReplica(
      `UPDATE ludy_sign.signer SET status = 'pending', viewed_at = NULL WHERE org_id = $1 AND id = $2`,
      [orgA, signerMember],
    );

    // Owner A creates a confidential hr_contract envelope in orgA
    const envOwnerHr = await createEnvelope(ownerA, orgA, 'HD Lao Dong Rieng Tu S56', 'hr_contract');
    const signerOwnerHr = await addSigner(ownerA, orgA, envOwnerHr, 'Nhan su S56', 'hr-s56@example.com', {
      deliveryMode: 'email',
    });
    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'sent', sent_at = $3, expires_at = $4 WHERE org_id = $1 AND id = $2`,
      [orgA, envOwnerHr, hoursAgo(4), hoursFromNow(120)],
    );
    await adminReplica(
      `UPDATE ludy_sign.signer SET status = 'pending', viewed_at = NULL WHERE org_id = $1 AND id = $2`,
      [orgA, signerOwnerHr],
    );

    // Full org query attributes createdBy and createdByName for both ownerA and memberA
    const fullRes = await runtime.query<SignEnvelopeSignerProgressResult>(
      'sign.envelope.signer_progress',
      {},
      { actor: asUser(ownerA), orgId: orgA },
    );
    const byId = new Map(fullRes.items.map((item) => [item.signerId, item]));
    expect(byId.get(signerMember)).toMatchObject({
      createdBy: memberA,
      createdByName: 'Member A',
    });
    expect(byId.get(signerOwnerHr)).toMatchObject({
      createdBy: ownerA,
      createdByName: 'Owner A',
    });

    // Filtering by createdBy = memberA returns only Member A's envelope signers
    const memberOnlyRes = await runtime.query<SignEnvelopeSignerProgressResult>(
      'sign.envelope.signer_progress',
      { createdBy: memberA },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(memberOnlyRes.counts.all).toBe(1);
    expect(memberOnlyRes.items).toHaveLength(1);
    expect(memberOnlyRes.items[0]).toMatchObject({
      signerId: signerMember,
      createdBy: memberA,
      createdByName: 'Member A',
    });

    // Member A filtering by createdBy = ownerA still cannot see confidential hr_contract signers
    const memberViewingOwnerRes = await runtime.query<SignEnvelopeSignerProgressResult>(
      'sign.envelope.signer_progress',
      { createdBy: ownerA },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(memberViewingOwnerRes.items.every((item) => item.createdBy === ownerA)).toBe(true);
    expect(memberViewingOwnerRes.items.map((item) => item.signerId)).not.toContain(signerOwnerHr);

    // Cross-org isolation: filtering by ownerB inside orgA returns empty
    const crossOrgRes = await runtime.query<SignEnvelopeSignerProgressResult>(
      'sign.envelope.signer_progress',
      { createdBy: ownerB },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(crossOrgRes.items).toHaveLength(0);
    expect(crossOrgRes.counts.all).toBe(0);
    expect(crossOrgRes.scanTruncated).toBe(false);
  });

  it('sets scanTruncated only when active envelopes exceed the 500-envelope scan limit (#8588)', async () => {
    expect(SIGNER_PROGRESS_ENVELOPE_SCAN_LIMIT).toBe(500);
    const orgCap = (await createOrg(runtime, asUser(ownerA), 'Org Sign Cap 500')).orgId;
    const pdf = await ingestPdf(ownerA, orgCap, `cap-500-${randomUUID()}`);
    const storageKey = fileKey(orgCap, pdf.sha256);
    const generation = contentGeneration(pdf.sha256);

    await adminReplica(
      `INSERT INTO ludy_sign.envelope (
         org_id, title, status, routing_mode, source_kind,
         source_file_id, source_storage_key, source_generation, source_sha256,
         inspect_status, sent_at, created_by
       )
       SELECT
         $1::uuid,
         'Cap env ' || gs::text,
         'sent',
         'parallel',
         'standalone',
         $2::uuid,
         $3::text,
         $4::text,
         $5::text,
         'passed',
         pg_catalog.now() - pg_catalog.make_interval(mins => gs),
         $6::uuid
       FROM pg_catalog.generate_series(1, $7::int) AS gs`,
      [orgCap, pdf.fileId, storageKey, generation, pdf.sha256, ownerA, SIGNER_PROGRESS_ENVELOPE_SCAN_LIMIT],
    );

    const atLimit = await runtime.query<SignEnvelopeSignerProgressResult>(
      'sign.envelope.signer_progress',
      {},
      { actor: asUser(ownerA), orgId: orgCap },
    );
    expect(atLimit.scanTruncated).toBe(false);

    // Adding the 501st active envelope crosses the 500 scan cap and sets scanTruncated: true.
    const extraEnv = await createEnvelope(ownerA, orgCap, 'Cap env 501');
    const extraSigner = await addSigner(ownerA, orgCap, extraEnv, 'Signer 501', 's501@example.com');
    await adminReplica(
      `UPDATE ludy_sign.envelope SET status = 'sent', sent_at = pg_catalog.now() WHERE org_id = $1 AND id = $2`,
      [orgCap, extraEnv],
    );
    await adminReplica(
      `UPDATE ludy_sign.signer SET status = 'pending' WHERE org_id = $1 AND id = $2`,
      [orgCap, extraSigner],
    );

    const overLimit = await runtime.query<SignEnvelopeSignerProgressResult>(
      'sign.envelope.signer_progress',
      {},
      { actor: asUser(ownerA), orgId: orgCap },
    );
    expect(overLimit.scanTruncated).toBe(true);
    expect(overLimit.counts.all).toBe(1);
    expect(overLimit.items[0]?.signerId).toBe(extraSigner);
  });
});
