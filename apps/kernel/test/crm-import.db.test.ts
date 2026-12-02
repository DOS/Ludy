// SPDX-License-Identifier: AGPL-3.0-only
// Contact import on PostgreSQL 17 (CRM slice 1, step K5, #2229): rows staged and classified without writing a party, the
// duplicate rules (tax code, then email, then phone key, inside the file too, a row naming two parties a conflict), the
// commit creating exactly the new rows once, filling only empty fields on request, the parties judged again at commit,
// staged rows deleted on commit, cancel and after 7 days, nothing but counts in the audit row, and who may run it. Set
// LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { ImportBatch, ImportCommitted, ImportPreview, ImportRowInput } from '@ludy/kernel-contract';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { Runtime } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

// A row as the browser posts it: only what the test names, the rest empty.
const row = (over: Partial<ImportRowInput> = {}): ImportRowInput => ({ kind: null, name: 'Nguyễn Văn An', taxCode: null, email: null, phone: null, address: null, ...over });

suite('contact import on PostgreSQL (CRM K5, #2229)', () => {
  const dbName = `ludy_test_crm_import_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@import.test`, name: null });

  async function org() {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const lan = await person('lan');
    const huy = await person('huy');
    const viewer = await person('viewer');
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')", [orgId, lan, huy, viewer]));
    const exec = <T>(user: string, name: string, input: unknown) => rt.execute<T>(name, input, { actor: asUser(user), orgId });
    const query = <T>(user: string, name: string, input: unknown) => rt.query<T>(name, input, { actor: asUser(user), orgId });
    const stage = (user: string, rows: ImportRowInput[], filename = 'lien-he.csv') => exec<ImportPreview>(user, 'crm.import.stage', { filename, rows });
    const commit = (user: string, batchId: string, onDuplicate: 'skip' | 'fill_empty' = 'skip', createCompanies = false) => exec<ImportCommitted>(user, 'crm.import.commit', { batchId, onDuplicate, createCompanies });
    // The person's company by name, for the parties of the org that have one.
    const companies = () =>
      admin((c) =>
        c
          .query<{ name: string; company: string }>('SELECT p.name, k.name AS company FROM ludy_kernel.party p JOIN ludy_kernel.party k ON k.org_id = p.org_id AND k.id = p.company_id WHERE p.org_id = $1 ORDER BY p.name', [orgId])
          .then((r) => r.rows),
      );
    const party = (fields: { name: string; tax_code?: string; email?: string; phone?: string; address?: string; source_trust?: 'external' | 'user' | 'system' }) =>
      admin((c) =>
        c
          .query<{ id: string }>('INSERT INTO ludy_kernel.party (org_id, name, tax_code, email, phone, address, source_trust) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id', [orgId, fields.name, fields.tax_code ?? null, fields.email ?? null, fields.phone ?? null, fields.address ?? null, fields.source_trust ?? 'user'])
          .then((r) => r.rows[0]!.id),
      );
    const parties = () => admin((c) => c.query<{ name: string; kind: string; tax_code: string | null; email: string | null; phone: string | null; source_trust: string }>('SELECT name, kind, tax_code, email, phone, source_trust FROM ludy_kernel.party WHERE org_id = $1 ORDER BY name', [orgId]).then((r) => r.rows));
    const stagedRows = (batchId: string) => admin((c) => c.query('SELECT 1 FROM ludy_crm.import_row WHERE org_id = $1 AND batch_id = $2', [orgId, batchId]).then((r) => r.rowCount ?? 0));
    return { orgId, owner, lan, huy, viewer, exec, query, stage, commit, party, parties, stagedRows, companies };
  }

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
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...crmCommands], queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries] });
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('stages and classifies rows without writing a party', async () => {
    const o = await org();
    await o.party({ name: 'Công ty Cũ', tax_code: '0123456780', email: 'cu@khach.test', phone: '0912 345 678' });
    const staged = await o.stage(o.lan, [
      row({ name: 'Mới Một', email: 'moi1@khach.test' }),
      row({ name: 'Trùng MST', taxCode: '0123456780' }),
      row({ name: 'Trùng email', email: 'CU@khach.test' }),
      row({ name: 'Trùng điện thoại', phone: '+84 912 345 678' }),
      row({ name: 'Mới Một lần nữa', email: 'moi1@khach.test' }),
      row({ name: '' }),
      row({ name: 'Email hỏng', email: 'không phải email' }),
      row({ name: 'MST hỏng', taxCode: '12' }),
      row({ name: 'Hai bên', taxCode: '0123456780', email: 'khac@khach.test' }),
    ]);
    expect(staged.batch).toMatchObject({ status: 'staged', filename: 'lien-he.csv', totalRows: 9, newRows: 1, duplicateRows: 5, conflictRows: 0, invalidRows: 3 });
    const byRow = new Map(staged.rows.map((r) => [r.rowNo, r]));
    expect(byRow.get(1)).toMatchObject({ outcome: 'new', reason: null, kind: 'person' });
    expect(byRow.get(2)).toMatchObject({ outcome: 'duplicate', reason: 'DUPLICATE_TAX_CODE', match: { name: 'Công ty Cũ' } });
    expect(byRow.get(3)).toMatchObject({ outcome: 'duplicate', reason: 'DUPLICATE_EMAIL', match: { name: 'Công ty Cũ' } });
    expect(byRow.get(4)).toMatchObject({ outcome: 'duplicate', reason: 'DUPLICATE_PHONE', match: { name: 'Công ty Cũ' } });
    expect(byRow.get(5)).toMatchObject({ outcome: 'duplicate', reason: 'DUPLICATE_IN_FILE', match: null });
    expect(byRow.get(6)).toMatchObject({ outcome: 'invalid', reason: 'INVALID_NAME' });
    expect(byRow.get(7)).toMatchObject({ outcome: 'invalid', reason: 'INVALID_EMAIL' });
    expect(byRow.get(8)).toMatchObject({ outcome: 'invalid', reason: 'INVALID_TAX_CODE' });
    // Its tax code names one party and its email none: a duplicate of that party, by the tax code.
    expect(byRow.get(9)).toMatchObject({ outcome: 'duplicate', reason: 'DUPLICATE_TAX_CODE', match: { name: 'Công ty Cũ' } });
    // Nothing reached party.
    expect((await o.parties()).map((p) => p.name)).toEqual(['Công ty Cũ']);
    // The preview pages in file order and filters by outcome.
    const first = await o.query<ImportPreview>(o.lan, 'crm.import.preview', { batchId: staged.batch.id, limit: 4 });
    expect(first.rows.map((r) => r.rowNo)).toEqual([1, 2, 3, 4]);
    expect(first.more).toBe(true);
    const rest = await o.query<ImportPreview>(o.lan, 'crm.import.preview', { batchId: staged.batch.id, after: 4 });
    expect(rest.rows.map((r) => r.rowNo)).toEqual([5, 6, 7, 8, 9]);
    expect(rest.more).toBe(false);
    expect((await o.query<ImportPreview>(o.lan, 'crm.import.preview', { batchId: staged.batch.id, outcome: 'invalid' })).rows.map((r) => r.rowNo)).toEqual([6, 7, 8]);
  });

  it('calls a row that names two parties a conflict, and skips it', async () => {
    const o = await org();
    await o.party({ name: 'Bên A', email: 'a@khach.test' });
    await o.party({ name: 'Bên B', phone: '0900 000 111' });
    const staged = await o.stage(o.owner, [row({ name: 'Hai bên', email: 'a@khach.test', phone: '0900000111' })]);
    expect(staged.rows[0]).toMatchObject({ outcome: 'conflict', reason: 'CONFLICT_PARTIES', match: null });
    const done = await o.commit(o.owner, staged.batch.id, 'fill_empty');
    expect(done.batch).toMatchObject({ status: 'committed', createdRows: 0, updatedRows: 0 });
    expect(done.skipped).toEqual([{ rowNo: 1, reason: 'CONFLICT_PARTIES' }]);
    expect((await o.parties()).map((p) => p.name)).toEqual(['Bên A', 'Bên B']);
  });

  it('commits exactly the new rows, once, as external parties, and deletes the staged rows', async () => {
    const o = await org();
    await o.party({ name: 'Sẵn có', email: 'san@khach.test' });
    const staged = await o.stage(o.lan, [
      row({ name: 'Công ty Mới', taxCode: '0123456780' }),
      row({ name: 'Trần Thị Bình', email: 'binh@khach.test', phone: '0900 111 111' }),
      row({ name: 'Trùng', email: 'san@khach.test' }),
      row({ name: 'Cá nhân rõ', kind: 'Cá nhân', taxCode: '0123456780' }),
      row({ name: 'Hỏng', email: 'x' }),
    ]);
    expect(staged.batch.newRows).toBe(2);
    const done = await o.commit(o.lan, staged.batch.id);
    expect(done.batch).toMatchObject({ status: 'committed', createdRows: 2, updatedRows: 0, onDuplicate: 'skip' });
    expect(done.skipped).toEqual([
      { rowNo: 3, reason: 'DUPLICATE_EMAIL' },
      { rowNo: 4, reason: 'DUPLICATE_IN_FILE' },
      { rowNo: 5, reason: 'INVALID_EMAIL' },
    ]);
    expect(await o.parties()).toEqual([
      { name: 'Công ty Mới', kind: 'organization', tax_code: '0123456780', email: null, phone: null, source_trust: 'external' },
      { name: 'Sẵn có', kind: 'organization', tax_code: null, email: 'san@khach.test', phone: null, source_trust: 'user' },
      { name: 'Trần Thị Bình', kind: 'person', tax_code: null, email: 'binh@khach.test', phone: '0900 111 111', source_trust: 'external' },
    ]);
    expect(await o.stagedRows(staged.batch.id)).toBe(0);
    // A second commit creates nothing and answers the first one's counts.
    const again = await o.commit(o.lan, staged.batch.id);
    expect(again.batch).toMatchObject({ status: 'committed', createdRows: 2 });
    expect((await o.parties()).length).toBe(3);
    // The timeline of a created party says where it came from.
    const timeline = await admin((c) => c.query<{ kind: string; summary: string }>("SELECT kind, summary FROM ludy_kernel.activity WHERE org_id = $1 AND kind = 'party.imported'", [o.orgId]));
    expect(timeline.rows).toHaveLength(2);
    // The preview of a decided batch has no rows.
    expect((await o.query<ImportPreview>(o.owner, 'crm.import.preview', { batchId: staged.batch.id })).rows).toEqual([]);
  });

  it('fills only empty fields of a duplicate when asked, and never overwrites a value', async () => {
    const o = await org();
    const id = await o.party({ name: 'Khách Cũ', email: 'cu@khach.test', phone: '0901 000 111' });
    const staged = await o.stage(o.owner, [row({ name: 'Tên Khác', email: 'cu@khach.test', phone: '0999 999 999', address: '12 Lê Lợi, Quận 1', taxCode: '0123456780' })]);
    expect(staged.rows[0]).toMatchObject({ outcome: 'duplicate', reason: 'DUPLICATE_EMAIL' });
    const done = await o.commit(o.owner, staged.batch.id, 'fill_empty');
    expect(done.batch).toMatchObject({ createdRows: 0, updatedRows: 1, onDuplicate: 'fill_empty' });
    const after = await admin((c) => c.query<{ name: string; email: string; phone: string; address: string; tax_code: string; version: number }>('SELECT name, email, phone, address, tax_code, version FROM ludy_kernel.party WHERE org_id = $1 AND id = $2', [o.orgId, id]));
    // The tax code is never filled: the party was matched by its email, which does not say that code is its own.
    expect(after.rows[0]).toMatchObject({ name: 'Khách Cũ', email: 'cu@khach.test', phone: '0901 000 111', address: '12 Lê Lợi, Quận 1', tax_code: null, version: 2 });
    // The audit row lists the field names filled per party, never a value.
    const audit = await admin((c) => c.query<{ detail: { filled: { partyId: string; fields: string[] }[] } }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'crm.import.commit' AND outcome = 'ok'", [o.orgId]));
    expect(audit.rows[0]?.detail.filled).toEqual([{ partyId: id, fields: ['address'] }]);
    expect(JSON.stringify(audit.rows)).not.toContain('Lê Lợi');
    // With skip, the same row changes nothing.
    const other = await o.party({ name: 'Khách Hai', email: 'hai@khach.test' });
    const second = await o.stage(o.owner, [row({ name: 'Khách Hai', email: 'hai@khach.test', address: 'Hà Nội' })]);
    const skipped = await o.commit(o.owner, second.batch.id, 'skip');
    expect(skipped.batch).toMatchObject({ updatedRows: 0 });
    expect((await admin((c) => c.query<{ address: string | null }>('SELECT address FROM ludy_kernel.party WHERE org_id = $1 AND id = $2', [o.orgId, other]))).rows[0]!.address).toBeNull();
  });

  it('lowers the trust of a party that fill_empty changes to external, and leaves the others as they are', async () => {
    const o = await org();
    const verified = await o.party({ name: 'Đã Kiểm', email: 'daky@khach.test', source_trust: 'system' });
    const typed = await o.party({ name: 'Tự Nhập', email: 'tunhap@khach.test', source_trust: 'user' });
    const full = await o.party({ name: 'Đủ Cả', email: 'du@khach.test', phone: '0900 000 333', address: 'Hà Nội', source_trust: 'system' });
    const staged = await o.stage(o.owner, [
      row({ name: 'Đã Kiểm', email: 'daky@khach.test', address: '1 Lê Lợi' }),
      row({ name: 'Tự Nhập', email: 'tunhap@khach.test', phone: '0900 000 444' }),
      // Nothing empty to fill: the party is left as it was.
      row({ name: 'Đủ Cả', email: 'du@khach.test', phone: '0900 555 555', address: 'Đà Nẵng' }),
      row({ name: 'Mới Hẳn', email: 'moi@khach.test' }),
    ]);
    const done = await o.commit(o.owner, staged.batch.id, 'fill_empty');
    expect(done.batch).toMatchObject({ createdRows: 1, updatedRows: 2 });
    const trust = await admin((c) => c.query<{ id: string; name: string; source_trust: string; version: number }>('SELECT id, name, source_trust, version FROM ludy_kernel.party WHERE org_id = $1', [o.orgId]));
    const by = new Map(trust.rows.map((r) => [r.name, r]));
    expect(by.get('Đã Kiểm')).toMatchObject({ id: verified, source_trust: 'external' });
    expect(by.get('Tự Nhập')).toMatchObject({ id: typed, source_trust: 'external' });
    // Untouched: its trust and version stay.
    expect(by.get('Đủ Cả')).toMatchObject({ id: full, source_trust: 'system', version: 1 });
    // A party the import creates is external.
    expect(by.get('Mới Hẳn')).toMatchObject({ source_trust: 'external' });
  });

  it('never gives a duplicate a tax code, email or phone that a row created in the same commit holds', async () => {
    const o = await org();
    const id = await o.party({ name: 'Khách Cũ', email: 'cu@khach.test' });
    const staged = await o.stage(o.owner, [
      row({ name: 'Công ty Mới', taxCode: '0123456780', email: 'moi@khach.test', phone: '0900 111 111' }),
      row({ name: 'Khách Cũ Lại', email: 'cu@khach.test', taxCode: '0123456780' }),
      row({ name: 'Khách Cũ Nữa', email: 'cu@khach.test', phone: '0900 111 111' }),
    ]);
    const done = await o.commit(o.owner, staged.batch.id, 'fill_empty');
    // The new row is made; the old party takes nothing the new one holds, and the commit does not fail on the tax code.
    expect(done.batch).toMatchObject({ status: 'committed', createdRows: 1 });
    const after = await admin((c) => c.query<{ tax_code: string | null; phone: string | null }>('SELECT tax_code, phone FROM ludy_kernel.party WHERE org_id = $1 AND id = $2', [o.orgId, id]));
    expect(after.rows[0]).toEqual({ tax_code: null, phone: null });
  });

  it('counts a later row against the keys of an earlier row that matched an existing party', async () => {
    const o = await org();
    await o.party({ name: 'Khách Cũ', email: 'cu@khach.test' });
    const staged = await o.stage(o.owner, [
      // Matches the old party by email and brings a phone the party does not have.
      row({ name: 'Khách Cũ', email: 'cu@khach.test', phone: '0900 000 777' }),
      // The same phone later in the file: a duplicate of that earlier row, not a new contact.
      row({ name: 'Người Khác', phone: '0900 000 777' }),
    ]);
    expect(staged.rows.map((r) => [r.rowNo, r.outcome, r.reason])).toEqual([[1, 'duplicate', 'DUPLICATE_EMAIL'], [2, 'duplicate', 'DUPLICATE_IN_FILE']]);
  });

  it('never fills one phone or email into two parties in one commit', async () => {
    const o = await org();
    await o.party({ name: 'Bên Một', email: 'mot@khach.test' });
    await o.party({ name: 'Bên Hai', email: 'hai@khach.test' });
    const staged = await o.stage(o.owner, [
      row({ name: 'Bên Một', email: 'mot@khach.test', phone: '0900 000 888' }),
      // Matches the second party by email and carries the phone the first one is about to get.
      row({ name: 'Bên Hai', email: 'hai@khach.test', phone: '0900 000 888' }),
    ]);
    expect(staged.rows.map((r) => r.outcome)).toEqual(['duplicate', 'duplicate']);
    const done = await o.commit(o.owner, staged.batch.id, 'fill_empty');
    expect(done.batch).toMatchObject({ updatedRows: 1 });
    const holders = await admin((c) => c.query("SELECT name FROM ludy_kernel.party WHERE org_id = $1 AND phone = '0900 000 888'", [o.orgId]));
    expect(holders.rows).toHaveLength(1);
  });

  it('serializes commits of one org: two batches carrying one contact make one party', async () => {
    const o = await org();
    const a = await o.stage(o.lan, [row({ name: 'Chung Một', email: 'chung@khach.test' })]);
    const b = await o.stage(o.huy, [row({ name: 'Chung Hai', email: 'chung@khach.test' })]);
    const [ra, rb] = await Promise.all([o.commit(o.lan, a.batch.id), o.commit(o.huy, b.batch.id)]);
    expect(ra.batch.createdRows + rb.batch.createdRows).toBe(1);
    expect((await o.parties()).filter((p) => p.email === 'chung@khach.test')).toHaveLength(1);
  });

  it('recounts a staged batch after the erasure removes some of its rows', async () => {
    const o = await org();
    const staged = await o.stage(o.lan, [row({ name: 'Một', email: 'mot2@khach.test' }), row({ name: 'Hai', email: 'hai2@khach.test' })]);
    expect(staged.batch).toMatchObject({ totalRows: 2, newRows: 2 });
    const mfa = { type: 'user' as const, userId: o.owner, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) };
    await rt.execute('kernel.personal_data.erase', { value: 'mot2@khach.test' }, { actor: mfa, orgId: o.orgId, idempotencyKey: randomUUID() });
    const after = await o.query<ImportPreview>(o.lan, 'crm.import.preview', { batchId: staged.batch.id });
    expect(after.batch).toMatchObject({ totalRows: 1, newRows: 1 });
    expect(after.rows).toHaveLength(1);
  });

  it('keeps one open batch per person: staging again cancels the earlier one and deletes its rows', async () => {
    const o = await org();
    const first = await o.stage(o.lan, [row({ name: 'Lô Một' })]);
    const other = await o.stage(o.huy, [row({ name: 'Lô Của Huy' })]);
    const second = await o.stage(o.lan, [row({ name: 'Lô Hai' })]);
    expect(await o.stagedRows(first.batch.id)).toBe(0);
    await expect(o.commit(o.lan, first.batch.id)).rejects.toMatchObject({ code: 'IMPORT_NOT_STAGED', status: 409 });
    const status = await admin((c) => c.query<{ id: string; status: string }>('SELECT id, status FROM ludy_crm.import_batch WHERE org_id = $1', [o.orgId]));
    expect(new Map(status.rows.map((r) => [r.id, r.status]))).toEqual(new Map([[first.batch.id, 'cancelled'], [other.batch.id, 'staged'], [second.batch.id, 'staged']]));
    expect(await o.stagedRows(other.batch.id)).toBe(1);
    // Two stagings at once by one person leave one open batch.
    await Promise.all([o.stage(o.owner, [row({ name: 'A' })]), o.stage(o.owner, [row({ name: 'B' })])]);
    const open = await admin((c) => c.query("SELECT 1 FROM ludy_crm.import_batch WHERE org_id = $1 AND created_by = $2 AND status = 'staged'", [o.orgId, o.owner]));
    expect(open.rowCount).toBe(1);
  });

  it('lets the tenant role update an import batch only in its status, filename, choice, counts and decision time, and a staged row never', async () => {
    const o = await org();
    const grants = await admin((c) =>
      c.query<{ table_name: string; column_name: string }>("SELECT table_name, column_name FROM information_schema.column_privileges WHERE grantee = 'ludy_tenant' AND privilege_type = 'UPDATE' AND table_schema = 'ludy_crm' AND table_name IN ('import_batch', 'import_row') ORDER BY 1, 2"),
    );
    expect(grants.rows.filter((g) => g.table_name === 'import_row')).toEqual([]);
    expect(grants.rows.map((g) => g.column_name)).toEqual(['conflict_rows', 'created_companies', 'created_rows', 'decided_at', 'duplicate_rows', 'filename', 'invalid_rows', 'linked_rows', 'new_companies', 'new_rows', 'on_duplicate', 'status', 'total_rows', 'updated_rows']);
    expect(o.orgId).toBeTruthy();
  });

  it('judges the rows again at commit: a party made since the preview turns a new row into a skipped duplicate', async () => {
    const o = await org();
    const staged = await o.stage(o.owner, [row({ name: 'Vừa Có', taxCode: '0123456780' }), row({ name: 'Chưa Có', email: 'chua@khach.test' })]);
    expect(staged.batch.newRows).toBe(2);
    await o.party({ name: 'Người Khác Tạo', tax_code: '0123456780' });
    const done = await o.commit(o.owner, staged.batch.id);
    expect(done.batch).toMatchObject({ createdRows: 1 });
    expect(done.skipped).toEqual([{ rowNo: 1, reason: 'DUPLICATE_TAX_CODE' }]);
    expect((await o.parties()).map((p) => p.name)).toEqual(['Chưa Có', 'Người Khác Tạo']);
  });

  it('deletes the rows on cancel, and refuses a commit after it', async () => {
    const o = await org();
    const staged = await o.stage(o.lan, [row()]);
    await expect(o.exec(o.huy, 'crm.import.cancel', { batchId: staged.batch.id })).rejects.toMatchObject({ code: 'IMPORT_FORBIDDEN', status: 403 });
    const cancelled = await o.exec<ImportBatch>(o.lan, 'crm.import.cancel', { batchId: staged.batch.id });
    expect(cancelled).toMatchObject({ status: 'cancelled' });
    expect(await o.stagedRows(staged.batch.id)).toBe(0);
    await expect(o.commit(o.lan, staged.batch.id)).rejects.toMatchObject({ code: 'IMPORT_NOT_STAGED', status: 409 });
    expect((await o.exec<ImportBatch>(o.lan, 'crm.import.cancel', { batchId: staged.batch.id })).status).toBe('cancelled');
    expect(await o.parties()).toEqual([]);
  });

  it('refuses and deletes a batch staged more than 7 days ago', async () => {
    const o = await org();
    const old = await o.stage(o.lan, [row({ name: 'Cũ' })]);
    await admin((c) => c.query("UPDATE ludy_crm.import_batch SET created_at = now() - interval '8 days' WHERE org_id = $1 AND id = $2", [o.orgId, old.batch.id]));
    // The preview already calls it expired, though no command has run yet.
    expect((await o.query<ImportPreview>(o.lan, 'crm.import.preview', { batchId: old.batch.id })).batch.status).toBe('expired');
    // A commit answers that it expired, makes nothing, and its rows are gone for good.
    expect((await o.commit(o.lan, old.batch.id)).batch).toMatchObject({ status: 'expired', createdRows: 0 });
    expect(await o.stagedRows(old.batch.id)).toBe(0);
    expect((await o.query<ImportPreview>(o.lan, 'crm.import.preview', { batchId: old.batch.id })).batch).toMatchObject({ status: 'expired' });
    // Another batch staged long ago loses its rows when any import command runs in the org.
    const forgotten = await o.stage(o.huy, [row({ name: 'Quên' })]);
    await admin((c) => c.query("UPDATE ludy_crm.import_batch SET created_at = now() - interval '9 days' WHERE org_id = $1 AND id = $2", [o.orgId, forgotten.batch.id]));
    await o.stage(o.owner, [row({ name: 'Mới' })]);
    expect(await o.stagedRows(forgotten.batch.id)).toBe(0);
    expect(await o.parties()).toEqual([]);
  });

  it('takes 2,000 rows and no more, and keeps the audit row to counts', async () => {
    const o = await org();
    const rows = Array.from({ length: 2000 }, (_, i) => row({ name: `Liên hệ bí mật ${i}`, email: `bimat${i}@khach.test` }));
    const staged = await o.stage(o.owner, rows);
    expect(staged.batch).toMatchObject({ totalRows: 2000, newRows: 2000 });
    expect(await o.stagedRows(staged.batch.id)).toBe(2000);
    expect((await o.parties()).length).toBe(0);
    await expect(o.stage(o.owner, [...rows, row()])).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(o.stage(o.owner, [])).rejects.toMatchObject({ code: 'VALIDATION' });
    const done = await o.commit(o.owner, staged.batch.id);
    expect(done.batch).toMatchObject({ createdRows: 2000 });
    expect((await o.parties()).length).toBe(2000);
    const audit = await admin((c) => c.query("SELECT command, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command LIKE 'crm.import.%' AND outcome = 'ok'", [o.orgId]));
    const text = JSON.stringify(audit.rows);
    expect(audit.rows.map((r) => r.command).sort()).toEqual(['crm.import.commit', 'crm.import.stage']);
    expect(text).not.toContain('bí mật');
    expect(text).not.toContain('bimat');
  }, 60_000);

  it('lets owners, admins and members import, viewers only read, and no system actor run it', async () => {
    const o = await org();
    await expect(o.stage(o.viewer, [row()])).rejects.toMatchObject({ status: 403 });
    const staged = await o.stage(o.lan, [row()]);
    await expect(o.commit(o.viewer, staged.batch.id)).rejects.toMatchObject({ status: 403 });
    // The rows are personal data from a person's file: the person who staged them, an owner or an admin read them, no one else.
    await expect(o.query(o.viewer, 'crm.import.preview', { batchId: staged.batch.id })).rejects.toMatchObject({ code: 'IMPORT_FORBIDDEN', status: 403 });
    await expect(o.query(o.huy, 'crm.import.preview', { batchId: staged.batch.id })).rejects.toMatchObject({ code: 'IMPORT_FORBIDDEN', status: 403 });
    expect((await o.query<ImportPreview>(o.lan, 'crm.import.preview', { batchId: staged.batch.id })).rows).toHaveLength(1);
    expect((await o.query<ImportPreview>(o.owner, 'crm.import.preview', { batchId: staged.batch.id })).rows).toHaveLength(1);
    // The org's owner may decide a member's batch.
    expect((await o.commit(o.owner, staged.batch.id)).batch.createdRows).toBe(1);
    await expect(rt.execute('crm.import.stage', { filename: 'x.csv', rows: [row()] }, { actor: { type: 'system', component: 'test' }, orgId: o.orgId })).rejects.toBeDefined();
  });

  it('lets the personal-data erasure delete the staged rows that name the person, and no others', async () => {
    const o = await org();
    const staged = await o.stage(o.lan, [row({ name: 'Cần Xóa', email: 'xoa@khach.test', phone: '0900 000 222' }), row({ name: 'Giữ Lại', email: 'giu@khach.test' })]);
    const mfa = { type: 'user' as const, userId: o.owner, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) };
    const erased = await rt.execute<{ erased: { column: string; rows: number }[] }>('kernel.personal_data.erase', { value: 'XOA@khach.test' }, { actor: mfa, orgId: o.orgId, idempotencyKey: randomUUID() });
    expect(erased.erased.find((e) => e.column === 'ludy_crm.import_row.email')).toMatchObject({ rows: 1 });
    expect(await o.stagedRows(staged.batch.id)).toBe(1);
    const left = await o.query<ImportPreview>(o.lan, 'crm.import.preview', { batchId: staged.batch.id });
    expect(left.rows.map((r) => r.name)).toEqual(['Giữ Lại']);
  });

  // The Công ty column (#2438, PR 2): a person's row names the company they work at.
  describe('the company of a person in the file', () => {
    const person = (name: string) => row({ name, kind: 'person' });

    it('reads the cell by tax code or folded name, and says what a name the org lacks, an unknown tax code and two alike came to, writing no party', async () => {
      const o = await org();
      await o.party({ name: 'Công ty TNHH Á Châu', tax_code: '0123456780' });
      await o.party({ name: 'Hai Bạn' });
      await o.party({ name: 'HAI BẠN' });
      const before = (await o.parties()).length;
      const staged = await o.stage(o.lan, [
        { ...person('An'), company: '0123456780' },
        { ...person('Bình'), company: 'cong ty tnhh a chau' },
        { ...person('Cường'), company: 'Công ty Mới Toanh' },
        { ...person('Dũng'), company: '0999999991' },
        { ...person('Em'), company: 'Hai Bạn' },
        { ...row({ name: 'Công ty Khác', kind: 'organization' }), company: 'Công ty Mới Toanh' },
        { ...person('Giang'), company: '   ' },
        { ...person('Hà'), company: 'Công ty Mới Toanh' },
        { ...person('Khánh'), company: '***' },
      ]);
      const company = (n: number) => staged.rows.find((r) => r.rowNo === n)?.company;
      expect(company(1)).toMatchObject({ state: 'matched', match: { name: 'Công ty TNHH Á Châu' } });
      expect(company(2)).toMatchObject({ state: 'matched', match: { name: 'Công ty TNHH Á Châu' } });
      expect(company(3)).toMatchObject({ state: 'new', match: null });
      expect(company(4)).toMatchObject({ state: 'unknown_tax_code', match: null });
      expect(company(5)).toMatchObject({ state: 'ambiguous', match: null });
      // A company has no company; an empty cell is none; two rows naming one new company count it once.
      expect(company(6)).toMatchObject({ state: 'none' });
      expect(company(7)).toBeNull();
      expect(company(8)).toMatchObject({ state: 'new' });
      expect(company(9)).toMatchObject({ state: 'none' });
      expect(staged.batch.newCompanies).toBe(1);
      expect((await o.parties()).length).toBe(before);
    });

    it('links the matched company on commit, makes none unless told to, and makes one company for a name two rows share', async () => {
      const o = await org();
      await o.party({ name: 'Công ty TNHH Á Châu', tax_code: '0123456780' });
      const rows = [{ ...person('An'), company: '0123456780' }, { ...person('Cường'), company: 'Công ty Mới Toanh' }, { ...person('Hà'), company: 'công ty mới toanh' }];
      const plain = await o.stage(o.lan, rows);
      const withoutOption = await o.commit(o.lan, plain.batch.id);
      expect(withoutOption.batch).toMatchObject({ createdRows: 3, createdCompanies: 0, linkedRows: 1 });
      expect(await o.companies()).toEqual([{ name: 'An', company: 'Công ty TNHH Á Châu' }]);
      expect((await o.parties()).filter((p) => p.kind === 'organization').map((p) => p.name)).toEqual(['Công ty TNHH Á Châu']);
      // The same file in an org that has the people yet, told to make the companies.
      const p2 = await org();
      await p2.party({ name: 'Công ty TNHH Á Châu', tax_code: '0123456780' });
      const staged = await p2.stage(p2.lan, rows);
      expect(staged.batch.newCompanies).toBe(1);
      const done = await p2.commit(p2.lan, staged.batch.id, 'skip', true);
      expect(done.batch).toMatchObject({ createdRows: 3, createdCompanies: 1, linkedRows: 3 });
      expect(await p2.companies()).toEqual([
        { name: 'An', company: 'Công ty TNHH Á Châu' },
        { name: 'Cường', company: 'Công ty Mới Toanh' },
        { name: 'Hà', company: 'Công ty Mới Toanh' },
      ]);
      expect(await p2.parties()).toContainEqual({ name: 'Công ty Mới Toanh', kind: 'organization', tax_code: null, email: null, phone: null, source_trust: 'external' });
      // The audit row holds counts and the choice, never a company's name.
      const audit = await admin((c) => c.query<{ detail: Record<string, unknown> }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'crm.import.commit' ORDER BY id", [p2.orgId]));
      expect(audit.rows[0]?.detail).toMatchObject({ createCompanies: true, createdCompanies: 1, linked: 3 });
      expect(JSON.stringify(audit.rows[0]?.detail)).not.toContain('Mới Toanh');
    });

    it('fills the company of a duplicate only when asked, only from an existing company, and never over one it has or onto a company', async () => {
      const o = await org();
      await o.party({ name: 'Công ty Acme', tax_code: '0123456780' });
      const other = await o.party({ name: 'Công ty Khác' });
      const person = (name: string, email: string, company: string | null = null) =>
        admin((c) => c.query<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, kind, name, email, company_id) VALUES ($1, 'person', $2, $3, $4) RETURNING id", [o.orgId, name, email, company]).then((r) => r.rows[0]!.id));
      await person('Có sẵn trống', 'trong@khach.test');
      await person('Đã có công ty', 'co@khach.test', other);
      await person('Cần công ty mới', 'moi@khach.test');
      await o.party({ name: 'Một công ty', email: 'cty@khach.test' });
      const rows = [
        { ...row({ name: 'Có sẵn trống', kind: 'person', email: 'trong@khach.test' }), company: '0123456780' },
        { ...row({ name: 'Đã có công ty', kind: 'person', email: 'co@khach.test' }), company: '0123456780' },
        { ...row({ name: 'Cần công ty mới', kind: 'person', email: 'moi@khach.test' }), company: 'Công ty Chưa Có' },
        { ...row({ name: 'Một công ty', kind: 'person', email: 'cty@khach.test' }), company: '0123456780' },
      ];
      const skip = await o.stage(o.lan, rows);
      expect(skip.batch.duplicateRows).toBe(4);
      expect((await o.commit(o.lan, skip.batch.id, 'skip', true)).batch).toMatchObject({ linkedRows: 0, createdCompanies: 0 });
      const fill = await o.stage(o.lan, rows);
      const done = await o.commit(o.lan, fill.batch.id, 'fill_empty', true);
      expect(done.batch).toMatchObject({ updatedRows: 1, linkedRows: 1, createdCompanies: 0 });
      expect(await o.companies()).toEqual([
        { name: 'Có sẵn trống', company: 'Công ty Acme' },
        { name: 'Đã có công ty', company: 'Công ty Khác' },
      ]);
    });

    it('reads the companies again at commit: one merged since the preview is replaced by the one kept', async () => {
      const o = await org();
      const old = await o.party({ name: 'Công ty Cũ', tax_code: '0123456780' });
      const kept = await o.party({ name: 'Công ty Giữ Lại', tax_code: '0309876543' });
      const staged = await o.stage(o.lan, [{ ...person('An'), company: '0123456780' }, { ...person('Bình'), company: 'Công ty Cũ' }]);
      expect(staged.rows.map((r) => r.company?.state)).toEqual(['matched', 'matched']);
      await o.exec(o.owner, 'kernel.party.mark_duplicate', { partyId: old, keepId: kept });
      const done = await o.commit(o.lan, staged.batch.id);
      // The tax code and the name both still name the company, now the one kept.
      expect(done.batch).toMatchObject({ createdRows: 2, linkedRows: 2 });
      expect(await o.companies()).toEqual([
        { name: 'An', company: 'Công ty Giữ Lại' },
        { name: 'Bình', company: 'Công ty Giữ Lại' },
      ]);
    });

    it('links a person to a company the same file makes, wherever its row stands, and makes no second one', async () => {
      const o = await org();
      const rows = [
        { ...person('Sớm'), company: '0123456780' },
        { ...person('Muộn'), company: 'công ty abc' },
        row({ name: 'Công ty ABC', kind: 'organization', taxCode: '0123456780' }),
      ];
      const staged = await o.stage(o.lan, rows);
      expect(staged.rows.map((r) => r.company?.state ?? null)).toEqual(['in_file', 'in_file', null]);
      // The company is the file's own row: it is no company to make, and the box is not offered for it.
      expect(staged.batch.newCompanies).toBe(0);
      const done = await o.commit(o.lan, staged.batch.id);
      expect(done.batch).toMatchObject({ createdRows: 3, createdCompanies: 0, linkedRows: 2 });
      expect(await o.companies()).toEqual([
        { name: 'Muộn', company: 'Công ty ABC' },
        { name: 'Sớm', company: 'Công ty ABC' },
      ]);
      expect((await o.parties()).filter((p) => p.kind === 'organization')).toHaveLength(1);
    });

    it('answers a merged company by the one kept, by name as by tax code, and never a kept party that is no company', async () => {
      const o = await org();
      const old = await o.party({ name: 'Công ty ABC' });
      const kept = await o.party({ name: 'ABC Co., Ltd' });
      await o.exec(o.owner, 'kernel.party.mark_duplicate', { partyId: old, keepId: kept });
      const staged = await o.stage(o.lan, [{ ...person('An'), company: 'Công ty ABC' }]);
      expect(staged.rows[0]?.company).toMatchObject({ state: 'matched', match: { name: 'ABC Co., Ltd' } });
      expect(staged.batch.newCompanies).toBe(0);
      // A company with no one working at it may be merged into a person: that person is no company, so the name is not matched to it.
      const lone = await o.party({ name: 'Công ty Một Mình', tax_code: '0309876543' });
      const human = await admin((c) => c.query<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, kind, name) VALUES ($1, 'person', 'Chủ Công Ty') RETURNING id", [o.orgId]).then((r) => r.rows[0]!.id));
      await o.exec(o.owner, 'kernel.party.mark_duplicate', { partyId: lone, keepId: human });
      const second = await o.stage(o.lan, [{ ...person('Bình'), company: '0309876543' }, { ...person('Chi'), company: 'Công ty Một Mình' }]);
      expect(second.rows.map((r) => r.company?.state)).toEqual(['unknown_tax_code', 'new']);
    });

    it('never reads a number as a name, a placeholder as a company, or a cell that cannot be stored, and does not fail the whole file for one', async () => {
      const o = await org();
      const staged = await o.stage(o.lan, [
        { ...person('Một'), company: '301234567' },
        { ...person('Hai'), company: '012345678901' },
        { ...person('Ba'), company: 'N/A' },
        { ...person('Bốn'), company: 'Công ty \u0000 hỏng' },
        { ...person('Năm'), company: `Công ty ${'dài '.repeat(100)}` },
        { ...person('Sáu'), company: 'Công ty Hợp Lệ' },
      ]);
      expect(staged.rows.map((r) => r.company?.state)).toEqual(['unknown_tax_code', 'unknown_tax_code', 'none', 'none', 'none', 'new']);
      // Only the one usable name counts as a company to make.
      expect(staged.batch.newCompanies).toBe(1);
      const done = await o.commit(o.lan, staged.batch.id, 'skip', true);
      expect(done.batch).toMatchObject({ createdRows: 6, createdCompanies: 1, linkedRows: 1 });
      expect(await o.companies()).toEqual([{ name: 'Sáu', company: 'Công ty Hợp Lệ' }]);
    });

    it('stages a company cell on a row of a company or an invalid row without linking it, and keeps one org out of another', async () => {
      const a = await org();
      const b = await org();
      await b.party({ name: 'Công ty Của B', tax_code: '0123456780' });
      const staged = await a.stage(a.lan, [
        { ...row({ name: 'Công ty Khách', kind: 'organization' }), company: 'Công ty Của B' },
        { ...person('An'), company: '0123456780' },
        { ...row({ name: 'Hỏng', kind: 'person', email: 'khong-phai-email' }), company: 'Công ty Hỏng' },
      ]);
      // Org B's company is not seen from org A: the tax code names nothing here.
      expect(staged.rows.map((r) => [r.outcome, r.company?.state ?? null])).toEqual([['new', 'none'], ['new', 'unknown_tax_code'], ['invalid', 'none']]);
      const done = await a.commit(a.lan, staged.batch.id, 'skip', true);
      expect(done.batch).toMatchObject({ createdRows: 2, createdCompanies: 0, linkedRows: 0 });
      expect(await a.companies()).toEqual([]);
    });

    it('makes no company for a row whose tax code was taken since the preview', async () => {
      const o = await org();
      const staged = await o.stage(o.lan, [{ ...row({ name: 'Cá Nhân Trùng', kind: 'person', taxCode: '0123456780' }), company: 'Công ty Sẽ Không Có' }]);
      expect(staged.batch.newCompanies).toBe(1);
      await o.party({ name: 'Vừa Có Mã', tax_code: '0123456780' });
      const done = await o.commit(o.lan, staged.batch.id, 'skip', true);
      expect(done.batch).toMatchObject({ createdRows: 0, createdCompanies: 0, linkedRows: 0 });
      expect((await o.parties()).map((p) => p.name)).toEqual(['Vừa Có Mã']);
    });

    it('recounts the companies to make when the erasure removes staged rows', async () => {
      const o = await org();
      const staged = await o.stage(o.lan, [
        { ...row({ name: 'Một', kind: 'person', email: 'mot3@khach.test' }), company: 'Công ty Mới A' },
        { ...row({ name: 'Hai', kind: 'person', email: 'hai3@khach.test' }), company: 'Công ty Mới A' },
        { ...row({ name: 'Ba', kind: 'person', email: 'ba3@khach.test' }), company: 'Công ty Mới B' },
      ]);
      expect(staged.batch.newCompanies).toBe(2);
      const mfa = { type: 'user' as const, userId: o.owner, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) };
      const erase = (value: string) => rt.execute('kernel.personal_data.erase', { value }, { actor: mfa, orgId: o.orgId, idempotencyKey: randomUUID() });
      const left = async () => (await o.query<ImportPreview>(o.owner, 'crm.import.preview', { batchId: staged.batch.id })).batch.newCompanies;
      await erase('ba3@khach.test');
      expect(await left()).toBe(1);
      await erase('mot3@khach.test');
      expect(await left()).toBe(1);
      await erase('hai3@khach.test');
      expect(await left()).toBe(0);
    });
  });

  it('clears import_batch.filename on commit, cancel, replacement, expiry and personal-data erasure (#2256)', async () => {
    const o = await org();
    const dbFilename = (batchId: string) =>
      admin((c) =>
        c
          .query<{ filename: string | null }>('SELECT filename FROM ludy_crm.import_batch WHERE org_id = $1 AND id = $2', [o.orgId, batchId])
          .then((r) => r.rows[0]?.filename),
      );

    // 1. Commit clears filename in the response and in the database.
    const toCommit = await o.stage(o.lan, [row({ name: 'Khách Cam Kết', email: 'commit-fn@khach.test' })], 'khach-Nguyen-Van-A.csv');
    expect(toCommit.batch.filename).toBe('khach-Nguyen-Van-A.csv');
    const committed = await o.commit(o.lan, toCommit.batch.id);
    expect(committed.batch.filename).toBeNull();
    expect(await dbFilename(toCommit.batch.id)).toBeNull();
    // Database CHECK refuses keeping a non-null filename on a decided batch.
    await expect(
      admin((c) => c.query("UPDATE ludy_crm.import_batch SET filename = 'leak.csv' WHERE org_id = $1 AND id = $2", [o.orgId, toCommit.batch.id])),
    ).rejects.toMatchObject({ code: '23514' });

    // 2. Explicit cancel clears filename.
    const toCancel = await o.stage(o.lan, [row({ name: 'Khách Hủy' })], 'khach-Tran-Thi-B.csv');
    const cancelled = await o.exec<ImportBatch>(o.lan, 'crm.import.cancel', { batchId: toCancel.batch.id });
    expect(cancelled.filename).toBeNull();
    expect(await dbFilename(toCancel.batch.id)).toBeNull();

    // 3. Re-staging cancels the previous open batch and clears its filename.
    const replaced = await o.stage(o.lan, [row({ name: 'Lô Trước' })], 'khach-Le-Van-C.csv');
    const next = await o.stage(o.lan, [row({ name: 'Lô Sau' })], 'khach-moi.csv');
    expect(await dbFilename(replaced.batch.id)).toBeNull();
    expect(await dbFilename(next.batch.id)).toBe('khach-moi.csv');
    await o.exec<ImportBatch>(o.lan, 'crm.import.cancel', { batchId: next.batch.id });

    // 4. Stale preview hides filename and inline expiry clears it in the database.
    const toExpire = await o.stage(o.lan, [row({ name: 'Khách Quá Hạn' })], 'khach-Pham-Van-D.csv');
    await admin((c) => c.query("UPDATE ludy_crm.import_batch SET created_at = now() - interval '8 days' WHERE org_id = $1 AND id = $2", [o.orgId, toExpire.batch.id]));
    const stalePreview = await o.query<ImportPreview>(o.lan, 'crm.import.preview', { batchId: toExpire.batch.id });
    expect(stalePreview.batch).toMatchObject({ status: 'expired', filename: null });
    const expiredCommit = await o.commit(o.lan, toExpire.batch.id);
    expect(expiredCommit.batch).toMatchObject({ status: 'expired', filename: null });
    expect(await dbFilename(toExpire.batch.id)).toBeNull();

    // 5. Personal-data find and erase cover staged batch filenames mentioning a probe, and clearing the last row of a staged batch also clears its filename.
    const byFilename = await o.stage(o.lan, [row({ name: 'Khách Khác', email: 'other@khach.test' })], 'khach (probe-fn@khach.test).csv');
    const byLastRow = await o.stage(o.huy, [row({ name: 'Khách Duy Nhất', email: 'probe-fn@khach.test' })], 'khach-Nguyen-Van-E.csv');
    const unrelated = await o.stage(o.owner, [row({ name: 'Không Liên Quan', email: 'safe@khach.test' })], 'khach-an-toan.csv');
    const mfa = { type: 'user' as const, userId: o.owner, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) };
    const found = await rt.execute<{ matches: { column: string; handling: string; rowId: string | null }[] }>(
      'kernel.personal_data.find',
      { value: 'probe-fn@khach.test' },
      { actor: mfa, orgId: o.orgId },
    );
    expect(found.matches).toContainEqual(expect.objectContaining({ column: 'ludy_crm.import_batch.filename', handling: 'erase', rowId: byFilename.batch.id }));

    const erased = await rt.execute<{ erased: { column: string; rows: number }[]; kept: { column: string }[] }>(
      'kernel.personal_data.erase',
      { value: 'probe-fn@khach.test' },
      { actor: mfa, orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(erased.erased.find((e) => e.column === 'ludy_crm.import_batch.filename')).toMatchObject({ rows: 2 });
    expect(erased.kept.find((k) => k.column === 'ludy_crm.import_batch.filename')).toBeUndefined();
    expect(await dbFilename(byFilename.batch.id)).toBeNull();
    expect(await dbFilename(byLastRow.batch.id)).toBeNull();
    expect(await dbFilename(unrelated.batch.id)).toBe('khach-an-toan.csv');
    expect((await o.query<ImportPreview>(o.lan, 'crm.import.preview', { batchId: byFilename.batch.id })).batch.filename).toBeNull();
  });

  it('keeps one org out of another', async () => {
    const a = await org();
    const b = await org();
    const staged = await a.stage(a.owner, [row({ name: 'Của A', email: 'a@khach.test' })]);
    await expect(b.query(b.owner, 'crm.import.preview', { batchId: staged.batch.id })).rejects.toMatchObject({ code: 'IMPORT_NOT_FOUND' });
    await expect(b.commit(b.owner, staged.batch.id)).rejects.toMatchObject({ code: 'IMPORT_NOT_FOUND' });
    // The same email in another org is not a duplicate.
    await b.party({ name: 'Của B', email: 'a@khach.test' });
    expect((await a.stage(a.owner, [row({ name: 'Mới', email: 'a@khach.test' })])).rows[0]).toMatchObject({ outcome: 'new' });
  });
});
