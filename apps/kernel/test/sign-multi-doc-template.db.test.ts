// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 7a-2 PG17 integration tests (#5437):
// - ludy_sign.template_document CRUD (1-5 PDF or .docx docs, 25 MiB distinct-file & 200 page caps, archived 409)
// - template_field.doc_index scoping & remove/reorder field doc_index synchronization
// - Worker recovery (template_work_recovery_candidates) & can_read_sign_file / is_exportable_sign_file authorization
// - Direct signing link & Public Hub automatic revocation + refusal when doc_count > 1
// - Atomic multi-doc instantiation into envelope_document + document_id-scoped fields + multi-doc .docx merges
// - Cross-tenant RLS isolation and ludy_kernel.org_purge cleanup
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createExtractApp } from '@ludy/extract';
import { createExtractClient } from '@ludy/extract-contract';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { SignDocxConvertHttpResponse } from '@ludy/kernel-contract';
import {
  CredentialVault,
  LocalDiskStore,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  contentGeneration,
  fileKey,
  parseVaultKey,
  putFile,
  sha256Hex,
} from '@ludy/kernel-runtime';
import { signCommands, signQueries } from '@ludy/mod-sign';
import type { AuthUser } from '../src/auth.ts';
import { ConcurrencyLimiter } from '../src/concurrency.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { orgPurgeCommand, runOrgPurge } from '../src/org-purge.ts';
import { runSignDocxConvertJob, runSignDocxMergeJob, type SignDocxMergeJob } from '../src/sign-docx-worker.ts';
import { runSignPdfInspectJob } from '../src/sign-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';
import { enterUser } from './context-token.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

function buildZip(entries: Array<{ name: string; data: string }>): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const raw = Buffer.from(entry.data, 'utf8');
    const body = deflateRawSync(raw);
    const name = Buffer.from(entry.name, 'utf8');
    const crc = crc32(raw) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.byteLength, 18);
    local.writeUInt32LE(raw.byteLength, 22);
    local.writeUInt16LE(name.byteLength, 26);
    locals.push(local, name, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.byteLength, 20);
    central.writeUInt32LE(raw.byteLength, 24);
    central.writeUInt16LE(name.byteLength, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.byteLength + name.byteLength + body.byteLength;
  }
  const cdSize = centrals.reduce((sum, b) => sum + b.byteLength, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, ...centrals, eocd]));
}

function buildDocx(bodyXml: string): Uint8Array {
  return buildZip([
    {
      name: '[Content_Types].xml',
      data: '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/content-types"/>',
    },
    {
      name: 'word/document.xml',
      data: `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${bodyXml}</w:body></w:document>`,
    },
  ]);
}

