// SPDX-License-Identifier: AGPL-3.0-only
// Anomaly flags on a purchase proposal (#2380) on PostgreSQL 17, through the proposal path: a vendor's first invoices raise
// nothing, a new bank account, an unusual amount and a price jump are warnings with their reasons (and no account number),
// the Inbox counts them, a flagged proposal is refused in a bulk approval item by item while a normal one is approved, and
// a person may still approve the flagged one alone. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own
// database.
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
import { Decimal, enterpriseCheckDigit, type ParsedInvoice } from '@ludy/l10n-vn';
import { inProcessExtract } from './extract-service.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const PARSED = JSON.parse(readFileSync(new URL('../../../packages/l10n-vn/test/fixtures/einvoice-basic.parsed.json', import.meta.url), 'utf8')) as ParsedInvoice;
const fixture = (name: string) => readFileSync(new URL(`../../extract/test/fixtures/${name}`, import.meta.url), 'utf8');
const BASIC_XML = fixture('einvoice-basic.xml');
const REPLACEMENT_XML = fixture('einvoice-replacement.xml');
const ADJUSTMENT_XML = fixture('einvoice-adjustment.xml');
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

suite('anomaly flags on a purchase proposal (#2380)', () => {
  const dbName = `ludy_test_anomaly_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let worker: Runtime;
  const store = new MemoryStore();
  const users = { owner: '', admin: '', approver: '' };
  let orgId = '';
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });

  // crove-extract answers the XML for real; a PDF's text is a stub, and the AI reading of it is the fixture invoice.
  const real = inProcessExtract();
  const extract: ExtractClient = {
    extract: async (kind, bytes) => (kind === 'pdf_text' ? ({ ok: true, kind: 'pdf_text', text: 'x'.repeat(100), pages: 1 } as never) : real.extract(kind, bytes)),
  };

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
  const pdfOf = (number: string) => new TextEncoder().encode(`%PDF-1.4 hoa don ${number} ${randomUUID()}`);

  const proposals = (number: string) =>
    admin(async (c) => (await c.query<Row>(`SELECT id, status, revision, source_file_id, extraction_id, duplicate_of, legal_entity_id, authors, payload FROM ludy_kernel.proposal WHERE org_id = $1 AND payload #>> '{invoice,number}' = $2 ORDER BY created_at`, [orgId, number])).rows);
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
    ({ orgId } = await createOrg(rt, asUser(users.owner), 'Công ty có hóa đơn bất thường'));
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'admin')`, [orgId, users.admin, users.approver]);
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

  interface Detail {
    revision: number;
    status: string;
  }
  const detailOf = (userId: string, id: string) => rt.query<Detail>('kernel.inbox.get', { id }, { actor: asUser(userId), orgId });
  // The seller's history: five invoices of the same vendor in the books, from one bank account, each about 1 980 000.
  const reading = (number: string, change: (invoice: ParsedInvoice) => void = () => {}) => ({
    fromText: async () => {
      const invoice = { ...structuredClone(PARSED), source: 'ai' as const, number };
      change(invoice);
      return invoice;
    },
    fromImage: async () => null,
  });
  const BANK = '0011000000000';
  // The same invoice with every amount multiplied, as a vendor billing far more for the same items.
  const times = (factor: number) => (invoice: ParsedInvoice) => {
    const scale = (value: string) => String(Number(value) * factor);
    invoice.subtotal = scale(invoice.subtotal);
    invoice.vatTotal = scale(invoice.vatTotal);
    invoice.total = scale(invoice.total);
    invoice.taxBreakdown = invoice.taxBreakdown.map((t) => ({ ...t, taxableAmount: scale(t.taxableAmount), vatAmount: scale(t.vatAmount) }));
    for (const line of invoice.lines) {
      line.amount = scale(line.amount);
      if (line.unitPrice !== null) line.unitPrice = scale(line.unitPrice);
    }
  };
  const withBank = (account: string) => (invoice: ParsedInvoice) => {
    invoice.seller = { ...invoice.seller, bankAccount: account };
  };

  // Reads a PDF into a pending proposal with its discount line classified, and leaves it for a decision.
  async function propose(number: string, change: (invoice: ParsedInvoice) => void) {
    const { fileId } = await ingest(users.owner, pdfOf(number), `hd-${number}.pdf`, 'application/pdf');
    const { proposalId } = await extractAndPropose({ runtime: worker, store, extractor: reading(number, change) as never, extract, today: () => '2026-10-13' }, orgId, fileId);
    const read = await detailOf(users.owner, proposalId as string);
    await rt.execute('kernel.proposal.edit', { id: proposalId, revision: read.revision, lineAccounts: [{ lineNo: 3, account: '6421' }] }, { actor: asUser(users.owner), orgId });
    return proposalId as string;
  }
  const approveOne = async (id: string) => {
    const detail = await detailOf(users.approver, id);
    return rt.execute('kernel.proposal.approve', { id, revision: detail.revision, acceptFailedChecks: true, acceptUnverifiedSignature: true }, { actor: asMfa(users.approver), orgId });
  };
  const checksOf = (id: string) =>
    admin(async (c) => (await c.query<{ checks: Array<{ id: string; status: string; code: string; params?: Record<string, string> }> }>(`SELECT payload -> 'checks' AS checks FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`, [orgId, id])).rows[0]?.checks ?? []);
  const anomalies = async (id: string) => (await checksOf(id)).filter((c) => c.id.startsWith('anomaly'));

  it('flags the first unverified PDF with a bank account (#6772) and raises nothing for invoices 2..5 while history builds up', async () => {
    for (let n = 1; n <= 5; n++) {
      const id = await propose(`870${n}`, withBank(BANK));
      if (n === 1) {
        expect(await anomalies(id), 'invoice 1').toMatchObject([
          { id: 'anomaly_new_seller', status: 'warn', code: 'anomaly_new_seller.unverified_bank', params: { current: '********0000' } },
        ]);
      } else {
        expect(await anomalies(id), `invoice ${n}`).toEqual([]);
      }
      await approveOne(id);
    }
    expect(await admin(async (c) => Number((await c.query<{ n: string }>(`SELECT count(*) AS n FROM ludy_finance.purchase_document WHERE org_id = $1`, [orgId])).rows[0]?.n))).toBe(5);
  });

  it('raises nothing on an invoice like the earlier ones', async () => {
    const id = await propose('8710', withBank(BANK));
    expect(await anomalies(id)).toEqual([]);
    await approveOne(id);
  });

  it('does not judge the amount of a foreign-currency invoice that still waits for its rate against history in dong', async () => {
    // The same invoice in dollars: 1/5000 of the dong amounts, so judged against 1 980 000 dong it would read as far too low.
    const id = await propose('8715', (invoice) => {
      const scale = (value: string) => (Number(value) / 5000).toFixed(2);
      invoice.currency = 'USD';
      invoice.subtotal = scale(invoice.subtotal);
      invoice.vatTotal = scale(invoice.vatTotal);
      invoice.total = scale(invoice.total);
      invoice.taxBreakdown = invoice.taxBreakdown.map((t) => ({ ...t, taxableAmount: scale(t.taxableAmount), vatAmount: scale(t.vatAmount) }));
      for (const line of invoice.lines) {
        line.amount = scale(line.amount);
        if (line.unitPrice !== null) line.unitPrice = scale(line.unitPrice);
      }
      withBank(BANK)(invoice);
    });
    expect(await anomalies(id)).toEqual([]);
  });

  it('reads an invoice whose bank account is longer than the proposal keeps, with no flag and no account stored', async () => {
    const id = await propose('8716', withBank(`${BANK}; ${'9'.repeat(300)}`));
    expect(await anomalies(id)).toEqual([]);
    const stored = await admin(async (c) => (await c.query<{ account: string | null }>(`SELECT payload #>> '{seller,bankAccount}' AS account FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`, [orgId, id])).rows[0]?.account ?? null);
    expect(stored).toBeNull();
  });

  let flagged = '';
  let normal = '';

  it('flags a new bank account, an unusual amount and a price jump, as warnings with their reasons and no figure of an account', async () => {
    flagged = await propose('8720', (invoice) => {
      times(4)(invoice);
      withBank('0987654321')(invoice);
    });
    const flags = await anomalies(flagged);
    expect(flags.map((c) => [c.id, c.status, c.code])).toEqual([
      ['anomaly_bank', 'warn', 'anomaly_bank.changed'],
      ['anomaly_amount', 'warn', 'anomaly_amount.unusual'],
      ['anomaly_price', 'warn', 'anomaly_price.jump'],
    ]);
    expect(flags[0]?.params).toEqual({ previous: '********0000', current: '******4321' });
    expect(flags[1]?.params).toMatchObject({ direction: 'high', count: '6' });
    expect(Number(flags[1]?.params?.total)).toBe(Number(flags[1]?.params?.usual) * 4);
    expect(flags[2]?.params).toMatchObject({ percent: '300' });
    // No account number is spelled out in the stored sentences.
    expect(JSON.stringify(flags)).not.toContain('0987654321');
    expect(JSON.stringify(flags)).not.toContain(BANK);
    // Warnings only: nothing fails, so an approver may still approve it (below).
    expect((await checksOf(flagged)).filter((c) => c.status === 'fail')).toEqual([]);
  });

  it('lists the flags on the Inbox item, and leaves a normal invoice unflagged', async () => {
    normal = await propose('8730', withBank(BANK));
    const list = await rt.query<Array<{ id: string; anomalyChecks: number; warnChecks: number }>>('kernel.inbox.list', { status: 'pending' }, { actor: asUser(users.approver), orgId });
    expect(list.find((i) => i.id === flagged)).toMatchObject({ anomalyChecks: 3, warnChecks: expect.any(Number) });
    expect(list.find((i) => i.id === normal)?.anomalyChecks).toBe(0);
  });

  it('never approves a flagged proposal in bulk, whatever the client sends, and approves its normal neighbour', async () => {
    const detailFlagged = await detailOf(users.approver, flagged);
    const detailNormal = await detailOf(users.approver, normal);
    const result = await rt.execute<{ results: Array<{ id: string; outcome: string; code?: string }> }>(
      'kernel.proposal.approve_many',
      { items: [{ id: flagged, revision: detailFlagged.revision, acceptUnverifiedSignature: true }, { id: normal, revision: detailNormal.revision, acceptUnverifiedSignature: true }] },
      { actor: asMfa(users.approver), orgId },
    );
    expect(result.results.find((r) => r.id === flagged)).toMatchObject({ outcome: 'refused', code: 'BULK_NOT_ALLOWED' });
    expect(result.results.find((r) => r.id === normal)).toMatchObject({ outcome: 'approved' });
    expect((await proposals('8720'))[0]?.status).toBe('pending');
  });

  it('refuses the flagged proposal in bulk when its id is sent in upper case', async () => {
    const detail = await detailOf(users.approver, flagged);
    const upper = flagged.toUpperCase();
    const result = await rt.execute<{ results: Array<{ id: string; outcome: string; code?: string }> }>(
      'kernel.proposal.approve_many',
      { items: [{ id: upper, revision: detail.revision, acceptUnverifiedSignature: true }] },
      { actor: asMfa(users.approver), orgId },
    );
    expect(result.results).toEqual([{ id: upper, outcome: 'refused', code: 'BULK_NOT_ALLOWED', rule: null }]);
    expect((await proposals('8720'))[0]?.status).toBe('pending');
  });

  it('lets a person approve the flagged proposal on its own: the flags warn, they do not block', async () => {
    const approved = await approveOne(flagged);
    expect(approved).toMatchObject({ documentId: expect.any(String) });
    expect((await proposals('8720'))[0]?.status).toBe('executed');
  });

  it('compares an account read from a photo with the history but never adds it to the history (#2426)', async () => {
    const PHOTO = '0555 666 777 888';
    // A photo of an invoice naming an account the vendor never used: warned against the history (the PDF and XML ones), then booked by a person.
    const { fileId } = await ingest(users.owner, new TextEncoder().encode(`photo ${randomUUID()}`), 'hd-8740.png', 'image/png');
    const photoReader = {
      fromText: async () => null,
      fromImage: async () => {
        const invoice = { ...structuredClone(PARSED), source: 'ai' as const, number: '8740' };
        withBank(PHOTO)(invoice);
        return invoice;
      },
    };
    const { proposalId } = await extractAndPropose({ runtime: worker, store, extractor: photoReader as never, extract, today: () => '2026-10-13' }, orgId, fileId);
    expect((await anomalies(proposalId as string)).map((c) => c.id)).toContain('anomaly_bank');
    const read = await detailOf(users.owner, proposalId as string);
    await rt.execute('kernel.proposal.edit', { id: proposalId, revision: read.revision, lineAccounts: [{ lineNo: 3, account: '6421' }] }, { actor: asUser(users.owner), orgId });
    await approveOne(proposalId as string);
    // Its account is now on a booked document, yet the next invoice naming it is still a change: only an XML or a PDF read, whose account was checked against the text, makes history.
    const next = await propose('8741', withBank(PHOTO));
    expect((await anomalies(next)).map((c) => c.id)).toContain('anomaly_bank');
  });

  it('skips vendor history queries when withHistory is false and inside duplicate guard while preserving first-pass anomalies (#2427)', async () => {
    interface LookupResult {
      duplicateDocumentId: string | null;
      duplicateProposalId: string | null;
      history?: {
        totals: readonly string[];
        prices: ReadonlyArray<{ description: string; unitPrice: string | null }>;
        bankAccounts: readonly string[];
      } | null | undefined;
    }

    const sqls: string[] = [];
    const asWorker = new URL(adminUrl);
    asWorker.username = 'ludy_worker';
    asWorker.password = 'test-worker-pw';
    const countingPool = createPool({ connectionString: asWorker.toString(), max: 1 });
    countingPool.on('connect', (client) => {
      const query = client.query.bind(client) as (...args: unknown[]) => unknown;
      client.query = ((...args: unknown[]) => {
        const first = args[0];
        const text =
          typeof first === 'string'
            ? first
            : typeof first === 'object' && first !== null && 'text' in first && typeof (first as { text?: unknown }).text === 'string'
              ? (first as { text: string }).text
              : undefined;
        if (text && !text.startsWith('CLOSE ALL;')) sqls.push(text);
        return query(...args);
      }) as typeof client.query;
    });
    const countingWorker = new Runtime(createDb(countingPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });

    try {
      const lookupInput = {
        fileId: randomUUID(),
        sellerTaxCode: PARSED.seller.taxCode,
        sellerName: PARSED.seller.name,
        series: PARSED.series,
        number: '8710',
        buyerTaxCode: PARSED.buyer.taxCode,
        buyerName: PARSED.buyer.name,
      };
      const actor = { type: 'system' as const, component: 'finance.extract' };

      // Warm up Runtime's one-time schema check (hasAppsOffColumn) before counting SQL statements.
      await countingWorker.query<LookupResult>('finance.extraction.lookup', { ...lookupInput, withHistory: false }, { actor, orgId });

      sqls.length = 0;
      const withHist = await countingWorker.query<LookupResult>('finance.extraction.lookup', lookupInput, { actor, orgId });
      const withHistSqls = [...sqls];

      sqls.length = 0;
      const withoutHist = await countingWorker.query<LookupResult>('finance.extraction.lookup', { ...lookupInput, withHistory: false }, { actor, orgId });
      const withoutHistSqls = [...sqls];

      expect(withHist.history).not.toBeNull();
      expect(withHist.history?.totals.length).toBeGreaterThanOrEqual(5);
      expect(withHist.history?.prices.length).toBeGreaterThan(0);
      expect(withHist.history?.bankAccounts).toContain(BANK);

      expect(withoutHist.history).toBeNull();
      expect(withoutHist.duplicateDocumentId).toBe(withHist.duplicateDocumentId);
      expect(withoutHist.duplicateDocumentId).not.toBeNull();
      expect(withoutHist.duplicateProposalId).toBe(withHist.duplicateProposalId);
      expect(withoutHist.duplicateProposalId).not.toBeNull();

      expect(withHistSqls.some((s) => s.includes('purchase_line'))).toBe(true);
      expect(withHistSqls.some((s) => s.includes('invoice_date'))).toBe(true);
      expect(withHistSqls.some((s) => s.includes('bankAccount'))).toBe(true);

      expect(withoutHistSqls.some((s) => s.includes('purchase_line'))).toBe(false);
      expect(withoutHistSqls.some((s) => s.includes('invoice_date'))).toBe(false);
      expect(withoutHistSqls.some((s) => s.includes('bankAccount'))).toBe(false);
      expect(withoutHistSqls.length).toBe(withHistSqls.length - 3);

      // End-to-end extraction: first-pass lookup reads history once before the lock, while withDuplicateGuard skips it after the lock.
      const { fileId } = await ingest(users.owner, pdfOf('8745'), 'hd-8745.pdf', 'application/pdf');
      sqls.length = 0;
      const { proposalId } = await extractAndPropose(
        {
          runtime: countingWorker,
          store,
          extractor: reading('8745', (invoice) => {
            times(4)(invoice);
            withBank('999900001111')(invoice);
          }) as never,
          extract,
          today: () => '2026-10-13',
        },
        orgId,
        fileId,
      );
      const lockIdx = sqls.findIndex((s) => s.includes('pg_advisory_xact_lock'));
      expect(lockIdx).toBeGreaterThan(-1);
      const beforeLock = sqls.slice(0, lockIdx);
      const afterLock = sqls.slice(lockIdx);
      expect(beforeLock.filter((s) => s.includes('purchase_line'))).toHaveLength(1);
      expect(afterLock.some((s) => s.includes('purchase_line'))).toBe(false);
      expect(afterLock.some((s) => s.includes('invoice_date'))).toBe(false);
      expect(afterLock.some((s) => s.includes('bankAccount'))).toBe(false);
      expect((await anomalies(proposalId as string)).map((c) => c.id)).toEqual(['anomaly_bank', 'anomaly_amount', 'anomaly_price']);

      // A copy of the same invoice still triggers the duplicate guard without re-reading vendor history after the lock.
      const copy = await ingest(users.owner, pdfOf('8745-copy'), 'hd-8745-copy.pdf', 'application/pdf');
      sqls.length = 0;
      const dup = await extractAndPropose(
        {
          runtime: countingWorker,
          store,
          extractor: reading('8745', (invoice) => {
            times(4)(invoice);
            withBank('999900001111')(invoice);
          }) as never,
          extract,
          today: () => '2026-10-13',
        },
        orgId,
        copy.fileId,
      );
      const dupLockIdx = sqls.findIndex((s) => s.includes('pg_advisory_xact_lock'));
      expect(dupLockIdx).toBeGreaterThan(-1);
      const dupAfterLock = sqls.slice(dupLockIdx);
      expect(dupAfterLock.some((s) => s.includes('purchase_line'))).toBe(false);
      expect(dupAfterLock.some((s) => s.includes('invoice_date'))).toBe(false);
      expect(dupAfterLock.some((s) => s.includes('bankAccount'))).toBe(false);
      const copyRow = (await proposals('8745')).find((r) => r.id === dup.proposalId);
      expect(copyRow?.duplicate_of).toBe(proposalId);
      expect(copyRow?.payload.checks.some((c) => c.code === 'duplicate.found')).toBe(true);
    } finally {
      await countingPool.end();
    }
  });

  const xmlWith = (
    base: string,
    opts: { number: string; date: string; bank: string; relatedNumber?: string; relatedDate?: string; body?: string },
  ) => {
    let out = base
      .replace(/<SHDon>\d+<\/SHDon>/, `<SHDon>${opts.number}</SHDon>`)
      .replace(/<NLap>[\d-]+<\/NLap>/, `<NLap>${opts.date}</NLap>`)
      .replace('</NBan>', `<STKNHang>${opts.bank}</STKNHang></NBan>`);
    if (opts.relatedNumber) out = out.replace(/<SHDCLQuan>\d+<\/SHDCLQuan>/, `<SHDCLQuan>${opts.relatedNumber}</SHDCLQuan>`);
    if (opts.relatedDate) out = out.replace(/<NLHDCLQuan>[\d-]+<\/NLHDCLQuan>/, `<NLHDCLQuan>${opts.relatedDate}</NLHDCLQuan>`);
    if (opts.body) out = out.replace(/<DSHHDVu>[\s\S]*<\/TToan>/, opts.body);
    return out;
  };

  const xmlOps = (targetOrgId: () => string) => ({
    proposeXml: async (xml: string, number: string, legalEntityId?: string, uploader?: string) => {
      const bytes = new TextEncoder().encode(xml);
      const sha256 = sha256Hex(bytes);
      const storageKey = fileKey(targetOrgId(), sha256);
      const generation = await store.put(storageKey, bytes);
      const { fileId } = await rt.execute<{ fileId: string }>(
        'kernel.file.ingest',
        { filename: `hd-${number}.xml`, contentType: 'application/xml', sizeBytes: bytes.byteLength, sha256, storageKey, generation, source: 'upload', ...(legalEntityId ? { legalEntityId } : {}) },
        { actor: asUser(uploader ?? users.owner), orgId: targetOrgId() },
      );
      const { proposalId } = await extractAndPropose({ runtime: worker, store, extractor: null, extract, today: () => '2026-10-13' }, targetOrgId(), fileId);
      return proposalId as string;
    },
    approveXml: async (id: string) => {
      const detail = await rt.query<Detail>('kernel.inbox.get', { id }, { actor: asUser(users.approver), orgId: targetOrgId() });
      return rt.execute('kernel.proposal.approve', { id, revision: detail.revision, acceptFailedChecks: true, acceptUnverifiedSignature: true }, { actor: asMfa(users.approver), orgId: targetOrgId() });
    },
    anomaliesXml: async (id: string) =>
      (
        await admin(
          async (c) =>
            (
              await c.query<{ checks: Array<{ id: string; status: string; code: string; params?: Record<string, string> }> }>(
                `SELECT payload -> 'checks' AS checks FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
                [targetOrgId(), id],
              )
            ).rows[0]?.checks ?? [],
        )
      ).filter((c) => c.id.startsWith('anomaly')),
  });

  describe('correction invoices and non-correction history (#2425)', () => {
    let testOrgId = '';
    const { proposeXml, approveXml, anomaliesXml } = xmlOps(() => testOrgId);

    beforeAll(async () => {
      ({ orgId: testOrgId } = await createOrg(rt, asUser(users.owner), 'Công ty hóa đơn điều chỉnh'));
      await admin(async (c) => {
        await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'admin')`, [testOrgId, users.admin, users.approver]);
      });
    });

    const positiveAdjBody =
      '<DSHHDVu><HHDVu><TChat>1</TChat><STT>1</STT><THHDVu>Điều chỉnh tăng phí quảng cáo Facebook</THHDVu><DVTinh>Gói</DVTinh><SLuong>2</SLuong><DGia>100000</DGia><ThTien>200000</ThTien><TSuat>10%</TSuat></HHDVu></DSHHDVu><TToan><THTTLTSuat><LTSuat><TSuat>10%</TSuat><ThTien>200000</ThTien><TThue>20000</TThue></LTSuat></THTTLTSuat><TgTCThue>200000</TgTCThue><TgTThue>20000</TgTThue><TgTTTBSo>220000</TgTTTBSo></TToan>';
    const smallPriceJumpBody =
      '<DSHHDVu><HHDVu><TChat>1</TChat><STT>1</STT><THHDVu>Phí quảng cáo Facebook</THHDVu><DVTinh>Gói</DVTinh><SLuong>0.2</SLuong><DGia>700000</DGia><ThTien>140000</ThTien><TSuat>10%</TSuat></HHDVu></DSHHDVu><TToan><THTTLTSuat><LTSuat><TSuat>10%</TSuat><ThTien>140000</ThTien><TThue>14000</TThue></LTSuat></THTTLTSuat><TgTCThue>140000</TgTCThue><TgTThue>14000</TgTThue><TgTTTBSo>154000</TgTTTBSo></TToan>';
    const smallReplacementBody =
      '<DSHHDVu><HHDVu><TChat>1</TChat><STT>1</STT><THHDVu>Cước dịch vụ thay thế</THHDVu><DVTinh>Gói</DVTinh><SLuong>1</SLuong><DGia>200000</DGia><ThTien>200000</ThTien><TSuat>10%</TSuat></HHDVu></DSHHDVu><TToan><THTTLTSuat><LTSuat><TSuat>10%</TSuat><ThTien>200000</ThTien><TThue>20000</TThue></LTSuat></THTTLTSuat><TgTCThue>200000</TgTCThue><TgTThue>20000</TgTThue><TgTTTBSo>220000</TgTTTBSo></TToan>';
    const highNormalBody =
      '<DSHHDVu><HHDVu><TChat>1</TChat><STT>1</STT><MHHDVu>INT-01</MHHDVu><THHDVu>Cước dịch vụ internet tháng 9/2026</THHDVu><DVTinh>Tháng</DVTinh><SLuong>3</SLuong><DGia>1000000</DGia><ThTien>3000000</ThTien><TSuat>10%</TSuat></HHDVu><HHDVu><TChat>1</TChat><STT>2</STT><THHDVu>Phí quảng cáo Facebook</THHDVu><DVTinh>Gói</DVTinh><SLuong>6</SLuong><DGia>500000</DGia><ThTien>3000000</ThTien><TSuat>10%</TSuat></HHDVu><HHDVu><TChat>3</TChat><STT>3</STT><THHDVu>Chiết khấu thương mại</THHDVu><ThTien>600000</ThTien><TSuat>10%</TSuat></HHDVu></DSHHDVu><TToan><THTTLTSuat><LTSuat><TSuat>10%</TSuat><ThTien>5400000</ThTien><TThue>540000</TThue></LTSuat></THTTLTSuat><TgTCThue>5400000</TgTCThue><TgTThue>540000</TgTThue><TgTTTBSo>5940000</TgTTTBSo></TToan>';
    const lowNormalBody =
      '<DSHHDVu><HHDVu><TChat>1</TChat><STT>1</STT><THHDVu>Phí quảng cáo Facebook</THHDVu><DVTinh>Gói</DVTinh><SLuong>1</SLuong><DGia>500000</DGia><ThTien>500000</ThTien><TSuat>10%</TSuat></HHDVu></DSHHDVu><TToan><THTTLTSuat><LTSuat><TSuat>10%</TSuat><ThTien>500000</ThTien><TThue>50000</TThue></LTSuat></THTTLTSuat><TgTCThue>500000</TgTCThue><TgTThue>50000</TgTThue><TgTTTBSo>550000</TgTTTBSo></TToan>';

    it('does not count adjustments toward the 5-invoice amount history threshold (#2425)', async () => {
      // Four regular invoices (1,980,000 each) plus two small positive adjustments (220,000 each): six documents in force, yet only four non-correction totals.
      for (const n of ['9001', '9002', '9003', '9004']) {
        await approveXml(await proposeXml(xmlWith(BASIC_XML, { number: n, date: '2026-09-15', bank: BANK }), n));
      }
      for (const n of ['9031', '9032']) {
        await approveXml(
          await proposeXml(
            xmlWith(ADJUSTMENT_XML, { number: n, date: '2026-09-16', bank: BANK, relatedNumber: '9004', relatedDate: '2026-09-15', body: positiveAdjBody }),
            n,
          ),
        );
      }
      const beforeFive = await proposeXml(xmlWith(BASIC_XML, { number: '9040', date: '2026-09-17', bank: BANK, body: highNormalBody }), '9040');
      expect(await anomaliesXml(beforeFive)).toEqual([]);
    });

    it('skips the amount check on adjustment and replacement invoices while keeping bank and price checks (#2425)', async () => {
      // Two more regular invoices so 9001..9006 reach six non-correction invoices.
      for (const n of ['9005', '9006']) {
        await approveXml(await proposeXml(xmlWith(BASIC_XML, { number: n, date: '2026-09-15', bank: BANK }), n));
      }

      // A small positive adjustment or replacement with invoice.related set skips anomaly_amount while bank and price checks still fire.
      const adjProposal = await proposeXml(
        xmlWith(ADJUSTMENT_XML, { number: '9008', date: '2026-09-20', bank: '0987654321', relatedNumber: '9005', relatedDate: '2026-09-15', body: smallPriceJumpBody }),
        '9008',
      );
      expect((await anomaliesXml(adjProposal)).map((c) => [c.id, c.code])).toEqual([
        ['anomaly_bank', 'anomaly_bank.changed'],
        ['anomaly_price', 'anomaly_price.jump'],
      ]);
      const repProposal = await proposeXml(
        xmlWith(REPLACEMENT_XML, { number: '9009', date: '2026-09-20', bank: '0987654321', relatedNumber: '9005', relatedDate: '2026-09-15', body: smallPriceJumpBody }),
        '9009',
      );
      expect((await anomaliesXml(repProposal)).map((c) => [c.id, c.code])).toEqual([
        ['anomaly_bank', 'anomaly_bank.changed'],
        ['anomaly_price', 'anomaly_price.jump'],
      ]);
    });

    it('excludes adjustment and replacement documents from normal history totals even past the 12-doc window (#2425)', async () => {
      // Book one small replacement (voids 9006, leaving 5 regular invoices 9001..9005) and six more small adjustments so 9 newest in-force docs are corrections.
      await approveXml(
        await proposeXml(
          xmlWith(REPLACEMENT_XML, { number: '9007', date: '2026-09-20', bank: BANK, relatedNumber: '9006', relatedDate: '2026-09-15', body: smallReplacementBody }),
          '9007',
        ),
      );
      for (const n of ['9011', '9012', '9013', '9014', '9015', '9016']) {
        await approveXml(
          await proposeXml(
            xmlWith(ADJUSTMENT_XML, { number: n, date: '2026-09-20', bank: BANK, relatedNumber: '9005', relatedDate: '2026-09-15', body: positiveAdjBody }),
            n,
          ),
        );
      }

      // Normal invoice at 1,980,000 raises nothing; genuine high (5,940,000) and low (550,000) still judge against the 5 regular invoices (usual 1,980,000).
      const usualNormal = await proposeXml(xmlWith(BASIC_XML, { number: '9020', date: '2026-09-25', bank: BANK }), '9020');
      expect(await anomaliesXml(usualNormal)).toEqual([]);

      const highNormal = await proposeXml(xmlWith(BASIC_XML, { number: '9021', date: '2026-09-25', bank: BANK, body: highNormalBody }), '9021');
      expect(await anomaliesXml(highNormal)).toMatchObject([
        { id: 'anomaly_amount', status: 'warn', code: 'anomaly_amount.unusual', params: { direction: 'high', usual: '1980000', count: '5', total: '5940000' } },
      ]);

      const lowNormal = await proposeXml(xmlWith(BASIC_XML, { number: '9022', date: '2026-09-25', bank: BANK, body: lowNormalBody }), '9022');
      expect(await anomaliesXml(lowNormal)).toMatchObject([
        { id: 'anomaly_amount', status: 'warn', code: 'anomaly_amount.unusual', params: { direction: 'low', usual: '1980000', count: '5', total: '550000' } },
      ]);
    });
  });

  describe('standalone non-positive non-correction history (#2425)', () => {
    let creditOrgId = '';
    const { proposeXml, approveXml, anomaliesXml } = xmlOps(() => creditOrgId);

    beforeAll(async () => {
      ({ orgId: creditOrgId } = await createOrg(rt, asUser(users.owner), 'Công ty hóa đơn âm không điều chỉnh'));
      await admin(async (c) => {
        await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'admin')`, [creditOrgId, users.admin, users.approver]);
      });
    });

    const singleLineBody = (description: string, price: string, subtotal: string, vat: string, total: string) =>
      `<DSHHDVu><HHDVu><TChat>1</TChat><STT>1</STT><THHDVu>${description}</THHDVu><DVTinh>Gói</DVTinh><SLuong>1</SLuong><DGia>${price}</DGia><ThTien>${subtotal}</ThTien><TSuat>10%</TSuat></HHDVu></DSHHDVu><TToan><THTTLTSuat><LTSuat><TSuat>10%</TSuat><ThTien>${subtotal}</ThTien><TThue>${vat}</TThue></LTSuat></THTTLTSuat><TgTCThue>${subtotal}</TgTCThue><TgTThue>${vat}</TgTThue><TgTTTBSo>${total}</TgTTTBSo></TToan>`;
    const zeroNormalBody =
      '<DSHHDVu><HHDVu><TChat>1</TChat><STT>1</STT><THHDVu>Phí quảng cáo Facebook</THHDVu><DVTinh>Gói</DVTinh><SLuong>1</SLuong><DGia>100000</DGia><ThTien>100000</ThTien><TSuat>10%</TSuat></HHDVu><HHDVu><TChat>3</TChat><STT>2</STT><THHDVu>Chiết khấu thương mại</THHDVu><ThTien>110000</ThTien><TSuat>KCT</TSuat></HHDVu></DSHHDVu><TToan><THTTLTSuat><LTSuat><TSuat>10%</TSuat><ThTien>100000</ThTien><TThue>10000</TThue></LTSuat><LTSuat><TSuat>KCT</TSuat><ThTien>-110000</ThTien><TThue>0</TThue></LTSuat></THTTLTSuat><TgTCThue>-10000</TgTCThue><TgTThue>10000</TgTThue><TgTTTBSo>0</TgTTTBSo></TToan>';

    it('excludes standalone non-correction invoices with total <= 0 so they neither enter totals nor displace 12 older positive invoices', async () => {
      for (let i = 1; i <= 6; i++) {
        const number = `960${i}`;
        await approveXml(
          await proposeXml(
            xmlWith(BASIC_XML, { number, date: `2026-09-0${i}`, bank: BANK, body: singleLineBody('Phí quảng cáo Facebook', '1000000', '1000000', '100000', '1100000') }),
            number,
          ),
        );
      }
      await approveXml(
        await proposeXml(
          xmlWith(BASIC_XML, { number: '9613', date: '2026-09-13', bank: BANK, body: singleLineBody('Phí quảng cáo Facebook', '-100000', '-100000', '-10000', '-110000') }),
          '9613',
        ),
      );
      await approveXml(await proposeXml(xmlWith(BASIC_XML, { number: '9614', date: '2026-09-14', bank: BANK, body: zeroNormalBody }), '9614'));

      const nonPositiveDocs = await admin(async (c) =>
        (
          await c.query<{ invoice_number: string; total: string; correction_kind: string | null }>(
            `SELECT invoice_number, total::text, correction_kind FROM ludy_finance.purchase_document WHERE org_id = $1 AND invoice_number IN ('9613', '9614') ORDER BY invoice_number`,
            [creditOrgId],
          )
        ).rows,
      );
      expect(nonPositiveDocs).toEqual([
        { invoice_number: '9613', total: '-110000.0000', correction_kind: null },
        { invoice_number: '9614', total: '0.0000', correction_kind: null },
      ]);

      // Within the 12-row window (< 12 docs), non-positive totals are filtered out in memory.
      const lookupActor = { type: 'system' as const, component: 'finance.extract' };
      const lookupBase = {
        sellerTaxCode: PARSED.seller.taxCode,
        sellerName: PARSED.seller.name,
        series: PARSED.series,
        buyerTaxCode: PARSED.buyer.taxCode,
        buyerName: PARSED.buyer.name,
      };
      const subWindow = await worker.query<{ history?: { totals: readonly string[] } | null }>(
        'finance.extraction.lookup',
        { fileId: randomUUID(), ...lookupBase, number: '9690' },
        { actor: lookupActor, orgId: creditOrgId },
      );
      expect(subWindow.history?.totals).toHaveLength(6);
      expect(subWindow.history?.totals.every((t) => new Decimal(t).greaterThan(0))).toBe(true);

      // Six more positive non-correction invoices (2,750,000 each, dated 2026-09-07..12): the 12-invoice baseline has
      // median 1,925,000, whereas displacing the two oldest 1,100,000 rows with the newer <= 0 rows would shift median to 2,750,000.
      for (let i = 7; i <= 12; i++) {
        const number = `96${String(i).padStart(2, '0')}`;
        const day = String(i).padStart(2, '0');
        await approveXml(
          await proposeXml(
            xmlWith(BASIC_XML, { number, date: `2026-09-${day}`, bank: BANK, body: singleLineBody('Phí quảng cáo Facebook', '2500000', '2500000', '250000', '2750000') }),
            number,
          ),
        );
      }

      const fullWindow = await worker.query<{ history?: { totals: readonly string[] } | null }>(
        'finance.extraction.lookup',
        { fileId: randomUUID(), ...lookupBase, number: '9691' },
        { actor: lookupActor, orgId: creditOrgId },
      );
      expect(fullWindow.history?.totals).toHaveLength(12);
      expect(fullWindow.history?.totals.every((t) => new Decimal(t).greaterThan(0))).toBe(true);

      // 6,600,000 >= 3 * 1,925,000 (5,775,000), so it warns with count 12; against a displaced 2,750,000 median it would not warn (< 8,250,000).
      const checkProposal = await proposeXml(
        xmlWith(BASIC_XML, { number: '9692', date: '2026-09-20', bank: BANK, body: singleLineBody('Dịch vụ tư vấn chiến lược', '6000000', '6000000', '600000', '6600000') }),
        '9692',
      );
      expect(await anomaliesXml(checkProposal)).toMatchObject([
        { id: 'anomaly_amount', status: 'warn', code: 'anomaly_amount.unusual', params: { direction: 'high', usual: '1925000', count: '12', total: '6600000' } },
      ]);
    });
  });

  describe('item price key and per-invoice baseline (#2424)', () => {
    let priceOrgId = '';
    const { proposeXml, approveXml, anomaliesXml } = xmlOps(() => priceOrgId);

    type XmlBodyItem = {
      description: string;
      tchat?: 1 | 3 | undefined;
      qty?: number | string | null | undefined;
      unitPrice?: number | string | null | undefined;
      amount?: number | string | undefined;
    };

    const xmlBody = (items: ReadonlyArray<XmlBodyItem>) => {
      const built = items.map((item, i) => {
        const tchat = item.tchat ?? 1;
        const rawAmount =
          item.amount !== undefined
            ? new Decimal(item.amount)
            : item.qty !== undefined && item.qty !== null && item.unitPrice !== undefined && item.unitPrice !== null
              ? new Decimal(item.qty).times(item.unitPrice)
              : null;
        if (rawAmount === null) {
          throw new Error(`xmlBody item ${i + 1} requires amount or both qty and unitPrice`);
        }
        const contribution = tchat === 3 && rawAmount.isPositive() ? rawAmount.negated() : rawAmount;
        const unitTag = tchat === 3 ? '' : '<DVTinh>Cái</DVTinh>';
        const qtyTag = item.qty !== undefined && item.qty !== null ? `<SLuong>${new Decimal(item.qty).toFixed()}</SLuong>` : '';
        const unitPriceTag = item.unitPrice !== undefined && item.unitPrice !== null ? `<DGia>${new Decimal(item.unitPrice).toFixed()}</DGia>` : '';
        return {
          contribution,
          row: `<HHDVu><TChat>${tchat}</TChat><STT>${i + 1}</STT><THHDVu>${item.description}</THHDVu>${unitTag}${qtyTag}${unitPriceTag}<ThTien>${rawAmount.toFixed()}</ThTien><TSuat>10%</TSuat></HHDVu>`,
        };
      });
      const rows = built.map((b) => b.row).join('');
      const subtotal = built.reduce((acc, b) => acc.plus(b.contribution), new Decimal(0));
      const vat = subtotal.times('0.1').toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
      const total = subtotal.plus(vat);
      return `<DSHHDVu>${rows}</DSHHDVu><TToan><THTTLTSuat><LTSuat><TSuat>10%</TSuat><ThTien>${subtotal.toFixed()}</ThTien><TThue>${vat.toFixed()}</TThue></LTSuat></THTTLTSuat><TgTCThue>${subtotal.toFixed()}</TgTCThue><TgTThue>${vat.toFixed()}</TgTThue><TgTTTBSo>${total.toFixed()}</TgTTTBSo></TToan>`;
    };

    const bookXml = async (number: string, date: string, items: ReadonlyArray<XmlBodyItem>) =>
      approveXml(await proposeXml(xmlWith(BASIC_XML, { number, date, bank: BANK, body: xmlBody(items) }), number));

    const checkXml = async (number: string, date: string, items: ReadonlyArray<XmlBodyItem>) =>
      anomaliesXml(await proposeXml(xmlWith(BASIC_XML, { number, date, bank: BANK, body: xmlBody(items) }), number));

    beforeAll(async () => {
      ({ orgId: priceOrgId } = await createOrg(rt, asUser(users.owner), 'Công ty đơn giá theo hóa đơn'));
      await admin(async (c) => {
        await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'admin')`, [priceOrgId, users.admin, users.approver]);
      });
    });

    it('keeps variants with digits separate and enforces one price per earlier invoice, skipping multi-line keys (#2424)', async () => {
      // Variant tokens stay distinct: Giấy A4 at 60,000 does not trigger a price jump on Giấy A3 at 120,000.
      await bookXml('9501', '2026-09-01', [{ description: 'Văn phòng phẩm Giấy A4', qty: 1, unitPrice: 60000 }]);
      expect(await checkXml('9502', '2026-09-02', [{ description: 'Văn phòng phẩm Giấy A3', qty: 1, unitPrice: 120000 }])).toEqual([]);

      // A single earlier invoice with multiple lines of the same key is skipped rather than filling the baseline.
      await bookXml('9503', '2026-09-03', [
        { description: 'Văn phòng phẩm Mực in', qty: 1, unitPrice: 100000 },
        { description: 'Văn phòng phẩm Mực in', qty: 1, unitPrice: 100000 },
      ]);
      expect(await checkXml('9504', '2026-09-04', [{ description: 'Văn phòng phẩm Mực in', qty: 1, unitPrice: 150000 }])).toEqual([]);

      // Up to 3 unambiguous earlier invoices (4000, 10000, 10000 -> median 10000) build the baseline while a newer multi-line invoice (9508) is skipped.
      await bookXml('9505', '2026-09-05', [{ description: 'Văn phòng phẩm Bút bi', qty: 10, unitPrice: 4000 }]);
      await bookXml('9506', '2026-09-06', [{ description: 'Văn phòng phẩm Bút bi', qty: 10, unitPrice: 10000 }]);
      await bookXml('9507', '2026-09-07', [{ description: 'Văn phòng phẩm Bút bi', qty: 10, unitPrice: 10000 }]);
      await bookXml('9508', '2026-09-08', [
        { description: 'Văn phòng phẩm Bút bi', qty: 10, unitPrice: 4000 },
        { description: 'Văn phòng phẩm Bút bi', qty: 10, unitPrice: 4000 },
      ]);

      expect(await checkXml('9509', '2026-09-09', [{ description: 'Văn phòng phẩm Bút bi', qty: 10, unitPrice: 11000 }])).toEqual([]);
      expect(await checkXml('9510', '2026-09-10', [{ description: 'Văn phòng phẩm Bút bi', qty: 10, unitPrice: 15000 }])).toMatchObject([
        { id: 'anomaly_price', status: 'warn', code: 'anomaly_price.jump', params: { item: 'Văn phòng phẩm Bút bi', usual: '10000', current: '15000', percent: '50' } },
      ]);
      // A key appearing on more than one line of the current invoice is skipped too.
      expect(
        await checkXml('9511', '2026-09-11', [
          { description: 'Văn phòng phẩm Bút bi', qty: 5, unitPrice: 15000 },
          { description: 'Văn phòng phẩm Bút bi', qty: 5, unitPrice: 16000 },
        ]),
      ).toEqual([]);
    });

    it('disqualifies an earlier invoice and skips the current invoice when a TChat=3 discount line omits unit_price under the same key (#2424)', async () => {
      // Earlier booked invoice with both a priced TChat=1 line and an unpriced TChat=3 discount line (DGia omitted -> unit_price IS NULL)
      // under the same normalized description key is disqualified from that key's historical price baseline.
      await bookXml('9521', '2026-09-12', [
        { description: 'Văn phòng phẩm Kẹp bướm', qty: 10, unitPrice: 10000 },
        { description: 'Văn phòng phẩm Kẹp bướm', tchat: 3, amount: 10000 },
      ]);

      const storedLines = await admin(
        async (c) =>
          (
            await c.query<{ line_no: number; description: string; unit_price: string | null; amount: string }>(
              `SELECT l.line_no, l.description, l.unit_price::text, l.amount::text
               FROM ludy_finance.purchase_line l
               JOIN ludy_finance.purchase_document d ON d.org_id = l.org_id AND d.id = l.document_id
               WHERE d.org_id = $1 AND d.invoice_number = '9521'
               ORDER BY l.line_no`,
              [priceOrgId],
            )
          ).rows,
      );
      expect(storedLines).toHaveLength(2);
      const [pricedLine, discountLine] = storedLines;
      expect(pricedLine).toMatchObject({ line_no: 1, description: 'Văn phòng phẩm Kẹp bướm' });
      expect(pricedLine?.unit_price).not.toBeNull();
      expect(new Decimal(pricedLine?.unit_price ?? '0').toFixed()).toBe('10000');
      expect(new Decimal(pricedLine?.amount ?? '0').toFixed()).toBe('100000');
      expect(discountLine).toMatchObject({ line_no: 2, description: 'Văn phòng phẩm Kẹp bướm', unit_price: null });
      expect(new Decimal(discountLine?.amount ?? '0').toFixed()).toBe('-10000');

      expect(await checkXml('9522', '2026-09-13', [{ description: 'Văn phòng phẩm Kẹp bướm', qty: 10, unitPrice: 15000 }])).toEqual([]);

      // After 3 unambiguous priced earlier invoices (4000, 10000, 10000 -> median 10000), a new invoice carrying both
      // a jump-priced TChat=1 line (15000) and an unpriced TChat=3 discount line under the same key skips priceCheck cleanly.
      await bookXml('9523', '2026-09-14', [{ description: 'Văn phòng phẩm Bìa còng', qty: 10, unitPrice: 4000 }]);
      await bookXml('9524', '2026-09-15', [{ description: 'Văn phòng phẩm Bìa còng', qty: 10, unitPrice: 10000 }]);
      await bookXml('9525', '2026-09-16', [{ description: 'Văn phòng phẩm Bìa còng', qty: 10, unitPrice: 10000 }]);

      expect(await checkXml('9526', '2026-09-17', [{ description: 'Văn phòng phẩm Bìa còng', qty: 10, unitPrice: 15000 }])).toMatchObject([
        { id: 'anomaly_price', status: 'warn', code: 'anomaly_price.jump', params: { item: 'Văn phòng phẩm Bìa còng', usual: '10000', current: '15000', percent: '50' } },
      ]);

      const withDiscountId = await proposeXml(
        xmlWith(BASIC_XML, {
          number: '9527',
          date: '2026-09-17',
          bank: BANK,
          body: xmlBody([
            { description: 'Văn phòng phẩm Bìa còng', qty: 10, unitPrice: 15000 },
            { description: 'Văn phòng phẩm Bìa còng', tchat: 3, amount: 15000 },
          ]),
        }),
        '9527',
      );
      const withDiscountChecks = await admin(
        async (c) =>
          (
            await c.query<{ checks: Array<{ id: string; status: string; code: string; params?: Record<string, string> }> }>(
              `SELECT payload -> 'checks' AS checks FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
              [priceOrgId, withDiscountId],
            )
          ).rows[0]?.checks ?? [],
      );
      expect(withDiscountId).toEqual(expect.any(String));
      expect(withDiscountChecks.some((c) => c.id === 'lines_sum' && c.status === 'pass')).toBe(true);
      expect(withDiscountChecks.filter((c) => c.id.startsWith('anomaly'))).toEqual([]);
      expect(withDiscountChecks.filter((c) => c.status === 'fail')).toEqual([]);
    });
  });
  describe('history stays inside the legal entity (#2423)', () => {
    let entityOrgId = '';
    let entityB = '';
    const { proposeXml, approveXml, anomaliesXml } = xmlOps(() => entityOrgId);
    const BANK_B = '0077660005555';
    const BANK_NEW = '0987654321';

    // Books one invoice of the same vendor in the given entity (undefined: the default entity A).
    const book = async (number: string, date: string, bank: string, entity?: string) => approveXml(await proposeXml(xmlWith(BASIC_XML, { number, date, bank }), number, entity));
    const check = async (number: string, date: string, bank: string, entity?: string, body?: string) =>
      anomaliesXml(await proposeXml(xmlWith(BASIC_XML, { number, date, bank, ...(body ? { body } : {}) }), number, entity));

    beforeAll(async () => {
      ({ orgId: entityOrgId } = await createOrg(rt, asUser(users.owner), 'Công ty hai pháp nhân'));
      await admin(async (c) => {
        await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'admin')`, [entityOrgId, users.admin, users.approver]);
        entityB = (
          await c.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh B', 'company', $2) RETURNING id`, [entityOrgId, users.owner])
        ).rows[0]?.id as string;
      });
    });

    it('judges an invoice only against the documents of its own entity: entity A history never shows in B, and B never shows in A', async () => {
      // Entity A (default) books five invoices of the vendor from one account, about 1 980 000 each.
      for (let n = 1; n <= 5; n++) await book(`94${n}0`, `2026-09-0${n}`, BANK);
      // Entity B has no history of this vendor: A's invoices are not B's, so only anomaly_new_seller fires (never anomaly_bank against A's account).
      expect((await check('9460', '2026-09-06', BANK_NEW, entityB)).map((c) => [c.id, c.code])).toEqual([['anomaly_new_seller', 'anomaly_new_seller.unverified_bank']]);
      // B books its own invoices from its own account, so its history starts (below the 5 invoices the amount rule needs; the bank rule needs one).
      await book('9461', '2026-09-07', BANK_B, entityB);

      // A new invoice in A from a new account: the sentence names A's account (tail 0000) and never B's (tail 5555).
      const inA = await check('9470', '2026-09-08', BANK_NEW);
      expect(inA.map((c) => [c.id, c.code])).toEqual([['anomaly_bank', 'anomaly_bank.changed']]);
      expect(inA[0]?.params).toEqual({ previous: '********0000', current: '******4321' });
      expect(JSON.stringify(inA)).not.toContain('5555');

      // The same in B: B's own account is the one it is compared with, and A's tail never shows.
      const inB = await check('9471', '2026-09-08', BANK_NEW, entityB);
      expect(inB.map((c) => [c.id, c.code])).toEqual([['anomaly_bank', 'anomaly_bank.changed']]);
      expect(inB[0]?.params).toEqual({ previous: '********5555', current: '******4321' });
      expect(JSON.stringify(inB)).not.toContain('0000');
      expect(JSON.stringify(inB)).not.toContain(BANK);
    });

    it('does not judge an amount in B against the median of A, and still flags it against A own history', async () => {
      // A big invoice in B: B holds one document only, below the history the amount rule needs, so A's median is not used.
      const big = `<DSHHDVu><HHDVu><TChat>1</TChat><STT>1</STT><THHDVu>Dịch vụ tư vấn</THHDVu><DVTinh>Lần</DVTinh><SLuong>1</SLuong><DGia>50000000</DGia><ThTien>50000000</ThTien><TSuat>10%</TSuat></HHDVu></DSHHDVu><TToan><THTTLTSuat><LTSuat><TSuat>10%</TSuat><ThTien>50000000</ThTien><TThue>5000000</TThue></LTSuat></THTTLTSuat><TgTCThue>50000000</TgTCThue><TgTThue>5000000</TgTThue><TgTTTBSo>55000000</TgTTTBSo></TToan>`;
      expect((await check('9480', '2026-09-09', BANK_B, entityB, big)).filter((c) => c.id === 'anomaly_amount')).toEqual([]);
      // The same invoice in A is far above A's median and is flagged, with A's own count.
      const flags = (await check('9481', '2026-09-09', BANK, undefined, big)).filter((c) => c.id === 'anomaly_amount');
      expect(flags).toMatchObject([{ id: 'anomaly_amount', status: 'warn', params: { direction: 'high', count: '5' } }]);
    });

    it('uses the uploader own entity when a member limited to B uploads with no entity named, as the proposal lands in B', async () => {
      const branchOnly = await upsertIdentity(db, { issuer: 'test', subject: 'branch-only-2423', email: 'branch-only@original-attach.test', name: null });
      await admin(async (c) => {
        await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [entityOrgId, branchOnly]);
        await c.query(`INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)`, [entityOrgId, branchOnly, entityB, users.owner]);
      });
      const number = '9490';
      const id = await proposeXml(xmlWith(BASIC_XML, { number, date: '2026-09-10', bank: BANK_NEW }), number, undefined, branchOnly);
      const stored = await admin(async (c) => (await c.query<{ entity: string }>(`SELECT legal_entity_id AS entity FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`, [entityOrgId, id])).rows[0]?.entity);
      expect(stored).toBe(entityB);
      // The flag compares with B's own account, never with A's, though the upload named no entity.
      const flags = await anomaliesXml(id);
      expect(flags.map((c) => [c.id, c.code])).toEqual([['anomaly_bank', 'anomaly_bank.changed']]);
      expect(flags[0]?.params).toEqual({ previous: '********5555', current: '******4321' });
      expect(JSON.stringify(flags)).not.toContain('0000');
    });
  });

  describe('new seller unverified bank account flag (#6772)', () => {
    let newSellerOrgId = '';
    const NEW_BANK = '091122334455';
    const taxCode = (base9: string) => `${base9}${enterpriseCheckDigit(base9)}`;
    const SELLER_PDF_BANK = taxCode('990000101');
    const SELLER_XML_VERIFIED = taxCode('990000102');
    const SELLER_PDF_NO_BANK = taxCode('990000103');

    const verifiedExtract: ExtractClient = {
      extract: async (kind, bytes) => {
        if (kind === 'pdf_text') return { ok: true, kind: 'pdf_text', text: 'x'.repeat(100), pages: 1 } as never;
        const result = (await real.extract(kind, bytes)) as { ok: boolean; kind: string; invoice?: ParsedInvoice };
        if (result.ok && result.invoice) {
          result.invoice.signature = { status: 'verified', reason: null, signer: result.invoice.seller.name, issuer: 'CA', signedAt: '2026-09-15T03:00:00.000Z' };
        }
        return result as never;
      },
    };

    const detailIn = (userId: string, id: string) => rt.query<Detail>('kernel.inbox.get', { id }, { actor: asUser(userId), orgId: newSellerOrgId });
    const anomaliesIn = async (id: string) =>
      (
        await admin(
          async (c) =>
            (
              await c.query<{ checks: Array<{ id: string; status: string; code: string; message: string; params?: Record<string, string> }> }>(
                `SELECT payload -> 'checks' AS checks FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2`,
                [newSellerOrgId, id],
              )
            ).rows[0]?.checks ?? [],
        )
      ).filter((c) => c.id.startsWith('anomaly'));

    async function proposePdf(number: string, sellerTaxCode: string, bankAccount: string | null) {
      const bytes = pdfOf(number);
      const sha256 = sha256Hex(bytes);
      const storageKey = fileKey(newSellerOrgId, sha256);
      const generation = await store.put(storageKey, bytes);
      const { fileId } = await rt.execute<{ fileId: string }>(
        'kernel.file.ingest',
        { filename: `hd-${number}.pdf`, contentType: 'application/pdf', sizeBytes: bytes.byteLength, sha256, storageKey, generation, source: 'upload' },
        { actor: asUser(users.owner), orgId: newSellerOrgId },
      );
      const { proposalId } = await extractAndPropose(
        {
          runtime: worker,
          store,
          extractor: reading(number, (invoice) => {
            invoice.seller = { ...invoice.seller, taxCode: sellerTaxCode, ...(bankAccount === null ? {} : { bankAccount }) };
            if (bankAccount === null) delete invoice.seller.bankAccount;
          }) as never,
          extract,
          today: () => '2026-10-13',
        },
        newSellerOrgId,
        fileId,
      );
      const read = await detailIn(users.owner, proposalId as string);
      await rt.execute('kernel.proposal.edit', { id: proposalId, revision: read.revision, lineAccounts: [{ lineNo: 3, account: '6421' }] }, { actor: asUser(users.owner), orgId: newSellerOrgId });
      return proposalId as string;
    }

    async function proposeVerifiedXml(number: string, sellerTaxCode: string, bankAccount: string) {
      const xml = xmlWith(BASIC_XML, { number, date: '2026-09-15', bank: bankAccount }).replace(/<MST>0101234564<\/MST>/, `<MST>${sellerTaxCode}</MST>`);
      const bytes = new TextEncoder().encode(xml);
      const sha256 = sha256Hex(bytes);
      const storageKey = fileKey(newSellerOrgId, sha256);
      const generation = await store.put(storageKey, bytes);
      const { fileId } = await rt.execute<{ fileId: string }>(
        'kernel.file.ingest',
        { filename: `hd-${number}.xml`, contentType: 'application/xml', sizeBytes: bytes.byteLength, sha256, storageKey, generation, source: 'upload' },
        { actor: asUser(users.owner), orgId: newSellerOrgId },
      );
      const { proposalId } = await extractAndPropose({ runtime: worker, store, extractor: null, extract: verifiedExtract, today: () => '2026-10-13' }, newSellerOrgId, fileId);
      const read = await detailIn(users.owner, proposalId as string);
      await rt.execute('kernel.proposal.edit', { id: proposalId, revision: read.revision, lineAccounts: [{ lineNo: 3, account: '6421' }] }, { actor: asUser(users.owner), orgId: newSellerOrgId });
      return proposalId as string;
    }

    beforeAll(async () => {
      const freshOwner = await upsertIdentity(db, { issuer: 'test', subject: 'new-seller-owner-6772', email: 'new-seller-owner@original-attach.test', name: null });
      ({ orgId: newSellerOrgId } = await createOrg(rt, asUser(freshOwner), 'Công ty kiểm tra nhà cung cấp mới'));
      await admin(async (c) => {
        await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'admin'), ($1, $4, 'admin')`, [
          newSellerOrgId,
          users.owner,
          users.admin,
          users.approver,
        ]);
      });
    });

    it('refuses bulk approval for an unverified PDF with bank account from a new seller while passing verified XML and no-bank PDF', async () => {
      const pdfWithBank = await proposePdf('9701', SELLER_PDF_BANK, NEW_BANK);
      const xmlVerified = await proposeVerifiedXml('9702', SELLER_XML_VERIFIED, NEW_BANK);
      const pdfNoBank = await proposePdf('9703', SELLER_PDF_NO_BANK, null);

      const flags = await anomaliesIn(pdfWithBank);
      expect(flags).toMatchObject([{ id: 'anomaly_new_seller', status: 'warn', code: 'anomaly_new_seller.unverified_bank', params: { current: '********4455' } }]);
      expect(JSON.stringify(flags)).not.toContain(NEW_BANK);
      expect(await anomaliesIn(xmlVerified)).toEqual([]);
      expect(await anomaliesIn(pdfNoBank)).toEqual([]);

      const list = await rt.query<Array<{ id: string; anomalyChecks: number }>>('kernel.inbox.list', { status: 'pending' }, { actor: asUser(users.approver), orgId: newSellerOrgId });
      expect(list.find((i) => i.id === pdfWithBank)?.anomalyChecks).toBe(1);
      expect(list.find((i) => i.id === xmlVerified)?.anomalyChecks).toBe(0);
      expect(list.find((i) => i.id === pdfNoBank)?.anomalyChecks).toBe(0);

      const dPdfBank = await detailIn(users.approver, pdfWithBank);
      const dXmlVerified = await detailIn(users.approver, xmlVerified);
      const dPdfNoBank = await detailIn(users.approver, pdfNoBank);

      const bulk = await rt.execute<{ results: Array<{ id: string; outcome: string; code?: string }> }>(
        'kernel.proposal.approve_many',
        {
          items: [
            { id: pdfWithBank, revision: dPdfBank.revision, acceptUnverifiedSignature: true },
            { id: xmlVerified, revision: dXmlVerified.revision },
            { id: pdfNoBank, revision: dPdfNoBank.revision, acceptUnverifiedSignature: true },
          ],
        },
        { actor: asMfa(users.approver), orgId: newSellerOrgId },
      );
      expect(bulk.results.find((r) => r.id === pdfWithBank)).toMatchObject({ outcome: 'refused', code: 'BULK_NOT_ALLOWED' });
      expect(bulk.results.find((r) => r.id === xmlVerified)).toMatchObject({ outcome: 'approved' });
      expect(bulk.results.find((r) => r.id === pdfNoBank)).toMatchObject({ outcome: 'approved' });

      // Individual human approval of the flagged proposal still succeeds.
      const single = await rt.execute<{ documentId: string; journalEntryId: string }>(
        'kernel.proposal.approve',
        { id: pdfWithBank, revision: dPdfBank.revision, acceptUnverifiedSignature: true },
        { actor: asMfa(users.approver), orgId: newSellerOrgId },
      );
      expect(single.documentId).toEqual(expect.any(String));

      // Second invoice from the now-known seller raises no anomaly_new_seller.
      const second = await proposePdf('9704', SELLER_PDF_BANK, NEW_BANK);
      expect(await anomaliesIn(second)).toEqual([]);

      // Voiding the only in-force document of that seller via reversal returns it to no-history state, so a new unverified PDF with bank account is flagged again.
      const rev = await rt.execute<{ proposalId: string }>(
        'kernel.proposal.request',
        { command: 'finance.journal.reverse', input: { entryId: single.journalEntryId, entryDate: '2026-10-13', reason: 'Hủy hóa đơn nhập nhầm' } },
        { actor: asUser(users.owner), orgId: newSellerOrgId, idempotencyKey: randomUUID() },
      );
      const revDetail = await detailIn(users.approver, rev.proposalId);
      await rt.execute('kernel.proposal.approve', { id: rev.proposalId, revision: revDetail.revision }, { actor: asMfa(users.approver), orgId: newSellerOrgId });
      const afterVoid = await proposePdf('9705', SELLER_PDF_BANK, NEW_BANK);
      expect(await anomaliesIn(afterVoid)).toMatchObject([{ id: 'anomaly_new_seller', status: 'warn', code: 'anomaly_new_seller.unverified_bank', params: { current: '********4455' } }]);
    });
  });
});
