// SPDX-License-Identifier: AGPL-3.0-only
// The company a person works at (#2438) against the books on PostgreSQL 17: `party` is shared with the accounting, so with `company_id` set the accounting's
// customer and vendor reads answer the same shape, an invoice's party is still found by its tax code (no second party, the link untouched), a party that books
// point at keeps its kind while a fresh one can change it, and a company the writer cannot see is refused by the command (so the legal-entity policy to come on
// `party`, #1538, needs no change in the link). Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { PARTY_KIND_HOLDERS, createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { Party } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

// Checksum-invalid tax codes on purpose (#157).
const CUSTOMER_TAX_CODE = '0309876546';
const VENDOR_TAX_CODE = '0305551110';

suite('the company of a person and the accounting (#2438)', () => {
  const dbName = `ludy_test_party_company_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const identity = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@company.test`, name: null });
  type Org = { orgId: string; owner: string; member: string };
  async function org(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const member = await identity('member');
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]));
    return { orgId, owner, member };
  }
  const execute = <T>(o: Org, name: string, input: unknown, user = o.owner) => rt.execute<T>(name, input, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });
  const query = <T>(o: Org, name: string, input: unknown, user = o.owner) => rt.query<T>(name, input, { actor: asUser(user), orgId: o.orgId });
  const create = (o: Org, input: Record<string, unknown>) => execute<{ partyId: string; version: number }>(o, 'kernel.party.create', input);
  const partiesWithTax = async (o: Org, taxCode: string) => admin(async (c) => (await c.query<{ id: string; company_id: string | null }>('SELECT id, company_id FROM ludy_kernel.party WHERE org_id = $1 AND tax_code = $2', [o.orgId, taxCode])).rows);
  // The opening balances: a receivable of the customer company, a payable of the vendor, and cash that balances them.
  const books = (o: Org) =>
    execute(o, 'finance.opening_balance.post', {
      asOf: '2025-12-31',
      rows: [
        { rowNo: 2, accountCode: '112', accountName: 'Tiền gửi', debit: '50000000', credit: '' },
        { rowNo: 3, accountCode: '131', accountName: 'Phải thu', debit: '20000000', credit: '', partyTaxCode: CUSTOMER_TAX_CODE, partyName: 'Công ty Khách Hàng' },
        { rowNo: 4, accountCode: '331', accountName: 'Phải trả', debit: '', credit: '70000000', partyTaxCode: VENDOR_TAX_CODE, partyName: 'Công ty Nhà Cung Cấp' },
      ],
    });
  const shapeOf = (rows: Array<Record<string, unknown>>) => [...new Set(rows.flatMap((r) => Object.keys(r)))].sort();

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
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries, ...crmQueries],
    });
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('keeps the accounting reads and the matching of an invoice party by tax code the same with company_id set', async () => {
    // Two orgs, the same books: one with people linked to the customer company, one with no link at all.
    const linked = await org();
    const plain = await org();
    for (const o of [linked, plain]) await create(o, { kind: 'organization', name: 'Công ty Khách Hàng', taxCode: CUSTOMER_TAX_CODE });
    const company = (await partiesWithTax(linked, CUSTOMER_TAX_CODE))[0]?.id as string;
    const lan = await create(linked, { kind: 'person', name: 'Lan Trần', phone: '0912 345 678' });
    await execute(linked, 'kernel.party.set_company', { partyId: lan.partyId, companyId: company, version: lan.version });
    await create(plain, { kind: 'person', name: 'Lan Trần', phone: '0912 345 678' });
    // The books name the company by its tax code: the party is found, not made again, and its people stay linked.
    await books(linked);
    await books(plain);
    expect(await partiesWithTax(linked, CUSTOMER_TAX_CODE)).toEqual([{ id: company, company_id: null }]);
    expect((await partiesWithTax(plain, CUSTOMER_TAX_CODE)).length).toBe(1);
    expect((await admin((c) => c.query<{ company_id: string | null }>('SELECT company_id FROM ludy_kernel.party WHERE id = $1', [lan.partyId]))).rows[0]?.company_id).toBe(company);
    // The reads answer the same: the same parties, the same fields, no field of the link, and the person is no customer or vendor for having a company.
    const customers = async (o: Org) => (await query<{ items: Array<Record<string, unknown>> }>(o, 'finance.customers.list', {})).items;
    const vendors = async (o: Org, all: boolean) => query<Party[]>(o, 'finance.vendors.list', { all });
    expect((await customers(linked)).map((c) => [c.name, c.taxCode, c.receivable])).toEqual((await customers(plain)).map((c) => [c.name, c.taxCode, c.receivable]));
    expect((await customers(linked)).map((c) => c.name)).toEqual(['Công ty Khách Hàng']);
    for (const all of [false, true]) {
      const a = await vendors(linked, all);
      const b = await vendors(plain, all);
      expect(a.map((v) => [v.name, v.taxCode])).toEqual(b.map((v) => [v.name, v.taxCode]));
      expect(shapeOf(a as unknown as Array<Record<string, unknown>>)).toEqual(shapeOf(b as unknown as Array<Record<string, unknown>>));
      expect(JSON.stringify(a)).not.toMatch(/company/i);
    }
    expect(JSON.stringify(await customers(linked))).not.toMatch(/company/i);
    // The same with the crm module off: a runtime with no crm commands and the module absent answers as the one that has them.
    const noCrm = new Runtime(db, { manifests: TEST_MANIFESTS, absentModules: ['social', 'ads', 'crm', 'notes'] }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    expect(noCrm.installed('crm')).toBe(false);
    const ctx = { actor: asUser(linked.owner), orgId: linked.orgId };
    expect(await noCrm.query('finance.customers.list', {}, ctx)).toEqual(await rt.query('finance.customers.list', {}, ctx));
    for (const all of [false, true]) expect(await noCrm.query('finance.vendors.list', { all }, ctx)).toEqual(await rt.query('finance.vendors.list', { all }, ctx));
  });

  it('lets a party that nothing points at change its kind, and keeps the kind of one the books, a person or a link point at', async () => {
    const o = await org();
    await books(o);
    const booked = (await partiesWithTax(o, CUSTOMER_TAX_CODE))[0]?.id as string;
    const bookedVersion = Number((await admin((c) => c.query<{ version: number }>('SELECT version FROM ludy_kernel.party WHERE id = $1', [booked]))).rows[0]?.version);
    const rename = (partyId: string, version: number, kind: 'person' | 'organization', name = 'Tên mới') =>
      execute<{ partyId: string; version: number }>(o, 'kernel.party.update', { partyId, version, name, taxCode: null, address: null, email: null, phone: null, kind });
    // The booked company has a receivable: it stays a company. (The tax code stays: it cannot be removed, so the call keeps it.)
    await expect(execute(o, 'kernel.party.update', { partyId: booked, version: bookedVersion, name: 'Công ty Khách Hàng', taxCode: CUSTOMER_TAX_CODE, address: null, email: null, phone: null, kind: 'person' })).rejects.toMatchObject({ code: 'PARTY_KIND_LOCKED', status: 422 });
    // A fresh party with nothing pointing at it: switch it both ways; the audit row names the field and no value.
    const fresh = await create(o, { kind: 'organization', name: 'Người nhập nhầm là công ty' });
    const FRESH = 'Người nhập nhầm là công ty';
    const asPerson = await rename(fresh.partyId, fresh.version, 'person', FRESH);
    expect((await admin((c) => c.query<{ kind: string }>('SELECT kind FROM ludy_kernel.party WHERE id = $1', [fresh.partyId]))).rows[0]?.kind).toBe('person');
    const back = await rename(fresh.partyId, asPerson.version, 'organization', FRESH);
    expect(back.version).toBe(asPerson.version + 1);
    const audit = (await admin((c) => c.query<{ detail: { changed?: string[] } }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.party.update' AND outcome = 'ok' AND detail ->> 'partyId' = $2 ORDER BY id", [o.orgId, fresh.partyId]))).rows;
    expect(audit.map((r) => r.detail.changed)).toEqual([['kind'], ['kind']]);
    // A company people work at stays a company; a person with a company clears the link before becoming a company.
    const person = await create(o, { kind: 'person', name: 'Bình Lê' });
    const linked = await execute<{ version: number }>(o, 'kernel.party.set_company', { partyId: person.partyId, companyId: fresh.partyId, version: person.version });
    await expect(rename(fresh.partyId, back.version, 'person', FRESH)).rejects.toMatchObject({ code: 'PARTY_KIND_LOCKED' });
    await expect(rename(person.partyId, linked.version, 'organization', 'Bình Lê')).rejects.toMatchObject({ code: 'PARTY_HAS_COMPANY', status: 422 });
    const cleared = await execute<{ version: number }>(o, 'kernel.party.set_company', { partyId: person.partyId, companyId: null, version: linked.version });
    await rename(person.partyId, cleared.version, 'organization', 'Bình Lê');
  });

  it('leaves a kind change to an owner or an admin who sees every legal entity, as the rows of another entity are hidden from a member limited to a branch', async () => {
    const o = await org();
    await books(o);
    const booked = (await partiesWithTax(o, CUSTOMER_TAX_CODE))[0]?.id as string;
    const fresh = await create(o, { kind: 'organization', name: 'Công ty nhập nhầm' });
    // An accountant limited to a branch: the books of the default entity are not theirs to see, so "nothing points at it" is not theirs to say.
    const accountant = await identity('accountant');
    await admin(async (c) => {
      const branch = (await c.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh', 'branch', $2) RETURNING id`, [o.orgId, o.owner])).rows[0]?.id;
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [o.orgId, accountant]);
      await c.query(`INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)`, [o.orgId, accountant, branch, o.owner]);
    });
    const edit = (partyId: string, version: number, kind: 'person' | 'organization', name: string, user: string) =>
      execute<{ partyId: string; version: number }>(o, 'kernel.party.update', { partyId, version, name, taxCode: null, address: null, email: null, phone: null, kind }, user);
    const version = async (partyId: string) => Number((await admin((c) => c.query<{ version: number }>('SELECT version FROM ludy_kernel.party WHERE id = $1', [partyId]))).rows[0]?.version);
    await expect(edit(fresh.partyId, fresh.version, 'person', 'Công ty nhập nhầm', accountant)).rejects.toMatchObject({ code: 'PARTY_KIND_SCOPE', status: 403 });
    // A member who sees every entity but is neither owner nor admin cannot read every conversation (a private message is for owners and admins), so the
    // check could miss a thread that names the party: the change is theirs to ask an owner for.
    await expect(edit(fresh.partyId, fresh.version, 'person', 'Công ty nhập nhầm', o.member)).rejects.toMatchObject({ code: 'PARTY_KIND_SCOPE', status: 403 });
    // Editing the name, the same kind, is not a kind change: the limited member still does it.
    await edit(fresh.partyId, fresh.version, 'organization', 'Công ty đã đổi tên', accountant);
    // The owner sees every entity: the booked company stays a company, the fresh one may change.
    await expect(execute(o, 'kernel.party.update', { partyId: booked, version: await version(booked), name: 'Công ty Khách Hàng', taxCode: CUSTOMER_TAX_CODE, address: null, email: null, phone: null, kind: 'person' })).rejects.toMatchObject({ code: 'PARTY_KIND_LOCKED' });
    await edit(fresh.partyId, await version(fresh.partyId), 'person', 'Công ty đã đổi tên', o.owner);
  });

  it('merges a company into another company with its people, and refuses to merge a company people work at into a person', async () => {
    const o = await org();
    const company = await create(o, { kind: 'organization', name: 'Công ty A' });
    const same = await create(o, { kind: 'organization', name: 'Công ty A (trùng)' });
    const alone = await create(o, { kind: 'organization', name: 'Công ty không ai làm' });
    const lan = await create(o, { kind: 'person', name: 'Lan Trần' });
    const linked = await execute<{ version: number }>(o, 'kernel.party.set_company', { partyId: lan.partyId, companyId: same.partyId, version: lan.version });
    // Into a person: the people of the company would read a person as their company, or the person themselves.
    await expect(execute(o, 'kernel.party.mark_duplicate', { partyId: same.partyId, keepId: lan.partyId })).rejects.toMatchObject({ code: 'PARTY_MERGE_KIND', status: 422 });
    await expect(execute(o, 'kernel.party.mark_duplicate', { partyId: same.partyId, keepId: (await create(o, { kind: 'person', name: 'Bình Lê' })).partyId })).rejects.toMatchObject({ code: 'PARTY_MERGE_KIND' });
    // A company with no one working at it may go where the person chooses (nothing reads a company through it); another company is the usual case.
    await execute(o, 'kernel.party.mark_duplicate', { partyId: alone.partyId, keepId: lan.partyId });
    await execute(o, 'kernel.party.mark_duplicate', { partyId: same.partyId, keepId: company.partyId });
    const people = await query<{ items: Array<{ id: string; company: { id: string } | null }> }>(o, 'crm.contact.list', { filters: { v: 1, all: [{ field: 'company', op: 'is', value: company.partyId }] } });
    expect(people.items.map((p) => [p.id, p.company?.id])).toEqual([[lan.partyId, company.partyId]]);
    expect(linked.version).toBeGreaterThan(lan.version);
  });

  it('clears the link of a person who is erased, and of the people of a company that is erased', async () => {
    const o = await org();
    const company = await create(o, { kind: 'organization', name: 'Công ty xóa', email: 'cong-ty-xoa@example.test' });
    const lan = await create(o, { kind: 'person', name: 'Lan Trần', email: 'lan-tran@example.test' });
    const binh = await create(o, { kind: 'person', name: 'Bình Lê' });
    await execute(o, 'kernel.party.set_company', { partyId: lan.partyId, companyId: company.partyId, version: lan.version });
    await execute(o, 'kernel.party.set_company', { partyId: binh.partyId, companyId: company.partyId, version: binh.version });
    const companyOf = async (partyId: string) => (await admin((c) => c.query<{ company_id: string | null }>('SELECT company_id FROM ludy_kernel.party WHERE id = $1', [partyId]))).rows[0]?.company_id;
    // An erasure is irreversible (R3): it needs a session of the owner.
    const erase = (value: string) => rt.execute('kernel.personal_data.erase', { value }, { actor: { ...asUser(o.owner), sessionId: randomUUID() }, orgId: o.orgId, idempotencyKey: randomUUID() });
    // Erasing the company by its email (it has no document, so it is forgotten): both people are no one's staff of it any more.
    const forgotten = (await erase('cong-ty-xoa@example.test')) as { erased: Array<{ column: string; rows: number }> };
    expect(await companyOf(lan.partyId)).toBeNull();
    expect(await companyOf(binh.partyId)).toBeNull();
    // The two people the bulk clear unlinked are counted: the company had no link of its own.
    expect(forgotten.erased).toContainEqual({ column: 'ludy_kernel.party.company_id', rows: 2 });
    // Erasing a person with a company (undocumented) clears their own link too.
    const another = await create(o, { kind: 'organization', name: 'Công ty khác' });
    const mai = await create(o, { kind: 'person', name: 'Mai Phạm', email: 'mai-pham@example.test' });
    await execute(o, 'kernel.party.set_company', { partyId: mai.partyId, companyId: another.partyId, version: mai.version });
    await erase('mai-pham@example.test');
    expect(await companyOf(mai.partyId)).toBeNull();
    expect(await companyOf(another.partyId)).toBeNull();
  });

  it('clears the company of a person the books name when they are erased, keeps their name for the books, and counts it', async () => {
    const o = await org();
    const company = await create(o, { kind: 'organization', name: 'Công ty Chủ Việc' });
    const hoa = await create(o, { kind: 'person', name: 'Hoa Nguyễn', email: 'hoa-chung-tu@example.test' });
    await execute(o, 'kernel.party.set_company', { partyId: hoa.partyId, companyId: company.partyId, version: hoa.version });
    // A line of the ledger names the person (a receivable), so the books keep their place and their name.
    await admin(async (c) => {
      await c.query('BEGIN');
      const entry = (await c.query<{ id: string }>("INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id) VALUES ($1, current_date, 'Bán hàng', 'test.sale', $2) RETURNING id", [o.orgId, randomUUID()])).rows[0]?.id;
      await c.query("INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id) VALUES ($1, $2, 1, '131', 500000, 0, $3), ($1, $2, 2, '511', 0, 500000, NULL)", [o.orgId, entry, hoa.partyId]);
      await c.query('COMMIT');
    });
    const erased = await rt.execute<{ erased: Array<{ column: string; rows: number }>; kept: Array<{ column: string }> }>(
      'kernel.personal_data.erase',
      { value: 'hoa-chung-tu@example.test' },
      { actor: { ...asUser(o.owner), sessionId: randomUUID() }, orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    const row = (await admin((c) => c.query<{ name: string; company_id: string | null; email: string | null }>('SELECT name, company_id, email FROM ludy_kernel.party WHERE id = $1', [hoa.partyId]))).rows[0];
    // The books keep the name; the employer and the contact details go.
    expect(row).toEqual({ name: 'Hoa Nguyễn', company_id: null, email: null });
    expect(erased.erased).toContainEqual({ column: 'ludy_kernel.party.company_id', rows: 1 });
    expect(erased.erased).toContainEqual({ column: 'ludy_kernel.party.email', rows: 1 });
    expect(erased.erased.map((e) => e.column)).not.toContain('ludy_kernel.party.name');
  });

  it('knows every table that points at a party: each foreign key to party either holds its kind or is listed as not reading it', async () => {
    // A table added later with a foreign key to party fails here until it is put on one side: PARTY_KIND_HOLDERS (the rows that pin a party's kind) or this list.
    // A sales e-invoice draft keeps its own buyer kind and details (#2500): the party it was picked from is only where the details came from, and a removed one leaves them.
    const NOT_READING_THE_KIND = [
      'ludy_notes.link.party_id',
      'ludy_crm.import_row.match_party_id',
      'ludy_crm.import_row.company_party_id',
      'ludy_finance.customer_collection.party_id',
      // Cross-channel 3-stage payment reminder delivery log (#7985, Wave 63b) records party_id without reading party.kind.
      'ludy_finance.payment_reminder_log.party_id',
      'ludy_finance.einvoice_draft.buyer_party_id',
      // Recurring sales invoice schedules (#10100) keep their own buyer_kind column and only link party_id without reading party.kind.
      'ludy_finance.recurring_sales_invoice.buyer_party_id',
      // Retired legacy table (#13038): rows are carried over to recurring_sales_invoice and no command reads party.kind from it.
      'ludy_finance.recurring_invoice_template.party_id',
      // A meeting's link to a contact (L1, #2587) only names the party: a person or a company both link.
      'ludy_meetings.meeting_link.party_id',
      // A supplier's bank account and its change history (#3113 S1) only name the supplier: no command reads the party's kind, and the sealed number and holder are shredded by the supplier's subject key, not by its kind.
      'ludy_finance.supplier_bank_account.party_id',
      'ludy_finance.supplier_bank_account_change.party_id',
      // A supplier payment (#3113 S2) only names the supplier it pays: no command reads the party's kind, and the account it pins carries the sealed number.
      'ludy_finance.supplier_payment.party_id',
      // An omnichannel roadmap signal (#4492) stores source_party_id only for PDPL attribution when a deal or conversation changes party; it never reads party.kind.
      'ludy_projects.roadmap_signal.source_party_id',
      // A member's private pre-meeting draft (#4991 PM1) cascades on party deletion and never reads party.kind.
      'ludy_meetings.meeting_brief_draft.party_id',
      // Morning brief lines (#5924) store party_id only for PDPL erasure and cascade on party deletion; never read party.kind.
      'ludy_meetings.morning_brief_lines.party_id',
      // SG1 per-member seen markers (#4993) store party_id only to attach seen markers to a contact/party page; they never read party.kind.
      'ludy_crm.party_attention_seen.party_id',
      // Proven Zalo ZNS consent records (#8178, #8197) attach consent state and org-keyed phone_hash to a party without reading party.kind.
      'ludy_crm.party_zns_consent.party_id',
      // Email contact points (#542, Email E5) attach email/phone contact points to a party without reading party.kind.
      'ludy_kernel.contact_point.party_id',
      // Zalo OA share-info Decree 13 consent records (#8183) attach consent proofs to a party without reading party.kind.
      'ludy_kernel.contact_share_consent.party_id',
      // Recurring fixed-expense voucher templates (#7929, Wave 65a; Refs #7892) store an optional counterparty reference for draft vouchers without reading party.kind.
      'ludy_finance.recurring_expense_template.party_id',
      'ludy_finance.fct_assessment.party_id',
      // A project's optional client link (#8346, Wave 17B Slice 1; Refs #8338) only names the customer party (person or organization) and never reads party.kind.
      'ludy_projects.project.client_party_id',
      // A deal's optional referrer (#8184) can be a person or an organization; nothing reads party.kind from it, and party deletion sets it NULL.
      'ludy_crm.deal.referred_by_party_id',
      // Staged BYO/MCP external enrichment proposals (#9548) attach candidate updates to a party and re-verify party.kind under a lock when applied.
      'ludy_crm.enrichment_external_proposal.party_id',
      // Manual CRM activity logs (#9550) attach meetings, calls, and notes to a customer party (person or company) without reading party.kind.
      'ludy_crm.activity_log.party_id',
      // Partner pitch deck & company profile 3-column verifiable dossiers (#9552): optional company reference; ON DELETE SET NULL without pinning party.kind in SQL.
      'ludy_crm.company_dossier.party_id',
      // Target Accounts & Contact Lifecycle Stage profile (#9551 Slice 2) attaches lifecycle/target metadata to any party (person or organization) without reading party.kind.
      'ludy_crm.party_profile.party_id',
      // Customer loyalty tiers & repeat-buyer LTV projection (#12391, Wave F5) attaches loyalty/LTV metrics to any canonical customer party without reading party.kind.
      'ludy_crm.party_loyalty.party_id',
      // Event-driven Dy pre-staged action bundles (#9313) cache the canonical deal party_id for PDPL erasure/filtering without reading party.kind.
      'ludy_crm.dy_action_bundle.party_id',
      // Wake-driven Dy pre-meeting brief drafts (#9751) attach a pre-meeting brief to a canonical party without reading party.kind.
      'ludy_crm.pre_meeting_brief.party_id',
      // Proven WhatsApp Business outbound template PDPL consent & send ledger (#9795) attach to a canonical party without reading party.kind.
      'ludy_crm.party_whatsapp_consent.party_id',
      'ludy_crm.whatsapp_template_send.party_id',
      // Online balance confirmation requests (#9888, Wave 5B-1) snapshot counterparty name/tax code for AR/AP 131/331 reconciliation without reading party.kind.
      'ludy_finance.balance_confirmation_request.party_id',
      // BYO social listening & review items (#9894 Slice 1) attach an optional CRM contact or company party link for triage/PDPL without reading party.kind.
      'ludy_social.listening_item.party_id',
      // Standalone TK 141 employee advances and expense claims (#10102, Wave 5C-B1) attach to a canonical party without reading party.kind in SQL.
      'ludy_finance.employee_advance.party_id',
      'ludy_finance.expense_claim.party_id',
      // External subcontractor work orders (#11031, Wave 36A Slice 1) store an optional supplier party reference (person or organization; ON DELETE SET NULL) without reading party.kind in SQL.
      'ludy_projects.project_work_order.vendor_party_id',
      // Client portal omnichannel notifications and PDPL ZNS consent (#11180, Wave 36B Slice 1) attach consent/delivery state to a client party without reading party.kind in SQL.
      'ludy_projects.portal_zns_consent.party_id',
      'ludy_projects.portal_notification.party_id',
      // Project cash advances (#11385, Wave 36C Slice 1) store an optional recipient party reference (ON DELETE SET NULL) for Finance TK 141 bridging without reading party.kind in SQL.
      'ludy_projects.project_cash_advance.recipient_party_id',
      // Cross-channel attribution touches (#12390, Wave F4) record first/last touch and deal-snapshot attribution against a canonical party (ON DELETE CASCADE) without reading party.kind in SQL.
      'ludy_crm.attribution_touch.party_id',
      // Promo code redemptions (#12387, Wave F1) record party_id for per-customer usage caps and audit without reading party.kind.
      'ludy_crm.promo_redemption.party_id',
      // Unified Customer Self-Service Hub links (#12389, Wave F3) attach a capability token to a canonical customer party (person or organization; ON DELETE CASCADE) without reading party.kind in SQL.
      'ludy_crm.customer_portal_link.party_id',
      // Customer Referral Codes & Automated Reward Vouchers (#12507, Wave G3) attach referral codes, restricted reward vouchers, and conversions to canonical parties without reading party.kind in SQL.
      'ludy_crm.customer_referral_code.party_id',
      'ludy_crm.promo_code.restricted_party_id',
      'ludy_crm.referral_conversion.referee_party_id',
      'ludy_crm.referral_conversion.referrer_party_id',
      // Prepaid service packages and append-only session credit ledger (#12506, Wave G2) attach to a canonical customer party without reading party.kind in SQL.
      'ludy_crm.customer_service_pack.party_id',
      'ludy_crm.session_credit_ledger.party_id',
      // Post-order and post-booking CSAT feedback rows (#12508, Wave G4) reference the canonical customer party (ON DELETE CASCADE) without reading party.kind in SQL.
      'ludy_crm.customer_feedback.party_id',
      // Group class and workshop registrations (#12628, Wave H2) optionally attach to a canonical customer party (ON DELETE SET NULL) without reading party.kind in SQL.
      'ludy_crm.group_session_registration.party_id',
      // 2-Way Sales Rep Mailbox Sync (#13111, Wave J4) links synced emails and Dy proposals to a canonical matched CRM contact party (ON DELETE CASCADE) without reading party.kind in SQL.
      'ludy_crm.rep_mailbox_message.contact_id',
      'ludy_crm.rep_mailbox_proposal.contact_id',
      // Sales order return, exchange, and warranty claim rows (#12631, Wave H5) reference the canonical customer party (ON DELETE CASCADE) without reading party.kind in SQL.
      'ludy_crm.order_return_claim.party_id',
      // Digital gift cards, prepaid store credit wallets, and append-only balance ledger (#12629, Wave H3) reference the canonical customer party without reading party.kind in SQL.
      'ludy_crm.gift_card.party_id',
      'ludy_crm.gift_card_ledger.party_id',
      // External CTV / KOC affiliate collaborator registrations (#12847, Wave I3) reference the canonical party without reading party.kind in SQL.
      'ludy_crm.affiliate_partner.party_id',
      // Customer birthday perks and consumable product reorder reminder dedupe rows (#12846, Wave I2) reference the canonical customer party (ON DELETE RESTRICT) without reading party.kind in SQL.
      'ludy_crm.lifecycle_reminder.party_id',
      // Restock waitlist entries (#12849, Wave I5) link to the canonical customer party without reading party.kind in SQL.
      'ludy_crm.restock_waitlist.party_id',
      // Materialized lead score snapshots (#13109, Wave J2) attach to the canonical customer party (ON DELETE CASCADE) without reading party.kind in SQL.
      'ludy_crm.lead_score_snapshot.party_id',
      // Visual multi-branch customer journey enrollments (#13110, Wave J3) optionally link to a canonical customer party (ON DELETE SET NULL) without reading party.kind in SQL.
      'ludy_email.journey_enrollment.party_id',
      // Outbound Ad Conversions API per-party VN PDPL consent state (#13108, Wave J1) links to a canonical party without reading party.kind in SQL.
      'ludy_ads.party_conversion_consent.party_id',
    ];
    const { rows } = await admin((c) =>
      c.query<{ ref: string }>(
        `SELECT DISTINCT n.nspname || '.' || c.relname || '.' || a.attname AS ref
           FROM pg_constraint k
           JOIN pg_class c ON c.oid = k.conrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
           JOIN LATERAL unnest(k.conkey) AS u (attnum) ON true
           JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = u.attnum
          WHERE k.contype = 'f' AND k.confrelid = 'ludy_kernel.party'::regclass AND a.attname <> 'org_id'`,
      ),
    );
    const holders = PARTY_KIND_HOLDERS.map(([table, column]) => `${table}.${column}`);
    const unknown = rows.map((r) => r.ref).filter((ref) => !holders.includes(ref) && !NOT_READING_THE_KIND.includes(ref));
    expect(unknown).toEqual([]);
    expect(holders.filter((h) => NOT_READING_THE_KIND.includes(h))).toEqual([]);
    // Everything listed as pinning the kind exists (a renamed column fails here and in the kind-change test), but the ledger line has no foreign key: it is the one
    // holder the catalog cannot show.
    expect(holders.filter((h) => !rows.some((r) => r.ref === h))).toEqual(['ludy_finance.journal_line.party_id']);
  });

  it('refuses a company the writer cannot see, as the legal-entity policy to come on party will hide one (#1538)', async () => {
    const o = await org();
    const lan = await create(o, { kind: 'person', name: 'Hà Trần' });
    const hidden = await create(o, { kind: 'organization', name: 'Công ty không thấy được' });
    const visible = await create(o, { kind: 'organization', name: 'Công ty thấy được' });
    // The guard trigger and the command both read party as the writer, so a row the writer's policies hide is a company they cannot name. A restrictive policy
    // on party stands in for the one #1538 will add.
    await admin((c) => c.query(`CREATE POLICY test_hide_company ON ludy_kernel.party AS RESTRICTIVE FOR SELECT TO ludy_tenant USING (id <> '${hidden.partyId}'::uuid)`));
    try {
      await expect(execute(o, 'kernel.party.set_company', { partyId: lan.partyId, companyId: hidden.partyId, version: lan.version }, o.member)).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });
      await execute(o, 'kernel.party.set_company', { partyId: lan.partyId, companyId: visible.partyId, version: lan.version }, o.member);
    } finally {
      await admin((c) => c.query('DROP POLICY IF EXISTS test_hide_company ON ludy_kernel.party'));
    }
  });

  it('normalizes uppercase and mixed-case UUID inputs in kernel.party.set_company (#5630)', async () => {
    const o = await org();
    const company = await create(o, { kind: 'organization', name: 'Công ty Chuẩn Hóa UUID' });
    const lan = await create(o, { kind: 'person', name: 'Ngọc Anh' });
    const mixedCase = (id: string) => {
      let upper = true;
      return id.replace(/[a-f]/gi, (ch) => {
        const out = upper ? ch.toUpperCase() : ch.toLowerCase();
        upper = !upper;
        return out;
      });
    };
    const partyRow = async (id: string) =>
      (await admin((c) => c.query<{ company_id: string | null; version: number }>('SELECT company_id, version FROM ludy_kernel.party WHERE org_id = $1 AND id = $2', [o.orgId, id]))).rows[0];
    const setCompanyAudits = async () =>
      (
        await admin((c) =>
          c.query<{ target_id: string | null; detail: Record<string, unknown> }>(
            "SELECT target_id, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.party.set_company' AND outcome = 'ok' AND detail ? 'partyId' ORDER BY id",
            [o.orgId],
          ),
        )
      ).rows;
    const partyActivities = async () =>
      (
        await admin((c) =>
          c.query<{ record_type: string; record_id: string; kind: string }>(
            "SELECT record_type, record_id, kind FROM ludy_kernel.activity WHERE org_id = $1 AND kind IN ('party.company_set', 'party.company_cleared', 'party.person_linked', 'party.person_unlinked') ORDER BY kind",
            [o.orgId],
          ),
        )
      ).rows;

    // Self-link guard refuses matching UUIDs regardless of letter case.
    await expect(execute(o, 'kernel.party.set_company', { partyId: lan.partyId.toUpperCase(), companyId: lan.partyId, version: lan.version })).rejects.toMatchObject({ code: 'SAME_PARTY', status: 422 });
    await expect(execute(o, 'kernel.party.set_company', { partyId: mixedCase(lan.partyId), companyId: lan.partyId.toUpperCase(), version: lan.version })).rejects.toMatchObject({ code: 'SAME_PARTY', status: 422 });

    // Linking with mixed-case partyId and uppercase companyId returns lowercase partyId and records lowercase audit/activity IDs.
    const linked = await execute<{ partyId: string; version: number }>(o, 'kernel.party.set_company', {
      partyId: mixedCase(lan.partyId),
      companyId: company.partyId.toUpperCase(),
      version: lan.version,
    });
    expect(linked).toEqual({ partyId: lan.partyId, version: lan.version + 1 });
    expect(await partyRow(lan.partyId)).toEqual({ company_id: company.partyId, version: linked.version });
    expect(await setCompanyAudits()).toEqual([
      {
        target_id: null,
        detail: expect.objectContaining({ partyId: lan.partyId, companyId: company.partyId, previousCompanyId: null }),
      },
    ]);
    expect(await partyActivities()).toEqual([
      { record_type: 'kernel.party', record_id: lan.partyId, kind: 'party.company_set' },
      { record_type: 'kernel.party', record_id: company.partyId, kind: 'party.person_linked' },
    ]);

    // Idempotent repeat call with uppercase/mixed-case inputs returns lowercase partyId without bumping version or writing new facts.
    const repeated = await execute<{ partyId: string; version: number }>(o, 'kernel.party.set_company', {
      partyId: lan.partyId.toUpperCase(),
      companyId: mixedCase(company.partyId),
      version: linked.version,
    });
    expect(repeated).toEqual({ partyId: lan.partyId, version: linked.version });
    expect(await partyRow(lan.partyId)).toEqual({ company_id: company.partyId, version: linked.version });
    expect(await setCompanyAudits()).toHaveLength(1);
    expect(await partyActivities()).toHaveLength(2);

    // Clearing with uppercase partyId clears company_id and records lowercase audit/activity IDs.
    const cleared = await execute<{ partyId: string; version: number }>(o, 'kernel.party.set_company', {
      partyId: lan.partyId.toUpperCase(),
      companyId: null,
      version: linked.version,
    });
    expect(cleared).toEqual({ partyId: lan.partyId, version: linked.version + 1 });
    expect(await partyRow(lan.partyId)).toEqual({ company_id: null, version: cleared.version });
    expect(await setCompanyAudits()).toEqual([
      {
        target_id: null,
        detail: expect.objectContaining({ partyId: lan.partyId, companyId: company.partyId, previousCompanyId: null }),
      },
      {
        target_id: null,
        detail: expect.objectContaining({ partyId: lan.partyId, companyId: null, previousCompanyId: company.partyId }),
      },
    ]);
    expect(await partyActivities()).toEqual([
      { record_type: 'kernel.party', record_id: lan.partyId, kind: 'party.company_cleared' },
      { record_type: 'kernel.party', record_id: lan.partyId, kind: 'party.company_set' },
      { record_type: 'kernel.party', record_id: company.partyId, kind: 'party.person_linked' },
      { record_type: 'kernel.party', record_id: company.partyId, kind: 'party.person_unlinked' },
    ]);

    // Idempotent clear with uppercase partyId does not bump version or write duplicate audit/activity entries.
    const clearedAgain = await execute<{ partyId: string; version: number }>(o, 'kernel.party.set_company', {
      partyId: lan.partyId.toUpperCase(),
      companyId: null,
      version: cleared.version,
    });
    expect(clearedAgain).toEqual({ partyId: lan.partyId, version: cleared.version });
    expect(await partyRow(lan.partyId)).toEqual({ company_id: null, version: cleared.version });
    expect(await setCompanyAudits()).toHaveLength(2);
    expect(await partyActivities()).toHaveLength(4);
  });
});
