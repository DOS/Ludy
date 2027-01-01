// Bulk intake (issue #314) on PostgreSQL 17: a ZIP uploaded as one file is opened by the worker in the parsing sandbox
// (outbox -> pg-boss -> the extraction job -> crove-extract), each entry becomes a document of its own created by the
// uploader, and each document is read into a proposal by the ordinary extraction job. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a
// superuser URL; the run creates and drops its own database.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import type { ExtractClient } from '@ludy/extract-contract';
import { MAX_BATCH_ENTRIES, MAX_EMAIL_ARCHIVE_DOCUMENTS, MAX_EMAIL_ARCHIVES, type BatchFile } from '@ludy/kernel-contract';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { MAX_ARCHIVE_ENTRIES, createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, contentGeneration, fileKey, inboundKey, newInboundBlobId, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries, readStatementFile } from '@ludy/mod-finance';
import { buildZip, type ZipEntrySpec } from '../../extract/test/zip-fixture.ts';
import { archiveSource, expandArchive } from '../src/archive.ts';
import { processInboundEmail } from '../src/inbound.ts';
import { recordLastAttemptFailure, startWorker } from '../src/worker.ts';
import { inProcessExtract } from './extract-service.ts';
import { TEST_MANIFESTS } from './manifests.ts';
import { rewriteHistoricalCoreSql } from './pre-cutover-db.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const FIXTURE = readFileSync(new URL('../../extract/test/fixtures/einvoice-basic.xml', import.meta.url), 'utf8');
// The acceptance case of #314: a month of 200 e-invoices in one ZIP.
const INVOICES = 200;

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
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

const suite = ADMIN ? describe : describe.skip;

