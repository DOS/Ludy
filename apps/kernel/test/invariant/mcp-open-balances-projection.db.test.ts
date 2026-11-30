// SPDX-License-Identifier: AGPL-3.0-only
// The privacy pin of `finance.mcp.open_balances` (#3849, tool 2; Accounting PO's binding condition on #3907, widened in #3928): per party exactly its id, its name, the open amount, the five age buckets and the count of
// open invoices, for receivables and for payables, and nothing else: no email, phone, address, org or supplier bank detail (`payTo` / `supplier_bank_account`), invoice series, number or line description,
// no party note or journal text, and nothing of another org. A partial view of the books and an org with more than one legal entity are refused; a browser session, a grant without the scope and a member are refused.
// Part of the invariant suite: its fixtures are its own. The product flow stays in apps/kernel/test/mcp-open-balances.db.test.ts.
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
const ROW_KEYS = ['buckets', 'invoiceCount', 'name', 'open', 'partyId'];
const BUCKET_KEYS = ['d1to30', 'd31to60', 'd61to90', 'notYet', 'over90'];
const TOP_KEYS = ['asOf', 'basis', 'parties', 'side', 'total', 'truncated'];
const DAY_MS = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY_MS).toISOString().slice(0, 10);
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

suite('the privacy pin of finance.mcp.open_balances (#3849)', () => {
  const dbName = `ludy_test_mcp_balances_pin_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const hashRoot = { id: 'k-balances-1', key: randomBytes(32) };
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
    const orgLabel = `Org ${randomUUID().slice(0, 6)} Chủ TK PayTo ${tag}`;
    const { orgId } = await createOrg(rt, user(owner), orgLabel);
    const [member, adminUser, branchAdmin] = [await identity('member'), await identity('admin'), await identity('branch')];
    const entity = (await rows<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))[0]?.id as string;
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'admin'), ($1, $4, 'admin')", [orgId, member, adminUser, branchAdmin]);
    if (withBranch) {
      const branch = (await rows<{ id: string }>("INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh', 'branch', $2) RETURNING id", [orgId, owner]))[0]?.id as string;
      await rows("INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)", [orgId, branchAdmin, branch, owner]);
    }
    // Planted on purpose (#3928 F1): org bank account number and holder (payTo).
    const payToBank = `Ngân hàng PayTo ${tag}`;
    const payToNumber = tag === 'main' ? '4455667788' : '5566778899';
    await rows("INSERT INTO ludy_finance.org_account (org_id, code, name, parent_code, root_code) VALUES ($1, '1121.PAYTO', $2, '1121', '1121')", [orgId, payToBank]);
    await rows("INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number) VALUES ($1, $2, '1121.PAYTO', $3)", [orgId, entity, payToNumber]);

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
    const supplierBank = async (partyId: string, accountNumber = tag === 'main' ? '4455669876' : '5566779875') => {
      const bankName = `Ngân hàng NCC ${tag}`;
      const accountHolder = `Chủ TK NCC ${tag}`;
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
    const seriesSecret = tag === 'main' ? 'SECRETSERIES' : `SECRETSERIES-${tag}`;
    const journalText = tag === 'main' ? 'secret text' : `secret text ${tag}`;
    const journalMemo = `Ghi chú bút toán ${tag}`;
    // A sale (Dr 131 / Cr 511) or a purchase (Dr 156 / Cr 331) with its purchase line and balanced entry, in one transaction.
    async function invoice(partyId: string, number: string, date: string, total: string, direction: 'sale' | 'purchase' = 'sale', lineDescription = `Mô tả dòng hóa đơn ${direction} ${tag}`): Promise<string> {
      const doc = randomUUID();
      await admin(async (c) => {
        await c.query('BEGIN');
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
           VALUES ($1, $2, $3, $9, $4, $5, 'VND', $6, 0, $6, $7, $8)`,
          [orgId, doc, partyId, number, date, total, direction, entity, seriesSecret],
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
      orgLabel,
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
      seriesSecret,
      journalText,
      journalMemo,
    ];
    const read = async (userId: string, input: unknown) => rt.query<Record<string, unknown>>('finance.mcp.open_balances', input, { actor: mcp(userId, await grant(userId)), orgId });
    return { orgId, owner, admin: adminUser, member, branchAdmin, grant, party, supplierBank, invoice, secrets, read };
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

  it('returns exactly the projected keys for receivables and payables, with no contact, bank, line, party note or cross-org detail across grants', async () => {
    const o = await org(false, 'main');
    const other = await org(false, 'other');
    const [customer, supplier] = [await o.party('Khách hàng'), await o.party('Nhà cung cấp')];
    const [otherCustomer, otherSupplier] = [await other.party('Khách org khác'), await other.party('NCC org khác')];
    const mainBank = await o.supplierBank(supplier);
    const otherBank = await other.supplierBank(otherSupplier);
    const saleLine = 'Mô tả dòng hóa đơn bán bí mật';
    const purchaseLine = 'Mô tả dòng hóa đơn mua bí mật';
    const otherLine = 'Mô tả dòng hóa đơn org khác';
    await o.invoice(customer, 'S1', daysAgo(45), '1000000', 'sale', saleLine);
    await o.invoice(supplier, 'B1', daysAgo(45), '800000', 'purchase', purchaseLine);
    await other.invoice(otherCustomer, 'S-OTHER', daysAgo(45), '2500000', 'sale', otherLine);
    await other.invoice(otherSupplier, 'B-OTHER', daysAgo(45), '1900000', 'purchase', otherLine);

    const plantedSecrets = [
      ...o.secrets,
      ...other.secrets,
      mainBank.bankName,
      mainBank.accountHolder,
      mainBank.accountNumber,
      mainBank.numberSealed,
      mainBank.holderSealed,
      mainBank.numberHash,
      otherBank.bankName,
      otherBank.accountHolder,
      otherBank.accountNumber,
      otherBank.numberSealed,
      otherBank.holderSealed,
      otherBank.numberHash,
      saleLine,
      purchaseLine,
      otherLine,
      'Khách org khác',
      'NCC org khác',
      otherCustomer,
      otherSupplier,
    ];

    for (const actorId of [o.owner, o.admin]) {
      for (const side of ['receivable', 'payable'] as const) {
        const out = await o.read(actorId, { side });
        expect(Object.keys(out).sort(), side).toEqual(TOP_KEYS);
        const parties = out.parties as Array<{ buckets: object }>;
        expect(parties.length, side).toBe(1);
        for (const row of parties) {
          expect(Object.keys(row).sort(), side).toEqual(ROW_KEYS);
          expect(Object.keys(row.buckets).sort(), side).toEqual(BUCKET_KEYS);
        }
        const wire = JSON.stringify(out);
        for (const secret of plantedSecrets) expect(wire, `${actorId} ${side} ${secret}`).not.toContain(secret);
        const noUuids = wire.replace(UUID_RE, '');
        expect(noUuids).not.toContain(mainBank.last4);
        expect(noUuids).not.toContain(otherBank.last4);
      }
    }
  });

  it('refuses a partial view, an org with several legal entities, a browser session, a grant without the scope and a member', async () => {
    const o = await org(true);
    await expect(o.read(o.branchAdmin, { side: 'payable' })).rejects.toMatchObject({ code: SIGNAL_PARTIAL_VIEW_CODE, status: 403 });
    await expect(o.read(o.owner, { side: 'payable' })).rejects.toMatchObject({ code: SIGNAL_PARTIAL_VIEW_CODE, status: 403 });
    const plain = await org();
    await expect(rt.query('finance.mcp.open_balances', { side: 'payable' }, { actor: user(plain.owner), orgId: plain.orgId })).rejects.toMatchObject({ status: 403 });
    const noScope = await rt.query('finance.mcp.open_balances', { side: 'payable' }, { actor: mcp(plain.owner, await plain.grant(plain.owner), ['ludy.other']), orgId: plain.orgId }).then(() => null, (e: { status?: number; details?: unknown }) => e);
    expect([noScope?.status, noScope?.details]).toEqual([403, expect.objectContaining({ rule: 'mcp_scope' })]);
    await expect(plain.read(plain.member, { side: 'payable' })).rejects.toMatchObject({ status: 401, code: 'MCP_GRANT_INVALID' });
  });
});
