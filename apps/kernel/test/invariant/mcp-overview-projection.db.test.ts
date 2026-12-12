// SPDX-License-Identifier: AGPL-3.0-only
// The privacy pin of `finance.mcp.overview` (#3849, tool 1; Accounting PO's binding condition on #3907, widened in #3928): what a grant reads is the exact set of keys below, four money
// figures of the period and their dates, and nothing else: no customer email or phone, no org or supplier bank account number or holder (`payTo` / `supplier_bank_account`), no invoice line
// description, no party note or free text of the books, no monthly series or expense mix, and nothing of another org. A partial view of the books is refused, and a browser session, a grant
// without the scope and a member are refused. Part of the invariant suite: its fixtures are its own. The product flow of the same tool stays in apps/kernel/test/mcp-overview.db.test.ts.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { SIGNAL_PARTIAL_VIEW_CODE } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const FIGURE_KEYS = ['amount', 'change', 'changePercent', 'previous'];
const KEYS = ['cash', 'empty', 'from', 'outputVatUnsettled', 'payables', 'previousFrom', 'previousTo', 'profit', 'range', 'receivables', 'to', 'unmapped'];
const DAY_MS = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY_MS).toISOString().slice(0, 10);
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

suite('finance.mcp.overview on PostgreSQL (#3849)', () => {
  const dbName = `ludy_test_mcp_overview_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const hashRoot = { id: 'k-overview-1', key: randomBytes(32) };
  const user = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const mfaUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) });
  const mcp = (userId: string, grantId: string, scopes: readonly string[] = ['ludy.read']): UserActor => ({ ...user(userId), mcp: { grantId, clientId: 'client-1', clientName: 'Test client', scopes } });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: adminUrl }, dbIds);
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => admin(async (c) => (await c.query<T>(text, params)).rows);
  const dbDate = async () => {
    const row = (
      await rows<{ today: string; month: string }>(
        "SELECT pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS today, pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM') AS month",
      )
    )[0];
    if (!row) throw new Error('the database did not answer the date');
    return row;
  };
  const identity = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@overview.test`, name: null }) as Promise<string>;

  async function org(withBranch = false, tag = 'main') {
    const owner = await identity('owner');
    const orgLabel = `Org ${randomUUID().slice(0, 6)} Chủ TK PayTo ${tag}`;
    const { orgId } = await createOrg(rt, user(owner), orgLabel);
    const [member, adminUser, branchAdmin] = [await identity('member'), await identity('admin'), await identity('branch')];
    const entity = (await rows<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))[0]?.id as string;
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'admin'), ($1, $4, 'admin')", [orgId, member, adminUser, branchAdmin]);
    if (withBranch) {
      const branch = (await rows<{ id: string }>("INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh', 'branch', $2) RETURNING id", [orgId, owner]))[0]?.id as string;
      await rows("INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)", [orgId, branchAdmin, branch, owner]);
    }
    // Planted on purpose (#3928 F1): org bank account number and holder (payTo), supplier bank account, party contact details, and party notes.
    const payToBank = `Ngân hàng PayTo ${tag}`;
    const payToNumber = tag === 'main' ? '4455667788' : '5566778899';
    await rows("INSERT INTO ludy_finance.org_account (org_id, code, name, parent_code, root_code) VALUES ($1, '1121.PAYTO', $2, '1121', '1121')", [orgId, payToBank]);
    await rows("INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number) VALUES ($1, $2, '1121.PAYTO', $3)", [orgId, entity, payToNumber]);

    const customerName = `Khách bí mật ${tag}`;
    const supplierName = `NCC bí mật ${tag}`;
    const customer = (
      await rows<{ id: string }>(
        "INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone, address) VALUES ($1, $2, 'organization', $3, '0900000000', $4) RETURNING id",
        [orgId, customerName, `secret-customer-${tag}@example.test`, `Số 9 Đường Bí Mật ${tag}`],
      )
    )[0]?.id as string;
    const supplier = (
      await rows<{ id: string }>(
        "INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone, address) VALUES ($1, $2, 'organization', $3, '0911111111', $4) RETURNING id",
        [orgId, supplierName, `secret-supplier-${tag}@example.test`, `Số 10 Đường NCC ${tag}`],
      )
    )[0]?.id as string;
    expect(customer).toBeTruthy();
    expect(supplier).toBeTruthy();

    const customerActivityNote = `Ghi chú nội bộ khách ${tag}`;
    const supplierActivityNote = `Ghi chú nội bộ NCC ${tag}`;
    const customerPrivateNoteTitle = `Tiêu đề ghi chú riêng khách ${tag}`;
    const customerPrivateNoteBody = `Nội dung ghi chú riêng tư khách ${tag}`;
    const supplierOrgNoteTitle = `Tiêu đề ghi chú gắn NCC ${tag}`;
    const supplierOrgNoteBody = `Nội dung ghi chú nội bộ NCC ${tag}`;
    await rows("INSERT INTO ludy_kernel.activity (org_id, record_type, record_id, kind, summary) VALUES ($1, 'kernel.party', $2, 'party.note', $3), ($1, 'kernel.party', $4, 'party.note', $5)", [
      orgId,
      customer,
      customerActivityNote,
      supplier,
      supplierActivityNote,
    ]);
    const custNoteId = (await rows<{ id: string }>("INSERT INTO ludy_notes.note (org_id, author_user_id, visibility, title, body) VALUES ($1, $2, 'private', $3, $4) RETURNING id", [orgId, owner, customerPrivateNoteTitle, customerPrivateNoteBody]))[0]?.id as string;
    const suppNoteId = (await rows<{ id: string }>("INSERT INTO ludy_notes.note (org_id, author_user_id, visibility, title, body) VALUES ($1, $2, 'org', $3, $4) RETURNING id", [orgId, owner, supplierOrgNoteTitle, supplierOrgNoteBody]))[0]?.id as string;
    await rows("INSERT INTO ludy_notes.link (org_id, note_id, target_type, target_id, party_id, created_by) VALUES ($1, $2, 'kernel.party', $3, $3, $4), ($1, $5, 'kernel.party', $6, $6, $4)", [
      orgId,
      custNoteId,
      customer,
      owner,
      suppNoteId,
      supplier,
    ]);

    const supplierBankName = `Ngân hàng NCC ${tag}`;
    const supplierHolder = `Chủ TK NCC ${tag}`;
    const supplierAccountNumber = tag === 'main' ? '4455669876' : '5566779875';
    const supplierLast4 = supplierAccountNumber.slice(-4);
    await rt.execute(
      'finance.supplier_bank_account.add',
      { partyId: supplier, bankName: supplierBankName, accountHolder: supplierHolder, accountNumber: supplierAccountNumber },
      { actor: mfaUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    const sealedSupplier = (await rows<{ number_sealed: string; account_holder_sealed: string; number_hash: string }>('SELECT number_sealed, account_holder_sealed, number_hash FROM ludy_finance.supplier_bank_account WHERE org_id = $1 AND party_id = $2', [orgId, supplier]))[0];
    expect(sealedSupplier).toBeTruthy();

    const grant = async (userId: string) => {
      const id = randomUUID();
      await rows(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by)
         VALUES ($1, $2, $3, $5, 'Test client', 'client.example.com', ARRAY['ludy.read'], $4, now(), now() + interval '30 days', $3)`,
        [orgId, id, userId, `oauth-${id}`, `client-${id}`],
      );
      return id;
    };
    const journalMemo = `Ghi chú bút toán ${tag}`;
    const journalText = `secret text ${tag}`;
    // One balanced entry on the default entity: Dr cash 111 / Cr revenue 511 (a receipt), Dr 131 / Cr 511 (a sale on credit), Dr 642 / Cr 331 (a bill not yet paid).
    const post = async (date: string, debit: string, credit: string, amount: string) =>
      admin(async (c) => {
        await c.query('BEGIN');
        const entry = randomUUID();
        await c.query(`INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, $2, $3, $6, 'finance.test', $4, $5)`, [orgId, entry, date, randomUUID(), entity, journalText]);
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id, memo) VALUES ($1, $2, 1, $3, $5, 0, $6, $7), ($1, $2, 2, $4, 0, $5, $6, $7)`,
          [orgId, entry, debit, credit, amount, entity, journalMemo],
        );
        await c.query(
          `INSERT INTO ludy_finance.period_balance_delta (org_id, legal_entity_id, entry_id, account_code, period_month, debit, credit, line_count)
           SELECT l.org_id, l.legal_entity_id, l.entry_id, l.account_code, pg_catalog.date_trunc('month', j.entry_date)::date,
                  pg_catalog.sum(l.debit), pg_catalog.sum(l.credit), pg_catalog.count(*)::int
           FROM ludy_finance.journal_line AS l
           JOIN ludy_finance.journal_entry AS j ON j.org_id = l.org_id AND j.id = l.entry_id
           WHERE l.org_id = $1::uuid AND l.entry_id = $2::uuid
           GROUP BY l.org_id, l.legal_entity_id, l.entry_id, l.account_code, pg_catalog.date_trunc('month', j.entry_date)::date
           ON CONFLICT (org_id, entry_id, account_code) DO NOTHING`,
          [orgId, entry],
        );
        await c.query('COMMIT');
      });
    // A sale or purchase document with its purchase_line description and balanced journal entry, in one transaction.
    const invoice = async (partyId: string, number: string, date: string, total: string, direction: 'sale' | 'purchase', lineDescription: string) =>
      admin(async (c) => {
        const doc = randomUUID();
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
           VALUES ($1, $2, $3, $4, $5, $6, 'VND', $7, 0, $7, $8, $9)`,
          [orgId, doc, partyId, `SECRETSERIES-${tag}`, number, date, total, direction, entity],
        );
        await c.query(
          `INSERT INTO ludy_finance.purchase_line (org_id, document_id, line_no, description, amount, ${direction === 'sale' ? 'credit_account' : 'debit_account'}, legal_entity_id)
           VALUES ($1, $2, 1, $3, $4, $5, $6)`,
          [orgId, doc, lineDescription, total, direction === 'sale' ? '511' : '156', entity],
        );
        const entry = randomUUID();
        await c.query(`INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, $2, $3, $6, 'finance.purchase_document', $4, $5)`, [orgId, entry, date, doc, entity, journalText]);
        const [debit, credit] = direction === 'sale' ? ['131', '511'] : ['156', '331'];
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id, memo) VALUES ($1, $2, 1, $5, $3, 0, $4, $6, $7), ($1, $2, 2, $8, 0, $3, $4, $6, $7)`,
          [orgId, entry, total, partyId, debit, entity, journalMemo, credit],
        );
        await c.query(
          `INSERT INTO ludy_finance.period_balance_delta (org_id, legal_entity_id, entry_id, account_code, period_month, debit, credit, line_count)
           SELECT l.org_id, l.legal_entity_id, l.entry_id, l.account_code, pg_catalog.date_trunc('month', j.entry_date)::date,
                  pg_catalog.sum(l.debit), pg_catalog.sum(l.credit), pg_catalog.count(*)::int
           FROM ludy_finance.journal_line AS l
           JOIN ludy_finance.journal_entry AS j ON j.org_id = l.org_id AND j.id = l.entry_id
           WHERE l.org_id = $1::uuid AND l.entry_id = $2::uuid
           GROUP BY l.org_id, l.legal_entity_id, l.entry_id, l.account_code, pg_catalog.date_trunc('month', j.entry_date)::date
           ON CONFLICT (org_id, entry_id, account_code) DO NOTHING`,
          [orgId, entry],
        );
        await c.query('COMMIT');
        return doc;
      });
    const secrets = [
      orgLabel,
      payToBank,
      payToNumber,
      customerName,
      `secret-customer-${tag}@example.test`,
      '0900000000',
      `Số 9 Đường Bí Mật ${tag}`,
      supplierName,
      `secret-supplier-${tag}@example.test`,
      '0911111111',
      `Số 10 Đường NCC ${tag}`,
      customerActivityNote,
      supplierActivityNote,
      customerPrivateNoteTitle,
      customerPrivateNoteBody,
      supplierOrgNoteTitle,
      supplierOrgNoteBody,
      supplierBankName,
      supplierHolder,
      supplierAccountNumber,
      sealedSupplier?.number_sealed ?? '',
      sealedSupplier?.account_holder_sealed ?? '',
      sealedSupplier?.number_hash ?? '',
      journalMemo,
      journalText,
      `SECRETSERIES-${tag}`,
    ];
    const read = async (userId: string, input: unknown = {}) => rt.query<Record<string, unknown>>('finance.mcp.overview', input, { actor: mcp(userId, await grant(userId)), orgId });
    return { orgId, entity, owner, admin: adminUser, member, branchAdmin, customer, supplier, supplierLast4, secrets, grant, post, invoice, read };
  }

  beforeAll(async () => {
    const rootClient = new pg.Client({ connectionString: ADMIN });
    await rootClient.connect();
    await rootClient.query(`CREATE DATABASE ${dbName}`);
    await rootClient.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const url = new URL(adminUrl);
    url.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    url.password = 'test-app-pw';
    pool = createDbPool({ connectionString: url.toString(), max: 4 }, dbIds);
    db = createDb(pool);
    const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, subjectVault, keyedHashRoots: [hashRoot] }).register({ commands: [...kernelCommands, ...financeCommands], queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries] });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const rootClient = new pg.Client({ connectionString: ADMIN });
    await rootClient.connect();
    await rootClient.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootClient.end();
  });

  it('returns the screen\'s own figures for the period and nothing else', async () => {
    const o = await org();
    const { today, month } = await dbDate();
    const firstOfMonth = `${month}-01`;
    await o.post(firstOfMonth, '111', '511', '5000000');
    await o.post(firstOfMonth, '131', '511', '2000000');
    await o.post(firstOfMonth, '642', '331', '800000');
    // Planted output VAT (#3912): a credit to 3331, which `outputVatUnsettled` must report as exactly this decimal string (the ledger's balance of 3331, not the VAT return's net tax).
    await o.post(firstOfMonth, '131', '3331', '700000');
    const screen = await rt.query<Record<string, unknown>>('finance.overview', { range: 'this_month', asOf: today }, { actor: user(o.owner), orgId: o.orgId });
    const seen = await o.read(o.owner, { range: 'this_month' });
    expect(Object.keys(seen).sort()).toEqual(KEYS);
    // The same range on the same books reads the same figures (posted on the 1st of the DB's Vietnam month with asOf = DB's today, so screen and tool share the exact same window).
    expect(seen.range).toBe('this_month');
    for (const key of ['cash', 'profit', 'receivables', 'payables'] as const) expect((seen[key] as { amount: string }).amount, key).toBe((screen[key] as { amount: string }).amount);
    expect(screen.profit).toMatchObject({ amount: '6200000' });
    expect(seen.profit).toMatchObject({ amount: '6200000' });
    // 2000000 of the sale plus the planted 700000 on 131.
    expect(screen.receivables).toMatchObject({ amount: '2700000' });
    expect(seen.receivables).toMatchObject({ amount: '2700000' });
    expect(seen.payables).toMatchObject({ amount: '800000' });
    expect(seen.cash).toMatchObject({ amount: '5000000' });
    const wire = JSON.stringify(seen);
    for (const secret of o.secrets) expect(wire, secret).not.toContain(secret);
    expect(wire.replace(UUID_RE, '')).not.toContain(o.supplierLast4);
    // The value and the type of the planted output VAT: the decimal string of the 3331 credit, every figure field a string (changePercent a string or null).
    const vat = seen.outputVatUnsettled as { amount: unknown; previous: unknown; change: unknown; changePercent: unknown };
    expect(vat.amount).toBe('700000');
    for (const field of [vat.amount, vat.previous, vat.change]) expect(typeof field).toBe('string');
    expect(vat.changePercent === null || typeof vat.changePercent === 'string').toBe(true);
    for (const key of ['cash', 'profit', 'receivables', 'payables', 'outputVatUnsettled']) expect(Object.keys(seen[key] as object).sort(), key).toEqual(FIGURE_KEYS);
    expect(seen).not.toHaveProperty('months');
    expect(seen).not.toHaveProperty('expenses');
  });

  it('never leaks bank accounts, invoice line descriptions, party notes, or another org\'s books across owner and admin grants (#3928)', async () => {
    const o = await org(false, 'main');
    const other = await org(false, 'other');
    const saleLine = 'Dòng hóa đơn bán bí mật main';
    const purchaseLine = 'Dòng hóa đơn mua bí mật main';
    const otherSaleLine = 'Dòng hóa đơn bán org khác';
    const otherPurchaseLine = 'Dòng hóa đơn mua org khác';
    await o.invoice(o.customer, 'S-PIN-1', daysAgo(2), '1500000', 'sale', saleLine);
    await o.invoice(o.supplier, 'B-PIN-1', daysAgo(2), '900000', 'purchase', purchaseLine);
    await other.invoice(other.customer, 'S-OTHER-1', daysAgo(2), '3300000', 'sale', otherSaleLine);
    await other.invoice(other.supplier, 'B-OTHER-1', daysAgo(2), '1200000', 'purchase', otherPurchaseLine);

    for (const actorId of [o.owner, o.admin]) {
      const seen = await o.read(actorId, { range: 'last_30_days' });
      expect(Object.keys(seen).sort()).toEqual(KEYS);
      expect(seen.receivables).toMatchObject({ amount: '1500000' });
      expect(seen.payables).toMatchObject({ amount: '900000' });
      const wire = JSON.stringify(seen);
      for (const secret of [...o.secrets, ...other.secrets, saleLine, purchaseLine, otherSaleLine, otherPurchaseLine]) {
        expect(wire, secret).not.toContain(secret);
      }
      const noUuids = wire.replace(UUID_RE, '');
      expect(noUuids).not.toContain(o.supplierLast4);
      expect(noUuids).not.toContain(other.supplierLast4);
    }
  });

  it('refuses an org with more than one legal entity, for the branch-scoped admin and for the owner alike, and never answers the part it sees', async () => {
    const o = await org(true);
    const { month } = await dbDate();
    await o.post(`${month}-01`, '111', '511', '5000000');
    // Both are refused by the entity count (the figures are one entity's, so with a second entity they are a part of the books); the scope check of wholeOrg is the guard for a grant that cannot see every entity.
    await expect(o.read(o.branchAdmin)).rejects.toMatchObject({ code: SIGNAL_PARTIAL_VIEW_CODE, status: 403 });
    await expect(o.read(o.owner)).rejects.toMatchObject({ code: SIGNAL_PARTIAL_VIEW_CODE, status: 403 });
  });

  it('refuses arguments outside the schema, a browser session, a grant without the scope and a member', async () => {
    const o = await org();
    await expect(o.read(o.owner, { range: 'forever' })).rejects.toBeTruthy();
    await expect(o.read(o.owner, { range: 'this_month', legalEntityId: randomUUID() })).rejects.toBeTruthy();
    await expect(rt.query('finance.mcp.overview', {}, { actor: user(o.owner), orgId: o.orgId })).rejects.toMatchObject({ status: 403 });
    await expect(rt.query('finance.mcp.overview', {}, { actor: mcp(o.owner, await o.grant(o.owner), ['ludy.other']), orgId: o.orgId })).rejects.toBeTruthy();
    // The grant of a member (only an owner or an admin may consent) is not in standing: the same 401 as for a grant that never existed.
    await expect(o.read(o.member)).rejects.toMatchObject({ status: 401, code: 'MCP_GRANT_INVALID' });
  });
});