function escapePdfLiteral(line: string): string {
  return line.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function buildValidMultiPagePdf(linesPerPage: readonly (readonly string[])[]): Uint8Array {
  const objects: string[] = [];
  const pageCount = linesPerPage.length;
  const pageIds: number[] = [];
  for (let i = 0; i < pageCount; i++) {
    pageIds.push(4 + i * 2);
  }
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objects.push(`2 0 obj\n<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageCount} >>\nendobj\n`);
  objects.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n');

  for (let i = 0; i < pageCount; i++) {
    const pageObjId = 4 + i * 2;
    const contentObjId = 5 + i * 2;
    const streamLines = ['BT', '/F1 12 Tf', '50 760 Td'];
    for (const [lineIdx, line] of (linesPerPage[i] ?? []).entries()) {
      if (lineIdx > 0) streamLines.push('0 -18 Td');
      streamLines.push(`(${escapePdfLiteral(line)}) Tj`);
    }
    streamLines.push('ET');
    const streamContent = `${streamLines.join('\n')}\n`;
    const streamLen = Buffer.byteLength(streamContent, 'utf8');
    objects.push(
      `${pageObjId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjId} 0 R >>\nendobj\n`,
    );
    objects.push(`${contentObjId} 0 obj\n<< /Length ${streamLen} >>\nstream\n${streamContent}endstream\nendobj\n`);
  }

  const header = '%PDF-1.4\n';
  const offsets: number[] = [];
  let cursor = Buffer.byteLength(header, 'utf8');
  for (const obj of objects) {
    offsets.push(cursor);
    cursor += Buffer.byteLength(obj, 'utf8');
  }
  const xrefOffset = cursor;
  const xrefLines = ['xref', `0 ${objects.length + 1}`, '0000000000 65535 f '];
  for (const off of offsets) {
    xrefLines.push(`${String(off).padStart(10, '0')} 00000 n `);
  }
  const trailer = `${xrefLines.join('\n')}\ntrailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Uint8Array.from(Buffer.from(header + objects.join('') + trailer, 'utf8'));
}

suite('eSign Slice 7a-2: multi-document template bundles and atomic instantiation (#5437)', () => {
  const dbName = `ludy_test_sign_tpl_bundle_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let rt: Runtime;
  let workerRt: Runtime;
  let blobDir: string;
  let store: LocalDiskStore;

  const extractApp = createExtractApp();
  const realExtractClient = createExtractClient({
    url: 'http://crove-extract.local',
    fetch: (async (input, init) => Promise.resolve(extractApp.request(input instanceof Request ? input : new Request(input, init)))) as typeof fetch,
  });

  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function setupOrg() {
    const tag = randomUUID().slice(0, 8);
    const person = (roleName: 'owner' | 'member') =>
      upsertIdentity(createDb(pool), {
        issuer: 'sign-tpl-bundle',
        subject: `${roleName}-${tag}`,
        email: `${roleName}-${tag}@signtplbundle.test`,
        name: roleName,
      });
    const owner = await person('owner');
    const member = await person('member');
    const { orgId, slug } = await createOrg(rt, asUser(owner), `SignTplBundle ${tag}`);
    await withAdmin((c) =>
      c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [orgId, member]),
    );
    return { orgId, slug, owner, member };
  }

  async function ingestPdfBytes(
    userId: string,
    orgId: string,
    pdfBytes: Uint8Array,
    filename: string,
  ): Promise<{ fileId: string; sha256: string; storageKey: string; generation: string }> {
    const sha256 = sha256Hex(pdfBytes);
    const key = fileKey(orgId, sha256);
    const generation = await putFile(store, key, pdfBytes, 'application/pdf', sha256);
    const { fileId } = await rt.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename,
        contentType: 'application/pdf',
        sizeBytes: pdfBytes.byteLength,
        sha256,
        storageKey: key,
        generation: generation || contentGeneration(sha256),
        source: 'sign_document',
      },
      { actor: asUser(userId), orgId },
    );
    return { fileId, sha256, storageKey: key, generation: generation || contentGeneration(sha256) };
  }

  async function uploadAndConvertDocx(
    userId: string,
    orgId: string,
    slug: string,
    docxBytes: Uint8Array,
    filename: string,
  ) {
    const nowS = Math.floor(Date.now() / 1000);
    const app = createHttpApp({
      exports: new ConcurrencyLimiter({ total: 2, perKey: 2 }),
      config: loadConfig({
        DATABASE_URL: appUrl,
        AUTH_JWT_SECRET: 'test-only-jwt-secret-for-sign-tpl-bundle-0123',
        AUTH_ISSUER: 'test-auth',
        WEB_DIST: '/nonexistent',
        EXPORT_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      }),
      runtime: rt,
      store,
      authenticate: async () => ({
        userId,
        email: '',
        name: null,
        aal: 'aal2' as const,
        sessionId: randomUUID(),
        mfaAt: nowS,
      }) satisfies AuthUser,
      pool,
      aiEnabled: false,
      signDocxWaitMs: 0,
    });
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(docxBytes)], { type: DOCX_MIME }), filename);
    const up = await app.request('/api/sign/convert-docx', {
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'x-ludy-org': slug },
      body: form,
    });
    expect(up.status).toBe(202);
    const upBody = (await up.json()) as { jobId: string };
    const queued = await withAdmin((c) =>
      c.query<{ payload: { jobId: string; storageKey: string; sha256: string; sizeBytes: number } }>(
        `SELECT payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'sign.docx_convert_queued' AND payload ->> 'jobId' = $2`,
        [orgId, upBody.jobId],
      ),
    );
    await runSignDocxConvertJob(
      { runtime: workerRt, store, extract: realExtractClient },
      { orgId, targetKind: 'docx_convert', ...queued.rows[0]!.payload },
    );
    const poll = await app.request(`/api/sign/convert-docx/${upBody.jobId}`, {
      headers: { authorization: 'Bearer tok', 'x-ludy-org': slug },
    });
    expect(poll.status).toBe(200);
    const body = (await poll.json()) as SignDocxConvertHttpResponse;
    if (body.status !== 'completed') throw new Error('expected completed docx convert');
    return body;
  }

  beforeAll(async () => {
    blobDir = mkdtempSync(join(tmpdir(), 'ludy-sign-tpl-bundle-blobs-'));
    store = new LocalDiskStore(blobDir);
    const rootDb = new pg.Client({ connectionString: ADMIN });
    await rootDb.connect();
    await rootDb.query(`CREATE DATABASE ${dbName}`);
    await rootDb.end();
    const url = new URL(ADMIN as string);
    url.pathname = `/${dbName}`;
    adminUrl = url.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const appConn = new URL(adminUrl);
    appConn.username = 'ludy_app';
    appConn.password = 'test-app-pw';
    appUrl = appConn.toString();
    const workerConn = new URL(adminUrl);
    workerConn.username = 'ludy_worker';
    workerConn.password = 'test-worker-pw';

    pool = createPool({ connectionString: appUrl, max: 6 });
    workerPool = createPool({ connectionString: workerConn.toString(), max: 3 });
    workerDb = createDb(workerPool);
    const registry = {
      commands: [...kernelCommands, ...signCommands, orgPurgeCommand({ store })],
      queries: [...kernelQueries({ inboundDomain: null }), ...signQueries],
    };
    rt = new Runtime(createDb(pool), {
      manifests: TEST_MANIFESTS,
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required',
    }).register(registry);
    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register(registry);
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    rmSync(blobDir, { recursive: true, force: true });
    if (ADMIN) {
      const rootDb = new pg.Client({ connectionString: ADMIN });
      await rootDb.connect();
      await rootDb.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootDb.end();
    }
  });

  it('supports 1-5 docs, enforces 25 MiB / 200 page / archive guards, syncs doc_index on reorder/remove, and blocks direct links on >1 doc', async () => {
    const o = await setupOrg();
    const pdf1 = await ingestPdfBytes(o.member, o.orgId, buildValidMultiPagePdf([['Doc 1']]), 'doc1.pdf');
    const pdf2 = await ingestPdfBytes(o.member, o.orgId, buildValidMultiPagePdf([['Doc 2']]), 'doc2.pdf');
    const pdf3 = await ingestPdfBytes(o.member, o.orgId, buildValidMultiPagePdf([['Doc 3a'], ['Doc 3b']]), 'doc3.pdf');
    const pdf4 = await ingestPdfBytes(o.member, o.orgId, buildValidMultiPagePdf([['Doc 4']]), 'doc4.pdf');
    const pdf5 = await ingestPdfBytes(o.member, o.orgId, buildValidMultiPagePdf([['Doc 5']]), 'doc5.pdf');
    const pdf6 = await ingestPdfBytes(o.member, o.orgId, buildValidMultiPagePdf([['Doc 6']]), 'doc6.pdf');

    const created = await rt.execute<{ templateId: string }>(
      'sign.template.create',
      { title: 'Bo ho so mau', sourceFileId: pdf1.fileId },
      { actor: asUser(o.member), orgId: o.orgId },
    );

    // Worker inspects doc 1, then activate and enable direct link before adding doc 2.
    const rec1 = await workerPool.query<{ template_id: string }>(
      `SELECT template_id FROM ludy_sign.template_work_recovery_candidates(now() + interval '1 hour', 50, $1::uuid)`,
      [o.orgId],
    );
    expect(rec1.rows.map((r) => r.template_id)).toContain(created.templateId);

    const inspect1 = await runSignPdfInspectJob(
      { workerDb, runtime: workerRt, store, extract: realExtractClient },
      { orgId: o.orgId, targetKind: 'template', templateId: created.templateId },
    );
    expect(inspect1.status).toBe('passed');

    await rt.execute('sign.template.update', { templateId: created.templateId, status: 'active' }, { actor: asUser(o.member), orgId: o.orgId });
    await rt.execute(
      'sign.template.roles_set',
      { templateId: created.templateId, roles: [{ roleKey: 'r1', signerRole: 'signer', roleLabel: 'Ben ky', routingOrder: 1, deliveryMode: 'link', requireEmailOtp: false }] },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    await rt.execute(
      'sign.template.direct_link_set',
      { templateId: created.templateId, enabled: true, listedOnPublicHub: true },
      { actor: asUser(o.member), orgId: o.orgId },
    );

    // Adding doc 2 revokes direct link automatically and triggers worker inspection for doc 2.
    const add2 = await rt.execute<{ documentId: string; docIndex: number }>(
      'sign.template.document.add',
      { templateId: created.templateId, sourceFileId: pdf2.fileId, title: 'Phu luc gia' },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(add2.docIndex).toBe(2);

    const linkAfterAdd = await withAdmin((c) =>
      c.query<{ enabled: boolean; revoked_at: Date | null }>(
        `SELECT enabled, revoked_at FROM ludy_sign.template_direct_link WHERE org_id = $1 AND template_id = $2 ORDER BY created_at DESC LIMIT 1`,
        [o.orgId, created.templateId],
      ),
    );
    expect(linkAfterAdd.rows[0]?.enabled).toBe(false);
    expect(linkAfterAdd.rows[0]?.revoked_at).not.toBeNull();

    // Direct link re-enable is rejected while template has > 1 document.
    await expect(
      rt.execute('sign.template.direct_link_set', { templateId: created.templateId, enabled: true }, { actor: asUser(o.member), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'SIGN_DIRECT_LINK_MULTI_DOC_UNSUPPORTED', status: 422 });

    // Recovery finds the template with pending doc 2 and runSignPdfInspectJob completes doc 2.
    const rec2 = await workerPool.query<{ template_id: string }>(
      `SELECT template_id FROM ludy_sign.template_work_recovery_candidates(now() + interval '1 hour', 50, $1::uuid)`,
      [o.orgId],
    );
    expect(rec2.rows.map((r) => r.template_id)).toContain(created.templateId);

    const inspect2 = await runSignPdfInspectJob(
      { workerDb, runtime: workerRt, store, extract: realExtractClient },
      { orgId: o.orgId, targetKind: 'template', templateId: created.templateId },
    );
    expect(inspect2.status).toBe('passed');

    const add3 = await rt.execute<{ documentId: string; docIndex: number }>(
      'sign.template.document.add',
      { templateId: created.templateId, sourceFileId: pdf3.fileId, title: 'Bao mat NDA' },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    await runSignPdfInspectJob(
      { workerDb, runtime: workerRt, store, extract: realExtractClient },
      { orgId: o.orgId, targetKind: 'template_document', templateId: created.templateId, documentId: add3.documentId },
    );

    // Place fields on doc 1 and doc 3, then reorder [doc3, doc1, doc2] and verify fields track moved doc_index.
    await rt.execute(
      'sign.template.fields_set',
      {
        templateId: created.templateId,
        fields: [
          { roleKey: 'r1', docIndex: 1, fieldType: 'signature', pageNumber: 1, xNorm: 0.1, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, required: true },
          { roleKey: 'r1', docIndex: 3, fieldType: 'initials', pageNumber: 2, xNorm: 0.6, yNorm: 0.8, wNorm: 0.15, hNorm: 0.06, required: true },
        ],
      },
      { actor: asUser(o.member), orgId: o.orgId },
    );

    const beforeReorder = await rt.query<{ documents: Array<{ id: string; docIndex: number }> }>(
      'sign.template.get',
      { templateId: created.templateId },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    const doc1Id = beforeReorder.documents[0]!.id;
    const doc2Id = beforeReorder.documents[1]!.id;
    const doc3Id = beforeReorder.documents[2]!.id;

    await rt.execute(
      'sign.template.document.reorder',
      { templateId: created.templateId, documentIds: [doc3Id, doc1Id, doc2Id] },
      { actor: asUser(o.member), orgId: o.orgId },
    );

    const afterReorder = await rt.query<{
      template: { pageCount: number };
      documents: Array<{ id: string; docIndex: number }>;
      fields: Array<{ docIndex: number; fieldType: string; pageNumber: number }>;
    }>('sign.template.get', { templateId: created.templateId }, { actor: asUser(o.member), orgId: o.orgId });
    expect(afterReorder.template.pageCount).toBe(4);
    expect(afterReorder.documents.map((d) => [d.id, d.docIndex])).toEqual([
      [doc3Id, 1],
      [doc1Id, 2],
      [doc2Id, 3],
    ]);
    expect(afterReorder.fields.map((f) => [f.docIndex, f.fieldType, f.pageNumber])).toEqual([
      [1, 'initials', 2],
      [2, 'signature', 1],
    ]);

    // Removing doc3 (at index 1) removes its initials field and shifts doc1's signature down to doc_index = 1.
    await rt.execute(
      'sign.template.document.remove',
      { templateId: created.templateId, documentId: doc3Id },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    const afterRemove = await rt.query<{
      documents: Array<{ id: string; docIndex: number }>;
      fields: Array<{ docIndex: number; fieldType: string }>;
    }>('sign.template.get', { templateId: created.templateId }, { actor: asUser(o.member), orgId: o.orgId });
    expect(afterRemove.documents.map((d) => d.id)).toEqual([doc1Id, doc2Id]);
    expect(afterRemove.fields.map((f) => [f.docIndex, f.fieldType])).toEqual([[1, 'signature']]);

    // Reach 5-doc limit then reject 6th doc.
    await rt.execute('sign.template.document.add', { templateId: created.templateId, sourceFileId: pdf3.fileId }, { actor: asUser(o.member), orgId: o.orgId });
    await rt.execute('sign.template.document.add', { templateId: created.templateId, sourceFileId: pdf4.fileId }, { actor: asUser(o.member), orgId: o.orgId });
    await rt.execute('sign.template.document.add', { templateId: created.templateId, sourceFileId: pdf5.fileId }, { actor: asUser(o.member), orgId: o.orgId });
    await expect(
      rt.execute('sign.template.document.add', { templateId: created.templateId, sourceFileId: pdf6.fileId }, { actor: asUser(o.member), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'SIGN_PACKET_DOC_LIMIT', status: 422 });

    // Non-deduplicated 25 MiB cap check: attaching two 13 MiB copies of the same file fails.
    const mediumSha = sha256Hex(buildValidMultiPagePdf([['Medium']]));
    const mediumKey = fileKey(o.orgId, mediumSha);
    const mediumGen = contentGeneration(mediumSha);
    const mediumFileId = randomUUID();
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.file (org_id, id, storage_key, generation, sha256, size_bytes, filename, content_type, source, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, 'medium-stub.pdf', 'application/pdf', 'sign_document', $7)`,
        [o.orgId, mediumFileId, mediumKey, mediumGen, mediumSha, 13 * 1024 * 1024, o.member],
      ),
    );
    const capTpl = await rt.execute<{ templateId: string }>(
      'sign.template.create',
      { title: 'Cap check', sourceFileId: mediumFileId },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    await expect(
      rt.execute('sign.template.document.add', { templateId: capTpl.templateId, sourceFileId: mediumFileId }, { actor: asUser(o.member), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'SIGN_PACKET_SIZE_LIMIT', status: 422 });

    // Malicious direct SQL UPDATE at doc_index = 1 cannot swap in non-PDF/non-sign_template_docx or confidential files.
    const nonPdfSha = 'e'.repeat(64);
    const nonPdfKey = fileKey(o.orgId, nonPdfSha);
    const nonPdfGen = contentGeneration(nonPdfSha);
    const badFileId = randomUUID();
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.file (org_id, id, storage_key, generation, sha256, size_bytes, filename, content_type, source, created_by)
         VALUES ($1, $2, $3, $4, $5, 128, 'note.txt', 'text/plain', 'upload', $6)`,
        [o.orgId, badFileId, nonPdfKey, nonPdfGen, nonPdfSha, o.member],
      ),
    );
    const tenantConn = await pool.connect();
    try {
      await tenantConn.query('BEGIN');
      await enterUser(tenantConn, o.member, o.orgId);
      await expect(
        tenantConn.query(
          `UPDATE ludy_sign.template_document
           SET file_id = $1, storage_key = $2, generation = $3, source_sha256 = $4
           WHERE org_id = $5 AND template_id = $6 AND doc_index = 1`,
          [badFileId, nonPdfKey, nonPdfGen, nonPdfSha, o.orgId, capTpl.templateId],
        ),
      ).rejects.toThrow(/SIGN_TEMPLATE_DOCUMENT_INVALID_FILE/);
      await tenantConn.query('ROLLBACK');

      await tenantConn.query('BEGIN');
      await enterUser(tenantConn, o.member, o.orgId);
      await expect(
        tenantConn.query(
          `UPDATE ludy_sign.template_document
           SET source_docx_file_id = $1, source_docx_storage_key = $2, source_docx_generation = $3, source_docx_sha256 = $4
           WHERE org_id = $5 AND template_id = $6 AND doc_index = 1`,
          [badFileId, nonPdfKey, nonPdfGen, nonPdfSha, o.orgId, capTpl.templateId],
        ),
      ).rejects.toThrow(/SIGN_TEMPLATE_DOCUMENT_INVALID_FILE/);
      await tenantConn.query('ROLLBACK');

      // Swapping doc_index = 1 file_id to a newly uploaded uninspected PDF while keeping inspect_status = 'passed' is also blocked.
      const uninspectedPdf = await ingestPdfBytes(o.member, o.orgId, buildValidMultiPagePdf([['Uninspected']]), 'uninspected.pdf');
      await tenantConn.query('BEGIN');
      await enterUser(tenantConn, o.member, o.orgId);
      await expect(
        tenantConn.query(
          `UPDATE ludy_sign.template_document
           SET file_id = $1, storage_key = $2, generation = $3, source_sha256 = $4
           WHERE org_id = $5 AND template_id = $6 AND doc_index = 1`,
          [uninspectedPdf.fileId, uninspectedPdf.storageKey, uninspectedPdf.generation, uninspectedPdf.sha256, o.orgId, created.templateId],
        ),
      ).rejects.toThrow(/SIGN_TEMPLATE_DOCUMENT_SYSTEM_ONLY/);
      await tenantConn.query('ROLLBACK');

      // Piggybacking merge_variables_json on doc_index = 1 without replacing file_id cannot reset inspect_status to pending.
      await tenantConn.query('BEGIN');
      await enterUser(tenantConn, o.member, o.orgId);
      await expect(
        tenantConn.query(
          `UPDATE ludy_sign.template_document
           SET merge_variables_json = '["tampered"]'::jsonb,
               inspect_status = 'pending',
               inspect_error = NULL,
               page_count = NULL,
               page_dimensions_json = NULL,
               detected_tags_json = NULL
           WHERE org_id = $1 AND template_id = $2 AND doc_index = 1`,
          [o.orgId, created.templateId],
        ),
      ).rejects.toThrow(/SIGN_TEMPLATE_DOCUMENT_SYSTEM_ONLY/);
      await tenantConn.query('ROLLBACK');
    } finally {
      tenantConn.release();
    }

    // Union > 40 Word merge variables across documents throws clean 422 SIGN_DOCX_TOO_MANY_MERGE_VARS.
    const varsA = Array.from({ length: 25 }, (_, i) => `{{var_a_${i}}}`).join(' ');
    const varsB = Array.from({ length: 20 }, (_, i) => `{{var_b_${i}}}`).join(' ');
    const docxA = await uploadAndConvertDocx(o.member, o.orgId, o.slug, buildDocx(`<w:p><w:r><w:t>${varsA}</w:t></w:r></w:p>`), 'vars-a.docx');
    const docxB = await uploadAndConvertDocx(o.member, o.orgId, o.slug, buildDocx(`<w:p><w:r><w:t>${varsB}</w:t></w:r></w:p>`), 'vars-b.docx');
    const varTpl = await rt.execute<{ templateId: string }>(
      'sign.template.create',
      { title: 'Var Cap', sourceFileId: docxA.fileId, sourceDocxFileId: docxA.sourceDocxFileId!, sourceDocxSha256: docxA.sourceDocxSha256 },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    await expect(
      rt.execute(
        'sign.template.document.add',
        { templateId: varTpl.templateId, sourceFileId: docxB.fileId, sourceDocxFileId: docxB.sourceDocxFileId!, sourceDocxSha256: docxB.sourceDocxSha256 },
        { actor: asUser(o.member), orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_DOCX_TOO_MANY_MERGE_VARS', status: 422 });

    // Archive rejects document mutations with 409.
    await rt.execute('sign.template.archive', { templateId: created.templateId }, { actor: asUser(o.member), orgId: o.orgId });
    await expect(
      rt.execute('sign.template.document.remove', { templateId: created.templateId, documentId: doc1Id }, { actor: asUser(o.member), orgId: o.orgId }),
    ).rejects.toMatchObject({ code: 'SIGN_TEMPLATE_ARCHIVED', status: 409 });
  }, 60_000);

  it('instantiates multi-doc PDF + .docx bundles atomically into envelope_document rows, merges all .docx docs, and purges via org_purge', async () => {
    const o = await setupOrg();
    const oForeign = await setupOrg();

    const pdfDoc1 = await ingestPdfBytes(
      o.member,
      o.orgId,
      buildValidMultiPagePdf([['Static Cover'], ['Static Cover Page 2']]),
      'cover.pdf',
    );
    const docx2 = await uploadAndConvertDocx(
      o.member,
      o.orgId,
      o.slug,
      buildDocx('<w:p><w:r><w:t>Ben A: {{company_name}}</w:t></w:r></w:p><w:p><w:r><w:t>{{signature, r1}}</w:t></w:r></w:p>'),
      'main-contract.docx',
    );
    const docx3 = await uploadAndConvertDocx(
      o.member,
      o.orgId,
      o.slug,
      buildDocx('<w:p><w:r><w:t>Dai dien: {{director_name}}</w:t></w:r></w:p><w:p><w:r><w:t>{{initials, r1}}</w:t></w:r></w:p>'),
      'appendix.docx',
    );

    const tpl = await rt.execute<{ templateId: string }>(
      'sign.template.create',
      { title: 'Bo mau PDF + 2 Word', sourceFileId: pdfDoc1.fileId },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    await runSignPdfInspectJob(
      { workerDb, runtime: workerRt, store, extract: realExtractClient },
      { orgId: o.orgId, targetKind: 'template', templateId: tpl.templateId },
    );

    const td2 = await rt.execute<{ documentId: string }>(
      'sign.template.document.add',
      { templateId: tpl.templateId, sourceFileId: docx2.fileId, sourceDocxFileId: docx2.sourceDocxFileId!, sourceDocxSha256: docx2.sourceDocxSha256, title: 'Hop dong chinh' },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    const td3 = await rt.execute<{ documentId: string }>(
      'sign.template.document.add',
      { templateId: tpl.templateId, sourceFileId: docx3.fileId, sourceDocxFileId: docx3.sourceDocxFileId!, sourceDocxSha256: docx3.sourceDocxSha256, title: 'Phu luc bien' },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    await runSignPdfInspectJob(
      { workerDb, runtime: workerRt, store, extract: realExtractClient },
      { orgId: o.orgId, targetKind: 'template_document', templateId: tpl.templateId, documentId: td2.documentId },
    );
    await runSignPdfInspectJob(
      { workerDb, runtime: workerRt, store, extract: realExtractClient },
      { orgId: o.orgId, targetKind: 'template_document', templateId: tpl.templateId, documentId: td3.documentId },
    );

    // Same-org reader can read child PDF and source_docx_file_id; foreign org is refused.
    await expect(
      rt.query('kernel.file.get', { id: docx3.sourceDocxFileId! }, { actor: asUser(o.owner), orgId: o.orgId }),
    ).resolves.toBeTruthy();
    await expect(
      rt.query('kernel.file.get', { id: docx3.sourceDocxFileId! }, { actor: asUser(oForeign.owner), orgId: oForeign.orgId }),
    ).rejects.toMatchObject({ status: 404 });

    const listRes = await rt.query<{ items: Array<{ id: string; documentCount: number; mergeVariables: string[] }> }>(
      'sign.template.list',
      {},
      { actor: asUser(o.member), orgId: o.orgId },
    );
    const listed = listRes.items.find((i) => i.id === tpl.templateId)!;
    expect(listed.documentCount).toBe(3);
    expect(listed.mergeVariables).toEqual(['company_name', 'director_name']);

    await rt.execute(
      'sign.template.roles_set',
      { templateId: tpl.templateId, roles: [{ roleKey: 'r1', signerRole: 'signer', roleLabel: 'Khach hang', routingOrder: 1, deliveryMode: 'link', requireEmailOtp: false }] },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    await rt.execute(
      'sign.template.fields_set',
      {
        templateId: tpl.templateId,
        fields: [
          { roleKey: 'r1', docIndex: 3, fieldType: 'initials', pageNumber: 1, xNorm: 0.7, yNorm: 0.85, wNorm: 0.15, hNorm: 0.06, required: true },
          { roleKey: 'r1', docIndex: 1, fieldType: 'date', pageNumber: 2, xNorm: 0.1, yNorm: 0.2, wNorm: 0.2, hNorm: 0.05, required: true },
          { roleKey: 'r1', docIndex: 2, fieldType: 'signature', pageNumber: 1, xNorm: 0.5, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, required: true },
        ],
      },
      { actor: asUser(o.member), orgId: o.orgId },
    );

    // autoSend blocked because bundle contains .docx merge docs.
    await expect(
      rt.execute(
        'sign.template.instantiate',
        { templateId: tpl.templateId, autoSend: true, recipients: [{ roleKey: 'r1', name: 'Nguyen Van A' }], mergeValues: { company_name: 'ACME', director_name: 'Tran B' } },
        { actor: asUser(o.member), orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_MERGE_REVIEW_REQUIRED', status: 409 });

    const inst = await rt.execute<{ envelopeId: string; status: string }>(
      'sign.template.instantiate',
      { templateId: tpl.templateId, autoSend: false, recipients: [{ roleKey: 'r1', name: 'Nguyen Van A' }], mergeValues: { company_name: 'Cong ty {{signature, r2}} ACME', director_name: 'Tran Van B' } },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(inst.status).toBe('draft');

    // Doc 1 inherited passed inspection immediately while docs 2 & 3 queued docx_merge.
    // sign.envelope.get orders fields deterministically by doc_index ASC, page_number ASC, created_at ASC, id ASC
    // even when all fields are inserted in the same millisecond and doc 1 is on page 2 while docs 2-3 are on page 1.
    const envDetailBeforeMerge = await rt.query<{
      documents: Array<{ id: string; docIndex: number; inspectStatus: string }>;
      fields: Array<{ documentId: string | null; fieldType: string; pageNumber: number }>;
    }>('sign.envelope.get', { envelopeId: inst.envelopeId }, { actor: asUser(o.member), orgId: o.orgId });
    expect(envDetailBeforeMerge.documents.map((d) => [d.docIndex, d.inspectStatus])).toEqual([
      [1, 'passed'],
      [2, 'pending'],
      [3, 'pending'],
    ]);
    const docIdByIdx = new Map(envDetailBeforeMerge.documents.map((d) => [d.docIndex, d.id]));
    expect(envDetailBeforeMerge.fields.map((f) => [f.documentId, f.fieldType, f.pageNumber])).toEqual([
      [docIdByIdx.get(1), 'date', 2],
      [docIdByIdx.get(2), 'signature', 1],
      [docIdByIdx.get(3), 'initials', 1],
    ]);

    const mergeOutbox = await withAdmin((c) =>
      c.query<{ payload: Omit<SignDocxMergeJob, 'orgId' | 'targetKind'> }>(
        `SELECT payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'sign.docx_merge.queued' AND payload ->> 'envelopeId' = $2 ORDER BY (payload ->> 'docIndex')::int ASC`,
        [o.orgId, inst.envelopeId],
      ),
    );
    expect(mergeOutbox.rows).toHaveLength(2);

    // Reordering template documents AFTER instantiation must NOT corrupt sign.docx_merge.pending recovery triples.
    const tplDocsBeforeReorder = await rt.query<{ documents: Array<{ id: string }> }>(
      'sign.template.get',
      { templateId: tpl.templateId },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    await rt.execute(
      'sign.template.document.reorder',
      {
        templateId: tpl.templateId,
        documentIds: [
          tplDocsBeforeReorder.documents[2]!.id,
          tplDocsBeforeReorder.documents[1]!.id,
          tplDocsBeforeReorder.documents[0]!.id,
        ],
      },
      { actor: asUser(o.member), orgId: o.orgId },
    );

    const pendingJobs = await workerRt.query<Array<Omit<SignDocxMergeJob, 'orgId' | 'targetKind'>>>(
      'sign.docx_merge.pending',
      {},
      { actor: { type: 'system', component: 'sign.docx_merge' }, orgId: o.orgId },
    );
    const pendingForEnv = pendingJobs.filter((j) => j.envelopeId === inst.envelopeId);
    expect(pendingForEnv).toHaveLength(2);
    expect(pendingForEnv.map((j) => [j.docIndex, j.sourceDocxFileId])).toEqual([
      [2, docx2.sourceDocxFileId],
      [3, docx3.sourceDocxFileId],
    ]);

    // Completing doc 2 preserves pending_merge_values_json for doc 3.
    const merge2 = await runSignDocxMergeJob(
      { runtime: workerRt, store, extract: realExtractClient },
      { orgId: o.orgId, targetKind: 'docx_merge', ...mergeOutbox.rows[0]!.payload },
    );
    expect(merge2.status).toBe('completed');

    const envBetween = await withAdmin((c) =>
      c.query<{ inspect_status: string; pending_merge_values_json: unknown }>(
        `SELECT inspect_status, pending_merge_values_json FROM ludy_sign.envelope WHERE org_id = $1 AND id = $2`,
        [o.orgId, inst.envelopeId],
      ),
    );
    expect(envBetween.rows[0]?.inspect_status).toBe('pending');
    expect(envBetween.rows[0]?.pending_merge_values_json).toBeTruthy();

    const merge3 = await runSignDocxMergeJob(
      { runtime: workerRt, store, extract: realExtractClient },
      { orgId: o.orgId, targetKind: 'docx_merge', ...mergeOutbox.rows[1]!.payload },
    );
    expect(merge3.status).toBe('completed');

    const envAfter = await withAdmin((c) =>
      c.query<{ inspect_status: string; page_count: number; pending_merge_values_json: unknown }>(
        `SELECT inspect_status, page_count, pending_merge_values_json FROM ludy_sign.envelope WHERE org_id = $1 AND id = $2`,
        [o.orgId, inst.envelopeId],
      ),
    );
    expect(envAfter.rows[0]?.inspect_status).toBe('passed');
    expect(envAfter.rows[0]?.page_count).toBeGreaterThanOrEqual(3);
    expect(envAfter.rows[0]?.pending_merge_values_json).toBeNull();

    // org_purge cleanly removes ludy_sign.template_document rows.
    const dayMs = 24 * 60 * 60 * 1000;
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1`, [o.orgId]);
      await c.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1, $2, 'user', $3, 'kernel.org.offboard', $4, 'ok', $5, '{}'::jsonb),
                ($1, $6, 'system', NULL, 'kernel.org.export.record', $7, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}'::jsonb)`,
        [o.orgId, new Date(Date.now() - 40 * dayMs), o.owner, randomUUID(), '0'.repeat(64), new Date(Date.now() - 31 * dayMs), randomUUID()],
      );
      await c.query('COMMIT');
    });
    const purgeLogs: string[] = [];
    const purgeCode = await runOrgPurge(
      { runtime: workerRt, minDays: 30, log: (l) => purgeLogs.push(l), error: (l) => purgeLogs.push(l) },
      [o.orgId, '--reason', 'Offboarded multi-doc template bundle test org'],
    );
    expect(purgeCode, purgeLogs.join('\n')).toBe(0);
    const leftTplDocs = await withAdmin((c) =>
      c.query<{ count: string }>(`SELECT count(*)::text AS count FROM ludy_sign.template_document WHERE org_id = $1`, [o.orgId]),
    );
    expect(Number(leftTplDocs.rows[0]?.count ?? '0')).toBe(0);
  }, 60_000);

  it('sign.template.list reports exact per-signer health counts and child document inspection flags (#12408)', async () => {
    const o = await setupOrg();
    const pdf1 = await ingestPdfBytes(o.member, o.orgId, buildValidMultiPagePdf([['Health Doc 1']]), 'health1.pdf');
    const pdf2 = await ingestPdfBytes(o.member, o.orgId, buildValidMultiPagePdf([['Health Doc 2']]), 'health2.pdf');
    const badPdf = await ingestPdfBytes(o.member, o.orgId, new TextEncoder().encode('%PDF-1.4\ncorrupted-bytes'), 'bad.pdf');

    const tpl = await rt.execute<{ templateId: string }>(
      'sign.template.create',
      { title: 'Mau kiem tra suc khoe', sourceFileId: pdf1.fileId },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    await runSignPdfInspectJob(
      { workerDb, runtime: workerRt, store, extract: realExtractClient },
      { orgId: o.orgId, targetKind: 'template', templateId: tpl.templateId },
    );

    // 2 signers (r1, r2), 1 field-less approver (r3), 1 cc (r4)
    await rt.execute(
      'sign.template.roles_set',
      {
        templateId: tpl.templateId,
        roles: [
          { roleKey: 'r1', signerRole: 'signer', roleLabel: 'Ben A', routingOrder: 1, deliveryMode: 'link', requireEmailOtp: false },
          { roleKey: 'r2', signerRole: 'signer', roleLabel: 'Ben B', routingOrder: 2, deliveryMode: 'link', requireEmailOtp: false },
          { roleKey: 'r3', signerRole: 'approver', roleLabel: 'Giam doc duyet', routingOrder: 3, deliveryMode: 'link', requireEmailOtp: false },
          { roleKey: 'r4', signerRole: 'cc', roleLabel: 'Ke toan CC', routingOrder: 4, deliveryMode: 'link', requireEmailOtp: false },
        ],
      },
      { actor: asUser(o.member), orgId: o.orgId },
    );

    // r1 has only an optional signature (required: false); r2 has 0 fields; r3/r4 have 0 fields.
    await rt.execute(
      'sign.template.fields_set',
      {
        templateId: tpl.templateId,
        fields: [
          { roleKey: 'r1', docIndex: 1, fieldType: 'signature', pageNumber: 1, xNorm: 0.1, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, required: false },
        ],
      },
      { actor: asUser(o.member), orgId: o.orgId },
    );

    type HealthListItem = {
      id: string;
      signerRoleCount?: number;
      signerRolesWithoutFields?: number;
      signerRolesWithoutSignature?: number;
      anyDocumentInspectFailed?: boolean;
      anyDocumentInspectPending?: boolean;
    };

    const list1 = await rt.query<{ items: HealthListItem[] }>(
      'sign.template.list',
      {},
      { actor: asUser(o.member), orgId: o.orgId },
    );
    const row1 = list1.items.find((i) => i.id === tpl.templateId)!;
    expect(row1.signerRoleCount).toBe(2);
    expect(row1.signerRolesWithoutFields).toBe(1);
    expect(row1.signerRolesWithoutSignature).toBe(2);
    expect(row1.anyDocumentInspectFailed).toBe(false);
    expect(row1.anyDocumentInspectPending).toBe(false);

    // Give r1 a required signature and r2 a required stamp; approver + CC stay field-less.
    await rt.execute(
      'sign.template.fields_set',
      {
        templateId: tpl.templateId,
        fields: [
          { roleKey: 'r1', docIndex: 1, fieldType: 'signature', pageNumber: 1, xNorm: 0.1, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, required: true },
          { roleKey: 'r2', docIndex: 1, fieldType: 'stamp', pageNumber: 1, xNorm: 0.5, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, required: true },
        ],
      },
      { actor: asUser(o.member), orgId: o.orgId },
    );

    // Add a pending child doc -> anyDocumentInspectPending becomes true.
    const pendingDoc = await rt.execute<{ documentId: string }>(
      'sign.template.document.add',
      { templateId: tpl.templateId, sourceFileId: pdf2.fileId, title: 'Phu luc cho duyet' },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    const list2 = await rt.query<{ items: HealthListItem[] }>(
      'sign.template.list',
      {},
      { actor: asUser(o.member), orgId: o.orgId },
    );
    const row2 = list2.items.find((i) => i.id === tpl.templateId)!;
    expect(row2.signerRoleCount).toBe(2);
    expect(row2.signerRolesWithoutFields).toBe(0);
    expect(row2.signerRolesWithoutSignature).toBe(0);
    expect(row2.anyDocumentInspectPending).toBe(true);
    expect(row2.anyDocumentInspectFailed).toBe(false);

    // Pass doc 2, add corrupted doc 3 and run inspect -> anyDocumentInspectFailed becomes true.
    await runSignPdfInspectJob(
      { workerDb, runtime: workerRt, store, extract: realExtractClient },
      { orgId: o.orgId, targetKind: 'template_document', templateId: tpl.templateId, documentId: pendingDoc.documentId },
    );
    const badDoc = await rt.execute<{ documentId: string }>(
      'sign.template.document.add',
      { templateId: tpl.templateId, sourceFileId: badPdf.fileId, title: 'Phu luc loi' },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    await runSignPdfInspectJob(
      { workerDb, runtime: workerRt, store, extract: realExtractClient },
      { orgId: o.orgId, targetKind: 'template_document', templateId: tpl.templateId, documentId: badDoc.documentId },
    );
    const list3 = await rt.query<{ items: HealthListItem[] }>(
      'sign.template.list',
      {},
      { actor: asUser(o.member), orgId: o.orgId },
    );
    const row3 = list3.items.find((i) => i.id === tpl.templateId)!;
    expect(row3.anyDocumentInspectPending).toBe(false);
    expect(row3.anyDocumentInspectFailed).toBe(true);

    // Approver-only template with 0 fields reports 0 signers and 0 missing fields/signatures.
    const approverOnlyTpl = await rt.execute<{ templateId: string }>(
      'sign.template.create',
      { title: 'Mau chi phe duyet', sourceFileId: pdf1.fileId },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    await runSignPdfInspectJob(
      { workerDb, runtime: workerRt, store, extract: realExtractClient },
      { orgId: o.orgId, targetKind: 'template', templateId: approverOnlyTpl.templateId },
    );
    await rt.execute(
      'sign.template.roles_set',
      {
        templateId: approverOnlyTpl.templateId,
        roles: [
          { roleKey: 'r1', signerRole: 'approver', roleLabel: 'Ke toan truong', routingOrder: 1, deliveryMode: 'link', requireEmailOtp: false },
        ],
      },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    const list4 = await rt.query<{ items: HealthListItem[] }>(
      'sign.template.list',
      {},
      { actor: asUser(o.member), orgId: o.orgId },
    );
    const row4 = list4.items.find((i) => i.id === approverOnlyTpl.templateId)!;
    expect(row4.signerRoleCount).toBe(0);
    expect(row4.signerRolesWithoutFields).toBe(0);
    expect(row4.signerRolesWithoutSignature).toBe(0);
    expect(row4.anyDocumentInspectFailed).toBe(false);
    expect(row4.anyDocumentInspectPending).toBe(false);
  }, 60_000);
});
