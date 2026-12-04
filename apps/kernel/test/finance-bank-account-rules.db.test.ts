// SPDX-License-Identifier: AGPL-3.0-only
// Learned bank-line account rules (issue #5427) on a real PostgreSQL 17 through the HTTP API and Runtime:
// - Approving a single-line voucher from an open bank line with no party using a valid non-custom chart account learns
//   a keyed hash rule in ludy_finance.bank_account_rule without keeping plaintext words.
// - Learned rules are checked first in finance.bank.account_suggestion and bank/accountSuggest (ahead of built-in
//   keywords and AI, working with AI off), for both money out and money in, and across TT133 and TT99 charts.
// - Reversing the teaching voucher stops the rule at read time and lets a later approval re-learn cleanly.
// - Two different accounts learned for the same key collide deterministically (suggesting neither) until resolved.
// - Custom sub-accounts, party vouchers, multi-line vouchers, and non-bank vouchers do not teach a rule.
// - Settings list/remove enforce org + le_scope, member read vs manager remove, R1 audit without key_hash, and DB constraints
//   (org_purge rule coverage and cleanup execution are verified in apps/kernel/test/org-purge.db.test.ts).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import { Runtime, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { normalizeStatementAmount, type BankAccountSuggestRead, type BankStatementRow } from '@ludy/kernel-contract';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-bank-account-rules-5427';
const ISSUER = 'ludy-auth';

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

interface Account {
  subject: string;
  email: string;
  session: string;
}

const account = (name: string): Account => ({ subject: randomUUID(), email: `${name}@bank-account-rules-5427.test`, session: randomUUID() });
const suite = ADMIN ? describe : describe.skip;

