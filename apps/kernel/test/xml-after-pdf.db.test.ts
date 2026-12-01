// SPDX-License-Identifier: AGPL-3.0-only
// The seller's original XML that arrives while the same invoice's PDF reading is still pending (#2269, plan
// docs/plan/einvoice-lookup.md section 7) on PostgreSQL 17: the XML revises that proposal instead of becoming its duplicate
// (one pending proposal, revision 2 from the XML, the XML's uploader among its authors, both files showing it), reading the
// PDF again does not put the weaker reading back, the posting names the XML as its source file and happens once; and the
// cases that stay as they were: a PDF proposal already posted, one in another legal entity, one rejected, and the same XML
// twice. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, fileKey, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { extractAndPropose, financeCommands, financeQueries } from '@ludy/mod-finance';
import type { ExtractClient } from '@ludy/extract-contract';
import type { ParsedInvoice } from '@ludy/l10n-vn';
import { inProcessExtract } from './extract-service.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const FIXTURE = readFileSync(new URL('../../extract/test/fixtures/einvoice-basic.xml', import.meta.url), 'utf8');
const PARSED = JSON.parse(readFileSync(new URL('../../../packages/l10n-vn/test/fixtures/einvoice-basic.parsed.json', import.meta.url), 'utf8')) as ParsedInvoice;
const suite = ADMIN ? describe : describe.skip;

