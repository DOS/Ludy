// SPDX-License-Identifier: AGPL-3.0-only
// The privacy pin of `finance.mcp.payment_reminder` (#3849, tool 3; Accounting PO's binding condition on #3907, widened in #3928 and #3946 F4): the answer is exactly the keys below (the customer's name,
// the notice level and language, the currency, the overdue invoices with their series, number, dates and amount due, the total and the fixed words) and nothing else: no customer email, phone or address,
// no `payTo` bank account id, bank name or number, no `supplier_bank_account` detail, no invoice line description, no party note or journal text, and another org's customer or supplier always answers
// `NOTHING_OVERDUE` with zero data leaked. A partial view of the books and an org with more than one legal entity are refused; a browser session, a grant without the scope and a member are refused.
// Part of the invariant suite: its fixtures are its own. The product flow stays in apps/kernel/test/mcp-payment-reminder.db.test.ts.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { SIGNAL_PARTIAL_VIEW_CODE } from '@ludy/kernel-contract';
import { CredentialVault, DomainError, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey, type UserActor } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const TOP_KEYS = ['currency', 'invoiceCount', 'invoices', 'lang', 'level', 'name', 'partyId', 'total', 'words'];
const INVOICE_KEYS = ['amountDue', 'date', 'daysOverdue', 'dueDate', 'number', 'series'];
const WORD_KEYS = ['closing', 'greeting', 'lead', 'subject'];
const DAY_MS = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY_MS).toISOString().slice(0, 10);
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

