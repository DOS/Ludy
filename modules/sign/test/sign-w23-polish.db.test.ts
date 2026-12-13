// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Wave 23 package D (#8636):
//   - #8523: sign.envelope.list returns declinedAt on declined envelopes (preserved across
//     acknowledge_decline updates) and null on non-declined envelopes, with strict tenant RLS.
//   - #8375: sign.signer.remove with onlyIfNoFields: true rejects removal with 409
//     SIGN_SIGNER_HAS_FIELDS under the envelope FOR UPDATE lock when fields exist on that signer,
//     succeeds when the signer owns 0 fields, and keeps legacy cascade removal when omitted.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelManifest,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import {
  zSignEnvelopeDetail,
  zSignEnvelopeListResult,
} from '@ludy/kernel-contract';
import {
  DomainError,
  Runtime,
  contentGeneration,
  fileKey,
  sha256Hex,
} from '@ludy/kernel-runtime';
import { signCommands, signManifest, signQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;
type SignEnvelopeListResult = z.infer<typeof zSignEnvelopeListResult>;
type SignEnvelopeDetail = z.infer<typeof zSignEnvelopeDetail>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('eSign Wave 23 polish on PostgreSQL 17 (#8636, #8523, #8375)', () => {
  const dbName = `ludy_test_sign_w23d_${Math.floor(Math.random() * 1e8)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let viewerA = '';
  let ownerB = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asWorker = { type: 'system' as const, component: 'sign.worker' };

  async function ingestPdf(actorUserId: string, orgId: string, tag: string) {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-w23d-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
    );
    const sha256 = sha256Hex(bytes);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${tag}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey: fileKey(orgId, sha256),
        generation: contentGeneration(sha256),
        source: 'sign_document',
      },
      { actor: asUser(actorUserId), orgId },
    );
    return fileId;
  }

  async function createInspectedDraft(actorUserId: string, orgId: string, title: string) {
    const fileId = await ingestPdf(actorUserId, orgId, `${title}-${randomUUID()}`);
    const created = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title,
        routingMode: 'sequential',
        sourceKind: 'standalone',
        sourceFileId: fileId,
      },
      { actor: asUser(actorUserId), orgId },
    );
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: created.envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        pages: [{ page: 1, text: `Contract ${title}` }],
      },
      { actor: asWorker, orgId },
    );
    return created.envelopeId;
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

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, {
      ludy_app: 'w23d-app-pw',
      ludy_worker: 'w23d-worker-pw',
    });

    const login = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };
    adminPool = createPool({ connectionString: adminUrl, max: 3 });
    appPool = createPool({ connectionString: login('ludy_app', 'w23d-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'w23d-worker-pw'), max: 3 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });
    workerRuntime = new Runtime(workerDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(appDb, {
      issuer: 'w23d',
      subject: 'ownerA',
      email: 'ownera@example.com',
      name: 'Owner A',
    });
    viewerA = await upsertIdentity(appDb, {
      issuer: 'w23d',
      subject: 'viewerA',
      email: 'viewera@example.com',
      name: 'Viewer A',
    });
    ownerB = await upsertIdentity(appDb, {
      issuer: 'w23d',
      subject: 'ownerB',
      email: 'ownerb@example.com',
      name: 'Owner B',
    });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Org Sign W23D A')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Org Sign W23D B')).orgId;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1::uuid, $2::uuid, 'viewer')`,
      [orgA, viewerA],
    );
  }, 120_000);

  afterAll(async () => {
    await workerPool?.end();
    await appPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const rootPool = createPool({ connectionString: ADMIN, max: 1 });
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootPool.end();
    }
  });

  it('exposes declinedAt on sign.envelope.list independently of acknowledge_decline updatedAt (#8523)', async () => {
    const declinedEnvId = await createInspectedDraft(ownerA, orgA, 'HD W23D Declined');
    const draftEnvId = await createInspectedDraft(ownerA, orgA, 'HD W23D Still Draft');

    const signer = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: declinedEnvId,
        name: 'Tran Minh Khanh',
        email: 'khanh@example.com',
        signerRole: 'signer',
        deliveryMode: 'link',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const declinedIso = '2026-11-02T09:15:00.000Z';
    await adminReplica(
      `UPDATE ludy_sign.signer
       SET status = 'declined', declined_at = $1::timestamptz, decline_reason = 'Can xem lai gia'
       WHERE org_id = $2::uuid AND id = $3::uuid`,
      [declinedIso, orgA, signer.signerId],
    );
    await adminReplica(
      `UPDATE ludy_sign.envelope
       SET status = 'declined', sent_at = '2026-11-01T08:00:00.000Z'::timestamptz, declined_at = $1::timestamptz
       WHERE org_id = $2::uuid AND id = $3::uuid`,
      [declinedIso, orgA, declinedEnvId],
    );

    // Acknowledge decline so updated_at advances past declined_at.
    await runtime.execute(
      'sign.envelope.acknowledge_decline',
      { envelopeId: declinedEnvId },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const listed = await runtime.query<SignEnvelopeListResult>(
      'sign.envelope.list',
      { search: 'HD W23D' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const parsed = zSignEnvelopeListResult.parse(listed);
    const declinedSummary = parsed.items.find((item) => item.id === declinedEnvId);
    const draftSummary = parsed.items.find((item) => item.id === draftEnvId);

    expect(declinedSummary?.status).toBe('declined');
    expect(declinedSummary?.declinedAt).toBe(declinedIso);
    expect(declinedSummary?.declineAcknowledgedAt).not.toBeNull();
    expect(declinedSummary?.updatedAt).not.toBe(declinedIso);
    expect(draftSummary?.declinedAt).toBeNull();

    // Cross-tenant RLS isolation: orgB sees zero rows.
    const otherOrgList = await runtime.query<SignEnvelopeListResult>(
      'sign.envelope.list',
      { search: 'HD W23D' },
      { actor: asUser(ownerB), orgId: orgB },
    );
    expect(otherOrgList.items).toHaveLength(0);
  });

  it('rejects sign.signer.remove with SIGN_SIGNER_HAS_FIELDS when onlyIfNoFields is true and fields exist (#8375)', async () => {
    const envelopeId = await createInspectedDraft(ownerA, orgA, 'HD W23D Remove Guard');
    const signerWithFields = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId,
        routingOrder: 1,
        signerRole: 'signer',
        name: 'Signer With Fields',
        email: 'with-fields@example.com',
        deliveryMode: 'link',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const signerWithoutFields = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId,
        routingOrder: 2,
        signerRole: 'signer',
        name: 'Signer Empty Rollback',
        email: 'empty-rollback@example.com',
        deliveryMode: 'link',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    await runtime.execute(
      'sign.field.set',
      {
        envelopeId,
        fields: [
          {
            signerId: signerWithFields.signerId,
            fieldKey: 'sig_primary',
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.15,
            yNorm: 0.7,
            wNorm: 0.25,
            hNorm: 0.06,
            label: 'Chu ky chinh',
            required: true,
            proposedByAi: false,
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // Role and tenant isolation checks first.
    await expect(
      runtime.execute(
        'sign.signer.remove',
        { envelopeId, signerId: signerWithoutFields.signerId, onlyIfNoFields: true },
        { actor: asUser(viewerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      runtime.execute(
        'sign.signer.remove',
        { envelopeId, signerId: signerWithoutFields.signerId, onlyIfNoFields: true },
        { actor: asUser(ownerB), orgId: orgB },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_ENVELOPE_NOT_FOUND', status: 404 });

    // Guarded removal on signerWithFields fails closed with 409 SIGN_SIGNER_HAS_FIELDS and preserves fields.
    let caughtError: unknown;
    try {
      await runtime.execute(
        'sign.signer.remove',
        { envelopeId, signerId: signerWithFields.signerId, onlyIfNoFields: true },
        { actor: asUser(ownerA), orgId: orgA },
      );
    } catch (err) {
      caughtError = err;
    }
    expect(caughtError).toBeInstanceOf(DomainError);
    expect(caughtError).toMatchObject({
      code: 'SIGN_SIGNER_HAS_FIELDS',
      status: 409,
    });

    const afterRefused = await runtime.query<SignEnvelopeDetail>(
      'sign.envelope.get',
      { envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(afterRefused.signers.map((s) => s.id)).toEqual([
      signerWithFields.signerId,
      signerWithoutFields.signerId,
    ]);
    expect(afterRefused.fields).toHaveLength(1);
    expect(afterRefused.fields[0]?.signerId).toBe(signerWithFields.signerId);

    // Guarded removal on signerWithoutFields succeeds while keeping signerWithFields and its field intact.
    const removedEmpty = await runtime.execute<{
      envelopeId: string;
      removedSignerId: string;
      version: number;
    }>(
      'sign.signer.remove',
      { envelopeId, signerId: signerWithoutFields.signerId, onlyIfNoFields: true },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(removedEmpty.removedSignerId).toBe(signerWithoutFields.signerId);

    const afterEmptyRemoved = await runtime.query<SignEnvelopeDetail>(
      'sign.envelope.get',
      { envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(afterEmptyRemoved.signers.map((s) => s.id)).toEqual([signerWithFields.signerId]);
    expect(afterEmptyRemoved.fields).toHaveLength(1);

    // Omitting onlyIfNoFields preserves normal sender-initiated signer + field cascade removal.
    await runtime.execute(
      'sign.signer.remove',
      { envelopeId, signerId: signerWithFields.signerId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const afterCascade = await runtime.query<SignEnvelopeDetail>(
      'sign.envelope.get',
      { envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(afterCascade.signers).toHaveLength(0);
    expect(afterCascade.fields).toHaveLength(0);
  });
});
