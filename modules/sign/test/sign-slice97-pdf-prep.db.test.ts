// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration & security tests for eSign Slice 97 (#9615):
//   - sign.envelope.prep_pages_source: WRITERS access, cross-org isolation, draft-only, approval lock, SIGN_PREP_AFFECTS_FIELDS
//   - sign.envelope.prep_pages: updates source_file_id / envelope_document / page_count / page_dimensions_json / envelope_page_text,
//     atomically remaps unaffected field.page_number, drops affected fields only when confirmDropAffectedFields=true,
//     and rejects sent/approved envelopes.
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
import type { zSignEnvelopeDetail } from '@ludy/kernel-contract';
import { Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import type { z } from 'zod';
import { signCommands, signManifest, signQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;
type EnvelopeDetail = z.infer<typeof zSignEnvelopeDetail>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('eSign Slice 97 draft PDF page prep on PostgreSQL 17 (#9615)', () => {
  const dbName = `ludy_test_sign_pdf_prep_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function ingestPdf(
    actorUserId: string,
    orgId: string,
    tag: string,
  ): Promise<{ fileId: string; sha256: string; storageKey: string; generation: string }> {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-pdf-prep-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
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

  async function createThreePageDraft(tag: string) {
    const src = await ingestPdf(ownerA, orgA, `${tag}-src`);
    const created = await runtime.execute<{ envelopeId: string; version: number }>(
      'sign.envelope.create',
      {
        title: `Hop dong ${tag}`,
        routingMode: 'parallel',
        sourceKind: 'standalone',
        sourceFileId: src.fileId,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: created.envelopeId,
        outcome: 'passed',
        pageCount: 3,
        pageDimensions: [
          { page: 1, widthPt: 595, heightPt: 842, rotation: 0 },
          { page: 2, widthPt: 595, heightPt: 842, rotation: 0 },
          { page: 3, widthPt: 842, heightPt: 595, rotation: 0 },
        ],
        detectedTags: [],
        pages: [
          { page: 1, text: 'Trang mot' },
          { page: 2, text: 'Trang hai' },
          { page: 3, text: 'Trang ba' },
        ],
      },
      { actor: asSystem('sign.worker'), orgId: orgA },
    );
    const signer = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: created.envelopeId,
        routingOrder: 1,
        signerRole: 'signer',
        roleLabel: 'Ben B',
        name: 'Nguyen Van A',
        email: 'signer@example.com',
        phone: '0901234567',
        deliveryMode: 'link',
        requireEmailOtp: false,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await runtime.execute(
      'sign.field.set',
      {
        envelopeId: created.envelopeId,
        fields: [
          {
            signerId: signer.signerId,
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.1,
            yNorm: 0.7,
            wNorm: 0.25,
            hNorm: 0.08,
            label: 'Sig P1',
            required: true,
            proposedByAi: false,
          },
          {
            signerId: signer.signerId,
            fieldType: 'text',
            pageNumber: 2,
            xNorm: 0.2,
            yNorm: 0.5,
            wNorm: 0.3,
            hNorm: 0.06,
            label: 'Text P2',
            required: false,
            proposedByAi: false,
          },
          {
            signerId: signer.signerId,
            fieldType: 'date',
            pageNumber: 3,
            xNorm: 0.4,
            yNorm: 0.6,
            wNorm: 0.2,
            hNorm: 0.05,
            label: 'Date P3',
            required: true,
            proposedByAi: false,
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    return { envelopeId: created.envelopeId, signerId: signer.signerId };
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'prep-app-pw', ludy_worker: 'prep-worker-pw' });

    const loginUrl = (user: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = pw;
      return u.toString();
    };

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: loginUrl('ludy_app', 'prep-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: loginUrl('ludy_worker', 'prep-worker-pw'), max: 3 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    workerRuntime = new Runtime(workerDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    const idOwnerA = await upsertIdentity(appDb, {
      provider: 'password',
      subject: 'prep-owner-a',
      email: 'prep-owner-a@example.com',
      name: 'Owner A',
    });
    const idViewerA = await upsertIdentity(appDb, {
      provider: 'password',
      subject: 'prep-viewer-a',
      email: 'prep-viewer-a@example.com',
      name: 'Viewer A',
    });
    const idOwnerB = await upsertIdentity(appDb, {
      provider: 'password',
      subject: 'prep-owner-b',
      email: 'prep-owner-b@example.com',
      name: 'Owner B',
    });
    ownerA = idOwnerA.id;
    viewerA = idViewerA.id;
    ownerB = idOwnerB.id;

    orgA = (await createOrg(appDb, { name: 'Prep Org A', slug: 'prep-org-a', ownerUserId: ownerA })).id;
    orgB = (await createOrg(appDb, { name: 'Prep Org B', slug: 'prep-org-b', ownerUserId: ownerB })).id;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')`,
      [orgA, viewerA],
    );
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const rootPool = createPool({ connectionString: ADMIN, max: 1 });
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
      await rootPool.end();
    }
  }, 60_000);

  it('enforces WRITERS access and cross-org isolation on prep_pages_source', async () => {
    const { envelopeId } = await createThreePageDraft('authz');

    await expect(
      runtime.query(
        'sign.envelope.prep_pages_source',
        { envelopeId, pages: [{ sourcePage: 1, rotateDeg: 0 }] },
        { actor: asUser(viewerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await expect(
      runtime.query(
        'sign.envelope.prep_pages_source',
        { envelopeId, pages: [{ sourcePage: 1, rotateDeg: 0 }] },
        { actor: asUser(ownerB), orgId: orgB },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_ENVELOPE_NOT_FOUND' });
  });

  it('refuses dropping fields on deleted or rotated pages without confirmation, then remaps and drops atomically when confirmed', async () => {
    const { envelopeId } = await createThreePageDraft('remap');
    const ops = [
      { sourcePage: 3, rotateDeg: 0 as const },
      { sourcePage: 1, rotateDeg: 0 as const },
    ];

    // Page 2 has 'Text P2'; deleting page 2 without confirmation must fail with SIGN_PREP_AFFECTS_FIELDS.
    await expect(
      runtime.query(
        'sign.envelope.prep_pages_source',
        { envelopeId, pages: ops },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_PREP_AFFECTS_FIELDS' });

    // Rotating page 1 by 90 or 180 degrees without confirmation must also fail with SIGN_PREP_AFFECTS_FIELDS.
    await expect(
      runtime.query(
        'sign.envelope.prep_pages_source',
        {
          envelopeId,
          pages: [
            { sourcePage: 1, rotateDeg: 90 },
            { sourcePage: 2, rotateDeg: 0 },
            { sourcePage: 3, rotateDeg: 0 },
          ],
        },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_PREP_AFFECTS_FIELDS' });

    await expect(
      runtime.query(
        'sign.envelope.prep_pages_source',
        {
          envelopeId,
          pages: [
            { sourcePage: 1, rotateDeg: 180 },
            { sourcePage: 2, rotateDeg: 0 },
            { sourcePage: 3, rotateDeg: 0 },
          ],
        },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_PREP_AFFECTS_FIELDS' });

    // With confirmDropAffectedFields=true, pre-flight succeeds.
    const source = await runtime.query<{ expectedVersion: number; documentId: string | null }>(
      'sign.envelope.prep_pages_source',
      { envelopeId, pages: ops, confirmDropAffectedFields: true },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const newPdf = await ingestPdf(ownerA, orgA, 'remap-out');

    // Command itself also refuses if confirmDropAffectedFields is false.
    await expect(
      workerRuntime.execute(
        'sign.envelope.prep_pages',
        {
          envelopeId,
          documentId: source.documentId,
          expectedVersion: source.expectedVersion,
          newFileId: newPdf.fileId,
          newSha256: newPdf.sha256,
          pages: ops,
          pageCount: 2,
          pageDimensions: [
            { page: 1, widthPt: 842, heightPt: 595, rotation: 0 },
            { page: 2, widthPt: 595, heightPt: 842, rotation: 180 },
          ],
          detectedTags: [],
          pageTexts: [
            { page: 1, text: 'Trang ba' },
            { page: 2, text: 'Trang mot' },
          ],
          confirmDropAffectedFields: false,
          actedByUserId: ownerA,
          actedByLabel: `user:${ownerA}`,
        },
        { actor: asSystem('sign.envelope.prep_pages'), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_PREP_AFFECTS_FIELDS' });

    // Execute with confirmDropAffectedFields: true.
    const res = await workerRuntime.execute<{
      fileId: string;
      sha256: string;
      pageCount: number;
      droppedFieldCount: number;
      remappedFieldCount: number;
    }>(
      'sign.envelope.prep_pages',
      {
        envelopeId,
        documentId: source.documentId,
        expectedVersion: source.expectedVersion,
        newFileId: newPdf.fileId,
        newSha256: newPdf.sha256,
        pages: ops,
        pageCount: 2,
        pageDimensions: [
          { page: 1, widthPt: 842, heightPt: 595, rotation: 0 },
          { page: 2, widthPt: 595, heightPt: 842, rotation: 180 },
        ],
        detectedTags: [],
        pageTexts: [
          { page: 1, text: 'Trang ba' },
          { page: 2, text: 'Trang mot' },
        ],
        confirmDropAffectedFields: true,
        actedByUserId: ownerA,
        actedByLabel: `user:${ownerA}`,
      },
      { actor: asSystem('sign.envelope.prep_pages'), orgId: orgA },
    );

    expect(res.fileId).toBe(newPdf.fileId);
    expect(res.sha256).toBe(newPdf.sha256);
    expect(res.pageCount).toBe(2);
    expect(res.droppedFieldCount).toBe(1);
    expect(res.remappedFieldCount).toBe(2);

    const detail = await runtime.query<EnvelopeDetail>(
      'sign.envelope.get',
      { envelopeId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(detail.envelope.sourceFileId).toBe(newPdf.fileId);
    expect(detail.envelope.pageCount).toBe(2);
    expect(detail.fields).toHaveLength(2);
    const byLabel = new Map(detail.fields.map((f) => [f.label, f.pageNumber]));
    expect(byLabel.get('Date P3')).toBe(1);
    expect(byLabel.get('Sig P1')).toBe(2);
    expect(byLabel.has('Text P2')).toBe(false);
  });

  it('rejects sent envelopes and approval-locked drafts', async () => {
    const { envelopeId } = await createThreePageDraft('sent');
    await runtime.execute('sign.envelope.send', { envelopeId }, { actor: asUser(ownerA), orgId: orgA });

    await expect(
      runtime.query(
        'sign.envelope.prep_pages_source',
        { envelopeId, pages: [{ sourcePage: 1, rotateDeg: 0 }], confirmDropAffectedFields: true },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_ENVELOPE_NOT_DRAFT' });

    const { envelopeId: lockedId } = await createThreePageDraft('locked');
    await adminPool!.query(
      `UPDATE ludy_sign.envelope SET approval_status = 'pending' WHERE org_id = $1 AND id = $2`,
      [orgA, lockedId],
    );
    await expect(
      runtime.query(
        'sign.envelope.prep_pages_source',
        { envelopeId: lockedId, pages: [{ sourcePage: 1, rotateDeg: 0 }], confirmDropAffectedFields: true },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_APPROVAL_LOCKED' });
  });
});