suite('the privacy pin of finance.mcp.payment_reminder (#3849)', () => {
  const dbName = `ludy_test_mcp_reminder_pin_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const hashRoot = { id: 'k-reminder-1', key: randomBytes(32) };
  const user = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const mfaUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) });
  const mcp = (userId: string, grantId: string, scopes: readonly string[] = ['ludy.read']): UserActor => ({ ...user(userId), mcp: { grantId, clientId: 'client-1', clientName: 'Test client', scopes } });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = createDbClient({ connectionString: adminUrl }, dbIds, { canonicalizeCatalog: false });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => admin(async (c) => (await c.query<T>(text, params)).rows);
  const identity = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@balances.test`, name: null }) as Promise<string>;

  async function org(withBranch = false, tag = 'main') {
    const owner = await identity('owner');
    const orgLabel = `Org Pin ${tag}`;
    const { orgId } = await createOrg(rt, user(owner), orgLabel);
    const [member, adminUser, branchAdmin] = [await identity('member'), await identity('admin'), await identity('branch')];
    const entity = (await rows<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))[0]?.id as string;
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'admin'), ($1, $4, 'admin')", [orgId, member, adminUser, branchAdmin]);
    if (withBranch) {
      const branch = (await rows<{ id: string }>("INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh', 'branch', $2) RETURNING id", [orgId, owner]))[0]?.id as string;
      await rows("INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)", [orgId, branchAdmin, branch, owner]);
    }
    // Planted on purpose: the org's bank account (payTo) that a screen reminder mail names, which a grant must never read.
    const payToBank = `Ngân hàng PayTo ${tag}`;
    const payToNumber = tag === 'main' ? '4455667788' : '5566778899';
    await rows("INSERT INTO ludy_finance.org_account (org_id, code, name, parent_code, root_code) VALUES ($1, '1121.PAYTO', $2, '1121', '1121')", [orgId, payToBank]);
    const payToId = (
      await rows<{ id: string }>(
        "INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number) VALUES ($1, $2, '1121.PAYTO', $3) RETURNING id",
        [orgId, entity, payToNumber],
      )
    )[0]?.id as string;

    const grant = async (userId: string) => {
      const id = randomUUID();
      await rows(
        `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by)
         VALUES ($1, $2, $3, $5, 'Test client', 'client.example.com', ARRAY['ludy.read'], $4, now(), now() + interval '30 days', $3)`,
        [orgId, id, userId, `oauth-${id}`, `client-${id}`],
      );
      return id;
    };
    const emailSecret = tag === 'main' ? 'secret-contact@example.test' : `secret-contact-${tag}@example.test`;
    const addressSecret = tag === 'main' ? 'Số 9 Đường Bí Mật' : `Số 9 Đường Bí Mật ${tag}`;
    const activityNoteSecret = `Ghi chú nội bộ đối tác ${tag}`;
    const privateNoteTitle = `Tiêu đề ghi chú riêng đối tác ${tag}`;
    const privateNoteBody = `Nội dung ghi chú riêng đối tác ${tag}`;
    const orgNoteTitle = `Tiêu đề ghi chú gắn đối tác ${tag}`;
    const orgNoteBody = `Nội dung ghi chú nội bộ đối tác ${tag}`;

    // Planted on purpose: what a grant must never read (contact details and party notes).
    const party = async (name: string) => {
      const id = await rows<{ id: string }>(
        "INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone, address) VALUES ($1, $2, 'organization', $3, '0900000000', $4) RETURNING id",
        [orgId, name, emailSecret, addressSecret],
      ).then((r) => (r[0] as { id: string }).id);
      await rows("INSERT INTO ludy_kernel.activity (org_id, record_type, record_id, kind, summary) VALUES ($1, 'kernel.party', $2, 'party.note', $3)", [orgId, id, activityNoteSecret]);
      const privNoteId = (await rows<{ id: string }>("INSERT INTO ludy_notes.note (org_id, author_user_id, visibility, title, body) VALUES ($1, $2, 'private', $3, $4) RETURNING id", [orgId, owner, privateNoteTitle, privateNoteBody]))[0]?.id as string;
      const orgNoteId = (await rows<{ id: string }>("INSERT INTO ludy_notes.note (org_id, author_user_id, visibility, title, body) VALUES ($1, $2, 'org', $3, $4) RETURNING id", [orgId, owner, orgNoteTitle, orgNoteBody]))[0]?.id as string;
      await rows("INSERT INTO ludy_notes.link (org_id, note_id, target_type, target_id, party_id, created_by) VALUES ($1, $2, 'kernel.party', $3, $3, $4), ($1, $5, 'kernel.party', $3, $3, $4)", [
        orgId,
        privNoteId,
        id,
        owner,
        orgNoteId,
      ]);
      return id;
    };
    const supplierBank = async (partyId: string, accountNumber: string, suffix = tag) => {
      const bankName = `Ngân hàng NCC ${suffix}`;
      const accountHolder = `Chủ TK NCC ${suffix}`;
      await rt.execute(
        'finance.supplier_bank_account.add',
        { partyId, bankName, accountHolder, accountNumber },
        { actor: mfaUser(owner), orgId, idempotencyKey: randomUUID() },
      );
      const stored = (await rows<{ number_sealed: string; account_holder_sealed: string; number_hash: string }>('SELECT number_sealed, account_holder_sealed, number_hash FROM ludy_finance.supplier_bank_account WHERE org_id = $1 AND party_id = $2', [orgId, partyId]))[0];
      expect(stored?.number_sealed).toBeTruthy();
      expect(stored?.account_holder_sealed).toBeTruthy();
      expect(stored?.number_hash).toBeTruthy();
      return { bankName, accountHolder, accountNumber, last4: accountNumber.slice(-4), numberSealed: stored?.number_sealed ?? '', holderSealed: stored?.account_holder_sealed ?? '', numberHash: stored?.number_hash ?? '' };
    };
    const journalText = tag === 'main' ? 'secret text' : `secret text ${tag}`;
    const journalMemo = `Ghi chú bút toán ${tag}`;
    // A sale (Dr 131 / Cr 511) or a purchase (Dr 156 / Cr 331) with its purchase line and balanced entry, in one transaction.
    async function invoice(partyId: string, number: string, date: string, total: string, direction: 'sale' | 'purchase' = 'sale', lineDescription = `Mô tả dòng hóa đơn ${direction} ${tag}`): Promise<string> {
      const doc = randomUUID();
      await admin(async (c) => {
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
           VALUES ($1, $2, $3, 'SECRETSERIES', $4, $5, 'VND', $6, 0, $6, $7, $8)`,
          [orgId, doc, partyId, number, date, total, direction, entity],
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
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id, memo) VALUES ($1, $2, 1, $5, $3, 0, $4, $6, $8), ($1, $2, 2, $7, 0, $3, $4, $6, $8)`,
          [orgId, entry, total, partyId, debit, entity, credit, journalMemo],
        );
        await c.query('COMMIT');
      });
      return doc;
    }
    const secrets = [
      payToId,
      payToBank,
      payToNumber,
      emailSecret,
      '0900000000',
      addressSecret,
      activityNoteSecret,
      privateNoteTitle,
      privateNoteBody,
      orgNoteTitle,
      orgNoteBody,
      journalText,
      journalMemo,
    ];
    const read = async (userId: string, input: unknown) => rt.query<Record<string, unknown>>('finance.mcp.payment_reminder', input, { actor: mcp(userId, await grant(userId)), orgId });
    return { orgId, orgLabel, owner, admin: adminUser, member, branchAdmin, grant, party, supplierBank, invoice, secrets, read };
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
    pool = createDbPool({ connectionString: url.toString(), max: 4 }, dbIds, { canonicalizeCatalog: false });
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

  it('returns exactly the projected keys, with no contact, payTo, supplier bank, line, party note or journal detail across grants', async () => {
    const o = await org(false, 'main');
    const p = await o.party('Khách hàng');
    const supplier = await o.party('NCC bí mật');
    const custBank = await o.supplierBank(p, '4455669876', 'cust');
    const suppBank = await o.supplierBank(supplier, '4455669873', 'supp');
    const saleLine = 'Mô tả dòng hóa đơn bán bí mật';
    const purchaseLine = 'Mô tả dòng hóa đơn mua bí mật';
    await o.invoice(p, 'S1', daysAgo(90), '1000000', 'sale', saleLine);
    await o.invoice(supplier, 'B1', daysAgo(90), '800000', 'purchase', purchaseLine);

    const plantedSecrets = [
      ...o.secrets,
      'NCC bí mật',
      supplier,
      custBank.bankName,
      custBank.accountHolder,
      custBank.accountNumber,
      custBank.numberSealed,
      custBank.holderSealed,
      custBank.numberHash,
      suppBank.bankName,
      suppBank.accountHolder,
      suppBank.accountNumber,
      suppBank.numberSealed,
      suppBank.holderSealed,
      suppBank.numberHash,
      saleLine,
      purchaseLine,
    ];

    for (const actorId of [o.owner, o.admin]) {
      const out = await o.read(actorId, { partyId: p });
      expect(Object.keys(out).sort()).toEqual(TOP_KEYS);
      expect(out).not.toHaveProperty('payTo');
      expect(Object.keys((out.invoices as object[])[0] as object).sort()).toEqual(INVOICE_KEYS);
      expect(Object.keys(out.words as object).sort()).toEqual(WORD_KEYS);
      const wire = JSON.stringify(out);
      for (const secret of plantedSecrets) expect(wire, `${actorId} ${secret}`).not.toContain(secret);
      const noUuids = wire.replace(UUID_RE, '');
      expect(noUuids).not.toContain(custBank.last4);
      expect(noUuids).not.toContain(suppBank.last4);
    }
  });

  it('answers NOTHING_OVERDUE and leaks zero data for another org\'s customer, paused customer, or supplier, or for the same org\'s supplier (#3928, #3946 F4)', async () => {
    const o = await org(false, 'main');
    const other = await org(false, 'other');
    const ownCustomer = await o.party('Khách nội bộ');
    await o.invoice(ownCustomer, 'OWN-1', daysAgo(90), '1000000', 'sale', 'Dòng nội bộ');
    const ownSupplier = await o.party('NCC nội bộ');
    const ownSuppBank = await o.supplierBank(ownSupplier, '4455669873', 'own-supp');
    await o.invoice(ownSupplier, 'OWN-B1', daysAgo(90), '800000', 'purchase', 'Dòng mua nội bộ');

    const otherCustomer = await other.party('Khách org khác');
    const otherPausedCustomer = await other.party('Khách org khác tạm dừng');
    const otherSupplier = await other.party('NCC org khác');
    const otherSuppBank = await other.supplierBank(otherSupplier, '5566779875', 'other-supp');
    await other.invoice(otherCustomer, 'OTHER-S1', daysAgo(90), '3200000', 'sale', 'Dòng bán org khác');
    await other.invoice(otherPausedCustomer, 'OTHER-S2', daysAgo(90), '1500000', 'sale', 'Dòng bán org khác tạm dừng');
    await rows("INSERT INTO ludy_finance.customer_collection (org_id, party_id, paused_until) VALUES ($1, $2, $3::date)", [other.orgId, otherPausedCustomer, daysAgo(-10)]);
    await other.invoice(otherSupplier, 'OTHER-B1', daysAgo(90), '2100000', 'purchase', 'Dòng mua org khác');

    const leakedMarkers = [
      ...other.secrets,
      other.orgLabel,
      'Khách org khác',
      'Khách org khác tạm dừng',
      'NCC org khác',
      'OTHER-S1',
      'OTHER-S2',
      'OTHER-B1',
      'Dòng bán org khác',
      'Dòng bán org khác tạm dừng',
      'Dòng mua org khác',
      'NCC nội bộ',
      'OWN-B1',
      'Dòng mua nội bộ',
      ownSuppBank.bankName,
      ownSuppBank.accountHolder,
      ownSuppBank.accountNumber,
      otherSuppBank.bankName,
      otherSuppBank.accountHolder,
      otherSuppBank.accountNumber,
    ];

    for (const actorId of [o.owner, o.admin]) {
      for (const targetPartyId of [otherCustomer, otherPausedCustomer, otherSupplier, ownSupplier]) {
        const error = await o.read(actorId, { partyId: targetPartyId }).then(
          () => null,
          (e: unknown) => e,
        );
        expect(error, `${actorId} ${targetPartyId}`).toBeInstanceOf(DomainError);
        expect(error, `${actorId} ${targetPartyId}`).toMatchObject({ code: 'NOTHING_OVERDUE', status: 409 });
        const serialized = JSON.stringify({
          error,
          message: (error as DomainError).message,
          details: (error as DomainError).details ?? null,
        });
        for (const marker of leakedMarkers) expect(serialized, `${targetPartyId} ${marker}`).not.toContain(marker);
      }
    }
  });

  it('refuses a partial view, an org with several legal entities, a browser session, a grant without the scope and a member', async () => {
    const o = await org(true);
    const p = await o.party('A');
    await o.invoice(p, '1', daysAgo(90), '1000000');
    await expect(o.read(o.branchAdmin, { partyId: p })).rejects.toMatchObject({ code: SIGNAL_PARTIAL_VIEW_CODE, status: 403 });
    await expect(o.read(o.owner, { partyId: p })).rejects.toMatchObject({ code: SIGNAL_PARTIAL_VIEW_CODE, status: 403 });
    const plain = await org();
    const q = await plain.party('C');
    await plain.invoice(q, '1', daysAgo(90), '1000000');
    await expect(rt.query('finance.mcp.payment_reminder', { partyId: q }, { actor: user(plain.owner), orgId: plain.orgId })).rejects.toMatchObject({ status: 403 });
    await expect(rt.query('finance.mcp.payment_reminder', { partyId: q }, { actor: mcp(plain.owner, await plain.grant(plain.owner), ['ludy.other']), orgId: plain.orgId })).rejects.toBeTruthy();
    await expect(plain.read(plain.member, { partyId: q })).rejects.toMatchObject({ status: 401, code: 'MCP_GRANT_INVALID' });
  });
});
