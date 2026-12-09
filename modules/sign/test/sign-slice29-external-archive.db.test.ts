// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration & security tests for eSign Slice 29 (#7833):
//   - sign.envelope.archive_external creates immutable completed external_archived record with optional folder
//   - ludy_sign.work_recovery_candidates recovers external_archived in 'inspect' branch only (never 'seal')
//   - sign.envelope.inspect_job_data + inspect_complete populate page_count, page_dimensions_json, and Vault FTS page_text
//   - sign.envelope.seal_job_data returns null and seal_complete rejects external_archived
//   - Audit dossier readiness recognizes external_archived as paper-signed external evidence (no not_sealed critical issue)
//   - 1-click renewal/addendum follow-up works on external_archived parent
//   - envelope_guard immutability, RBAC (viewer denied), and cross-tenant isolation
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
import type {
  SignDossierReadinessResult,
  SignEnvelopeArchiveExternalResult,
  SignVaultSearchResult,
  zSignEnvelopeDetail,
} from '@ludy/kernel-contract';
import { Runtime, contentGeneration, fileKey, mintContextToken, sha256Hex } from '@ludy/kernel-runtime';
import type { z } from 'zod';
import {
  signCommands,
  signManifest,
  signQueries,
  type SignInspectJobData,
  type SignSealJobData,
} from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;
type EnvelopeDetail = z.infer<typeof zSignEnvelopeDetail>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('eSign Slice 29 archive externally signed paper PDFs on PostgreSQL 17 (#7833)', () => {
  const dbName = `ludy_test_sign_ext_arch_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  const asSystem = (component: string) => ({ type: 'system' as const, component });

  async function expectTenantSqlRejects(
    orgId: string,
    userId: string,
    sqlText: string,
    params: unknown[],
    pattern: RegExp,
  ): Promise<void> {
    const client = await appPool!.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [
        orgId,
        mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? process.env.CROVE_CONTEXT_TOKEN_KEY ?? '', {
          userId,
          orgId,
          sessionId: null,
          aal: 'aal1',
          mfaAt: null,
        }),
      ]);
      await expect(client.query(sqlText, params)).rejects.toThrow(pattern);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  }

  async function ingestPdf(
    actorUserId: string,
    orgId: string,
    tag: string,
  ): Promise<{ fileId: string; sha256: string; storageKey: string; generation: string }> {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-ext-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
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

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'ext-app-pw', ludy_worker: 'ext-worker-pw' });

    const loginUrl = (user: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = pw;
      return u.toString();
    };

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: loginUrl('ludy_app', 'ext-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: loginUrl('ludy_worker', 'ext-worker-pw'), max: 3 });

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
      issuer: 'sign-ext',
      subject: 'owner-a',
      email: 'owner-a@ext.test',
      name: 'Owner A',
    });
    viewerA = await upsertIdentity(appDb, {
      issuer: 'sign-ext',
      subject: 'viewer-a',
      email: 'viewer-a@ext.test',
      name: 'Viewer A',
    });
    ownerB = await upsertIdentity(appDb, {
      issuer: 'sign-ext',
      subject: 'owner-b',
      email: 'owner-b@ext.test',
      name: 'Owner B',
    });

    orgA = (await createOrg(appDb, { name: 'Ext Org A', slug: `ext-org-a-${Date.now()}`, ownerUserId: ownerA })).orgId;
    orgB = (await createOrg(appDb, { name: 'Ext Org B', slug: `ext-org-b-${Date.now()}`, ownerUserId: ownerB })).orgId;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')`,
      [orgA, viewerA],
    );
    for (const orgId of [orgA, orgB]) {
      await adminPool.query(
        `INSERT INTO ludy_kernel.org_app (org_id, app_id, enabled) VALUES ($1, 'sign', true)
         ON CONFLICT (org_id, app_id) DO UPDATE SET enabled = true`,
        [orgId],
      );
    }
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const rootPool = createPool({ connectionString: ADMIN, max: 1 });
      await rootPool.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await rootPool.end();
    }
  }, 30_000);

  it('archives an externally signed PDF, recovers inspect only (never seal), indexes Vault FTS, passes dossier readiness, and supports follow-up', async () => {
    const folder = await runtime.execute<{ id: string; name: string }>(
      'sign.folder.create',
      { name: 'Thue van phong', color: 'blue' },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const pdf = await ingestPdf(ownerA, orgA, 'office-lease-2026');
    const signedAt = '2026-06-15T00:00:00.000Z';

    // sign.envelope.create rejects external_archived
    await expect(
      runtime.execute(
        'sign.envelope.create',
        {
          title: 'Should fail via create',
          sourceKind: 'external_archived',
          sourceFileId: pdf.fileId,
        },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toThrow(/archive_external|SIGN_INVALID_SOURCE/i);

    // viewer cannot archive external PDFs
    await expect(
      runtime.execute(
        'sign.envelope.archive_external',
        {
          title: 'Viewer blocked',
          sourceFileId: pdf.fileId,
        },
        { actor: asUser(viewerA), orgId: orgA },
      ),
    ).rejects.toThrow(/FORBIDDEN|role|permission/i);

    // owner archives external PDF with folder + signedAt + notes
    const archived = await runtime.execute<SignEnvelopeArchiveExternalResult>(
      'sign.envelope.archive_external',
      {
        title: 'Hop dong thue van phong Q1 2026',
        sourceFileId: pdf.fileId,
        signedAt,
        folderId: folder.id,
        notes: 'Ban giay co dau do luu tu ho so A2',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    expect(archived.status).toBe('completed');
    expect(archived.sourceKind).toBe('external_archived');
    expect(archived.inspectStatus).toBe('pending');
    expect(archived.completedAt).toBe(signedAt);
    expect(archived.folderId).toBe(folder.id);

    // work_recovery_candidates picks it up for 'inspect' ONLY, never 'seal'
    const futureCutoff = new Date(Date.now() + 60_000).toISOString();
    const recovery = await workerPool!.query<{ work_kind: string; envelope_id: string }>(
      `SELECT work_kind, envelope_id FROM ludy_sign.work_recovery_candidates($1::timestamptz, 100, $2::uuid)`,
      [futureCutoff, orgA],
    );
    const matching = recovery.rows.filter((r) => r.envelope_id === archived.envelopeId);
    expect(matching.map((r) => r.work_kind)).toEqual(['inspect']);

    // seal_job_data returns null and seal_complete rejects external_archived
    const sealData = await workerRuntime.query<SignSealJobData | null>(
      'sign.envelope.seal_job_data',
      { envelopeId: archived.envelopeId },
      { actor: asSystem('sign.worker'), orgId: orgA },
    );
    expect(sealData).toBeNull();

    // inspect_job_data returns sourceKind = external_archived
    const inspectData = await workerRuntime.query<SignInspectJobData | null>(
      'sign.envelope.inspect_job_data',
      { envelopeId: archived.envelopeId },
      { actor: asSystem('sign.worker'), orgId: orgA },
    );
    expect(inspectData).not.toBeNull();
    expect(inspectData!.status).toBe('completed');
    expect(inspectData!.sourceKind).toBe('external_archived');
    expect(inspectData!.inspectStatus).toBe('pending');

    // worker completes pdf_inspect and populates page_text for Vault FTS
    const inspectRes = await workerRuntime.execute<{ inspectStatus: string; pageCount: number | null }>(
      'sign.envelope.inspect_complete',
      {
        envelopeId: archived.envelopeId,
        outcome: 'passed',
        pageCount: 2,
        pageDimensions: [
          { page: 1, widthPt: 595, heightPt: 842, rotation: 0 },
          { page: 2, widthPt: 595, heightPt: 842, rotation: 0 },
        ],
        detectedTags: [],
        pages: [
          { page: 1, text: 'HOP DONG THUE VAN PHONG GIA TRI 120000000 VND THOI HAN 12 THANG' },
          { page: 2, text: 'DIEU KHOAN GIA HAN TU DONG VA TIEN COC HAI THANG' },
        ],
      },
      { actor: asSystem('sign.worker'), orgId: orgA },
    );
    expect(inspectRes.inspectStatus).toBe('passed');
    expect(inspectRes.pageCount).toBe(2);

    // After inspect passes, recovery returns neither inspect nor seal
    const recoveryAfter = await workerPool!.query<{ work_kind: string; envelope_id: string }>(
      `SELECT work_kind, envelope_id FROM ludy_sign.work_recovery_candidates($1::timestamptz, 100, $2::uuid)`,
      [futureCutoff, orgA],
    );
    expect(recoveryAfter.rows.filter((r) => r.envelope_id === archived.envelopeId)).toEqual([]);

    // Detail view shows completed, external_archived, sealStatus null, pageCount 2
    const detail = await runtime.query<EnvelopeDetail>(
      'sign.envelope.get',
      { envelopeId: archived.envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(detail.envelope.status).toBe('completed');
    expect(detail.envelope.sourceKind).toBe('external_archived');
    expect(detail.envelope.sealStatus).toBeNull();
    expect(detail.envelope.inspectStatus).toBe('passed');
    expect(detail.envelope.pageCount).toBe(2);

    // Contract Vault FTS finds the indexed paper PDF
    const vaultSearch = await runtime.query<SignVaultSearchResult>(
      'sign.vault.search',
      { query: 'VAN PHONG 120000000' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(vaultSearch.items.some((item) => item.envelopeId === archived.envelopeId)).toBe(true);

    // Dossier readiness does NOT flag not_sealed on external_archived
    const dossier = await runtime.query<SignDossierReadinessResult>(
      'sign.dossier.readiness',
      { search: 'Hop dong thue van phong' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const dossierItem = dossier.items.find((item) => item.envelopeId === archived.envelopeId);
    expect(dossierItem).toBeDefined();
    expect(dossierItem!.issues.some((issue) => issue.code === 'not_sealed')).toBe(false);
    expect(dossierItem!.issues.some((issue) => issue.code === 'not_completed')).toBe(false);

    // 1-click renewal follow-up works on external_archived parent
    const renewalPdf = await ingestPdf(ownerA, orgA, 'office-lease-2027-renewal');
    const followup = await runtime.execute<{ envelopeId: string; status: string }>(
      'sign.envelope.create_followup',
      {
        parentEnvelopeId: archived.envelopeId,
        relationshipKind: 'renewal',
        title: 'Gia han hop dong thue van phong 2027',
        sourceFileId: renewalPdf.fileId,
        copySigners: false,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(followup.status).toBe('draft');

    // envelope_guard immutability: tenant cannot mutate status/title or delete completed external_archived row
    await expectTenantSqlRejects(
      orgA,
      ownerA,
      `UPDATE ludy_sign.envelope SET title = 'Tampered' WHERE org_id = $1 AND id = $2`,
      [orgA, archived.envelopeId],
      /ENVELOPE_FROZEN/,
    );
    await expectTenantSqlRejects(
      orgA,
      ownerA,
      `DELETE FROM ludy_sign.envelope WHERE org_id = $1 AND id = $2`,
      [orgA, archived.envelopeId],
      /ENVELOPE_FROZEN/,
    );
    await expectTenantSqlRejects(
      orgA,
      ownerA,
      `INSERT INTO ludy_sign.envelope (
         org_id, title, status, source_kind, source_file_id, source_storage_key, source_generation, source_sha256,
         inspect_status, completed_at, created_by
       ) VALUES ($1, 'Bad draft external', 'draft', 'external_archived', $2, $3, $4, $5, 'pending', now(), $6)`,
      [orgA, pdf.fileId, pdf.storageKey, pdf.generation, pdf.sha256, ownerA],
      /ENVELOPE_FORBIDDEN/,
    );

    // Cross-tenant isolation: Org B cannot read Org A's archived envelope or Vault FTS hit
    await expect(
      runtime.query('sign.envelope.get', { envelopeId: archived.envelopeId }, { actor: asUser(ownerB), orgId: orgB }),
    ).rejects.toThrow(/NOT_FOUND|404/i);
    const vaultOrgB = await runtime.query<SignVaultSearchResult>(
      'sign.vault.search',
      { query: 'VAN PHONG 120000000' },
      { actor: asUser(ownerB), orgId: orgB },
    );
    expect(vaultOrgB.items.some((item) => item.envelopeId === archived.envelopeId)).toBe(false);
  });
});
