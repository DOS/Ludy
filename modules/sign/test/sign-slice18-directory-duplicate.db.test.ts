// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Slice 18 (#7722):
//   - sign.envelope.list returns viewedAt and signedAt on recipient summaries
//   - sign.signer.directory returns deduplicated org-scoped past signers (excluding hr_contract, meeting_minutes, CC)
//   - sign.envelope.duplicate clones documents, signers (reset to waiting), and fields (layout/conditions/formulas, cleared values),
//     and rejects hr_contract & meeting_minutes with 422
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
import type {
  SignEnvelopeDuplicateResult,
  SignSignerDirectoryResult,
  zSignEnvelopeListResult,
} from '@ludy/kernel-contract';

type SignEnvelopeListResult = z.infer<typeof zSignEnvelopeListResult>;
import { Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import { signCommands, signManifest, signQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('eSign Slice 18 viewed status, signer directory & envelope duplicate on PostgreSQL 17 (#7722)', () => {
  const dbName = `ludy_test_sign_s18_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let runtime: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let memberA = '';
  let viewerA = '';
  let ownerB = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function ingestPdf(actorUserId: string, orgId: string, tag: string) {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-s18-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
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
    return { fileId, sha256, storageKey, generation };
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
  ): Promise<{ envelopeId: string; fileId: string }> {
    const pdf = await ingestPdf(actorUserId, orgId, `${title}-${randomUUID()}`);
    const created = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title,
        routingMode: 'sequential',
        sourceKind,
        ...(sourceKind !== 'standalone' ? { sourceId: randomUUID() } : {}),
        sourceFileId: pdf.fileId,
      },
      { actor: asUser(actorUserId), orgId },
    );
    return { envelopeId: created.envelopeId, fileId: pdf.fileId };
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 's18-app-pw', ludy_worker: 's18-worker-pw' });

    const login = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };
    adminPool = createPool({ connectionString: adminUrl, max: 3 });
    appPool = createPool({ connectionString: login('ludy_app', 's18-app-pw'), max: 6 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(appDb, { issuer: 's18', subject: 'ownerA', email: 'ownera@example.com', name: 'Owner A' });
    memberA = await upsertIdentity(appDb, { issuer: 's18', subject: 'memberA', email: 'membera@example.com', name: 'Member A' });
    viewerA = await upsertIdentity(appDb, { issuer: 's18', subject: 'viewerA', email: 'viewera@example.com', name: 'Viewer A' });
    ownerB = await upsertIdentity(appDb, { issuer: 's18', subject: 'ownerB', email: 'ownerb@example.com', name: 'Owner B' });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Org Sign S18 A')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Org Sign S18 B')).orgId;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1::uuid, $2::uuid, 'member'),
              ($1::uuid, $3::uuid, 'viewer')`,
      [orgA, memberA, viewerA],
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

  it('returns viewedAt and signedAt in sign.envelope.list recipient summaries', async () => {
    const { envelopeId } = await createEnvelope(ownerA, orgA, 'HD Viewed Status');
    const signer1 = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId,
        name: 'Tran Thi Hoa',
        email: 'hoa@example.com',
        signerRole: 'signer',
        deliveryMode: 'link',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const signer2 = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId,
        name: 'Le Van Binh',
        email: 'binh@example.com',
        signerRole: 'approver',
        deliveryMode: 'email',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const viewedIso = '2026-12-08T10:15:00.000Z';
    const signedIso = '2026-12-08T11:30:00.000Z';
    await adminReplica(
      `UPDATE ludy_sign.signer
       SET status = 'viewed', viewed_at = $1::timestamptz
       WHERE org_id = $2::uuid AND id = $3::uuid`,
      [viewedIso, orgA, signer1.signerId],
    );
    await adminReplica(
      `UPDATE ludy_sign.signer
       SET status = 'signed', viewed_at = $1::timestamptz, signed_at = $2::timestamptz
       WHERE org_id = $3::uuid AND id = $4::uuid`,
      [viewedIso, signedIso, orgA, signer2.signerId],
    );

    const list = await runtime.query<SignEnvelopeListResult>(
      'sign.envelope.list',
      { search: 'HD Viewed Status' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(list.items).toHaveLength(1);
    const recipients = list.items[0]!.recipients ?? [];
    expect(recipients).toHaveLength(2);
    expect(recipients[0]).toMatchObject({
      displayName: 'Tran Thi Hoa',
      status: 'viewed',
      viewedAt: viewedIso,
      signedAt: null,
    });
    expect(recipients[1]).toMatchObject({
      displayName: 'Le Van Binh',
      status: 'signed',
      viewedAt: viewedIso,
      signedAt: signedIso,
    });
  });

  it('lists deduplicated org-scoped signers in sign.signer.directory excluding hr_contract, meeting_minutes, and CC', async () => {
    const env1 = await createEnvelope(ownerA, orgA, 'HD Directory 1');
    const env2 = await createEnvelope(ownerA, orgA, 'HD Directory 2');
    const envHr = await createEnvelope(ownerA, orgA, 'HD HR Confidential', 'hr_contract');
    const envOrgB = await createEnvelope(ownerB, orgB, 'HD Org B');

    // Same signer added twice across two envelopes with different case/whitespace -> deduplicated to 1 entry
    await runtime.execute(
      'sign.signer.add',
      {
        envelopeId: env1.envelopeId,
        name: 'Nguyen Van An',
        email: 'An@Example.COM',
        phone: '0900000001',
        signerRole: 'signer',
        deliveryMode: 'link',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await runtime.execute(
      'sign.signer.add',
      {
        envelopeId: env2.envelopeId,
        name: '  nguyen van an ',
        email: 'an@example.com',
        phone: '0900000001',
        signerRole: 'approver',
        deliveryMode: 'email',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    // CC signer -> excluded
    await runtime.execute(
      'sign.signer.add',
      {
        envelopeId: env2.envelopeId,
        name: 'CC Observer Only',
        email: 'cc@example.com',
        signerRole: 'cc',
        deliveryMode: 'email',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    // HR contract signer -> excluded
    await runtime.execute(
      'sign.signer.add',
      {
        envelopeId: envHr.envelopeId,
        name: 'Secret HR Employee',
        email: 'hr-secret@example.com',
        signerRole: 'signer',
        deliveryMode: 'email',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    // Meeting minutes envelope + signer inserted via adminReplica -> excluded
    const minutesEnvId = randomUUID();
    const minutesPdf = await ingestPdf(ownerA, orgA, 'minutes-dir');
    await adminReplica(
      `INSERT INTO ludy_sign.envelope (
         org_id, id, title, status, routing_mode, source_kind, source_id,
         source_file_id, source_storage_key, source_generation, source_sha256,
         inspect_status, created_by
       ) VALUES (
         $1::uuid, $2::uuid, 'Meeting Minutes Secret', 'draft', 'sequential', 'meeting_minutes', $3::uuid,
         $4::uuid, $5, $6, $7, 'passed', $8::uuid
       )`,
      [orgA, minutesEnvId, randomUUID(), minutesPdf.fileId, minutesPdf.storageKey, minutesPdf.generation, minutesPdf.sha256, ownerA],
    );
    await adminReplica(
      `INSERT INTO ludy_sign.signer (
         org_id, envelope_id, routing_order, signer_role, name, email, delivery_mode, status
       ) VALUES ($1::uuid, $2::uuid, 1, 'signer', 'Minutes Attendee', 'minutes@example.com', 'link', 'waiting')`,
      [orgA, minutesEnvId],
    );
    // Org B signer -> isolated from Org A
    await runtime.execute(
      'sign.signer.add',
      {
        envelopeId: envOrgB.envelopeId,
        name: 'Org B Signer',
        email: 'orgb@example.org',
        signerRole: 'signer',
        deliveryMode: 'link',
      },
      { actor: asUser(ownerB), orgId: orgB },
    );

    // Viewer is forbidden
    await expect(
      runtime.query('sign.signer.directory', {}, { actor: asUser(viewerA), orgId: orgA }),
    ).rejects.toMatchObject({ status: 403 });

    // Member can read org A directory
    const dir = await runtime.query<SignSignerDirectoryResult>(
      'sign.signer.directory',
      { limit: 20 },
      { actor: asUser(memberA), orgId: orgA },
    );
    const emails = dir.items.map((item) => item.email?.toLowerCase());
    expect(emails.filter((e) => e === 'an@example.com')).toHaveLength(1);
    expect(emails).not.toContain('cc@example.com');
    expect(emails).not.toContain('hr-secret@example.com');
    expect(emails).not.toContain('minutes@example.com');
    expect(emails).not.toContain('orgb@example.org');

    // Search filters by phone/email/name
    const searchRes = await runtime.query<SignSignerDirectoryResult>(
      'sign.signer.directory',
      { search: '0900000001' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(searchRes.items).toHaveLength(1);
    expect(searchRes.items[0]!.phone).toBe('0900000001');
  });

  it('duplicates standalone envelopes with documents, signers, and fields (preserving logic, clearing values) and rejects hr_contract and meeting_minutes with 422', async () => {
    const { envelopeId, fileId } = await createEnvelope(ownerA, orgA, 'HD Dich Vu 2026');
    await adminReplica(
      `UPDATE ludy_sign.envelope
       SET inspect_status = 'passed', page_count = 2,
           page_dimensions_json = '[{"pageNumber":1,"widthPt":595,"heightPt":842},{"pageNumber":2,"widthPt":595,"heightPt":842}]'::jsonb
       WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, envelopeId],
    );
    await adminReplica(
      `UPDATE ludy_sign.envelope_document
       SET inspect_status = 'passed', page_count = 2,
           page_dimensions_json = '[{"pageNumber":1,"widthPt":595,"heightPt":842},{"pageNumber":2,"widthPt":595,"heightPt":842}]'::jsonb
       WHERE org_id = $1::uuid AND envelope_id = $2::uuid`,
      [orgA, envelopeId],
    );

    const { signerId } = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId,
        name: 'Pham Quoc Bao',
        email: 'bao@example.com',
        phone: '0912345678',
        signerRole: 'signer',
        deliveryMode: 'email',
        requireEmailOtp: true,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    await runtime.execute(
      'sign.field.set',
      {
        envelopeId,
        expectedVersion: 1,
        fields: [
          {
            signerId,
            fieldType: 'text',
            fieldKey: 'qty',
            pageNumber: 1,
            xNorm: '0.100000',
            yNorm: '0.200000',
            wNorm: '0.200000',
            hNorm: '0.050000',
            label: 'Quantity',
            required: true,
          },
          {
            signerId,
            fieldType: 'text',
            fieldKey: 'total',
            pageNumber: 1,
            xNorm: '0.400000',
            yNorm: '0.200000',
            wNorm: '0.200000',
            hNorm: '0.050000',
            label: 'Total',
            required: false,
            condition: {
              dependsOnFieldKey: 'qty',
              operator: 'is_not_empty',
            },
            formula: {
              kind: 'multiply',
              leftFieldKey: 'qty',
              rightNumber: 1000,
              decimals: 0,
            },
          },
          {
            signerId,
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: '0.100000',
            yNorm: '0.700000',
            wNorm: '0.250000',
            hNorm: '0.080000',
            label: 'Signature',
            required: true,
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // Simulate filled values + viewed/signed timestamps on the source envelope
    await adminReplica(
      `UPDATE ludy_sign.signer
       SET status = 'signed', viewed_at = now(), signed_at = now(), token_last_reminded_at = now()
       WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, signerId],
    );
    await adminReplica(
      `UPDATE ludy_sign.field
       SET value_text = '5', filled_at = now()
       WHERE org_id = $1::uuid AND envelope_id = $2::uuid AND field_key = 'qty'`,
      [orgA, envelopeId],
    );

    // Viewer cannot duplicate
    await expect(
      runtime.execute('sign.envelope.duplicate', { envelopeId }, { actor: asUser(viewerA), orgId: orgA }),
    ).rejects.toMatchObject({ status: 403 });

    // Cross-org cannot duplicate
    await expect(
      runtime.execute('sign.envelope.duplicate', { envelopeId }, { actor: asUser(ownerB), orgId: orgB }),
    ).rejects.toMatchObject({ status: 404 });

    // Owner duplicates cleanly
    const duplicated = await runtime.execute<SignEnvelopeDuplicateResult>(
      'sign.envelope.duplicate',
      { envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(duplicated.envelopeId).not.toBe(envelopeId);
    expect(duplicated.title).toBe('HD Dich Vu 2026 (Bản sao)');
    expect(duplicated.status).toBe('draft');
    expect(duplicated.inspectStatus).toBe('pending');

    const detail = await runtime.query<{
      envelope: { sourceKind: string; sourceId: string | null; sourceFileId: string | null; pageCount: number | null };
      documents: Array<{ fileId: string; pageCount: number | null }>;
      signers: Array<{
        id: string;
        name: string;
        email: string | null;
        phone: string | null;
        status: string;
        requireEmailOtp: boolean;
        viewedAt: string | null;
        signedAt: string | null;
      }>;
      fields: Array<{
        signerId: string;
        fieldKey: string | null;
        fieldType: string;
        valueText: string | null;
        filledAt: string | null;
        condition: unknown;
        formula: unknown;
      }>;
    }>('sign.envelope.get', { envelopeId: duplicated.envelopeId }, { actor: asUser(ownerA), orgId: orgA });

    expect(detail.envelope.sourceKind).toBe('standalone');
    expect(detail.envelope.sourceId).toBeNull();
    expect(detail.envelope.sourceFileId).toBe(fileId);
    expect(detail.envelope.pageCount).toBeNull();
    expect(detail.documents).toHaveLength(1);
    expect(detail.documents[0]!.fileId).toBe(fileId);

    expect(detail.signers).toHaveLength(1);
    const clonedSigner = detail.signers[0]!;
    expect(clonedSigner.id).not.toBe(signerId);
    expect(clonedSigner).toMatchObject({
      name: 'Pham Quoc Bao',
      email: 'bao@example.com',
      phone: '0912345678',
      status: 'waiting',
      requireEmailOtp: true,
      viewedAt: null,
      signedAt: null,
    });

    expect(detail.fields).toHaveLength(3);
    for (const field of detail.fields) {
      expect(field.signerId).toBe(clonedSigner.id);
      expect(field.valueText).toBeNull();
      expect(field.filledAt).toBeNull();
    }
    const totalField = detail.fields.find((f) => f.fieldKey === 'total');
    expect(totalField?.condition).toMatchObject({ dependsOnFieldKey: 'qty', operator: 'is_not_empty' });
    expect(totalField?.formula).toMatchObject({ kind: 'multiply', leftFieldKey: 'qty', rightNumber: 1000 });

    // Rejects hr_contract with 422
    const hrEnv = await createEnvelope(ownerA, orgA, 'HD HR No Duplicate', 'hr_contract');
    await expect(
      runtime.execute('sign.envelope.duplicate', { envelopeId: hrEnv.envelopeId }, { actor: asUser(ownerA), orgId: orgA }),
    ).rejects.toMatchObject({ status: 422 });

    // Rejects meeting_minutes with 422
    const minutesEnvId = randomUUID();
    const minutesPdf = await ingestPdf(ownerA, orgA, 'minutes-dup');
    await adminReplica(
      `INSERT INTO ludy_sign.envelope (
         org_id, id, title, status, routing_mode, source_kind, source_id,
         source_file_id, source_storage_key, source_generation, source_sha256,
         inspect_status, created_by
       ) VALUES (
         $1::uuid, $2::uuid, 'Meeting Minutes No Duplicate', 'draft', 'sequential', 'meeting_minutes', $3::uuid,
         $4::uuid, $5, $6, $7, 'passed', $8::uuid
       )`,
      [orgA, minutesEnvId, randomUUID(), minutesPdf.fileId, minutesPdf.storageKey, minutesPdf.generation, minutesPdf.sha256, ownerA],
    );
    await expect(
      runtime.execute('sign.envelope.duplicate', { envelopeId: minutesEnvId }, { actor: asUser(ownerA), orgId: orgA }),
    ).rejects.toMatchObject({ status: 422 });
  });
});