suite('learned bank line account rules (#5427)', () => {
  const dbName = `ludy_test_bank_account_rules_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let runtime: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();
  const owner = account('owner');
  const adminUser = account('admin');
  const member = account('member');
  const outsider = account('outsider');
  let org = { slug: '', orgId: '' };
  let other = { slug: '', orgId: '' };
  let defaultEntity = '';
  let tt99Entity = '';
  let ownerId = '';
  let partyId = '';
  const lineId: Record<string, string> = {};

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function tokenFor(who: Account, options: { mfa?: boolean } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const mfa = options.mfa ? { aal: 'aal2', amr: [{ method: 'totp', timestamp: now }] } : {};
    return new SignJWT({ role: 'authenticated', email: who.email, session_id: who.session, aal: 'aal1', is_anonymous: false, ...mfa })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(who.subject)
      .setIssuer(ISSUER)
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(SECRET));
  }

  async function rpc(path: string, token: string, input: unknown, slug: string | null = org.slug) {
    const response = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(slug ? { 'x-ludy-org': slug } : {}) },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: response.status, body: (body && 'json' in body ? body.json : body) as any };
  }

  let rowNo = 1;
  const row = (date: string, moneyOut: string, moneyIn: string, reference: string, description: string): BankStatementRow => ({
    rowNo: rowNo++,
    date,
    description,
    moneyIn: normalizeStatementAmount(moneyIn),
    moneyOut: normalizeStatementAmount(moneyOut),
    balance: '',
    reference,
  });

  const importLines = async (slug: string, who: Account, rows: BankStatementRow[], filename: string) =>
    rpc('bank/import', await tokenFor(who), { bankAccount: '1121', filename, rows, idempotencyKey: randomUUID() }, slug);

  const refresh = async () => {
    for (const r of await admin(async (c) => (await c.query<{ id: string; bank_ref: string }>('SELECT id, bank_ref FROM ludy_finance.bank_line WHERE bank_ref IS NOT NULL')).rows)) {
      lineId[r.bank_ref] = r.id;
    }
  };

  async function insertLine(ref: string, description: string, amount: string, entityId: string, orgId = org.orgId, date = '2026-11-05', bankAccount = '1121') {
    const { rows } = await admin((c) =>
      c.query<{ id: string }>(
        `INSERT INTO ludy_finance.bank_line (org_id, bank_account, import_id, position, value_date, description, amount, bank_ref, legal_entity_id)
         VALUES ($1, $2, $3, 1, $4, $5, $6, $7, $8) RETURNING id`,
        [orgId, bankAccount, randomUUID(), date, description, amount, ref, entityId],
      ),
    );
    lineId[ref] = String(rows[0]?.id);
    return lineId[ref];
  }

  async function approveBankVoucher(
    ref: string,
    opts: {
      type?: 'bank_debit' | 'bank_credit';
      date?: string;
      cashAccount?: string;
      lines: { account: string; amount: string }[];
      partyId?: string;
      legalEntityId?: string;
      description?: string;
      approver?: Account;
    },
  ) {
    const asked = await rpc('inbox/request', await tokenFor(member), {
      command: 'finance.voucher.record',
      input: {
        type: opts.type ?? 'bank_debit',
        date: opts.date ?? '2026-11-05',
        cashAccount: opts.cashAccount ?? '1121',
        description: opts.description ?? 'Phi giao dich ngan hang',
        lines: opts.lines,
        bankLineId: lineId[ref],
        ...(opts.partyId ? { partyId: opts.partyId } : {}),
        ...(opts.legalEntityId ? { legalEntityId: opts.legalEntityId } : {}),
      },
      idempotencyKey: randomUUID(),
    });
    expect(asked.status).toBe(200);
    const approved = await rpc('inbox/approve', await tokenFor(opts.approver ?? adminUser, { mfa: true }), {
      id: asked.body.proposalId,
      revision: 1,
      idempotencyKey: randomUUID(),
    });
    expect(approved.status).toBe(200);
    return approved.body as { voucherId: string; code: string; journalEntryId: string };
  }

  const readSuggest = async (ref: string, who = member, orgId = org.orgId) => {
    const uid = String((await rpc('me/get', await tokenFor(who), undefined, null)).body?.userId);
    return runtime.query<BankAccountSuggestRead>(
      'finance.bank.account_suggestion',
      { bankLineId: lineId[ref] },
      { actor: { type: 'user', userId: uid, aal: 'aal1', sessionId: who.session }, orgId },
    );
  };

  const rpcSuggest = async (ref: string, who = member, slug = org.slug) =>
    (await rpc('bank/accountSuggest', await tokenFor(who), { bankLineId: lineId[ref] }, slug)).body as {
      ai: string;
      suggestion: { account: string; name: string; source: string } | null;
    };

  const rules = async () => admin(async (c) => (await c.query('SELECT * FROM ludy_finance.bank_account_rule ORDER BY created_at')).rows);
  const listed = async (who = owner, legalEntityId?: string, slug = org.slug) =>
    (await rpc('bankAccountRules/list', await tokenFor(who), legalEntityId ? { legalEntityId } : undefined, slug)).body as any[];

  async function join(who: Account, role: string, slug: string) {
    const invite = await rpc('org/invite', await tokenFor(owner, { mfa: true }), { email: who.email, role }, slug);
    expect(invite.status).toBe(200);
    expect((await rpc('invites/accept', await tokenFor(who), { token: String(invite.body?.acceptPath).split('#')[1] }, null)).status).toBe(200);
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
    const login = (username: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = username;
      url.password = password;
      return url.toString();
    };
    const appUrl = login('ludy_app', 'test-app-pw');
    pool = createPool({ connectionString: appUrl, max: 6 });
    db = createDb(pool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    const config = loadConfig({ DATABASE_URL: appUrl, AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: ISSUER, AUTH_SESSION_CHECK: 'off', MIGRATIONS_DIR: MIGRATIONS, WEB_DIST: '/nonexistent' });
    app = createHttpApp({ config, runtime, store, authenticate: createAuthenticator(config, db), pool, aiEnabled: false });

    for (const who of [owner, adminUser, member, outsider]) expect((await rpc('me/get', await tokenFor(who), undefined, null)).status).toBe(200);
    const created = await rpc('org/create', await tokenFor(owner), { name: 'Công ty Quy Tắc TK Sao Kê', idempotencyKey: randomUUID() }, null);
    org = { slug: String(created.body?.slug), orgId: String(created.body?.orgId) };
    await join(adminUser, 'admin', org.slug);
    await join(member, 'member', org.slug);
    const second = await rpc('org/create', await tokenFor(outsider), { name: 'Công ty Độc Lập', idempotencyKey: randomUUID() }, null);
    other = { slug: String(second.body?.slug), orgId: String(second.body?.orgId) };

    defaultEntity = String((await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [org.orgId]))).rows[0]?.id);
    ownerId = String((await rpc('me/get', await tokenFor(owner), undefined, null)).body?.userId);
    tt99Entity = String(
      (await admin((c) => c.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh TT99', 'company', $2) RETURNING id`, [org.orgId, ownerId]))).rows[0]?.id,
    );
    await admin((c) =>
      c.query(`INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from) VALUES ($1, $2, 'tt99', '2026.1', '2026-01-01')`, [
        org.orgId,
        tt99Entity,
      ]),
    );
    partyId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, name) VALUES ($1, $2, 'Công ty Minh Anh')`,
        [org.orgId, partyId],
      ),
    );
    // Seed a custom sub-account to confirm !custom blocks learning.
    expect((await rpc('accounts/create', await tokenFor(owner, { mfa: true }), { parentCode: '6422', code: '6422.SUB', name: 'Phí ngân hàng riêng' })).status).toBe(200);

    expect(
      (
        await importLines(
          org.slug,
          member,
          [
            row('05/11/2026', '55.000', '', 'AR1', 'DICH VU CLOUD HOSTING CLOUDFLARE T11 FT2611'),
            row('06/11/2026', '55.000', '', 'AR2', 'DICH VU CLOUD HOSTING CLOUDFLARE T12 FT2699'),
            row('07/11/2026', '110.000', '', 'AR3', 'PHI DUY TRI TAI KHOAN DOANH NGHIEP T11'),
            row('08/11/2026', '110.000', '', 'AR4', 'PHI DUY TRI TAI KHOAN DOANH NGHIEP T12'),
            row('09/11/2026', '', '250.000', 'AR5', 'HOAN TIEN DICH VU VIEN THONG KY T10'),
            row('10/11/2026', '', '250.000', 'AR6', 'HOAN TIEN DICH VU VIEN THONG KY T11'),
            row('11/11/2026', '80.000', '', 'AR7', 'PHI CHUYEN KHOAN NOI BO RIENG SUBACCOUNT'),
            row('12/11/2026', '80.000', '', 'AR8', 'PHI CHUYEN KHOAN NOI BO RIENG SUBACCOUNT 2'),
            row('13/11/2026', '90.000', '', 'AR9', 'THANH TOAN DICH VU VAN CHUYEN CONG TY MINH ANH'),
            row('14/11/2026', '90.000', '', 'AR10', 'THANH TOAN DICH VU VAN CHUYEN CHIA HAI DONG'),
          ],
          'bank-account-rule-11.xlsx',
        )
      ).status,
    ).toBe(200);
    await refresh();
  }, 300_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('learns from an approved bank voucher with no party, stores only a keyed hash, and suggests deterministically with AI off', async () => {
    expect((await readSuggest('AR2')).learned).toBeNull();
    const voucher = await approveBankVoucher('AR1', { lines: [{ account: '635', amount: '55000' }] });
    const [rule] = await rules();
    expect(rule).toMatchObject({ account_code: '635', source_voucher_id: voucher.voucherId, legal_entity_id: defaultEntity });
    expect(rule.key_hash).toMatch(/^k1:[0-9a-f]{64}$/);
    expect(JSON.stringify(rule).toLowerCase()).not.toContain('cloudflare');

    const audit = await admin(
      async (c) => (await c.query<{ detail: Record<string, unknown> }>(`SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.voucher.record' AND outcome = 'ok'`, [org.orgId])).rows,
    );
    expect(audit.some((a) => a.detail.learned_bank_line_account_rule === rule.id)).toBe(true);
    expect(JSON.stringify(audit)).not.toContain('cloudflare');

    const read = await readSuggest('AR2');
    expect(read.learned).toMatchObject({ code: '635' });
    expect(await rpcSuggest('AR2')).toMatchObject({ ai: 'none', suggestion: { account: '635', source: 'learned' } });
  });

  it('gives learned rules precedence over built-in keywords', async () => {
    // Keyword list maps 'phi duy tri tai khoan' to 6422 on TT133; person chose 635 instead.
    expect((await readSuggest('AR4')).keyword?.code).toBe('6422');
    await approveBankVoucher('AR3', { date: '2026-11-07', lines: [{ account: '635', amount: '110000' }] });
    const read = await readSuggest('AR4');
    expect(read.learned?.code).toBe('635');
    expect(read.keyword?.code).toBe('6422');
    expect(await rpcSuggest('AR4')).toMatchObject({ ai: 'none', suggestion: { account: '635', source: 'learned' } });
  });

  it('learns and suggests for money-in lines too (711)', async () => {
    await approveBankVoucher('AR5', { type: 'bank_credit', date: '2026-11-09', lines: [{ account: '711', amount: '250000' }] });
    expect((await readSuggest('AR6')).learned?.code).toBe('711');
    expect(await rpcSuggest('AR6')).toMatchObject({ ai: 'none', suggestion: { account: '711', source: 'learned' } });
  });

  it('isolates learned rules across orgs and supports TT99 charts (6427) within legal_entity scope', async () => {
    await insertLine('XO1', 'DICH VU CLOUD HOSTING CLOUDFLARE T11', '-55000', String((await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [other.orgId]))).rows[0]?.id), other.orgId);
    expect((await readSuggest('XO1', outsider, other.orgId)).learned).toBeNull();
    expect(await listed(outsider, undefined, other.slug)).toEqual([]);

    await insertLine('T99_1', 'PHI DICH VU MANG DOANH NGHIEP THANG 11', '-120000', tt99Entity, org.orgId, '2026-11-05', '112');
    await insertLine('T99_2', 'PHI DICH VU MANG DOANH NGHIEP THANG 12', '-120000', tt99Entity, org.orgId, '2026-11-05', '112');
    await insertLine('T133_SAME', 'PHI DICH VU MANG DOANH NGHIEP THANG 12', '-120000', defaultEntity);
    const v99 = await approveBankVoucher('T99_1', { legalEntityId: tt99Entity, cashAccount: '112', lines: [{ account: '6427', amount: '120000' }] });
    expect((await readSuggest('T99_2')).learned?.code).toBe('6427');
    expect((await readSuggest('T133_SAME')).learned).toBeNull();
    expect((await listed(member, tt99Entity)).some((r) => r.accountCode === '6427' && r.voucher.voucherId === v99.voucherId)).toBe(true);

    // A scoped accountant limited to tt99Entity reads only tt99Entity rules under le_scope.
    const scoped = account('scoped');
    await rpc('me/get', await tokenFor(scoped), undefined, null);
    const scopedId = String((await rpc('me/get', await tokenFor(scoped), undefined, null)).body?.userId);
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')`, [org.orgId, scopedId]);
      await c.query(`INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)`, [org.orgId, scopedId, tt99Entity, ownerId]);
    });
    const scopedList = await listed(scoped, tt99Entity);
    expect(scopedList.some((r) => r.accountCode === '6427')).toBe(true);
    expect(scopedList.some((r) => r.accountCode === '635')).toBe(false);
    expect((await readSuggest('T99_2', scoped)).learned?.code).toBe('6427');
    await expect(readSuggest('T133_SAME', scoped)).rejects.toMatchObject({ code: 'BANK_LINE_NOT_FOUND' });
  });

  it('skips learning for custom sub-accounts, party vouchers, multi-line vouchers, and manual non-bank vouchers', async () => {
    const before = (await rules()).length;
    await approveBankVoucher('AR7', { date: '2026-11-11', lines: [{ account: '6422.SUB', amount: '80000' }] });
    await approveBankVoucher('AR9', { date: '2026-11-13', partyId, lines: [{ account: '331', amount: '90000' }] });
    await approveBankVoucher('AR10', {
      date: '2026-11-14',
      lines: [
        { account: '6422', amount: '50000' },
        { account: '635', amount: '40000' },
      ],
    });
    const manualReq = await rpc('inbox/request', await tokenFor(member), {
      command: 'finance.voucher.record',
      input: { type: 'bank_debit', date: '2026-11-14', cashAccount: '1121', description: 'Chi phi van phong bang tay', lines: [{ account: '6422', amount: '45000' }] },
      idempotencyKey: randomUUID(),
    });
    expect(manualReq.status).toBe(200);
    expect((await rpc('inbox/approve', await tokenFor(adminUser, { mfa: true }), { id: manualReq.body.proposalId, revision: 1, idempotencyKey: randomUUID() })).status).toBe(200);
    expect((await rules()).length).toBe(before);
    expect((await readSuggest('AR8')).learned).toBeNull();
  });

  it('stops teaching once the source voucher is reversed and cleanly re-learns the same account afterwards', async () => {
    await insertLine('REV_1', 'PHI HO SO NGAN HANG THANG 11', '-60000', defaultEntity);
    await insertLine('REV_2', 'PHI HO SO NGAN HANG THANG 12', '-60000', defaultEntity);
    await insertLine('REV_3', 'PHI HO SO NGAN HANG THANG 01', '-60000', defaultEntity);
    const v1 = await approveBankVoucher('REV_1', { lines: [{ account: '811', amount: '60000' }] });
    expect((await readSuggest('REV_2')).learned?.code).toBe('811');

    const revReq = await rpc('inbox/request', await tokenFor(member), {
      command: 'finance.journal.reverse',
      input: { entryId: v1.journalEntryId, entryDate: '2026-11-30', reason: 'Chọn nhầm tài khoản' },
      idempotencyKey: randomUUID(),
    });
    expect(revReq.status).toBe(200);
    expect((await rpc('inbox/approve', await tokenFor(adminUser, { mfa: true }), { id: revReq.body.proposalId, revision: 1, idempotencyKey: randomUUID() })).status).toBe(200);

    expect((await readSuggest('REV_2')).learned).toBeNull();
    expect((await listed(member)).some((r) => r.voucher.voucherId === v1.voucherId)).toBe(false);

    const v2 = await approveBankVoucher('REV_2', { lines: [{ account: '811', amount: '60000' }] });
    expect((await readSuggest('REV_3')).learned?.code).toBe('811');
    expect((await listed(member)).some((r) => r.voucher.voucherId === v2.voucherId)).toBe(true);
  });

  it('handles collisions deterministically and lets owners and admins remove rules with R1 audit', async () => {
    await insertLine('COL_1', 'DICH VU CONG TY ABC KY 1', '-75000', defaultEntity);
    await insertLine('COL_2', 'DICH VU CONG TY ABC KY 2', '-75000', defaultEntity);
    await insertLine('COL_3', 'DICH VU CONG TY ABC KY 3', '-75000', defaultEntity);
    const v1 = await approveBankVoucher('COL_1', { lines: [{ account: '6422', amount: '75000' }] });
    const v2 = await approveBankVoucher('COL_2', { lines: [{ account: '635', amount: '75000' }] });

    // Two distinct accounts for one key collide: learned returns null instead of guessing.
    expect((await readSuggest('COL_3')).learned).toBeNull();

    const items = await listed(member);
    const rule6422 = items.find((r) => r.voucher.voucherId === v1.voucherId);
    const rule635 = items.find((r) => r.voucher.voucherId === v2.voucherId);
    expect(rule6422).toMatchObject({ accountCode: '6422', confirmedBy: adminUser.email });
    expect(rule635).toMatchObject({ accountCode: '635', confirmedBy: adminUser.email });
    expect(JSON.stringify(items).toLowerCase()).not.toContain('dich vu cong ty abc');

    // Members cannot remove; owners/admins remove as R1 audited without key_hash; removing one resolves collision.
    expect((await rpc('bankAccountRules/remove', await tokenFor(member), { id: rule6422.id })).status).toBe(403);
    expect((await rpc('bankAccountRules/remove', await tokenFor(owner, { mfa: true }), { id: rule6422.id })).status).toBe(200);
    expect((await rpc('bankAccountRules/remove', await tokenFor(owner, { mfa: true }), { id: rule6422.id })).body).toMatchObject({ code: 'RULE_NOT_FOUND' });

    expect((await readSuggest('COL_3')).learned?.code).toBe('635');
    // Admins can remove rules too.
    expect((await rpc('bankAccountRules/remove', await tokenFor(adminUser, { mfa: true }), { id: rule635.id })).status).toBe(200);
    expect((await readSuggest('COL_3')).learned).toBeNull();

    const removeAudit = await admin(
      async (c) => (await c.query<{ detail: Record<string, unknown> }>(`SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.bank_account_rule.remove' AND outcome = 'ok'`, [org.orgId])).rows,
    );
    expect(removeAudit).toHaveLength(2);
    expect(removeAudit.some((a) => a.detail.ruleId === rule6422.id && a.detail.accountCode === '6422' && a.detail.sourceVoucherId === v1.voucherId)).toBe(true);
    expect(removeAudit.some((a) => a.detail.ruleId === rule635.id && a.detail.accountCode === '635' && a.detail.sourceVoucherId === v2.voucherId)).toBe(true);
    expect(JSON.stringify(removeAudit)).not.toMatch(/k1:/);
  });

  it('enforces DB invariants: hash context, REVOKE UPDATE, chart validity trigger, legal_entity_fill, and non-redundant indexes', async () => {
    const [rule] = await rules();
    const asTenant = async (sqlText: string, params: unknown[] = []) => {
      const client = new pg.Client({ connectionString: new URL(adminUrl).toString().replace(/\/\/[^@]*@/, '//ludy_app:test-app-pw@') });
      await client.connect();
      try {
        return await client.query(sqlText, params);
      } finally {
        await client.end();
      }
    };
    await expect(asTenant(`SELECT ludy_finance.bank_account_rule_hash(1, 'x')`)).rejects.toThrow(/NO_CONTEXT/);
    await expect(asTenant(`UPDATE ludy_finance.bank_account_rule SET account_code = '635' WHERE id = $1`, [rule.id])).rejects.toThrow(/permission denied/);
    await expect(
      admin((c) =>
        c.query(`INSERT INTO ludy_finance.bank_account_rule (org_id, key_hash, key_version, account_code, source_voucher_id) VALUES ($1, $2, 1, '6422.SUB', $3)`, [
          org.orgId,
          `k1:${'a'.repeat(64)}`,
          rule.source_voucher_id,
        ]),
      ),
    ).rejects.toThrow(/foreign key check/);
    expect(
      await admin(
        async (c) => (await c.query(`SELECT 1 FROM ludy_finance.bank_account_rule r JOIN ludy_finance.cash_voucher v ON v.org_id = r.org_id AND v.id = r.source_voucher_id WHERE r.legal_entity_id <> v.legal_entity_id`)).rowCount,
      ),
    ).toBe(0);
    const indexes = await admin(
      async (c) =>
        (
          await c.query<{ indexname: string }>(
            `SELECT indexname FROM pg_catalog.pg_indexes WHERE schemaname = 'ludy_finance' AND tablename = 'bank_account_rule'`,
          )
        ).rows.map((r) => r.indexname),
    );
    expect(indexes).toContain('bank_account_rule_key_uq');
    expect(indexes).not.toContain('bank_account_rule_lookup_idx');
  });
});
