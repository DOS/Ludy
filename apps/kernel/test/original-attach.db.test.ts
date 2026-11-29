// SPDX-License-Identifier: AGPL-3.0-only
// The seller's original XML that arrives after its invoice was posted from a PDF (#2320, the posted half of #2269; plan
// docs/plan/einvoice-lookup.md section 7) on PostgreSQL 17: it is attached to the posted proposal as evidence, never read
// into a second proposal and never posted again; the entry and the document are not touched; a difference in the amounts is
// a warning a person sees, not a correction; reading the attached file again is refused; and the cases that stay as they
// were (another legal entity, the invoice with two matches). Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes
// its own database.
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
import { enterUser } from './context-token.ts';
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

suite('the original XML after the posting on PostgreSQL (#2320)', () => {
  const dbName = `ludy_test_original_attach_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      users[key] = await upsertIdentity(db, { issuer: 'test', subject: key, email: `${key}@original-attach.test`, name: null });
    }
    ({ orgId } = await createOrg(rt, asUser(users.owner), 'Công ty có hóa đơn gốc đến sau khi ghi sổ'));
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

  interface Original {
    fileId: string;
    filename: string;
    differs: boolean;
    signature: { status: string } | null;
  }
  interface Detail {
    revision: number;
    status: string;
    originals: Original[];
    canReextract: boolean;
  }
  const detailOf = (userId: string, id: string) => rt.query<Detail>('kernel.inbox.get', { id }, { actor: asUser(userId), orgId });
  const runOf = (fileId: string) =>
    admin(async (c) =>
      (await c.query<{ original_of_proposal_id: string | null; original_differs: boolean | null; status: string; method: string }>(
        'SELECT original_of_proposal_id, original_differs, status, method FROM ludy_kernel.extraction WHERE org_id = $1 AND file_id = $2 ORDER BY version',
        [orgId, fileId],
      )).rows,
    );
  // The books as they stand: the invoice's document and the totals of every entry of the org (nothing else posts here
  // while a test runs), so a second posting or any change would show.
  const ledger = (number: string) =>
    admin(async (c) => ({
      documents: (
        await c.query<{ id: string; source_file_id: string; proposal_id: string; subtotal: string; vat_amount: string; total: string }>(
          `SELECT id, source_file_id, proposal_id, subtotal::text, vat_amount::text, total::text FROM ludy_finance.purchase_document WHERE org_id = $1 AND invoice_number = $2 ORDER BY id`,
          [orgId, number],
        )
      ).rows,
      entries: (await c.query<{ entries: string; debit: string }>(`SELECT (SELECT count(*) FROM ludy_finance.journal_entry WHERE org_id = $1)::text AS entries, (SELECT coalesce(sum(debit), 0) FROM ludy_finance.journal_line WHERE org_id = $1)::text AS debit`, [orgId])).rows[0],
    }));
  const documentCount = (number: string) =>
    admin(async (c) => Number((await c.query<{ n: string }>(`SELECT count(*) AS n FROM ludy_finance.purchase_document WHERE org_id = $1 AND invoice_number = $2`, [orgId, number])).rows[0]?.n));

  // Reads and approves the PDF of an invoice: the posting an original comes after.
  async function postPdf(number: string, by = users.owner, legalEntityId?: string, reading = reader(number), exchangeRate?: string, postingDate?: string) {
    const { fileId } = await ingest(by, pdfOf(number), `hd-${number}.pdf`, 'application/pdf', legalEntityId);
    const { proposalId } = await extractAndPropose({ runtime: worker, store, extractor: reading as never, extract, today: () => '2026-10-13' }, orgId, fileId);
    // A fresh org has no rule for the discount line: the person who uploaded it picks its account, a third person approves.
    const read = await detailOf(users.owner, proposalId as string);
    await rt.execute('kernel.proposal.edit', { id: proposalId, revision: read.revision, lineAccounts: [{ lineNo: 3, debitAccount: '6421' }], ...(exchangeRate ? { exchangeRate } : {}) }, { actor: asUser(by), orgId });
    const detail = await detailOf(users.approver, proposalId as string);
    await rt.execute('kernel.proposal.approve', { id: proposalId, revision: detail.revision, acceptFailedChecks: true, acceptUnverifiedSignature: true, ...(postingDate ? { postingDate } : {}) }, { actor: asMfa(users.approver), orgId });
    return { fileId, proposalId: proposalId as string };
  }

  it('attaches the original to the posted proposal: no second proposal, no second posting, the books untouched', async () => {
    const pdf = await postPdf('6001');
    const before = await ledger('6001');
    expect(before.documents).toHaveLength(1);

    const xml = await readXml('6001');
    // Nothing of its own: the run is the evidence of the posted proposal.
    expect(xml.proposalId).toBeNull();
    const all = await proposals('6001');
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ id: pdf.proposalId, status: 'executed', duplicate_of: null });
    expect(await runOf(xml.fileId)).toEqual([{ original_of_proposal_id: pdf.proposalId, original_differs: false, status: 'done', method: 'einvoice_xml' }]);
    // The entry and the document are exactly as they were (the document still names the PDF as its source).
    expect(await ledger('6001')).toEqual(before);
    expect(before.documents[0]?.source_file_id).toBe(pdf.fileId);
    expect(await activityKinds(pdf.proposalId)).toContain('proposal.original_attached');
    // Both files show the one proposal, executed; the original cannot be read again.
    expect(await fileStatus(users.owner, pdf.fileId)).toMatchObject({ status: 'proposed', proposalId: pdf.proposalId });
    expect(await fileStatus(users.admin, xml.fileId)).toMatchObject({ status: 'proposed', proposalId: pdf.proposalId });
    const files = await rt.query<Array<{ id: string; canReextract: boolean }>>('kernel.files.recent', {}, { actor: asUser(users.owner), orgId });
    expect(files.find((f) => f.id === xml.fileId)?.canReextract).toBe(false);
    await expect(rt.execute('kernel.file.reextract', { fileId: xml.fileId }, { actor: asUser(users.owner), orgId })).rejects.toMatchObject({ code: 'PROPOSAL_DECIDED' });
    // The posted proposal's screen lists the original, its signature result and that its amounts match.
    const detail = await detailOf(users.owner, pdf.proposalId);
    expect(detail.originals).toEqual([expect.objectContaining({ fileId: xml.fileId, filename: 'hd-6001.xml', differs: false })]);
    expect(detail.originals[0]?.signature).not.toBeNull();
  });

  it('warns a person when the original amounts are not the posted ones, and changes nothing in the books', async () => {
    // The PDF was read with a total the seller did not issue (a smaller discount); the original has the real one.
    const wrong = (number: string) => ({
      fromText: async () => {
        // A smaller discount, consistently: subtotal 1900000, VAT 190000, total 2090000 (the original says 1980000).
        const invoice = { ...structuredClone(PARSED), source: 'ai' as const, number, subtotal: '1900000', vatTotal: '190000', total: '2090000' };
        const discount = invoice.lines.find((l) => l.nature === 'discount');
        if (discount) discount.amount = '100000';
        invoice.taxBreakdown = [{ rate: '10%', taxableAmount: '1900000', vatAmount: '190000' }];
        return invoice;
      },
      fromImage: async () => null,
    });
    const pdf = await postPdf('6002', users.owner, undefined, wrong('6002'));
    const before = await ledger('6002');
    const xml = await readXml('6002');
    expect(xml.proposalId).toBeNull();
    expect(await proposals('6002')).toHaveLength(1);
    expect((await runOf(xml.fileId))[0]).toMatchObject({ original_of_proposal_id: pdf.proposalId, original_differs: true });
    // Never corrected by itself: the entry and the document are as posted.
    expect(await ledger('6002')).toEqual(before);
    expect(before.documents[0]?.total).toMatch(/^2090000(\.0+)?$/);
    expect((await detailOf(users.owner, pdf.proposalId)).originals[0]).toMatchObject({ fileId: xml.fileId, differs: true });
    const activity = await admin(async (c) => (await c.query<{ summary: string }>(`SELECT summary FROM ludy_kernel.activity WHERE org_id = $1 AND record_id = $2 AND kind = 'proposal.original_attached'`, [orgId, pdf.proposalId])).rows);
    expect(activity[0]?.summary).toContain('KHÁC');
  });

  it('keeps every original that comes: a second XML of the invoice is attached too', async () => {
    const pdf = await postPdf('6003');
    const first = await readXml('6003');
    // The same invoice in other bytes (another file): attached as well, newest first.
    const bytes = new TextEncoder().encode(FIXTURE.replace('<SHDon>1234</SHDon>', '<SHDon>6003</SHDon>') + '\n<!-- again -->');
    const { fileId } = await ingest(users.admin, bytes, 'hd-6003-b.xml', 'application/xml');
    const second = await extractAndPropose({ runtime: worker, store, extractor: null, extract, today: () => '2026-10-13' }, orgId, fileId);
    expect(second.proposalId).toBeNull();
    expect(await proposals('6003')).toHaveLength(1);
    expect((await detailOf(users.owner, pdf.proposalId)).originals.map((o) => o.fileId)).toEqual([fileId, first.fileId]);
    expect(await documentCount('6003')).toBe(1);
  });

  it('attaches only inside the same legal entity: an original uploaded for another entity is flagged as before', async () => {
    const pdf = await postPdf('6004', users.owner, branch);
    // The original was uploaded for the default entity: a proposal stays in its entity, so the original is a second
    // proposal there, flagged as the duplicate it is.
    const xml = await readXml('6004', users.admin);
    expect(xml.proposalId).not.toBeNull();
    expect(xml.proposalId).not.toBe(pdf.proposalId);
    const all = await proposals('6004');
    expect(all).toHaveLength(2);
    expect((all.find((p) => p.id === xml.proposalId) as Row).payload.checks.map((c) => c.code)).toContain('duplicate.found');
    expect((await runOf(xml.fileId))[0]).toMatchObject({ original_of_proposal_id: null, original_differs: null });
    expect((await detailOf(users.owner, pdf.proposalId)).originals).toEqual([]);
  });

  it('flags the original instead when the invoice has more than one match', async () => {
    // Two PDFs of one invoice, both read; the first posted. The XML finds two proposals of the invoice, so it is not
    // attached to either: it is a flagged proposal for a person to sort out.
    const pdf = await postPdf('6005');
    const { fileId } = await ingest(users.owner, pdfOf('6005'), 'hd-6005-b.pdf', 'application/pdf');
    const second = await extractAndPropose({ runtime: worker, store, extractor: reader('6005') as never, extract, today: () => '2026-10-13' }, orgId, fileId);
    expect(second.proposalId).not.toBe(pdf.proposalId);
    const xml = await readXml('6005');
    expect(xml.proposalId).not.toBeNull();
    expect((await runOf(xml.fileId))[0]).toMatchObject({ original_of_proposal_id: null });
    expect(await documentCount('6005')).toBe(1);
  });

  it('refuses a run whose shape says it is the original of a proposal but is not a finished XML reading', async () => {
    const pdf = await postPdf('6006');
    const { fileId } = await ingest(users.owner, pdfOf('6006b'), 'hd-6006b.pdf', 'application/pdf');
    // The database itself refuses the shape: an original is an e-invoice XML run that is done, and the two columns go together.
    await expect(
      admin((c) =>
        c.query(`INSERT INTO ludy_kernel.extraction (org_id, file_id, method, status, original_of_proposal_id, original_differs, completed_at) VALUES ($1, $2, 'pdf_text_ai', 'done', $3, false, now())`, [orgId, fileId, pdf.proposalId]),
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      admin((c) => c.query(`INSERT INTO ludy_kernel.extraction (org_id, file_id, method, status, original_of_proposal_id, completed_at) VALUES ($1, $2, 'einvoice_xml', 'done', $3, now())`, [orgId, fileId, pdf.proposalId])),
    ).rejects.toMatchObject({ code: '23514' });
    // And it must name a proposal of the same org.
    await expect(
      admin((c) =>
        c.query(`INSERT INTO ludy_kernel.extraction (org_id, file_id, method, status, original_of_proposal_id, original_differs, completed_at) VALUES ($1, $2, 'einvoice_xml', 'done', $3, false, now())`, [orgId, fileId, randomUUID()]),
      ),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('compares a foreign-currency invoice in its own currency: another rate in dong is not a difference', async () => {
    const thousandth = (v: string) => String(Number(v) / 1000);
    // The invoice in USD, 1/1000 of the fixture's amounts; a person entered 24500 on the PDF reading, the original says 25000.
    const usdReading = (number: string) => ({
      fromText: async () => {
        const invoice = { ...structuredClone(PARSED), source: 'ai' as const, number, currency: 'USD' };
        invoice.subtotal = thousandth(invoice.subtotal);
        invoice.vatTotal = thousandth(invoice.vatTotal);
        invoice.total = thousandth(invoice.total);
        for (const l of invoice.lines) {
          l.amount = thousandth(l.amount);
          if (l.unitPrice) l.unitPrice = thousandth(l.unitPrice);
        }
        invoice.taxBreakdown = invoice.taxBreakdown.map((t) => ({ ...t, taxableAmount: thousandth(t.taxableAmount), vatAmount: thousandth(t.vatAmount) }));
        return invoice;
      },
      fromImage: async () => null,
    });
    const pdf = await postPdf('6008', users.owner, undefined, usdReading('6008'), '24500');
    const before = await ledger('6008');
    const usdXml = FIXTURE.replace('<SHDon>1234</SHDon>', '<SHDon>6008</SHDon>')
      .replace('<DVTTe>VND</DVTTe>', '<DVTTe>USD</DVTTe>')
      .replace('<TGia>1</TGia>', '<TGia>25000</TGia>')
      .replace(/<DGia>(\d+)<\/DGia>/g, (_m, v: string) => `<DGia>${thousandth(v)}</DGia>`)
      .replace(/<ThTien>(\d+)<\/ThTien>/g, (_m, v: string) => `<ThTien>${thousandth(v)}</ThTien>`)
      .replace(/<(TThue|TgTCThue|TgTThue|TgTTTBSo)>(\d+)<\/\1>/g, (_m, tag: string, v: string) => `<${tag}>${thousandth(v)}</${tag}>`);
    const { fileId } = await ingest(users.admin, new TextEncoder().encode(usdXml), 'hd-6008.xml', 'application/xml');
    const read = await extractAndPropose({ runtime: worker, store, extractor: null, extract, today: () => '2026-10-13' }, orgId, fileId);
    expect(read.proposalId).toBeNull();
    expect((await runOf(fileId))[0]).toMatchObject({ original_of_proposal_id: pdf.proposalId, original_differs: false });
    expect(await ledger('6008')).toEqual(before);
  });

  it('flags the original instead of attaching it when the original has a failing check', async () => {
    const pdf = await postPdf('6009');
    // The totals do not add up: a check fails, so the file is not the invoice's evidence but a flagged proposal.
    const broken = FIXTURE.replace('<SHDon>1234</SHDon>', '<SHDon>6009</SHDon>').replace('<TgTTTBSo>1980000</TgTTTBSo>', '<TgTTTBSo>1990000</TgTTTBSo>');
    const { fileId } = await ingest(users.admin, new TextEncoder().encode(broken), 'hd-6009.xml', 'application/xml');
    const read = await extractAndPropose({ runtime: worker, store, extractor: null, extract, today: () => '2026-10-13' }, orgId, fileId);
    expect((await runOf(fileId))[0]).toMatchObject({ original_of_proposal_id: null });
    expect(await documentCount('6009')).toBe(1);
    expect((await detailOf(users.owner, pdf.proposalId)).originals).toEqual([]);
    // Whatever the reader made of it, it is not attached and nothing is posted twice.
    expect(read.proposalId === null || read.proposalId !== pdf.proposalId).toBe(true);
  });

  it('lets only the system context insert a run that names a proposal: a member context cannot fake the evidence', async () => {
    const pdf = await postPdf('6010');
    const { fileId } = await ingest(users.owner, pdfOf('6010b'), 'hd-6010b.pdf', 'application/pdf');
    const insert = `INSERT INTO ludy_kernel.extraction (org_id, file_id, method, status, original_of_proposal_id, original_differs, completed_at) VALUES ($1, $2, 'einvoice_xml', 'done', $3, false, now())`;
    // A user context of the tenant role (owner and an admin) is refused by the guard, whatever its role in the org.
    for (const userId of [users.owner, users.admin]) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await enterUser(c, userId, orgId);
        await expect(c.query(insert, [orgId, fileId, pdf.proposalId])).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('EXTRACTION_ORIGINAL_SYSTEM_ONLY') });
      } finally {
        await c.query('ROLLBACK');
        c.release();
      }
    }
    // The system context (the worker) may.
    const system = await workerPool.connect();
    try {
      await system.query('BEGIN');
      await system.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
      await expect(system.query(insert, [orgId, fileId, pdf.proposalId])).resolves.toMatchObject({ rowCount: 1 });
    } finally {
      await system.query('ROLLBACK');
      system.release();
    }
  });

  it('never changes the attachment once the run is finished', async () => {
    const pdf = await postPdf('6007');
    const xml = await readXml('6007');
    await expect(
      admin((c) => c.query(`UPDATE ludy_kernel.extraction SET original_differs = true WHERE org_id = $1 AND file_id = $2`, [orgId, xml.fileId])),
    ).rejects.toMatchObject({ code: '42501' });
    expect((await runOf(xml.fileId))[0]).toMatchObject({ original_of_proposal_id: pdf.proposalId, original_differs: false });
  });
  // #2335: a person is told when the attached original differs from the posting or its signature is not verified. The
  // dispatch runs as the worker's kernel-notify job does; the ledger is not touched by any of it.
  const SYSTEM = { type: 'system' as const, component: 'test.notify' };
  const flaggedEvents = (proposalId: string) =>
    admin(async (c) => (await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'kernel.proposal.original_flagged' AND payload ->> 'proposalId' = $2 ORDER BY id`, [orgId, proposalId])).rows.map((r) => r.id));
  async function dispatchFlagged(proposalId: string): Promise<number> {
    let sent = 0;
    for (const eventId of await flaggedEvents(proposalId)) {
      sent += (await worker.execute<{ sent: number }>('kernel.notification.dispatch', { eventId }, { actor: SYSTEM, orgId })).sent;
      // A replay of the same event writes nothing.
      expect((await worker.execute<{ sent: number }>('kernel.notification.dispatch', { eventId }, { actor: SYSTEM, orgId })).sent).toBe(0);
    }
    return sent;
  }
  const flaggedFor = async (userId: string, proposalId: string) =>
    (await rt.query<{ items: Array<{ kind: string; subjectId: string | null; detail: Record<string, string> }> }>('kernel.notification.list', {}, { actor: asUser(userId), orgId })).items.filter(
      (n) => n.kind === 'kernel.original_flagged' && n.subjectId === proposalId,
    );

  it('notifies the uploader and the approver when the original differs from the posting, and changes nothing in the books (#2335)', async () => {
    const wrong = {
      fromText: async () => {
        const invoice = { ...structuredClone(PARSED), source: 'ai' as const, number: '6020', subtotal: '1900000', vatTotal: '190000', total: '2090000' };
        const discount = invoice.lines.find((l) => l.nature === 'discount');
        if (discount) discount.amount = '100000';
        invoice.taxBreakdown = [{ rate: '10%', taxableAmount: '1900000', vatAmount: '190000' }];
        return invoice;
      },
      fromImage: async () => null,
    };
    // The owner uploaded the PDF, the approver posted it, the admin uploads the original.
    const pdf = await postPdf('6020', users.owner, undefined, wrong);
    const before = await ledger('6020');
    const xml = await readXml('6020', users.admin);
    expect((await runOf(xml.fileId))[0]).toMatchObject({ original_of_proposal_id: pdf.proposalId, original_differs: true });
    expect(await flaggedEvents(pdf.proposalId)).toHaveLength(1);
    // Two people: the original's uploader and the posting's approver. Not the owner, who only uploaded the PDF.
    expect(await dispatchFlagged(pdf.proposalId)).toBe(2);
    for (const who of [users.admin, users.approver]) {
      expect(await flaggedFor(who, pdf.proposalId), who).toEqual([expect.objectContaining({ detail: expect.objectContaining({ differs: 'true' }) })]);
    }
    expect(await flaggedFor(users.owner, pdf.proposalId)).toEqual([]);
    // Never a change of the books, and the notice carries the proposal's entity.
    expect(await ledger('6020')).toEqual(before);
    const rows = await admin(async (c) => (await c.query<{ legal_entity_id: string; detail: Record<string, string> }>(`SELECT legal_entity_id, detail FROM ludy_kernel.notification WHERE org_id = $1 AND kind = 'kernel.original_flagged' AND subject_id = $2`, [orgId, pdf.proposalId])).rows);
    const entity = (await proposals('6020'))[0]?.legal_entity_id;
    expect(rows.map((r) => r.legal_entity_id)).toEqual([entity, entity]);
    // Ids and codes only: no title, no file name.
    expect(Object.keys(rows[0]?.detail ?? {}).sort()).toEqual(['differs', 'signature']);
  });

  it('notifies for an original whose amounts match but whose signature is not verified, and keeps the entity of a branch posting (#2335)', async () => {
    const pdf = await postPdf('6021', users.owner, branch);
    const xml = await readXml('6021', users.admin, branch);
    expect((await runOf(xml.fileId))[0]).toMatchObject({ original_of_proposal_id: pdf.proposalId, original_differs: false });
    expect(await dispatchFlagged(pdf.proposalId)).toBe(2);
    expect(await flaggedFor(users.admin, pdf.proposalId)).toEqual([expect.objectContaining({ detail: expect.objectContaining({ differs: 'false', signature: expect.stringMatching(/^(unverified|none)$/) }) })]);
    const rows = await admin(async (c) => (await c.query<{ legal_entity_id: string }>(`SELECT legal_entity_id FROM ludy_kernel.notification WHERE org_id = $1 AND kind = 'kernel.original_flagged' AND subject_id = $2`, [orgId, pdf.proposalId])).rows);
    expect(rows.map((r) => r.legal_entity_id)).toEqual([branch, branch]);
  });

  it('says nothing when the original matches the posting and its signature is verified (#2335)', async () => {
    const pdf = await postPdf('6022');
    // The reading service answers a verified signature for this XML.
    const verified: ExtractClient = {
      extract: async (kind, bytes) => {
        const answer = (await extract.extract(kind, bytes)) as { ok: boolean; kind: string; invoice?: Record<string, unknown> };
        if (answer.ok && answer.kind === 'einvoice_xml' && answer.invoice) {
          answer.invoice.signature = { status: 'verified', reason: null, signer: 'Công ty bán hàng', issuer: 'CA test', signedAt: '2026-10-01T08:00:00+07:00' };
        }
        return answer as never;
      },
    };
    const { fileId } = await ingest(users.admin, xmlOf('6022'), 'hd-6012.xml', 'application/xml');
    const read = await extractAndPropose({ runtime: worker, store, extractor: null, extract: verified, today: () => '2026-10-13' }, orgId, fileId);
    expect(read.proposalId).toBeNull();
    expect((await runOf(fileId))[0]).toMatchObject({ original_of_proposal_id: pdf.proposalId, original_differs: false });
    expect(await flaggedEvents(pdf.proposalId)).toEqual([]);
    expect(await flaggedFor(users.admin, pdf.proposalId)).toEqual([]);
  });
  // What an original says differently from the posted document, worked out by code from the stored rows (#2376).
  interface Explained {
    originals: Array<{
      fileId: string;
      differs: boolean;
      signature: { status: string } | null;
      difference: {
        currency: { posted: string; read: string } | null;
        currencyCode: string;
        fields: Array<{ field: string; posted: string | null; read: string; delta: string | null }>;
        linesComparison: string;
        lines: Array<{ lineNo: number; posted: string; read: string; delta: string }>;
      } | null;
    }>;
  }
  const differenceOf = (userId: string, proposalId: string) => rt.query<Explained | null>('finance.original.difference', { proposalId }, { actor: asUser(userId), orgId });

  it('shows by code which totals and lines of a differing original are not the posted ones, and nothing for one that matches (#2376)', async () => {
    // The PDF was read with a smaller discount: subtotal 1900000, VAT 190000, total 2090000; the original says 1800000, 180000 and 1980000.
    const wrong = (number: string) => ({
      fromText: async () => {
        const invoice = { ...structuredClone(PARSED), source: 'ai' as const, number, subtotal: '1900000', vatTotal: '190000', total: '2090000' };
        const discount = invoice.lines.find((l) => l.nature === 'discount');
        if (discount) discount.amount = '100000';
        invoice.taxBreakdown = [{ rate: '10%', taxableAmount: '1900000', vatAmount: '190000' }];
        return invoice;
      },
      fromImage: async () => null,
    });
    const pdf = await postPdf('6101', users.owner, undefined, wrong('6101'));
    const xml = await readXml('6101');
    const before = await ledger('6101');
    const found = await differenceOf(users.owner, pdf.proposalId);
    expect(found?.originals).toHaveLength(1);
    const original = found?.originals[0];
    expect(original).toMatchObject({ fileId: xml.fileId, differs: true });
    expect(original?.difference).toEqual({
      currency: null,
      currencyCode: 'VND',
      fields: [
        { field: 'subtotal', posted: '1900000', read: '1800000', delta: '-100000' },
        { field: 'vat', posted: '190000', read: '180000', delta: '-10000' },
        { field: 'total', posted: '2090000', read: '1980000', delta: '-110000' },
      ],
      linesComparison: 'same_count',
      lineCounts: null,
      // The discount line, as the books keep it (negative); the note line of nothing is no line on either side.
      lines: [{ lineNo: 3, posted: '-100000', read: '-200000', delta: '-100000' }],
    });
    // A read: the books are exactly as they were.
    expect(await ledger('6101')).toEqual(before);

    // An original that matches the posting lists no difference at all (the lines line up as the books keep them).
    const same = await postPdf('6102');
    await readXml('6102');
    expect((await differenceOf(users.owner, same.proposalId))?.originals[0]).toMatchObject({ differs: false, difference: { currency: null, currencyCode: 'VND', fields: [], linesComparison: 'same_count', lines: [] } });
  });

  it('answers null for a proposal with no original, and not found for a proposal of another entity than a limited member sees (#2376)', async () => {
    const plain = await postPdf('6103');
    expect(await differenceOf(users.owner, plain.proposalId)).toBeNull();
    // A pending proposal has no original either.
    const { fileId } = await ingest(users.owner, pdfOf('6104'), 'hd-6104.pdf', 'application/pdf');
    const pending = await extractAndPropose({ runtime: worker, store, extractor: reader('6104') as never, extract, today: () => '2026-10-13' }, orgId, fileId);
    expect(await differenceOf(users.owner, pending.proposalId as string)).toBeNull();

    const posted = await postPdf('6105', users.owner, branch);
    await readXml('6105', users.admin, branch);
    expect((await differenceOf(users.owner, posted.proposalId))?.originals).toHaveLength(1);
    // Members limited to one entity: the branch's member reads it, a member limited to the default entity does not find it.
    const [defaultEntity] = (await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))).rows;
    const limited = async (subject: string, entity: string) => {
      const userId = await upsertIdentity(db, { issuer: 'test', subject, email: `${subject}@original-attach.test`, name: null });
      await admin(async (c) => {
        await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [orgId, userId]);
        await c.query(`INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)`, [orgId, userId, entity, users.owner]);
      });
      return userId;
    };
    const branchMember = await limited('branch-2376', branch);
    const defaultMember = await limited('default-2376', defaultEntity?.id as string);
    expect((await differenceOf(branchMember, posted.proposalId))?.originals).toHaveLength(1);
    await expect(differenceOf(defaultMember, posted.proposalId)).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
  });

  it('answers null once the posting is reversed: the document is voided and there is nothing posted left to compare with (#2376)', async () => {
    const pdf = await postPdf('6106');
    await readXml('6106');
    expect(await differenceOf(users.owner, pdf.proposalId)).not.toBeNull();
    // A void row as the reversal leaves it; the triggers that tie it to its reversal entry are off for this one statement, which is all this read looks at.
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(`INSERT INTO ludy_finance.purchase_document_void (org_id, document_id, reversal_entry_id, reason) SELECT org_id, id, $2, 'Hủy hóa đơn' FROM ludy_finance.purchase_document WHERE org_id = $1 AND proposal_id = $3`, [orgId, randomUUID(), pdf.proposalId]);
      await c.query('COMMIT');
    });
    expect(await differenceOf(users.owner, pdf.proposalId)).toBeNull();
  });
  // What a person may do about a differing original (#2376 B2): reverse the posting, then read the original again.
  type Remedy =
    | { state: 'can_reverse'; entryId: string; entryDate: string }
    | { state: 'reversal_pending'; reversalProposalId: string }
    | { state: 'locked'; lockedThrough: string }
    | { state: 'cannot' }
    | { state: 'voided'; originals: Array<{ fileId: string; filename: string; rereadProposalId: string | null }> };
  const remedyOf = (userId: string, proposalId: string) => rt.query<Remedy | null>('finance.original.remedy', { proposalId }, { actor: asUser(userId), orgId });
  // The PDF was read with a smaller discount than the original has, so the original differs from the posting.
  const differing = (number: string) => ({
    fromText: async () => {
      const invoice = { ...structuredClone(PARSED), source: 'ai' as const, number, subtotal: '1900000', vatTotal: '190000', total: '2090000' };
      const discount = invoice.lines.find((l) => l.nature === 'discount');
      if (discount) discount.amount = '100000';
      invoice.taxBreakdown = [{ rate: '10%', taxableAmount: '1900000', vatAmount: '190000' }];
      return invoice;
    },
    fromImage: async () => null,
  });
  const entryOf = (number: string) =>
    admin(async (c) =>
      (
        await c.query<{ id: string; entry_date: string }>(
          `SELECT e.id, e.entry_date::text AS entry_date FROM ludy_finance.journal_entry e JOIN ludy_finance.purchase_document d ON d.org_id = e.org_id AND d.id = e.source_id
           WHERE e.org_id = $1 AND e.source_type = 'finance.purchase_document' AND d.invoice_number = $2 AND e.reverses_entry_id IS NULL`,
          [orgId, number],
        )
      ).rows[0] as { id: string; entry_date: string },
    );

  it('offers the reversal while a differing posting stands, then the re-read once the reversal voided it, and the re-read makes a new pending proposal (#2376 B2)', async () => {
    const pdf = await postPdf('6201', users.owner, undefined, differing('6201'));
    const xml = await readXml('6201');
    const entry = await entryOf('6201');
    expect(await remedyOf(users.owner, pdf.proposalId)).toEqual({ state: 'can_reverse', entryId: entry.id, entryDate: entry.entry_date });

    // A person asks for the reversal (an existing command); while it waits, the screen says so and offers nothing else.
    const asked = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.journal.reverse', input: { entryId: entry.id, entryDate: entry.entry_date, reason: 'Hóa đơn gốc XML khác chứng từ đã ghi sổ' } },
      { actor: asUser(users.owner), orgId, idempotencyKey: randomUUID() },
    );
    expect(await remedyOf(users.owner, pdf.proposalId)).toEqual({ state: 'reversal_pending', reversalProposalId: asked.proposalId });

    // Approved by another person with the second factor: the posting is reversed and the document voided; the re-read of the original is now offered.
    const detail = await detailOf(users.approver, asked.proposalId);
    await rt.execute('kernel.proposal.approve', { id: asked.proposalId, revision: detail.revision }, { actor: asMfa(users.approver), orgId });
    expect(await remedyOf(users.owner, pdf.proposalId)).toEqual({ state: 'voided', originals: [{ fileId: xml.fileId, filename: 'hd-6201.xml', rereadProposalId: null }] });

    // The re-read (an existing command) makes a new pending proposal from the original, in the posting's entity.
    const queued = await rt.execute<{ fileId: string; version: number }>('kernel.file.reextract', { fileId: xml.fileId }, { actor: asUser(users.owner), orgId, idempotencyKey: randomUUID() });
    const again = await extractAndPropose({ runtime: worker, store, extractor: null, extract, today: () => '2026-10-13' }, orgId, xml.fileId, queued.version);
    expect(again.proposalId).not.toBeNull();
    const all = await proposals('6201');
    expect(all.find((p) => p.id === again.proposalId)).toMatchObject({ status: 'pending', legal_entity_id: all.find((p) => p.id === pdf.proposalId)?.legal_entity_id });
    expect(await remedyOf(users.owner, pdf.proposalId)).toEqual({ state: 'voided', originals: [{ fileId: xml.fileId, filename: 'hd-6201.xml', rereadProposalId: again.proposalId }] });
  });

  it('says the period is locked, and offers no step, when the invoice date is inside a locked period (#2376 B2)', async () => {
    const pdf = await postPdf('6202', users.owner, undefined, differing('6202'));
    await readXml('6202');
    const entity = (await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))).rows[0]?.id as string;
    // The fixture invoice is dated 2026-09-15.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.period_lock (org_id, legal_entity_id, locked_from, locked_through) VALUES ($1, $2, '2026-09-01', '2026-09-30')
         ON CONFLICT (org_id, legal_entity_id) DO UPDATE SET locked_from = excluded.locked_from, locked_through = excluded.locked_through`,
        [orgId, entity],
      ),
    );
    try {
      expect(await remedyOf(users.owner, pdf.proposalId)).toEqual({ state: 'locked', lockedThrough: '2026-09-30' });
    } finally {
      // Back to no lock, so the invoices the other tests post are not refused.
      await admin((c) => c.query('UPDATE ludy_finance.period_lock SET locked_from = NULL, locked_through = NULL WHERE org_id = $1 AND legal_entity_id = $2', [orgId, entity]));
    }
    expect(await remedyOf(users.owner, pdf.proposalId)).toMatchObject({ state: 'can_reverse' });
  });

  it('answers null for a posting with no original, offers the reversal for an unverified one, and answers not found to a member limited to another entity (#2376 B2)', async () => {
    const same = await postPdf('6203');
    expect(await remedyOf(users.owner, same.proposalId)).toBeNull();
    // An original that matches the posting still needs a look while its signature is not verified: the fixture's is not.
    await readXml('6203');
    expect(await remedyOf(users.owner, same.proposalId)).toMatchObject({ state: 'can_reverse' });
    const posted = await postPdf('6204', users.owner, branch);
    await readXml('6204', users.admin, branch);
    const defaultEntity = (await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))).rows[0]?.id as string;
    const userId = await upsertIdentity(db, { issuer: 'test', subject: 'default-2376-b2', email: 'default-b2@original-attach.test', name: null });
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [orgId, userId]);
      await c.query(`INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)`, [orgId, userId, defaultEntity, users.owner]);
    });
    expect(await remedyOf(users.owner, posted.proposalId)).toMatchObject({ state: 'can_reverse' });
    await expect(remedyOf(userId, posted.proposalId)).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
  });
  // A VAT return mark as the VAT screen leaves it, written as a fixture row (the audit row the command writes beside it is not the subject here). The marks are append-only: a later one withdraws an earlier one.
  const markReturn = async (entity: string, period: string, status: 'filed' | 'withdrawn') => {
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        status === 'filed'
          ? `INSERT INTO ludy_finance.vat_return_filed (org_id, legal_entity_id, period, status, source, carried_in_amount, deductible_amount, carried_out_amount, marked_by) VALUES ($1::uuid, $2::uuid, $3, 'filed', 'entered', 0, 0, 0, $4::uuid)`
          : `INSERT INTO ludy_finance.vat_return_filed (org_id, legal_entity_id, period, status, source, carried_in_amount, deductible_amount, carried_out_amount, marked_by) VALUES ($1::uuid, $2::uuid, $3, 'withdrawn', NULL, NULL, NULL, NULL, $4::uuid)`,
        [orgId, entity, period, users.owner],
      );
      await c.query('COMMIT');
    });
  };
  const defaultEntityId = async () => (await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))).rows[0]?.id as string;

  it('says the VAT return is filed, and offers no step, when the period the invoice declares in is marked filed, and offers it again once the mark is withdrawn (#2376 B2)', async () => {
    const pdf = await postPdf('6205', users.owner, undefined, differing('6205'));
    await readXml('6205');
    const entity = await defaultEntityId();
    // The fixture invoice is dated 2026-09-15 and posted the same day, in the quarter 2026-Q3.
    await markReturn(entity, '2026-Q3', 'filed');
    expect(await remedyOf(users.owner, pdf.proposalId)).toEqual({ state: 'declared', period: '2026-Q3' });
    await markReturn(entity, '2026-Q3', 'withdrawn');
    expect(await remedyOf(users.owner, pdf.proposalId)).toMatchObject({ state: 'can_reverse' });
  });

  it('puts a purchase posted late in the period of its entry date, not of its invoice date: the filed return of the later month blocks the step (#2376 B2)', async () => {
    const entity = await defaultEntityId();
    const lock = (through: string | null) =>
      admin((c) =>
        through === null
          ? c.query('UPDATE ludy_finance.period_lock SET locked_from = NULL, locked_through = NULL WHERE org_id = $1 AND legal_entity_id = $2', [orgId, entity])
          : c.query(
              `INSERT INTO ludy_finance.period_lock (org_id, legal_entity_id, locked_from, locked_through) VALUES ($1, $2, '2026-09-01', $3)
               ON CONFLICT (org_id, legal_entity_id) DO UPDATE SET locked_from = excluded.locked_from, locked_through = excluded.locked_through`,
              [orgId, entity, through],
            ),
      );
    // The invoice's month (2026-09) is locked when it is approved, so it posts on a later day; then the lock is lifted, as after an unlock.
    await lock('2026-09-30');
    let pdf: { fileId: string; proposalId: string };
    try {
      pdf = await postPdf('6206', users.owner, undefined, differing('6206'), undefined, '2026-10-05');
    } finally {
      await lock(null);
    }
    await readXml('6206');
    expect((await entryOf('6206')).entry_date).toBe('2026-10-05');
    expect(await remedyOf(users.owner, pdf.proposalId)).toMatchObject({ state: 'can_reverse' });
    // The return of 2026-10 is filed: the invoice is in it by its entry, though its invoice date is in 2026-09.
    await markReturn(entity, '2026-10', 'filed');
    expect(await remedyOf(users.owner, pdf.proposalId)).toEqual({ state: 'declared', period: '2026-10' });
    await markReturn(entity, '2026-10', 'withdrawn');
    expect(await remedyOf(users.owner, pdf.proposalId)).toMatchObject({ state: 'can_reverse' });
  });
});