suite('bulk intake of a ZIP archive on PostgreSQL (issue #314)', () => {
  const dbName = `ludy_test_archive_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl: string;
  let workerUrl: string;
  let pool: pg.Pool;
  let runtime: Runtime;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let workerRuntime: Runtime;
  const store = new MemoryStore();
  let extract: ExtractClient;
  let owner = '';
  let viewer = '';
  let adminUser = '';
  let outsider = '';
  let orgA = '';
  let orgB = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({ ...asUser(userId), aal: 'aal2' as const, sessionId: '0f6c3a52-8d3b-4c1e-9a77-5b2f0e9d1c01', mfaAt: Math.floor(Date.now() / 1000) });
  const invoiceXml = (n: number) => FIXTURE.replace('<SHDon>1234</SHDon>', `<SHDon>${90000 + n}</SHDon>`);

  // The API's part: the archive is stored under the org's content address and recorded like any upload.
  async function uploadZip(entries: ZipEntrySpec[], filename = 'thang-10.zip', userId = owner, orgId = orgA): Promise<string> {
    const bytes = buildZip(entries);
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(orgId, sha256);
    const generation = await store.put(storageKey, bytes);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      { filename, contentType: 'application/zip', sizeBytes: bytes.byteLength, sha256, storageKey, generation, source: 'upload' },
      { actor: asUser(userId), orgId },
    );
    return fileId;
  }

  const batch = (ids: string[], userId = owner, orgId = orgA) => runtime.query<BatchFile[]>('kernel.files.batch', { ids }, { actor: asUser(userId), orgId });

  async function until(check: () => Promise<boolean>, ms: number) {
    const deadline = Date.now() + ms;
    while (!(await check())) {
      if (Date.now() > deadline) throw new Error('timed out waiting for the worker');
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  beforeAll(async () => {
    extract = inProcessExtract();
    const url = new URL(ADMIN as string);
    const client = new pg.Client({ connectionString: ADMIN });
    await client.connect();
    await client.query(`CREATE DATABASE ${dbName}`);
    await client.end();
    url.pathname = `/${dbName}`;
    adminUrl = url.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const loginUrl = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };
    workerUrl = loginUrl('ludy_worker', 'test-worker-pw');
    const register = (target: Db) =>
      new Runtime(target, { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...financeCommands],
        queries: [...kernelQueries({ inboundDomain: 'in.test' }), ...financeQueries],
      });
    pool = createPool({ connectionString: loginUrl('ludy_app', 'test-app-pw'), max: 4 });
    const db = createDb(pool);
    runtime = register(db);
    workerPool = createPool({ connectionString: workerUrl, max: 4 });
    workerDb = createDb(workerPool);
    workerRuntime = register(workerDb);
    owner = await upsertIdentity(db, { issuer: 'test', subject: 'zip-owner', email: 'zip-owner@example.com', name: null });
    viewer = await upsertIdentity(db, { issuer: 'test', subject: 'zip-viewer', email: 'zip-viewer@example.com', name: null });
    adminUser = await upsertIdentity(db, { issuer: 'test', subject: 'zip-admin', email: 'zip-admin@example.com', name: null });
    outsider = await upsertIdentity(db, { issuer: 'test', subject: 'zip-outsider', email: 'zip-outsider@example.com', name: null });
    orgA = (await createOrg(runtime, asUser(owner), 'Org A')).orgId;
    orgB = (await createOrg(runtime, asUser(outsider), 'Org B')).orgId;
    const { acceptPath } = await runtime.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: 'zip-viewer@example.com', role: 'viewer' },
      { actor: asMfa(owner), orgId: orgA },
    );
    await runtime.executeOrgless('kernel.member.invite.accept', { token: acceptPath.split('#')[1] }, { actor: asUser(viewer) });
    // A second approver, so four-eyes (P10) applies to the owner's uploads.
    const adminInvite = await runtime.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: 'zip-admin@example.com', role: 'admin' },
      { actor: asMfa(owner), orgId: orgA },
    );
    await runtime.executeOrgless('kernel.member.invite.accept', { token: adminInvite.acceptPath.split('#')[1] }, { actor: asUser(adminUser) });
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const client = new pg.Client({ connectionString: ADMIN });
    await client.connect();
    await client.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await client.end();
  });

  it('refuses a hostile archive whole and records why, filing nothing', async () => {
    const fileId = await uploadZip([{ name: 'hd.xml', data: invoiceXml(-1) }, { name: '../../etc/hd.xml', data: invoiceXml(-2) }], 'hostile.zip');
    const source = await archiveSource(workerRuntime, orgA, fileId);
    expect(source).toMatchObject({ id: fileId, expanded: false });
    await expandArchive({ runtime: workerRuntime, store, extract }, orgA, source!);
    const [file] = await batch([fileId]);
    expect(file).toMatchObject({ status: 'failed', entries: null, canReextract: false });
    expect(file?.error).toMatch(/đường dẫn không an toàn/);
    const files = await admin((c) => c.query(`SELECT count(*)::int AS n FROM ludy_kernel.file WHERE org_id = $1`, [orgA]));
    expect(files.rows[0]?.n).toBe(1);
  });

  it('opens an archive once, never reads it as a document, and shows it only to its org', async () => {
    const fileId = await uploadZip([{ name: 'chi-mot.xml', data: invoiceXml(-3) }], 'mot-tep.zip');
    const source = await archiveSource(workerRuntime, orgA, fileId);
    const first = await expandArchive({ runtime: workerRuntime, store, extract }, orgA, source!);
    expect(first.fileIds).toHaveLength(1);
    // A retried job finds the run and files nothing again.
    expect((await archiveSource(workerRuntime, orgA, fileId))?.expanded).toBe(true);
    const again = await workerRuntime.execute<{ duplicate: boolean }>(
      'kernel.file.archive.record',
      { fileId, status: 'done', error: null, entries: [] },
      { actor: { type: 'system', component: 'test' }, orgId: orgA },
    );
    expect(again.duplicate).toBe(true);
    await expect(runtime.execute('kernel.file.reextract', { fileId }, { actor: asUser(owner), orgId: orgA })).rejects.toMatchObject({ code: 'ARCHIVE_NOT_READ', status: 409 });
    // Only the worker records an opening.
    await expect(
      runtime.execute('kernel.file.archive.record', { fileId, status: 'done', error: null, entries: [] }, { actor: asUser(owner), orgId: orgA }),
    ).rejects.toMatchObject({ status: 403 });
    // A viewer sees the batch; another org's member does not see the file at all.
    expect((await batch([fileId], viewer))[0]).toMatchObject({ status: 'expanded' });
    expect(await batch([fileId], outsider, orgB)).toEqual([]);
    // The file that is not an archive has no archive source.
    expect(await archiveSource(workerRuntime, orgA, first.fileIds[0] as string)).toBeNull();
  });

  it('records a failed opening on the last attempt even when the archive lookup failed (#432)', async () => {
    // The worker's runtime, but the lookup of the archive behind a job fails, as while the database is unreachable.
    const lookupFails = new Proxy(workerRuntime, {
      get(target, property) {
        if (property === 'query') {
          return (name: string, ...rest: unknown[]) =>
            name === 'kernel.file.archive.source' ? Promise.reject(new Error('connection refused')) : Reflect.apply(target.query, target, [name, ...rest]);
        }
        // Bound to the runtime itself: its state is in private fields a proxy does not carry (#1766).
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as Runtime;
    const zip = await uploadZip([{ name: 'hd.xml', data: invoiceXml(-50) }], 'that-bai.zip');
    await recordLastAttemptFailure(lookupFails, orgA, zip, undefined, undefined);
    const [archive] = await batch([zip]);
    expect(archive).toMatchObject({ status: 'failed', error: 'Không mở được tệp ZIP sau nhiều lần thử; hãy tải lại tệp', entries: null });
    // A document whose lookup failed is recorded as a failed read, as before.
    const bytes = new TextEncoder().encode(invoiceXml(-51));
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(orgA, sha256);
    const generation = await store.put(storageKey, bytes);
    const { fileId: document } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      { filename: 'hd.xml', contentType: 'application/xml', sizeBytes: bytes.byteLength, sha256, storageKey, generation, source: 'upload' },
      { actor: asUser(owner), orgId: orgA },
    );
    await recordLastAttemptFailure(lookupFails, orgA, document, undefined, undefined);
    expect((await batch([document]))[0]).toMatchObject({ status: 'failed' });
    // Every attempt threw: the reading service failed, which the prober counts (#1998).
    const failed = await admin((c) =>
      c.query<{ reason: string | null }>(`SELECT payload ->> 'reason' AS reason FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'kernel.file.read_failed' AND payload ->> 'fileId' = $2`, [
        orgA,
        document,
      ]),
    );
    expect(failed.rows).toEqual([{ reason: 'service' }]);
  });

  it('bounds a batch answer to MAX_BATCH_ENTRIES entries in all, and lists only counts in the recent files', async () => {
    const ids: string[] = [];
    for (let a = 0; a < 5; a++) {
      const bytes = new Uint8Array(Buffer.from(`PK\u0005\u0006 bounded batch ${a} ${Date.now()}`));
      const sha256 = sha256Hex(bytes);
      const storageKey = fileKey(orgA, sha256);
      const generation = await store.put(storageKey, bytes);
      const { fileId } = await runtime.execute<{ fileId: string }>(
        'kernel.file.ingest',
        { filename: `lon-${a}.zip`, contentType: 'application/zip', sizeBytes: bytes.byteLength, sha256, storageKey, generation, source: 'upload' },
        { actor: asUser(owner), orgId: orgA },
      );
      // The most an archive can hold: 500 entries with the longest names.
      const entries = Array.from({ length: MAX_ARCHIVE_ENTRIES }, (_, i) => ({ outcome: 'rejected' as const, name: `${String(i).padStart(4, '0')}${'x'.repeat(251)}`, reason: 'unsupported_type' as const }));
      await workerRuntime.execute('kernel.file.archive.record', { fileId, status: 'done', error: null, entries }, { actor: { type: 'system', component: 'test' }, orgId: orgA });
      ids.push(fileId);
    }
    const answer = await batch(ids);
    expect(answer.map((f) => f.entryCount)).toEqual([500, 500, 500, 500, 500]);
    expect(answer.reduce((sum, f) => sum + (f.entries?.length ?? 0), 0)).toBe(MAX_BATCH_ENTRIES);
    expect(answer.map((f) => [f.entries?.length, f.entriesTruncated])).toEqual([
      [500, false],
      [500, false],
      [500, false],
      [500, false],
      [0, true],
    ]);
    expect(JSON.stringify(answer).length).toBeLessThan(2_000_000);
    // Asked about alone, the last one comes whole.
    const [alone] = await batch([ids[4] as string]);
    expect(alone).toMatchObject({ entryCount: 500, entriesTruncated: false });
    expect(alone?.entries).toHaveLength(500);
    expect(alone?.entries?.[499]?.name.startsWith('0499')).toBe(true);
    // The recent files never carry entries.
    const recent = await runtime.query<Array<Record<string, unknown>>>('kernel.files.recent', {}, { actor: asUser(owner), orgId: orgA });
    expect(recent.find((f) => f.id === ids[0])).not.toHaveProperty('entries');
  });

  it('keeps the entry count in a column the database sets from the result, and backfills older archives (#432)', async () => {
    const ingestArchive = async (label: string) => {
      const bytes = new Uint8Array(Buffer.from(`PK\u0005\u0006 entry count ${label} ${Date.now()}`));
      const sha256 = sha256Hex(bytes);
      const storageKey = fileKey(orgA, sha256);
      const generation = await store.put(storageKey, bytes);
      const { fileId } = await runtime.execute<{ fileId: string }>(
        'kernel.file.ingest',
        { filename: `dem-${label}.zip`, contentType: 'application/zip', sizeBytes: bytes.byteLength, sha256, storageKey, generation, source: 'upload' },
        { actor: asUser(owner), orgId: orgA },
      );
      return fileId;
    };
    const countOf = (fileId: string) =>
      admin(async (c) => (await c.query<{ n: number | null }>('SELECT entry_count AS n FROM ludy_kernel.extraction WHERE file_id = $1', [fileId])).rows[0]?.n);
    const entries = (n: number) => Array.from({ length: n }, (_, i) => ({ outcome: 'rejected' as const, name: `muc-${i}.txt`, reason: 'unsupported_type' as const }));
    const system = { actor: { type: 'system' as const, component: 'test' }, orgId: orgA };

    // Recorded by the worker: the count is the length of the stored list, and files.batch reads it from the column.
    const opened = await ingestArchive('opened');
    await workerRuntime.execute('kernel.file.archive.record', { fileId: opened, status: 'done', error: null, entries: entries(3) }, system);
    expect(await countOf(opened)).toBe(3);
    expect((await batch([opened]))[0]).toMatchObject({ status: 'expanded', entryCount: 3 });
    // A failed opening lists no entry; a run of any other method has no count.
    const failed = await ingestArchive('failed');
    await workerRuntime.execute('kernel.file.archive.record', { fileId: failed, status: 'failed', error: 'hỏng', entries: [] }, system);
    expect(await countOf(failed)).toBe(0);
    expect((await batch([failed]))[0]).toMatchObject({ status: 'failed', entryCount: null });

    // Nobody writes it: an insert that names another count gets the real one, and the API role may not update it.
    const forged = await ingestArchive('forged');
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.extraction (org_id, file_id, method, status, result, checks, completed_at, entry_count)
         VALUES ($1, $2, 'archive', 'done', $3::jsonb, '[]', now(), 99)`,
        [orgA, forged, JSON.stringify({ entries: [{ name: 'a.txt', outcome: 'rejected', reason: 'unsupported_type', fileId: null }] })],
      ),
    );
    expect(await countOf(forged)).toBe(1);
    await expect(pool.query('UPDATE ludy_kernel.extraction SET entry_count = 7 WHERE false')).rejects.toThrow(/permission denied/);

    // An archive opened before the column existed (the trigger off, as before the migration) is counted when the
    // migration runs, and running the migration again changes nothing.
    const older = await ingestArchive('older');
    await admin(async (c) => {
      await c.query('ALTER TABLE ludy_kernel.extraction DISABLE TRIGGER extraction_entry_count');
      try {
        await c.query(
          `INSERT INTO ludy_kernel.extraction (org_id, file_id, method, status, result, checks, completed_at)
           VALUES ($1, $2, 'archive', 'done', $3::jsonb, '[]', now())`,
          [orgA, older, JSON.stringify({ entries: entries(4).map((e) => ({ ...e, fileId: null })) })],
        );
      } finally {
        await c.query('ALTER TABLE ludy_kernel.extraction ENABLE TRIGGER extraction_entry_count');
      }
    });
    expect(await countOf(older)).toBeNull();
    const migration = rewriteHistoricalCoreSql(readFileSync(new URL('../../../supabase/migrations/20261020235000_crove_kernel_extraction_entry_count.sql', import.meta.url), 'utf8'));
    for (let run = 0; run < 2; run++) await admin((c) => c.query(`BEGIN;\n${migration}\nCOMMIT;`));
    expect(await countOf(older)).toBe(4);
    expect(await countOf(opened)).toBe(3);
    expect((await batch([older]))[0]).toMatchObject({ status: 'expanded', entryCount: 4 });
  });

  it('opens ZIPs attached to an email as email documents, bounded per message and per ZIP (#432)', async () => {
    // Org B, so the counts of org A's other cases stay as they are.
    const token = await admin(async (c) => (await c.query<{ t: string }>('SELECT inbound_token AS t FROM ludy_kernel.tenant WHERE org_id = $1', [orgB])).rows[0]?.t);
    const extra = 5;
    const big = Array.from({ length: MAX_EMAIL_ARCHIVE_DOCUMENTS + extra }, (_, i) => ({ name: `thang-10/hd-${String(i + 1).padStart(2, '0')}.xml`, data: invoiceXml(1000 + i) }));
    const zips = [buildZip(big), buildZip([{ name: 'hd.xml', data: invoiceXml(2000) }]), buildZip([{ name: 'hd.xml', data: invoiceXml(2001) }])];
    expect(zips.length).toBeGreaterThan(MAX_EMAIL_ARCHIVES);
    const part = (filename: string, contentType: string, bytes: Uint8Array) => [
      '--b1',
      `Content-Type: ${contentType}; name="${filename}"`,
      `Content-Disposition: attachment; filename="${filename}"`,
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(bytes).toString('base64').replace(/.{76}/g, '$&\r\n'),
    ];
    const mime = [
      'From: Nha cung cap <hoadon@vendor.example>',
      `To: ${token}@in.test`,
      'Subject: Hoa don thang 10',
      'Message-ID: <zip-432@vendor.example>',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="b1"',
      '',
      ...zips.flatMap((bytes, i) => part(`hoa-don-${i + 1}.zip`, 'application/zip', bytes)),
      ...part('hd-3000.xml', 'application/xml', new TextEncoder().encode(invoiceXml(3000))),
      '--b1--',
      '',
    ].join('\r\n');
    const raw = new TextEncoder().encode(mime);
    const blobId = newInboundBlobId();
    await store.put(inboundKey(blobId), raw);
    const received = await processInboundEmail(
      { runtime: workerRuntime, store, domain: 'in.test', extract },
      { blobId, sha256: sha256Hex(raw), sizeBytes: raw.byteLength, recipient: `${token}@in.test` },
    );
    if (!('fileIds' in received)) throw new Error('the message was not filed');
    // The first MAX_EMAIL_ARCHIVES ZIPs and the XML are filed; the third ZIP is skipped.
    expect(received.fileIds).toHaveLength(MAX_EMAIL_ARCHIVES + 1);
    const filed = await admin(async (c) =>
      (await c.query<{ id: string; filename: string; content_type: string; source: string; created_by: string | null; inbound_message_id: string | null }>(
        'SELECT id, filename, content_type, source, created_by, inbound_message_id FROM ludy_kernel.file WHERE org_id = $1 AND id = ANY($2::uuid[]) ORDER BY filename',
        [orgB, received.fileIds],
      )).rows,
    );
    const mailId = await admin(async (c) =>
      (await c.query<{ id: string }>("SELECT id FROM ludy_kernel.inbound_message WHERE org_id = $1 AND message_id = '<zip-432@vendor.example>'", [orgB])).rows[0]?.id as string,
    );
    expect(mailId).toEqual(expect.any(String));
    expect(filed.map((f) => [f.filename, f.content_type, f.source, f.created_by, f.inbound_message_id])).toEqual([
      ['hd-3000.xml', 'application/xml', 'email', null, mailId],
      ['hoa-don-1.zip', 'application/zip', 'email', null, mailId],
      ['hoa-don-2.zip', 'application/zip', 'email', null, mailId],
    ]);

    // The big ZIP files its first MAX_EMAIL_ARCHIVE_DOCUMENTS documents, as email documents with no creator; the rest
    // are listed with the reason and never stored.
    const bigId = filed.find((f) => f.filename === 'hoa-don-1.zip')?.id as string;
    const source = await archiveSource(workerRuntime, orgB, bigId);
    expect(source).toMatchObject({ source: 'email', expanded: false });
    const opened = await expandArchive({ runtime: workerRuntime, store, extract }, orgB, source!);
    expect(opened.fileIds).toHaveLength(MAX_EMAIL_ARCHIVE_DOCUMENTS);
    const [listing] = await batch([bigId], outsider, orgB);
    expect(listing?.entries?.map((e) => [e.name, e.outcome, e.reason])).toEqual(
      big.map((entry, i) => [entry.name, i < MAX_EMAIL_ARCHIVE_DOCUMENTS ? 'stored' : 'rejected', i < MAX_EMAIL_ARCHIVE_DOCUMENTS ? null : 'email_limit']),
    );
    const documents = await admin(async (c) =>
      (await c.query<{ source: string; created_by: string | null; inbound_message_id: string | null }>(
        'SELECT source, created_by, inbound_message_id FROM ludy_kernel.file WHERE org_id = $1 AND id = ANY($2::uuid[])',
        [orgB, opened.fileIds],
      )).rows,
    );
    expect(documents).toEqual(opened.fileIds.map(() => ({ source: 'email', created_by: null, inbound_message_id: mailId })));
    for (const entry of big.slice(MAX_EMAIL_ARCHIVE_DOCUMENTS)) {
      expect(store.blobs.has(fileKey(orgB, sha256Hex(new TextEncoder().encode(entry.data))))).toBe(false);
    }

    // The kernel holds the limit whatever the worker sends: a recording of the second ZIP with more stored entries
    // than the limit files only the first MAX_EMAIL_ARCHIVE_DOCUMENTS.
    const smallId = filed.find((f) => f.filename === 'hoa-don-2.zip')?.id as string;
    const crafted = Array.from({ length: MAX_EMAIL_ARCHIVE_DOCUMENTS + 2 }, (_, i) => {
      const sha256 = sha256Hex(`crafted-${i}`);
      return {
        outcome: 'stored' as const,
        name: `crafted-${i}.xml`,
        file: { filename: `crafted-${i}.xml`, contentType: 'application/xml', sizeBytes: 10, sha256, storageKey: fileKey(orgB, sha256), generation: contentGeneration(sha256) },
      };
    });
    const recorded = await workerRuntime.execute<{ fileIds: string[] }>(
      'kernel.file.archive.record',
      { fileId: smallId, status: 'done', error: null, entries: crafted },
      { actor: { type: 'system', component: 'test' }, orgId: orgB },
    );
    expect(recorded.fileIds).toHaveLength(MAX_EMAIL_ARCHIVE_DOCUMENTS);
    const craftedDocs = await admin(async (c) =>
      (await c.query<{ source: string; inbound_message_id: string | null }>(
        'SELECT source, inbound_message_id FROM ludy_kernel.file WHERE org_id = $1 AND id = ANY($2::uuid[])',
        [orgB, recorded.fileIds],
      )).rows,
    );
    expect(craftedDocs).toEqual(recorded.fileIds.map(() => ({ source: 'email', inbound_message_id: mailId })));
    const [small] = await batch([smallId], outsider, orgB);
    expect(small?.entries?.filter((e) => e.reason === 'email_limit').map((e) => e.name)).toEqual([`crafted-${MAX_EMAIL_ARCHIVE_DOCUMENTS}.xml`, `crafted-${MAX_EMAIL_ARCHIVE_DOCUMENTS + 1}.xml`]);
  });

  it('carries inbound_message_id onto extracted emailed ZIP entries so a statement inside keeps its sender (#2209)', async () => {
    const token = await admin(async (c) => (await c.query<{ t: string }>('SELECT inbound_token AS t FROM ludy_kernel.tenant WHERE org_id = $1', [orgB])).rows[0]?.t);
    const dupXml = invoiceXml(22090);
    const dupBytes = new TextEncoder().encode(dupXml);
    const dupSha = sha256Hex(dupBytes);
    const dupKey = fileKey(orgB, dupSha);
    const dupGen = await store.put(dupKey, dupBytes);
    const { fileId: uploadedDupId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      { filename: 'uploaded-first.xml', contentType: 'application/xml', sizeBytes: dupBytes.byteLength, sha256: dupSha, storageKey: dupKey, generation: dupGen, source: 'upload' },
      { actor: asUser(outsider), orgId: orgB },
    );

    const accountNo = '19880092209';
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number)
         VALUES ($1, (SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default), '1121', $2)`,
        [orgB, accountNo],
      ),
    );
    try {
      const statementBytes = new TextEncoder().encode(
        [
          '\ufeffSAO KÊ TÀI KHOẢN',
          'Tên tài khoản: CÔNG TY TNHH MẪU',
          `Số tài khoản: ${accountNo}`,
          'Từ ngày 01/09/2026 đến ngày 30/09/2026',
          '',
          'Ngày giao dịch,Diễn giải,Ghi nợ,Ghi có,Số dư,Số tham chiếu',
          '01/09/2026,Thu tien hang HD 0001,,2000000,12000000,FT26244000001',
          '02/09/2026,Phi quan ly tai khoan,11000,,11989000,FT26245000002',
          '03/09/2026,Tra tien dien,850000,,11139000,FT26246000003',
          'Tổng cộng,,861000,2000000',
          '',
        ].join('\r\n'),
      );
      const zipBytes = buildZip([
        { name: 'sao-ke.csv', data: statementBytes },
        { name: 'hd-2209.xml', data: invoiceXml(22091) },
        { name: 'trung-lap.xml', data: dupXml },
      ]);
      const mime = [
        'From: Ngan hang sao ke <saoke@bank.example>',
        `To: ${token}@in.test`,
        'Subject: Sao ke va hoa don ZIP',
        'Message-ID: <zip-stmt-2209@bank.example>',
        'MIME-Version: 1.0',
        'Content-Type: multipart/mixed; boundary="b2209"',
        '',
        '--b2209',
        'Content-Type: application/zip; name="chung-tu.zip"',
        'Content-Disposition: attachment; filename="chung-tu.zip"',
        'Content-Transfer-Encoding: base64',
        '',
        Buffer.from(zipBytes).toString('base64').replace(/.{76}/g, '$&\r\n'),
        '--b2209--',
        '',
      ].join('\r\n');
      const raw = new TextEncoder().encode(mime);
      const blobId = newInboundBlobId();
      await store.put(inboundKey(blobId), raw);
      const received = await processInboundEmail(
        { runtime: workerRuntime, store, domain: 'in.test', extract },
        { blobId, sha256: sha256Hex(raw), sizeBytes: raw.byteLength, recipient: `${token}@in.test` },
      );
      if (!('fileIds' in received)) throw new Error('the message was not filed');
      expect(received.fileIds).toHaveLength(1);
      const zipId = received.fileIds[0] as string;
      const mailId = await admin(async (c) =>
        (await c.query<{ id: string }>("SELECT id FROM ludy_kernel.inbound_message WHERE org_id = $1 AND message_id = '<zip-stmt-2209@bank.example>'", [orgB])).rows[0]?.id as string,
      );
      expect(mailId).toEqual(expect.any(String));

      const source = await archiveSource(workerRuntime, orgB, zipId);
      expect(source).toMatchObject({ source: 'email', expanded: false });
      const opened = await expandArchive({ runtime: workerRuntime, store, extract }, orgB, source!);
      expect(opened.fileIds).toHaveLength(3);

      const rows = await admin(async (c) =>
        (await c.query<{ id: string; filename: string; source: string; created_by: string | null; inbound_message_id: string | null }>(
          'SELECT id, filename, source, created_by, inbound_message_id FROM ludy_kernel.file WHERE org_id = $1 AND id = ANY($2::uuid[])',
          [orgB, opened.fileIds],
        )).rows,
      );
      const byName = new Map(rows.map((r) => [r.filename, r]));
      const csvRow = byName.get('sao-ke.csv');
      const xmlRow = byName.get('hd-2209.xml');
      const dupRow = byName.get('uploaded-first.xml');
      expect(csvRow).toMatchObject({ source: 'email', created_by: null, inbound_message_id: mailId });
      expect(xmlRow).toMatchObject({ source: 'email', created_by: null, inbound_message_id: mailId });
      // Duplicate bytes already uploaded keep their first arrival's upload provenance and null mail link.
      expect(dupRow).toEqual({ id: uploadedDupId, filename: 'uploaded-first.xml', source: 'upload', created_by: outsider, inbound_message_id: null });

      expect(await readStatementFile({ runtime: workerRuntime, store, extract }, orgB, csvRow!.id)).toEqual({ handled: true });
      const recent = await runtime.query<BatchFile[]>('kernel.files.recent', {}, { actor: asUser(outsider), orgId: orgB });
      expect(recent.find((f) => f.id === csvRow!.id)).toMatchObject({
        status: 'staged',
        statement: { origin: { channel: 'email', by: null, from: 'saoke@bank.example' } },
      });
    } finally {
      await admin((c) => c.query('DELETE FROM ludy_finance.bank_account_number WHERE org_id = $1 AND account_number = $2', [orgB, accountNo]));
    }
  });

  it(`opens a ZIP of ${INVOICES} e-invoices through the worker into ${INVOICES} proposals, each entry its own document`, { timeout: 400_000 }, async () => {
    const inner = buildZip([{ name: 'a.xml', data: invoiceXml(-4) }]);
    const entries: ZipEntrySpec[] = [
      { name: 'thang-10/', data: '', method: 'store' },
      ...Array.from({ length: INVOICES }, (_, i) => ({ name: `thang-10/hd-${String(i).padStart(3, '0')}.xml`, data: invoiceXml(i) })),
      // The same bytes twice in one archive: the second is the file the first one filed.
      { name: 'thang-10/ban-sao/hd-000.xml', data: invoiceXml(0) },
      { name: 'thang-10/kem-theo.zip', data: inner },
      { name: 'thang-10/ghi-chu.txt', data: 'Hoa don thang 10' },
      { name: 'thang-10/rong.xml', data: '', method: 'store' },
    ];
    const started = Date.now();
    const fileId = await uploadZip(entries);
    const stop = await startWorker({ connectionString: workerUrl, workerDb, runtime: workerRuntime, store, extractor: null, extract, inboundDomain: null });
    let view: BatchFile | undefined;
    try {
      await until(async () => {
        [view] = await batch([fileId]);
        return view?.status === 'expanded' && (view.entries ?? []).every((e) => e.outcome !== 'stored' || (e.file !== null && e.file.status !== 'processing'));
      }, 360_000);
    } finally {
      await stop();
    }
    const elapsed = Date.now() - started;
    console.log(`[archive.db.test] ${INVOICES} invoices opened and read in ${elapsed} ms`);

    const list = view?.entries ?? [];
    expect(list).toHaveLength(INVOICES + 4);
    const stored = list.filter((e) => e.outcome === 'stored');
    expect(stored).toHaveLength(INVOICES);
    expect(stored.every((e) => e.file?.status === 'proposed')).toBe(true);
    expect(list.find((e) => e.name === 'thang-10/ban-sao/hd-000.xml')).toMatchObject({ outcome: 'duplicate', file: { id: stored[0]?.file?.id } });
    expect(list.filter((e) => e.outcome === 'rejected').map((e) => [e.name, e.reason])).toEqual([
      ['thang-10/kem-theo.zip', 'nested_archive'],
      ['thang-10/ghi-chu.txt', 'unsupported_type'],
      ['thang-10/rong.xml', 'empty'],
    ]);
    expect(stored[1]?.file?.filename).toBe('hd-001.xml');

    // Every entry is a document of its own, uploaded (for approval) by the member who uploaded the archive.
    const children = stored.map((e) => e.file?.id as string);
    const rows = await admin((c) =>
      c.query<{ created_by: string; source: string; proposals: number }>(
        `SELECT f.created_by, f.source, (SELECT count(*)::int FROM ludy_kernel.proposal p WHERE p.org_id = f.org_id AND p.source_file_id = f.id) AS proposals
         FROM ludy_kernel.file f WHERE f.org_id = $1 AND f.id = ANY($2::uuid[])`,
        [orgA, children],
      ),
    );
    expect(rows.rows).toHaveLength(INVOICES);
    expect(rows.rows.every((r) => r.created_by === owner && r.source === 'upload' && r.proposals === 1)).toBe(true);
    // So the uploader is an author of every proposal read from the archive and cannot approve it alone (P10).
    const proposalId = stored[0]?.file?.proposalId as string;
    const detail = await runtime.query<{ canApprove: boolean; approveReason: string }>('kernel.inbox.get', { id: proposalId }, { actor: asMfa(owner), orgId: orgA });
    expect(detail).toMatchObject({ canApprove: false, approveReason: 'four_eyes' });
    const second = await runtime.query<{ canApprove: boolean }>('kernel.inbox.get', { id: proposalId }, { actor: asMfa(adminUser), orgId: orgA });
    expect(second.canApprove).toBe(true);
    // The archive itself has no proposal and cannot be read again.
    expect(view).toMatchObject({ status: 'expanded', proposalId: null, canReextract: false });
  });

  it('skips HTML and side images in portal invoice ZIPs and inner ZIPs while keeping ordinary bulk photo ZIPs (#14157)', async () => {
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]);
    const jpg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]);
    const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]);
    const html = new TextEncoder().encode('<!DOCTYPE html><html><body><p>Hoa don, 1</p><p>Tong, 2</p></body></html>');
    const pdf = new TextEncoder().encode('%PDF-1.7\n%portal-side-pdf\n');

    // 1. Standalone tax-portal invoice ZIP: only invoice.xml and invoice.pdf are filed; HTML and side images are skipped.
    const portalZipId = await uploadZip(
      [
        { name: 'logo.png', data: png },
        { name: 'qr.jpg', data: jpg },
        { name: 'banner.webp', data: webp },
        { name: 'invoice.html', data: html },
        { name: 'invoice.xml', data: invoiceXml(141571) },
        { name: 'invoice.pdf', data: pdf },
      ],
      'hd-0101234564-C26TAB-141571.zip',
    );
    const portalSource = await archiveSource(workerRuntime, orgA, portalZipId);
    const portalOpened = await expandArchive({ runtime: workerRuntime, store, extract }, orgA, portalSource!);
    expect(portalOpened.fileIds).toHaveLength(2);
    const [portalBatch] = await batch([portalZipId]);
    expect(portalBatch?.entries?.map((e) => [e.name, e.outcome, e.reason])).toEqual([
      ['logo.png', 'rejected', 'unsupported_type'],
      ['qr.jpg', 'rejected', 'unsupported_type'],
      ['banner.webp', 'rejected', 'unsupported_type'],
      ['invoice.html', 'rejected', 'unsupported_type'],
      ['invoice.xml', 'stored', null],
      ['invoice.pdf', 'stored', null],
    ]);

    // 2. Ordinary bulk photo ZIP and mixed flat ZIP: every legitimate image and XML is still filed.
    const photoZipId = await uploadZip(
      [
        { name: 'receipt-1.png', data: Uint8Array.from([...png, 1]) },
        { name: 'receipt-2.jpg', data: Uint8Array.from([...jpg, 2]) },
        { name: 'receipt-3.webp', data: Uint8Array.from([...webp, 3]) },
        { name: 'hd-mixed.xml', data: invoiceXml(141572) },
      ],
      'anh-hoa-don.zip',
    );
    const photoSource = await archiveSource(workerRuntime, orgA, photoZipId);
    const photoOpened = await expandArchive({ runtime: workerRuntime, store, extract }, orgA, photoSource!);
    expect(photoOpened.fileIds).toHaveLength(4);
    const [photoBatch] = await batch([photoZipId]);
    expect(photoBatch?.entries?.every((e) => e.outcome === 'stored')).toBe(true);

    // 3. Standalone portal invoice ZIP holding only an image behaves as today (image is filed).
    const singleImgZipId = await uploadZip([{ name: 'only.png', data: Uint8Array.from([...png, 4]) }], 'hd-0101234564-C26TAB-141573.zip');
    const singleImgSource = await archiveSource(workerRuntime, orgA, singleImgZipId);
    const singleImgOpened = await expandArchive({ runtime: workerRuntime, store, extract }, orgA, singleImgSource!);
    expect(singleImgOpened.fileIds).toHaveLength(1);

    // 4. `.zip`-named folder entries (matching the flattened shape expected from #13830) packed in a real outer ZIP
    // and opened through apps/extract/src/zip.ts in an emailed archive: side HTML and images appearing before the XML
    // are rejected and do not consume MAX_EMAIL_ARCHIVE_DOCUMENTS; a photo-only `.zip`-named folder keeps its image
    // when slots remain.
    const innerZipEntries: ZipEntrySpec[] = Array.from({ length: MAX_EMAIL_ARCHIVE_DOCUMENTS }, (_, i) => {
      const prefix = `hd-0101234564-C26TAB-${141600 + i}.zip`;
      return [
        { name: `${prefix}/invoice.html`, data: html },
        { name: `${prefix}/img/logo.png`, data: Uint8Array.from([...png, 10 + i]) },
        { name: `${prefix}/invoice.xml`, data: invoiceXml(141600 + i) },
      ];
    }).flat();
    innerZipEntries.push({ name: 'photos.zip/receipt-inner.jpg', data: Uint8Array.from([...jpg, 99]) });

    const token = await admin(async (c) => (await c.query<{ t: string }>('SELECT inbound_token AS t FROM ludy_kernel.tenant WHERE org_id = $1', [orgA])).rows[0]?.t);
    const emailOuterBytes = buildZip(innerZipEntries);
    const mime = [
      'From: Nha cung cap <hoadon@vendor.example>',
      `To: ${token}@in.test`,
      'Subject: Hoa don cong thue ZIP long nhau',
      'Message-ID: <zip-14157@vendor.example>',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="b14157"',
      '',
      '--b14157',
      'Content-Type: application/zip; name="email-portal-bundle.zip"',
      'Content-Disposition: attachment; filename="email-portal-bundle.zip"',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(emailOuterBytes).toString('base64').replace(/.{76}/g, '$&\r\n'),
      '--b14157--',
      '',
    ].join('\r\n');
    const raw = new TextEncoder().encode(mime);
    const blobId = newInboundBlobId();
    await store.put(inboundKey(blobId), raw);
    const received = await processInboundEmail(
      { runtime: workerRuntime, store, domain: 'in.test', extract },
      { blobId, sha256: sha256Hex(raw), sizeBytes: raw.byteLength, recipient: `${token}@in.test` },
    );
    if (!('fileIds' in received)) throw new Error('the message was not filed');
    const emailOuterId = received.fileIds[0] as string;
    const emailSource = await archiveSource(workerRuntime, orgA, emailOuterId);
    const emailOpened = await expandArchive({ runtime: workerRuntime, store, extract }, orgA, emailSource!);
    expect(emailOpened.fileIds).toHaveLength(MAX_EMAIL_ARCHIVE_DOCUMENTS);
    const [emailBatch] = await batch([emailOuterId]);
    expect(emailBatch?.entries?.filter((e) => e.name.endsWith('/invoice.xml') && e.outcome === 'stored')).toHaveLength(MAX_EMAIL_ARCHIVE_DOCUMENTS);
    expect(emailBatch?.entries?.filter((e) => e.name.endsWith('/invoice.html') && e.outcome === 'rejected' && e.reason === 'unsupported_type')).toHaveLength(MAX_EMAIL_ARCHIVE_DOCUMENTS);
    expect(emailBatch?.entries?.filter((e) => e.name.endsWith('/img/logo.png') && e.outcome === 'rejected' && e.reason === 'unsupported_type')).toHaveLength(MAX_EMAIL_ARCHIVE_DOCUMENTS);
    // All 20 email slots went to the XML invoices, so the photo-only inner ZIP entry hits email_limit rather than
    // being dropped as a side image.
    expect(emailBatch?.entries?.find((e) => e.name === 'photos.zip/receipt-inner.jpg')).toMatchObject({ outcome: 'rejected', reason: 'email_limit' });

    // 5. Same real outer ZIP structure plus a mixed non-portal `.zip`-named folder (XML + receipt photo) in a
    // non-email upload keeps both photos.zip/receipt-inner.jpg and mixed-folder.zip/receipt-mixed.jpg while dropping
    // portal side HTML/images.
    const uploadOuterId = await uploadZip(
      [
        ...innerZipEntries,
        { name: 'mixed-folder.zip/hd-mixed-inner.xml', data: invoiceXml(141700) },
        { name: 'mixed-folder.zip/receipt-mixed.jpg', data: Uint8Array.from([...jpg, 98]) },
      ],
      'thang-10-nested.zip',
    );
    const uploadSource = await archiveSource(workerRuntime, orgA, uploadOuterId);
    const uploadOpened = await expandArchive({ runtime: workerRuntime, store, extract }, orgA, uploadSource!);
    expect(uploadOpened.fileIds).toHaveLength(MAX_EMAIL_ARCHIVE_DOCUMENTS + 3);
    const [uploadBatch] = await batch([uploadOuterId]);
    expect(uploadBatch?.entries?.find((e) => e.name === 'photos.zip/receipt-inner.jpg')).toMatchObject({ outcome: 'stored', reason: null });
    expect(uploadBatch?.entries?.find((e) => e.name === 'mixed-folder.zip/hd-mixed-inner.xml')).toMatchObject({ outcome: 'stored', reason: null });
    expect(uploadBatch?.entries?.find((e) => e.name === 'mixed-folder.zip/receipt-mixed.jpg')).toMatchObject({ outcome: 'stored', reason: null });
    expect(uploadBatch?.entries?.filter((e) => e.name.endsWith('/invoice.html') && e.outcome === 'rejected' && e.reason === 'unsupported_type')).toHaveLength(MAX_EMAIL_ARCHIVE_DOCUMENTS);
    expect(uploadBatch?.entries?.filter((e) => e.name.endsWith('/img/logo.png') && e.outcome === 'rejected' && e.reason === 'unsupported_type')).toHaveLength(MAX_EMAIL_ARCHIVE_DOCUMENTS);

    // 6. Real nested ZIP file entries vs `.zip`-named folder entries through apps/extract/src/zip.ts: actual nested
    // archives (by extension or content signature) are still rejected as nested_archive without unpacking, while a
    // `.zip`-named folder entry keeps only its invoice XML and drops side HTML/images.
    const realInnerZip = buildZip([
      { name: 'invoice.html', data: html },
      { name: 'img/logo.png', data: png },
      { name: 'invoice.xml', data: invoiceXml(141800) },
    ]);
    const nestedVsFolderId = await uploadZip(
      [
        { name: 'hd-0101234564-C26TAB-141800.zip', data: realInnerZip },
        { name: 'disguised-bundle.xml', data: realInnerZip, method: 'store' },
        { name: 'hd-0101234564-C26TAB-141801.zip/invoice.html', data: html },
        { name: 'hd-0101234564-C26TAB-141801.zip/img/logo.png', data: Uint8Array.from([...png, 99]) },
        { name: 'hd-0101234564-C26TAB-141801.zip/invoice.xml', data: invoiceXml(141801) },
      ],
      'nested-vs-folder.zip',
    );
    const nestedVsFolderSource = await archiveSource(workerRuntime, orgA, nestedVsFolderId);
    const nestedVsFolderOpened = await expandArchive({ runtime: workerRuntime, store, extract }, orgA, nestedVsFolderSource!);
    expect(nestedVsFolderOpened.fileIds).toHaveLength(1);
    const [nestedVsFolderBatch] = await batch([nestedVsFolderId]);
    expect(nestedVsFolderBatch?.entries?.map((e) => [e.name, e.outcome, e.reason])).toEqual([
      ['hd-0101234564-C26TAB-141800.zip', 'rejected', 'nested_archive'],
      ['disguised-bundle.xml', 'rejected', 'nested_archive'],
      ['hd-0101234564-C26TAB-141801.zip/invoice.html', 'rejected', 'unsupported_type'],
      ['hd-0101234564-C26TAB-141801.zip/img/logo.png', 'rejected', 'unsupported_type'],
      ['hd-0101234564-C26TAB-141801.zip/invoice.xml', 'stored', null],
    ]);
  });
});
