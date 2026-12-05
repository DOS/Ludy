// SPDX-License-Identifier: AGPL-3.0-only
// Learned bank-line rules (issue #2402, part 2 of #2385) on a real PostgreSQL 17, through the HTTP API: the voucher of a bank
// line whose party a person chose by hand teaches a rule when it is approved, the next statement's matcher suggests that party
// with the reason `learned`, a suggestion the person took teaches nothing, two parties on one key are never a clean line, the
// rule lives only in its org, is removed by owners and admins, and holds no readable text of the line.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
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
import { normalizeStatementAmount, type BankStatementRow } from '@ludy/kernel-contract';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-bank-party-rules-2402';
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

const account = (name: string): Account => ({ subject: randomUUID(), email: `${name}@bank-party-rules-2402.test`, session: randomUUID() });
const suite = ADMIN ? describe : describe.skip;

suite('learned bank line rules (#2402)', () => {
  const dbName = `ludy_test_bank_party_rules_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  const alpha = randomUUID();
  const beta = randomUUID();
  const hoaBinh = randomUUID();
  const lineId: Record<string, string> = {};
  let ownerId = '';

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
  const row = (date: string, moneyOut: string, reference: string, description: string, counterpartyAccount?: string): BankStatementRow => ({
    rowNo: rowNo++,
    date,
    description,
    moneyIn: normalizeStatementAmount(''),
    moneyOut: normalizeStatementAmount(moneyOut),
    balance: '',
    reference,
    ...(counterpartyAccount ? { counterpartyAccount } : {}),
  });
  const importLines = async (slug: string, who: Account, rows: BankStatementRow[], filename: string) =>
    rpc('bank/import', await tokenFor(who), { bankAccount: '1121', filename, rows, idempotencyKey: randomUUID() }, slug);
  const refresh = async () => {
    for (const r of await admin(async (c) => (await c.query<{ id: string; bank_ref: string }>('SELECT id, bank_ref FROM ludy_finance.bank_line WHERE bank_ref IS NOT NULL')).rows)) lineId[r.bank_ref] = r.id;
  };
  const suggestion = async (ref: string, slug = org.slug, who = member) => (await rpc('bank/lineVoucher', await tokenFor(who), { bankLineId: lineId[ref] }, slug)).body;
  // The voucher of a line, asked for by a member and approved by the admin (four-eyes), with the party chosen as given.
  async function matchByHand(ref: string, date: string, partyId: string, amount: string, matchedBy?: Record<string, unknown>) {
    const asked = await rpc('inbox/request', await tokenFor(member), {
      command: 'finance.voucher.record',
      input: { type: 'bank_debit', date, cashAccount: '1121', partyId, description: 'Trả tiền hàng', lines: [{ account: '331', amount }], bankLineId: lineId[ref], ...(matchedBy ? { matchedBy } : {}) },
      idempotencyKey: randomUUID(),
    });
    expect(asked.status).toBe(200);
    const approved = await rpc('inbox/approve', await tokenFor(adminUser, { mfa: true }), { id: asked.body.proposalId, revision: 1, idempotencyKey: randomUUID() });
    expect(approved.status).toBe(200);
    return approved.body as { voucherId: string; code: string; journalEntryId: string };
  }
  const rules = async () => admin(async (c) => (await c.query('SELECT * FROM ludy_finance.bank_party_rule ORDER BY created_at')).rows);
  const listed = async (who = owner, slug = org.slug) => (await rpc('bankPartyRules/list', await tokenFor(who), undefined, slug)).body as any[];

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
    ownerId = String((await rpc('me/get', await tokenFor(owner), undefined, null)).body?.userId);
    const created = await rpc('org/create', await tokenFor(owner), { name: 'Công ty Quy Tắc Sao Kê', idempotencyKey: randomUUID() }, null);
    org = { slug: String(created.body?.slug), orgId: String(created.body?.orgId) };
    await join(adminUser, 'admin', org.slug);
    await join(member, 'member', org.slug);
    const second = await rpc('org/create', await tokenFor(outsider), { name: 'Công ty Khác Nữa', idempotencyKey: randomUUID() }, null);
    other = { slug: String(second.body?.slug), orgId: String(second.body?.orgId) };
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, name, tax_code) VALUES ($1, $2, 'Công ty Alpha Trade', NULL), ($1, $3, 'Công ty Beta Trade', NULL), ($1, $4, 'Công ty TNHH Thương mại Hòa Bình', '0312345670')`,
        [org.orgId, alpha, beta, hoaBinh],
      );
    });
    expect((await importLines(org.slug, member, [row('05/11/2026', '2.000.000', 'RP1', 'CK TU NGUYEN VAN LAN TT TIEN HANG T11 FT26301AAA'), row('12/11/2026', '1.500.000', 'RP4', 'CK NGUYEN VAN LAN TT HOA DON 77'), row('15/11/2026', '300.000', 'RP5', 'CK MST 0312345670 TT CONG NO')], 'sao-ke-11.xlsx')).status).toBe(200);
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

  it('suggests nobody for a line whose words no rule knows, then learns the party a person chose by hand when the voucher is approved', async () => {
    expect((await suggestion('RP1')).suggested).toBeNull();
    const voucher = await matchByHand('RP1', '2026-11-05', alpha, '2000000', { kind: 'manual' });
    const [rule, ...rest] = await rules();
    expect(rest).toEqual([]);
    expect(rule).toMatchObject({ kind: 'text', party_id: alpha, source_voucher_id: voucher.voucherId });
    // Provenance, and a keyed hash instead of text: nothing of the line is readable in the row.
    expect(rule.key_hash).toMatch(/^k1:[0-9a-f]{64}$/);
    expect(JSON.stringify(rule).toLowerCase()).not.toContain('nguyen');
    const audit = await admin(async (c) => (await c.query<{ detail: Record<string, unknown> }>(`SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.voucher.record' AND outcome = 'ok'`, [org.orgId])).rows);
    expect(audit.some((a) => a.detail.learned_bank_rule === rule.id)).toBe(true);
    // The same words are another line's key: the next statement's line is suggested to Alpha with its own reason.
    expect((await importLines(org.slug, member, [row('05/12/2026', '2.000.000', 'RP2', 'IBFT NGUYEN VAN LAN THANH TOAN TIEN HANG THANG 12 REF 7788')], 'sao-ke-12.xlsx')).status).toBe(200);
    await refresh();
    expect((await suggestion('RP2')).suggested).toMatchObject({ party: { id: alpha }, reason: 'learned' });
    // Another line of the same payer in the earlier statement is suggested by the rule too.
    expect((await suggestion('RP4')).suggested).toMatchObject({ party: { id: alpha }, reason: 'learned' });
  });

  it('lists the rule with its provenance for every role, and never the words', async () => {
    const [item, ...rest] = await listed(member);
    expect(rest).toEqual([]);
    expect(item).toMatchObject({ kind: 'text', party: { partyId: alpha, name: 'Công ty Alpha Trade' }, confirmedBy: adminUser.email, voucher: { code: 'BN00001' } });
    expect(JSON.stringify(item).toLowerCase()).not.toContain('nguyen');
    expect((await rpc('bankPartyRules/list', await tokenFor(outsider), undefined, other.slug)).body).toEqual([]);
  });

  it('keeps the learned rule inside its org: the same words in another org suggest nobody', async () => {
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, name) VALUES ($1, $2, 'Công ty Alpha Trade')`, [other.orgId, randomUUID()]);
    });
    expect((await importLines(other.slug, outsider, [row('05/12/2026', '2.000.000', 'XO1', 'IBFT NGUYEN VAN LAN THANH TOAN TIEN HANG THANG 12 REF 7788')], 'sao-ke-khac.xlsx')).status).toBe(200);
    await refresh();
    expect((await suggestion('XO1', other.slug, outsider)).suggested).toBeNull();
  });

  it('teaches nothing when the person took the matcher\'s own suggestion', async () => {
    const before = (await rules()).length;
    // RP5 names a party by its tax code: the matcher suggests it, and a voucher that took that suggestion is not a correction.
    expect((await suggestion('RP5')).suggested).toMatchObject({ party: { id: hoaBinh }, reason: 'tax_code' });
    await matchByHand('RP5', '2026-11-15', hoaBinh, '300000', { kind: 'suggested', reason: 'tax_code' });
    expect((await rules()).length).toBe(before);
  });

  it('puts a line whose words two parties hold in the look-at-it list, never a clean line, and a person may choose between them', async () => {
    // A second person-chosen match of the same words to Beta: the key now points at two parties.
    await matchByHand('RP4', '2026-11-12', beta, '1500000', { kind: 'manual' });
    expect((await rules()).length).toBe(2);
    const line = await suggestion('RP2');
    expect(line.suggested).toBeNull();
    expect((line.candidates as any[]).map((c) => [c.party.id, c.reason]).sort()).toEqual(
      [
        [alpha, 'learned'],
        [beta, 'learned'],
      ].sort(),
    );
    const groups = await rpc('bank/matchGroups', await tokenFor(member), { bankAccount: '1121', period: '2026-12' });
    expect(groups.body.clean).toEqual([]);
    expect((groups.body.look as any[]).find((l) => l.line.reference === 'RP2')).toMatchObject({ group: 'look', why: 'several' });
  });

  it('lets owners and admins remove a rule, never a member, and the line is not suggested by it afterwards', async () => {
    const [alphaRule] = (await listed()).filter((r) => r.party.partyId === alpha);
    expect((await rpc('bankPartyRules/remove', await tokenFor(member), { id: alphaRule.id })).status).toBe(403);
    expect((await rpc('bankPartyRules/remove', await tokenFor(owner, { mfa: true }), { id: alphaRule.id })).status).toBe(200);
    expect((await rpc('bankPartyRules/remove', await tokenFor(owner, { mfa: true }), { id: alphaRule.id })).body).toMatchObject({ code: 'RULE_NOT_FOUND' });
    expect((await suggestion('RP2')).suggested).toMatchObject({ party: { id: beta }, reason: 'learned' });
    const audit = await admin(async (c) => (await c.query<{ detail: Record<string, unknown> }>(`SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.bank_party_rule.remove' AND outcome = 'ok'`, [org.orgId])).rows);
    expect(audit).toHaveLength(1);
    expect(audit[0]?.detail).toMatchObject({ ruleId: alphaRule.id, partyId: alpha });
    expect(JSON.stringify(audit[0]?.detail)).not.toMatch(/k1:/);
  });

  it('holds every writer to the table\'s rules: no update by a login role, the key kind, no direct call of the hash function', async () => {
    const [rule] = await rules();
    const asTenant = async (sql: string, params: unknown[] = []) => {
      const client = new pg.Client({ connectionString: new URL(adminUrl).toString().replace(/\/\/[^@]*@/, '//ludy_app:test-app-pw@') });
      await client.connect();
      try {
        return await client.query(sql, params);
      } finally {
        await client.end();
      }
    };
    // The login role has no way to read the hash function's key or call the function outside a sealed context.
    await expect(asTenant(`SELECT ludy_finance.bank_party_rule_hash('text', 'x')`)).rejects.toThrow();
    expect(rule.key_hash).toMatch(/^k1:[0-9a-f]{64}$/);
    // The login role may not update a rule (made and removed whole).
    await expect(asTenant(`UPDATE ludy_finance.bank_party_rule SET key_hash = 'nope' WHERE id = $1`, [rule.id])).rejects.toThrow(/permission denied/);
    await expect(admin((c) => c.query(`INSERT INTO ludy_finance.bank_party_rule (org_id, kind, key_hash, party_id, source_voucher_id) VALUES ($1, 'other', $2, $3, $4)`, [org.orgId, rule.key_hash, beta, rule.source_voucher_id]))).rejects.toThrow();
  });

  it('removes the rules of a party whose personal data is erased, though the books keep the party', async () => {
    const gamma = randomUUID();
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, name, email) VALUES ($1, $2, 'Trần Thị Lan', 'gamma@example.test')`, [org.orgId, gamma]);
    });
    expect((await importLines(org.slug, member, [row('20/11/2026', '400.000', 'RP6', 'CK TRAN THI LAN TT HOP DONG')], 'sao-ke-gamma.xlsx')).status).toBe(200);
    await refresh();
    await matchByHand('RP6', '2026-11-20', gamma, '400000', { kind: 'manual' });
    expect((await rules()).some((r) => r.party_id === gamma)).toBe(true);
    const actor = { type: 'user' as const, userId: ownerId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) };
    const erased = await runtime.execute<{ erased: Array<{ column: string; rows: number }> }>('kernel.personal_data.erase', { value: 'gamma@example.test' }, { actor, orgId: org.orgId, idempotencyKey: randomUUID() });
    expect(erased.erased).toEqual(expect.arrayContaining([{ column: 'ludy_finance.bank_party_rule.key_hash', rows: 1 }]));
    expect(erased.erased.some((e) => e.column === 'ludy_finance.bank_party_rule.account_mask')).toBe(false);
    expect((await rules()).some((r) => r.party_id === gamma)).toBe(false);
    // The voucher the rule was learned from stays: the books keep it.
    expect(await admin(async (c) => (await c.query(`SELECT 1 FROM ludy_finance.cash_voucher WHERE party_id = $1`, [gamma])).rowCount)).toBe(1);
  });

  it('stops suggesting a party once the voucher that taught the rule is reversed', async () => {
    const delta = randomUUID();
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, name) VALUES ($1, $2, 'Công ty Delta Trade')`, [org.orgId, delta]);
    });
    expect((await importLines(org.slug, member, [row('22/11/2026', '600.000', 'RP7', 'CK PHAM VAN LONG TT GIAO HANG'), row('02/12/2026', '600.000', 'RP8', 'CK PHAM VAN LONG TT GIAO HANG 2')], 'sao-ke-delta.xlsx')).status).toBe(200);
    await refresh();
    const voucher = await matchByHand('RP7', '2026-11-22', delta, '600000', { kind: 'manual' });
    expect((await suggestion('RP8')).suggested).toMatchObject({ party: { id: delta }, reason: 'learned' });
    const reversal = await rpc('inbox/request', await tokenFor(member), {
      command: 'finance.journal.reverse',
      input: { entryId: voucher.journalEntryId, entryDate: '2026-11-30', reason: 'Chọn nhầm đối tượng' },
      idempotencyKey: randomUUID(),
    });
    expect(reversal.status).toBe(200);
    expect((await rpc('inbox/approve', await tokenFor(adminUser, { mfa: true }), { id: reversal.body.proposalId, revision: 1, idempotencyKey: randomUUID() })).status).toBe(200);
    expect((await suggestion('RP8')).suggested).toBeNull();
  });

  it('keeps each rule in its voucher\'s legal entity', async () => {
    const mismatched = await admin(
      async (c) => (await c.query(`SELECT 1 FROM ludy_finance.bank_party_rule r JOIN ludy_finance.cash_voucher v ON v.org_id = r.org_id AND v.id = r.source_voucher_id WHERE r.legal_entity_id <> v.legal_entity_id`)).rowCount,
    );
    expect(mismatched).toBe(0);
  });

  it('learns a counterparty account number too: the next line with the same account is suggested with the reason `account`', async () => {
    const epsilon = randomUUID();
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, name) VALUES ($1, $2, 'Công ty Epsilon Trade')`, [org.orgId, epsilon]);
    });
    // The words of these lines say nothing (no key); only the account number is the same.
    expect(
      (
        await importLines(
          org.slug,
          member,
          [row('24/11/2026', '700.000', 'RA1', 'GD 998877', '0011 2233 4455'), row('03/12/2026', '700.000', 'RA2', 'GD 112233', '001122334455'), row('04/12/2026', '700.000', 'RA3', 'GD 445566', '0099 8877 6655')],
          'sao-ke-epsilon.xlsx',
        )
      ).status,
    ).toBe(200);
    await refresh();
    // The account is stored as its digits on the line.
    expect(await admin(async (c) => (await c.query<{ a: string }>(`SELECT counterparty_account AS a FROM ludy_finance.bank_line WHERE bank_ref = 'RA1'`)).rows[0]?.a)).toBe('001122334455');
    expect((await suggestion('RA1')).suggested).toBeNull();
    await matchByHand('RA1', '2026-11-24', epsilon, '700000', { kind: 'manual' });
    const mine = (await rules()).filter((r) => r.party_id === epsilon);
    expect(mine.map((r) => r.kind)).toEqual(['account']);
    expect(mine.map((r) => r.account_mask)).toEqual(['********4455']);
    expect(JSON.stringify(mine)).not.toContain('001122334455');
    expect((await suggestion('RA2')).suggested).toMatchObject({ party: { id: epsilon }, reason: 'account' });
    expect((await suggestion('RA3')).suggested).toBeNull();
    // The list says what the rule is about, with the masked tail only, never the full number.
    const item = (await listed()).find((r) => r.party.partyId === epsilon);
    expect(item).toMatchObject({ kind: 'account', accountMask: '********4455', voucher: { code: expect.any(String) } });
    expect(JSON.stringify(item)).not.toContain('001122334455');
    // Legacy account rules with account_mask = NULL return accountMask: null.
    const legacyId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.bank_party_rule (org_id, id, kind, key_hash, account_mask, party_id, source_voucher_id)
         VALUES ($1, $2, 'account', $3, NULL, $4, $5)`,
        [org.orgId, legacyId, `k1:${'a'.repeat(64)}`, epsilon, mine[0]!.source_voucher_id],
      );
    });
    const legacyItem = (await listed()).find((r) => r.id === legacyId);
    expect(legacyItem).toMatchObject({ kind: 'account', accountMask: null });
    expect((await rpc('bankPartyRules/remove', await tokenFor(owner, { mfa: true }), { id: legacyId })).status).toBe(200);
    // Another org with the same account number suggests nobody: the hash is bound to the org.
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, name) VALUES ($1, $2, 'Công ty Epsilon Trade')`, [other.orgId, randomUUID()]);
    });
    expect((await importLines(other.slug, outsider, [row('03/12/2026', '700.000', 'XA1', 'GD 112233', '001122334455')], 'sao-ke-khac-2.xlsx')).status).toBe(200);
    await refresh();
    expect((await suggestion('XA1', other.slug, outsider)).suggested).toBeNull();
    // Removing the rule ends the suggestion.
    expect((await rpc('bankPartyRules/remove', await tokenFor(owner, { mfa: true }), { id: item.id })).status).toBe(200);
    expect((await suggestion('RA2')).suggested).toBeNull();
  });

  it('points at no party with an account two parties were matched to, and never learns the org\'s own account numbers', async () => {
    const zeta = randomUUID();
    const eta = randomUUID();
    const theta = randomUUID();
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, name) VALUES ($1, $2, 'Công ty Zeta Trade'), ($1, $3, 'Công ty Eta Trade'), ($1, $4, 'Công ty Theta Trade')`, [org.orgId, zeta, eta, theta]);
      // The org's own number, as a bank statement may print it in the counterparty column for fees and interest.
      await c.query(`INSERT INTO ludy_finance.bank_account_number (org_id, bank_account, account_number) VALUES ($1, '1121', '4455667788')`, [org.orgId]);
    });
    expect(
      (
        await importLines(
          org.slug,
          member,
          [
            row('25/11/2026', '800.000', 'RS1', 'GD 11', '5566 7788 99'),
            row('26/11/2026', '810.000', 'RS2', 'GD 12', '5566778899'),
            row('06/12/2026', '820.000', 'RS3', 'GD 13', '5566778899'),
            row('27/11/2026', '830.000', 'RO1', 'GD 14', '4455667788'),
          ],
          'sao-ke-chung.xlsx',
        )
      ).status,
    ).toBe(200);
    await refresh();
    await matchByHand('RS1', '2026-11-25', zeta, '800000', { kind: 'manual' });
    expect((await suggestion('RS3')).suggested).toMatchObject({ party: { id: zeta }, reason: 'account' });
    await matchByHand('RS2', '2026-11-26', eta, '810000', { kind: 'manual' });
    // One account, two parties (a settlement account): it points at neither, and offers neither as a candidate.
    const shared = await suggestion('RS3');
    expect(shared.suggested).toBeNull();
    expect(shared.candidates).toEqual([]);
    // The org's own account number teaches nothing.
    await matchByHand('RO1', '2026-11-27', theta, '830000', { kind: 'manual' });
    expect((await rules()).some((r) => r.party_id === theta && r.kind === 'account')).toBe(false);
  });

  it('stops suggesting by an account once the voucher that taught it is reversed, and keeps the number checked by the database', async () => {
    const iota = randomUUID();
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, name) VALUES ($1, $2, 'Công ty Iota Trade')`, [org.orgId, iota]);
    });
    expect((await importLines(org.slug, member, [row('28/11/2026', '900.000', 'RV1', 'GD 21', '7788990011'), row('07/12/2026', '900.000', 'RV2', 'GD 22', '7788990011')], 'sao-ke-iota.xlsx')).status).toBe(200);
    await refresh();
    const voucher = await matchByHand('RV1', '2026-11-28', iota, '900000', { kind: 'manual' });
    expect((await suggestion('RV2')).suggested).toMatchObject({ party: { id: iota }, reason: 'account' });
    const reversal = await rpc('inbox/request', await tokenFor(member), {
      command: 'finance.journal.reverse',
      input: { entryId: voucher.journalEntryId, entryDate: '2026-11-30', reason: 'Chọn nhầm đối tượng' },
      idempotencyKey: randomUUID(),
    });
    expect(reversal.status).toBe(200);
    expect((await rpc('inbox/approve', await tokenFor(adminUser, { mfa: true }), { id: reversal.body.proposalId, revision: 1, idempotencyKey: randomUUID() })).status).toBe(200);
    expect((await suggestion('RV2')).suggested).toBeNull();
    // The column holds digits only, and the check is validated, so no row of the table breaks it.
    expect(
      await admin(async (c) => (await c.query<{ convalidated: boolean }>(`SELECT convalidated FROM pg_constraint WHERE conname = 'bank_line_counterparty_account_digits'`)).rows[0]?.convalidated),
    ).toBe(true);
  });

  it('never learns a number a bank feed maps either: the feed account\'s digits are the org\'s own', async () => {
    const connection = randomUUID();
    const lambda = randomUUID();
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'bank_sandbox', $3, 'Ngân hàng', $4)`, [org.orgId, connection, `feed-${connection}`, ownerId]);
      await c.query(`INSERT INTO ludy_finance.bank_feed_account (org_id, channel_connection_id, external_account_id, bank_account) VALUES ($1, $2, 'SBX-3344556677', '1121')`, [org.orgId, connection]);
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, name) VALUES ($1, $2, 'Công ty Lambda Trade')`, [org.orgId, lambda]);
    });
    expect((await importLines(org.slug, member, [row('29/11/2026', '950.000', 'RF9', 'GD 31', '3344 5566 77')], 'sao-ke-lambda.xlsx')).status).toBe(200);
    await refresh();
    await matchByHand('RF9', '2026-11-29', lambda, '950000', { kind: 'manual' });
    expect((await rules()).some((r) => r.party_id === lambda)).toBe(false);
  });

  it('finds a bank line by its counterparty account number, from 8 to 20 digits, kept as the books\' evidence', async () => {
    expect(
      (
        await importLines(
          org.slug,
          member,
          [row('30/11/2026', '960.000', 'RD1', 'GD 41', '0011 2233 4466'), row('30/11/2026', '970.000', 'RD2', 'GD 42', '1234 5678 9012 3456 78')],
          'sao-ke-tim.xlsx',
        )
      ).status,
    ).toBe(200);
    const actor = { type: 'user' as const, userId: ownerId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) };
    for (const [value, ref] of [['001122334466', 'RD1'], ['0011 2233 4466', 'RD1'], ['123456789012345678', 'RD2'], ['1234 5678 9012 3456 78', 'RD2']] as const) {
      const found = await runtime.execute<{ matches: Array<{ column: string; handling: string; row: { bank_ref?: string } }> }>('kernel.personal_data.find', { value }, { actor, orgId: org.orgId });
      const hit = found.matches.find((m) => m.column === 'ludy_finance.bank_line.counterparty_account');
      expect(hit, value).toMatchObject({ handling: 'keep_legal', row: { bank_ref: ref } });
    }
  });
  it('removes the learned account rule when an owner erases by the account number, without a party matching it and without a digit or a hash in the audit trail (#2484)', async () => {
    const mu = randomUUID();
    const nu = randomUUID();
    // Long and distinctive, so a search of the audit JSON cannot hit it by chance inside a random UUID (issue #6381).
    const spaced = '7311 4820 6659 3017 2284';
    const digits = '73114820665930172284';
    const short = '9988776';
    const branch = await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, name) VALUES ($1, $2, 'Công ty Mu Trade'), ($1, $3, 'Công ty Nu Trade')`, [org.orgId, mu, nu]);
      return (await c.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh Mu', 'branch', $2) RETURNING id`, [org.orgId, ownerId])).rows[0]!.id;
    });
    expect(
      (await importLines(org.slug, member, [row('05/12/2026', '1.110.000', 'RE1', 'GD 51', spaced), row('05/12/2026', '1.120.000', 'RE2', 'GD 52', short)], 'sao-ke-xoa-tai-khoan.xlsx')).status,
    ).toBe(200);
    await refresh();
    // Learned through the real path: the finance learner hashes the key, the party is never named by the account.
    await matchByHand('RE1', '2026-12-05', mu, '1110000', { kind: 'manual' });
    await matchByHand('RE2', '2026-12-05', nu, '1120000', { kind: 'manual' });
    const learned = (await rules()).filter((r) => r.party_id === mu || r.party_id === nu);
    expect(learned.map((r) => `${r.party_id === mu ? 'mu' : 'nu'}:${r.kind}`).sort()).toEqual(['mu:account', 'nu:account']);
    const hashOfMu = learned.find((r) => r.party_id === mu)!.key_hash as string;
    const others = async () => admin(async (c) => (await c.query<{ n: string }>('SELECT count(*) AS n FROM ludy_finance.bank_party_rule WHERE org_id <> $1', [org.orgId])).rows[0]!.n);
    const othersBefore = await others();

    // An owner cannot be limited to some entities: a role limited to one entity leaves their scope whole-org (enter_context gives an owner and an admin '*'), so no rule is hidden from this delete.
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)`, [org.orgId, ownerId, branch, ownerId]);
    });
    const actor = { type: 'user' as const, userId: ownerId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) };
    const entities = await runtime.query<Array<{ id: string }>>('finance.legal_entities.list', {}, { actor, orgId: org.orgId });
    expect(entities.length).toBeGreaterThanOrEqual(2);
    expect(entities.map((e) => e.id)).toContain(branch);

    // A value of 7 digits is no probe (the finder's own gate): refused, and the rule of that account stays.
    await expect(runtime.execute('kernel.personal_data.erase', { value: short }, { actor, orgId: org.orgId, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: 'PERSONAL_DATA_QUERY' });
    expect((await rules()).some((r) => r.party_id === nu)).toBe(true);

    // The account number of 20 digits, typed with spaces, removes exactly the rule learned from it: the erase and the learner build the same key.
    const erased = await runtime.execute<{ erased: Array<{ column: string; rows: number }> }>('kernel.personal_data.erase', { value: spaced }, { actor, orgId: org.orgId, idempotencyKey: randomUUID() });
    expect(erased.erased).toEqual(
      expect.arrayContaining([
        { column: 'ludy_finance.bank_party_rule.key_hash', rows: 1 },
        { column: 'ludy_finance.bank_party_rule.account_mask', rows: 1 },
      ]),
    );
    expect((await rules()).some((r) => r.party_id === mu)).toBe(false);
    expect((await rules()).some((r) => r.party_id === nu)).toBe(true);
    expect(await others()).toBe(othersBefore);
    // The books keep the voucher the rule was learned from, and the line with its account number as evidence.
    expect(await admin(async (c) => (await c.query(`SELECT 1 FROM ludy_finance.cash_voucher WHERE party_id = $1`, [mu])).rowCount)).toBe(1);
    expect(await admin(async (c) => (await c.query<{ a: string }>(`SELECT counterparty_account AS a FROM ludy_finance.bank_line WHERE bank_ref = 'RE1'`)).rows[0]?.a)).toBe(digits);
    // The answer and the audit trail of the erasure carry no digit of the number and no hash.
    expect(JSON.stringify(erased)).not.toContain(digits);
    expect(JSON.stringify(erased)).not.toContain(hashOfMu);
    const audit = await admin(async (c) => (await c.query<{ detail: unknown }>(`SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.personal_data.erase'`, [org.orgId])).rows);
    expect(audit.length).toBeGreaterThan(0);
    expect(JSON.stringify(audit)).not.toContain(digits);
    expect(JSON.stringify(audit)).not.toContain(spaced);
    expect(JSON.stringify(audit)).not.toContain(hashOfMu);
    // Erasing the same number again finds no rule and says nothing about one.
    const again = await runtime.execute<{ erased: Array<{ column: string; rows: number }> }>('kernel.personal_data.erase', { value: digits }, { actor, orgId: org.orgId, idempotencyKey: randomUUID() });
    expect(again.erased.some((e) => e.column === 'ludy_finance.bank_party_rule.key_hash')).toBe(false);
    expect(again.erased.some((e) => e.column === 'ludy_finance.bank_party_rule.account_mask')).toBe(false);
  });

  it('sets counterpartyAccountMask on finance.voucher.prepare only for manual non-own counterparty accounts with a party (#6432)', async () => {
    const kappa = randomUUID();
    await admin(async (c) => {
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, name) VALUES ($1, $2, 'Công ty Kappa Trade')`, [org.orgId, kappa]);
    });
    expect(
      (
        await importLines(
          org.slug,
          member,
          [
            row('08/12/2026', '510.000', 'RM1', 'GD 61', '001122334466'),
            row('08/12/2026', '520.000', 'RM2', 'GD 62', '4455667788'),
            row('08/12/2026', '530.000', 'RM3', 'CK MST 0312345670 TT CONG NO', '9988776655'),
            row('08/12/2026', '540.000', 'RM4', 'GD 64'),
          ],
          'sao-ke-mask-prepare.xlsx',
        )
      ).status,
    ).toBe(200);
    await refresh();

    const prepareAndGet = async (
      ref: string,
      opts: { partyId?: string; account: string; amount: string; matchedBy?: Record<string, unknown> },
    ) => {
      const asked = await rpc('inbox/request', await tokenFor(member), {
        command: 'finance.voucher.record',
        input: {
          type: 'bank_debit',
          date: '2026-12-08',
          cashAccount: '1121',
          ...(opts.partyId ? { partyId: opts.partyId } : {}),
          description: 'Trả tiền hàng',
          lines: [{ account: opts.account, amount: opts.amount }],
          bankLineId: lineId[ref],
          ...(opts.matchedBy ? { matchedBy: opts.matchedBy } : {}),
        },
        idempotencyKey: randomUUID(),
      });
      expect(asked.status).toBe(200);
      const proposal = await rpc('inbox/get', await tokenFor(member), { id: asked.body.proposalId });
      expect(proposal.status).toBe(200);
      return { proposalId: asked.body.proposalId as string, voucher: proposal.body.voucher as Record<string, unknown> };
    };

    // 1. Manual + partyId + non-own counterpartyAccount -> masked tail present, never full digits.
    const manual = await prepareAndGet('RM1', { partyId: kappa, account: '331', amount: '510000', matchedBy: { kind: 'manual' } });
    expect(manual.voucher.counterpartyAccountMask).toBe('********4466');
    expect(JSON.stringify(manual.voucher)).not.toContain('001122334466');
    expect((await rpc('inbox/reject', await tokenFor(adminUser), { id: manual.proposalId })).status).toBe(200);

    // 2. Manual + partyId === null on non-own counterpartyAccount -> omitted.
    const noParty = await prepareAndGet('RM1', { account: '6422', amount: '510000', matchedBy: { kind: 'manual' } });
    expect(noParty.voucher.counterpartyAccountMask).toBeUndefined();
    expect((await rpc('inbox/reject', await tokenFor(adminUser), { id: noParty.proposalId })).status).toBe(200);

    // 3. Org's own account -> omitted.
    const ownAcc = await prepareAndGet('RM2', { partyId: kappa, account: '331', amount: '520000', matchedBy: { kind: 'manual' } });
    expect(ownAcc.voucher.counterpartyAccountMask).toBeUndefined();

    // 4. Suggested match -> omitted.
    const suggested = await prepareAndGet('RM3', { partyId: hoaBinh, account: '331', amount: '530000', matchedBy: { kind: 'suggested', reason: 'tax_code' } });
    expect(suggested.voucher.counterpartyAccountMask).toBeUndefined();

    // 5. Missing counterpartyAccount -> omitted.
    const missing = await prepareAndGet('RM4', { partyId: kappa, account: '331', amount: '540000', matchedBy: { kind: 'manual' } });
    expect(missing.voucher.counterpartyAccountMask).toBeUndefined();
  });

  it('enforces the account_mask check constraint, never leaks full numbers to audit/activity/outbox/offboarding, and counts account_mask on party erasure (#6432)', async () => {
    const omicron = randomUUID();
    const digits = '882244669911';
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, name, email) VALUES ($1, $2, 'Công ty Omicron Trade', 'omicron@example.test')`,
        [org.orgId, omicron],
      );
    });
    expect(
      (await importLines(org.slug, member, [row('09/12/2026', '610.000', 'RL1', 'GD 71', digits)], 'sao-ke-leak-check.xlsx')).status,
    ).toBe(200);
    await refresh();
    const voucher = await matchByHand('RL1', '2026-12-09', omicron, '610000', { kind: 'manual' });
    const rule = (await rules()).find((r) => r.party_id === omicron && r.kind === 'account');
    expect(rule).toBeDefined();
    expect(rule!.account_mask).toBe('********9911');

    // CHECK constraint refuses unmasked numbers on account rules and non-null account_mask on text rules.
    await expect(
      admin((c) =>
        c.query(
          `INSERT INTO ludy_finance.bank_party_rule (org_id, kind, key_hash, account_mask, party_id, source_voucher_id)
           VALUES ($1, 'account', $2, $3, $4, $5)`,
          [org.orgId, `k1:${'b'.repeat(64)}`, digits, omicron, voucher.voucherId],
        ),
      ),
    ).rejects.toMatchObject({ code: '23514', constraint: 'bank_party_rule_account_mask_check' });
    await expect(
      admin((c) =>
        c.query(
          `INSERT INTO ludy_finance.bank_party_rule (org_id, kind, key_hash, account_mask, party_id, source_voucher_id)
           VALUES ($1, 'text', $2, '****1234', $3, $4)`,
          [org.orgId, `k1:${'c'.repeat(64)}`, omicron, voucher.voucherId],
        ),
      ),
    ).rejects.toMatchObject({ code: '23514', constraint: 'bank_party_rule_account_mask_check' });

    // Full counterparty account never appears in audit_event, activity, or outbox_event.
    for (const table of ['ludy_kernel.audit_event', 'ludy_kernel.activity', 'ludy_kernel.outbox_event']) {
      const hits = await admin(async (c) => (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} t WHERE to_jsonb(t)::text LIKE $1`, [`%${digits}%`])).rows[0]?.n);
      expect(hits, table).toBe(0);
    }

    // Offboarding snapshot exports account_mask (masked) and omits key_hash, never leaking full digits.
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    const workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });
    try {
      const workerDb = createDb(workerPool);
      const workerRuntime = new Runtime(workerDb, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register({
        commands: [...kernelCommands, ...financeCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
      });
      const exported: Array<Record<string, unknown>> = [];
      await workerRuntime.stream(
        'kernel.org.export.snapshot',
        { table: 'finance.bank_party_rule' },
        { actor: { type: 'system', component: 'org-export' }, orgId: org.orgId },
        async (raw) => {
          for (const line of (raw as { lines: string[] }).lines) exported.push(JSON.parse(line) as Record<string, unknown>);
        },
      );
      const exportedRule = exported.find((r) => r.id === rule!.id);
      expect(exportedRule).toBeDefined();
      expect(exportedRule!.account_mask).toBe('********9911');
      expect('key_hash' in exportedRule!).toBe(false);
      expect(JSON.stringify(exported)).not.toContain(digits);
    } finally {
      await workerPool.end();
    }

    // Erasing by party counts and removes account_mask alongside key_hash.
    const actor = { type: 'user' as const, userId: ownerId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) };
    const erased = await runtime.execute<{ erased: Array<{ column: string; rows: number }> }>(
      'kernel.personal_data.erase',
      { value: 'omicron@example.test' },
      { actor, orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(erased.erased).toEqual(
      expect.arrayContaining([
        { column: 'ludy_finance.bank_party_rule.key_hash', rows: 1 },
        { column: 'ludy_finance.bank_party_rule.account_mask', rows: 1 },
      ]),
    );
    expect((await rules()).some((r) => r.party_id === omicron)).toBe(false);
  });

  it('suppresses counterpartyAccountMask, account-rule learning, and existing account-rule matches on another legal entity\'s own account for a scoped member (#6393)', async () => {
    const scopedRequester = account('scoped-req-6393');
    const scopedApprover = account('scoped-app-6393');
    for (const who of [scopedRequester, scopedApprover]) {
      expect((await rpc('me/get', await tokenFor(who), undefined, null)).status).toBe(200);
      await join(who, 'member', org.slug);
    }
    const scopedRequesterId = String((await rpc('me/get', await tokenFor(scopedRequester), undefined, null)).body?.userId);
    const scopedApproverId = String((await rpc('me/get', await tokenFor(scopedApprover), undefined, null)).body?.userId);

    const sigma = randomUUID();
    const tau = randomUUID();
    const entityBOwn = '612345678901';
    const entityA = (
      await admin((c) => c.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at ASC LIMIT 1`, [org.orgId]))
    ).rows[0]!.id;
    const entityB = (
      await admin((c) =>
        c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh Entity B 6393', 'branch', $2) RETURNING id`,
          [org.orgId, ownerId],
        ),
      )
    ).rows[0]!.id;
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $4, $5),
                ($1, $3, 'finance.chief_accountant', $4, $5)`,
        [org.orgId, scopedRequesterId, scopedApproverId, entityA, ownerId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, name) VALUES ($1, $2, 'Công ty Sigma Trade'), ($1, $3, 'Công ty Tau Trade')`,
        [org.orgId, sigma, tau],
      );
    });

    // Import two lines in entity A with counterparty_account = entityBOwn before entity B records it.
    expect(
      (
        await importLines(
          org.slug,
          scopedRequester,
          [row('10/12/2026', '450.000', 'RSB1', 'GD 81', entityBOwn), row('11/12/2026', '460.000', 'RSB2', 'GD 82', entityBOwn)],
          'sao-ke-scoped-6393.xlsx',
        )
      ).status,
    ).toBe(200);
    await refresh();

    // Before entity B records entityBOwn, a manual match teaches an account rule that matches RSB2 for scopedRequester.
    await matchByHand('RSB1', '2026-12-10', sigma, '450000', { kind: 'manual' });
    expect((await suggestion('RSB2', org.slug, scopedRequester)).suggested).toMatchObject({ party: { id: sigma }, reason: 'account' });

    // Record entityBOwn on entity B (outside both scoped users' le_scope).
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number)
         VALUES ($1, $2, '1121', $3)`,
        [org.orgId, entityB, entityBOwn],
      ),
    );

    // 1. Existing account rule on entity B's own number stops matching for scopedRequester.
    expect((await suggestion('RSB2', org.slug, scopedRequester)).suggested).toBeNull();

    // 2. Preparing a manual voucher as scopedRequester omits counterpartyAccountMask.
    const asked = await rpc('inbox/request', await tokenFor(scopedRequester), {
      command: 'finance.voucher.record',
      input: {
        type: 'bank_debit',
        date: '2026-12-11',
        cashAccount: '1121',
        partyId: tau,
        description: 'Trả tiền hàng',
        lines: [{ account: '331', amount: '460000' }],
        bankLineId: lineId['RSB2'],
        matchedBy: { kind: 'manual' },
      },
      idempotencyKey: randomUUID(),
    });
    expect(asked.status).toBe(200);
    const proposal = await rpc('inbox/get', await tokenFor(scopedRequester), { id: asked.body.proposalId });
    expect(proposal.status).toBe(200);
    expect((proposal.body.voucher as Record<string, unknown>).counterpartyAccountMask).toBeUndefined();

    // 3. Approving the manual voucher as scopedApprover (also scoped to entity A) teaches no account rule for tau.
    const approved = await rpc('inbox/approve', await tokenFor(scopedApprover, { mfa: true }), {
      id: asked.body.proposalId,
      revision: 1,
      idempotencyKey: randomUUID(),
    });
    expect(approved.status).toBe(200);
    expect((await rules()).some((r) => r.party_id === tau && r.kind === 'account')).toBe(false);
  });
});