class MemoryStore implements BlobStore {
  private readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const b = this.blobs.get(key);
    if (!b) throw new Error('missing blob');
    return b;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

interface Row {
  id: string;
  status: string;
  revision: number;
  source_file_id: string | null;
  extraction_id: string | null;
  duplicate_of: string | null;
  legal_entity_id: string;
  authors: Array<{ type: string; id: string }>;
  payload: { extractionMethod: string; sourceFileId: string; checks: Array<{ id: string; code: string; status: string }>; invoice: { number: string } };
}

suite('the original XML after the PDF on PostgreSQL (#2269)', () => {
  const dbName = `ludy_test_xml_after_pdf_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let worker: Runtime;
  const store = new MemoryStore();
  const users = { owner: '', admin: '', approver: '' };
  let orgId = '';
  let branch = '';
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });

  // crove-extract answers the XML for real; a PDF's text is a stub, and the AI reading of it is the fixture invoice.
  const real = inProcessExtract();
  const extract: ExtractClient = {
    extract: async (kind, bytes) => (kind === 'pdf_text' ? ({ ok: true, kind: 'pdf_text', text: 'x'.repeat(100), pages: 1 } as never) : real.extract(kind, bytes)),
  };
  const reader = (number: string) => ({
    fromText: async () => ({ ...structuredClone(PARSED), source: 'ai' as const, number }),
    fromImage: async () => null,
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function ingest(userId: string, bytes: Uint8Array, filename: string, contentType: string, legalEntityId?: string) {
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(orgId, sha256);
    const generation = await store.put(storageKey, bytes);
    return rt.execute<{ fileId: string; duplicate: boolean }>(
      'kernel.file.ingest',
      { filename, contentType, sizeBytes: bytes.byteLength, sha256, storageKey, generation, source: 'upload', ...(legalEntityId ? { legalEntityId } : {}) },
      { actor: asUser(userId), orgId },
    );
  }
  const xmlOf = (number: string) => new TextEncoder().encode(FIXTURE.replace('<SHDon>1234</SHDon>', `<SHDon>${number}</SHDon>`));
  const pdfOf = (number: string) => new TextEncoder().encode(`%PDF-1.4 hoa don ${number} ${randomUUID()}`);

  // Reads the PDF as the AI would (a proposal), as `by`.
  async function readPdf(number: string, by = users.owner, legalEntityId?: string) {
    const { fileId } = await ingest(by, pdfOf(number), `hd-${number}.pdf`, 'application/pdf', legalEntityId);
    const { proposalId } = await extractAndPropose({ runtime: worker, store, extractor: reader(number) as never, extract, today: () => '2026-10-13' }, orgId, fileId);
    return { fileId, proposalId: proposalId as string };
  }
  async function readXml(number: string, by = users.admin, legalEntityId?: string) {
    const { fileId } = await ingest(by, xmlOf(number), `hd-${number}.xml`, 'application/xml', legalEntityId);
    const { proposalId } = await extractAndPropose({ runtime: worker, store, extractor: null, extract, today: () => '2026-10-13' }, orgId, fileId);
    return { fileId, proposalId: proposalId as string };
  }
  const proposals = (number: string) =>
    admin(async (c) => (await c.query<Row>(`SELECT id, status, revision, source_file_id, extraction_id, duplicate_of, legal_entity_id, authors, payload FROM ludy_kernel.proposal WHERE org_id = $1 AND payload #>> '{invoice,number}' = $2 ORDER BY created_at`, [orgId, number])).rows);
  const fileStatus = async (userId: string, fileId: string) =>
    (await rt.query<Array<{ id: string; status: string; proposalId: string | null }>>('kernel.files.recent', {}, { actor: asUser(userId), orgId })).find((f) => f.id === fileId);
  const activityKinds = (proposalId: string) =>
    admin(async (c) => (await c.query<{ kind: string }>(`SELECT kind FROM ludy_kernel.activity WHERE org_id = $1 AND record_type = 'kernel.proposal' AND record_id = $2 ORDER BY occurred_at`, [orgId, proposalId])).rows.map((r) => r.kind));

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
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    const registry = { commands: [...kernelCommands, ...financeCommands], queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries] };
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register(registry);
    const asWorker = new URL(adminUrl);
    asWorker.username = 'ludy_worker';
    asWorker.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: asWorker.toString(), max: 2 });
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registry);
    for (const key of Object.keys(users) as Array<keyof typeof users>) {
      users[key] = await upsertIdentity(db, { issuer: 'test', subject: key, email: `${key}@xml-after-pdf.test`, name: null });
    }
    ({ orgId } = await createOrg(rt, asUser(users.owner), 'Công ty có hóa đơn gốc đến sau'));
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'admin')`, [orgId, users.admin, users.approver]);
      branch = (await c.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh', 'branch', $2) RETURNING id`, [orgId, users.owner])).rows[0]?.id as string;
    });
  }, 300_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('revises the pending PDF proposal from the XML: one proposal, revision 2, no duplicate flag, the uploaders as authors', async () => {
    const pdf = await readPdf('5001');
    const before = (await proposals('5001'))[0] as Row;
    expect(before).toMatchObject({ status: 'pending', revision: 1, source_file_id: pdf.fileId });
    expect(before.payload.extractionMethod).toBe('pdf_text_ai');

    const xml = await readXml('5001');
    // The same proposal, not a second one.
    expect(xml.proposalId).toBe(pdf.proposalId);
    const after = await proposals('5001');
    expect(after).toHaveLength(1);
    const [proposal] = after as [Row];
    expect(proposal).toMatchObject({ status: 'pending', revision: 2, duplicate_of: null, source_file_id: pdf.fileId });
    expect(proposal.payload.extractionMethod).toBe('einvoice_xml');
    expect(proposal.payload.checks.map((c) => c.code)).not.toContain('duplicate.found');
    // The signature check of the original is on it: the point of fetching the XML.
    expect(proposal.payload.checks.some((c) => c.id === 'signature')).toBe(true);
    // The XML is the document's source file once it is posted, and its run is the proposal's current reading.
    const xmlRun = await admin(async (c) => (await c.query<{ file_id: string }>('SELECT file_id FROM ludy_kernel.extraction WHERE org_id = $1 AND id = $2', [orgId, proposal.extraction_id])).rows[0]);
    expect(xmlRun?.file_id).toBe(xml.fileId);
    expect(proposal.payload.sourceFileId).toBe(xml.fileId);
    // P10: who uploaded the original is an author, besides who uploaded the PDF and the readers.
    const authorIds = proposal.authors.map((a) => a.id);
    expect(authorIds).toEqual(expect.arrayContaining([users.owner, users.admin]));
    expect(await activityKinds(proposal.id)).toEqual(expect.arrayContaining(['proposal.created', 'proposal.original_received']));
    // Both files show the one proposal.
    for (const [user, file] of [[users.owner, pdf.fileId], [users.admin, xml.fileId]] as const) {
      expect(await fileStatus(user, file), file).toMatchObject({ status: 'proposed', proposalId: proposal.id });
    }
  });

  it('makes a decision taken on the PDF reading stale: the approver who saw revision 1 must look again', async () => {
    const pdf = await readPdf('5008');
    const seen = await rt.query<{ revision: number }>('kernel.inbox.get', { id: pdf.proposalId }, { actor: asUser(users.approver), orgId });
    expect(seen.revision).toBe(1);
    await readXml('5008');
    await expect(
      rt.execute('kernel.proposal.approve', { id: pdf.proposalId, revision: seen.revision, acceptFailedChecks: true, acceptUnverifiedSignature: true }, { actor: asMfa(users.approver), orgId }),
    ).rejects.toMatchObject({ code: 'STALE_REVISION' });
    await expect(rt.execute('kernel.proposal.reject', { id: pdf.proposalId, reason: 'x' }, { actor: asUser(users.approver), orgId })).resolves.toEqual({ ok: true });
    expect(((await proposals('5008')) as Row[])[0]).toMatchObject({ status: 'rejected', revision: 2 });
  });

  it('does not let a re-reading of the PDF put the weaker reading back, and re-reads the XML instead', async () => {
    const pdf = await readPdf('5002');
    await readXml('5002');
    await expect(rt.execute('kernel.file.reextract', { fileId: pdf.fileId }, { actor: asUser(users.owner), orgId })).rejects.toMatchObject({ code: 'READ_FROM_ORIGINAL' });
    const [proposal] = (await proposals('5002')) as [Row];
    expect(proposal).toMatchObject({ revision: 2 });
    expect(proposal.payload.extractionMethod).toBe('einvoice_xml');
  });

  it('holds decisions while the original is read again, offers the re-read of the original and not the PDF one, and revises the proposal from it', async () => {
    const pdf = await readPdf('5009');
    const xml = await readXml('5009');
    // After the upgrade only the original can be read again: the proposal's own reading is the XML's.
    const detail = () => rt.query<{ canReextract: boolean; extraction: { inFlight: boolean } | null; revision: number }>('kernel.inbox.get', { id: pdf.proposalId }, { actor: asUser(users.owner), orgId });
    expect((await detail()).canReextract).toBe(false);
    const rows = await rt.query<Array<{ id: string; canReextract: boolean }>>('kernel.files.recent', {}, { actor: asUser(users.owner), orgId });
    expect(rows.find((f) => f.id === pdf.fileId)?.canReextract).toBe(false);
    expect(rows.find((f) => f.id === xml.fileId)?.canReextract).toBe(true);
    // The re-read of the original is in flight: the proposal it will revise can be neither rejected nor edited nor approved.
    const asked = await rt.execute<{ version: number }>('kernel.file.reextract', { fileId: xml.fileId }, { actor: asUser(users.owner), orgId });
    expect((await detail()).extraction?.inFlight).toBe(true);
    await expect(rt.execute('kernel.proposal.reject', { id: pdf.proposalId, reason: 'x' }, { actor: asUser(users.approver), orgId })).rejects.toMatchObject({ code: 'EXTRACTION_PENDING' });
    const seen = (await detail()).revision;
    await expect(
      rt.execute('kernel.proposal.approve', { id: pdf.proposalId, revision: seen, acceptFailedChecks: true, acceptUnverifiedSignature: true }, { actor: asMfa(users.approver), orgId }),
    ).rejects.toMatchObject({ code: 'EXTRACTION_PENDING' });
    // It finishes: the same proposal, revision 3, from the original again; no second proposal.
    const done = await extractAndPropose({ runtime: worker, store, extractor: null, extract, today: () => '2026-10-13' }, orgId, xml.fileId, asked.version);
    expect(done.proposalId).toBe(pdf.proposalId);
    const all = await proposals('5009');
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ status: 'pending', revision: 3 });
    expect(all[0]?.payload.extractionMethod).toBe('einvoice_xml');
  });

  it('leaves the revision alone when a re-read of the PDF that was already running finishes after the original took its place', async () => {
    const pdf = await readPdf('5011');
    const asked = await rt.execute<{ version: number }>('kernel.file.reextract', { fileId: pdf.fileId }, { actor: asUser(users.owner), orgId });
    // The original arrives while the PDF is being read again.
    await readXml('5011');
    expect(((await proposals('5011')) as Row[])[0]).toMatchObject({ revision: 2 });
    await extractAndPropose({ runtime: worker, store, extractor: reader('5011') as never, extract, today: () => '2026-10-13' }, orgId, pdf.fileId, asked.version);
    const [proposal] = (await proposals('5011')) as [Row];
    expect(await proposals('5011')).toHaveLength(1);
    expect(proposal).toMatchObject({ status: 'pending', revision: 2 });
    expect(proposal.payload.extractionMethod).toBe('einvoice_xml');
  });

  it('reports the run of the original while it is read again, and allows the PDF to be read again once the proposal is decided', async () => {
    const pdf = await readPdf('5012');
    const xml = await readXml('5012');
    const asked = await rt.execute<{ version: number }>('kernel.file.reextract', { fileId: xml.fileId }, { actor: asUser(users.owner), orgId });
    const during = await rt.query<{ extraction: { version: number; inFlight: boolean } | null }>('kernel.inbox.get', { id: pdf.proposalId }, { actor: asUser(users.owner), orgId });
    // The XML's second run (version 2), not the PDF's first.
    expect(during.extraction).toMatchObject({ version: asked.version, inFlight: true });
    await extractAndPropose({ runtime: worker, store, extractor: null, extract, today: () => '2026-10-13' }, orgId, xml.fileId, asked.version);
    await rt.execute('kernel.proposal.reject', { id: pdf.proposalId, reason: 'x' }, { actor: asUser(users.approver), orgId });
    const after = await rt.query<{ canReextract: boolean }>('kernel.inbox.get', { id: pdf.proposalId }, { actor: asUser(users.owner), orgId });
    expect(after.canReextract).toBe(true);
  });

  it('flags the original instead of replacing what a person chose on the PDF reading', async () => {
    const pdf = await readPdf('5010');
    const seen = await rt.query<{ revision: number }>('kernel.inbox.get', { id: pdf.proposalId }, { actor: asUser(users.owner), orgId });
    // The account the person picks for line 1: the other of the two the reading could have chosen, so the edit changes something.
    const first = ((await proposals('5010'))[0] as unknown as { payload: { lines: Array<{ debitAccount: string }> } }).payload.lines[0]?.debitAccount;
    const picked = first === '6421' ? '6422' : '6421';
    await rt.execute('kernel.proposal.edit', { id: pdf.proposalId, revision: seen.revision, lineAccounts: [{ lineNo: 1, debitAccount: picked }] }, { actor: asUser(users.owner), orgId });
    const xml = await readXml('5010');
    expect(xml.proposalId).not.toBe(pdf.proposalId);
    const all = await proposals('5010');
    expect(all).toHaveLength(2);
    expect(all.find((p) => p.id === pdf.proposalId)).toMatchObject({ status: 'pending', revision: 2 });
    expect((all.find((p) => p.id === xml.proposalId) as Row).payload.checks.map((c) => c.code)).toContain('duplicate.found');
  });

  it('posts the revised proposal once, naming the XML as the source file of the document', async () => {
    const pdf = await readPdf('5003');
    const xml = await readXml('5003');
    const detail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: pdf.proposalId }, { actor: asUser(users.approver), orgId });
    // The uploaders are authors: a third person approves (P10).
    const done = await rt.execute<{ journalEntryId: string; documentId: string }>('kernel.proposal.approve', { id: pdf.proposalId, revision: detail.revision, acceptUnverifiedSignature: true }, { actor: asMfa(users.approver), orgId });
    expect(done.journalEntryId).toEqual(expect.any(String));
    const documents = await admin(async (c) => (await c.query<{ source_file_id: string }>(`SELECT source_file_id FROM ludy_finance.purchase_document WHERE org_id = $1 AND invoice_number = '5003'`, [orgId])).rows);
    expect(documents).toEqual([{ source_file_id: xml.fileId }]);
    expect(await fileStatus(users.owner, pdf.fileId)).toMatchObject({ status: 'proposed' });
  });

  it('keeps a posted PDF invoice as it was: the XML after it is attached as evidence (#2320), nothing is posted twice', async () => {
    const pdf = await readPdf('5004');
    const detail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: pdf.proposalId }, { actor: asUser(users.approver), orgId });
    await rt.execute('kernel.proposal.approve', { id: pdf.proposalId, revision: detail.revision, acceptFailedChecks: true, acceptUnverifiedSignature: true }, { actor: asMfa(users.approver), orgId });
    const xml = await readXml('5004');
    // No second proposal: the original is the evidence of the posted one (original-attach.db.test.ts).
    expect(xml.proposalId).toBeNull();
    const all = await proposals('5004');
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ id: pdf.proposalId, status: 'executed', revision: 1 });
  });

  it('leaves a PDF proposal of another legal entity alone', async () => {
    const pdf = await readPdf('5005', users.owner, branch);
    const xml = await readXml('5005', users.admin);
    // The original was uploaded for the default entity: a proposal stays in its entity, so this is a second proposal, flagged.
    expect(xml.proposalId).not.toBe(pdf.proposalId);
    const all = await proposals('5005');
    expect(all).toHaveLength(2);
    expect(all.find((p) => p.id === pdf.proposalId)).toMatchObject({ revision: 1, status: 'pending' });
    expect((all.find((p) => p.id === xml.proposalId) as Row).payload.checks.map((c) => c.code)).toContain('duplicate.found');
  });

  it('keeps the original flagged when the invoice has another pending proposal besides the PDF reading', async () => {
    const pdf = await readPdf('5013');
    // A second reading of the same invoice from another PDF (flagged as a duplicate of the first), then the original.
    const other = await readPdf('5013');
    expect(other.proposalId).not.toBe(pdf.proposalId);
    const xml = await readXml('5013');
    expect(xml.proposalId).not.toBe(pdf.proposalId);
    expect(xml.proposalId).not.toBe(other.proposalId);
    expect(((await proposals('5013')) as Row[]).filter((p) => p.payload.extractionMethod === 'pdf_text_ai').map((p) => p.revision)).toEqual([1, 1]);
  });

  it('does not revise a rejected PDF proposal: the XML is a new proposal, not a duplicate', async () => {
    const pdf = await readPdf('5006');
    await rt.execute('kernel.proposal.reject', { id: pdf.proposalId, reason: 'đọc sai' }, { actor: asUser(users.approver), orgId });
    const xml = await readXml('5006');
    expect(xml.proposalId).not.toBe(pdf.proposalId);
    const all = await proposals('5006');
    expect(all).toHaveLength(2);
    expect((all.find((p) => p.id === xml.proposalId) as Row)).toMatchObject({ status: 'pending', revision: 1, duplicate_of: null });
  });

  it('keeps the same XML twice a duplicate file: nothing is revised twice', async () => {
    const pdf = await readPdf('5007');
    const first = await readXml('5007');
    expect(first.proposalId).toBe(pdf.proposalId);
    // The same bytes again are the same file (kernel.file.ingest deduplicates by content hash).
    const again = await ingest(users.admin, xmlOf('5007'), 'hd-5007-again.xml', 'application/xml');
    expect(again.duplicate).toBe(true);
    expect(((await proposals('5007')) as Row[])[0]).toMatchObject({ revision: 2 });
  });

  it('returns both files in kernel.inbox.get and keeps extraction version numbers on the XML run (#2326)', async () => {
    const pdf = await readPdf('5014');
    const before = await rt.query<{
      file: { id: string; filename: string; contentType: string; sizeBytes: string } | null;
      readFromFile: { id: string } | null;
      extraction: { version: number; status: string; proposalVersion: number | null; inFlight: boolean } | null;
    }>('kernel.inbox.get', { id: pdf.proposalId }, { actor: asUser(users.owner), orgId });
    expect(before.file).toMatchObject({ id: pdf.fileId, filename: 'hd-5014.pdf', contentType: 'application/pdf' });
    expect(before.readFromFile).toBeNull();
    expect(before.extraction).toMatchObject({ version: 1, status: 'done', proposalVersion: 1, inFlight: false });

    // Start a PDF re-read, then upgrade via the original XML, then let the PDF re-read fail.
    const pdfRe = await rt.execute<{ version: number }>('kernel.file.reextract', { fileId: pdf.fileId }, { actor: asUser(users.owner), orgId });
    const xml = await readXml('5014');
    expect(xml.proposalId).toBe(pdf.proposalId);
    const failExtractor = { fromText: async () => null, fromImage: async () => null };
    await extractAndPropose({ runtime: worker, store, extractor: failExtractor as never, extract, today: () => '2026-10-13' }, orgId, pdf.fileId, pdfRe.version);

    const afterPdfFail = await rt.query<{
      file: { id: string; filename: string; contentType: string; sizeBytes: string } | null;
      readFromFile: { id: string; filename: string; contentType: string; sizeBytes: string } | null;
      extraction: { version: number; status: string; error: string | null; proposalVersion: number | null; inFlight: boolean } | null;
    }>('kernel.inbox.get', { id: pdf.proposalId }, { actor: asUser(users.owner), orgId });
    expect(afterPdfFail.file).toMatchObject({ id: pdf.fileId, filename: 'hd-5014.pdf', contentType: 'application/pdf', sizeBytes: expect.any(String) });
    expect(afterPdfFail.readFromFile).toMatchObject({ id: xml.fileId, filename: 'hd-5014.xml', contentType: 'application/xml', sizeBytes: expect.any(String) });
    // Version and status follow the XML run, never comparing XML proposalVersion (1) with PDF's failed run (2).
    expect(afterPdfFail.extraction).toEqual({ version: 1, status: 'done', error: null, inFlight: false, proposalVersion: 1 });

    // A failed re-read of the XML itself surfaces on the XML run's versions (version 2 vs proposalVersion 1).
    const xmlRe = await rt.execute<{ version: number }>('kernel.file.reextract', { fileId: xml.fileId }, { actor: asUser(users.owner), orgId });
    const badXmlExtract: ExtractClient = {
      extract: async () => ({ ok: false, kind: 'einvoice_xml', code: 'invalid_xml', message: 'XML không đọc được' }) as never,
    };
    await extractAndPropose({ runtime: worker, store, extractor: null, extract: badXmlExtract, today: () => '2026-10-13' }, orgId, xml.fileId, xmlRe.version);
    const afterXmlFail = await rt.query<{
      extraction: { version: number; status: string; error: string | null; proposalVersion: number | null; inFlight: boolean } | null;
    }>('kernel.inbox.get', { id: pdf.proposalId }, { actor: asUser(users.owner), orgId });
    expect(afterXmlFail.extraction).toEqual({
      version: 2,
      status: 'failed',
      error: 'XML không đọc được',
      inFlight: false,
      proposalVersion: 1,
    });

    // Once decided (rejected), re-reading the initial PDF shows that in-flight PDF run with proposalVersion: null.
    await rt.execute('kernel.proposal.reject', { id: pdf.proposalId, reason: 'x' }, { actor: asUser(users.approver), orgId });
    const pdfAfterReject = await rt.execute<{ version: number }>('kernel.file.reextract', { fileId: pdf.fileId }, { actor: asUser(users.owner), orgId });
    const duringPdfAfterReject = await rt.query<{
      extraction: { version: number; status: string; error: string | null; proposalVersion: number | null; inFlight: boolean } | null;
    }>('kernel.inbox.get', { id: pdf.proposalId }, { actor: asUser(users.owner), orgId });
    expect(duringPdfAfterReject.extraction).toEqual({
      version: pdfAfterReject.version,
      status: 'pending',
      error: null,
      inFlight: true,
      proposalVersion: null,
    });

    // Completing that post-decision PDF re-read with a failure surfaces the failure with proposalVersion: null.
    await extractAndPropose({ runtime: worker, store, extractor: failExtractor as never, extract, today: () => '2026-10-13' }, orgId, pdf.fileId, pdfAfterReject.version);
    const afterPdfFailAfterReject = await rt.query<{
      extraction: { version: number; status: string; error: string | null; proposalVersion: number | null; inFlight: boolean } | null;
    }>('kernel.inbox.get', { id: pdf.proposalId }, { actor: asUser(users.owner), orgId });
    expect(afterPdfFailAfterReject.extraction).toEqual({
      version: pdfAfterReject.version,
      status: 'failed',
      error: expect.any(String),
      inFlight: false,
      proposalVersion: null,
    });

    // A newer post-decision XML re-read supersedes the earlier post-decision PDF failure.
    const xmlAfterPdfFail = await rt.execute<{ version: number }>('kernel.file.reextract', { fileId: xml.fileId }, { actor: asUser(users.owner), orgId });
    const duringXmlAfterPdfFail = await rt.query<{
      extraction: { version: number; status: string; error: string | null; proposalVersion: number | null; inFlight: boolean } | null;
    }>('kernel.inbox.get', { id: pdf.proposalId }, { actor: asUser(users.owner), orgId });
    expect(duringXmlAfterPdfFail.extraction).toEqual({
      version: xmlAfterPdfFail.version,
      status: 'pending',
      error: null,
      inFlight: true,
      proposalVersion: 1,
    });
    await extractAndPropose({ runtime: worker, store, extractor: null, extract: badXmlExtract, today: () => '2026-10-13' }, orgId, xml.fileId, xmlAfterPdfFail.version);
    const afterXmlAfterPdfFail = await rt.query<{
      extraction: { version: number; status: string; error: string | null; proposalVersion: number | null; inFlight: boolean } | null;
    }>('kernel.inbox.get', { id: pdf.proposalId }, { actor: asUser(users.owner), orgId });
    expect(afterXmlAfterPdfFail.extraction).toEqual({
      version: xmlAfterPdfFail.version,
      status: 'failed',
      error: 'XML không đọc được',
      inFlight: false,
      proposalVersion: 1,
    });
  });

  it('keeps a pre-upgrade PDF failure hidden behind the XML run after the upgraded proposal is rejected, while surfacing a post-decision stale PDF re-read (#2326)', async () => {
    const pdf = await readPdf('5016');
    const pdfRe = await rt.execute<{ version: number }>('kernel.file.reextract', { fileId: pdf.fileId }, { actor: asUser(users.owner), orgId });
    const failExtractor = { fromText: async () => null, fromImage: async () => null };
    await extractAndPropose({ runtime: worker, store, extractor: failExtractor as never, extract, today: () => '2026-10-13' }, orgId, pdf.fileId, pdfRe.version);
    const xml = await readXml('5016');
    expect(xml.proposalId).toBe(pdf.proposalId);
    await rt.execute('kernel.proposal.reject', { id: pdf.proposalId, reason: 'x' }, { actor: asUser(users.approver), orgId });

    const afterReject = await rt.query<{
      extraction: { version: number; status: string; error: string | null; proposalVersion: number | null; inFlight: boolean } | null;
    }>('kernel.inbox.get', { id: pdf.proposalId }, { actor: asUser(users.owner), orgId });
    expect(afterReject.extraction).toEqual({
      version: 1,
      status: 'done',
      error: null,
      inFlight: false,
      proposalVersion: 1,
    });

    // If a post-decision PDF re-read later goes stale, it also surfaces with proposalVersion: null.
    const pdfStale = await rt.execute<{ version: number }>('kernel.file.reextract', { fileId: pdf.fileId }, { actor: asUser(users.owner), orgId });
    await admin(async (c) => {
      await c.query(`SET session_replication_role = replica`);
      await c.query(`UPDATE ludy_kernel.extraction SET created_at = now() - interval '2 hours' WHERE org_id = $1 AND file_id = $2`, [orgId, xml.fileId]);
      await c.query(`UPDATE ludy_kernel.proposal SET decided_at = now() - interval '90 minutes' WHERE org_id = $1 AND id = $2`, [orgId, pdf.proposalId]);
      await c.query(
        `UPDATE ludy_kernel.extraction SET created_at = now() - interval '1 hour' WHERE org_id = $1 AND file_id = $2 AND version = $3`,
        [orgId, pdf.fileId, pdfStale.version],
      );
    });
    const afterStale = await rt.query<{
      extraction: { version: number; status: string; error: string | null; proposalVersion: number | null; inFlight: boolean } | null;
    }>('kernel.inbox.get', { id: pdf.proposalId }, { actor: asUser(users.owner), orgId });
    expect(afterStale.extraction).toEqual({
      version: pdfStale.version,
      status: 'pending',
      error: expect.stringMatching(/quá lâu/),
      inFlight: false,
      proposalVersion: null,
    });
  });

  it('compares extraction timestamps against decided_at at microsecond UTC precision (#5658)', async () => {
    const pdf = await readPdf('5017');
    const pdfPreFail = await rt.execute<{ version: number }>('kernel.file.reextract', { fileId: pdf.fileId }, { actor: asUser(users.owner), orgId });
    const xml = await readXml('5017');
    expect(xml.proposalId).toBe(pdf.proposalId);
    const failExtractor = { fromText: async () => null, fromImage: async () => null };
    await extractAndPropose({ runtime: worker, store, extractor: failExtractor as never, extract, today: () => '2026-10-13' }, orgId, pdf.fileId, pdfPreFail.version);
    await rt.execute('kernel.proposal.reject', { id: pdf.proposalId, reason: 'x' }, { actor: asUser(users.approver), orgId });

    // Place the XML reading before an exact millisecond boundary `ms`, the pre-decision PDF failure 400 us into `ms`,
    // and `decided_at` 500 us into `ms` (100 us later, within the exact same JS millisecond).
    const msIso = await admin(async (c) => {
      await c.query(`SET session_replication_role = replica`);
      const { rows } = await c.query<{ ms_iso: string }>(
        `SELECT pg_catalog.to_char((pg_catalog.date_trunc('milliseconds', pg_catalog.now()) - interval '1 hour') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ms_iso`,
      );
      const ms = rows[0]?.ms_iso as string;
      await c.query(
        `UPDATE ludy_kernel.extraction SET created_at = $3::timestamptz - interval '20 milliseconds' WHERE org_id = $1 AND file_id = $2 AND version = 1`,
        [orgId, pdf.fileId, ms],
      );
      await c.query(
        `UPDATE ludy_kernel.extraction SET created_at = $3::timestamptz - interval '10 milliseconds' WHERE org_id = $1 AND file_id = $2`,
        [orgId, xml.fileId, ms],
      );
      await c.query(
        `UPDATE ludy_kernel.extraction SET created_at = $3::timestamptz + interval '400 microseconds' WHERE org_id = $1 AND file_id = $2 AND version = $4`,
        [orgId, pdf.fileId, ms, pdfPreFail.version],
      );
      await c.query(
        `UPDATE ludy_kernel.proposal SET decided_at = $3::timestamptz + interval '500 microseconds' WHERE org_id = $1 AND id = $2`,
        [orgId, pdf.proposalId, ms],
      );
      return ms;
    });

    const beforeDecisionBoundary = await rt.query<{
      extraction: { version: number; status: string; error: string | null; proposalVersion: number | null; inFlight: boolean } | null;
    }>('kernel.inbox.get', { id: pdf.proposalId }, { actor: asUser(users.owner), orgId });
    expect('decided_at_iso' in beforeDecisionBoundary).toBe(false);
    expect(beforeDecisionBoundary.extraction).toEqual({
      version: 1,
      status: 'done',
      error: null,
      inFlight: false,
      proposalVersion: 1,
    });

    // A post-decision PDF re-read failure 100 us after `decided_at` (600 us into the same millisecond `ms`) surfaces.
    const pdfPostFail = await rt.execute<{ version: number }>('kernel.file.reextract', { fileId: pdf.fileId }, { actor: asUser(users.owner), orgId });
    await extractAndPropose({ runtime: worker, store, extractor: failExtractor as never, extract, today: () => '2026-10-13' }, orgId, pdf.fileId, pdfPostFail.version);
    const times = await admin(async (c) => {
      await c.query(`SET session_replication_role = replica`);
      await c.query(
        `UPDATE ludy_kernel.extraction SET created_at = $3::timestamptz + interval '600 microseconds' WHERE org_id = $1 AND file_id = $2 AND version = $4`,
        [orgId, pdf.fileId, msIso, pdfPostFail.version],
      );
      const preRow = (
        await c.query<{ created_at: Date }>(
          `SELECT created_at FROM ludy_kernel.extraction WHERE org_id = $1 AND file_id = $2 AND version = $3`,
          [orgId, pdf.fileId, pdfPreFail.version],
        )
      ).rows[0];
      const postRow = (
        await c.query<{ created_at: Date }>(
          `SELECT created_at FROM ludy_kernel.extraction WHERE org_id = $1 AND file_id = $2 AND version = $3`,
          [orgId, pdf.fileId, pdfPostFail.version],
        )
      ).rows[0];
      const propRow = (
        await c.query<{ decided_at: Date }>(
          `SELECT decided_at FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
          [orgId, pdf.proposalId],
        )
      ).rows[0];
      return {
        preMs: preRow?.created_at.getTime(),
        decidedMs: propRow?.decided_at.getTime(),
        postMs: postRow?.created_at.getTime(),
      };
    });
    expect(times.decidedMs).toEqual(expect.any(Number));
    expect(times.preMs).toBe(times.decidedMs);
    expect(times.postMs).toBe(times.decidedMs);

    const afterDecisionBoundary = await rt.query<{
      extraction: { version: number; status: string; error: string | null; proposalVersion: number | null; inFlight: boolean } | null;
    }>('kernel.inbox.get', { id: pdf.proposalId }, { actor: asUser(users.owner), orgId });
    expect('decided_at_iso' in afterDecisionBoundary).toBe(false);
    expect(afterDecisionBoundary.extraction).toEqual({
      version: pdfPostFail.version,
      status: 'failed',
      error: expect.any(String),
      inFlight: false,
      proposalVersion: null,
    });
  });

  it('compares extraction run_at against proposal decided_at at microsecond UTC precision in kernel.files.recent (#5680)', async () => {
    const pdf = await readPdf('5018');
    const preRun = await rt.execute<{ version: number }>('kernel.file.reextract', { fileId: pdf.fileId }, { actor: asUser(users.owner), orgId });

    // Place version 1 before `ms` and the pre-decision re-read 400 us into `ms` (> 15 min ago so it is stale, allowing reject).
    const preTimes = await admin(async (c) => {
      await c.query(`SET session_replication_role = replica`);
      const { rows } = await c.query<{ ms_iso: string }>(
        `SELECT pg_catalog.to_char((pg_catalog.date_trunc('milliseconds', pg_catalog.now()) - interval '1 hour') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ms_iso`,
      );
      const ms = rows[0]?.ms_iso as string;
      await c.query(
        `UPDATE ludy_kernel.extraction SET created_at = $3::timestamptz - interval '20 milliseconds' WHERE org_id = $1 AND file_id = $2 AND version = 1`,
        [orgId, pdf.fileId, ms],
      );
      await c.query(
        `UPDATE ludy_kernel.extraction SET created_at = $3::timestamptz + interval '400 microseconds' WHERE org_id = $1 AND file_id = $2 AND version = $4`,
        [orgId, pdf.fileId, ms, preRun.version],
      );
      return { ms };
    });

    await rt.execute('kernel.proposal.reject', { id: pdf.proposalId, reason: 'x' }, { actor: asUser(users.approver), orgId });
    const preBoundaryTimes = await admin(async (c) => {
      await c.query(`SET session_replication_role = replica`);
      await c.query(
        `UPDATE ludy_kernel.proposal SET decided_at = $3::timestamptz + interval '500 microseconds' WHERE org_id = $1 AND id = $2`,
        [orgId, pdf.proposalId, preTimes.ms],
      );
      const preRow = (
        await c.query<{ created_at: Date }>(
          `SELECT created_at FROM ludy_kernel.extraction WHERE org_id = $1 AND file_id = $2 AND version = $3`,
          [orgId, pdf.fileId, preRun.version],
        )
      ).rows[0];
      const propRow = (
        await c.query<{ decided_at: Date }>(
          `SELECT decided_at FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
          [orgId, pdf.proposalId],
        )
      ).rows[0];
      return { preMs: preRow?.created_at.getTime(), decidedMs: propRow?.decided_at.getTime() };
    });
    expect(preBoundaryTimes.decidedMs).toEqual(expect.any(Number));
    expect(preBoundaryTimes.preMs).toBe(preBoundaryTimes.decidedMs);

    const recentFile = async () =>
      (
        await rt.query<Array<{ id: string; status: string; error: string | null; proposalId: string | null; proposalStatus: string | null; version: number | null }>>(
          'kernel.files.recent',
          {},
          { actor: asUser(users.owner), orgId },
        )
      ).find((f) => f.id === pdf.fileId);

    // Pre-decision stale pending run (100 us before decided_at, same JS millisecond) preserves 'proposed'.
    const preStaleStatus = await recentFile();
    expect(preStaleStatus).toMatchObject({ id: pdf.fileId, status: 'proposed', proposalId: pdf.proposalId, proposalStatus: 'rejected', version: preRun.version });
    expect('run_at_iso' in preStaleStatus!).toBe(false);
    expect('decided_at_iso' in preStaleStatus!).toBe(false);

    // Completing that pre-decision re-read as failed (same 400 us timestamp) still preserves 'proposed'.
    const failExtractor = { fromText: async () => null, fromImage: async () => null };
    await extractAndPropose({ runtime: worker, store, extractor: failExtractor as never, extract, today: () => '2026-10-13' }, orgId, pdf.fileId, preRun.version);
    expect(await recentFile()).toMatchObject({ id: pdf.fileId, status: 'proposed', proposalId: pdf.proposalId, proposalStatus: 'rejected', version: preRun.version });

    // A post-decision stale pending re-read 100 us after decided_at (600 us into the same millisecond) surfaces as 'failed'.
    const postRun = await rt.execute<{ version: number }>('kernel.file.reextract', { fileId: pdf.fileId }, { actor: asUser(users.owner), orgId });
    const postMs = await admin(async (c) => {
      await c.query(`SET session_replication_role = replica`);
      await c.query(
        `UPDATE ludy_kernel.extraction SET created_at = $3::timestamptz + interval '600 microseconds' WHERE org_id = $1 AND file_id = $2 AND version = $4`,
        [orgId, pdf.fileId, preTimes.ms, postRun.version],
      );
      const postRow = (
        await c.query<{ created_at: Date }>(
          `SELECT created_at FROM ludy_kernel.extraction WHERE org_id = $1 AND file_id = $2 AND version = $3`,
          [orgId, pdf.fileId, postRun.version],
        )
      ).rows[0];
      return postRow?.created_at.getTime();
    });
    expect(postMs).toBe(preBoundaryTimes.decidedMs);

    expect(await recentFile()).toMatchObject({
      id: pdf.fileId,
      status: 'failed',
      error: expect.stringMatching(/quá lâu/),
      proposalId: pdf.proposalId,
      proposalStatus: 'rejected',
      version: postRun.version,
    });

    // Completing that post-decision re-read as failed (still 600 us into the same millisecond) keeps status 'failed'.
    await extractAndPropose({ runtime: worker, store, extractor: failExtractor as never, extract, today: () => '2026-10-13' }, orgId, pdf.fileId, postRun.version);
    expect(await recentFile()).toMatchObject({
      id: pdf.fileId,
      status: 'failed',
      error: expect.any(String),
      proposalId: pdf.proposalId,
      proposalStatus: 'rejected',
      version: postRun.version,
    });
  });

  it('includes both PDF and XML file histories in kernel.proposal.timeline and enforces org_id + le_scope (#2326)', async () => {
    const defaultEntity = await admin(
      async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id as string,
    );
    const accountantDefault = await upsertIdentity(db, { issuer: 'test', subject: 'acc-default', email: 'acc-default@xml-after-pdf.test', name: null });
    const accountantBranch = await upsertIdentity(db, { issuer: 'test', subject: 'acc-branch', email: 'acc-branch@xml-after-pdf.test', name: null });
    const outsider = await upsertIdentity(db, { issuer: 'test', subject: 'outsider', email: 'outsider@xml-after-pdf.test', name: null });
    const otherOrg = (await createOrg(rt, asUser(outsider), 'Tổ chức khác')).orgId;
    await admin(async (c) => {
      for (const [user, entity] of [
        [accountantDefault, defaultEntity],
        [accountantBranch, branch],
      ] as const) {
        await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [orgId, user]);
        await c.query(`INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)`, [
          orgId,
          user,
          entity,
          users.owner,
        ]);
      }
    });

    const pdf = await readPdf('5015', users.owner, branch);
    await rt.execute('kernel.file.reextract', { fileId: pdf.fileId }, { actor: asUser(users.owner), orgId });
    const xml = await readXml('5015', users.admin, branch);
    expect(xml.proposalId).toBe(pdf.proposalId);
    const xmlRe = await rt.execute<{ version: number }>('kernel.file.reextract', { fileId: xml.fileId }, { actor: asUser(users.owner), orgId });
    await extractAndPropose({ runtime: worker, store, extractor: null, extract, today: () => '2026-10-13' }, orgId, xml.fileId, xmlRe.version);

    const fileActivityIds = await admin(
      async (c) =>
        (
          await c.query<{ id: string; record_id: string; kind: string }>(
            `SELECT id, record_id, kind FROM ludy_kernel.activity WHERE org_id = $1 AND record_type = 'kernel.file' AND record_id = ANY($2::uuid[])`,
            [orgId, [pdf.fileId, xml.fileId]],
          )
        ).rows,
    );
    expect(fileActivityIds.some((r) => r.record_id === pdf.fileId && r.kind === 'file.received')).toBe(true);
    expect(fileActivityIds.some((r) => r.record_id === pdf.fileId && r.kind === 'extraction.requested')).toBe(true);
    expect(fileActivityIds.some((r) => r.record_id === xml.fileId && r.kind === 'file.received')).toBe(true);
    expect(fileActivityIds.some((r) => r.record_id === xml.fileId && r.kind === 'extraction.requested')).toBe(true);

    const branchTimeline = await rt.query<{ items: Array<{ id: string; kind: string; recordType: string }> }>(
      'kernel.proposal.timeline',
      { id: pdf.proposalId },
      { actor: asUser(accountantBranch), orgId },
    );
    const timelineIds = branchTimeline.items.map((item) => item.id);
    for (const row of fileActivityIds) expect(timelineIds).toContain(row.id);
    expect(branchTimeline.items.map((i) => i.kind)).toEqual(expect.arrayContaining(['proposal.created', 'proposal.original_received', 'proposal.reextracted']));

    const branchDetail = await rt.query<{ file: { id: string } | null; readFromFile: { id: string } | null }>(
      'kernel.inbox.get',
      { id: pdf.proposalId },
      { actor: asUser(accountantBranch), orgId },
    );
    expect(branchDetail.file?.id).toBe(pdf.fileId);
    expect(branchDetail.readFromFile?.id).toBe(xml.fileId);

    // An accountant scoped only to the default entity cannot read the branch proposal, its files, or its timeline; another org cannot either.
    await expect(rt.query('kernel.proposal.timeline', { id: pdf.proposalId }, { actor: asUser(accountantDefault), orgId })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(rt.query('kernel.inbox.get', { id: pdf.proposalId }, { actor: asUser(accountantDefault), orgId })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(rt.query('kernel.proposal.timeline', { id: pdf.proposalId }, { actor: asUser(outsider), orgId: otherOrg })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
