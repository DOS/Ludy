// Bank statement import (issue #326, stage 1), on a real PostgreSQL 17, through the HTTP API: a statement becomes the
// lines of a bank account, an overlapping re-import stores only what it adds, "+X, -X, +X" on one day keeps all three,
// lines with neither reference nor balance are flagged instead of dropped or doubled, a newest-first file is stored
// oldest first, a mid-day overlap shows as a break in the running balance, and the account, the roles and the org
// boundary are checked. A bank feed's lines (ADR-0039, #2044) go through the same path: finance.bank.ingest, a system
// command, stores what is new, and a transaction the feed and a statement file both report is one line. The rules
// themselves are unit-tested in modules/finance/test/bank-statement.test.ts.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { normalizeStatementAmount, vietnamToday, type BankFeedLine, type BankImportResult, type BankStatementRow } from '@ludy/kernel-contract';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import type { ExtractClient } from '@ludy/extract-contract';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import { CredentialVault, contentGeneration, fileKey, parseVaultKey, Runtime, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries, type StatementStageOutcome } from '@ludy/mod-finance';
import { createAuthenticator } from '../src/auth.ts';
import { MAX_BANK_FEED_WEBHOOK_FANOUT } from '../src/bank-feed-webhook.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { JOB_SCHEMA, QUEUES } from '../src/jobs-schema.ts';
import { bankFeedListedStaleDue, pruneBankFeedListings, runBankFeedSync, sweepStaleBankFeedListings } from '../src/bank-feed-sync.ts';
import { SEPAY_HOSTS, SepayError, TINGEE_HOSTS, TingeeError, bankFeedProviders, parseSepaySecret, parseTingeeSecret, signSandboxWebhook, vietnamStamp, type BankFeedProvider, type BankFeedTransaction } from '@ludy/bank-feed';
import { RateLimiter } from '../src/rate-limit.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { startWorker } from '../src/worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-bank-statements-0123456789';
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
  userId: string;
}

const suite = ADMIN ? describe : describe.skip;
const WEBHOOK_SECRET = 'bank-feed-webhook-secret-0123456789-abcdef';
const TINGEE_CLIENT = 'tingee-client-id-for-the-test';
const TINGEE_SECRET = 'tingee-secret-token-for-the-test-0123456789';
const TINGEE_VA = '8888000001';
const SEPAY_TOKEN = 'sepay-api-token-for-the-test-0123456789abcdef0123456789abcdef';
const SEPAY_ACCOUNT = '5d3c8a1e-0000-4000-8000-0000000000aa';
// A token SePay issued after the first was revoked (same accounts), and one of a SePay account with no active bank account.
const SEPAY_TOKEN_ROTATED = 'sepay-rotated-token-for-the-test-0123456789abcdef0123456789abcdef';
const SEPAY_TOKEN_EMPTY = 'sepay-empty-token-for-the-test-0123456789abcdef0123456789abcdef';
// SePay names an account by an opaque id of its own and reports its number apart (#5492, #2183): the number of the main test account, a token whose account has an id with digits in it
// (those digits must mean nothing) and a number, and a token whose account SePay gave no number for.
const SEPAY_NUMBER = '0011223344';
const SEPAY_TOKEN_OPAQUE = 'sepay-opaque-token-for-the-test-0123456789abcdef0123456789abcdef';
// SePay's ids are UUIDs: this one holds 16 digits (1234564789012345), which a statement for that number must NOT reach.
const SEPAY_OPAQUE_ACCOUNT = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const SEPAY_OPAQUE_ID_DIGITS = '1234564789012345';
const SEPAY_OPAQUE_NUMBER = '0099887766';
const SEPAY_TOKEN_NONUM = 'sepay-nonumber-token-for-the-test-0123456789abcdef0123456789abcdef';
// An id with 10 digits in it (0123454687), whose account SePay gave no number for: those digits are no number either.
const SEPAY_NONUM_ACCOUNT = 'f0e1d2c3-b4a5-4b6c-8d7e-aabbccddeeff';
const SEPAY_NONUM_ID_DIGITS = '0123454687';

suite('bank statement import (#326)', () => {
  const dbName = `ludy_test_bank_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let app: ReturnType<typeof createHttpApp>;
  // With the sandbox bank feed on (ADR-0039, #2044), and a credential key to seal its secret.
  let feedApp: ReturnType<typeof createHttpApp>;
  // The same, with a tight limit on signed notices per address.
  let limitedApp: ReturnType<typeof createHttpApp>;
  let vault: CredentialVault;
  // The Tingee bank feed (#2045): a stand-in provider that reads the sealed credential the way the adapter does (parseTingeeSecret) and answers like a Tingee that knows one Client ID (the adapter's own
  // behaviour against a fake Tingee is tested in packages/bank-feed), the calls it was asked for, and an app that offers it.
  let tingeeApp: ReturnType<typeof createHttpApp>;
  let tingeeAdapter: BankFeedProvider;
  // The SePay bank feed (S2 of #5492): the same kind of stand-in, reading the sealed credential the way the adapter does (parseSepaySecret).
  let sepayApp: ReturnType<typeof createHttpApp>;
  // A SePay app of its own, so its connect limits start empty (the broker is the real vault unless a test passes another).
  let newSepayApp: (broker?: typeof vault, connectClock?: () => number) => ReturnType<typeof createHttpApp>;
  let sepayAdapter: BankFeedProvider;
  const sepayCalls: string[] = [];
  const tingeeCalls: string[] = [];
  // The API's runtime, and the worker's, which runs feed jobs as the system.
  let api: Runtime;
  let worker: Runtime;
  let workerDb: Db;
  const workerPools: pg.Pool[] = [];
  const owner: Account = { subject: randomUUID(), email: 'owner@bank.test', session: randomUUID(), userId: '' };
  const member: Account = { subject: randomUUID(), email: 'member@bank.test', session: randomUUID(), userId: '' };
  const viewer: Account = { subject: randomUUID(), email: 'viewer@bank.test', session: randomUUID(), userId: '' };
  const outsider: Account = { subject: randomUUID(), email: 'outsider@bank.test', session: randomUUID(), userId: '' };
  let slug = '';
  let orgId = '';
  let otherSlug = '';

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  // The payload of the finance.bank.imported event an import wrote: what the owners' and admins' notice is built from.
  const importedEvent = (importId: string) =>
    admin(
      async (c) =>
        (await c.query<{ payload: Record<string, unknown> }>(`SELECT payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'finance.bank.imported' AND payload ->> 'importId' = $2`, [orgId, importId])).rows[0]?.payload,
    );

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

  async function rpc(path: string, token: string, input: unknown, org: string | null = slug, on: ReturnType<typeof createHttpApp> = app) {
    const response = await on.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(org ? { 'x-ludy-org': org } : {}) },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: response.status, body: (body && 'json' in body ? body.json : body) as any };
  }

  // A row as the browser sends it: amounts printed as text cells, normalized.
  let rowNo = 1;
  const row = (date: string, moneyIn: string, moneyOut: string, balance = '', reference = '', description = 'Giao dịch'): BankStatementRow => ({
    rowNo: rowNo++,
    date,
    description,
    moneyIn: normalizeStatementAmount(moneyIn),
    moneyOut: normalizeStatementAmount(moneyOut),
    balance: normalizeStatementAmount(balance),
    reference,
  });
  const file = (rows: BankStatementRow[], bankAccount = '1121') => ({ bankAccount, filename: 'sao-ke.xlsx', rows });
  const preview = async (rows: BankStatementRow[], bankAccount = '1121', who = member) => rpc('bank/preview', await tokenFor(who), file(rows, bankAccount));
  const importFile = async (rows: BankStatementRow[], bankAccount = '1121', who = member, org = slug) =>
    rpc('bank/import', await tokenFor(who), { ...file(rows, bankAccount), idempotencyKey: randomUUID() }, org);
  const lines = async (period: string, bankAccount = '1121', who = viewer) => rpc('bank/lines', await tokenFor(who), { bankAccount, period });
  const stored = (account = '1121') =>
    admin(
      async (c) =>
        (
          await c.query<{ value_date: string; amount: string; running_balance: string | null; bank_ref: string | null; dedupe_key: string | null; ambiguous: boolean; position: number }>(
            `SELECT to_char(value_date, 'YYYY-MM-DD') AS value_date, amount::text, running_balance::text, bank_ref, dedupe_key, ambiguous, position
             FROM ludy_finance.bank_line WHERE org_id = $1 AND bank_account = $2 ORDER BY value_date, import_id, position`,
            [orgId, account],
          )
        ).rows,
    );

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
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    const db: Db = createDb(pool);
    const runtime = new Runtime(db, { manifests: TEST_MANIFESTS, sessions: createSessionStatusSource('off'), stepUp: 'required' }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    const config = loadConfig({
      DATABASE_URL: appUrl.toString(),
      AUTH_JWT_SECRET: SECRET,
      AUTH_ISSUER: ISSUER,
      AUTH_SESSION_CHECK: 'off',
      MIGRATIONS_DIR: MIGRATIONS,
      WEB_DIST: '/nonexistent',
    });
    app = createHttpApp({ config, runtime, store: new MemoryStore(), authenticate: createAuthenticator(config, db), pool, aiEnabled: false });
    api = runtime;
    vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
    const notices = Object.fromEntries(Object.entries(bankFeedProviders({ sandbox: true, sandboxWebhookSecret: WEBHOOK_SECRET })).filter(([, p]) => p.verifyWebhook));
    const feedDeps = { config, runtime, store: new MemoryStore(), authenticate: createAuthenticator(config, db), pool, aiEnabled: false, channels: { broker: vault, sandbox: false, bankFeedSandbox: true } };
    feedApp = createHttpApp({ ...feedDeps, bankFeedWebhooks: notices });
    limitedApp = createHttpApp({ ...feedDeps, bankFeedWebhooks: notices, bankFeedWebhookLimit: new RateLimiter({ perMinute: 2 }) });
    // A stand-in that knows one Client ID, with a linked account and two transactions in the last days.
    const day = (back: number) => vietnamStamp(new Date(Date.now() - back * 86_400_000)).slice(0, 8);
    const tingeeLines = (): BankFeedTransaction[] => [
      { date: `${day(3).slice(0, 4)}-${day(3).slice(4, 6)}-${day(3).slice(6, 8)}`, description: 'HD 0000123 thanh toan', amount: '1500000', balance: null, reference: 'FT26000001' },
      { date: `${day(2).slice(0, 4)}-${day(2).slice(4, 6)}-${day(2).slice(6, 8)}`, description: 'Phi dich vu', amount: '-250000', balance: null, reference: 'FT26000002' },
    ];
    const known = (secret: string, call: string) => {
      const credential = parseTingeeSecret(secret);
      if (credential.clientId !== TINGEE_CLIENT || credential.secretToken !== TINGEE_SECRET) throw new TingeeError('credentials', 'tingee refused the credential (code 97)', '97');
      tingeeCalls.push(call);
    };
    tingeeAdapter = {
      id: 'bank_tingee',
      hosts: TINGEE_HOSTS,
      async check(secret) {
        known(secret, 'check');
      },
      async accounts(secret) {
        known(secret, 'accounts');
        return [{ externalAccountId: TINGEE_VA, displayName: `BIDV ${TINGEE_VA} - CONG TY ABC` }];
      },
      // The same lines every time (an overlapping pull), at a cursor that does not move.
      async pull(secret, externalAccountId) {
        known(secret, 'pull');
        if (externalAccountId !== TINGEE_VA) throw new TingeeError('config', 'tingee: unknown account');
        return { transactions: tingeeLines(), cursor: `${day(2)}000000`, more: false };
      },
    };
    tingeeApp = createHttpApp({ ...feedDeps, channels: { broker: vault, sandbox: false, bankFeedHosted: { bank_tingee: tingeeAdapter } } });
    const sepayLines = (): BankFeedTransaction[] => [
      { date: `${day(3).slice(0, 4)}-${day(3).slice(4, 6)}-${day(3).slice(6, 8)}`, description: 'HD 0000456 thanh toan', amount: '2500000', balance: null, reference: 'SP26000001' },
      { date: `${day(2).slice(0, 4)}-${day(2).slice(4, 6)}-${day(2).slice(6, 8)}`, description: 'Phi dich vu', amount: '-30000', balance: null, reference: 'SP26000002' },
    ];
    const sepayKnown = (secret: string, call: string) => {
      if (![SEPAY_TOKEN, SEPAY_TOKEN_ROTATED, SEPAY_TOKEN_EMPTY, SEPAY_TOKEN_OPAQUE, SEPAY_TOKEN_NONUM].includes(parseSepaySecret(secret).apiToken)) throw new SepayError('credentials', 'sepay refused the credential (HTTP 401)');
      sepayCalls.push(call);
    };
    sepayAdapter = {
      id: 'bank_sepay',
      hosts: SEPAY_HOSTS,
      async accounts(secret) {
        sepayKnown(secret, 'accounts');
        const token = parseSepaySecret(secret).apiToken;
        if (token === SEPAY_TOKEN_EMPTY) return [];
        if (token === SEPAY_TOKEN_OPAQUE) return [{ externalAccountId: SEPAY_OPAQUE_ACCOUNT, displayName: `MB ${SEPAY_OPAQUE_NUMBER} - CONG TY XYZ`, accountNumber: SEPAY_OPAQUE_NUMBER }];
        if (token === SEPAY_TOKEN_NONUM) return [{ externalAccountId: SEPAY_NONUM_ACCOUNT, displayName: 'TCB - CONG TY XYZ', accountNumber: '' }];
        return [{ externalAccountId: SEPAY_ACCOUNT, displayName: `BIDV ${SEPAY_NUMBER} - CONG TY ABC`, accountNumber: SEPAY_NUMBER }];
      },
      // The same lines every time (an overlapping pull), at a cursor that does not move.
      async pull(secret, externalAccountId) {
        sepayKnown(secret, 'pull');
        // The accounts of the opaque-id tests are mapped and synced again by later tests: they have no lines, so nothing of the number tests lands in the books.
        if (externalAccountId === SEPAY_OPAQUE_ACCOUNT || externalAccountId === SEPAY_NONUM_ACCOUNT) return { transactions: [], cursor: `${day(2)}000000`, more: false };
        if (externalAccountId !== SEPAY_ACCOUNT) throw new SepayError('config', 'sepay: unknown account');
        return { transactions: sepayLines(), cursor: `${day(2)}000000`, more: false };
      },
    };
    newSepayApp = (broker = vault, connectClock) => createHttpApp({ ...feedDeps, channels: { broker, sandbox: false, bankFeedHosted: { bank_sepay: sepayAdapter }, ...(connectClock ? { connectClock } : {}) } });
    sepayApp = newSepayApp();
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    const workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });
    workerPools.push(workerPool);
    workerDb = createDb(workerPool);
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });

    for (const who of [owner, member, viewer, outsider]) {
      const me = await rpc('me/get', await tokenFor(who), undefined, null);
      expect(me.status).toBe(200);
      who.userId = String(me.body?.userId);
    }
    const created = await rpc('org/create', await tokenFor(owner), { name: 'Công ty Ngân hàng', idempotencyKey: randomUUID() }, null);
    slug = String(created.body?.slug);
    orgId = String(created.body?.orgId);
    for (const [who, role] of [
      [member, 'member'],
      [viewer, 'viewer'],
    ] as const) {
      const invite = await rpc('org/invite', await tokenFor(owner, { mfa: true }), { email: who.email, role });
      expect(invite.status).toBe(200);
      expect((await rpc('invites/accept', await tokenFor(who), { token: String(invite.body?.acceptPath).split('#')[1] }, null)).status).toBe(200);
    }
    const other = await rpc('org/create', await tokenFor(outsider), { name: 'Công ty khác', idempotencyKey: randomUUID() }, null);
    otherSlug = String(other.body?.slug);
    // A bank sub-account per bank (#319), and one the org stopped using.
    for (const [code, name] of [
      ['1121.VCB', 'Vietcombank'],
      ['1121.OLD', 'Tài khoản cũ'],
    ]) {
      expect((await rpc('accounts/create', await tokenFor(owner), { parentCode: '1121', code, name })).status).toBe(200);
    }
    expect((await rpc('accounts/update', await tokenFor(owner), { code: '1121.OLD', active: false })).status).toBe(200);
    // The other org's own sub-account, which this org cannot use.
    expect((await rpc('accounts/create', await tokenFor(outsider), { parentCode: '1121', code: '1121.ACB', name: 'ACB' }, otherSlug)).status).toBe(200);
  });

  afterAll(async () => {
    await pool?.end();
    for (const p of workerPools) await p.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('imports a statement, then stores only the lines an overlapping one adds', async () => {
    const first = [
      row('01/09/2026', '50.000.000', '', '50.000.000', 'FT001', 'Góp vốn'),
      row('03/09/2026', '', '11.000', '49.989.000', 'FT002', 'Phí SMS'),
      row('05/09/2026', '', '19.800.000', '30.189.000', 'FT003', 'Trả tiền hàng'),
    ];
    const checked = await preview(first);
    expect(checked).toMatchObject({ status: 200, body: { ok: true, order: 'oldest_first', counts: { new: 3, duplicate: 0, ambiguous: 0, invalid: 0 }, breaks: [], from: '2026-09-01', to: '2026-09-05' } });
    expect(await stored()).toEqual([]);
    const imported = await importFile(first);
    expect(imported).toMatchObject({ status: 200, body: { counts: { new: 3 }, breaks: [] } });
    // The overlapping export repeats two lines and adds one.
    const again = await importFile([first[1] as BankStatementRow, first[2] as BankStatementRow, row('07/09/2026', '2.000.000', '', '32.189.000', 'FT004', 'Khách trả tiền')]);
    expect(again).toMatchObject({ status: 200, body: { counts: { new: 1, duplicate: 2, ambiguous: 0, invalid: 0 }, breaks: [] } });
    expect((await stored()).map((l) => [l.value_date, l.amount, l.bank_ref, l.dedupe_key])).toEqual([
      ['2026-09-01', '50000000.0000', 'FT001', 'ref:FT001'],
      ['2026-09-03', '-11000.0000', 'FT002', 'ref:FT002'],
      ['2026-09-05', '-19800000.0000', 'FT003', 'ref:FT003'],
      ['2026-09-07', '2000000.0000', 'FT004', 'ref:FT004'],
    ]);
    const audits = await admin(
      async (c) => (await c.query(`SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.bank.import' AND outcome = 'ok' ORDER BY occurred_at`, [orgId])).rows,
    );
    expect(audits.map((a) => a.detail)).toEqual([
      expect.objectContaining({ bankAccount: '1121', new: 3, duplicate: 0, from: '2026-09-01', to: '2026-09-05', breaks: 0, filename: 'sao-ke.xlsx' }),
      expect.objectContaining({ bankAccount: '1121', new: 1, duplicate: 2 }),
    ]);
    // The lines of September, with money in and out.
    expect(await lines('2026-09')).toMatchObject({
      status: 200,
      body: { from: '2026-09-01', to: '2026-09-30', moneyIn: '52000000', moneyOut: '19811000', lines: [{ amount: '50000000', balance: '50000000', reference: 'FT001' }, {}, {}, { date: '2026-09-07' }] },
    });
  });

  it('keeps "+X, -X, +X" on one day, and a re-import of it stores nothing', async () => {
    const day = [row('10/09/2026', '5.000', '', '1.005.000'), row('10/09/2026', '', '5.000', '1.000.000'), row('10/09/2026', '5.000', '', '1.005.000')];
    expect(await importFile(day, '1121.VCB')).toMatchObject({ status: 200, body: { counts: { new: 3, duplicate: 0 } } });
    expect(await importFile(day, '1121.VCB')).toMatchObject({ status: 200, body: { counts: { new: 0, duplicate: 3 } } });
    expect((await stored('1121.VCB')).map((l) => l.dedupe_key)).toEqual([
      'bal:2026-09-10|5000|1005000|0',
      'bal:2026-09-10|-5000|1000000|0',
      'bal:2026-09-10|5000|1005000|1',
    ]);
  });

  it('flags lines with neither reference nor balance when an earlier import has the same date and amount', async () => {
    const plain = [row('12/09/2026', '', '22.000'), row('12/09/2026', '', '22.000')];
    // Identical lines in one file are both kept.
    expect(await importFile(plain, '1121.VCB')).toMatchObject({ status: 200, body: { counts: { new: 2, ambiguous: 0 } } });
    // The same file again: both kept, flagged for a person to decide, never dropped silently.
    expect(await importFile(plain, '1121.VCB')).toMatchObject({ status: 200, body: { counts: { new: 0, ambiguous: 2 } } });
    const twelfth = (await stored('1121.VCB')).filter((l) => l.value_date === '2026-09-12');
    expect(twelfth.map((l) => [l.dedupe_key, l.ambiguous])).toEqual([
      [null, false],
      [null, false],
      [null, true],
      [null, true],
    ]);
    expect((await lines('2026-09', '1121.VCB')).body.lines.filter((l: { ambiguous: boolean }) => l.ambiguous)).toHaveLength(2);
  });

  it('stores a newest-first file oldest first', async () => {
    await importFile(
      [row('22/09/2026', '', '300', '700', 'NB3'), row('21/09/2026', '', '200', '1.000', 'NB2'), row('20/09/2026', '1.200', '', '1.200', 'NB1')],
      '1121.VCB',
    );
    const newest = (await stored('1121.VCB')).filter((l) => l.bank_ref?.startsWith('NB'));
    expect(newest.map((l) => [l.bank_ref, l.position])).toEqual([
      ['NB1', 1],
      ['NB2', 2],
      ['NB3', 3],
    ]);
  });

  it('shows a mid-day overlap that would drop a line as a break in the running balance', async () => {
    // Stored: an export that ended at noon on the 25th.
    await importFile([row('24/09/2026', '100.000', '', '100.000'), row('25/09/2026', '5.000', '', '105.000')], '1121');
    // The next export starts at noon: -5,000 then +5,000 (same date, amount, balance and occurrence as the stored line),
    // then +1,000. The repeated +5,000 is taken for the stored one, so the +1,000 no longer follows from the balance.
    const next = [row('25/09/2026', '', '5.000', '100.000'), row('25/09/2026', '5.000', '', '105.000'), row('25/09/2026', '1.000', '', '106.000')];
    const checked = await preview(next, '1121');
    expect(checked.body.counts).toMatchObject({ new: 2, duplicate: 1 });
    expect(checked.body.breaks).toEqual([{ date: '2026-09-25', rowNo: next[2]?.rowNo, expected: '101000', balance: '106000' }]);
    expect(await importFile(next, '1121')).toMatchObject({ status: 200, body: { breaks: [{ date: '2026-09-25', expected: '101000' }] } });
  });

  it('refuses a file with an unreadable row, and stores none of it', async () => {
    const bad = [row('26/09/2026', '1.000', '', '', 'OK1'), row('Tổng cộng', '1.000', ''), row('27/09/2026', '1', '2', '', 'OK2')];
    const checked = await preview(bad);
    expect(checked.body).toMatchObject({ ok: false, counts: { new: 1, invalid: 2 } });
    expect(checked.body.rows.map((r: { errors: string[] }) => r.errors)).toEqual([[], ['DATE_INVALID'], ['AMOUNT_BOTH']]);
    expect(await importFile(bad)).toMatchObject({ status: 422, body: { code: 'BANK_IMPORT_INVALID', data: { rows: [bad[1]?.rowNo, bad[2]?.rowNo] } } });
    expect((await stored()).some((l) => l.bank_ref === 'OK1')).toBe(false);
  });

  it('takes only bank accounts the org uses, and only importers import', async () => {
    const one = [row('28/09/2026', '1', '')];
    for (const code of ['331', '1111', '1121.ACB', '9999']) {
      expect(await preview(one, code), code).toMatchObject({ status: 422, body: { code: 'NOT_A_BANK_ACCOUNT' } });
    }
    expect(await importFile(one, '1121.OLD')).toMatchObject({ status: 422, body: { code: 'ACCOUNT_INACTIVE' } });
    // An inactive account's lines can still be read.
    expect((await lines('2026-09', '1121.OLD')).status).toBe(200);
    expect(await importFile(one, '1121', viewer)).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
    expect((await preview(one, '1121', viewer)).status).toBe(403);
    expect((await importFile(one, '1121', owner)).status).toBe(200);
  });

  it('keeps each org to its own lines, and the lines append-only', async () => {
    expect((await lines('2026-09', '1121', outsider)).status).toBe(403);
    const theirs = await rpc('bank/lines', await tokenFor(outsider), { bankAccount: '1121', period: '2026-09' }, otherSlug);
    expect(theirs).toMatchObject({ status: 200, body: { lines: [], moneyIn: '0', moneyOut: '0' } });
    await expect(admin((c) => c.query(`UPDATE ludy_finance.bank_line SET amount = 1 WHERE org_id = $1`, [orgId]))).rejects.toMatchObject({ code: '42501' });
    await expect(admin((c) => c.query(`DELETE FROM ludy_finance.bank_line WHERE org_id = $1`, [orgId]))).rejects.toMatchObject({ code: '42501' });
    // The database refuses a line on an account that is not a bank account, whoever writes it.
    await expect(
      admin((c) =>
        c.query(
          `INSERT INTO ludy_finance.bank_line (org_id, bank_account, import_id, position, value_date, description, amount) VALUES ($1, '331', $2, 1, '2026-09-01', 'x', 1)`,
          [orgId, randomUUID()],
        ),
      ),
    ).rejects.toMatchObject({ code: '23503' });
  });

  // ADR-0039, #2044: a feed's lines are stored as a statement's are.
  const SYSTEM = { type: 'system' as const, component: 'finance.bank_feed' };
  const feedLine = (date: string, amount: string, reference: string, balance: string | null = null, description = 'Giao dịch'): BankFeedLine => ({
    date,
    description,
    amount,
    balance,
    reference,
  });
  const defaultEntity = () =>
    admin(async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id as string);
  const ingest = async (lines: BankFeedLine[], bankAccount = '1121.VCB') =>
    worker.execute<BankImportResult>('finance.bank.ingest', { bankAccount, legalEntityId: await defaultEntity(), source: 'sandbox', lines }, { actor: SYSTEM, orgId });

  it("stores a feed's lines once, whether they come again from the feed or in a statement file", async () => {
    const first = await ingest([
      feedLine('2026-11-03', '-22000', 'FT9002', '977978000', 'Phí chuyển tiền'),
      feedLine('2026-11-02', '1000000', 'FT9001', '978000000', 'Khách trả tiền'),
    ]);
    expect(first.counts).toEqual({ new: 2, duplicate: 0, ambiguous: 0, conflict: 0, invalid: 0 });
    // The next pull overlaps the first and adds one line.
    const next = await ingest([feedLine('2026-11-03', '-22000', 'FT9002', '977978000'), feedLine('2026-11-04', '5000000', 'FT9003', '982978000')]);
    expect(next.counts).toEqual({ new: 1, duplicate: 1, ambiguous: 0, conflict: 0, invalid: 0 });
    expect(next.breaks).toEqual([]);
    // The month's statement file has the same transactions: nothing new.
    const statement = await importFile(
      [row('02/11/2026', '1.000.000', '', '978.000.000', 'FT9001'), row('03/11/2026', '', '22.000', '977.978.000', 'FT9002')],
      '1121.VCB',
    );
    expect(statement.body?.counts).toMatchObject({ new: 0, duplicate: 2 });
    const kept = (await stored('1121.VCB')).filter((l) => l.value_date >= '2026-11-01');
    expect(kept.map((l) => [l.value_date, l.amount, l.dedupe_key])).toEqual([
      ['2026-11-02', '1000000.0000', 'ref:FT9001'],
      ['2026-11-03', '-22000.0000', 'ref:FT9002'],
      ['2026-11-04', '5000000.0000', 'ref:FT9003'],
    ]);
    // The import and the pulls are audited with their source.
    const audits = await admin(
      async (c) =>
        (await c.query<{ detail: { source: string; new: number } }>(`SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.bank.ingest' AND outcome = 'ok' ORDER BY occurred_at`, [orgId]))
          .rows,
    );
    expect(audits.map((a) => [a.detail.source, a.detail.new])).toEqual([
      ['sandbox', 2],
      ['sandbox', 1],
    ]);
  });

  it('takes feed lines only with a reference, so overlapping pulls never store one twice', async () => {
    const legalEntityId = await defaultEntity();
    const lines = [{ date: '2026-11-10', description: 'Phí', amount: '-11000', balance: null, reference: null }];
    await expect(worker.execute('finance.bank.ingest', { bankAccount: '1121.VCB', legalEntityId, source: 'sandbox', lines }, { actor: SYSTEM, orgId })).rejects.toBeTruthy();
    const fee = [feedLine('2026-11-10', '-11000', 'FT9010')];
    expect((await ingest(fee)).counts).toMatchObject({ new: 1 });
    expect((await ingest(fee)).counts).toEqual({ new: 0, duplicate: 1, ambiguous: 0, conflict: 0, invalid: 0 });
  });

  it('refuses a batch with an amount of zero or more than 2 decimals, or a day no statement has, storing none of it', async () => {
    const before = (await stored('1121.VCB')).length;
    await expect(
      ingest([feedLine('2026-11-12', '10000', 'FT9100'), feedLine('2026-11-12', '0', 'FT9101'), feedLine('2026-11-12', '1.005', 'FT9102'), feedLine('9999-12-31', '1', 'FT9103')]),
    ).rejects.toMatchObject({
      code: 'BANK_FEED_INVALID',
      status: 422,
      details: { rows: [2, 3, 4] },
    });
    expect((await stored('1121.VCB')).length).toBe(before);
  });

  it('takes feed lines only from the system, and only for an active bank account of the org', async () => {
    const lines = [feedLine('2026-11-15', '10000', 'FT9200')];
    const legalEntityId = await defaultEntity();
    // On the API's runtime, where an owner's context opens: the command itself refuses anyone but the system.
    await expect(api.execute('finance.bank.ingest', { bankAccount: '1121.VCB', legalEntityId, source: 'sandbox', lines }, { actor: { type: 'user', userId: owner.userId, aal: 'aal2', sessionId: owner.session, mfaAt: null }, orgId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Không có quyền thực hiện',
    });
    await expect(ingest(lines, '1121.OLD')).rejects.toMatchObject({ code: 'ACCOUNT_INACTIVE' });
    await expect(ingest(lines, '331')).rejects.toMatchObject({ code: 'NOT_A_BANK_ACCOUNT' });
    await expect(ingest(lines, '1121.ACB')).rejects.toMatchObject({ code: 'NOT_A_BANK_ACCOUNT' });
  });

  // ADR-0039, #2044 part 2a: a bank feed connection's accounts mapped to the org's bank accounts.
  const feed = async (path: string, who: Account, input?: unknown) => rpc(`bankFeeds/${path}`, await tokenFor(who), input, slug, feedApp);
  // Part 2b: the worker's sync of a connection, with the sandbox adapter and the vault the API sealed with.
  // A fixed day, so the sandbox's days do not move under a test that crosses midnight.
  const SYNC_NOW = () => new Date('2026-11-20T08:00:00Z');
  const sync = (connectionId: string, org = orgId) =>
    runBankFeedSync({ runtime: worker, broker: vault, providers: bankFeedProviders({ sandbox: true, now: SYNC_NOW }) }, { orgId: org, connectionId });

  it('offers the sandbox bank feed only where the deployment turns it on', async () => {
    const globalOff = { wise: false, stripe: false, plaid: false, gocardless: false };
    expect(((await (await feedApp.request('/api/config')).json()) as { bankFeeds: unknown }).bankFeeds).toEqual({ sandbox: true, tingee: false, sepay: false, ...globalOff });
    expect(((await (await app.request('/api/config')).json()) as { bankFeeds: unknown }).bankFeeds).toEqual({ sandbox: false, tingee: false, sepay: false, ...globalOff });
    expect(((await (await tingeeApp.request('/api/config')).json()) as { bankFeeds: unknown }).bankFeeds).toEqual({ sandbox: false, tingee: true, sepay: false, ...globalOff });
    expect(((await (await sepayApp.request('/api/config')).json()) as { bankFeeds: unknown }).bankFeeds).toEqual({ sandbox: false, tingee: false, sepay: true, ...globalOff });
    expect(await rpc('bankFeeds/connectSandbox', await tokenFor(owner), { displayName: 'Ngân hàng thử' })).toMatchObject({ status: 404, body: { code: 'BANK_FEED_DISABLED' } });
  });

  it('connects the sandbox, maps an account to a bank account, and keeps the connection out of the Social channels', async () => {
    expect((await feed('connectSandbox', member, { displayName: 'Ngân hàng thử' })).status).toBe(403);
    const connected = await feed('connectSandbox', owner, { displayName: 'Ngân hàng thử' });
    expect(connected.status).toBe(200);
    const connectionId = String(connected.body.connectionId);
    // The API sealed the login and listed nothing: the worker's sync opens it and records the accounts it reaches.
    expect((await feed('listed', owner, { connectionId })).body).toEqual([]);
    // The connection shows in the owners' list at once, with nothing mapped yet (#2099); a member or viewer has no list
    // of connections, and another org's owner sees none of this org's.
    expect((await feed('connections', owner)).body).toContainEqual(expect.objectContaining({ id: connectionId, provider: 'bank_sandbox', displayName: 'Ngân hàng thử', status: 'active' }));
    expect((await feed('connections', member)).status).toBe(403);
    expect((await feed('connections', viewer)).status).toBe(403);
    expect((await rpc('bankFeeds/connections', await tokenFor(outsider), {}, otherSlug, feedApp)).body.map((c: { id: string }) => c.id)).not.toContain(connectionId);
    expect(await sync(connectionId)).toMatchObject({ accounts: 2, pages: 0 });
    expect((await feed('listed', owner, { connectionId })).body.map((a: { externalAccountId: string }) => a.externalAccountId)).toEqual(['SBX-001', 'SBX-002']);
    expect((await feed('listed', viewer, { connectionId })).status).toBe(403);
    // Sealed like any channel's: a credential row holds it, and no audit row or answer carries a sandbox secret.
    const stored = await admin(async (c) => (await c.query<{ provider: string }>('SELECT provider FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2', [orgId, connectionId])).rows);
    expect(stored).toEqual([{ provider: 'bank_sandbox' }]);
    expect(Number((await admin(async (c) => (await c.query<{ n: string }>('SELECT count(*) AS n FROM ludy_kernel.credential WHERE org_id = $1', [orgId])).rows[0]?.n)))).toBeGreaterThan(0);
    expect(JSON.stringify(connected.body)).not.toMatch(/sbx_/);
    expect(
      await admin(async (c) => (await c.query(`SELECT 1 FROM ludy_kernel.audit_event WHERE org_id = $1 AND detail::text LIKE '%sbx\\_%'`, [orgId])).rows),
    ).toEqual([]);
    expect((await rpc('channels/list', await tokenFor(owner), {}, slug, feedApp)).body.map((c: { id: string }) => c.id)).not.toContain(connectionId);

    const map = (who: Account, input: Record<string, unknown>) => feed('map', who, { connectionId, externalAccountId: 'SBX-001', bankAccount: '1121.VCB', idempotencyKey: randomUUID(), ...input });
    expect((await map(member, {})).status).toBe(403);
    expect((await map(viewer, {})).status).toBe(403);
    expect(await map(owner, { bankAccount: '331' })).toMatchObject({ status: 422, body: { code: 'NOT_A_BANK_ACCOUNT' } });
    expect(await map(owner, { externalAccountId: 'SBX-999' })).toMatchObject({ status: 422, body: { code: 'BANK_FEED_ACCOUNT_UNKNOWN' } });
    expect(await map(owner, { bankAccount: '1121.OLD' })).toMatchObject({ status: 422, body: { code: 'ACCOUNT_INACTIVE' } });
    const mapped = await map(owner, {});
    expect(mapped.status).toBe(200);
    // Mapping it again points it at another bank account of the same entity; another entity takes an unmap first.
    const again = await map(owner, { bankAccount: '1121' });
    expect(again.body.feedAccountId).toBe(mapped.body.feedAccountId);
    const branch = await admin(
      async (c) =>
        (await c.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh ngân hàng', 'branch', $2) RETURNING id`, [orgId, owner.userId])).rows[0]
          ?.id as string,
    );
    expect(await map(owner, { bankAccount: '1121', legalEntityId: branch })).toMatchObject({ status: 409, body: { code: 'BANK_FEED_ACCOUNT_MAPPED' } });
    const listed = await feed('accounts', viewer);
    expect(listed.status).toBe(200);
    expect(listed.body).toMatchObject([
      { id: mapped.body.feedAccountId, connectionId, provider: 'bank_sandbox', connectionName: 'Ngân hàng thử', connectionStatus: 'active', externalAccountId: 'SBX-001', bankAccount: '1121', lastSyncedAt: null },
    ]);
    // Another org sees none of it, and cannot map this connection.
    expect((await rpc('bankFeeds/accounts', await tokenFor(outsider), {}, otherSlug, feedApp)).body).toEqual([]);
    expect(
      await rpc('bankFeeds/map', await tokenFor(outsider), { connectionId, externalAccountId: 'SBX-001', bankAccount: '1121', idempotencyKey: randomUUID() }, otherSlug, feedApp),
    ).toMatchObject({ status: 404, body: { code: 'BANK_FEED_NOT_FOUND' } });

    // Unmapped, it is gone from the list; a second unmap finds nothing.
    expect((await feed('unmap', member, { feedAccountId: mapped.body.feedAccountId, idempotencyKey: randomUUID() })).status).toBe(403);
    expect((await feed('unmap', owner, { feedAccountId: mapped.body.feedAccountId, idempotencyKey: randomUUID() })).status).toBe(200);
    expect((await feed('accounts', owner)).body).toEqual([]);
    expect(await feed('unmap', owner, { feedAccountId: mapped.body.feedAccountId, idempotencyKey: randomUUID() })).toMatchObject({ status: 404, body: { code: 'BANK_FEED_ACCOUNT_NOT_FOUND' } });
  });

  // #2127 & #2128(b): revoked/expired connections with stale mappings stay visible to owners and admins, mapped
  // connections sort ahead of unmapped ones across the 500-row cap, and unmapping removes a revoked one once clear.
  it('surfaces revoked and expired connections with mappings, puts mapped connections first past 500, and unmaps them cleanly (#2127)', async () => {
    const testOwner: Account = { subject: randomUUID(), email: 'owner-2127@bank.test', session: randomUUID(), userId: '' };
    const testAdmin: Account = { subject: randomUUID(), email: 'admin-2127@bank.test', session: randomUUID(), userId: '' };
    const testMember: Account = { subject: randomUUID(), email: 'member-2127@bank.test', session: randomUUID(), userId: '' };
    const testViewer: Account = { subject: randomUUID(), email: 'viewer-2127@bank.test', session: randomUUID(), userId: '' };
    for (const who of [testOwner, testAdmin, testMember, testViewer]) {
      const me = await rpc('me/get', await tokenFor(who), undefined, null);
      expect(me.status).toBe(200);
      who.userId = String(me.body?.userId);
    }
    const createdOrg = await rpc('org/create', await tokenFor(testOwner), { name: 'Công ty Nguồn Ngắt 2127', idempotencyKey: randomUUID() }, null);
    expect(createdOrg.status).toBe(200);
    const testSlug = String(createdOrg.body?.slug);
    const testOrgId = String(createdOrg.body?.orgId);
    try {
      for (const [who, role] of [
        [testAdmin, 'admin'],
        [testMember, 'member'],
        [testViewer, 'viewer'],
      ] as const) {
        const invite = await rpc('org/invite', await tokenFor(testOwner, { mfa: true }), { email: who.email, role }, testSlug);
        expect(invite.status).toBe(200);
        expect((await rpc('invites/accept', await tokenFor(who), { token: String(invite.body?.acceptPath).split('#')[1] }, null)).status).toBe(200);
      }
      const feedOn = async (path: string, who: Account, input?: unknown) => rpc(`bankFeeds/${path}`, await tokenFor(who), input, testSlug, feedApp);
      const connectSbx = async (displayName: string) => {
        const res = await feedOn('connectSandbox', testOwner, { displayName });
        expect(res.status).toBe(200);
        return String(res.body.connectionId);
      };

      const cRevMapped = await connectSbx('Kết nối đã ngắt có gắn');
      const cRevUnmapped = await connectSbx('Kết nối đã ngắt trống');
      const cExpMapped = await connectSbx('Kết nối hết hạn có gắn');
      const cActiveUnmapped = await connectSbx('Kết nối mới chưa gắn');

      expect((await sync(cRevMapped, testOrgId)).accounts).toBe(2);
      expect((await sync(cExpMapped, testOrgId)).accounts).toBe(2);
      const mRevRes = await feedOn('map', testOwner, { connectionId: cRevMapped, externalAccountId: 'SBX-001', bankAccount: '1121', idempotencyKey: randomUUID() });
      const mExpRes = await feedOn('map', testOwner, { connectionId: cExpMapped, externalAccountId: 'SBX-001', bankAccount: '1121', idempotencyKey: randomUUID() });
      expect(mRevRes.status).toBe(200);
      expect(mExpRes.status).toBe(200);
      const mRev = String(mRevRes.body.feedAccountId);
      const mExp = String(mExpRes.body.feedAccountId);

      // Ingest bank_line rows under cRevMapped before disconnecting and unmapping mRev so we assert they stay readable and intact (#5349).
      const pulledRev = await sync(cRevMapped, testOrgId);
      expect(pulledRev.stored).toBeGreaterThan(0);
      const linesBeforeUnmap = await rpc('bank/lines', await tokenFor(testViewer), { bankAccount: '1121', period: '2026-11' }, testSlug, feedApp);
      expect(linesBeforeUnmap.status).toBe(200);
      expect(linesBeforeUnmap.body.lines).toHaveLength(pulledRev.stored);
      const readOrgLines = () =>
        admin(async (c) =>
          (
            await c.query<{ id: string; bank_account: string; amount: string; bank_ref: string | null }>(
              `SELECT id, bank_account, amount::text AS amount, bank_ref FROM ludy_finance.bank_line WHERE org_id = $1 ORDER BY value_date, import_id, position, id`,
              [testOrgId],
            )
          ).rows,
        );
      const dbLinesBeforeUnmap = await readOrgLines();
      expect(dbLinesBeforeUnmap).toHaveLength(pulledRev.stored);

      // Revoke cRevMapped and cRevUnmapped through the real disconnect command, expire cExpMapped, and make cActiveUnmapped strictly newer.
      expect((await rpc('channels/disconnect', await tokenFor(testOwner), { connectionId: cRevMapped, idempotencyKey: randomUUID() }, testSlug, feedApp)).status).toBe(200);
      expect((await rpc('channels/disconnect', await tokenFor(testOwner), { connectionId: cRevUnmapped, idempotencyKey: randomUUID() }, testSlug, feedApp)).status).toBe(200);
      await admin((c) => c.query(`UPDATE ludy_kernel.channel_connection SET status = 'expired' WHERE org_id = $1 AND id = $2`, [testOrgId, cExpMapped]));
      await admin((c) => c.query(`UPDATE ludy_kernel.channel_connection SET connected_at = pg_catalog.now() + interval '5 minutes' WHERE org_id = $1 AND id = $2`, [testOrgId, cActiveUnmapped]));

      // Both owner and admin see mapped revoked/expired connections ahead of the newer unmapped active one; unmapped revoked stays hidden.
      for (const manager of [testOwner, testAdmin]) {
        const list = (await feedOn('connections', manager)).body as Array<{ id: string; status: string }>;
        expect(list.map((c) => c.id)).toEqual(expect.arrayContaining([cRevMapped, cExpMapped, cActiveUnmapped]));
        expect(list.map((c) => c.id)).not.toContain(cRevUnmapped);
        expect(list.slice(0, 2).map((c) => c.id).sort()).toEqual([cRevMapped, cExpMapped].sort());
        expect(list[2]?.id).toBe(cActiveUnmapped);
        expect(list.find((c) => c.id === cRevMapped)?.status).toBe('revoked');
        expect(list.find((c) => c.id === cExpMapped)?.status).toBe('expired');
      }

      // Role boundaries & read-only behavior remain intact.
      expect((await feedOn('connections', testMember)).status).toBe(403);
      expect((await feedOn('connections', testViewer)).status).toBe(403);
      expect((await rpc('bankFeeds/connections', await tokenFor(outsider), {}, otherSlug, feedApp)).body.map((c: { id: string }) => c.id)).not.toContain(cRevMapped);
      expect((await feedOn('accounts', testViewer)).body).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: mRev, connectionId: cRevMapped, connectionStatus: 'revoked' }),
          expect.objectContaining({ id: mExp, connectionId: cExpMapped, connectionStatus: 'expired' }),
        ]),
      );

      // Even with >500 newer unmapped connections, mapped connections sort first and remain within the 500-row result.
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_kernel.channel_connection (org_id, provider, external_account_id, display_name, status, connected_by, connected_at)
           SELECT $1, 'bank_sandbox', 'sbx-bulk-2127-' || n, 'Bulk ' || n, 'active', $2, pg_catalog.now() + interval '1 hour'
           FROM pg_catalog.generate_series(1, 502) AS n`,
          [testOrgId, testOwner.userId],
        ),
      );
      const capped = (await feedOn('connections', testOwner)).body as Array<{ id: string }>;
      expect(capped).toHaveLength(500);
      expect(capped.slice(0, 2).map((c) => c.id).sort()).toEqual([cRevMapped, cExpMapped].sort());

      // Non-managers in the org and an outsider in another org cannot unmap mRev (#5349).
      expect((await feedOn('unmap', testMember, { feedAccountId: mRev, idempotencyKey: randomUUID() })).status).toBe(403);
      expect((await feedOn('unmap', testViewer, { feedAccountId: mRev, idempotencyKey: randomUUID() })).status).toBe(403);
      expect((await feedOn('unmap', outsider, { feedAccountId: mRev, idempotencyKey: randomUUID() })).status).toBe(403);
      expect(
        await rpc('bankFeeds/unmap', await tokenFor(outsider), { feedAccountId: mRev, idempotencyKey: randomUUID() }, otherSlug, feedApp),
      ).toMatchObject({ status: 404, body: { code: 'BANK_FEED_ACCOUNT_NOT_FOUND' } });

      // Unmapping on revoked & expired connections succeeds; once unmapped, the revoked connection leaves connections(),
      // while ingested bank_line rows under cRevMapped stay readable and intact.
      expect(await feedOn('unmap', testAdmin, { feedAccountId: mRev, idempotencyKey: randomUUID() })).toMatchObject({ status: 200, body: { feedAccountId: mRev } });
      expect(((await feedOn('accounts', testViewer)).body as Array<{ id: string }>).map((a) => a.id)).toEqual([mExp]);
      expect(((await feedOn('connections', testOwner)).body as Array<{ id: string }>).map((c) => c.id)).not.toContain(cRevMapped);
      const linesAfterUnmap = await rpc('bank/lines', await tokenFor(testViewer), { bankAccount: '1121', period: '2026-11' }, testSlug, feedApp);
      expect(linesAfterUnmap.status).toBe(200);
      expect(linesAfterUnmap.body.lines).toEqual(linesBeforeUnmap.body.lines);
      expect(await readOrgLines()).toEqual(dbLinesBeforeUnmap);

      expect(await feedOn('unmap', testOwner, { feedAccountId: mExp, idempotencyKey: randomUUID() })).toMatchObject({ status: 200, body: { feedAccountId: mExp } });
      expect((await feedOn('accounts', testViewer)).body).toEqual([]);

      await admin((c) => c.query(`DELETE FROM ludy_kernel.channel_connection WHERE org_id = $1 AND external_account_id LIKE 'sbx-bulk-2127-%'`, [testOrgId]));
      const afterCleanup = (await feedOn('connections', testOwner)).body as Array<{ id: string; status: string }>;
      expect(afterCleanup.map((c) => c.id)).toEqual([cActiveUnmapped, cExpMapped]);
      expect(afterCleanup.find((c) => c.id === cExpMapped)?.status).toBe('expired');
    } finally {
      await admin(async (c) => {
        await c.query(`DELETE FROM ludy_kernel.channel_connection WHERE org_id = $1 AND external_account_id LIKE 'sbx-bulk-2127-%'`, [testOrgId]);
        await c.query(`UPDATE ludy_kernel.channel_connection SET status = 'revoked' WHERE org_id = $1 AND status = 'active'`, [testOrgId]);
        await c.query(`UPDATE ludy_kernel.tenant SET status = 'closed' WHERE org_id = $1`, [testOrgId]);
      });
    }
  });

  it('skips the statement lines on or after the day a feed takes over, with a warning, and keeps the earlier ones (#4218)', async () => {
    expect((await rpc('accounts/create', await tokenFor(owner), { parentCode: '1121', code: '1121.CUT', name: 'Cut-over' })).status).toBe(200);
    const connectionId = String((await feed('connectSandbox', owner, { displayName: 'Ngân hàng cut-over' })).body.connectionId);
    await sync(connectionId);
    const map = (input: Record<string, unknown>) => feed('map', owner, { connectionId, externalAccountId: 'SBX-001', bankAccount: '1121.CUT', idempotencyKey: randomUUID(), ...input });
    // Days relative to today in Vietnam: the sandbox's first pull reaches back 7 days, so a cut-over may be set from today minus 7.
    const dayOf = (offset: number) => new Date(Date.parse(`${vietnamToday()}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
    const cut = dayOf(-3);
    // Not a day: refused by the contract; a day before the feed's reach: refused, as the feed would never fetch what the import skips.
    expect((await map({ feedFrom: '15/10/2026' })).status).toBe(400);
    expect(await map({ feedFrom: dayOf(-8) })).toMatchObject({ status: 422, body: { code: 'BANK_FEED_FROM_TOO_EARLY' } });
    expect((await map({ feedFrom: dayOf(-7) })).status).toBe(200);
    const mapped = await map({ feedFrom: cut });
    expect(mapped.status).toBe(200);
    expect(((await feed('accounts', viewer)).body as Array<{ feedFrom: string | null }>).map((a) => a.feedFrom)).toEqual([cut]);
    // Before the feed has pulled, nothing it supplies is in the books: a file keeps all its lines (the first pull may start later than the day set and the day then moves up).
    const early = [row(dayOf(-6), '100000', '', '', 'EARLY-A'), row(dayOf(-1), '100000', '', '', 'EARLY-B')];
    expect((await preview(early, '1121.CUT')).body.feed).toBeUndefined();
    expect((await preview(early, '1121.CUT')).body.counts).toMatchObject({ new: 2, duplicate: 0 });
    // Pulled once (the cursor is set; the sandbox's pull is not run here so the account holds only the file's lines): from the day on the feed supplies.
    await admin((c) => c.query('UPDATE ludy_finance.bank_feed_account SET cursor = $3 WHERE org_id = $1 AND id = $2', [orgId, mapped.body.feedAccountId, dayOf(-4)]));
    const rows = [row(dayOf(-6), '100000', '', '', 'CUT-A'), row(dayOf(-4), '200000', '', '', 'CUT-B'), row(cut, '300000', '', '', 'CUT-C'), row(dayOf(-1), '400000', '', '', 'CUT-D')];
    const shown = await preview(rows, '1121.CUT');
    expect(shown.status).toBe(200);
    expect(shown.body.counts).toMatchObject({ new: 2, duplicate: 2 });
    expect(shown.body.feed).toEqual({ from: cut, leftOut: 2 });
    expect(shown.body.rows.map((r: { status: string }) => r.status)).toEqual(['new', 'new', 'duplicate', 'duplicate']);
    // Imported, only the days before the cut-over are stored; the same file again stores nothing.
    expect(await importFile(rows, '1121.CUT')).toMatchObject({ status: 200, body: { counts: { new: 2, duplicate: 2 }, feed: { from: cut, leftOut: 2 } } });
    const cutActivity = await admin(
      async (c) =>
        (
          await c.query<{ summary: string }>(
            `SELECT summary FROM ludy_kernel.activity WHERE org_id = $1 AND kind = 'bank.statement_imported' ORDER BY occurred_at DESC LIMIT 1`,
            [orgId],
          )
        ).rows[0]?.summary,
    );
    expect(cutActivity).toContain('0 dòng đã có, 2 dòng bỏ qua');
    expect(cutActivity).toContain(cut);
    expect((await stored('1121.CUT')).map((l) => l.bank_ref)).toEqual(['CUT-A', 'CUT-B']);
    expect(await importFile(rows, '1121.CUT')).toMatchObject({ status: 200, body: { counts: { new: 0, duplicate: 4 } } });
    // Another bank account has no cut-over and takes the same lines; clearing the day on this one lifts the skip.
    expect(await importFile(rows, '1121.VCB')).toMatchObject({ status: 200, body: { counts: { new: 4 } } });
    expect((await map({ feedFrom: null })).status).toBe(200);
    const cleared = await preview(rows, '1121.CUT');
    expect(cleared.body.feed).toBeUndefined();
    expect(cleared.body.counts).toMatchObject({ new: 2, duplicate: 2 });
    // A remap with no feedFrom leaves the day as it is.
    expect((await map({ feedFrom: cut })).status).toBe(200);
    expect((await map({})).status).toBe(200);
    expect(((await feed('accounts', viewer)).body as Array<{ feedFrom: string | null }>).map((a) => a.feedFrom)).toEqual([cut]);
    // A feed that stopped supplies nothing, so it must not keep file lines out: an expired connection lifts the skip.
    const setStatus = (status: string) => admin((c) => c.query('UPDATE ludy_kernel.channel_connection SET status = $3 WHERE org_id = $1 AND id = $2', [orgId, connectionId, status]));
    await setStatus('expired');
    expect((await preview(rows, '1121.CUT')).body.feed).toBeUndefined();
    await setStatus('active');
    expect((await preview(rows, '1121.CUT')).body.feed).toEqual({ from: cut, leftOut: 2 });
    // A first pull that runs later than the day set (here: the day is set in SQL to before the pull's window, as a delay across midnight would leave it) moves the day up to where the pull really starts.
    const feedFromOf = async () => (await admin((c) => c.query<{ feed_from: string }>(`SELECT to_char(feed_from, 'YYYY-MM-DD') AS feed_from FROM ludy_finance.bank_feed_account WHERE org_id = $1 AND id = $2`, [orgId, mapped.body.feedAccountId]))).rows[0]?.feed_from;
    await admin((c) => c.query('UPDATE ludy_finance.bank_feed_account SET feed_from = $3, cursor = NULL, last_synced_at = NULL WHERE org_id = $1 AND id = $2', [orgId, mapped.body.feedAccountId, dayOf(-9)]));
    await sync(connectionId);
    expect(await feedFromOf()).toBe(dayOf(-7));
    // The move-up is on the trail, with the day it was and the day it became.
    const moved = await admin((c) => c.query<{ detail: Record<string, unknown> }>(`SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND detail ? 'feedFromMovedTo' ORDER BY occurred_at DESC LIMIT 1`, [orgId]));
    expect(moved.rows[0]?.detail).toMatchObject({ feedFromMovedTo: dayOf(-7), feedFromWas: dayOf(-9) });
    // The pull leaves out the lines the feed brings from before the day: nothing it stored is dated before it.
    const fed = (await stored('1121.CUT')).filter((l) => l.bank_ref !== null && !l.bank_ref.startsWith('CUT-'));
    expect(fed.every((l) => l.value_date >= (dayOf(-7)))).toBe(true);
    // Once the account has synced, the day cannot move earlier (the lines the feed left out are not fetched again); later, or cleared, it can.
    await admin((c) => c.query('UPDATE ludy_finance.bank_feed_account SET feed_from = $3 WHERE org_id = $1 AND id = $2', [orgId, mapped.body.feedAccountId, dayOf(-2)]));
    expect(await map({ feedFrom: dayOf(-5) })).toMatchObject({ status: 422, body: { code: 'BANK_FEED_FROM_MOVED_EARLIER' } });
    expect((await map({ feedFrom: dayOf(-1) })).status).toBe(200);
    expect((await map({ feedFrom: null })).status).toBe(200);
    // Clearing the day does not open a way round the rule: with none set, a new day may not be earlier than the day the cursor has reached.
    await admin((c) => c.query('UPDATE ludy_finance.bank_feed_account SET cursor = $3 WHERE org_id = $1 AND id = $2', [orgId, mapped.body.feedAccountId, dayOf(-2)]));
    // The sandbox cursor is the last day pulled, so the first day still fetched is the next one: the cursor's day itself is refused.
    expect(await map({ feedFrom: dayOf(-5) })).toMatchObject({ status: 422, body: { code: 'BANK_FEED_FROM_MOVED_EARLIER' } });
    expect(await map({ feedFrom: dayOf(-2) })).toMatchObject({ status: 422, body: { code: 'BANK_FEED_FROM_MOVED_EARLIER' } });
    expect((await feed('accounts', viewer)).body[0].feedFromEarliest).toBe(dayOf(-1));
    expect((await map({ feedFrom: dayOf(-1) })).status).toBe(200);
    expect((await map({ feedFrom: null })).status).toBe(200);
    // A cursor that cannot be read gives no day to vouch for: the day is refused and the view says so.
    await admin((c) => c.query('UPDATE ludy_finance.bank_feed_account SET cursor = $3 WHERE org_id = $1 AND id = $2', [orgId, mapped.body.feedAccountId, 'not-a-cursor']));
    expect(await map({ feedFrom: dayOf(-1) })).toMatchObject({ status: 422, body: { code: 'BANK_FEED_FROM_UNKNOWN' } });
    expect((await feed('accounts', viewer)).body[0].feedFromEarliest).toBeNull();
    // A Tingee connection writes its cursor as yyyyMMddHHmmss: the floor is the day after, or the day itself at midnight.
    const stampOf = (day: string, time: string) => `${day.replaceAll('-', '')}${time}`;
    await admin((c) => c.query(`UPDATE ludy_kernel.channel_connection SET provider = 'bank_tingee' WHERE org_id = $1 AND id = $2`, [orgId, connectionId]));
    await admin((c) => c.query('UPDATE ludy_finance.bank_feed_account SET cursor = $3 WHERE org_id = $1 AND id = $2', [orgId, mapped.body.feedAccountId, stampOf(dayOf(-2), '083000')]));
    expect((await feed('accounts', viewer)).body[0].feedFromEarliest).toBe(dayOf(-1));
    expect(await map({ feedFrom: dayOf(-2) })).toMatchObject({ status: 422, body: { code: 'BANK_FEED_FROM_MOVED_EARLIER' } });
    expect((await map({ feedFrom: dayOf(-1) })).status).toBe(200);
    expect((await map({ feedFrom: null })).status).toBe(200);
    await admin((c) => c.query('UPDATE ludy_finance.bank_feed_account SET cursor = $3 WHERE org_id = $1 AND id = $2', [orgId, mapped.body.feedAccountId, stampOf(dayOf(-2), '000000')]));
    expect((await feed('accounts', viewer)).body[0].feedFromEarliest).toBe(dayOf(-2));
    // Back to the sandbox provider: the connection is only a stand-in for Tingee's cursor here, and other tests count Tingee connections.
    await admin((c) => c.query(`UPDATE ludy_kernel.channel_connection SET provider = 'bank_sandbox' WHERE org_id = $1 AND id = $2`, [orgId, connectionId]));
    expect((await feed('unmap', owner, { feedAccountId: mapped.body.feedAccountId, idempotencyKey: randomUUID() })).status).toBe(200);
  });

  // #4226: multiple active bank feed links on one bank account keep their own cut-over on pulls and take the latest cut-over for statement imports only once every active link has a cut-over and a cursor.
  describe('bank feed cut-over with several links on one bank account (#4226)', () => {
    const dayOf = (offset: number) => new Date(Date.parse(`${vietnamToday()}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
    const pull = (feedAccountId: string, fromCursor: string | null, cursor: string, lines: BankFeedLine[]) =>
      worker.execute<BankImportResult>('finance.bank_feed.record_pull', { feedAccountId, fromCursor, lines, cursor }, { actor: SYSTEM, orgId });
    const pullAudit = async (feedAccountId: string) =>
      (
        await admin((c) =>
          c.query<{ detail: Record<string, unknown> }>(
            `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.bank_feed.record_pull' AND outcome = 'ok' AND detail ->> 'feedAccountId' = $2 ORDER BY occurred_at DESC, id DESC LIMIT 1`,
            [orgId, feedAccountId],
          ),
        )
      ).rows[0]?.detail;
    const latestPullAudit = async () =>
      (
        await admin((c) =>
          c.query<{ detail: Record<string, unknown> }>(
            `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.bank_feed.record_pull' AND outcome = 'ok' ORDER BY occurred_at DESC, id DESC LIMIT 1`,
            [orgId],
          ),
        )
      ).rows[0]?.detail;
    const setupAccount = async (bankAccount: string) => {
      expect((await rpc('accounts/create', await tokenFor(owner), { parentCode: '1121', code: bankAccount, name: `Multi-link ${bankAccount}` })).status).toBe(200);
      const connA = String((await feed('connectSandbox', owner, { displayName: `Ngân hàng A (${bankAccount})` })).body.connectionId);
      const connB = String((await feed('connectSandbox', owner, { displayName: `Ngân hàng B (${bankAccount})` })).body.connectionId);
      await sync(connA);
      await sync(connB);
      const mapLink = async (connectionId: string, externalAccountId: string, feedFrom: string | null) => {
        const res = await feed('map', owner, { connectionId, externalAccountId, bankAccount, feedFrom, idempotencyKey: randomUUID() });
        expect(res.status).toBe(200);
        return String(res.body.feedAccountId);
      };
      const cleanup = async (connections: readonly string[], feedAccountIds: readonly string[]) => {
        for (const id of feedAccountIds) {
          expect((await feed('unmap', owner, { feedAccountId: id, idempotencyKey: randomUUID() })).status).toBe(200);
        }
        for (const id of connections) {
          await admin((c) => c.query(`UPDATE ludy_kernel.channel_connection SET status = 'revoked' WHERE org_id = $1 AND id = $2`, [orgId, id]));
        }
      };
      return { connA, connB, mapLink, cleanup };
    };

    it('filters each feed link by its own cut-over and uses the latest cut-over for statement imports when all active links are synced', async () => {
      const { connA, connB, mapLink, cleanup } = await setupAccount('1121.MLT1');
      const earlyCut = dayOf(-5);
      const lateCut = dayOf(-2);
      const linkIds: string[] = [];

      try {
        const linkAId = await mapLink(connA, 'SBX-001', earlyCut);
        linkIds.push(linkAId);
        const linkBId = await mapLink(connB, 'SBX-002', lateCut);
        linkIds.push(linkBId);

        // Each feed link filters incoming lines strictly against its own feed_from, never borrowing the other link's day.
        const pullA = await pull(linkAId, null, dayOf(-1), [
          feedLine(dayOf(-6), '100000', 'MLT1-A-D6'),
          feedLine(earlyCut, '200000', 'MLT1-A-D5'),
          feedLine(dayOf(-3), '300000', 'MLT1-A-D3'),
          feedLine(dayOf(-1), '400000', 'MLT1-A-D1'),
        ]);
        expect(pullA.counts).toEqual({ new: 3, duplicate: 0, ambiguous: 0, conflict: 0, invalid: 0 });
        expect(await pullAudit(linkAId)).toMatchObject({ feedAccountId: linkAId, feedFrom: earlyCut, skippedBeforeFeedFrom: 1 });

        const pullB = await pull(linkBId, null, dayOf(0), [
          feedLine(earlyCut, '500000', 'MLT1-B-D5'),
          feedLine(dayOf(-3), '600000', 'MLT1-B-D3'),
          feedLine(lateCut, '700000', 'MLT1-B-D2'),
          feedLine(dayOf(0), '800000', 'MLT1-B-D0'),
        ]);
        expect(pullB.counts).toEqual({ new: 2, duplicate: 0, ambiguous: 0, conflict: 0, invalid: 0 });
        expect(await pullAudit(linkBId)).toMatchObject({ feedAccountId: linkBId, feedFrom: lateCut, skippedBeforeFeedFrom: 2 });
        expect((await stored('1121.MLT1')).map((l) => l.bank_ref)).toEqual(['MLT1-A-D5', 'MLT1-A-D3', 'MLT1-B-D2', 'MLT1-A-D1', 'MLT1-B-D0']);

        // Statement import takes MAX(feed_from): days before lateCut (including days between earlyCut and lateCut) are kept and deduplicated.
        const stmtRows = [
          row(dayOf(-6), '100000', '', '', 'MLT1-S-D6'),
          row(dayOf(-4), '150000', '', '', 'MLT1-S-D4'),
          row(dayOf(-3), '300000', '', '', 'MLT1-A-D3'),
          row(lateCut, '750000', '', '', 'MLT1-S-D2'),
          row(dayOf(-1), '850000', '', '', 'MLT1-S-D1'),
        ];
        const shown = await preview(stmtRows, '1121.MLT1');
        expect(shown.status).toBe(200);
        expect(shown.body.feed).toEqual({ from: lateCut, leftOut: 2 });
        expect(shown.body.counts).toMatchObject({ new: 2, duplicate: 3 });
        expect(shown.body.rows.map((r: { status: string }) => r.status)).toEqual(['new', 'new', 'duplicate', 'duplicate', 'duplicate']);

        expect(await importFile(stmtRows, '1121.MLT1')).toMatchObject({ status: 200, body: { counts: { new: 2, duplicate: 3 } } });
        expect((await stored('1121.MLT1')).map((l) => l.bank_ref)).toEqual([
          'MLT1-S-D6',
          'MLT1-A-D5',
          'MLT1-S-D4',
          'MLT1-A-D3',
          'MLT1-B-D2',
          'MLT1-A-D1',
          'MLT1-B-D0',
        ]);
      } finally {
        await cleanup([connA, connB], linkIds);
      }
    });

    it('returns no cut-over for statement imports when any active link is unsynced or has no feed_from', async () => {
      const { connA, connB, mapLink, cleanup } = await setupAccount('1121.MLT2');
      const earlyCut = dayOf(-5);
      const lateCut = dayOf(-2);
      const linkIds: string[] = [];

      try {
        const linkAId = await mapLink(connA, 'SBX-001', earlyCut);
        linkIds.push(linkAId);
        const linkBId = await mapLink(connB, 'SBX-002', lateCut);
        linkIds.push(linkBId);

        const pullA = await pull(linkAId, null, dayOf(-1), [feedLine(earlyCut, '200000', 'MLT2-A-D5')]);
        expect(pullA.counts).toEqual({ new: 1, duplicate: 0, ambiguous: 0, conflict: 0, invalid: 0 });
        expect(await latestPullAudit()).toMatchObject({ feedAccountId: linkAId, bankAccount: '1121.MLT2', importId: pullA.importId, source: 'bank_sandbox', new: 1 });
        expect(await pullAudit(linkAId)).toMatchObject({ feedAccountId: linkAId, importId: pullA.importId });
        // Link B is active with cursor IS NULL, so statement import must not skip days yet.
        const unsyncedRows = [row(dayOf(-4), '150000', '', '', 'MLT2-U-D4'), row(dayOf(-1), '250000', '', '', 'MLT2-U-D1')];
        const unsyncedPreview = await preview(unsyncedRows, '1121.MLT2');
        expect(unsyncedPreview.body.feed).toBeUndefined();
        expect(unsyncedPreview.body.counts).toMatchObject({ new: 2, duplicate: 0 });
        expect(await importFile(unsyncedRows, '1121.MLT2')).toMatchObject({ status: 200, body: { counts: { new: 2, duplicate: 0 } } });
        expect((await stored('1121.MLT2')).map((l) => l.bank_ref)).toEqual(['MLT2-A-D5', 'MLT2-U-D4', 'MLT2-U-D1']);

        // Once Link B also pulls, MAX(feed_from) becomes active.
        const pullB = await pull(linkBId, null, dayOf(-1), [feedLine(lateCut, '700000', 'MLT2-B-D2')]);
        expect(await latestPullAudit()).toMatchObject({ feedAccountId: linkBId, importId: pullB.importId });
        expect((await preview([row(dayOf(0), '900000', '', '', 'MLT2-CHK')], '1121.MLT2')).body.feed).toEqual({ from: lateCut, leftOut: 1 });

        // Clearing feed_from on one active link disables cut-over skipping across the whole account while leaving its own pulls unfiltered.
        await mapLink(connB, 'SBX-002', null);
        const nullRows = [row(dayOf(-3), '300000', '', '', 'MLT2-N-D3'), row(dayOf(0), '400000', '', '', 'MLT2-N-D0')];
        const nullPreview = await preview(nullRows, '1121.MLT2');
        expect(nullPreview.body.feed).toBeUndefined();
        expect(nullPreview.body.counts).toMatchObject({ new: 2, duplicate: 0 });
        expect(await importFile(nullRows, '1121.MLT2')).toMatchObject({ status: 200, body: { counts: { new: 2, duplicate: 0 } } });

        const nullPull = await pull(linkBId, dayOf(-1), dayOf(0), [feedLine(dayOf(-6), '120000', 'MLT2-B-D6')]);
        expect(nullPull.counts).toMatchObject({ new: 1, duplicate: 0 });
        expect(await latestPullAudit()).toMatchObject({ feedAccountId: linkBId, importId: nullPull.importId });
        expect((await stored('1121.MLT2')).map((l) => l.bank_ref)).toEqual([
          'MLT2-B-D6',
          'MLT2-A-D5',
          'MLT2-U-D4',
          'MLT2-N-D3',
          'MLT2-B-D2',
          'MLT2-U-D1',
          'MLT2-N-D0',
        ]);
      } finally {
        await cleanup([connA, connB], linkIds);
      }
    });

    it('ignores revoked, expired, and error links when computing cut-over', async () => {
      const { connA, connB, mapLink, cleanup } = await setupAccount('1121.MLT3');
      const earlyCut = dayOf(-5);
      const lateCut = dayOf(-2);
      const linkIds: string[] = [];

      try {
        const linkAId = await mapLink(connA, 'SBX-001', earlyCut);
        linkIds.push(linkAId);
        const linkBId = await mapLink(connB, 'SBX-002', null);
        linkIds.push(linkBId);

        await pull(linkAId, null, dayOf(-1), []);
        expect(await latestPullAudit()).toMatchObject({ feedAccountId: linkAId, lines: 0 });
        const rows = [row(dayOf(-6), '100000', '', '', 'MLT3-D6'), row(dayOf(-4), '200000', '', '', 'MLT3-D4'), row(dayOf(-1), '300000', '', '', 'MLT3-D1')];
        expect((await preview(rows, '1121.MLT3')).body.feed).toBeUndefined();

        // Revoking Link B (which had feed_from = null and cursor = null) leaves Link A as the only active link.
        await admin((c) => c.query(`UPDATE ludy_kernel.channel_connection SET status = 'revoked' WHERE org_id = $1 AND id = $2`, [orgId, connB]));
        const afterRevoke = await preview(rows, '1121.MLT3');
        expect(afterRevoke.body.feed).toEqual({ from: earlyCut, leftOut: 2 });
        expect(afterRevoke.body.counts).toMatchObject({ new: 1, duplicate: 2 });

        // An expired link with a later feed_from and null cursor is also ignored.
        await admin((c) => c.query(`UPDATE ludy_kernel.channel_connection SET status = 'expired' WHERE org_id = $1 AND id = $2`, [orgId, connB]));
        await admin((c) => c.query(`UPDATE ludy_finance.bank_feed_account SET feed_from = $3, cursor = NULL WHERE org_id = $1 AND id = $2`, [orgId, linkBId, lateCut]));
        expect((await preview(rows, '1121.MLT3')).body.feed).toEqual({ from: earlyCut, leftOut: 2 });

        // A link in error state with feed_from = null and cursor = null is also ignored.
        await admin((c) => c.query(`UPDATE ludy_kernel.channel_connection SET status = 'error' WHERE org_id = $1 AND id = $2`, [orgId, connB]));
        await admin((c) => c.query(`UPDATE ludy_finance.bank_feed_account SET feed_from = NULL, cursor = NULL WHERE org_id = $1 AND id = $2`, [orgId, linkBId]));
        const afterError = await preview(rows, '1121.MLT3');
        expect(afterError.body.feed).toEqual({ from: earlyCut, leftOut: 2 });
        expect(afterError.body.counts).toMatchObject({ new: 1, duplicate: 2 });

        // With no active link left, statement import does not skip days.
        await admin((c) => c.query(`UPDATE ludy_kernel.channel_connection SET status = 'revoked' WHERE org_id = $1 AND id = $2`, [orgId, connA]));
        const noneActive = await preview(rows, '1121.MLT3');
        expect(noneActive.body.feed).toBeUndefined();
        expect(noneActive.body.counts).toMatchObject({ new: 3, duplicate: 0 });
      } finally {
        await cleanup([connA, connB], linkIds);
      }
    });

    it('ignores a bank feed cut-over mapping in another legal entity (#4223)', async () => {
      const { connA, connB, cleanup } = await setupAccount('1121.MLT4');
      const cut = dayOf(-2);
      const branch = await admin(
        async (c) =>
          (await c.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh cut-over', 'branch', $2) RETURNING id`, [orgId, owner.userId])).rows[0]
            ?.id as string,
      );
      const defId = await defaultEntity();
      const mapEntity = async (connectionId: string, externalAccountId: string, legalEntityId: string, feedFrom: string | null) => {
        const res = await feed('map', owner, { connectionId, externalAccountId, bankAccount: '1121.MLT4', legalEntityId, feedFrom, idempotencyKey: randomUUID() });
        expect(res.status).toBe(200);
        return String(res.body.feedAccountId);
      };
      const branchLinkId = await mapEntity(connA, 'SBX-001', branch, cut);
      let defLinkId: string | null = null;

      try {
        await pull(branchLinkId, null, dayOf(-1), []);
        const stmtRows = [row(dayOf(-4), '100000', '', '', 'ENT-D4'), row(dayOf(-1), '200000', '', '', 'ENT-D1')];
        // Branch has a synced cut-over mapping on 1121.MLT4, while the default entity has none: default entity keeps all lines.
        const defPreview = await rpc('bank/preview', await tokenFor(member), { bankAccount: '1121.MLT4', filename: 'sao-ke.xlsx', rows: stmtRows, legalEntityId: defId });
        expect(defPreview.status).toBe(200);
        expect(defPreview.body.feed).toBeUndefined();
        expect(defPreview.body.counts).toMatchObject({ new: 2, duplicate: 0 });

        // Once default entity also maps and syncs with cut-over, an unsynced/null mapping in the branch does not disable default entity's cut-over.
        defLinkId = await mapEntity(connB, 'SBX-002', defId, cut);
        await pull(defLinkId, null, dayOf(-1), []);
        await admin((c) => c.query(`UPDATE ludy_finance.bank_feed_account SET feed_from = NULL, cursor = NULL WHERE org_id = $1 AND id = $2`, [orgId, branchLinkId]));
        const withOwnLink = await rpc('bank/preview', await tokenFor(member), { bankAccount: '1121.MLT4', filename: 'sao-ke.xlsx', rows: stmtRows, legalEntityId: defId });
        expect(withOwnLink.status).toBe(200);
        expect(withOwnLink.body.feed).toEqual({ from: cut, leftOut: 1 });
        expect(withOwnLink.body.counts).toMatchObject({ new: 1, duplicate: 1 });
      } finally {
        await cleanup([connA, connB], defLinkId ? [branchLinkId, defLinkId] : [branchLinkId]);
      }
    });
  });

  it('maps only a bank feed connection, and only an active one', async () => {
    const social = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_kernel.channel_connection (org_id, provider, external_account_id, display_name, connected_by) VALUES ($1, 'sandbox', $2, 'Trang', $3) RETURNING id`,
            [orgId, randomUUID(), owner.userId],
          )
        ).rows[0]?.id as string,
    );
    expect(await feed('map', owner, { connectionId: social, externalAccountId: 'SBX-001', bankAccount: '1121', idempotencyKey: randomUUID() })).toMatchObject({
      status: 404,
      body: { code: 'BANK_FEED_NOT_FOUND' },
    });
    const connectionId = String((await feed('connectSandbox', owner, { displayName: 'Ngân hàng cũ' })).body.connectionId);
    await admin((c) => c.query(`UPDATE ludy_kernel.channel_connection SET status = 'revoked' WHERE org_id = $1 AND id = $2`, [orgId, connectionId]));
    expect(await feed('map', owner, { connectionId, externalAccountId: 'SBX-001', bankAccount: '1121', idempotencyKey: randomUUID() })).toMatchObject({
      status: 422,
      body: { code: 'BANK_FEED_INACTIVE' },
    });
  });

  // Part 2b: the sync stores a mapped account's lines once, however often it runs, and moves the cursor with them.
  it("pulls a mapped account's lines into its bank account once, and moves its cursor", async () => {
    const connectionId = String((await feed('connectSandbox', owner, { displayName: 'Ngân hàng đồng bộ' })).body.connectionId);
    await sync(connectionId);
    const mapped = await feed('map', owner, { connectionId, externalAccountId: 'SBX-002', bankAccount: '1121', idempotencyKey: randomUUID() });
    expect(mapped.status).toBe(200);
    const before = (await stored('1121')).length;
    const first = await sync(connectionId);
    expect(first.pages).toBe(1);
    expect(first.stored).toBeGreaterThan(0);
    const lines = await stored('1121');
    expect(lines.length - before).toBe(first.stored);
    expect(lines.filter((l) => l.dedupe_key?.startsWith('ref:SBX-002-')).length).toBe(first.stored);
    const account = (await feed('accounts', owner)).body.find((a: { id: string }) => a.id === mapped.body.feedAccountId);
    expect(account.lastSyncedAt).not.toBeNull();
    // Again: the cursor is at yesterday, so nothing new; and a pull from the start again stores nothing twice.
    expect((await sync(connectionId)).stored).toBe(0);
    await admin((c) => c.query('UPDATE ludy_finance.bank_feed_account SET cursor = NULL WHERE org_id = $1 AND id = $2', [orgId, mapped.body.feedAccountId]));
    expect((await sync(connectionId)).stored).toBe(0);
    expect((await stored('1121')).length).toBe(lines.length);
    // The pull takes the mapping's account and entity, never the job's: a page for an unknown mapping is refused.
    await expect(
      worker.execute('finance.bank_feed.record_pull', { feedAccountId: randomUUID(), fromCursor: null, lines: [], cursor: '2026-11-01' }, { actor: SYSTEM, orgId }),
    ).rejects.toMatchObject({ code: 'BANK_FEED_ACCOUNT_NOT_FOUND' });
    // A late sync's page, pulled from a cursor the account has moved past, never moves it back.
    const at = (await admin(async (c) => (await c.query<{ cursor: string }>('SELECT cursor FROM ludy_finance.bank_feed_account WHERE org_id = $1 AND id = $2', [orgId, mapped.body.feedAccountId])).rows[0]?.cursor)) as string;
    await expect(
      worker.execute('finance.bank_feed.record_pull', { feedAccountId: mapped.body.feedAccountId, fromCursor: '2026-01-01', lines: [], cursor: '2026-01-31' }, { actor: SYSTEM, orgId }),
    ).rejects.toMatchObject({ code: 'BANK_FEED_CURSOR_MOVED' });
    expect((await admin(async (c) => (await c.query<{ cursor: string }>('SELECT cursor FROM ludy_finance.bank_feed_account WHERE org_id = $1 AND id = $2', [orgId, mapped.body.feedAccountId])).rows[0]?.cursor))).toBe(at);
  });

  it('flags a feed line matching a stored file line on account, date and amount when references differ, dedupes re-pulls, and leaves same-source pairs unflagged (#4227)', async () => {
    expect((await rpc('accounts/create', await tokenFor(owner), { parentCode: '1121', code: '1121.XSRC', name: 'Cross-source dedupe' })).status).toBe(200);
    const connectionId = String((await feed('connectSandbox', owner, { displayName: 'Ngân hàng đối chiếu chéo' })).body.connectionId);
    await sync(connectionId);
    const mapped = await feed('map', owner, { connectionId, externalAccountId: 'SBX-001', bankAccount: '1121.XSRC', idempotencyKey: randomUUID() });
    expect(mapped.status).toBe(200);
    const feedAccountId = String(mapped.body.feedAccountId);

    try {
      // 1. File statement imported first (user actor -> created_by IS NOT NULL).
      const imported = await importFile([row('10/10/2026', '1.500.000', '', '', 'FILE-4227-1', 'Khách chuyển khoản')], '1121.XSRC');
      expect(imported).toMatchObject({ status: 200, body: { counts: { new: 1, duplicate: 0, ambiguous: 0 } } });

      // Feed pull brings a line with a different reference on the same (date, amount): stored keyless and flagged ambiguous, preserving bank_ref.
      const pull1 = await worker.execute<BankImportResult>(
        'finance.bank_feed.record_pull',
        { feedAccountId, fromCursor: null, cursor: '2026-10-10', lines: [feedLine('2026-10-10', '1500000', 'FEED-4227-1', null, 'Thanh toán qua feed')] },
        { actor: SYSTEM, orgId },
      );
      expect(pull1.counts).toEqual({ new: 0, duplicate: 0, ambiguous: 1, conflict: 0, invalid: 0 });
      // The event that tells the owners and admins counts the line to look at and names no conflict (#2197).
      expect(await importedEvent(pull1.importId)).toEqual({ importId: pull1.importId, bankAccount: '1121.XSRC', ambiguous: 1 });
      expect((await stored('1121.XSRC')).map((l) => [l.value_date, Number(l.amount), l.bank_ref, l.dedupe_key, l.ambiguous])).toEqual([
        ['2026-10-10', 1500000, 'FILE-4227-1', 'ref:FILE-4227-1', false],
        ['2026-10-10', 1500000, 'FEED-4227-1', null, true],
      ]);

      const feedActivity = await admin(
        async (c) =>
          (
            await c.query<{ summary: string }>(
              `SELECT summary FROM ludy_kernel.activity WHERE org_id = $1 AND record_type = 'finance.bank_account' AND record_id = $2 AND kind = 'bank.feed_received'`,
              [orgId, pull1.importId],
            )
          ).rows[0]?.summary,
      );
      expect(feedActivity).toContain('1 dòng cần kiểm tra');
      const openSummary = (await rpc('bank/openLines', await tokenFor(viewer), undefined)).body.accounts.find((a: { bankAccount: string }) => a.bankAccount === '1121.XSRC');
      expect(openSummary).toMatchObject({ bankAccount: '1121.XSRC', open: 2, ambiguous: 1 });
      expect((await lines('2026-10', '1121.XSRC')).body.lines.map((l: { reference: string; ambiguous: boolean }) => [l.reference, l.ambiguous])).toEqual([
        ['FILE-4227-1', false],
        ['FEED-4227-1', true],
      ]);

      // 2. Second pull of the exact same feed line dedupes as duplicate via stored.refs without re-inserting.
      const pull2 = await worker.execute<BankImportResult>(
        'finance.bank_feed.record_pull',
        { feedAccountId, fromCursor: '2026-10-10', cursor: '2026-10-11', lines: [feedLine('2026-10-10', '1500000', 'FEED-4227-1', null, 'Thanh toán qua feed')] },
        { actor: SYSTEM, orgId },
      );
      expect(pull2.counts).toEqual({ new: 0, duplicate: 1, ambiguous: 0, conflict: 0, invalid: 0 });
      expect(await stored('1121.XSRC')).toHaveLength(2);

      // 3. Two distinct feed lines with distinct references on the same (date, amount) with no stored file line stay new (ambiguous: false),
      //    and a subsequent feed line on that same (date, amount) also stays new because stored feed lines have created_by IS NULL.
      const legalEntityId = await defaultEntity();
      const feedBatch = await worker.execute<BankImportResult>(
        'finance.bank.ingest',
        {
          bankAccount: '1121.XSRC',
          legalEntityId,
          source: 'sandbox',
          lines: [
            feedLine('2026-10-15', '500000', 'FEED-4227-A', null, 'Chuyển khoản 1'),
            feedLine('2026-10-15', '500000', 'FEED-4227-B', null, 'Chuyển khoản 2'),
          ],
        },
        { actor: SYSTEM, orgId },
      );
      expect(feedBatch.counts).toEqual({ new: 2, duplicate: 0, ambiguous: 0, conflict: 0, invalid: 0 });

      const feedNext = await worker.execute<BankImportResult>(
        'finance.bank.ingest',
        { bankAccount: '1121.XSRC', legalEntityId, source: 'sandbox', lines: [feedLine('2026-10-15', '500000', 'FEED-4227-C', null, 'Chuyển khoản 3')] },
        { actor: SYSTEM, orgId },
      );
      expect(feedNext.counts).toEqual({ new: 1, duplicate: 0, ambiguous: 0, conflict: 0, invalid: 0 });
      expect((await stored('1121.XSRC')).filter((l) => l.value_date === '2026-10-15').map((l) => [l.bank_ref, l.dedupe_key, l.ambiguous])).toEqual([
        ['FEED-4227-A', 'ref:FEED-4227-A', false],
        ['FEED-4227-B', 'ref:FEED-4227-B', false],
        ['FEED-4227-C', 'ref:FEED-4227-C', false],
      ]);

      // 4. Two distinct file lines with distinct references on the same (date, amount) stay new (non-feed callers do not set fileDateAmounts).
      expect(await importFile([row('20/10/2026', '300000', '', '', 'FILE-4227-A')], '1121.XSRC')).toMatchObject({ status: 200, body: { counts: { new: 1, ambiguous: 0 } } });
      expect(await importFile([row('20/10/2026', '300000', '', '', 'FILE-4227-B')], '1121.XSRC')).toMatchObject({ status: 200, body: { counts: { new: 1, ambiguous: 0 } } });
      expect((await stored('1121.XSRC')).filter((l) => l.value_date === '2026-10-20').map((l) => [l.bank_ref, l.dedupe_key, l.ambiguous])).toEqual([
        ['FILE-4227-A', 'ref:FILE-4227-A', false],
        ['FILE-4227-B', 'ref:FILE-4227-B', false],
      ]);

      // 5. A mutated amount under the cross-source ambiguous feed line's bank_ref triggers conflict rather than duplicate.
      const pullConflict = await worker.execute<BankImportResult>(
        'finance.bank_feed.record_pull',
        { feedAccountId, fromCursor: '2026-10-11', cursor: '2026-10-12', lines: [feedLine('2026-10-10', '1600000', 'FEED-4227-1', null, 'Số tiền khác')] },
        { actor: SYSTEM, orgId },
      );
      expect(pullConflict.counts).toEqual({ new: 0, duplicate: 0, ambiguous: 0, conflict: 1, invalid: 0 });
      // A conflict is a line to look at too, and the event says how many of the lines are references that came back with other figures (#2197).
      expect(await importedEvent(pullConflict.importId)).toEqual({ importId: pullConflict.importId, bankAccount: '1121.XSRC', ambiguous: 1, conflicts: 1 });
    } finally {
      await feed('unmap', owner, { feedAccountId, idempotencyKey: randomUUID() });
      await admin((c) => c.query(`UPDATE ludy_kernel.channel_connection SET status = 'revoked' WHERE org_id = $1 AND id = $2`, [orgId, connectionId]));
    }
  });

  const revokeConnection = async (connectionId: string, onlyActive = false) => {
    await admin((c) =>
      c.query(
        onlyActive
          ? `UPDATE ludy_kernel.channel_connection SET status = 'revoked' WHERE org_id = $1 AND id = $2 AND status = 'active'`
          : `UPDATE ludy_kernel.channel_connection SET status = 'revoked' WHERE org_id = $1 AND id = $2`,
        [orgId, connectionId],
      ),
    );
  };
  const cleanupFeedAccountsAndConnection = async (connectionId: string, feedAccountIds: ReadonlyArray<string | undefined>) => {
    for (const feedAccountId of feedAccountIds) {
      if (feedAccountId) await feed('unmap', owner, { feedAccountId, idempotencyKey: randomUUID() });
    }
    await revokeConnection(connectionId);
  };
  const cleanupProviderConnections = async (provider: string) => {
    if (!orgId) return;
    const mappedIds = (
      await admin(async (c) =>
        (
          await c.query<{ id: string }>(
            `SELECT a.id FROM ludy_finance.bank_feed_account a
             JOIN ludy_kernel.channel_connection cc ON cc.org_id = a.org_id AND cc.id = a.channel_connection_id
             WHERE a.org_id = $1 AND cc.provider = $2`,
            [orgId, provider],
          )
        ).rows,
      )
    ).map((r) => r.id);
    for (const feedAccountId of mappedIds) {
      await feed('unmap', owner, { feedAccountId, idempotencyKey: randomUUID() });
    }
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.channel_connection SET status = 'revoked' WHERE org_id = $1 AND provider = $2 AND status <> 'revoked'`, [orgId, provider]),
    );
  };

  // #4244: why the last pull stopped is a closed kind (and a line position for a page with a line it cannot store), kept
  // on the mapped account, and the next good pull clears it in the same transaction as the cursor move.
  it('records why a pull stopped per kind on the mapped account, and clears it after a good pull', async () => {
    const connectionId = String((await feed('connectSandbox', owner, { displayName: 'Ngân hàng lý do' })).body.connectionId);
    let firstFeedAccountId: string | undefined;
    let secondFeedAccountId: string | undefined;
    try {
      await sync(connectionId);
      const first = await feed('map', owner, { connectionId, externalAccountId: 'SBX-001', bankAccount: '1121', idempotencyKey: randomUUID() });
      if (first.status === 200 && first.body?.feedAccountId) firstFeedAccountId = String(first.body.feedAccountId);
      const second = await feed('map', owner, { connectionId, externalAccountId: 'SBX-002', bankAccount: '1121', idempotencyKey: randomUUID() });
      if (second.status === 200 && second.body?.feedAccountId) secondFeedAccountId = String(second.body.feedAccountId);
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      const view = async (id: string) => (await feed('accounts', owner)).body.find((a: { id: string }) => a.id === id);
      const stored = async (id: string) =>
        admin(async (c) => (await c.query<{ cursor: string | null }>('SELECT cursor FROM ludy_finance.bank_feed_account WHERE org_id = $1 AND id = $2', [orgId, id])).rows[0]?.cursor ?? null);
      const system = { actor: SYSTEM, orgId };
      expect((await view(first.body.feedAccountId)).lastPull).toBeNull();

      // Every kind lands on the account, as the kind alone; a line position only for bad_page.
      for (const kind of ['credentials', 'clock', 'rate_limited', 'upstream', 'config', 'too_many_lines'] as const) {
        await worker.execute('finance.bank_feed.record_outcome', { connectionId, feedAccountId: first.body.feedAccountId, kind }, system);
        expect((await view(first.body.feedAccountId)).lastPull).toMatchObject({ outcome: kind, item: null });
      }
      await worker.execute('finance.bank_feed.record_outcome', { connectionId, feedAccountId: first.body.feedAccountId, kind: 'bad_page', item: 2 }, system);
      expect((await view(first.body.feedAccountId)).lastPull).toMatchObject({ outcome: 'bad_page', item: 3 });
      // The other account of the connection is untouched by an account-scoped record.
      expect((await view(second.body.feedAccountId)).lastPull).toBeNull();

      // A connection-wide record (no account) reaches every mapped account of the connection.
      await worker.execute('finance.bank_feed.record_outcome', { connectionId, kind: 'credentials' }, system);
      expect((await view(first.body.feedAccountId)).lastPull).toMatchObject({ outcome: 'credentials' });
      expect((await view(second.body.feedAccountId)).lastPull).toMatchObject({ outcome: 'credentials' });

      // A late record, for a cursor the account has moved past, writes nothing.
      const cursor = await stored(first.body.feedAccountId);
      await worker.execute('finance.bank_feed.record_outcome', { connectionId, feedAccountId: first.body.feedAccountId, fromCursor: '1999-01-01', kind: 'upstream' }, system);
      expect((await view(first.body.feedAccountId)).lastPull).toMatchObject({ outcome: 'credentials' });

      // The shape is closed: no free kind, no position without bad_page, no cursor without an account, no text.
      for (const bad of [{ kind: 'ok' }, { kind: 'whatever' }, { kind: 'clock', item: 1 }, { kind: 'upstream', fromCursor: '2026-01-01' }, { kind: 'upstream', message: 'secret' }]) {
        await expect(worker.execute('finance.bank_feed.record_outcome', { connectionId, ...bad }, system)).rejects.toMatchObject({ code: 'VALIDATION' });
      }
      // Only the system records it: a person cannot, whatever their role.
      await expect(worker.execute('finance.bank_feed.record_outcome', { connectionId, kind: 'clock' }, { actor: { type: 'user', userId: owner.userId, aal: 'aal2', sessionId: owner.session, mfaAt: null }, orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });

      // A good pull clears it, in the same step that moves the cursor.
      await sync(connectionId);
      expect((await view(first.body.feedAccountId)).lastPull).toMatchObject({ outcome: 'ok', item: null });
      expect((await view(second.body.feedAccountId)).lastPull).toMatchObject({ outcome: 'ok', item: null });
      expect(await stored(first.body.feedAccountId)).not.toBe(cursor);
    } finally {
      await cleanupFeedAccountsAndConnection(connectionId, [firstFeedAccountId, secondFeedAccountId]);
    }
  });

  // #6549 (slice 1b of the "a connection needs you" notice): the turn of an account from fine to bad is decided inside finance.bank_feed.record_outcome from how the pull before it ended
  // and when (nothing new is stored), emits an event, and finance's dispatch tells the owners and admins once per trouble (the notice is keyed by the connection and its last good pull).
  it('tells the owners and admins once per trouble when a bank feed turns bad: a refused credential at once, a rate limit or upstream failure once it has lasted 6 hours', async () => {
    const connectionId = String((await feed('connectSandbox', owner, { displayName: 'Ngân hàng báo lỗi' })).body.connectionId);
    let feedAccountId: string | undefined;
    try {
      await sync(connectionId);
      const mapped = await feed('map', owner, { connectionId, externalAccountId: 'SBX-001', bankAccount: '1121', idempotencyKey: randomUUID() });
      expect(mapped.status).toBe(200);
      feedAccountId = String(mapped.body.feedAccountId);
      const system = { actor: SYSTEM, orgId };
      // How the last pull ended, when (minutes ago) and, unless null (left as it is), when the last good pull was (minutes ago).
      const setState = (outcome: string | null, outcomeMinutesAgo: number | null, syncedMinutesAgo: number | null) =>
        admin((c) =>
          c.query(
            `UPDATE ludy_finance.bank_feed_account
                SET last_pull_outcome = $3,
                    last_pull_outcome_at = CASE WHEN $4::int IS NULL THEN NULL ELSE pg_catalog.now() - pg_catalog.make_interval(mins => $4::int) END,
                    last_synced_at = CASE WHEN $5::int IS NULL THEN last_synced_at ELSE pg_catalog.now() - pg_catalog.make_interval(mins => $5::int) END
              WHERE org_id = $1 AND id = $2`,
            [orgId, feedAccountId, outcome, outcomeMinutesAgo, syncedMinutesAgo],
          ),
        );
      const record = (kind: string) => worker.execute('finance.bank_feed.record_outcome', { connectionId, feedAccountId, kind }, system);
      const stopped = () =>
        admin(
          async (c) =>
            (
              await c.query<{ id: string; payload: Record<string, string> }>(
                `SELECT id, payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'finance.bank_feed.stopped' AND payload->>'connectionId' = $2 ORDER BY created_at, id`,
                [orgId, connectionId],
              )
            ).rows,
        );
      const dispatch = async (eventId: string) => (await worker.execute<{ sent: number }>('finance.notification.dispatch', { eventId }, system)).sent;
      const notices = () =>
        admin(
          async (c) =>
            (
              await c.query<{ user_id: string; detail: Record<string, string> }>(
                `SELECT user_id, detail FROM ludy_kernel.notification WHERE org_id = $1 AND kind = 'finance.connection_attention' AND subject_id = $2 ORDER BY created_at, user_id`,
                [orgId, connectionId],
              )
            ).rows,
        );
      const ownersAndAdmins = (await admin(async (c) => (await c.query<{ user_id: string }>(`SELECT user_id FROM ludy_kernel.tenant_member WHERE org_id = $1 AND role IN ('owner', 'admin')`, [orgId])).rows)).map((r) => r.user_id).sort();
      expect(ownersAndAdmins.length).toBeGreaterThan(0);
      const DAY = 24 * 60;

      // The feed pulls once a day, so the last good pull is a day old when a pull fails. One rate limit or upstream failure, and its retry a moment later, is a blip: nothing is emitted.
      await setState('ok', DAY, DAY);
      await record('rate_limited');
      await record('upstream');
      expect(await stopped()).toEqual([]);

      // The pull the next day fails the same way: the trouble has lasted a day, so it is emitted, and the retry a moment later is not a new turn.
      await setState('upstream', DAY, 30 * 60);
      await record('upstream');
      expect(await stopped()).toHaveLength(1);
      expect((await stopped())[0]?.payload).toEqual({ connectionId, provider: 'bank_sandbox', kind: 'upstream' });
      await record('upstream');
      expect(await stopped()).toHaveLength(1);
      const first = (await stopped())[0] as { id: string };
      expect(await dispatch(first.id)).toBe(ownersAndAdmins.length);
      expect(await dispatch(first.id)).toBe(0);

      // The day after, the same trouble emits again, and the dispatch writes nothing more: one notice per trouble (the last good pull has not moved).
      await setState('upstream', DAY, null);
      await record('rate_limited');
      const again = (await stopped())[1] as { id: string };
      expect(await stopped()).toHaveLength(2);
      expect(await dispatch(again.id)).toBe(0);
      expect(await notices()).toHaveLength(ownersAndAdmins.length);

      // The bank's trouble then needs the connection fixed, with no good pull in between: told at once, as another notice (the person was told to wait, now to act), once.
      await setState('upstream', 30, null);
      await record('credentials');
      expect(await stopped()).toHaveLength(3);
      const needsFixing = (await stopped())[2] as { id: string };
      expect(await dispatch(needsFixing.id)).toBe(ownersAndAdmins.length);
      expect(await dispatch(needsFixing.id)).toBe(0);
      await record('credentials');
      await record('clock');
      expect(await stopped()).toHaveLength(3);

      // A refused credential after a good pull is told at once, as a new trouble (the last good pull moved); again the same way is not a new turn.
      await setState('ok', 10, 10);
      await record('credentials');
      const events = await stopped();
      expect(events.map((e) => e.payload.kind)).toEqual(['upstream', 'rate_limited', 'credentials', 'credentials']);
      await record('credentials');
      expect(await stopped()).toHaveLength(4);
      expect(await dispatch((events[3] as { id: string }).id)).toBe(ownersAndAdmins.length);

      // The notices: the owners and admins only, with the provider and the kind only.
      const told = await notices();
      expect(told).toHaveLength(ownersAndAdmins.length * 3);
      expect([...new Set(told.map((n) => n.user_id))].sort()).toEqual(ownersAndAdmins);
      expect(told.map((n) => n.detail).sort((a, b) => String(a.reason).localeCompare(String(b.reason)))).toEqual([
        ...ownersAndAdmins.flatMap(() => [{ provider: 'bank_sandbox', reason: 'credentials' }, { provider: 'bank_sandbox', reason: 'credentials' }]),
        ...ownersAndAdmins.map(() => ({ provider: 'bank_sandbox', reason: 'upstream' })),
      ]);

      // A feed that is pulled more often than every 6 hours (a bank's hook notice) never shows two failures that far apart, so no good pull for 2 days tells it: here the pull before failed an hour ago.
      await setState('upstream', 60, DAY * 3);
      await record('upstream');
      expect(await stopped()).toHaveLength(5);

      // An expired connection tells by its own notice, so this one writes nothing; nor does a feed that pulled well since the event.
      const last = (await stopped()).at(-1) as { id: string };
      await admin((c) => c.query(`UPDATE ludy_kernel.channel_connection SET status = 'expired' WHERE org_id = $1 AND id = $2`, [orgId, connectionId]));
      expect(await dispatch(last.id)).toBe(0);
      await admin((c) => c.query(`UPDATE ludy_kernel.channel_connection SET status = 'active' WHERE org_id = $1 AND id = $2`, [orgId, connectionId]));
      await setState('ok', 1, 1);
      expect(await dispatch(last.id)).toBe(0);
      expect(await notices()).toHaveLength(told.length);
    } finally {
      await cleanupFeedAccountsAndConnection(connectionId, [feedAccountId]);
    }
  });

  it('stops syncing once the member who connected the feed may no longer use it', async () => {
    const connectionId = String((await feed('connectSandbox', owner, { displayName: 'Ngân hàng của chủ cũ' })).body.connectionId);
    try {
      await sync(connectionId);
      // The connector is no longer an owner or admin: the channel layer no longer opens the credential for the worker,
      // and the sync marks the connection expired, so the daily sweep leaves it until it is connected again.
      await admin((c) => c.query(`UPDATE ludy_kernel.channel_connection SET connected_by = $3 WHERE org_id = $1 AND id = $2`, [orgId, connectionId, viewer.userId]));
      expect(await sync(connectionId)).toEqual({ accounts: 0, pages: 0, stored: 0 });
      expect(await admin(async (c) => (await c.query<{ status: string }>('SELECT status FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2', [orgId, connectionId])).rows[0]?.status)).toBe('expired');
      expect(await sync(connectionId)).toEqual({ accounts: 0, pages: 0, stored: 0 });
    } finally {
      await revokeConnection(connectionId, true);
    }
  });

  it("pages the daily sweep's bank feeds by key, active ones of active orgs only, for the worker login alone", async () => {
    const workerAdmin = async <T>(fn: (c: pg.Client) => Promise<T>) => {
      const url = new URL(adminUrl);
      url.username = 'ludy_worker';
      url.password = 'test-worker-pw';
      const c = new pg.Client({ connectionString: url.toString() });
      await c.connect();
      try {
        return await fn(c);
      } finally {
        await c.end();
      }
    };
    const connection = async (org: string, provider: string, status = 'active', connectedBy = owner.userId) =>
      admin(
        async (c) =>
          (
            await c.query<{ id: string }>(
              `INSERT INTO ludy_kernel.channel_connection (org_id, provider, external_account_id, display_name, connected_by, status) VALUES ($1, $2, $3, 'Sweep', $4, $5) RETURNING id`,
              [org, provider, `sweep-${randomUUID()}`, connectedBy, status],
            )
          ).rows[0]?.id as string,
      );
    const createIsolatedOrg = async (name: string) => {
      const account: Account = { subject: randomUUID(), email: `owner-sweep-${randomUUID().slice(0, 8)}@bank.test`, session: randomUUID(), userId: '' };
      const me = await rpc('me/get', await tokenFor(account), undefined, null);
      expect(me.status).toBe(200);
      account.userId = String(me.body?.userId);
      const created = await rpc('org/create', await tokenFor(account), { name, idempotencyKey: randomUUID() }, null);
      expect(created.status).toBe(200);
      return { account, orgId: String(created.body?.orgId) };
    };
    const compareUuid = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    const comparePair = (a: { org_id: string; connection_id: string }, b: { org_id: string; connection_id: string }) =>
      compareUuid(a.org_id, b.org_id) || compareUuid(a.connection_id, b.connection_id);
    const cleanupOrgs: string[] = [];
    const createdInOrg: string[] = [];
    const orgConnection = async (provider: string, status = 'active') => {
      const id = await connection(orgId, provider, status);
      createdInOrg.push(id);
      return id;
    };
    try {
      const closedOrg = await createIsolatedOrg('Công ty đã đóng sweep');
      cleanupOrgs.push(closedOrg.orgId);
      const foreignOrg = await createIsolatedOrg('Công ty ngoài phạm vi sweep');
      cleanupOrgs.push(foreignOrg.orgId);
      const live = [await orgConnection('bank_sandbox'), await orgConnection('bank_sandbox')];
      const revoked = await orgConnection('bank_sandbox', 'revoked');
      const expired = await orgConnection('bank_sandbox', 'expired');
      const nonBank = await orgConnection('sandbox');
      const closedConn = await connection(closedOrg.orgId, 'bank_sandbox', 'active', closedOrg.account.userId);
      const foreignLive = [
        await connection(foreignOrg.orgId, 'bank_sandbox', 'active', foreignOrg.account.userId),
        await connection(foreignOrg.orgId, 'bank_sandbox', 'active', foreignOrg.account.userId),
      ];
      await admin((c) => c.query(`UPDATE ludy_kernel.tenant SET status = 'closed' WHERE org_id = $1`, [closedOrg.orgId]));
      // Page one row at a time by key across the whole table, tracking this test's orgs regardless of relative UUIDv7 sort order while skipping unrelated orgs cleanly.
      const suiteOrgs = new Set([orgId, closedOrg.orgId, foreignOrg.orgId]);
      const seenRows: Array<{ org_id: string; connection_id: string }> = [];
      let after: [string | null, string | null] = [null, null];
      await workerAdmin(async (c) => {
        for (;;) {
          const rows = (
            await c.query<{ org_id: string; connection_id: string }>('SELECT org_id, connection_id FROM ludy_finance.bank_feeds_due($1::uuid, $2::uuid, 1)', after)
          ).rows;
          const row = rows[0];
          if (!row) break;
          expect(rows).toHaveLength(1);
          if (after[0] !== null && after[1] !== null) {
            expect(comparePair(row, { org_id: after[0], connection_id: after[1] })).toBeGreaterThan(0);
          }
          after = [row.org_id, row.connection_id];
          if (!suiteOrgs.has(row.org_id)) continue;
          expect(row.org_id === orgId || row.org_id === foreignOrg.orgId).toBe(true);
          seenRows.push(row);
        }
      });
      const seen = seenRows.filter((r) => r.org_id === orgId).map((r) => r.connection_id);
      const seenForeign = seenRows.filter((r) => r.org_id === foreignOrg.orgId).map((r) => r.connection_id);
      const expectedPairs = [
        ...live.map((connection_id) => ({ org_id: orgId, connection_id })),
        ...foreignLive.map((connection_id) => ({ org_id: foreignOrg.orgId, connection_id })),
      ].sort(comparePair);
      const trackedIds = new Set([...live, ...foreignLive]);
      expect(seenRows.filter((r) => trackedIds.has(r.connection_id))).toEqual(expectedPairs);
      for (const id of live) expect(seen).toContain(id);
      for (const id of [revoked, expired, nonBank, closedConn, ...foreignLive]) expect(seen).not.toContain(id);
      expect(seenForeign).toEqual([...foreignLive].sort(compareUuid));
      expect(new Set(seenRows.map((r) => r.connection_id)).size).toBe(seenRows.length);
      const callers = await admin(
        async (c) =>
          (
            await c.query<{ role: string }>(
              `SELECT r.rolname AS role FROM pg_catalog.pg_roles r
               WHERE r.rolname = ANY (ARRAY['ludy_tenant', 'ludy_app', 'ludy_worker', 'ludy_definer_tenant', 'ludy_prober'])
                 AND pg_catalog.has_function_privilege(r.oid, 'ludy_finance.bank_feeds_due(uuid, uuid, integer)', 'EXECUTE')`,
            )
          ).rows,
      );
      expect(callers.map((r) => r.role)).toEqual(['ludy_worker']);
    } finally {
      if (createdInOrg.length > 0) {
        await admin((c) => c.query(`DELETE FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = ANY($2::uuid[])`, [orgId, createdInOrg]));
      }
      if (cleanupOrgs.length > 0) {
        await admin(async (c) => {
          await c.query(`UPDATE ludy_kernel.channel_connection SET status = 'revoked' WHERE org_id = ANY($1::uuid[]) AND status = 'active'`, [cleanupOrgs]);
          await c.query(`UPDATE ludy_kernel.tenant SET status = 'closed' WHERE org_id = ANY($1::uuid[])`, [cleanupOrgs]);
        });
      }
    }
  });

  // ADR-0039, #2044 part 2b-ii: a provider's signed notice only asks for a pull.
  const notice = (accounts: string[], over: { secret?: string; timestamp?: number; body?: string } = {}, on: ReturnType<typeof createHttpApp> = feedApp, provider = 'bank_sandbox') => {
    const body = over.body ?? JSON.stringify({ accounts });
    const timestamp = over.timestamp ?? Date.now();
    return on.request(`/api/bank-feed/${provider}/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-request-timestamp': String(timestamp), 'x-signature': signSandboxWebhook(over.secret ?? WEBHOOK_SECRET, timestamp, body) },
      body,
    });
  };
  const waiting = () => admin(async (c) => Number((await c.query<{ n: string }>('SELECT count(*) AS n FROM ludy_finance.bank_feed_notice_pending')).rows[0]?.n));
  const claim = async () => {
    const url = new URL(adminUrl);
    url.username = 'ludy_worker';
    url.password = 'test-worker-pw';
    const c = new pg.Client({ connectionString: url.toString() });
    await c.connect();
    try {
      return (await c.query<{ org_id: string | null; connection_id: string | null; provider: string | null }>('SELECT * FROM ludy_finance.bank_feed_notice_claim(100)')).rows;
    } finally {
      await c.end();
    }
  };

  it("refuses a notice whose signature, timestamp or shape is wrong, and stores nothing of it", async () => {
    await admin((c) => c.query('DELETE FROM ludy_finance.bank_feed_notice_pending'));
    const refused = async (response: Promise<Response> | Response) => ({ status: (await response).status });
    expect(await refused(notice(['SBX-001'], { secret: 'another-secret-0123456789-abcdefghijklmn' }))).toEqual({ status: 401 });
    expect(await refused(notice(['SBX-001'], { timestamp: Date.now() - 11 * 60_000 }))).toEqual({ status: 401 });
    expect(await refused(notice(['SBX-001'], { timestamp: Date.now() + 11 * 60_000 }))).toEqual({ status: 401 });
    // Signed, but not a notice: refused as malformed, never read as accounts.
    expect(await refused(notice([], { body: 'not json' }))).toEqual({ status: 400 });
    expect(await refused(notice([], { body: '{"accounts":[]}' }))).toEqual({ status: 400 });
    // No headers at all.
    expect((await feedApp.request('/api/bank-feed/bank_sandbox/webhook', { method: 'POST', body: '{"accounts":["SBX-001"]}' })).status).toBe(401);
    // An adapter this deployment does not have, and a deployment without notices.
    expect((await notice(['SBX-001'], {}, feedApp, 'bank_nothing')).status).toBe(404);
    expect((await notice(['SBX-001'], {}, feedApp, 'constructor')).status).toBe(404);
    // A deployment whose adapters take no notices has no such route: the POST falls to the authenticated API and is refused.
    expect((await notice(['SBX-001'], {}, app)).status).toBe(401);
    expect(await waiting()).toBe(0);
  });

  it('turns a verified notice into one waiting row per account, and the worker into a sync of each connection that lists it', async () => {
    await admin((c) => c.query('DELETE FROM ludy_finance.bank_feed_notice_pending'));
    const connectionId = String((await feed('connectSandbox', owner, { displayName: 'Ngân hàng có thông báo' })).body.connectionId);
    try {
      await sync(connectionId);
      const first = await notice(['SBX-001', 'SBX-777']);
      expect(first.status).toBe(202);
      expect(await first.json()).toEqual({ queued: 2 });
      // The same notice again is the same waiting rows.
      expect(await (await notice(['SBX-001', 'SBX-777'])).json()).toEqual({ queued: 0 });
      expect(await waiting()).toBe(2);
      // Claimed: a row for each active connection that lists SBX-001 (the org comes from the listing), and a row of nulls
      // for SBX-777, which nothing lists. The claimed rows are gone.
      const claimed = await claim();
      expect(claimed.filter((r) => r.connection_id === connectionId)).toEqual([{ org_id: orgId, connection_id: connectionId, provider: 'bank_sandbox' }]);
      expect(claimed.filter((r) => r.connection_id === null)).toEqual([{ org_id: null, connection_id: null, provider: null }]);
      expect(claimed.every((r) => r.org_id === orgId || r.org_id === null)).toBe(true);
      expect(await waiting()).toBe(0);
      // A revoked connection is not synced for a notice.
      await revokeConnection(connectionId);
      await notice(['SBX-001']);
      expect((await claim()).map((r) => r.connection_id)).not.toContain(connectionId);
    } finally {
      await revokeConnection(connectionId);
    }
  });

  it('takes the notice of an org whose Finance is off off the queue and syncs nothing, then syncs again once it is on (ADR-0053, C2)', async () => {
    await admin((c) => c.query('DELETE FROM ludy_finance.bank_feed_notice_pending'));
    const connectionId = String((await feed('connectSandbox', owner, { displayName: 'Ngân hàng khi tắt Tài chính' })).body.connectionId);
    try {
      await sync(connectionId);
      // The choice is written as staff do in a fixture: the audited command is not what this test is about.
      const setFinance = (off: boolean) =>
        admin(async (c) => {
          await c.query('SET session_replication_role = replica');
          await c.query('UPDATE ludy_kernel.tenant SET apps_off = $2::text[] WHERE org_id = $1', [orgId, off ? ['finance'] : []]);
          await c.query('SET session_replication_role = DEFAULT');
        });
      await setFinance(true);
      try {
        // The provider is still answered 202: it must not see an error and drop its subscription. The claim then drops the row like one nothing lists.
        expect((await notice(['SBX-001'])).status).toBe(202);
        const claimed = await claim();
        expect(claimed.map((r) => r.connection_id)).not.toContain(connectionId);
        expect(await waiting()).toBe(0);
      } finally {
        await setFinance(false);
      }
      await notice(['SBX-001']);
      expect((await claim()).map((r) => r.connection_id)).toContain(connectionId);
    } finally {
      await revokeConnection(connectionId);
    }
  });

  it('limits the notices one address may post a minute', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await notice(['SBX-001'], {}, limitedApp)).status);
    expect(statuses.slice(0, 2).every((s) => s === 202)).toBe(true);
    expect(statuses.slice(2)).toEqual([429, 429]);
    await admin((c) => c.query('DELETE FROM ludy_finance.bank_feed_notice_pending'));
  });

  it("answers 503 when too many accounts are already waiting, and keeps the queue and its definers to the API and the worker", async () => {
    await admin((c) => c.query(`INSERT INTO ludy_finance.bank_feed_notice_pending (provider, external_account_id) SELECT 'bank_sandbox', 'backlog-' || n FROM generate_series(1, 10001) n`));
    expect((await notice(['SBX-001'])).status).toBe(503);
    await admin((c) => c.query('DELETE FROM ludy_finance.bank_feed_notice_pending'));
    const privileges = await admin(
      async (c) =>
        (
          await c.query<{ fn: string; role: string }>(
            `SELECT f AS fn, r AS role
             FROM unnest(ARRAY['ludy_finance.bank_feed_notice_enqueue(text, text[])', 'ludy_finance.bank_feed_notice_enqueue_capped(text, text[])', 'ludy_finance.bank_feed_notice_claim(integer)']) f
             CROSS JOIN unnest(ARRAY['ludy_tenant', 'ludy_app', 'ludy_worker', 'ludy_definer_tenant', 'ludy_prober']) r
             WHERE pg_catalog.has_function_privilege(r, f, 'EXECUTE') ORDER BY f COLLATE "C", r COLLATE "C"`,
          )
        ).rows,
    );
    expect(privileges).toEqual([
      { fn: 'ludy_finance.bank_feed_notice_claim(integer)', role: 'ludy_worker' },
      { fn: 'ludy_finance.bank_feed_notice_enqueue(text, text[])', role: 'ludy_app' },
      { fn: 'ludy_finance.bank_feed_notice_enqueue_capped(text, text[])', role: 'ludy_app' },
    ]);
    // The queue table itself is read and written by no login role.
    const url = new URL(adminUrl);
    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    const apiLogin = new pg.Client({ connectionString: url.toString() });
    await apiLogin.connect();
    try {
      await expect(apiLogin.query('SELECT * FROM ludy_finance.bank_feed_notice_pending')).rejects.toMatchObject({ code: '42501' });
      await expect(apiLogin.query(`SELECT ludy_finance.bank_feed_notice_enqueue('sandbox', ARRAY['x'])`)).rejects.toMatchObject({ code: '22P02' });
      await expect(apiLogin.query(`SELECT * FROM ludy_finance.bank_feed_notice_enqueue_capped('sandbox', ARRAY['x'])`)).rejects.toMatchObject({ code: '22P02' });
    } finally {
      await apiLogin.end();
    }
  });

  it('verifies non-ASCII UTF-8 and BOM-prefixed raw webhook bytes and caps active-connection fan-out (#2097)', async () => {
    await admin((c) => c.query('DELETE FROM ludy_finance.bank_feed_notice_pending'));
    const timestamp = Date.now();
    const rawBody = Buffer.from(JSON.stringify({ accounts: ['SBX-Nguyễn-01'], note: 'Thanh toán Nguyễn Văn Á' }), 'utf8');
    const validSig = signSandboxWebhook(WEBHOOK_SECRET, timestamp, rawBody);
    const sendRaw = (body: Uint8Array, signature = validSig) =>
      feedApp.request('/api/bank-feed/bank_sandbox/webhook', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-request-timestamp': String(timestamp), 'x-signature': signature },
        body: new Uint8Array(body),
      });

    expect((await sendRaw(rawBody)).status).toBe(202);
    const tampered = Uint8Array.from(rawBody);
    const nonAsciiIndex = tampered.findIndex((b) => b >= 0x80);
    expect(nonAsciiIndex).toBeGreaterThan(-1);
    tampered[nonAsciiIndex] = (tampered[nonAsciiIndex] as number) ^ 0x01;
    expect((await sendRaw(tampered)).status).toBe(401);

    const bomBody = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), rawBody]);
    expect((await sendRaw(bomBody, validSig)).status).toBe(401);
    expect((await sendRaw(bomBody, signSandboxWebhook(WEBHOOK_SECRET, timestamp, bomBody))).status).toBe(202);
    await admin((c) => c.query('DELETE FROM ludy_finance.bank_feed_notice_pending'));
    await claim();

    const totalConnections = MAX_BANK_FEED_WEBHOOK_FANOUT + 5;
    const sharedAccount = `SBX-FANOUT-SHARED-${randomUUID().slice(0, 8)}`;
    const distinctAccounts = Array.from({ length: totalConnections }, (_, i) => `SBX-FANOUT-${i}-${randomUUID().slice(0, 6)}`);
    const createdConns: string[] = [];
    const warns: string[] = [];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => void warns.push(args.map(String).join(' ')));
    try {
      await admin(async (c) => {
        for (let i = 0; i < totalConnections; i++) {
          const connId = randomUUID();
          createdConns.push(connId);
          await c.query(
            `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
             VALUES ($1, $2, 'bank_sandbox', $3, 'Fanout conn', $4)`,
            [orgId, connId, `sandbox-fanout-${connId}`, owner.userId],
          );
          await c.query(
            `INSERT INTO ludy_finance.bank_feed_listed_account (org_id, channel_connection_id, external_account_id, display_name)
             VALUES ($1, $2, $3, 'Shared'), ($1, $2, $4, 'Distinct')`,
            [orgId, connId, sharedAccount, distinctAccounts[i]!],
          );
        }
      });

      // 1) Single account listed by 30 active connections: warning emitted without PII and claim bounded to 25.
      const sharedRes = await notice([sharedAccount]);
      expect(sharedRes.status).toBe(202);
      expect(await sharedRes.json()).toEqual({ queued: 1 });
      const sharedClaimed = await claim();
      expect(sharedClaimed.filter((r) => r.connection_id !== null)).toHaveLength(MAX_BANK_FEED_WEBHOOK_FANOUT);

      // 2) 30 distinct accounts in one notice across 30 active connections: none are silently dropped at enqueue.
      const multiRes = await notice(distinctAccounts);
      expect(multiRes.status).toBe(202);
      expect(await multiRes.json()).toEqual({ queued: totalConnections });
      const multiClaimed = await claim();
      expect(multiClaimed.filter((r) => r.connection_id !== null)).toHaveLength(totalConnections);

      expect(warns).toHaveLength(1);
      const warnLine = warns[0]!;
      expect(warnLine).toContain('bank_sandbox');
      expect(warnLine).toContain(`"matchedCount":${totalConnections}`);
      expect(warnLine).toContain(`"cap":${MAX_BANK_FEED_WEBHOOK_FANOUT}`);
      expect(warnLine).not.toContain(sharedAccount);
      expect(warnLine).not.toContain(orgId);
      expect(warnLine).not.toContain(WEBHOOK_SECRET);
      for (const acc of distinctAccounts) expect(warnLine).not.toContain(acc);
    } finally {
      warnSpy.mockRestore();
      await admin(async (c) => {
        await c.query('DELETE FROM ludy_finance.bank_feed_notice_pending');
        if (createdConns.length > 0) {
          await c.query('DELETE FROM ludy_finance.bank_feed_listed_account WHERE org_id = $1 AND channel_connection_id = ANY($2::uuid[])', [orgId, createdConns]);
          await c.query("UPDATE ludy_kernel.channel_connection SET status = 'revoked' WHERE org_id = $1 AND id = ANY($2::uuid[])", [orgId, createdConns]);
        }
      });
    }
  });

  // #5290 (slice a): the claim picks its batch in a materialized CTE, so it takes at most the limit, the oldest first, whatever the plan.
  it('claims at most the limit of waiting accounts, the oldest first, takes one for a null, zero or negative limit and never more than a thousand, and two claims at once never take the same notice', async () => {
    const clear = () => admin((c) => c.query('DELETE FROM ludy_finance.bank_feed_notice_pending'));
    const fill = (n: number) => admin((c) => c.query(`INSERT INTO ludy_finance.bank_feed_notice_pending (provider, external_account_id) SELECT 'bank_sandbox', 'limit-' || lpad(i::text, 5, '0') FROM generate_series(1, $1::int) i`, [n]));
    const left = () => admin(async (c) => (await c.query<{ external_account_id: string }>('SELECT external_account_id FROM ludy_finance.bank_feed_notice_pending ORDER BY seq')).rows.map((r) => r.external_account_id));
    // Each notice names no listed account, so each claimed one answers one all-null row.
    const claimOf = async (limit: number | null) => {
      const url = new URL(adminUrl);
      url.username = 'ludy_worker';
      url.password = 'test-worker-pw';
      const c = new pg.Client({ connectionString: url.toString() });
      await c.connect();
      try {
        return (await c.query('SELECT * FROM ludy_finance.bank_feed_notice_claim($1::int)', [limit])).rows.length;
      } finally {
        await c.end();
      }
    };
    await clear();
    await fill(8);
    expect(await claimOf(3)).toBe(3);
    expect(await left()).toEqual(['limit-00004', 'limit-00005', 'limit-00006', 'limit-00007', 'limit-00008']);
    for (const limit of [null, 0, -4]) expect(await claimOf(limit), String(limit)).toBe(1);
    expect(await left()).toEqual(['limit-00007', 'limit-00008']);
    expect(await claimOf(100)).toBe(2);
    expect(await claimOf(100)).toBe(0);
    await clear();
    await fill(1001);
    expect(await claimOf(5000)).toBe(1000);
    expect(await left()).toEqual(['limit-01001']);
    await clear();
    await fill(8);
    const [a, b] = await Promise.all([claimOf(5), claimOf(5)]);
    expect(a).toBeLessThanOrEqual(5);
    expect(b).toBeLessThanOrEqual(5);
    expect(a + b).toBe(8);
    expect(await left()).toEqual([]);
  });

  // #2079: a mapping that row security hides from the caller (here a test policy; in the books, another entity's rows)
  // answers like a visible one in another entity, not a generic conflict.
  it('answers BANK_FEED_ACCOUNT_MAPPED for an account whose mapping the caller cannot see', async () => {
    const connectionId = String((await feed('connectSandbox', owner, { displayName: 'Ngân hàng ẩn' })).body.connectionId);
    let firstFeedAccountId: string | undefined;
    let secondFeedAccountId: string | undefined;
    try {
      await sync(connectionId);
      const entity = await defaultEntity();
      const at = (account: string) => ({ connectionId, externalAccountId: account, bankAccount: '1121', legalEntityId: entity, idempotencyKey: randomUUID() });
      const mapped = await feed('map', owner, at('SBX-001'));
      if (mapped.status === 200 && mapped.body?.feedAccountId) firstFeedAccountId = String(mapped.body.feedAccountId);
      expect(mapped.status).toBe(200);
      // Owners and admins always hold the whole-org scope today, so no entity-limited admin exists to hide a mapping: a
      // restrictive SELECT policy stands in for the other entity's row security. It hides that one row by its id: the row an
      // insert proposes must pass a SELECT policy too (RETURNING), so a policy on `external_account_id` would refuse the
      // insert itself.
      await admin((c) => c.query(`CREATE POLICY crove_test_hidden_2079 ON ludy_finance.bank_feed_account AS RESTRICTIVE FOR SELECT TO ludy_tenant USING (id <> '${mapped.body.feedAccountId}'::uuid)`));
      try {
        const refused = await feed('map', owner, at('SBX-001'));
        expect(refused).toMatchObject({ status: 409, body: { code: 'BANK_FEED_ACCOUNT_MAPPED' } });
        // The answer names no entity.
        expect(JSON.stringify(refused.body)).not.toContain(entity);
        // Another account of the connection maps as usual.
        const secondMapped = await feed('map', owner, at('SBX-002'));
        if (secondMapped.status === 200 && secondMapped.body?.feedAccountId) secondFeedAccountId = String(secondMapped.body.feedAccountId);
        expect(secondMapped.status).toBe(200);
      } finally {
        await admin((c) => c.query('DROP POLICY IF EXISTS crove_test_hidden_2079 ON ludy_finance.bank_feed_account'));
      }
      // Both mappings stay, and the hidden one was left as it was.
      const accounts = (await feed('accounts', owner)).body.filter((a: { connectionId: string }) => a.connectionId === connectionId);
      expect(accounts).toHaveLength(2);
      expect(accounts.find((a: { externalAccountId: string }) => a.externalAccountId === 'SBX-001').id).toBe(mapped.body.feedAccountId);
    } finally {
      await cleanupFeedAccountsAndConnection(connectionId, [firstFeedAccountId, secondFeedAccountId]);
    }
  });

  // #2142: a statement that arrives as a file (forwarded by email, whose sender no one can vouch for, or dropped in the
  // Inbox) is STAGED, never stored: the account its own number names comes from the bank feed mappings, the lines wait
  // with the file's read, and no line and no dedupe key exists until a member imports it. A skipped statement leaves every
  // key free for the real lines.
  describe('a statement read from a forwarded or dropped file (#2142)', () => {
    const NUMBER = '19880001234';
    const WORKER = { type: 'system' as const, component: 'finance.bank_statement' };
    // Uploading a file asks for no second factor: a session at aal1, as the API uploads for the member (an aal2 actor with no
    // mfaAt is refused as invalid when the context is entered).
    // Read when it is used: the accounts' user ids are filled in by beforeAll, after this block is collected.
    const ownerActor = () => ({ type: 'user' as const, userId: owner.userId, aal: 'aal1' as const, sessionId: owner.session });
    let mappingId = '';
    let connectionId = '';
    const stage = (rows: BankStatementRow[], accountNumber: string | null = NUMBER) =>
      worker.query<StatementStageOutcome>('finance.bank.statement_stage', { fileId: randomUUID(), filename: 'sao-ke.xlsx', accountNumber, rows }, { actor: WORKER, orgId });
    const rowsOf = (tag: string) => [
      row('01/09/2026', '2000000', '', '12000000', `FT-${tag}-1`),
      row('02/09/2026', '', '11000', '11989000', `FT-${tag}-2`),
      row('03/09/2026', '', '850000', '11139000', `FT-${tag}-3`),
    ];
    const lineCount = async () => Number((await admin(async (c) => (await c.query<{ n: string }>('SELECT count(*) AS n FROM ludy_finance.bank_line WHERE org_id = $1', [orgId])).rows[0]?.n)));
    const status = async (fileId: string) =>
      ((await rpc('files/recent', await tokenFor(owner), {})).body as Array<{ id: string; status: string; error: string | null; statement: { decidedBy?: { name: string | null; at: string } | null } | null; canReextract: boolean }>).find((f) => f.id === fileId);
    // A file stored as a ZIP, as an emailed .xlsx is, and its read recorded the way the worker records it.
    async function ingestZip(): Promise<string> {
      const bytes = new TextEncoder().encode(`PK-sao-ke-${randomUUID()}`);
      const sha256 = sha256Hex(bytes);
      const { fileId } = await api.execute<{ fileId: string }>(
        'kernel.file.ingest',
        { filename: 'sao-ke.zip', contentType: 'application/zip', sizeBytes: bytes.byteLength, sha256, storageKey: fileKey(orgId, sha256), generation: contentGeneration(sha256), source: 'upload' },
        { actor: ownerActor(), orgId },
      );
      return fileId;
    }
    const recordRead = (fileId: string, fields: Record<string, unknown>) =>
      worker.execute('kernel.extraction.record', { fileId, method: 'unsupported', checks: [], proposal: null, result: null, error: null, ...fields }, { actor: WORKER, orgId });
    async function stagedFile(rows: BankStatementRow[]): Promise<string> {
      const outcome = await stage(rows);
      if (outcome.outcome !== 'staged') throw new Error(`not staged: ${outcome.outcome}`);
      const fileId = await ingestZip();
      await recordRead(fileId, { status: 'done', statement: true, result: { kind: 'bank_statement', summary: outcome.summary, rows }, summary: 'Sao kê chờ nhập' });
      return fileId;
    }
    const confirm = async (fileId: string, who: Account = member, org = slug) => rpc('bank/statementConfirm', await tokenFor(who), { fileId, idempotencyKey: randomUUID() }, org);
    const reject = async (fileId: string, who: Account = member, org = slug) => rpc('bank/statementReject', await tokenFor(who), { fileId, idempotencyKey: randomUUID() }, org);

    it('stages the statement of the mapped account with its summary, and stores no line', async () => {
      connectionId = String((await feed('connectSandbox', owner, { displayName: 'Ngân hàng sao kê tệp' })).body.connectionId);
      // The account is listed with the spaces a bank prints; the file's number is its digits.
      await admin((c) =>
        c.query('INSERT INTO ludy_finance.bank_feed_listed_account (org_id, channel_connection_id, external_account_id, display_name) VALUES ($1, $2, $3, $4)', [orgId, connectionId, '1988 0001 234', 'TK thử']),
      );
      const mapped = await feed('map', owner, { connectionId, externalAccountId: '1988 0001 234', bankAccount: '1121.VCB', idempotencyKey: randomUUID() });
      expect(mapped.status).toBe(200);
      mappingId = String(mapped.body.feedAccountId);
      const before = await stored('1121.VCB');
      const outcome = await stage(rowsOf('STAGE'));
      expect(outcome).toMatchObject({
        outcome: 'staged',
        summary: { state: 'staged', bankAccount: '1121.VCB', accountNumber: NUMBER, lines: 3, newLines: 3, duplicateLines: 0, from: '2026-09-01', to: '2026-09-03', totalIn: '2000000', totalOut: '861000' },
      });
      // Nothing is stored and no dedupe key is taken: a staged statement is only a question.
      expect(await stored('1121.VCB')).toEqual(before);
      // The file names no account number, or one no one mapped: nothing to stage.
      expect(await stage(rowsOf('NONE'), null)).toEqual({ outcome: 'unmapped', accountNumber: null });
      expect(await stage(rowsOf('NONE'), '009900000999')).toEqual({ outcome: 'unmapped', accountNumber: '009900000999' });
      // A row whose date is no day refuses the whole file, with its row number.
      expect(await stage([row('05/09/2026', '1000', '', '', 'FT-BAD-1'), row('not a date', '1000', '', '', 'FT-BAD-2')])).toMatchObject({ outcome: 'refused', code: 'BANK_IMPORT_INVALID', rows: [expect.any(Number)] });
      expect(await stored('1121.VCB')).toEqual(before);
    });

    it('writes no line before a member imports a statement, and stores its lines once after', async () => {
      const rows = rowsOf('APPROVE');
      const fileId = await stagedFile(rows);
      const before = await lineCount();
      // Read, but not imported: the Inbox shows it waiting with what a member needs to decide.
      expect(await status(fileId)).toMatchObject({
        status: 'staged',
        statement: { state: 'staged', bankAccount: '1121.VCB', lines: 3, newLines: 3, duplicateLines: 0, from: '2026-09-01', to: '2026-09-03', totalIn: '2000000', totalOut: '861000' },
      });
      expect(await lineCount()).toBe(before);
      // A viewer, and another org, cannot decide it.
      expect((await confirm(fileId, viewer)).status).toBe(403);
      // Another org's member never reaches it: not a member here, or the file is not visible there.
      const theirs = await confirm(fileId, outsider, otherSlug);
      expect([403, 409]).toContain(theirs.status);
      expect(['NOT_A_MEMBER', 'STATEMENT_NOT_STAGED']).toContain(theirs.body.code);
      expect(await lineCount()).toBe(before);
      // A member imports it: its three lines appear, on the mapped account, with the import's own keys.
      const done = await confirm(fileId);
      expect(done.status).toBe(200);
      expect(done.body.counts).toMatchObject({ new: 3, duplicate: 0 });
      expect(await lineCount()).toBe(before + 3);
      // Exactly the staged rows, as staged: nothing is read again from the email, and nothing else is added.
      const approved = (await stored('1121.VCB')).filter((l) => l.dedupe_key?.startsWith('ref:FT-APPROVE-'));
      expect(approved.map((l) => [l.value_date, Number(l.amount), Number(l.running_balance), l.bank_ref])).toEqual([
        ['2026-09-01', 2000000, 12000000, 'FT-APPROVE-1'],
        ['2026-09-02', -11000, 11989000, 'FT-APPROVE-2'],
        ['2026-09-03', -850000, 11139000, 'FT-APPROVE-3'],
      ]);
      // The Inbox says who imported it, from the audit row of the decision.
      const decision = await admin(async (c) => (await c.query<{ actor_id: string }>(`SELECT actor_id FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.extraction.statement_state' AND target_id = $2 AND outcome = 'ok'`, [orgId, fileId])).rows);
      expect(decision).toEqual([{ actor_id: member.userId }]);
      const imported = await status(fileId);
      expect(imported).toMatchObject({ status: 'imported', statement: { state: 'imported', newLines: 3, duplicateLines: 0 }, canReextract: false });
      expect(imported?.statement?.decidedBy).toMatchObject({ name: expect.stringContaining('member'), at: expect.any(String) });
      // Deciding it again stores nothing more, and the browser import of the same lines finds them there.
      expect(await confirm(fileId)).toMatchObject({ status: 409, body: { code: 'STATEMENT_NOT_STAGED' } });
      expect(await reject(fileId)).toMatchObject({ status: 409, body: { code: 'STATEMENT_NOT_STAGED' } });
      expect(await lineCount()).toBe(before + 3);
      expect((await importFile(rows, '1121.VCB')).body.counts).toMatchObject({ new: 0, duplicate: 3 });
      // A finished run never changes, so the decision is a new run of the file: the newest one, with no rows; the staged run before it keeps its rows like any run keeps its result.
      const runs = await admin(async (c) => (await c.query<{ version: number; has_rows: boolean; requested_by: string | null }>(`SELECT version, result ? 'rows' AS has_rows, requested_by FROM ludy_kernel.extraction WHERE org_id = $1 AND file_id = $2 ORDER BY version`, [orgId, fileId])).rows);
      expect(runs.map((r) => [r.version, r.has_rows])).toEqual([[1, true], [2, false]]);
      // Who decided is the audit row's (checked above), not the run's: a run inserted already finished has no requester.
      expect(runs[1]?.requested_by).toBeNull();
      // An imported statement is read no more, whatever the button says.
      expect(await rpc('files/reextract', await tokenFor(owner), { fileId, idempotencyKey: randomUUID() })).toMatchObject({ status: 409, body: { code: 'STATEMENT_IMPORTED' } });
    });

    it('stores a statement once when two members press import at the same time', async () => {
      const fileId = await stagedFile(rowsOf('RACE'));
      const before = await lineCount();
      const [first, second] = await Promise.all([confirm(fileId, member), confirm(fileId, owner)]);
      expect([first.status, second.status].sort()).toEqual([200, 409]);
      expect(await lineCount()).toBe(before + 3);
      const decisions = await admin(async (c) => (await c.query(`SELECT 1 FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.extraction.statement_state' AND target_id = $2 AND outcome = 'ok'`, [orgId, fileId])).rows);
      expect(decisions).toHaveLength(1);
    });

    it('stores nothing for a statement a member skips, and leaves its dedupe keys free for the real lines', async () => {
      // A forged statement, as anyone who knows the address could send it, with the references the real lines will have.
      const rows = rowsOf('FORGED');
      const fileId = await stagedFile(rows);
      const before = await lineCount();
      expect((await reject(fileId, viewer)).status).toBe(403);
      const skipped = await reject(fileId);
      expect(skipped.status).toBe(200);
      const dismissed = await status(fileId);
      expect(dismissed).toMatchObject({ status: 'dismissed', statement: { state: 'rejected' }, canReextract: true });
      expect(dismissed?.statement?.decidedBy).toMatchObject({ name: expect.stringContaining('member') });
      expect(await lineCount()).toBe(before);
      expect(await confirm(fileId)).toMatchObject({ status: 409, body: { code: 'STATEMENT_NOT_STAGED' } });
      // The real lines (the same references, from the feed or a genuine file) land as new: nothing took their keys.
      expect((await importFile(rows, '1121.VCB')).body.counts).toMatchObject({ new: 3, duplicate: 0 });
      expect(await lineCount()).toBe(before + 3);
      expect(
        (await worker.execute<BankImportResult>('finance.bank.ingest', { bankAccount: '1121.VCB', legalEntityId: await defaultEntity(), source: 'sandbox', lines: [feedLine('2026-09-04', '1000', 'FT-FORGED-4')] }, { actor: SYSTEM, orgId })).counts,
      ).toMatchObject({ new: 1 });
    });

    it('imports to the account the mapping names now, and refuses once the mapping is gone', async () => {
      const fileId = await stagedFile(rowsOf('MAPPING'));
      const before = await lineCount();
      expect((await feed('unmap', owner, { feedAccountId: mappingId, idempotencyKey: randomUUID() })).status).toBe(200);
      expect(await confirm(fileId)).toMatchObject({ status: 409, body: { code: 'STATEMENT_MAPPING_CHANGED' } });
      expect(await lineCount()).toBe(before);
      // The file still waits: the owner can map the account again and import, or skip it.
      expect(await status(fileId)).toMatchObject({ status: 'staged' });
      const remapped = await feed('map', owner, { connectionId, externalAccountId: '1988 0001 234', bankAccount: '1121.VCB', idempotencyKey: randomUUID() });
      expect(remapped.status).toBe(200);
      mappingId = String(remapped.body.feedAccountId);
      expect((await confirm(fileId)).body.counts).toMatchObject({ new: 3 });
      expect(await lineCount()).toBe(before + 3);
    });

    // An .xlsx statement is stored as a ZIP: its read is recorded with the statement flag, and a read that failed because
    // the account was not mapped yet can be asked for again.
    it('records the read of a statement stored as a ZIP, and lets a failed read be asked for again', async () => {
      const fileId = await ingestZip();
      // Without the statement flag a ZIP is still never read as a document; the flag is for a statement run alone.
      await expect(recordRead(fileId, { status: 'failed', error: 'x' })).rejects.toMatchObject({ code: 'ARCHIVE_NOT_READ' });
      await expect(recordRead(fileId, { status: 'failed', error: 'x', statement: true, method: 'archive' })).rejects.toThrow();
      // Unmapped when first read: a failed read with the reason, which may be read again.
      await recordRead(fileId, { status: 'failed', error: 'Số tài khoản chưa được liên kết', statement: true });
      expect(await status(fileId)).toMatchObject({ status: 'failed', error: 'Số tài khoản chưa được liên kết', statement: null, canReextract: true });
      const again = await rpc('files/reextract', await tokenFor(owner), { fileId, idempotencyKey: randomUUID() });
      expect(again.status).toBe(200);
      expect(again.body.version).toBe(2);
      // The re-read lands on that run, and the file waits for a member again.
      const rows = rowsOf('REREAD');
      const outcome = await stage(rows);
      if (outcome.outcome !== 'staged') throw new Error('expected staged');
      await recordRead(fileId, { version: 2, status: 'done', statement: true, result: { kind: 'bank_statement', summary: outcome.summary, rows }, summary: 'Sao kê chờ nhập' });
      expect(await status(fileId)).toMatchObject({ status: 'staged', statement: { state: 'staged', lines: 3 }, canReextract: true });
      // A ZIP that was opened as an archive is still never read again.
      const archive = await ingestZip();
      expect(await rpc('files/reextract', await tokenFor(owner), { fileId: archive, idempotencyKey: randomUUID() })).toMatchObject({ status: 409 });
    });

    it('keeps a bounded amount of rows with a staged statement, and refuses a bigger file with the reason', async () => {
      // 4,300 lines of 1,000 characters are about 4.3 MB of rows: over what a staged statement may keep.
      const big = Array.from({ length: 4300 }, (_, i) => ({ ...row('01/09/2026', '1000', '', '', `FT-BIG-${i}`), description: 'x'.repeat(1000) }));
      expect(await stage(big)).toMatchObject({ outcome: 'refused', code: 'STATEMENT_TOO_LARGE' });
      // Bytes, not characters: 1,500 lines of 1,000 Vietnamese letters of 3 bytes each are 4.5 MB though only 1.5 million characters.
      const accented = Array.from({ length: 1500 }, (_, i) => ({ ...row('01/09/2026', '1000', '', '', `FT-VN-${i}`), description: 'ế'.repeat(1000) }));
      expect(await stage(accented)).toMatchObject({ outcome: 'refused', code: 'STATEMENT_TOO_LARGE' });
      // The kernel holds the same bound on what a staged run records.
      const fileId = await ingestZip();
      await expect(recordRead(fileId, { status: 'done', statement: true, result: { kind: 'bank_statement', summary: {}, rows: big } })).rejects.toMatchObject({ code: 'STATEMENT_TOO_LARGE' });
      // A statement of a month, however long its lines, fits.
      expect(await stage(Array.from({ length: 300 }, (_, i) => ({ ...row('01/09/2026', '1000', '', '', `FT-MID-${i}`), description: 'x'.repeat(1000) })))).toMatchObject({ outcome: 'staged' });
    });

    it('lists the statements that wait however many files came since, and records a re-read in the entity its account is mapped to', async () => {
      const staged = await stagedFile(rowsOf('LIST'));
      const waiting = async () => ((await rpc('files/staged', await tokenFor(viewer), {})).body as Array<{ id: string; status: string }>).map((f) => f.id);
      expect(await waiting()).toContain(staged);
      // Not the ones a member decided.
      expect((await reject(staged)).status).toBe(200);
      expect(await waiting()).not.toContain(staged);
      // An account mapped to another legal entity than the one the first (failed) read belongs to.
      const branch = await admin(
        async (c) =>
          (await c.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh sao kê', 'branch', $2) RETURNING id`, [orgId, owner.userId])).rows[0]?.id as string,
      );
      await admin((c) =>
        c.query('INSERT INTO ludy_finance.bank_feed_listed_account (org_id, channel_connection_id, external_account_id, display_name) VALUES ($1, $2, $3, $4)', [orgId, connectionId, '5566 7788 9900', 'TK chi nhánh']),
      );
      expect((await feed('map', owner, { connectionId, externalAccountId: '5566 7788 9900', bankAccount: '1121', legalEntityId: branch, idempotencyKey: randomUUID() })).status).toBe(200);
      const fileId = await ingestZip();
      await recordRead(fileId, { status: 'failed', error: 'Số tài khoản chưa được liên kết', statement: true });
      expect((await rpc('files/reextract', await tokenFor(owner), { fileId, idempotencyKey: randomUUID() })).status).toBe(200);
      const rows = rowsOf('MOVED');
      const outcome = await stage(rows, '556677889900');
      if (outcome.outcome !== 'staged') throw new Error(`expected staged: ${JSON.stringify(outcome)}`);
      expect(outcome.summary.legalEntityId).toBe(branch);
      await recordRead(fileId, { version: 2, status: 'done', statement: true, legalEntityId: branch, result: { kind: 'bank_statement', summary: outcome.summary, rows }, summary: 'Sao kê chờ nhập' });
      // The run the account's entity sees is a new one; the pending run of the first entity is closed with nothing of the statement.
      const runs = await admin(async (c) => (await c.query<{ version: number; status: string; legal_entity_id: string; has_result: boolean }>(`SELECT version, status, legal_entity_id, result IS NOT NULL AS has_result FROM ludy_kernel.extraction WHERE org_id = $1 AND file_id = $2 ORDER BY version`, [orgId, fileId])).rows);
      expect(runs.map((r) => [r.version, r.status, r.legal_entity_id === branch, r.has_result])).toEqual([[1, 'failed', false, false], [2, 'failed', false, false], [3, 'done', true, true]]);
      expect(await waiting()).toContain(fileId);
    });

    // #2191: the approver decides blind, and a forged statement may reuse a real reference with another amount.
    const feedOne = async (line: BankFeedLine) =>
      worker.execute<BankImportResult>('finance.bank.ingest', { bankAccount: '1121.VCB', legalEntityId: await defaultEntity(), source: 'sandbox', lines: [line] }, { actor: SYSTEM, orgId });

    it('flags a staged line whose reference the books already hold with another amount, shows it before Import, and stores it flagged instead of dropping it', async () => {
      // The real transaction arrives first, from the feed (distinct amount from earlier 2026-09-01 file fixtures so #4227 does not flag it as cross-source ambiguous).
      await feedOne(feedLine('2026-09-01', '2500000', 'FT-REAL-1', '12500000', 'Khách trả tiền'));
      // A forged statement reuses that reference with a larger amount, next to a line that is genuinely new.
      const forged = [row('01/09/2026', '9000000', '', '19000000', 'FT-REAL-1', 'Chuyển khoản lạ'), row('04/09/2026', '1000', '', '19001000', 'FT-REAL-NEW')];
      const outcome = await stage(forged);
      expect(outcome).toMatchObject({ outcome: 'staged', summary: { lines: 2, newLines: 2, duplicateLines: 0, conflictLines: 1 } });
      const fileId = await stagedFile(forged);
      const before = await stored('1121.VCB');
      // The card's data: how the file came, the entity and the masked number, never the number itself.
      const shown = await status(fileId);
      expect(shown).toMatchObject({
        status: 'staged',
        statement: { conflictLines: 1, accountMask: '*******1234', origin: { channel: 'upload', by: expect.any(String) }, entity: { id: await defaultEntity(), name: expect.any(String) } },
      });
      expect(JSON.stringify(shown)).not.toContain(NUMBER);
      // The lines, conflicts first, with the line they clash with.
      const listed = await rpc('bank/statementLines', await tokenFor(member), { fileId });
      expect(listed.status).toBe(200);
      expect(listed.body).toMatchObject({ total: 2, conflicts: 1 });
      expect((listed.body.lines as Array<{ reference: string; status: string; clash: unknown }>).map((l) => [l.reference, l.status, l.clash])).toEqual([
        ['FT-REAL-1', 'conflict', { date: '2026-09-01', amount: '2500000' }],
        ['FT-REAL-NEW', 'new', null],
      ]);
      // A viewer decides nothing and sees no lines; nothing was stored by looking.
      expect((await rpc('bank/statementLines', await tokenFor(viewer), { fileId })).status).toBe(403);
      expect(await stored('1121.VCB')).toEqual(before);
      // Importing stores both: the conflict keyless and flagged "needs a look", never merged into the real line.
      const done = await confirm(fileId);
      expect(done.status).toBe(200);
      expect(done.body.counts).toMatchObject({ new: 1, conflict: 1, duplicate: 0 });
      const kept = (await stored('1121.VCB')).filter((l) => l.bank_ref?.startsWith('FT-REAL'));
      expect(kept.map((l) => [l.bank_ref, Number(l.amount), l.dedupe_key, l.ambiguous])).toEqual([
        ['FT-REAL-1', 2500000, 'ref:FT-REAL-1', false],
        ['FT-REAL-1', 9000000, null, true],
        ['FT-REAL-NEW', 1000, 'ref:FT-REAL-NEW', false],
      ]);
      // Once decided, the lines are no longer offered.
      expect(await rpc('bank/statementLines', await tokenFor(member), { fileId })).toMatchObject({ status: 409, body: { code: 'STATEMENT_NOT_STAGED' } });
      // Importing the same forged lines again finds them all there: a retry stores nothing more.
      expect((await importFile(forged, '1121.VCB')).body.counts).toMatchObject({ new: 0, conflict: 0, duplicate: 2 });
      expect((await stored('1121.VCB')).filter((l) => l.bank_ref?.startsWith('FT-REAL'))).toHaveLength(3);
    });

    it('keeps the real line of a feed that arrives after a forged statement was imported, flagged, never dropped as a duplicate', async () => {
      // The member imported a forged line first: FT-LATE-1 as 9,000,000.
      const fileId = await stagedFile([row('02/09/2026', '9000000', '', '', 'FT-LATE-1', 'Chuyển khoản lạ')]);
      expect((await confirm(fileId)).status).toBe(200);
      // The real feed line, the same reference with the amount the bank has, arrives.
      const real = feedLine('2026-09-02', '3000000', 'FT-LATE-1', null, 'Khách trả tiền thật');
      const first = await feedOne(real);
      expect(first.counts).toEqual({ new: 0, duplicate: 0, ambiguous: 0, conflict: 1, invalid: 0 });
      const kept = (await stored('1121.VCB')).filter((l) => l.bank_ref === 'FT-LATE-1');
      expect(kept.map((l) => [Number(l.amount), l.dedupe_key, l.ambiguous])).toEqual([
        [9000000, 'ref:FT-LATE-1', false],
        [3000000, null, true],
      ]);
      // The owners and admins are told there is a line to look at, as for any flagged line.
      const told = await admin(async (c) => (await c.query<{ n: string }>(`SELECT count(*) AS n FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.bank.ingest' AND outcome = 'ok' AND (detail->>'conflict')::int > 0`, [orgId])).rows[0]?.n);
      expect(Number(told)).toBeGreaterThan(0);
      // The same pull again stores nothing more.
      expect((await feedOne(real)).counts).toEqual({ new: 0, duplicate: 1, ambiguous: 0, conflict: 0, invalid: 0 });
      expect((await stored('1121.VCB')).filter((l) => l.bank_ref === 'FT-LATE-1')).toHaveLength(2);
    });

    it('refuses to import a statement the books made conflict with after its card was shown, and counts conflicts in the imported summary', async () => {
      // Staged while the books hold nothing under FT-SHIFT-1: the card shows no conflict.
      const fileId = await stagedFile([row('05/09/2026', '9000000', '', '', 'FT-SHIFT-1', 'Chuyển khoản lạ')]);
      expect(await status(fileId)).toMatchObject({ statement: { conflictLines: 0 } });
      // The real line arrives from the feed meanwhile, with another amount.
      await feedOne(feedLine('2026-09-05', '3000000', 'FT-SHIFT-1', null, 'Khách trả tiền thật'));
      const before = await lineCount();
      // Importing is refused, nothing is stored, and the lines show the conflict as the books have it now.
      expect(await confirm(fileId)).toMatchObject({ status: 409, body: { code: 'STATEMENT_CONFLICTS_CHANGED' } });
      expect(await lineCount()).toBe(before);
      expect(await status(fileId)).toMatchObject({ status: 'staged' });
      expect(await rpc('bank/statementLines', await tokenFor(member), { fileId })).toMatchObject({ status: 200, body: { conflicts: 1 } });
      // Read again, the file is staged afresh with the conflict counted, and a member who has seen it may import.
      const rows = [row('05/09/2026', '9000000', '', '', 'FT-SHIFT-1', 'Chuyển khoản lạ')];
      const again = await stagedFile(rows);
      expect(await status(again)).toMatchObject({ statement: { conflictLines: 1, newLines: 1 } });
      expect((await confirm(again)).body.counts).toMatchObject({ new: 0, conflict: 1 });
      // The imported summary counts the stored conflict line.
      expect(await status(again)).toMatchObject({ status: 'imported', statement: { state: 'imported', newLines: 1 } });
    });

    it('separates cut-over-skipped lines from plain duplicates in staged and imported summaries, BankImportResult, and activity text (#4223)', async () => {
      const dayOf = (offset: number) => new Date(Date.parse(`${vietnamToday()}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
      const cut = dayOf(-2);
      const accountNo = '19880007777';
      expect((await rpc('accounts/create', await tokenFor(owner), { parentCode: '1121', code: '1121.STG', name: 'Staged cut-over' })).status).toBe(200);
      const connId = String((await feed('connectSandbox', owner, { displayName: 'Ngân hàng staged cut-over' })).body.connectionId);
      await admin((c) =>
        c.query('INSERT INTO ludy_finance.bank_feed_listed_account (org_id, channel_connection_id, external_account_id, display_name) VALUES ($1, $2, $3, $4)', [orgId, connId, accountNo, 'TK Staged']),
      );
      const mapped = await feed('map', owner, { connectionId: connId, externalAccountId: accountNo, bankAccount: '1121.STG', feedFrom: cut, idempotencyKey: randomUUID() });
      expect(mapped.status).toBe(200);
      const feedAccountId = String(mapped.body.feedAccountId);

      try {
        await admin((c) => c.query('UPDATE ludy_finance.bank_feed_account SET cursor = $3 WHERE org_id = $1 AND id = $2', [orgId, feedAccountId, dayOf(-3)]));
        // One line already stored before the cut-over, so it is a genuine plain duplicate.
        expect((await importFile([row(dayOf(-4), '50000', '', '', 'STG-OLD-DUP')], '1121.STG')).status).toBe(200);

        const rows = [
          row(dayOf(-4), '50000', '', '', 'STG-OLD-DUP'),
          row(dayOf(-3), '100000', '', '', 'STG-PRE-NEW'),
          row(cut, '200000', '', '', 'STG-CUT-1'),
          row(dayOf(-1), '300000', '', '', 'STG-CUT-2'),
        ];
        const outcome = await stage(rows, accountNo);
        expect(outcome).toMatchObject({
          outcome: 'staged',
          summary: { state: 'staged', bankAccount: '1121.STG', lines: 4, newLines: 1, duplicateLines: 1, feed: { from: cut, leftOut: 2 } },
        });
        if (outcome.outcome !== 'staged') throw new Error(`not staged: ${outcome.outcome}`);
        const fileId = await ingestZip();
        await recordRead(fileId, { status: 'done', statement: true, result: { kind: 'bank_statement', summary: outcome.summary, rows }, summary: 'Sao kê chờ nhập' });

        expect(await status(fileId)).toMatchObject({
          status: 'staged',
          statement: { state: 'staged', newLines: 1, duplicateLines: 1, feed: { from: cut, leftOut: 2 } },
        });
        const confirmed = await confirm(fileId);
        expect(confirmed).toMatchObject({
          status: 200,
          body: { counts: { new: 1, duplicate: 3 }, feed: { from: cut, leftOut: 2 } },
        });
        expect(await status(fileId)).toMatchObject({
          status: 'imported',
          statement: { state: 'imported', newLines: 1, duplicateLines: 1, feed: { from: cut, leftOut: 2 } },
        });
        const activities = await admin(
          async (c) =>
            (
              await c.query<{ kind: string; summary: string }>(
                `SELECT kind, summary FROM ludy_kernel.activity WHERE org_id = $1 AND ((record_type = 'kernel.file' AND record_id = $2) OR (record_type = 'finance.bank_account' AND record_id = $3))`,
                [orgId, fileId, String(confirmed.body.importId)],
              )
            ).rows,
        );
        const byKind = new Map(activities.map((a) => [a.kind, a.summary]));
        expect(byKind.get('statement.imported')).toContain(`1 dòng đã có, 2 dòng bỏ qua (nguồn tự động từ ${cut})`);
        expect(byKind.get('bank.statement_imported')).toContain(`1 dòng đã có, 2 dòng bỏ qua (nguồn tự động từ ${cut})`);

        // If the cut-over day is cleared after staging, confirming updates the imported summary to clear `feed`.
        const rows2 = [row(dayOf(-1), '400000', '', '', 'STG-CLR-1')];
        const outcome2 = await stage(rows2, accountNo);
        if (outcome2.outcome !== 'staged') throw new Error(`not staged: ${outcome2.outcome}`);
        expect(outcome2.summary.feed).toEqual({ from: cut, leftOut: 1 });
        const fileId2 = await ingestZip();
        await recordRead(fileId2, { status: 'done', statement: true, result: { kind: 'bank_statement', summary: outcome2.summary, rows: rows2 }, summary: 'Sao kê chờ nhập' });
        expect((await feed('map', owner, { connectionId: connId, externalAccountId: accountNo, bankAccount: '1121.STG', feedFrom: null, idempotencyKey: randomUUID() })).status).toBe(200);
        const confirmed2 = await confirm(fileId2);
        expect(confirmed2.status).toBe(200);
        expect(confirmed2.body.feed).toBeUndefined();
        expect(await status(fileId2)).toMatchObject({ status: 'imported', statement: { state: 'imported', newLines: 1, duplicateLines: 0, feed: null } });
      } finally {
        await feed('unmap', owner, { feedAccountId, idempotencyKey: randomUUID() });
        await admin((c) => c.query(`UPDATE ludy_kernel.channel_connection SET status = 'revoked' WHERE org_id = $1 AND id = $2`, [orgId, connId]));
      }
    });

    it('preserves conflicts on or after the cut-over day and refuses import with STATEMENT_CONFLICTS_CHANGED when setting or clearing the day (#4223)', async () => {
      const dayOf = (offset: number) => new Date(Date.parse(`${vietnamToday()}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
      const cut = dayOf(-2);
      const conflictDay = dayOf(-1);
      const accountNo = '19880008888';
      expect((await rpc('accounts/create', await tokenFor(owner), { parentCode: '1121', code: '1121.CFL', name: 'Conflict cut-over' })).status).toBe(200);
      const connId = String((await feed('connectSandbox', owner, { displayName: 'Ngân hàng conflict cut-over' })).body.connectionId);
      await admin((c) =>
        c.query('INSERT INTO ludy_finance.bank_feed_listed_account (org_id, channel_connection_id, external_account_id, display_name) VALUES ($1, $2, $3, $4)', [orgId, connId, accountNo, 'TK Conflict']),
      );
      const mapped = await feed('map', owner, { connectionId: connId, externalAccountId: accountNo, bankAccount: '1121.CFL', feedFrom: cut, idempotencyKey: randomUUID() });
      expect(mapped.status).toBe(200);
      const feedAccountId = String(mapped.body.feedAccountId);
      const ingestIntoCfl = async (line: BankFeedLine) =>
        worker.execute<BankImportResult>('finance.bank.ingest', { bankAccount: '1121.CFL', legalEntityId: await defaultEntity(), source: 'sandbox', lines: [line] }, { actor: SYSTEM, orgId });

      try {
        await admin((c) => c.query('UPDATE ludy_finance.bank_feed_account SET cursor = $3 WHERE org_id = $1 AND id = $2', [orgId, feedAccountId, dayOf(-3)]));
        // Existing feed line on or after the cut-over: a file line sharing its reference with another amount stays a conflict, never masked as a duplicate.
        await ingestIntoCfl(feedLine(conflictDay, '2000000', 'CFL-CUT-1', null, 'Giao dịch thật'));
        const existingConflictRows = [row(conflictDay, '9000000', '', '', 'CFL-CUT-1', 'Số tiền khác'), row(conflictDay, '50000', '', '', 'CFL-CUT-SKIP')];
        const stagedWithConflict = await stage(existingConflictRows, accountNo);
        expect(stagedWithConflict).toMatchObject({
          outcome: 'staged',
          summary: { lines: 2, newLines: 1, duplicateLines: 0, conflictLines: 1, feed: { from: cut, leftOut: 1 } },
        });
        if (stagedWithConflict.outcome !== 'staged') throw new Error(`not staged: ${stagedWithConflict.outcome}`);
        const cflFileId = await ingestZip();
        await recordRead(cflFileId, { status: 'done', statement: true, result: { kind: 'bank_statement', summary: stagedWithConflict.summary, rows: existingConflictRows }, summary: 'Sao kê chờ nhập' });
        const listed = await rpc('bank/statementLines', await tokenFor(member), { fileId: cflFileId });
        expect(listed.status).toBe(200);
        expect(listed.body).toMatchObject({ conflicts: 1, feed: { from: cut, leftOut: 1 } });
        expect((listed.body.lines as Array<{ reference: string; status: string; clash: unknown }>).map((l) => [l.reference, l.status, l.clash])).toEqual([
          ['CFL-CUT-1', 'conflict', { date: conflictDay, amount: '2000000' }],
          ['CFL-CUT-SKIP', 'duplicate', null],
        ]);
        // Confirming stores the conflict keyless and flagged while skipping the non-conflicting cut-over line.
        expect(await confirm(cflFileId)).toMatchObject({
          status: 200,
          body: { counts: { new: 0, conflict: 1, duplicate: 1 }, feed: { from: cut, leftOut: 1 } },
        });
        expect((await stored('1121.CFL')).map((l) => [l.bank_ref, Number(l.amount), l.dedupe_key, l.ambiguous])).toEqual([
          ['CFL-CUT-1', 2000000, 'ref:CFL-CUT-1', false],
          ['CFL-CUT-1', 9000000, null, true],
        ]);

        // Staged with no conflict while cut-over is set; then a conflicting feed line arrives -> confirm must refuse with STATEMENT_CONFLICTS_CHANGED both while set and after clearing.
        const deferredRows = [row(conflictDay, '9000000', '', '', 'CFL-SET-CLR', 'Chuyển khoản lạ')];
        const stagedClean = await stage(deferredRows, accountNo);
        if (stagedClean.outcome !== 'staged') throw new Error(`not staged: ${stagedClean.outcome}`);
        expect(stagedClean.summary.conflictLines).toBe(0);
        const deferredId = await ingestZip();
        await recordRead(deferredId, { status: 'done', statement: true, result: { kind: 'bank_statement', summary: stagedClean.summary, rows: deferredRows }, summary: 'Sao kê chờ nhập' });

        await ingestIntoCfl(feedLine(conflictDay, '3000000', 'CFL-SET-CLR', null, 'Giao dịch thật'));
        expect(await confirm(deferredId)).toMatchObject({ status: 409, body: { code: 'STATEMENT_CONFLICTS_CHANGED' } });
        // Clearing the cut-over day still refuses with STATEMENT_CONFLICTS_CHANGED, and setting it again does too.
        expect((await feed('map', owner, { connectionId: connId, externalAccountId: accountNo, bankAccount: '1121.CFL', feedFrom: null, idempotencyKey: randomUUID() })).status).toBe(200);
        expect(await confirm(deferredId)).toMatchObject({ status: 409, body: { code: 'STATEMENT_CONFLICTS_CHANGED' } });
        expect((await feed('map', owner, { connectionId: connId, externalAccountId: accountNo, bankAccount: '1121.CFL', feedFrom: cut, idempotencyKey: randomUUID() })).status).toBe(200);
        expect(await confirm(deferredId)).toMatchObject({ status: 409, body: { code: 'STATEMENT_CONFLICTS_CHANGED' } });
      } finally {
        await feed('unmap', owner, { feedAccountId, idempotencyKey: randomUUID() });
        await admin((c) => c.query(`UPDATE ludy_kernel.channel_connection SET status = 'revoked' WHERE org_id = $1 AND id = $2`, [orgId, connId]));
      }
    });

    // #2196: a statement forwarded by email names the mail it came in, so the card can show its sender.
    const receiveStatementMail = async (from: string | null) => {
      const bytes = new TextEncoder().encode(`PK-sao-ke-mail-${randomUUID()}`);
      const sha256 = sha256Hex(bytes);
      const received = await worker.execute<{ duplicate: boolean; fileIds: string[] }>(
        'kernel.inbound.receive',
        {
          messageId: `<${randomUUID()}@ngan-hang.test>`,
          from,
          subject: 'Sao kê tháng 9',
          files: [{ filename: 'sao-ke.xlsx', contentType: 'application/zip', sizeBytes: bytes.byteLength, sha256, storageKey: fileKey(orgId, sha256), generation: contentGeneration(sha256), source: 'email' }],
        },
        { actor: { type: 'system', component: 'inbound' }, orgId },
      );
      const fileId = received.fileIds[0] as string;
      const rows = rowsOf(`MAIL-${randomUUID().slice(0, 8)}`);
      const outcome = await stage(rows);
      if (outcome.outcome !== 'staged') throw new Error(`not staged: ${outcome.outcome}`);
      await recordRead(fileId, { status: 'done', statement: true, result: { kind: 'bank_statement', summary: outcome.summary, rows }, summary: 'Sao kê chờ nhập' });
      return fileId;
    };
    const originAs = async (who: Account, fileId: string) =>
      ((await rpc('files/recent', await tokenFor(who), {})).body as Array<{ id: string; statement: { origin: { channel: string; by: string | null; from: string | null } } | null }>).find((f) => f.id === fileId)?.statement?.origin;

    it('shows the sender of a statement that came by email to members who read mails, and to nobody else', async () => {
      const fileId = await receiveStatementMail('ketoan@ngan-hang.example');
      // The receive path linked the file to its mail.
      const link = await admin(async (c) => (await c.query<{ from_address: string }>(`SELECT m.from_address FROM ludy_kernel.file f JOIN ludy_kernel.inbound_message m ON m.org_id = f.org_id AND m.id = f.inbound_message_id WHERE f.id = $1`, [fileId])).rows);
      expect(link).toEqual([{ from_address: 'ketoan@ngan-hang.example' }]);
      expect(await originAs(owner, fileId)).toEqual({ channel: 'email', by: null, from: 'ketoan@ngan-hang.example' });
      expect(await originAs(member, fileId)).toEqual({ channel: 'email', by: null, from: 'ketoan@ngan-hang.example' });
      // A viewer reads no mails, so no sender.
      expect(await originAs(viewer, fileId)).toEqual({ channel: 'email', by: null, from: null });
      // Nor does a member limited to one legal entity (a mail has none).
      const entityId = await defaultEntity();
      await admin((c) => c.query(`INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)`, [orgId, member.userId, entityId, owner.userId]));
      try {
        expect(await originAs(member, fileId)).toEqual({ channel: 'email', by: null, from: null });
      } finally {
        await admin((c) => c.query(`DELETE FROM ludy_kernel.role_assignment WHERE org_id = $1 AND user_id = $2`, [orgId, member.userId]));
      }
      // An address erased with its mail (personal-data erasure) is no longer shown; the card says the sender is unknown.
      await admin((c) => c.query(`UPDATE ludy_kernel.inbound_message m SET from_address = NULL FROM ludy_kernel.file f WHERE f.id = $1 AND m.org_id = f.org_id AND m.id = f.inbound_message_id`, [fileId]));
      expect(await originAs(member, fileId)).toEqual({ channel: 'email', by: null, from: null });
    });

    it('lets a member name no mail for an upload, and the receive path only for a file that is an email attachment', async () => {
      const bytes = new TextEncoder().encode(`PK-forged-${randomUUID()}`);
      const sha256 = sha256Hex(bytes);
      const mail = await admin(async (c) => (await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.inbound_message WHERE org_id = $1 LIMIT 1`, [orgId])).rows[0]?.id as string);
      const file = { filename: 'sao-ke.zip', contentType: 'application/zip', sizeBytes: bytes.byteLength, sha256, storageKey: fileKey(orgId, sha256), generation: contentGeneration(sha256), inboundMessageId: mail };
      // A member's upload cannot claim a mail of the org as its source.
      await expect(api.execute('kernel.file.ingest', { ...file, source: 'upload' }, { actor: ownerActor(), orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(api.execute('kernel.file.ingest', { ...file, source: 'email' }, { actor: ownerActor(), orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
      // The receive path takes no link from its caller: the attachment is linked to the message it records, whatever the
      // input names.
      const received = await worker.execute<{ fileIds: string[] }>(
        'kernel.inbound.receive',
        { messageId: `<${randomUUID()}@ngan-hang.test>`, from: 'a@b.example', subject: null, files: [{ ...file, source: 'email', inboundMessageId: mail }] },
        { actor: { type: 'system', component: 'inbound' }, orgId },
      );
      const linked = await admin(async (c) => (await c.query<{ from_address: string }>(`SELECT m.from_address FROM ludy_kernel.file f JOIN ludy_kernel.inbound_message m ON m.org_id = f.org_id AND m.id = f.inbound_message_id WHERE f.id = $1`, [received.fileIds[0]])).rows);
      expect(linked).toEqual([{ from_address: 'a@b.example' }]);
    });

    it('tells the member a statement came by email, and who uploaded one that did not', async () => {
      // An email attachment is stored by the worker with no uploader (a file never changes, so it is stored so from the start).
      const rows = rowsOf('EMAIL');
      const outcome = await stage(rows);
      if (outcome.outcome !== 'staged') throw new Error(`not staged: ${outcome.outcome}`);
      const bytes = new TextEncoder().encode(`PK-sao-ke-email-${randomUUID()}`);
      const sha256 = sha256Hex(bytes);
      const fileId = await admin(
        async (c) =>
          (
            await c.query<{ id: string }>(
              `INSERT INTO ludy_kernel.file (org_id, sha256, storage_key, generation, filename, content_type, size_bytes, source) VALUES ($1, $2, $3, $4, 'sao-ke.zip', 'application/zip', $5, 'email') RETURNING id`,
              [orgId, sha256, fileKey(orgId, sha256), contentGeneration(sha256), bytes.byteLength],
            )
          ).rows[0]?.id as string,
      );
      await recordRead(fileId, { status: 'done', statement: true, result: { kind: 'bank_statement', summary: outcome.summary, rows }, summary: 'Sao kê chờ nhập' });
      expect(await status(fileId)).toMatchObject({ status: 'staged', statement: { origin: { channel: 'email', by: null }, conflictLines: 0 } });
    });

    it('keeps skipped dateless rows on the staged summary and still imports valid rows (#2188)', async () => {
      const rows = rowsOf('SKIP2188');
      const skippedRows = [
        { rowNo: 7, amount: '500000' },
        { rowNo: 8, amount: '-11000' },
      ];
      const outcome = await worker.query<StatementStageOutcome>(
        'finance.bank.statement_stage',
        { fileId: randomUUID(), filename: 'sao-ke.xlsx', accountNumber: NUMBER, rows, skippedRows, skippedRowCount: 2 },
        { actor: WORKER, orgId },
      );
      expect(outcome).toMatchObject({
        outcome: 'staged',
        summary: { lines: 3, newLines: 3, skippedRows, skippedRowCount: 2 },
      });
      if (outcome.outcome !== 'staged') throw new Error('expected staged');
      const fileId = await ingestZip();
      await recordRead(fileId, { status: 'done', statement: true, result: { kind: 'bank_statement', summary: outcome.summary, rows }, summary: 'Sao kê chờ nhập' });

      expect(await status(fileId)).toMatchObject({
        status: 'staged',
        statement: { state: 'staged', skippedRows, skippedRowCount: 2 },
      });
      const stagedList = (await rpc('files/staged', await tokenFor(member), {})).body as Array<{ id: string; statement: unknown }>;
      expect(stagedList.find((f) => f.id === fileId)?.statement).toMatchObject({ skippedRows, skippedRowCount: 2 });

      // Valid rows can still be imported, and the imported summary keeps the skipped-row warning metadata.
      const done = await confirm(fileId);
      expect(done.status).toBe(200);
      expect(done.body.counts).toMatchObject({ new: 3 });
      expect(await status(fileId)).toMatchObject({
        status: 'imported',
        statement: { state: 'imported', skippedRows, skippedRowCount: 2 },
      });
    });

    // #2183: the number of a bank account recorded by an owner or admin, so a statement matches without a bank feed.
    describe('with the number of a bank account recorded instead of a bank feed', () => {
      const NO_FEED = '0123456789';
      const numbers = async (who: Account = owner, org = slug) => rpc('bankAccountNumbers/list', await tokenFor(who), undefined, org);
      const setNumber = async (bankAccount: string, accountNumber: string, who: Account = owner, org = slug) =>
        rpc('bankAccountNumbers/set', await tokenFor(who, { mfa: true }), { bankAccount, accountNumber, idempotencyKey: randomUUID() }, org);
      const clearNumber = async (id: string, who: Account = owner, org = slug) => rpc('bankAccountNumbers/clear', await tokenFor(who), { id, idempotencyKey: randomUUID() }, org);
      // A second org of the owner's, made once: its numbers are its own.
      let second = '';
      const secondOrg = async () => {
        if (!second) second = String((await rpc('org/create', await tokenFor(owner), { name: 'Công ty thứ hai', idempotencyKey: randomUUID() }, null)).body?.slug);
        return second;
      };
      const stageFor = (accountNumber: string) => stage(rowsOf(`NUM-${randomUUID().slice(0, 8)}`), accountNumber);

      it('stages a statement for a number recorded on bank account 1121, whatever grouping it was typed with, and stores nothing until a member imports it', async () => {
        // Nothing records 0123456789 yet: the statement has no account.
        expect(await stageFor(NO_FEED)).toEqual({ outcome: 'unmapped', accountNumber: NO_FEED });
        const set = await setNumber('1121', '0123 456 789');
        expect(set.status).toBe(200);
        expect(await numbers()).toMatchObject({ status: 200, body: [{ id: set.body.id, bankAccount: '1121', accountNumber: NO_FEED }] });
        // The same statement now goes to 1121, as a pending import: nothing is stored.
        const before = await lineCount();
        const outcome = await stageFor(NO_FEED);
        expect(outcome).toMatchObject({ outcome: 'staged', summary: { bankAccount: '1121', accountNumber: NO_FEED, accountMask: '******6789', lines: 3, newLines: 3 } });
        expect(await lineCount()).toBe(before);
        // A member imports it: the lines land on 1121.
        const rows = rowsOf('NUMBERED');
        const fileId = await (async () => {
          const staged = await stage(rows, NO_FEED);
          if (staged.outcome !== 'staged') throw new Error(`not staged: ${staged.outcome}`);
          const id = await ingestZip();
          await recordRead(id, { status: 'done', statement: true, result: { kind: 'bank_statement', summary: staged.summary, rows }, summary: 'Sao kê chờ nhập' });
          return id;
        })();
        expect((await confirm(fileId)).status).toBe(200);
        expect((await stored('1121')).filter((l) => l.bank_ref?.startsWith('FT-NUMBERED-'))).toHaveLength(3);
      });

      it('keeps a number on one bank account of the org, and says so the same way for a number a bank feed already maps', async () => {
        const first = await setNumber('1121', NO_FEED);
        // The same number on the same account (typed differently) is the same record; on another account it is refused.
        expect((await setNumber('1121', '0123.456.789')).body.id).toBe(first.body.id);
        expect(await setNumber('1121.VCB', NO_FEED)).toMatchObject({ status: 409, body: { code: 'BANK_ACCOUNT_NUMBER_TAKEN' } });
        // The number of a bank feed mapping (19880001234 on 1121.VCB) cannot go on another account either.
        expect(await setNumber('1121', '1988 0001 234')).toMatchObject({ status: 409, body: { code: 'BANK_ACCOUNT_NUMBER_TAKEN' } });
        // A bank account may hold several numbers.
        expect((await setNumber('1121', '9876543210')).status).toBe(200);
        // Another org's number is its own: the same digits there are fine and hold no sway here.
        expect(await setNumber('1121', NO_FEED, owner, await secondOrg())).toMatchObject({ status: 200 });
        expect(await stageFor(NO_FEED)).toMatchObject({ outcome: 'staged', summary: { bankAccount: '1121' } });
      });

      it('records the bank of a number from the bank list, and replaces the record when the same number is recorded with another bank (#6709)', async () => {
        const setBank = async (accountNumber: string, bankCode: string | undefined, bankAccount = '1121', who: Account = owner) =>
          rpc('bankAccountNumbers/set', await tokenFor(who, { mfa: true }), { bankAccount, accountNumber, ...(bankCode === undefined ? {} : { bankCode }), idempotencyKey: randomUUID() }, slug);
        const first = await setBank('6660001111', 'VCB');
        expect(first.status).toBe(200);
        const listed = async () => ((await numbers()).body as Array<{ id: string; accountNumber: string; bankCode: string | null; createdAt: string }>).filter((n) => n.accountNumber === '6660001111');
        expect(await listed()).toEqual([expect.objectContaining({ id: first.body.id, bankCode: 'VCB' })]);
        // The same number and bank again is the same record; the same number without a bank keeps the bank it has.
        expect((await setBank('6660001111', 'VCB')).body.id).toBe(first.body.id);
        expect((await setBank('6660001111', undefined)).body.id).toBe(first.body.id);
        expect(await listed()).toEqual([expect.objectContaining({ bankCode: 'VCB' })]);
        // Another bank replaces the record in one transaction: one row, the new bank, the same id and time, and one audit event naming the previous bank.
        const before = (await listed())[0] as { id: string; createdAt: string };
        const changed = await setBank('6660001111', 'BIDV');
        expect(changed.status).toBe(200);
        expect(changed.body.id).toBe(first.body.id);
        expect(await listed()).toEqual([expect.objectContaining({ id: first.body.id, bankCode: 'BIDV', createdAt: before.createdAt })]);
        // A number recorded with no bank gets one later; a bank not in the list, or a code of the wrong shape, is refused.
        const bare = await setBank('6660002222', undefined);
        expect((await listed()).length).toBe(1);
        expect(((await numbers()).body as Array<{ accountNumber: string; bankCode: string | null }>).find((n) => n.accountNumber === '6660002222')?.bankCode).toBeNull();
        expect((await setBank('6660002222', 'TCB')).status).toBe(200);
        expect(await setBank('6660002222', 'NOSUCHBANK')).toMatchObject({ status: 422, body: { code: 'BANK_CODE_UNKNOWN' } });
        expect((await setBank('6660002222', 'vcb')).status).toBe(400);
        expect((await setBank('6660002222', 'X')).status).toBe(400);
        // A bank change cannot move the number to another account, and only an owner or admin may make it.
        expect(await setBank('6660002222', 'BIDV', '1121.VCB')).toMatchObject({ status: 409, body: { code: 'BANK_ACCOUNT_NUMBER_TAKEN' } });
        // A refusal removes nothing: the record is still listed, with the bank it had and the id it had.
        const kept = ((await numbers()).body as Array<{ id: string; accountNumber: string; bankAccount: string; bankCode: string | null }>).filter((n) => n.accountNumber === '6660002222');
        expect(kept).toEqual([expect.objectContaining({ id: bare.body.id, bankAccount: '1121', bankCode: 'TCB' })]);
        expect((await setBank('6660002222', 'BIDV', '1121', member)).status).toBe(403);
        // The audit names the bank code and the previous one, never the digits.
        const audit = await admin((c) =>
          c.query<{ detail: Record<string, unknown> }>(`SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.bank_account_number.set' AND outcome = 'ok' AND detail ->> 'numberId' = $2 AND detail ->> 'bankCode' = 'BIDV' ORDER BY occurred_at DESC LIMIT 1`, [orgId, first.body.id]),
        );
        expect(audit.rows[0]?.detail).toMatchObject({ bankCode: 'BIDV', previousBankCode: 'VCB' });
        expect(JSON.stringify(audit.rows[0]?.detail)).not.toContain('6660001111');
        // The database refuses a code of the wrong shape on its own.
        await expect(admin((c) => c.query(`UPDATE ludy_finance.bank_account_number SET bank_code = 'bad code' WHERE org_id = $1 AND id = $2`, [orgId, bare.body.id]))).rejects.toThrow(/bank_account_number_bank_code_check/);
        for (const n of await listed()) expect((await clearNumber(n.id)).status).toBe(200);
        expect((await clearNumber(bare.body.id)).status).toBe(200);
      });

      it('clears the bank of a recorded number with bankCode: null, keeps the number and its place, and leaves an omitted bank alone (#6732)', async () => {
        const setBank = async (accountNumber: string, bankCode: string | null | undefined, bankAccount = '1121', who: Account = owner) =>
          rpc('bankAccountNumbers/set', await tokenFor(who, { mfa: true }), { bankAccount, accountNumber, ...(bankCode === undefined ? {} : { bankCode }), idempotencyKey: randomUUID() }, slug);
        const listed = async (digits: string) => ((await numbers()).body as Array<{ id: string; accountNumber: string; bankCode: string | null; createdAt: string }>).filter((n) => n.accountNumber === digits);
        const first = await setBank('6660003333', 'VCB');
        expect(first.status).toBe(200);
        const before = (await listed('6660003333'))[0] as { id: string; createdAt: string; bankCode: string | null };
        expect(before.bankCode).toBe('VCB');
        // null says no bank on purpose: the record is replaced by one with no bank, with the same id and time, and the number stays listed.
        const cleared = await setBank('6660003333', null);
        expect(cleared.status).toBe(200);
        expect(cleared.body.id).toBe(first.body.id);
        expect(await listed('6660003333')).toEqual([expect.objectContaining({ id: first.body.id, bankCode: null, createdAt: before.createdAt })]);
        // The same again is a no-op, and omitting the bank afterwards still keeps what is on record (none).
        expect((await setBank('6660003333', null)).body.id).toBe(first.body.id);
        expect((await setBank('6660003333', undefined)).body.id).toBe(first.body.id);
        expect(await listed('6660003333')).toEqual([expect.objectContaining({ bankCode: null })]);
        // A bank can be put back, and null on a number with no record yet records it with no bank.
        expect((await setBank('6660003333', 'BIDV')).status).toBe(200);
        expect(await listed('6660003333')).toEqual([expect.objectContaining({ id: first.body.id, bankCode: 'BIDV' })]);
        const bare = await setBank('6660004444', null);
        expect(bare.status).toBe(200);
        expect(await listed('6660004444')).toEqual([expect.objectContaining({ id: bare.body.id, bankCode: null })]);
        // The audit of the clearing names the previous bank, and never the digits.
        const audit = await admin((c) =>
          c.query<{ detail: Record<string, unknown> }>(`SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.bank_account_number.set' AND outcome = 'ok' AND detail ->> 'numberId' = $2 AND jsonb_typeof(detail -> 'bankCode') IS DISTINCT FROM 'string' AND detail ->> 'previousBankCode' = 'VCB' ORDER BY occurred_at DESC LIMIT 1`, [orgId, first.body.id]),
        );
        expect(audit.rows).toHaveLength(1);
        expect(JSON.stringify(audit.rows[0]?.detail)).not.toContain('6660003333');
        // Only an owner or admin may do it, as before.
        expect((await setBank('6660003333', null, '1121', member)).status).toBe(403);
        for (const n of [...(await listed('6660003333')), ...(await listed('6660004444'))]) expect((await clearNumber(n.id)).status).toBe(200);
      });

      it('refuses what is not a number, a bank account the org does not use, and any role but owner or admin', async () => {
        for (const bad of ['12345', '0123 abc 789', '123456789012345678901']) {
          expect(await setNumber('1121', bad), bad).toMatchObject({ status: 422, body: { code: 'BANK_ACCOUNT_NUMBER_INVALID' } });
        }
        // Nothing at all is refused at the door.
        expect((await setNumber('1121', '')).status).toBe(400);
        expect(await setNumber('5111', '5550001111')).toMatchObject({ status: 422, body: { code: 'NOT_A_BANK_ACCOUNT' } });
        expect(await setNumber('1121.OLD', '5550002222')).toMatchObject({ status: 422, body: { code: 'ACCOUNT_INACTIVE' } });
        for (const who of [member, viewer]) {
          expect((await setNumber('1121', '5550003333', who)).status, who.email).toBe(403);
          expect((await numbers(who)).status, who.email).toBe(403);
        }
      });

      it('refuses to map a bank feed account whose number is recorded on another bank account, and maps it to the same one', async () => {
        expect((await setNumber('1121', '7770001111')).status).toBe(200);
        await admin((c) =>
          c.query('INSERT INTO ludy_finance.bank_feed_listed_account (org_id, channel_connection_id, external_account_id, display_name) VALUES ($1, $2, $3, $4)', [orgId, connectionId, '7770001111', 'TK đã ghi số']),
        );
        // The feed account's digits are the recorded number: they may not put it on another bank account.
        expect(await feed('map', owner, { connectionId, externalAccountId: '7770001111', bankAccount: '1121.VCB', idempotencyKey: randomUUID() })).toMatchObject({ status: 409, body: { code: 'BANK_ACCOUNT_NUMBER_TAKEN' } });
        expect((await feed('map', owner, { connectionId, externalAccountId: '7770001111', bankAccount: '1121', idempotencyKey: randomUUID() })).status).toBe(200);
        // Both name the same place: the statement still stages.
        expect(await stageFor('7770001111')).toMatchObject({ outcome: 'staged', summary: { bankAccount: '1121' } });
      });

      it('reads the digits of a bank feed id as a statement does: an id with letters in it still may not take a recorded number', async () => {
        // A statement for 7770002222 matches the feed account SBX-7770002222 (every non-digit is dropped), so the map is
        // refused for another bank account than the one the number is on.
        expect((await setNumber('1121', '7770002222')).status).toBe(200);
        await admin((c) =>
          c.query('INSERT INTO ludy_finance.bank_feed_listed_account (org_id, channel_connection_id, external_account_id, display_name) VALUES ($1, $2, $3, $4)', [orgId, connectionId, 'SBX-7770002222', 'TK có chữ']),
        );
        expect(await feed('map', owner, { connectionId, externalAccountId: 'SBX-7770002222', bankAccount: '1121.VCB', idempotencyKey: randomUUID() })).toMatchObject({ status: 409, body: { code: 'BANK_ACCOUNT_NUMBER_TAKEN' } });
        expect((await feed('map', owner, { connectionId, externalAccountId: 'SBX-7770002222', bankAccount: '1121', idempotencyKey: randomUUID() })).status).toBe(200);
        expect(await stageFor('7770002222')).toMatchObject({ outcome: 'staged', summary: { bankAccount: '1121' } });
      });

      it('records at most 500 numbers an org, so the Settings card lists every one; the same number again is still a no-op', async () => {
        const org = await secondOrg();
        const first = await setNumber('1121', '8880001111', owner, org);
        expect(first.status).toBe(200);
        const orgOf = async () => (await admin((c) => c.query<{ org_id: string }>('SELECT org_id FROM ludy_kernel.tenant WHERE slug = $1', [org]))).rows[0]?.org_id as string;
        const secondOrgId = await orgOf();
        // Fill the org to 500 by SQL (it may already hold numbers of the tests above).
        await admin((c) =>
          c.query(
            `INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number)
             SELECT $1::uuid, (SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default), '1121', (900000000000 + g)::text
             FROM generate_series(1, 500 - (SELECT count(*)::int FROM ludy_finance.bank_account_number WHERE org_id = $1)) g`,
            [secondOrgId],
          ),
        );
        try {
          expect(await setNumber('1121', '8880002222', owner, org)).toMatchObject({ status: 422, body: { code: 'BANK_ACCOUNT_NUMBER_LIMIT' } });
          // A number already recorded on that account (typed differently) is not a new record.
          expect((await setNumber('1121', '8880 001 111', owner, org)).body.id).toBe(first.body.id);
          // Removing one makes room.
          expect((await clearNumber(String(first.body.id), owner, org)).status).toBe(200);
          expect((await setNumber('1121', '8880002222', owner, org)).status).toBe(200);
          expect((await numbers(owner, org)).body).toHaveLength(500);
        } finally {
          await admin((c) => c.query(`DELETE FROM ludy_finance.bank_account_number WHERE org_id = $1 AND (account_number::bigint BETWEEN 900000000001 AND 900000000500 OR account_number = '8880002222' OR account_number = '8880001111')`, [secondOrgId]));
        }
      });

      it('answers ambiguous for a number a bank feed and a recording put on two different bank accounts, and stages nothing', async () => {
        // The set command refuses this; raw rows (a mapping made after the number, say) are what the statement path guards against.
        await admin((c) => c.query(`INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number) VALUES ($1, (SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default), '1121', '19880001234')`, [orgId]));
        try {
          expect(await stage(rowsOf('AMBIG'), '19880001234')).toEqual({ outcome: 'ambiguous', accountNumber: '19880001234' });
        } finally {
          await admin((c) => c.query(`DELETE FROM ludy_finance.bank_account_number WHERE org_id = $1 AND account_number = '19880001234'`, [orgId]));
        }
        // The same account named by both is one place.
        await admin((c) => c.query(`INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number) VALUES ($1, (SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default), '1121.VCB', '19880001234')`, [orgId]));
        try {
          expect(await stage(rowsOf('SAME'), '19880001234')).toMatchObject({ outcome: 'staged', summary: { bankAccount: '1121.VCB' } });
        } finally {
          await admin((c) => c.query(`DELETE FROM ludy_finance.bank_account_number WHERE org_id = $1 AND account_number = '19880001234'`, [orgId]));
        }
      });

      it('removes a number, audits both changes with the number masked, and leaves a statement for it unmapped again', async () => {
        const set = await setNumber('1121', '5550004444');
        expect(await stageFor('5550004444')).toMatchObject({ outcome: 'staged' });
        // Only the org's managers clear it; another org cannot reach it.
        expect((await clearNumber(String(set.body.id), member)).status).toBe(403);
        expect(await clearNumber(String(set.body.id), owner, await secondOrg())).toMatchObject({ status: 404, body: { code: 'BANK_ACCOUNT_NUMBER_NOT_FOUND' } });
        expect((await clearNumber(String(set.body.id))).status).toBe(200);
        expect(await clearNumber(String(set.body.id))).toMatchObject({ status: 404, body: { code: 'BANK_ACCOUNT_NUMBER_NOT_FOUND' } });
        expect(await stageFor('5550004444')).toEqual({ outcome: 'unmapped', accountNumber: '5550004444' });
        const audits = await admin(
          async (c) =>
            (await c.query<{ command: string; detail: Record<string, unknown> }>(`SELECT command, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command LIKE 'finance.bank_account_number.%' AND outcome = 'ok' ORDER BY occurred_at`, [orgId])).rows,
        );
        // Both rows name the record and keep the number's class, never its digits (#1626).
        const mine = audits.filter((a) => a.detail['numberId'] === set.body.id);
        expect(mine.map((a) => a.command)).toEqual(['finance.bank_account_number.set', 'finance.bank_account_number.clear']);
        expect(mine.map((a) => a.detail['accountNumber'])).toEqual([{ redacted: 'payment' }, { redacted: 'payment' }]);
        // The number is in no audit row.
        expect(JSON.stringify(audits)).not.toContain('5550004444');
      });

      // #6816: a receiving number is where a customer is told to pay in (the reminder's text and its VietQR, #6709), so recording one is R3, as a supplier's bank account is, and the owners are told. Clearing stays R1: the
      // clear tests above use a plain (aal1) token and succeed.
      describe('with a fresh second factor asked for and the owners told (#6816)', () => {
        const DIGITS = '7770001234';
        const input = (accountNumber = DIGITS, extra: Record<string, unknown> = {}) => ({ bankAccount: '1121', accountNumber, ...extra });
        const events = () =>
          admin(
            async (c) =>
              (await c.query<{ id: string; actor_id: string | null; payload: Record<string, unknown> }>(`SELECT id, actor_id, payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'finance.bank_account_number.changed' ORDER BY created_at, id`, [orgId])).rows,
          );
        const notices = () =>
          admin(
            async (c) =>
              (await c.query<{ user_id: string; detail: Record<string, string> }>(`SELECT user_id, detail FROM ludy_kernel.notification WHERE org_id = $1 AND kind = 'finance.bank_number_changed' ORDER BY created_at, user_id`, [orgId])).rows,
          );
        // The events the earlier tests of this file wrote are set aside, so only this block's are dispatched (the worker does this from the outbox).
        const handled = new Set<string>();
        beforeAll(async () => {
          for (const e of await events()) handled.add(e.id);
        });
        const dispatchAll = async () => {
          let sent = 0;
          for (const e of await events()) {
            if (handled.has(e.id)) continue;
            handled.add(e.id);
            sent += (await worker.execute<{ sent: number }>('finance.notification.dispatch', { eventId: e.id }, { actor: SYSTEM, orgId })).sent;
          }
          return sent;
        };
        const ownerIds = async () => (await admin(async (c) => (await c.query<{ user_id: string }>(`SELECT user_id FROM ludy_kernel.tenant_member WHERE org_id = $1 AND role = 'owner'`, [orgId])).rows)).map((r) => r.user_id).sort();
        const setAs = async (who: Account, body: Record<string, unknown>, mfa = true) => rpc('bankAccountNumbers/set', await tokenFor(who, { mfa }), { ...body, idempotencyKey: randomUUID() }, slug);

        it('refuses a number without a second factor in the last 5 minutes, and records nothing and tells nobody', async () => {
          const before = { numbers: ((await numbers()).body as unknown[]).length, events: (await events()).length, notices: (await notices()).length };
          // A session without the second factor (aal1): the kernel's answer, as for a supplier's account.
          expect(await setAs(owner, input(), false)).toMatchObject({ status: 403, body: { code: 'STEP_UP_REQUIRED' } });
          // A second factor that passed an hour ago is as good as none.
          await expect(
            api.execute('finance.bank_account_number.set', input(), { actor: { type: 'user', userId: owner.userId, aal: 'aal2', sessionId: owner.session, mfaAt: Math.floor(Date.now() / 1000) - 3600 }, orgId, idempotencyKey: randomUUID() }),
          ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED' });
          expect(((await numbers()).body as unknown[]).length).toBe(before.numbers);
          expect((await events()).length).toBe(before.events);
          expect(await dispatchAll()).toBe(0);
          expect((await notices()).length).toBe(before.notices);
          // Who may do it is unchanged: a member or a viewer is refused as before, with or without the second factor.
          expect((await setAs(member, input())).status).toBe(403);
          expect(await setAs(viewer, input())).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
        });

        it('records it with a fresh second factor and tells the owners who did it, with the number masked, and tells them once', async () => {
          const before = { events: (await events()).length, notices: (await notices()).length };
          const done = await setAs(owner, input());
          expect(done.status).toBe(200);
          const written = (await events()).slice(before.events);
          expect(written).toHaveLength(1);
          // The event names the record, the chart account and the last four digits: never the number.
          expect(written[0]).toMatchObject({ actor_id: owner.userId, payload: { numberId: done.body.id, bankAccount: '1121', last4: '1234', change: 'new' } });
          expect(JSON.stringify(written[0]?.payload)).not.toContain(DIGITS);
          expect(await dispatchAll()).toBe((await ownerIds()).length);
          const told = (await notices()).slice(before.notices);
          // The owners are told, the one who did it too (a sole owner has nobody else); no admin, no member, no viewer.
          expect(told.map((n) => n.user_id).sort()).toEqual(await ownerIds());
          expect(await ownerIds()).toContain(owner.userId);
          for (const n of told) expect(n.detail).toEqual({ bankAccount: '1121', last4: '1234', change: 'new', by: owner.userId });
          expect(JSON.stringify(told)).not.toContain(DIGITS);
          // The same number and bank again is a no-op: no new event, nothing more to tell.
          expect((await setAs(owner, input())).body.id).toBe(done.body.id);
          expect((await events()).length).toBe(before.events + 1);
          expect(await dispatchAll()).toBe(0);
        });

        it('asks for the second factor to clear the bank of a number too, and tells the owners that only the bank changed (#6732)', async () => {
          const NUM = '7770006789';
          expect((await setAs(owner, input(NUM, { bankCode: 'VCB' }))).status).toBe(200);
          await dispatchAll();
          // Without a fresh second factor the bank stays.
          expect(await setAs(owner, input(NUM, { bankCode: null }), false)).toMatchObject({ status: 403, body: { code: 'STEP_UP_REQUIRED' } });
          const bankOf = async () => ((await numbers()).body as Array<{ accountNumber: string; bankCode: string | null }>).find((n) => n.accountNumber === NUM)?.bankCode;
          expect(await bankOf()).toBe('VCB');
          // With it, the bank goes, one more event says `bank`, and the owners are told with the number masked.
          const before = { events: (await events()).length, notices: (await notices()).length };
          expect((await setAs(owner, input(NUM, { bankCode: null }))).status).toBe(200);
          expect(await bankOf()).toBeNull();
          expect((await events()).slice(before.events)).toMatchObject([{ payload: { last4: '6789', change: 'bank' } }]);
          expect(await dispatchAll()).toBe((await ownerIds()).length);
          const told = (await notices()).slice(before.notices);
          for (const n of told) expect(n.detail).toEqual({ bankAccount: '1121', last4: '6789', change: 'bank', by: owner.userId });
          expect(JSON.stringify(told)).not.toContain(NUM);
          // A member or a viewer is refused as before.
          expect((await setAs(member, input(NUM, { bankCode: null }))).status).toBe(403);
          expect(await setAs(viewer, input(NUM, { bankCode: null }))).toMatchObject({ status: 403, body: { code: 'FORBIDDEN' } });
        });

        it('tells the owners when only the bank of a number is replaced, and tells no admin, even the one who did it, and not a muted owner less', async () => {
          // The bank replaced on the same number: one more event, `change` bank.
          const before = { events: (await events()).length, notices: (await notices()).length };
          expect((await setAs(owner, input(DIGITS, { bankCode: 'VCB' }))).status).toBe(200);
          expect((await events()).slice(before.events)).toMatchObject([{ payload: { last4: '1234', change: 'bank' } }]);
          expect(await dispatchAll()).toBe((await ownerIds()).length);
          expect((await notices()).slice(before.notices)[0]?.detail).toMatchObject({ change: 'bank', last4: '1234', by: owner.userId });
          // An admin may record a number as before; the owners are told which member did it, and the admin is not a recipient.
          await admin((c) => c.query(`UPDATE ludy_kernel.tenant_member SET role = 'admin' WHERE org_id = $1 AND user_id = $2`, [orgId, member.userId]));
          try {
            // The owner turned the kind off: it is a security notice, so they are told all the same.
            await admin((c) => c.query(`INSERT INTO ludy_kernel.notification_mute (org_id, user_id, kind) VALUES ($1, $2, 'finance.bank_number_changed') ON CONFLICT DO NOTHING`, [orgId, owner.userId]));
            const mark = (await notices()).length;
            expect((await setAs(member, input('7770005678'))).status).toBe(200);
            expect(await dispatchAll()).toBe((await ownerIds()).length);
            const fresh = (await notices()).slice(mark);
            expect(fresh.map((n) => n.user_id).sort()).toEqual(await ownerIds());
            expect(fresh.map((n) => n.user_id)).not.toContain(member.userId);
            for (const n of fresh) expect(n.detail).toEqual({ bankAccount: '1121', last4: '5678', change: 'new', by: member.userId });
          } finally {
            await admin((c) => c.query(`DELETE FROM ludy_kernel.notification_mute WHERE org_id = $1 AND user_id = $2 AND kind = 'finance.bank_number_changed'`, [orgId, owner.userId]));
            await admin((c) => c.query(`UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2`, [orgId, member.userId]));
          }
          // No audit row holds a digit of it, as for every recorded number.
          const audits = await admin(async (c) => (await c.query<{ detail: unknown }>(`SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.bank_account_number.set'`, [orgId])).rows);
          expect(JSON.stringify(audits)).not.toContain('7770005678');
          expect(JSON.stringify(audits)).not.toContain(DIGITS);
        });
      });
    });

    it('is decided by users alone: the worker cannot import or skip a statement', async () => {
      const fileId = await stagedFile(rowsOf('WORKER'));
      await expect(worker.execute('finance.bank.statement_confirm', { fileId }, { actor: WORKER, orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(worker.execute('finance.bank.statement_reject', { fileId }, { actor: WORKER, orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(worker.execute('kernel.extraction.statement_state', { fileId, state: 'imported' }, { actor: WORKER, orgId })).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(await status(fileId)).toMatchObject({ status: 'staged' });
    });

    it('denies cross-entity statement_lines and statement_reject for an entity-scoped member (#8357)', async () => {
      const otherEntity = await rpc('legalEntities/create', await tokenFor(owner, { mfa: true }), { name: 'Chi nhánh khác sao kê', kind: 'company', taxCode: '0108357001', parentId: null });
      expect(otherEntity.status, JSON.stringify(otherEntity.body)).toBe(200);
      const otherEntityId = String(otherEntity.body.id);

      const scopedMember: Account = { subject: randomUUID(), email: `scoped-stmt-${randomUUID()}@bank.test`, session: randomUUID(), userId: '' };
      const me = await rpc('me/get', await tokenFor(scopedMember), undefined, null);
      expect(me.status).toBe(200);
      scopedMember.userId = String(me.body?.userId);
      const invite = await rpc('org/invite', await tokenFor(owner, { mfa: true }), { email: scopedMember.email, role: 'member', legalEntityIds: [otherEntityId] });
      expect(invite.status, JSON.stringify(invite.body)).toBe(200);
      expect((await rpc('invites/accept', await tokenFor(scopedMember), { token: String(invite.body?.acceptPath).split('#')[1] }, null)).status).toBe(200);

      // Default-entity extraction row is hidden by RLS from a member scoped only to otherEntityId.
      const fileId = await stagedFile(rowsOf('SCOPE'));
      expect(await rpc('bank/statementLines', await tokenFor(scopedMember), { fileId })).toMatchObject({ status: 409, body: { code: 'STATEMENT_NOT_STAGED' } });
      expect(await reject(fileId, scopedMember)).toMatchObject({ status: 409, body: { code: 'STATEMENT_NOT_STAGED' } });
      expect(await status(fileId)).toMatchObject({ status: 'staged' });

      // Even when the extraction row itself is visible to scopedMember (legal_entity_id = otherEntityId),
      // resolveLegalEntity(ctx, staged.summary.legalEntityId) denies cross-entity reads and rejections with 403.
      const scopeRows = rowsOf('SCOPE2');
      const outcome = await stage(scopeRows);
      if (outcome.outcome !== 'staged') throw new Error(`not staged: ${outcome.outcome}`);
      const visibleFileId = await ingestZip();
      await recordRead(visibleFileId, {
        status: 'done',
        statement: true,
        legalEntityId: otherEntityId,
        result: { kind: 'bank_statement', summary: outcome.summary, rows: scopeRows },
        summary: 'Sao kê chờ nhập',
      });
      expect(await rpc('bank/statementLines', await tokenFor(scopedMember), { fileId: visibleFileId })).toMatchObject({ status: 403, body: { code: 'LEGAL_ENTITY_NOT_ALLOWED' } });
      expect(await reject(visibleFileId, scopedMember)).toMatchObject({ status: 403, body: { code: 'LEGAL_ENTITY_NOT_ALLOWED' } });
      expect(await status(visibleFileId)).toMatchObject({ status: 'staged' });

      expect((await rpc('bank/statementLines', await tokenFor(member), { fileId })).status).toBe(200);
      expect((await reject(fileId, member)).status).toBe(200);
      expect(await status(fileId)).toMatchObject({ status: 'dismissed', statement: { state: 'rejected' } });
    });

    afterAll(async () => {
      if (!orgId || !connectionId) return;
      const mappedIds = (
        await admin(async (c) =>
          (await c.query<{ id: string }>('SELECT id FROM ludy_finance.bank_feed_account WHERE org_id = $1 AND channel_connection_id = $2', [orgId, connectionId])).rows,
        )
      ).map((r) => r.id);
      await cleanupFeedAccountsAndConnection(connectionId, mappedIds);
    });
  });

  // The SePay bank feed (ADR-0039, S2 of #5492): the org's own API token, tested once through the adapter and sealed; the worker lists and pulls.
  describe('the SePay bank feed', () => {
    const connect = async (who: Account, input: Record<string, unknown>, on: ReturnType<typeof createHttpApp> = sepayApp) => rpc('bankFeeds/connectSepay', await tokenFor(who), input, slug, on);
    const sepaySync = (connectionId: string) => runBankFeedSync({ runtime: worker, broker: vault, providers: { bank_sepay: sepayAdapter } }, { orgId, connectionId });
    const credentialRows = async () => Number((await admin(async (c) => (await c.query<{ n: string }>('SELECT count(*) AS n FROM ludy_kernel.credential WHERE org_id = $1', [orgId])).rows[0]?.n)));

    it('is offered only where the deployment turns it on, and only to owners and admins', async () => {
      const good = { apiToken: SEPAY_TOKEN };
      expect(await connect(owner, good, feedApp)).toMatchObject({ status: 404, body: { code: 'BANK_FEED_SEPAY_DISABLED' } });
      expect((await connect(member, good)).status).toBe(403);
      expect((await connect(viewer, good)).status).toBe(403);
      // Nothing was tested or sealed for any of them.
      expect(sepayCalls).toEqual([]);
    });

    it('refuses a token SePay does not accept, with a fixed sentence, and seals nothing', async () => {
      const before = await credentialRows();
      const wrong = await connect(owner, { apiToken: 'another-sepay-token-0123456789' });
      expect(wrong).toMatchObject({ status: 422, body: { code: 'BANK_FEED_SEPAY_CREDENTIALS' } });
      // A control character or a character outside printable ASCII is refused before any call.
      expect((await connect(owner, { apiToken: 'bad\u0000token' })).status).toBe(400);
      expect((await connect(owner, { apiToken: 'token-có-dấu' })).status).toBe(400);
      expect(JSON.stringify(wrong.body)).not.toContain('another-sepay-token');
      // A token SePay accepts that lists no active bank account has nothing to read: refused with its own code, nothing sealed (the connection is named by an account).
      const empty = await connect(owner, { apiToken: SEPAY_TOKEN_EMPTY });
      expect(empty).toMatchObject({ status: 422, body: { code: 'BANK_FEED_SEPAY_NO_ACCOUNT' } });
      expect(JSON.stringify(empty.body)).not.toContain(SEPAY_TOKEN_EMPTY);
      // The refused ones reached SePay once each (the wrong token never passes the fake's check), and the next test counts its own calls.
      expect(sepayCalls).toEqual(['accounts']);
      sepayCalls.length = 0;
      expect(await credentialRows()).toBe(before);
      expect(await admin(async (c) => (await c.query(`SELECT 1 FROM ludy_kernel.channel_connection WHERE org_id = $1 AND provider = 'bank_sepay'`, [orgId])).rows)).toEqual([]);
    });

    it('connects, then the worker lists the account, a mapped account is pulled once, and the token is stored only sealed', async () => {
      const connected = await connect(owner, { apiToken: SEPAY_TOKEN, webhookSecret: 'whsec-for-the-test', displayName: 'SePay BIDV' });
      expect(connected.status).toBe(200);
      const connectionId = String(connected.body.connectionId);
      expect(JSON.stringify(connected.body)).not.toContain(SEPAY_TOKEN);
      expect((await feed('connections', owner)).body).toContainEqual(expect.objectContaining({ id: connectionId, provider: 'bank_sepay', displayName: 'SePay BIDV', status: 'active' }));
      // The API made the one test call (the account list, which also names the connection), and nothing else.
      expect(sepayCalls).toEqual(['accounts']);

      expect(await sepaySync(connectionId)).toMatchObject({ accounts: 1, pages: 0 });
      expect((await feed('listed', owner, { connectionId })).body.map((a: { externalAccountId: string }) => a.externalAccountId)).toEqual([SEPAY_ACCOUNT]);
      const mapped = await feed('map', owner, { connectionId, externalAccountId: SEPAY_ACCOUNT, bankAccount: '1121.VCB', idempotencyKey: randomUUID() });
      expect(mapped.status).toBe(200);
      const first = await sepaySync(connectionId);
      expect(first.pages).toBeGreaterThanOrEqual(1);
      expect(first.stored).toBe(2);
      const lines = await admin(async (c) =>
        (await c.query<{ amount: string; reference: string }>(`SELECT amount::text AS amount, bank_ref AS reference FROM ludy_finance.bank_line WHERE org_id = $1 AND bank_ref LIKE 'SP26%' ORDER BY bank_ref`, [orgId])).rows,
      );
      expect(lines.map((l) => [l.reference, Number(l.amount)])).toEqual([['SP26000001', 2_500_000], ['SP26000002', -30_000]]);
      // Pulled again (the last days are read again), nothing is stored twice.
      expect((await sepaySync(connectionId)).stored).toBe(0);
      expect([...new Set(sepayCalls)].sort()).toEqual(['accounts', 'pull']);

      // The credential is sealed: no row of the org holds the token or the webhook secret in the clear, and no audit row mentions them.
      for (const secret of [SEPAY_TOKEN, 'whsec-for-the-test']) {
        expect(await admin(async (c) => (await c.query(`SELECT 1 FROM ludy_kernel.credential cr WHERE cr.org_id = $1 AND row_to_json(cr)::text LIKE $2`, [orgId, `%${secret}%`])).rows)).toEqual([]);
        expect(await admin(async (c) => (await c.query(`SELECT 1 FROM ludy_kernel.audit_event WHERE org_id = $1 AND detail::text LIKE $2`, [orgId, `%${secret}%`])).rows)).toEqual([]);
      }

      // A new token for the same accounts (a rotated one) is the same connection, keyed by the lowest active account id and by nothing of either token.
      const rotated = await connect(owner, { apiToken: SEPAY_TOKEN_ROTATED, webhookSecret: 'whsec-for-the-test' });
      expect(rotated.status).toBe(200);
      expect(rotated.body.connectionId).toBe(connectionId);
      const live = await admin(async (c) => (await c.query<{ id: string; external_account_id: string }>(`SELECT id, external_account_id FROM ludy_kernel.channel_connection WHERE org_id = $1 AND provider = 'bank_sepay' AND status <> 'revoked'`, [orgId])).rows);
      expect(live).toEqual([{ id: connectionId, external_account_id: `sepay-${SEPAY_ACCOUNT}` }]);
      for (const token of [SEPAY_TOKEN, SEPAY_TOKEN_ROTATED]) expect(live[0]?.external_account_id).not.toContain(token.slice(6, 22));
    });

    // The number of a SePay account is the one SePay reports, never the digits of its opaque id (#2183, #5492): a statement for it reaches the mapped bank account, the digits of the id reach nothing, and the
    // one-number-one-bank-account rule holds both when it is mapped and when a number is recorded.
    const WORKER_ACTOR = { type: 'system' as const, component: 'finance.bank_statement' };
    const stageNumber = (accountNumber: string) =>
      worker.query<StatementStageOutcome>(
        'finance.bank.statement_stage',
        { fileId: randomUUID(), filename: 'sao-ke.xlsx', accountNumber, rows: [row('01/09/2026', '2000000', '', '12000000', `FT-${randomUUID().slice(0, 8)}-1`)] },
        { actor: WORKER_ACTOR, orgId },
      );
    const storedNumbers = async (connectionId: string) =>
      admin(async (c) => (await c.query<{ account_number: string | null }>('SELECT account_number FROM ludy_finance.bank_feed_account WHERE org_id = $1 AND channel_connection_id = $2', [orgId, connectionId])).rows);

    it('maps a SePay account by the number SePay reports: a statement for it reaches the bank account, the digits of the opaque id reach nothing', async () => {
      const connected = await connect(owner, { apiToken: SEPAY_TOKEN_OPAQUE }, newSepayApp());
      expect(connected.status).toBe(200);
      const connectionId = String(connected.body.connectionId);
      expect(await sepaySync(connectionId)).toMatchObject({ accounts: 1 });
      expect((await feed('map', owner, { connectionId, externalAccountId: SEPAY_OPAQUE_ACCOUNT, bankAccount: '1121.VCB', idempotencyKey: randomUUID() })).status).toBe(200);
      // The mapping took the number from the listing.
      expect(await storedNumbers(connectionId)).toEqual([{ account_number: SEPAY_OPAQUE_NUMBER }]);
      expect(await stageNumber(SEPAY_OPAQUE_NUMBER)).toMatchObject({ outcome: 'staged', summary: { bankAccount: '1121.VCB' } });
      // The digits of the UUID id are not a number: a statement for them names no account of the books.
      expect(await stageNumber(SEPAY_OPAQUE_ID_DIGITS)).toEqual({ outcome: 'unmapped', accountNumber: SEPAY_OPAQUE_ID_DIGITS });
    });

    it('holds a SePay account to the one-number-one-bank-account rule: a number recorded on another bank account refuses the map, and a SePay number may not be recorded on another bank account', async () => {
      const connected = await connect(owner, { apiToken: SEPAY_TOKEN_OPAQUE }, newSepayApp());
      const connectionId = String(connected.body.connectionId);
      expect(await sepaySync(connectionId)).toMatchObject({ accounts: 1 });
      const setNumber = async (bankAccount: string, accountNumber: string) => rpc('bankAccountNumbers/set', await tokenFor(owner, { mfa: true }), { bankAccount, accountNumber, idempotencyKey: randomUUID() }, slug);
      // Mapped to 1121.VCB (the mapping of the test above may exist: a remap to the same bank account is the same answer), its number may not be recorded on 1121.
      const mapped = await feed('map', owner, { connectionId, externalAccountId: SEPAY_OPAQUE_ACCOUNT, bankAccount: '1121.VCB', idempotencyKey: randomUUID() });
      expect(mapped.status).toBe(200);
      expect(await setNumber('1121', SEPAY_OPAQUE_NUMBER)).toMatchObject({ status: 409, body: { code: 'BANK_ACCOUNT_NUMBER_TAKEN' } });
      // On the same bank account it is fine, and then another map is the one refused.
      expect((await setNumber('1121.VCB', SEPAY_OPAQUE_NUMBER)).status).toBe(200);
      expect((await feed('unmap', owner, { feedAccountId: mapped.body.feedAccountId, idempotencyKey: randomUUID() })).status).toBe(200);
      expect(await feed('map', owner, { connectionId, externalAccountId: SEPAY_OPAQUE_ACCOUNT, bankAccount: '1121', idempotencyKey: randomUUID() })).toMatchObject({ status: 409, body: { code: 'BANK_ACCOUNT_NUMBER_TAKEN' } });
      expect((await feed('map', owner, { connectionId, externalAccountId: SEPAY_OPAQUE_ACCOUNT, bankAccount: '1121.VCB', idempotencyKey: randomUUID() })).status).toBe(200);
    });

    it('leaves a SePay account that reported no number out of every number-based rule: no map check, no routing, no recording check, and the digits of its id are never read', async () => {
      const connected = await connect(owner, { apiToken: SEPAY_TOKEN_NONUM }, newSepayApp());
      const connectionId = String(connected.body.connectionId);
      expect(await sepaySync(connectionId)).toMatchObject({ accounts: 1 });
      // The digits of the id are recorded as the number of ANOTHER bank account: a map that read them would be refused (BANK_ACCOUNT_NUMBER_TAKEN); this one is not, because the rule does not run for it.
      const recorded = await rpc('bankAccountNumbers/set', await tokenFor(owner, { mfa: true }), { bankAccount: '1121', accountNumber: SEPAY_NONUM_ID_DIGITS, idempotencyKey: randomUUID() }, slug);
      expect(recorded.status).toBe(200);
      const mapped = await feed('map', owner, { connectionId, externalAccountId: SEPAY_NONUM_ACCOUNT, bankAccount: '1121.VCB', idempotencyKey: randomUUID() });
      expect(mapped.status).toBe(200);
      expect(await storedNumbers(connectionId)).toEqual([{ account_number: '' }]);
      // Routing: the statement for those digits reaches the bank account that records them (1121), not the mapped one, and is not ambiguous between them.
      expect(await stageNumber(SEPAY_NONUM_ID_DIGITS)).toMatchObject({ outcome: 'staged', summary: { bankAccount: '1121' } });
    });

    it('records a number on a bank account without clashing with a SePay mapping that has no number: the id of the mapping is never read', async () => {
      const connected = await connect(owner, { apiToken: SEPAY_TOKEN_NONUM }, newSepayApp());
      const connectionId = String(connected.body.connectionId);
      expect(await sepaySync(connectionId)).toMatchObject({ accounts: 1 });
      expect((await feed('map', owner, { connectionId, externalAccountId: SEPAY_NONUM_ACCOUNT, bankAccount: '1121.VCB', idempotencyKey: randomUUID() })).status).toBe(200);
      expect(await storedNumbers(connectionId)).toEqual([{ account_number: '' }]);
      // Whatever an earlier test recorded for the digits of the id is cleared first, so the recording below is a new one and reaches the clash check.
      const held = (await rpc('bankAccountNumbers/list', await tokenFor(owner), undefined, slug)).body as Array<{ id: string; accountNumber: string }>;
      for (const h of held.filter((n) => n.accountNumber === SEPAY_NONUM_ID_DIGITS)) expect((await rpc('bankAccountNumbers/clear', await tokenFor(owner), { id: h.id, idempotencyKey: randomUUID() }, slug)).status).toBe(200);
      // The digits of the id on bank account 1121, which is not the mapped 1121.VCB: no clash, because the mapping has no number.
      const recorded = await rpc('bankAccountNumbers/set', await tokenFor(owner, { mfa: true }), { bankAccount: '1121', accountNumber: SEPAY_NONUM_ID_DIGITS, idempotencyKey: randomUUID() }, slug);
      expect(recorded.status).toBe(200);
    });

    it('reads a SePay row written before the number column existed (NULL) as having no number: no map check, no recording check, no routing by the digits of the id', async () => {
      const connected = await connect(owner, { apiToken: SEPAY_TOKEN_OPAQUE }, newSepayApp());
      const connectionId = String(connected.body.connectionId);
      expect(await sepaySync(connectionId)).toMatchObject({ accounts: 1 });
      const mapped = await feed('map', owner, { connectionId, externalAccountId: SEPAY_OPAQUE_ACCOUNT, bankAccount: '1121.VCB', idempotencyKey: randomUUID() });
      expect(mapped.status).toBe(200);
      // The rows as an earlier deploy left them: no number on the listing, none on the mapping. (No sync after this: the next listing stores the number again.)
      await admin(async (c) => {
        await c.query('UPDATE ludy_finance.bank_feed_listed_account SET account_number = NULL WHERE org_id = $1 AND channel_connection_id = $2', [orgId, connectionId]);
        await c.query('UPDATE ludy_finance.bank_feed_account SET account_number = NULL WHERE org_id = $1 AND channel_connection_id = $2', [orgId, connectionId]);
      });
      expect(await storedNumbers(connectionId)).toEqual([{ account_number: null }]);
      // Recording the digits of the id on another bank account: the mapping (1121.VCB) is not said to hold them.
      const held = (await rpc('bankAccountNumbers/list', await tokenFor(owner), undefined, slug)).body as Array<{ id: string; accountNumber: string }>;
      for (const h of held.filter((n) => n.accountNumber === SEPAY_OPAQUE_ID_DIGITS)) expect((await rpc('bankAccountNumbers/clear', await tokenFor(owner), { id: h.id, idempotencyKey: randomUUID() }, slug)).status).toBe(200);
      const recorded = await rpc('bankAccountNumbers/set', await tokenFor(owner, { mfa: true }), { bankAccount: '1121', accountNumber: SEPAY_OPAQUE_ID_DIGITS, idempotencyKey: randomUUID() }, slug);
      expect(recorded.status).toBe(200);
      // Routing: the statement for those digits reaches the bank account that records them, and is not ambiguous with the mapping.
      expect(await stageNumber(SEPAY_OPAQUE_ID_DIGITS)).toMatchObject({ outcome: 'staged', summary: { bankAccount: '1121' } });
      // The map check: unmapped and mapped again, the recorded digits of the id (on 1121) do not refuse the map to 1121.VCB.
      expect((await feed('unmap', owner, { feedAccountId: mapped.body.feedAccountId, idempotencyKey: randomUUID() })).status).toBe(200);
      expect((await feed('map', owner, { connectionId, externalAccountId: SEPAY_OPAQUE_ACCOUNT, bankAccount: '1121.VCB', idempotencyKey: randomUUID() })).status).toBe(200);
    });

    it('seals the new token when a SePay connection is made again: the worker opens the latest token and webhook secret', async () => {
      const app = newSepayApp();
      const first = await connect(owner, { apiToken: SEPAY_TOKEN, webhookSecret: 'whsec-the-first-one' }, app);
      expect(first.status).toBe(200);
      const again = await connect(owner, { apiToken: SEPAY_TOKEN_ROTATED, webhookSecret: 'whsec-the-second-one' }, app);
      expect(again.status).toBe(200);
      expect(again.body.connectionId).toBe(first.body.connectionId);
      const sealed = await worker.query<{ keyId: string; envelope: string; provider: string; externalAccountId: string }>(
        'kernel.channel.credential',
        { connectionId: String(again.body.connectionId) },
        { actor: { type: 'system', component: 'finance.bank_feed' }, orgId },
      );
      const opened = JSON.parse(vault.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, { orgId, provider: sealed.provider, externalAccountId: sealed.externalAccountId })) as { apiToken: string; webhookSecret?: string };
      expect(opened).toEqual({ apiToken: SEPAY_TOKEN_ROTATED, webhookSecret: 'whsec-the-second-one' });
    });

    it('answers 503 and tests nothing when the server has no credential key', async () => {
      const before = sepayCalls.length;
      const keyless = newSepayApp({ id: 'none' } as unknown as typeof vault);
      expect(await connect(owner, { apiToken: SEPAY_TOKEN }, keyless)).toMatchObject({ status: 503, body: { code: 'BROKER_NOT_CONFIGURED' } });
      expect(sepayCalls.length).toBe(before);
    });

    it('limits how often an org may try a SePay token, and how often the whole deployment may, before any call to SePay', async () => {
      // The limits are token buckets that refill with time, so the test holds the clock still (connectClock): how fast this machine makes thirty connects cannot change an answer.
      let clock = 1_000_000;
      const connectClock = () => clock;
      // One org: five tries a minute, the sixth is refused and made no call.
      const app = newSepayApp(vault, connectClock);
      const before = sepayCalls.length;
      const answers = [];
      for (let i = 0; i < 6; i++) answers.push((await connect(owner, { apiToken: SEPAY_TOKEN }, app)).status);
      expect(answers).toEqual([200, 200, 200, 200, 200, 429]);
      expect(sepayCalls.length - before).toBe(5);
      expect(await connect(owner, { apiToken: SEPAY_TOKEN }, app)).toMatchObject({ status: 429, body: { code: 'RATE_LIMITED' } });

      // The deployment: thirty tries a minute across orgs. Six orgs spend them (five each); a seventh org, which has tried nothing, is refused.
      const wide = newSepayApp(vault, connectClock);
      // Each org has its own owner: one account may create only five orgs a day.
      type TestOrg = { who: Account; slug: string; orgId: string };
      const orgs: TestOrg[] = [];
      try {
        for (let i = 0; i < 7; i++) {
          const who: Account = { subject: randomUUID(), email: `owner-sepay-${randomUUID().slice(0, 8)}@bank.test`, session: randomUUID(), userId: '' };
          const me = await rpc('me/get', await tokenFor(who), undefined, null);
          expect(me.status).toBe(200);
          who.userId = String(me.body?.userId);
          const created = await rpc('org/create', await tokenFor(who), { name: `Công ty SePay ${i}`, idempotencyKey: randomUUID() }, null);
          expect(created.status).toBe(200);
          orgs.push({ who, slug: String(created.body?.slug), orgId: String(created.body?.orgId) });
        }
        const connectIn = async (org: TestOrg) => rpc('bankFeeds/connectSepay', await tokenFor(org.who), { apiToken: SEPAY_TOKEN }, org.slug, wide);
        const [first, ...rest] = orgs as [TestOrg, ...TestOrg[]];
        const callsBefore = sepayCalls.length;
        for (let i = 0; i < 5; i++) expect((await connectIn(first)).status, `${first.slug} try ${i + 1}`).toBe(200);
        // A refused org does not spend the deployment's tries: the first org tries three more times and is refused each time, so the other five still have all of theirs (25 of the 30 left).
        for (let i = 0; i < 3; i++) expect(await connectIn(first), `${first.slug} refused try ${i + 1}`).toMatchObject({ status: 429, body: { code: 'RATE_LIMITED' } });
        for (const org of rest.slice(0, 5)) for (let i = 0; i < 5; i++) expect((await connectIn(org)).status, `${org.slug} try ${i + 1}`).toBe(200);
        expect(sepayCalls.length - callsBefore).toBe(30);
        // The deployment's thirty are spent: the seventh org is refused, and no call was made.
        const seventh = rest[5] as TestOrg;
        for (let i = 0; i < 2; i++) expect(await connectIn(seventh), `deployment spent, try ${i + 1}`).toMatchObject({ status: 429, body: { code: 'RATE_LIMITED' } });
        expect(sepayCalls.length - callsBefore).toBe(30);
        // Time earns tries back (one every two seconds for the deployment): two seconds later one more goes through.
        clock += 2_000;
        expect((await connectIn(seventh)).status).toBe(200);
        expect(sepayCalls.length - callsBefore).toBe(31);
      } finally {
        const cleanupOrgIds = orgs.map((o) => o.orgId).filter(Boolean);
        if (cleanupOrgIds.length > 0) {
          await admin(async (c) => {
            await c.query(`UPDATE ludy_kernel.channel_connection SET status = 'revoked' WHERE org_id = ANY($1::uuid[]) AND status = 'active'`, [cleanupOrgIds]);
            await c.query(`UPDATE ludy_kernel.tenant SET status = 'closed' WHERE org_id = ANY($1::uuid[])`, [cleanupOrgIds]);
          });
        }
      }
    }, 120_000);

    afterAll(() => cleanupProviderConnections('bank_sepay'));
  });

  // The Tingee bank feed (ADR-0039, #2045 S2): the org's own Client ID and Secret Token, tested once through the adapter and sealed; the worker lists and pulls.
  describe('the Tingee bank feed', () => {
    const connect = async (who: Account, input: Record<string, unknown>, on: ReturnType<typeof createHttpApp> = tingeeApp, options: { mfa?: boolean } = { mfa: true }) =>
      rpc('bankFeeds/connectTingee', await tokenFor(who, options), input, slug, on);
    const tingeeSync = (connectionId: string) => runBankFeedSync({ runtime: worker, broker: vault, providers: { bank_tingee: tingeeAdapter } }, { orgId, connectionId });

    it('is offered only where the deployment turns it on, only to owners and admins, and requires fresh MFA (R3 step-up)', async () => {
      const good = { clientId: TINGEE_CLIENT, secretToken: TINGEE_SECRET };
      expect(await connect(owner, good, tingeeApp, { mfa: false })).toMatchObject({ status: 403, body: { code: 'STEP_UP_REQUIRED' } });
      expect(await connect(owner, good, feedApp)).toMatchObject({ status: 404, body: { code: 'BANK_FEED_TINGEE_DISABLED' } });
      expect((await connect(member, good)).status).toBe(403);
      expect((await connect(viewer, good)).status).toBe(403);
      // Nothing was tested or sealed for any of them.
      expect(tingeeCalls).toEqual([]);
    });

    it('refuses a credential Tingee does not accept, with a fixed sentence, and seals nothing', async () => {
      const before = Number((await admin(async (c) => (await c.query<{ n: string }>('SELECT count(*) AS n FROM ludy_kernel.credential WHERE org_id = $1', [orgId])).rows[0]?.n)));
      const wrongSecret = await connect(owner, { clientId: TINGEE_CLIENT, secretToken: 'another-secret-token-0123456789' });
      expect(wrongSecret).toMatchObject({ status: 422, body: { code: 'BANK_FEED_CREDENTIALS' } });
      expect(await connect(owner, { clientId: 'nobody-by-this-id', secretToken: TINGEE_SECRET })).toMatchObject({ status: 422, body: { code: 'BANK_FEED_CREDENTIALS' } });
      // A control character is refused before any call.
      expect((await connect(owner, { clientId: TINGEE_CLIENT, secretToken: 'a\u0000b' })).status).toBe(400);
      expect(JSON.stringify(wrongSecret.body)).not.toContain('another-secret-token');
      expect(Number((await admin(async (c) => (await c.query<{ n: string }>('SELECT count(*) AS n FROM ludy_kernel.credential WHERE org_id = $1', [orgId])).rows[0]?.n)))).toBe(before);
      expect(await admin(async (c) => (await c.query(`SELECT 1 FROM ludy_kernel.channel_connection WHERE org_id = $1 AND provider = 'bank_tingee'`, [orgId])).rows)).toEqual([]);
    });

    it('connects, then the worker lists the account, a mapped account is pulled once, and no secret is stored or shown in the clear', async () => {
      const connected = await connect(owner, { clientId: TINGEE_CLIENT, secretToken: TINGEE_SECRET, displayName: 'Tingee BIDV' });
      expect(connected.status).toBe(200);
      const connectionId = String(connected.body.connectionId);
      expect(JSON.stringify(connected.body)).not.toContain(TINGEE_SECRET);
      const connections = (await feed('connections', owner)).body;
      expect(connections).toContainEqual(expect.objectContaining({ id: connectionId, provider: 'bank_tingee', displayName: 'Tingee BIDV', status: 'active' }));
      // The API made the one test call, and nothing else.
      expect(tingeeCalls).toEqual(['check']);

      expect(await tingeeSync(connectionId)).toMatchObject({ accounts: 1, pages: 0 });
      expect((await feed('listed', owner, { connectionId })).body.map((a: { externalAccountId: string }) => a.externalAccountId)).toEqual([TINGEE_VA]);
      const mapped = await feed('map', owner, { connectionId, externalAccountId: TINGEE_VA, bankAccount: '1121.VCB', idempotencyKey: randomUUID() });
      expect(mapped.status).toBe(200);
      const first = await tingeeSync(connectionId);
      expect(first.pages).toBeGreaterThanOrEqual(1);
      expect(first.stored).toBe(2);
      const lines = await admin(async (c) =>
        (await c.query<{ amount: string; reference: string; description: string }>(`SELECT amount::text AS amount, bank_ref AS reference, description FROM ludy_finance.bank_line WHERE org_id = $1 AND bank_ref LIKE 'FT26%' ORDER BY bank_ref`, [orgId])).rows,
      );
      expect(lines.map((l) => [l.reference, Number(l.amount)])).toEqual([['FT26000001', 1_500_000], ['FT26000002', -250_000]]);
      // Pulled again (the last days are read again), nothing is stored twice.
      expect((await tingeeSync(connectionId)).stored).toBe(0);
      // #5314: the summary counts the conflict lines a page stores, with the new ones (they are stored too, flagged). Its own references (FX26...), so the FT26 lines above stay as they are; the pull is
      // a stand-in that makes no call the list below counts. In this test, not a test of its own: each connection of an org spends the credential tries the rate-limit test below counts.
      const syncPage = (transactions: Array<{ date: string; description: string; amount: string; balance: null; reference: string }>, cursor: string) =>
        runBankFeedSync({ runtime: worker, broker: vault, providers: { bank_tingee: { ...tingeeAdapter, pull: async () => ({ transactions, cursor, more: false }) } } }, { orgId, connectionId });
      const linesOfRef = async () =>
        Number((await admin(async (c) => (await c.query<{ n: string }>(`SELECT count(*) AS n FROM ludy_finance.bank_line WHERE org_id = $1 AND bank_account = '1121.VCB' AND bank_ref = 'FX26000001'`, [orgId])).rows[0]?.n)));
      const fx = { date: '2026-01-15', description: 'Thu tien hoa don cu', amount: '100000', balance: null, reference: 'FX26000001' } as const;
      expect(await syncPage([fx], '20990101000000')).toMatchObject({ pages: 1, stored: 1 });
      expect(await linesOfRef()).toBe(1);
      // One reference that came again with another amount (a conflict) and one new transaction: both are stored, and both are counted.
      expect(await syncPage([{ ...fx, amount: '100001' }, { ...fx, description: 'Khoan moi', amount: '777000', reference: 'FX26000777' }], '20990102000000')).toMatchObject({ pages: 1, stored: 2 });
      expect(await linesOfRef()).toBe(2);
      expect([...new Set(tingeeCalls)].sort()).toEqual(['accounts', 'check', 'pull']);

      // The credential is sealed: no row of the org holds the Secret Token, and no audit row mentions it.
      expect(
        await admin(async (c) => (await c.query(`SELECT 1 FROM ludy_kernel.credential cr WHERE cr.org_id = $1 AND row_to_json(cr)::text LIKE $2`, [orgId, `%${TINGEE_SECRET}%`])).rows),
      ).toEqual([]);
      expect(await admin(async (c) => (await c.query(`SELECT 1 FROM ludy_kernel.audit_event WHERE org_id = $1 AND detail::text LIKE $2`, [orgId, `%${TINGEE_SECRET}%`])).rows)).toEqual([]);
      expect((await rpc('channels/list', await tokenFor(owner), {}, slug, tingeeApp)).body.map((c: { id: string }) => c.id)).not.toContain(connectionId);
    });

    // #4244: a refused call or page is recorded as a closed kind on the account (or on every mapped account for a refusal of
    // the credential, the clock or the saved connection), the job still fails as it did, and the next good pull clears it.
    it('records why a pull stopped, still fails the job, and clears the reason after a good pull', async () => {
      const connected = await connect(owner, { clientId: TINGEE_CLIENT, secretToken: TINGEE_SECRET, displayName: 'Tingee lý do' });
      const connectionId = String(connected.body.connectionId);
      await tingeeSync(connectionId);
      const mapped = await feed('map', owner, { connectionId, externalAccountId: TINGEE_VA, bankAccount: '1121.VCB', idempotencyKey: randomUUID() });
      expect(mapped.status).toBe(200);
      const lastPull = async () => (await feed('accounts', owner)).body.find((a: { id: string }) => a.id === mapped.body.feedAccountId)?.lastPull;
      const failing = (over: Partial<BankFeedProvider>) => runBankFeedSync({ runtime: worker, broker: vault, providers: { bank_tingee: { ...tingeeAdapter, ...over } } }, { orgId, connectionId });
      const secretText = 'upstream said: 0123456789 secret detail';

      await expect(failing({ pull: async () => { throw new TingeeError('bad_page', secretText, null, 1); } })).rejects.toThrow();
      expect(await lastPull()).toMatchObject({ outcome: 'bad_page', item: 2 });
      await expect(failing({ pull: async () => { throw new TingeeError('clock', secretText, '98'); } })).rejects.toThrow();
      expect(await lastPull()).toMatchObject({ outcome: 'clock', item: null });
      await expect(failing({ pull: async () => { throw new Error(secretText); } })).rejects.toThrow();
      expect(await lastPull()).toMatchObject({ outcome: 'upstream' });
      // A page over the limit is recorded before it reaches the command.
      const many = Array.from({ length: 5001 }, (_, i) => ({ date: '2026-01-01', description: 'x', amount: '1', balance: null, reference: `R${i}` }));
      await expect(failing({ pull: async () => ({ transactions: many, cursor: '20260101000000', more: false }) })).rejects.toThrow();
      expect(await lastPull()).toMatchObject({ outcome: 'too_many_lines' });
      // A refusal of the listing concerns every mapped account of the connection.
      await expect(failing({ accounts: async () => { throw new TingeeError('credentials', secretText, '97'); } })).rejects.toThrow();
      expect(await lastPull()).toMatchObject({ outcome: 'credentials' });

      // Nothing the provider said, and no line, is kept: only the kind, a time and a position.
      expect(await admin(async (c) => (await c.query(`SELECT 1 FROM ludy_finance.bank_feed_account WHERE org_id = $1 AND row_to_json(bank_feed_account)::text LIKE $2`, [orgId, '%0123456789%'])).rows)).toEqual([]);
      expect(await admin(async (c) => (await c.query(`SELECT 1 FROM ludy_kernel.audit_event WHERE org_id = $1 AND detail::text LIKE $2`, [orgId, '%0123456789%'])).rows)).toEqual([]);

      // The next good pull clears it.
      await tingeeSync(connectionId);
      expect(await lastPull()).toMatchObject({ outcome: 'ok', item: null });
    });

    it('limits how often an org may try a credential, before any call to Tingee', async () => {
      const good = { clientId: TINGEE_CLIENT, secretToken: TINGEE_SECRET };
      const before = tingeeCalls.length;
      let refused: { status: number; body: any } | null = null;
      for (let i = 0; i < 12 && refused === null; i++) {
        const answer = await connect(owner, good);
        if (answer.status === 429) refused = answer;
      }
      expect(refused).toMatchObject({ status: 429, body: { code: 'RATE_LIMITED' } });
      // Each try that was let through made one call, the refused one none.
      const calls = tingeeCalls.slice(before);
      expect(calls.length).toBeGreaterThanOrEqual(1);
      expect(calls.length).toBeLessThanOrEqual(5);
      expect(calls.every((c) => c === 'check')).toBe(true);
    });

    afterAll(() => cleanupProviderConnections('bank_tingee'));
  });

  // #2086: disconnecting or expiring a bank feed connection removes its reached-account listings (which hold PII display
  // names and provider ids) while preserving mappings and imported bank lines.
  describe('pruning listed accounts of revoked or expired bank feed connections (#2086)', () => {
    const userActor = (who: Account) => ({ type: 'user' as const, userId: who.userId, aal: 'aal2' as const, sessionId: who.session, mfaAt: null });

    const createTestOrg = async (name: string) => {
      const testOwner: Account = { subject: randomUUID(), email: `owner-2086-${randomUUID().slice(0, 8)}@bank.test`, session: randomUUID(), userId: '' };
      const me = await rpc('me/get', await tokenFor(testOwner), undefined, null);
      expect(me.status).toBe(200);
      testOwner.userId = String(me.body?.userId);
      const created = await rpc('org/create', await tokenFor(testOwner), { name, idempotencyKey: randomUUID() }, null);
      expect(created.status).toBe(200);
      return { testOwner, testSlug: String(created.body?.slug), testOrgId: String(created.body?.orgId) };
    };

    const closeTestOrg = async (testOrgId: string) => {
      await admin(async (c) => {
        await c.query(`UPDATE ludy_kernel.channel_connection SET status = 'revoked' WHERE org_id = $1 AND status = 'active'`, [testOrgId]);
        await c.query(`UPDATE ludy_kernel.tenant SET status = 'closed' WHERE org_id = $1`, [testOrgId]);
      });
    };

    const listedCount = async (testOrgId: string, connectionId: string) =>
      Number(
        (
          await admin((c) =>
            c.query<{ n: string }>(`SELECT count(*) AS n FROM ludy_finance.bank_feed_listed_account WHERE org_id = $1 AND channel_connection_id = $2`, [
              testOrgId,
              connectionId,
            ]),
          )
        ).rows[0]?.n ?? 0,
      );

    const mappedRows = async (testOrgId: string, connectionId: string) =>
      (
        await admin((c) =>
          c.query<{ id: string; external_account_id: string; bank_account: string }>(
            `SELECT id, external_account_id, bank_account FROM ludy_finance.bank_feed_account WHERE org_id = $1 AND channel_connection_id = $2 ORDER BY id`,
            [testOrgId, connectionId],
          ),
        )
      ).rows;

    const bankLinesSnapshot = async (testOrgId: string) =>
      (
        await admin((c) =>
          c.query<{ id: string; bank_account: string; amount: string; bank_ref: string | null }>(
            `SELECT id, bank_account, amount::text, bank_ref FROM ludy_finance.bank_line WHERE org_id = $1 ORDER BY value_date, import_id, position, id`,
            [testOrgId],
          ),
        )
      ).rows;

    it('prunes listed accounts on channel disconnect while keeping mappings, bank lines, active connections, and non-bank channels clean', async () => {
      const { testOwner, testSlug, testOrgId } = await createTestOrg('Công ty Gỡ DS Ngắt #2086');
      try {
        const feedOn = async (path: string, who: Account, input?: unknown) => rpc(`bankFeeds/${path}`, await tokenFor(who), input, testSlug, feedApp);
        const cRevoked = String((await feedOn('connectSandbox', testOwner, { displayName: 'Ngân hàng sẽ ngắt' })).body.connectionId);
        const cActive = String((await feedOn('connectSandbox', testOwner, { displayName: 'Ngân hàng còn chạy' })).body.connectionId);

        expect((await sync(cRevoked, testOrgId)).accounts).toBe(2);
        expect((await sync(cActive, testOrgId)).accounts).toBe(2);
        expect((await feedOn('map', testOwner, { connectionId: cRevoked, externalAccountId: 'SBX-001', bankAccount: '1121', idempotencyKey: randomUUID() })).status).toBe(200);
        expect((await sync(cRevoked, testOrgId)).stored).toBeGreaterThan(0);

        expect(await listedCount(testOrgId, cRevoked)).toBe(2);
        expect(await listedCount(testOrgId, cActive)).toBe(2);
        const mappingsBefore = await mappedRows(testOrgId, cRevoked);
        const linesBefore = await bankLinesSnapshot(testOrgId);
        expect(mappingsBefore).toHaveLength(1);
        expect(linesBefore.length).toBeGreaterThan(0);

        const nonBankId = randomUUID();
        await admin((c) =>
          c.query(
            `INSERT INTO ludy_kernel.channel_connection (id, org_id, provider, external_account_id, display_name, status, connected_by, chat_state)
             VALUES ($1, $2, 'telegram', $3, 'Telegram kênh thường', 'active', $4, 'off')`,
            [nonBankId, testOrgId, `tg-${nonBankId.slice(0, 8)}`, testOwner.userId],
          ),
        );
        expect(await rpc('channels/disconnect', await tokenFor(testOwner), { connectionId: nonBankId, idempotencyKey: randomUUID() }, testSlug, feedApp)).toMatchObject({
          status: 200,
          body: { connectionId: nonBankId, status: 'revoked' },
        });
        expect(
          (
            await admin((c) =>
              c.query(`SELECT 1 FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.bank_feed.prune_listed'`, [testOrgId]),
            )
          ).rows,
        ).toEqual([]);

        const disconnected = await rpc('channels/disconnect', await tokenFor(testOwner), { connectionId: cRevoked, idempotencyKey: randomUUID() }, testSlug, feedApp);
        expect(disconnected).toMatchObject({ status: 200, body: { connectionId: cRevoked, status: 'revoked' } });

        expect(await listedCount(testOrgId, cRevoked)).toBe(0);
        expect((await feedOn('listed', testOwner, { connectionId: cRevoked })).body).toEqual([]);
        expect(await listedCount(testOrgId, cActive)).toBe(2);
        expect(await mappedRows(testOrgId, cRevoked)).toEqual(mappingsBefore);
        expect(await bankLinesSnapshot(testOrgId)).toEqual(linesBefore);
        expect((await feedOn('connections', testOwner)).body.map((c: { id: string }) => c.id)).toContain(cRevoked);

        // Inline disconnect pruning already removed the listed rows, so the worker prune helper skips without writing a redundant audit row.
        expect(await pruneBankFeedListings({ runtime: worker }, { orgId: testOrgId, connectionId: cRevoked })).toEqual({ removed: 0, skipped: false });
        const inlinePruneAudits = (
          await admin((c) =>
            c.query<{ actor_type: string; target_type: string | null; target_id: string | null; outcome: string; detail: Record<string, unknown> }>(
              `SELECT actor_type, target_type, target_id, outcome, detail FROM ludy_kernel.audit_event
               WHERE org_id = $1 AND command = 'finance.bank_feed.prune_listed' AND (target_id = $2 OR detail ->> 'connectionId' = $3)`,
              [testOrgId, cRevoked, cRevoked],
            ),
          )
        ).rows;
        expect(inlinePruneAudits).toEqual([
          {
            actor_type: 'user',
            target_type: 'kernel.channel_connection',
            target_id: cRevoked,
            outcome: 'ok',
            detail: expect.objectContaining({ connectionId: cRevoked, provider: 'bank_sandbox', status: 'revoked', removed: 2 }),
          },
        ]);
      } finally {
        await closeTestOrg(testOrgId);
      }
    });

    it('prunes listed accounts when runBankFeedSync expires a connection or hits an inactive one while preserving mappings and bank lines', async () => {
      const tempAdmin: Account = { subject: randomUUID(), email: `admin-2086-${randomUUID().slice(0, 8)}@bank.test`, session: randomUUID(), userId: '' };
      const me = await rpc('me/get', await tokenFor(tempAdmin), undefined, null);
      expect(me.status).toBe(200);
      tempAdmin.userId = String(me.body?.userId);

      const { testOwner, testSlug, testOrgId } = await createTestOrg('Công ty Hết Hạn #2086');
      try {
        const invite = await rpc('org/invite', await tokenFor(testOwner, { mfa: true }), { email: tempAdmin.email, role: 'admin' }, testSlug);
        expect(invite.status).toBe(200);
        expect((await rpc('invites/accept', await tokenFor(tempAdmin), { token: String(invite.body?.acceptPath).split('#')[1] }, null)).status).toBe(200);

        const feedOn = async (path: string, who: Account, input?: unknown) => rpc(`bankFeeds/${path}`, await tokenFor(who), input, testSlug, feedApp);
        const cExp = String((await feedOn('connectSandbox', tempAdmin, { displayName: 'Ngân hàng sẽ hết hạn' })).body.connectionId);
        expect((await sync(cExp, testOrgId)).accounts).toBe(2);
        expect((await feedOn('map', tempAdmin, { connectionId: cExp, externalAccountId: 'SBX-001', bankAccount: '1121', idempotencyKey: randomUUID() })).status).toBe(200);
        expect((await sync(cExp, testOrgId)).stored).toBeGreaterThan(0);

        expect(await listedCount(testOrgId, cExp)).toBe(2);
        const mappingsBefore = await mappedRows(testOrgId, cExp);
        const linesBefore = await bankLinesSnapshot(testOrgId);
        expect(mappingsBefore).toHaveLength(1);
        expect(linesBefore.length).toBeGreaterThan(0);

        await admin((c) => c.query(`UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2`, [testOrgId, tempAdmin.userId]));

        expect(await sync(cExp, testOrgId)).toEqual({ accounts: 0, pages: 0, stored: 0 });
        const statusRow = (await admin((c) => c.query<{ status: string; status_reason: string }>(`SELECT status, status_reason FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2`, [testOrgId, cExp]))).rows[0];
        expect(statusRow).toEqual({ status: 'expired', status_reason: 'owner_left' });
        expect(await listedCount(testOrgId, cExp)).toBe(0);
        expect(await mappedRows(testOrgId, cExp)).toEqual(mappingsBefore);
        expect(await bankLinesSnapshot(testOrgId)).toEqual(linesBefore);

        // CHANNEL_NOT_ACTIVE: any residual listed row on an already expired connection is also pruned by runBankFeedSync.
        await admin((c) =>
          c.query(
            `INSERT INTO ludy_finance.bank_feed_listed_account (org_id, channel_connection_id, external_account_id, display_name)
             VALUES ($1, $2, 'SBX-STALE', 'Tài khoản tồn dư')`,
            [testOrgId, cExp],
          ),
        );
        expect(await listedCount(testOrgId, cExp)).toBe(1);
        expect(await sync(cExp, testOrgId)).toEqual({ accounts: 0, pages: 0, stored: 0 });
        expect(await listedCount(testOrgId, cExp)).toBe(0);
        expect(await mappedRows(testOrgId, cExp)).toEqual(mappingsBefore);
        expect(await bankLinesSnapshot(testOrgId)).toEqual(linesBefore);
      } finally {
        await closeTestOrg(testOrgId);
      }
    });

    it('enforces manager role, cross-org isolation, active safety, and apps_off skip for bank_feed.prune_listed', async () => {
      const { testOwner, testSlug, testOrgId } = await createTestOrg('Công ty Quyền Prune #2086');
      try {
        for (const [who, role] of [
          [member, 'member'],
          [viewer, 'viewer'],
        ] as const) {
          const invite = await rpc('org/invite', await tokenFor(testOwner, { mfa: true }), { email: who.email, role }, testSlug);
          expect(invite.status).toBe(200);
          expect((await rpc('invites/accept', await tokenFor(who), { token: String(invite.body?.acceptPath).split('#')[1] }, null)).status).toBe(200);
        }

        const feedOn = async (path: string, who: Account, input?: unknown) => rpc(`bankFeeds/${path}`, await tokenFor(who), input, testSlug, feedApp);
        const cAct = String((await feedOn('connectSandbox', testOwner, { displayName: 'Còn hoạt động' })).body.connectionId);
        const cRev = String((await feedOn('connectSandbox', testOwner, { displayName: 'Đã thu hồi' })).body.connectionId);
        expect((await sync(cAct, testOrgId)).accounts).toBe(2);
        expect((await sync(cRev, testOrgId)).accounts).toBe(2);

        // Active connections are never pruned even when invoked directly.
        expect(await api.execute<{ removed: number }>('finance.bank_feed.prune_listed', { connectionId: cAct }, { actor: userActor(testOwner), orgId: testOrgId })).toEqual({ removed: 0 });
        expect(await listedCount(testOrgId, cAct)).toBe(2);

        // Mark cRev revoked directly so its listed rows remain until prune_listed runs.
        await admin((c) => c.query(`UPDATE ludy_kernel.channel_connection SET status = 'revoked' WHERE org_id = $1 AND id = $2`, [testOrgId, cRev]));

        for (const nonManager of [member, viewer]) {
          await expect(
            api.execute('finance.bank_feed.prune_listed', { connectionId: cRev }, { actor: userActor(nonManager), orgId: testOrgId }),
          ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
        }
        expect(await listedCount(testOrgId, cRev)).toBe(2);

        const { testOwner: otherOwner, testOrgId: otherOrgId } = await createTestOrg('Công ty Khác Prune #2086');
        try {
          expect(await api.execute<{ removed: number }>('finance.bank_feed.prune_listed', { connectionId: cRev }, { actor: userActor(otherOwner), orgId: otherOrgId })).toEqual({ removed: 0 });
          expect(await worker.execute<{ removed: number }>('finance.bank_feed.prune_listed', { connectionId: cRev }, { actor: SYSTEM, orgId: otherOrgId })).toEqual({ removed: 0 });
        } finally {
          await closeTestOrg(otherOrgId);
        }
        expect(await listedCount(testOrgId, cRev)).toBe(2);

        expect(await api.execute<{ removed: number }>('finance.bank_feed.prune_listed', { connectionId: cRev.toUpperCase() }, { actor: userActor(testOwner), orgId: testOrgId })).toEqual({ removed: 2 });
        expect(await listedCount(testOrgId, cRev)).toBe(0);
        expect(await listedCount(testOrgId, cAct)).toBe(2);
        expect(
          (
            await admin((c) =>
              c.query<{ target_type: string | null; target_id: string | null; detail: Record<string, unknown> }>(
                `SELECT target_type, target_id, detail FROM ludy_kernel.audit_event
                 WHERE org_id = $1 AND command = 'finance.bank_feed.prune_listed' AND outcome = 'ok' AND target_id = $2`,
                [testOrgId, cRev],
              ),
            )
          ).rows,
        ).toEqual([
          {
            target_type: 'kernel.channel_connection',
            target_id: cRev,
            detail: expect.objectContaining({ connectionId: cRev, removed: 2 }),
          },
        ]);
      } finally {
        await closeTestOrg(testOrgId);
      }

      // When finance is switched off for an org, pruneBankFeedListings skips cleanly and channels/disconnect stays 200.
      const { testOwner: offWorkerOwner, testOrgId: offWorkerOrgId } = await createTestOrg('Công ty Tắt Tài chính Worker #2086');
      const { testOwner: offRpcOwner, testSlug: offRpcSlug, testOrgId: offRpcOrgId } = await createTestOrg('Công ty Tắt Tài chính RPC #2086');
      try {
        const cOffWorker = randomUUID();
        const cOffRpc = randomUUID();
        await admin(async (c) => {
          await c.query(
            `INSERT INTO ludy_kernel.channel_connection (id, org_id, provider, external_account_id, display_name, status, connected_by)
             VALUES ($1, $2, 'bank_sandbox', $3, 'Ngắt khi tắt app (worker)', 'revoked', $4)`,
            [cOffWorker, offWorkerOrgId, `sbx-off-w-${cOffWorker.slice(0, 8)}`, offWorkerOwner.userId],
          );
          await c.query(
            `INSERT INTO ludy_finance.bank_feed_listed_account (org_id, channel_connection_id, external_account_id, display_name)
             VALUES ($1, $2, 'SBX-OFF-1', 'Tài khoản khi tắt app')`,
            [offWorkerOrgId, cOffWorker],
          );
          await c.query(
            `INSERT INTO ludy_kernel.channel_connection (id, org_id, provider, external_account_id, display_name, status, connected_by)
             VALUES ($1, $2, 'bank_sandbox', $3, 'Ngắt khi tắt app (rpc)', 'active', $4)`,
            [cOffRpc, offRpcOrgId, `sbx-off-r-${cOffRpc.slice(0, 8)}`, offRpcOwner.userId],
          );
          await c.query(
            `INSERT INTO ludy_finance.bank_feed_listed_account (org_id, channel_connection_id, external_account_id, display_name)
             VALUES ($1, $2, 'SBX-OFF-2', 'Tài khoản khi tắt app RPC')`,
            [offRpcOrgId, cOffRpc],
          );
          await c.query('SET session_replication_role = replica');
          await c.query(`UPDATE ludy_kernel.tenant SET apps_off = ARRAY['finance']::text[] WHERE org_id = ANY($1::uuid[])`, [[offWorkerOrgId, offRpcOrgId]]);
          await c.query('SET session_replication_role = DEFAULT');
        });

        expect(await pruneBankFeedListings({ runtime: worker }, { orgId: offWorkerOrgId, connectionId: cOffWorker })).toEqual({ removed: 0, skipped: true });
        expect(await listedCount(offWorkerOrgId, cOffWorker)).toBe(1);

        expect(await rpc('channels/disconnect', await tokenFor(offRpcOwner), { connectionId: cOffRpc, idempotencyKey: randomUUID() }, offRpcSlug, feedApp)).toMatchObject({
          status: 200,
          body: { connectionId: cOffRpc, status: 'revoked' },
        });
      } finally {
        await closeTestOrg(offWorkerOrgId);
        await closeTestOrg(offRpcOrgId);
      }
    });

    it('queues and executes finance.bank_feed.prune_listed via startWorker when kernel.channel.disconnected is emitted while keeping bank_line rows intact', async () => {
      const { testOwner, testSlug, testOrgId } = await createTestOrg('Công ty Worker Prune #2086');
      const workerTestUrl = new URL(adminUrl);
      workerTestUrl.username = 'ludy_worker';
      workerTestUrl.password = 'test-worker-pw';
      const workerTestPool = createPool({ connectionString: workerTestUrl.toString(), max: 4 });
      workerPools.push(workerTestPool);
      let stop: (() => Promise<void>) | undefined;
      try {
        const feedOn = async (path: string, who: Account, input?: unknown) => rpc(`bankFeeds/${path}`, await tokenFor(who), input, testSlug, feedApp);
        const cDisconnected = String((await feedOn('connectSandbox', testOwner, { displayName: 'Ngân hàng worker gỡ' })).body.connectionId);
        const cActive = String((await feedOn('connectSandbox', testOwner, { displayName: 'Ngân hàng worker giữ' })).body.connectionId);

        expect((await sync(cDisconnected, testOrgId)).accounts).toBe(2);
        expect((await sync(cActive, testOrgId)).accounts).toBe(2);
        expect((await feedOn('map', testOwner, { connectionId: cDisconnected, externalAccountId: 'SBX-001', bankAccount: '1121', idempotencyKey: randomUUID() })).status).toBe(200);
        expect((await sync(cDisconnected, testOrgId)).stored).toBeGreaterThan(0);

        expect(await listedCount(testOrgId, cDisconnected)).toBe(2);
        expect(await listedCount(testOrgId, cActive)).toBe(2);
        const mappingsBefore = await mappedRows(testOrgId, cDisconnected);
        const linesBefore = await bankLinesSnapshot(testOrgId);
        expect(mappingsBefore).toHaveLength(1);
        expect(linesBefore.length).toBeGreaterThan(0);

        // Clear earlier tests' outbox_pending rows (such as file ingests whose blobs are not in MemoryStore)
        // so startWorker relays only this test's disconnect lifecycle cleanly.
        await admin((c) => c.query('DELETE FROM ludy_kernel.outbox_pending'));

        const workerTestDb = createDb(workerTestPool);
        const workerTestRuntime = new Runtime(workerTestDb, { manifests: TEST_MANIFESTS }).register({
          commands: [...kernelCommands, ...financeCommands],
          queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
        });
        stop = await startWorker({
          connectionString: workerTestUrl.toString(),
          workerDb: workerTestDb,
          runtime: workerTestRuntime,
          store: new MemoryStore(),
          extractor: null,
          extract: { concurrency: 1 } as ExtractClient,
          inboundDomain: null,
          instance: 'finance-bank-prune-worker',
        });

        // Execute kernel.channel.disconnect directly (bypassing RPC's synchronous pruneBankFeedListedBestEffort) so
        // the asynchronous kernel.channel.disconnected -> outbox relay -> QUEUES.notify -> pruneBankFeedListings path runs.
        await api.execute(
          'kernel.channel.disconnect',
          { connectionId: cDisconnected },
          {
            actor: { type: 'user', userId: testOwner.userId, aal: 'aal2', sessionId: testOwner.session, mfaAt: Math.floor(Date.now() / 1000) },
            orgId: testOrgId,
            idempotencyKey: randomUUID(),
          },
        );
        expect(
          (await admin((c) => c.query<{ status: string }>('SELECT status FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2', [testOrgId, cDisconnected]))).rows[0]?.status,
        ).toBe('revoked');

        const until = async (check: () => Promise<boolean>, label: string, timeoutMs = 25_000) => {
          const deadline = Date.now() + timeoutMs;
          while (!(await check())) {
            if (Date.now() > deadline) throw new Error(`timed out waiting for: ${label}`);
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        };

        await until(async () => {
          const jobs = (
            await admin((c) =>
              c.query<{ state: string }>(
                `SELECT state FROM ${JOB_SCHEMA}.job WHERE name = $1 AND data ->> 'orgId' = $2 AND data ->> 'bankFeedConnectionId' = $3`,
                [QUEUES.notify, testOrgId, cDisconnected],
              ),
            )
          ).rows;
          return jobs.length === 1 && jobs[0]?.state === 'completed' && (await listedCount(testOrgId, cDisconnected)) === 0;
        }, 'worker QUEUES.notify prune_listed job to complete');

        expect(await listedCount(testOrgId, cDisconnected)).toBe(0);
        expect((await feedOn('listed', testOwner, { connectionId: cDisconnected })).body).toEqual([]);
        expect(await listedCount(testOrgId, cActive)).toBe(2);
        expect(await mappedRows(testOrgId, cDisconnected)).toEqual(mappingsBefore);
        expect(await bankLinesSnapshot(testOrgId)).toEqual(linesBefore);
        const readableLines = await rpc('bank/lines', await tokenFor(testOwner), { bankAccount: '1121', period: '2026-11' }, testSlug, feedApp);
        expect(readableLines.status).toBe(200);
        expect(readableLines.body.lines).toHaveLength(linesBefore.length);

        const pruneAudits = (
          await admin((c) =>
            c.query<{ actor_type: string; target_type: string | null; target_id: string | null; outcome: string; detail: Record<string, unknown> }>(
              `SELECT actor_type, target_type, target_id, outcome, detail FROM ludy_kernel.audit_event
               WHERE org_id = $1 AND command = 'finance.bank_feed.prune_listed' AND (target_id = $2 OR detail ->> 'connectionId' = $3)`,
              [testOrgId, cDisconnected, cDisconnected],
            ),
          )
        ).rows;
        expect(pruneAudits).toEqual([
          {
            actor_type: 'system',
            target_type: 'kernel.channel_connection',
            target_id: cDisconnected,
            outcome: 'ok',
            detail: expect.objectContaining({ connectionId: cDisconnected, provider: 'bank_sandbox', status: 'revoked', removed: 2 }),
          },
        ]);

        // A repeat worker prune after rows are cleared skips executing finance.bank_feed.prune_listed and inserts no new audit row.
        expect(await pruneBankFeedListings({ runtime: workerTestRuntime }, { orgId: testOrgId, connectionId: cDisconnected })).toEqual({
          removed: 0,
          skipped: false,
        });
        const pruneAuditsAfterRepeat = (
          await admin((c) =>
            c.query(
              `SELECT 1 FROM ludy_kernel.audit_event
               WHERE org_id = $1 AND command = 'finance.bank_feed.prune_listed' AND (target_id = $2 OR detail ->> 'connectionId' = $3)`,
              [testOrgId, cDisconnected, cDisconnected],
            ),
          )
        ).rows;
        expect(pruneAuditsAfterRepeat).toHaveLength(1);
      } finally {
        try {
          if (stop) await stop();
        } finally {
          await closeTestOrg(testOrgId);
        }
      }
    }, 60_000);

    it('grants EXECUTE on ludy_finance.bank_feed_listed_stale_due only to ludy_worker and filters/paginates stale bank-feed listings cleanly', async () => {
      const rolePrivs = (
        await admin((c) =>
          c.query<{ role: string; ok: boolean }>(
            `SELECT r AS role,
                    pg_catalog.has_function_privilege(r, 'ludy_finance.bank_feed_listed_stale_due(uuid, uuid, integer)', 'EXECUTE') AS ok
             FROM unnest(ARRAY['ludy_worker', 'ludy_app', 'ludy_tenant', 'ludy_definer_tenant', 'public']) AS r`,
          ),
        )
      ).rows;
      expect(rolePrivs).toEqual([
        { role: 'ludy_worker', ok: true },
        { role: 'ludy_app', ok: false },
        { role: 'ludy_tenant', ok: false },
        { role: 'ludy_definer_tenant', ok: false },
        { role: 'public', ok: false },
      ]);
      const nonSuperCallers = (
        await admin((c) =>
          c.query<{ role: string }>(
            `SELECT r.rolname AS role FROM pg_catalog.pg_roles r
             WHERE NOT r.rolsuper
               AND pg_catalog.has_function_privilege(r.oid, 'ludy_finance.bank_feed_listed_stale_due(uuid, uuid, integer)', 'EXECUTE')`,
          ),
        )
      ).rows;
      expect(nonSuperCallers.map((r) => r.role)).toEqual(['ludy_worker']);

      const activeOrg1 = await createTestOrg('Công ty Stale Due 1 #5364');
      const activeOrg2 = await createTestOrg('Công ty Stale Due 2 #5364');
      const closedOrg = await createTestOrg('Công ty Đóng Stale Due #5364');
      const appsOffOrg = await createTestOrg('Công ty Tắt App Stale Due #5364');
      try {
        const insertConnection = async (targetOrgId: string, connectedBy: string, provider: string, status: string, withListed: boolean) => {
          const id = randomUUID();
          await admin(async (c) => {
            await c.query(
              `INSERT INTO ludy_kernel.channel_connection (id, org_id, provider, external_account_id, display_name, status, connected_by)
               VALUES ($1, $2, $3, $4, 'Stale sweep probe', $5, $6)`,
              [id, targetOrgId, provider, `probe-${id.slice(0, 8)}`, status, connectedBy],
            );
            if (withListed) {
              await c.query(
                `INSERT INTO ludy_finance.bank_feed_listed_account (org_id, channel_connection_id, external_account_id, display_name)
                 VALUES ($1, $2, 'SBX-PROBE', 'Tài khoản probe')`,
                [targetOrgId, id],
              );
            }
          });
          return id;
        };

        const cRevokedWithListed = await insertConnection(activeOrg1.testOrgId, activeOrg1.testOwner.userId, 'bank_sandbox', 'revoked', true);
        const cExpiredWithListed = await insertConnection(activeOrg1.testOrgId, activeOrg1.testOwner.userId, 'bank_tingee', 'expired', true);
        const cRevokedNoListed = await insertConnection(activeOrg1.testOrgId, activeOrg1.testOwner.userId, 'bank_sandbox', 'revoked', false);
        const cActiveWithListed = await insertConnection(activeOrg1.testOrgId, activeOrg1.testOwner.userId, 'bank_sandbox', 'active', true);
        const cNonBankWithListed = await insertConnection(activeOrg1.testOrgId, activeOrg1.testOwner.userId, 'telegram', 'revoked', true);
        const cOrg2ExpiredWithListed = await insertConnection(activeOrg2.testOrgId, activeOrg2.testOwner.userId, 'bank_sepay', 'expired', true);
        const cClosedOrg = await insertConnection(closedOrg.testOrgId, closedOrg.testOwner.userId, 'bank_sandbox', 'revoked', true);
        const cAppsOffOrg = await insertConnection(appsOffOrg.testOrgId, appsOffOrg.testOwner.userId, 'bank_sandbox', 'revoked', true);

        await admin(async (c) => {
          await c.query(`UPDATE ludy_kernel.tenant SET status = 'closed' WHERE org_id = $1`, [closedOrg.testOrgId]);
          await c.query('SET session_replication_role = replica');
          await c.query(`UPDATE ludy_kernel.tenant SET apps_off = ARRAY['finance']::text[] WHERE org_id = $1`, [appsOffOrg.testOrgId]);
          await c.query('SET session_replication_role = DEFAULT');
        });

        const compareUuid = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
        const comparePair = (a: { orgId: string; connectionId: string }, b: { orgId: string; connectionId: string }) =>
          compareUuid(a.orgId, b.orgId) || compareUuid(a.connectionId, b.connectionId);

        const suiteOrgs = new Set([activeOrg1.testOrgId, activeOrg2.testOrgId, closedOrg.testOrgId, appsOffOrg.testOrgId]);
        const seenRows: Array<{ orgId: string; connectionId: string }> = [];
        let after: { orgId: string; connectionId: string } | null = null;
        for (let guard = 0; guard < 500; guard++) {
          const page = await bankFeedListedStaleDue(workerDb, after, 1);
          const row = page[0];
          if (!row) break;
          expect(page).toHaveLength(1);
          if (after) expect(comparePair(row, after)).toBeGreaterThan(0);
          after = row;
          if (suiteOrgs.has(row.orgId)) seenRows.push(row);
        }

        const expected = [
          { orgId: activeOrg1.testOrgId, connectionId: cRevokedWithListed },
          { orgId: activeOrg1.testOrgId, connectionId: cExpiredWithListed },
          { orgId: activeOrg2.testOrgId, connectionId: cOrg2ExpiredWithListed },
        ].sort(comparePair);
        expect(seenRows).toEqual(expected);

        const seenIds = new Set(seenRows.map((r) => r.connectionId));
        for (const excluded of [cRevokedNoListed, cActiveWithListed, cNonBankWithListed, cClosedOrg, cAppsOffOrg]) {
          expect(seenIds.has(excluded)).toBe(false);
        }
      } finally {
        await closeTestOrg(activeOrg1.testOrgId);
        await closeTestOrg(activeOrg2.testOrgId);
        await closeTestOrg(closedOrg.testOrgId);
        await closeTestOrg(appsOffOrg.testOrgId);
      }
    });

    it('sweeps stale bank_feed_listed_account rows across pages for revoked and expired connections while keeping mappings, bank_line rows, and active connections intact', async () => {
      const orgA = await createTestOrg('Công ty Sweep Stale A #5364');
      const orgB = await createTestOrg('Công ty Sweep Stale B #5364');
      try {
        const feedA = async (path: string, input?: unknown) => rpc(`bankFeeds/${path}`, await tokenFor(orgA.testOwner), input, orgA.testSlug, feedApp);
        const feedB = async (path: string, input?: unknown) => rpc(`bankFeeds/${path}`, await tokenFor(orgB.testOwner), input, orgB.testSlug, feedApp);

        const cRevoked = String((await feedA('connectSandbox', { displayName: 'Sweep revoked' })).body.connectionId);
        const cExpired = String((await feedA('connectSandbox', { displayName: 'Sweep expired' })).body.connectionId);
        const cActive = String((await feedA('connectSandbox', { displayName: 'Sweep active' })).body.connectionId);
        const cOrgBExpired = String((await feedB('connectSandbox', { displayName: 'Sweep orgB expired' })).body.connectionId);

        expect((await sync(cRevoked, orgA.testOrgId)).accounts).toBe(2);
        expect((await sync(cExpired, orgA.testOrgId)).accounts).toBe(2);
        expect((await sync(cActive, orgA.testOrgId)).accounts).toBe(2);
        expect((await sync(cOrgBExpired, orgB.testOrgId)).accounts).toBe(2);

        expect((await feedA('map', { connectionId: cRevoked, externalAccountId: 'SBX-001', bankAccount: '1121', idempotencyKey: randomUUID() })).status).toBe(200);
        expect((await feedA('map', { connectionId: cExpired, externalAccountId: 'SBX-002', bankAccount: '1121', idempotencyKey: randomUUID() })).status).toBe(200);
        expect((await sync(cRevoked, orgA.testOrgId)).stored).toBeGreaterThan(0);
        expect((await sync(cExpired, orgA.testOrgId)).stored).toBeGreaterThan(0);

        expect(await listedCount(orgA.testOrgId, cRevoked)).toBe(2);
        expect(await listedCount(orgA.testOrgId, cExpired)).toBe(2);
        expect(await listedCount(orgA.testOrgId, cActive)).toBe(2);
        expect(await listedCount(orgB.testOrgId, cOrgBExpired)).toBe(2);

        const mappingsRevoked = await mappedRows(orgA.testOrgId, cRevoked);
        const mappingsExpired = await mappedRows(orgA.testOrgId, cExpired);
        const linesBefore = await bankLinesSnapshot(orgA.testOrgId);
        expect(mappingsRevoked).toHaveLength(1);
        expect(mappingsExpired).toHaveLength(1);
        expect(linesBefore.length).toBeGreaterThan(0);

        await admin(async (c) => {
          await c.query(`UPDATE ludy_kernel.channel_connection SET status = 'revoked' WHERE org_id = $1 AND id = $2`, [orgA.testOrgId, cRevoked]);
          await c.query(`UPDATE ludy_kernel.channel_connection SET status = 'expired' WHERE org_id = $1 AND id = $2`, [orgA.testOrgId, cExpired]);
          await c.query(`UPDATE ludy_kernel.channel_connection SET status = 'expired' WHERE org_id = $1 AND id = $2`, [orgB.testOrgId, cOrgBExpired]);
        });

        const swept = await sweepStaleBankFeedListings({ runtime: worker, workerDb, pageSize: 1 });
        expect(swept.connections).toBeGreaterThanOrEqual(3);
        expect(swept.removed).toBeGreaterThanOrEqual(6);
        expect(swept.skipped).toBe(0);

        expect(await listedCount(orgA.testOrgId, cRevoked)).toBe(0);
        expect(await listedCount(orgA.testOrgId, cExpired)).toBe(0);
        expect(await listedCount(orgB.testOrgId, cOrgBExpired)).toBe(0);
        expect(await listedCount(orgA.testOrgId, cActive)).toBe(2);

        expect(await mappedRows(orgA.testOrgId, cRevoked)).toEqual(mappingsRevoked);
        expect(await mappedRows(orgA.testOrgId, cExpired)).toEqual(mappingsExpired);
        expect(await bankLinesSnapshot(orgA.testOrgId)).toEqual(linesBefore);

        // A second sweep finds no stale listings remaining.
        expect(await sweepStaleBankFeedListings({ runtime: worker, workerDb, pageSize: 1 })).toEqual({
          connections: 0,
          removed: 0,
          skipped: 0,
        });
      } finally {
        await closeTestOrg(orgA.testOrgId);
        await closeTestOrg(orgB.testOrgId);
      }
    });
  });

  // #5443, #4382: finance.bank_feed.disconnect preserves the bank_feed_hook -> channel_connection lock order matching
  // ludy_finance.bank_feed_hook_put_notice (zero 40P01 deadlock) and wraps bank_feed_hook_set in a SAVEPOINT so a
  // concurrent mark_expired race (22023 BANK_FEED_HOOK_NOT_FOUND) recovers cleanly without aborting the outer txn.
  describe('concurrent disconnect, hook ingress, and SAVEPOINT recovery (#5443, #4382)', () => {
    const setupHookedConnectionOrg = async (orgName: string) => {
      const testOwner: Account = { subject: randomUUID(), email: `owner-5443-${randomUUID().slice(0, 8)}@bank.test`, session: randomUUID(), userId: '' };
      const me = await rpc('me/get', await tokenFor(testOwner), undefined, null);
      expect(me.status).toBe(200);
      testOwner.userId = String(me.body?.userId);

      const created = await rpc('org/create', await tokenFor(testOwner), { name: orgName, idempotencyKey: randomUUID() }, null);
      expect(created.status).toBe(200);
      const testSlug = String(created.body?.slug);
      const testOrgId = String(created.body?.orgId);

      const connected = await rpc('bankFeeds/connectSandbox', await tokenFor(testOwner), { displayName: 'Sandbox khóa đồng thời' }, testSlug, feedApp);
      expect(connected.status).toBe(200);
      const connectionId = String(connected.body.connectionId);

      expect((await sync(connectionId, testOrgId)).accounts).toBe(2);
      const hookSet = await rpc('bankFeeds/hookSet', await tokenFor(testOwner), { connectionId }, testSlug, feedApp);
      expect(hookSet.status).toBe(200);
      const hookKey = String(hookSet.body.key);
      const expectedHookHash = sha256Hex(hookKey);

      const hooksBefore = (
        await admin((c) =>
          c.query<{ id: string; key_sha256: string }>(
            'SELECT id, key_sha256 FROM ludy_finance.bank_feed_hook WHERE org_id = $1 AND channel_connection_id = $2',
            [testOrgId, connectionId],
          ),
        )
      ).rows;
      expect(hooksBefore).toHaveLength(1);
      expect(hooksBefore[0]?.key_sha256).toBe(expectedHookHash);

      return { testOwner, testSlug, testOrgId, connectionId, hookId: hooksBefore[0]!.id, expectedHookHash, hooksBefore };
    };

    const closeHookTestOrg = async (testOrgId: string) => {
      await admin(async (c) => {
        await c.query(`UPDATE ludy_kernel.channel_connection SET status = 'revoked' WHERE org_id = $1 AND status = 'active'`, [testOrgId]);
        await c.query(`UPDATE ludy_kernel.tenant SET status = 'closed' WHERE org_id = $1`, [testOrgId]);
      });
    };

    const mfaActor = (who: Account) => ({
      type: 'user' as const,
      userId: who.userId,
      aal: 'aal2' as const,
      sessionId: who.session,
      mfaAt: Math.floor(Date.now() / 1000),
    });

    const waitBlockedOnPid = async (
      blockingPid: number,
      queryPattern: string,
      settled: () => boolean,
      settledError: () => unknown,
    ): Promise<number> => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        if (settled()) {
          const err = settledError();
          throw new Error(`disconnect settled before blocking on ${queryPattern} (pid ${blockingPid})${err ? `: ${String(err)}` : ''}`);
        }
        const blocked = (
          await admin((c) =>
            c.query<{ pid: number }>(
              `SELECT a.pid
                 FROM pg_catalog.pg_stat_activity a
                WHERE a.datname = pg_catalog.current_database()
                  AND a.state = 'active'
                  AND a.wait_event_type = 'Lock'
                  AND a.query ILIKE $2
                  AND $1::int = ANY(pg_catalog.pg_blocking_pids(a.pid))
                LIMIT 1`,
              [blockingPid, queryPattern],
            ),
          )
        ).rows;
        if (blocked[0]) return blocked[0].pid;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`Timed out waiting for ${queryPattern} to block on pid ${blockingPid}`);
    };

    it('preserves bank_feed_hook -> channel_connection lock order against concurrent bank_feed_hook_put_notice with zero deadlock', async () => {
      const { testOwner, testOrgId, connectionId, hookId, expectedHookHash } = await setupHookedConnectionOrg('Công ty Khóa Hook #5443');

      const appUrl = new URL(adminUrl);
      appUrl.username = 'ludy_app';
      appUrl.password = 'test-app-pw';
      const txA = new pg.Client({ connectionString: appUrl.toString() });
      let txOpen = false;
      let disconnectPromise: Promise<{ connectionId: string; status: 'revoked' }> | undefined;

      try {
        await txA.connect();
        const txAPid = (await txA.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0]?.pid;
        expect(typeof txAPid).toBe('number');

        // Transaction A runs real bank_feed_hook_put_notice uncommitted: holds tenant FOR SHARE, bank_feed_hook FOR UPDATE,
        // channel_connection FOR SHARE, and slot 0 FOR UPDATE.
        await txA.query('BEGIN');
        txOpen = true;
        const putRes = await txA.query<{ put: string }>(
          'SELECT ludy_finance.bank_feed_hook_put_notice($1::uuid, $2, $3, $4, $5, $6) AS put',
          [hookId, expectedHookHash, randomUUID(), '20261130120000000', 'a'.repeat(128), '{"probe":true}'],
        );
        expect(putRes.rows).toEqual([{ put: 'accepted' }]);

        let disconnectSettled = false;
        let disconnectError: unknown = null;
        disconnectPromise = api
          .execute<{ connectionId: string; status: 'revoked' }>(
            'finance.bank_feed.disconnect',
            { connectionId },
            { actor: mfaActor(testOwner), orgId: testOrgId, idempotencyKey: randomUUID() },
          )
          .then((res) => {
            disconnectSettled = true;
            return res;
          })
          .catch((error: unknown) => {
            disconnectSettled = true;
            disconnectError = error;
            throw error;
          });

        // Disconnect passes channel_connection without FOR UPDATE and blocks deterministically on bank_feed_hook inside bank_feed_hook_set.
        const blockedPid = await waitBlockedOnPid(txAPid!, '%bank_feed_hook_set%', () => disconnectSettled, () => disconnectError);
        expect(blockedPid).toBeGreaterThan(0);
        expect(disconnectSettled).toBe(false);

        await txA.query('COMMIT');
        txOpen = false;

        const disconnected = await disconnectPromise;
        expect(disconnected).toEqual({ connectionId, status: 'revoked' });

        const channelRow = (
          await admin((c) =>
            c.query<{ status: string; status_reason: string | null }>(
              'SELECT status, status_reason FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2',
              [testOrgId, connectionId],
            ),
          )
        ).rows[0];
        expect(channelRow).toEqual({ status: 'revoked', status_reason: 'disconnected' });

        const hooksAfter = (
          await admin((c) =>
            c.query<{ id: string; key_sha256: string }>(
              'SELECT id, key_sha256 FROM ludy_finance.bank_feed_hook WHERE org_id = $1 AND channel_connection_id = $2',
              [testOrgId, connectionId],
            ),
          )
        ).rows;
        expect(hooksAfter).toHaveLength(1);
        expect(hooksAfter[0]?.key_sha256).not.toBe(expectedHookHash);

        const waitingNotices = Number(
          (
            await admin((c) =>
              c.query<{ n: string }>('SELECT count(*) AS n FROM ludy_finance.bank_feed_webhook_notice WHERE org_id = $1 AND hook_id = $2', [testOrgId, hookId]),
            )
          ).rows[0]?.n ?? 0,
        );
        expect(waitingNotices).toBe(0);

        const credCount = Number(
          (await admin((c) => c.query<{ n: string }>('SELECT count(*) AS n FROM ludy_kernel.credential WHERE org_id = $1 AND connection_id = $2', [testOrgId, connectionId]))).rows[0]?.n ?? 0,
        );
        expect(credCount).toBe(0);

        const remainingListed = Number(
          (
            await admin((c) =>
              c.query<{ n: string }>('SELECT count(*) AS n FROM ludy_finance.bank_feed_listed_account WHERE org_id = $1 AND channel_connection_id = $2', [testOrgId, connectionId]),
            )
          ).rows[0]?.n ?? 0,
        );
        expect(remainingListed).toBe(0);

        const audits = (
          await admin((c) =>
            c.query<{ detail: Record<string, unknown> }>(
              `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.bank_feed.disconnect' AND target_id = $2 AND outcome = 'ok'`,
              [testOrgId, connectionId],
            ),
          )
        ).rows;
        expect(audits).toHaveLength(1);
        expect(audits[0]?.detail).toMatchObject({
          connectionId,
          provider: 'bank_sandbox',
          previousStatus: 'active',
          hookInvalidated: true,
        });
      } finally {
        if (txOpen) await txA.query('ROLLBACK').catch(() => {});
        if (disconnectPromise) await disconnectPromise.catch(() => {});
        await txA.end().catch(() => {});
        await admin((c) => c.query('DELETE FROM ludy_finance.bank_feed_webhook_notice WHERE org_id = $1', [testOrgId])).catch(() => {});
        await closeHookTestOrg(testOrgId);
      }
    });

    it('disconnects an expired hook-enabled connection cleanly with hookInvalidated false', async () => {
      const { testOwner, testOrgId, connectionId, expectedHookHash, hooksBefore } = await setupHookedConnectionOrg('Công ty Ngắt Kết Nối Hết Hạn #5443');
      try {
        await admin((c) =>
          c.query(`UPDATE ludy_kernel.channel_connection SET status = 'expired', status_reason = 'owner_left' WHERE org_id = $1 AND id = $2`, [testOrgId, connectionId]),
        );

        const disconnected = await api.execute<{ connectionId: string; status: 'revoked' }>(
          'finance.bank_feed.disconnect',
          { connectionId },
          { actor: mfaActor(testOwner), orgId: testOrgId, idempotencyKey: randomUUID() },
        );
        expect(disconnected).toEqual({ connectionId, status: 'revoked' });

        const channelRow = (
          await admin((c) =>
            c.query<{ status: string; status_reason: string | null }>(
              'SELECT status, status_reason FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2',
              [testOrgId, connectionId],
            ),
          )
        ).rows[0];
        expect(channelRow).toEqual({ status: 'revoked', status_reason: 'disconnected' });

        const hooksAfter = (
          await admin((c) =>
            c.query<{ id: string; key_sha256: string }>(
              'SELECT id, key_sha256 FROM ludy_finance.bank_feed_hook WHERE org_id = $1 AND channel_connection_id = $2',
              [testOrgId, connectionId],
            ),
          )
        ).rows;
        expect(hooksAfter).toEqual(hooksBefore);
        expect((await admin((c) => c.query('SELECT * FROM ludy_finance.bank_feed_hook_lookup($1, $2)', ['bank_sandbox', expectedHookHash]))).rows).toEqual([]);

        const credCount = Number(
          (await admin((c) => c.query<{ n: string }>('SELECT count(*) AS n FROM ludy_kernel.credential WHERE org_id = $1 AND connection_id = $2', [testOrgId, connectionId]))).rows[0]?.n ?? 0,
        );
        expect(credCount).toBe(0);

        const remainingListed = Number(
          (
            await admin((c) =>
              c.query<{ n: string }>('SELECT count(*) AS n FROM ludy_finance.bank_feed_listed_account WHERE org_id = $1 AND channel_connection_id = $2', [testOrgId, connectionId]),
            )
          ).rows[0]?.n ?? 0,
        );
        expect(remainingListed).toBe(0);

        const audits = (
          await admin((c) =>
            c.query<{ detail: Record<string, unknown> }>(
              `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.bank_feed.disconnect' AND target_id = $2 AND outcome = 'ok'`,
              [testOrgId, connectionId],
            ),
          )
        ).rows;
        expect(audits).toHaveLength(1);
        expect(audits[0]?.detail).toMatchObject({
          connectionId,
          provider: 'bank_sandbox',
          previousStatus: 'expired',
          hookInvalidated: false,
        });
      } finally {
        await closeHookTestOrg(testOrgId);
      }
    });

    it('recovers via SAVEPOINT when status flips to expired before bank_feed_hook_set and rethrows non-expired failures', async () => {
      // 1. Recovery path: status flips to 'expired' right after row read, before bank_feed_hook_set executes.
      const rec = await setupHookedConnectionOrg('Công ty Savepoint Phục Hồi #5443');
      const txA = new pg.Client({ connectionString: adminUrl });
      let txAOpen = false;
      let recDisconnect: Promise<{ connectionId: string; status: 'revoked' }> | undefined;
      try {
        await txA.connect();
        const txAPid = (await txA.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0]?.pid;
        expect(typeof txAPid).toBe('number');

        await txA.query('BEGIN');
        txAOpen = true;
        await txA.query('LOCK TABLE ludy_finance.bank_feed_hook IN ACCESS EXCLUSIVE MODE');

        let recSettled = false;
        let recError: unknown = null;
        recDisconnect = api
          .execute<{ connectionId: string; status: 'revoked' }>(
            'finance.bank_feed.disconnect',
            { connectionId: rec.connectionId },
            { actor: mfaActor(rec.testOwner), orgId: rec.testOrgId, idempotencyKey: randomUUID() },
          )
          .then((res) => {
            recSettled = true;
            return res;
          })
          .catch((error: unknown) => {
            recSettled = true;
            recError = error;
            throw error;
          });

        // Wait deterministically until disconnect has already read row.status = 'active' and blocks at bank_feed_hook_status.
        const blockedPid = await waitBlockedOnPid(txAPid!, '%bank_feed_hook_status%', () => recSettled, () => recError);
        expect(blockedPid).toBeGreaterThan(0);

        await txA.query(`UPDATE ludy_kernel.channel_connection SET status = 'expired', status_reason = 'owner_left' WHERE org_id = $1 AND id = $2`, [
          rec.testOrgId,
          rec.connectionId,
        ]);
        await txA.query('COMMIT');
        txAOpen = false;

        // bank_feed_hook_set hits 22023 BANK_FEED_HOOK_NOT_FOUND, SAVEPOINT rolls back cleanly, outer txn completes revoke + prune.
        const disconnected = await recDisconnect;
        expect(disconnected).toEqual({ connectionId: rec.connectionId, status: 'revoked' });

        const channelRow = (
          await admin((c) =>
            c.query<{ status: string; status_reason: string | null }>(
              'SELECT status, status_reason FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2',
              [rec.testOrgId, rec.connectionId],
            ),
          )
        ).rows[0];
        expect(channelRow).toEqual({ status: 'revoked', status_reason: 'disconnected' });

        const hooksAfter = (
          await admin((c) =>
            c.query<{ id: string; key_sha256: string }>(
              'SELECT id, key_sha256 FROM ludy_finance.bank_feed_hook WHERE org_id = $1 AND channel_connection_id = $2',
              [rec.testOrgId, rec.connectionId],
            ),
          )
        ).rows;
        expect(hooksAfter).toEqual(rec.hooksBefore);
        expect((await admin((c) => c.query('SELECT * FROM ludy_finance.bank_feed_hook_lookup($1, $2)', ['bank_sandbox', rec.expectedHookHash]))).rows).toEqual([]);

        const credCount = Number(
          (await admin((c) => c.query<{ n: string }>('SELECT count(*) AS n FROM ludy_kernel.credential WHERE org_id = $1 AND connection_id = $2', [rec.testOrgId, rec.connectionId]))).rows[0]?.n ?? 0,
        );
        expect(credCount).toBe(0);

        const remainingListed = Number(
          (
            await admin((c) =>
              c.query<{ n: string }>(
                'SELECT count(*) AS n FROM ludy_finance.bank_feed_listed_account WHERE org_id = $1 AND channel_connection_id = $2',
                [rec.testOrgId, rec.connectionId],
              ),
            )
          ).rows[0]?.n ?? 0,
        );
        expect(remainingListed).toBe(0);

        const audits = (
          await admin((c) =>
            c.query<{ detail: Record<string, unknown> }>(
              `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.bank_feed.disconnect' AND target_id = $2 AND outcome = 'ok'`,
              [rec.testOrgId, rec.connectionId],
            ),
          )
        ).rows;
        expect(audits).toHaveLength(1);
        expect(audits[0]?.detail).toMatchObject({
          connectionId: rec.connectionId,
          provider: 'bank_sandbox',
          previousStatus: 'expired',
          hookInvalidated: false,
        });
      } finally {
        if (txAOpen) await txA.query('ROLLBACK').catch(() => {});
        if (recDisconnect) await recDisconnect.catch(() => {});
        await txA.end().catch(() => {});
        await closeHookTestOrg(rec.testOrgId);
      }

      // 2. Non-BANK_FEED_HOOK_NOT_FOUND error inside the SAVEPOINT (55P03 lock timeout during rotation cleanup) rethrows.
      const errCase = await setupHookedConnectionOrg('Công ty Savepoint Lỗi Khác #5443');
      const appUrl = new URL(adminUrl);
      appUrl.username = 'ludy_app';
      appUrl.password = 'test-app-pw';
      const lockTimeoutPool = createPool({ connectionString: appUrl.toString(), max: 1, resetOnRelease: false });
      const lockTimeoutRuntime = new Runtime(createDb(lockTimeoutPool), {
        manifests: TEST_MANIFESTS,
        sessions: createSessionStatusSource('off'),
        stepUp: 'required',
      }).register({
        commands: [...kernelCommands, ...financeCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
      });
      const txB = new pg.Client({ connectionString: adminUrl });
      let txBOpen = false;
      try {
        await lockTimeoutPool.query("SET lock_timeout = '50ms'");
        await txB.connect();
        await txB.query('BEGIN');
        txBOpen = true;
        await txB.query('LOCK TABLE ludy_finance.bank_feed_webhook_notice IN ACCESS EXCLUSIVE MODE');

        await expect(
          lockTimeoutRuntime.execute(
            'finance.bank_feed.disconnect',
            { connectionId: errCase.connectionId },
            { actor: mfaActor(errCase.testOwner), orgId: errCase.testOrgId, idempotencyKey: randomUUID() },
          ),
        ).rejects.toMatchObject({ code: 'INTERNAL', status: 500 });

        await txB.query('ROLLBACK');
        txBOpen = false;

        const connRow = (
          await admin((c) => c.query<{ status: string }>('SELECT status FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2', [errCase.testOrgId, errCase.connectionId]))
        ).rows[0];
        expect(connRow?.status).toBe('active');
        const credCount = Number(
          (await admin((c) => c.query<{ n: string }>('SELECT count(*) AS n FROM ludy_kernel.credential WHERE org_id = $1 AND connection_id = $2', [errCase.testOrgId, errCase.connectionId]))).rows[0]?.n ?? 0,
        );
        expect(credCount).toBe(1);
        const okAudits = (
          await admin((c) =>
            c.query(
              `SELECT 1 FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.bank_feed.disconnect' AND target_id = $2 AND outcome = 'ok'`,
              [errCase.testOrgId, errCase.connectionId],
            ),
          )
        ).rows;
        expect(okAudits).toEqual([]);
      } finally {
        if (txBOpen) await txB.query('ROLLBACK').catch(() => {});
        await txB.end().catch(() => {});
        await lockTimeoutPool.end().catch(() => {});
        await closeHookTestOrg(errCase.testOrgId);
      }

      // 3. BANK_FEED_HOOK_NOT_FOUND while rechecked status is still 'active' (provider no longer bank_*) rethrows.
      const activeNotFound = await setupHookedConnectionOrg('Công ty Savepoint Active Rethrow #5443');
      const txC = new pg.Client({ connectionString: adminUrl });
      let txCOpen = false;
      let activeDisconnect: Promise<{ connectionId: string; status: 'revoked' }> | undefined;
      try {
        await txC.connect();
        const txCPid = (await txC.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0]?.pid;
        expect(typeof txCPid).toBe('number');

        await txC.query('BEGIN');
        txCOpen = true;
        await txC.query('LOCK TABLE ludy_finance.bank_feed_hook IN ACCESS EXCLUSIVE MODE');

        let settled = false;
        let err: unknown = null;
        activeDisconnect = api
          .execute<{ connectionId: string; status: 'revoked' }>(
            'finance.bank_feed.disconnect',
            { connectionId: activeNotFound.connectionId },
            { actor: mfaActor(activeNotFound.testOwner), orgId: activeNotFound.testOrgId, idempotencyKey: randomUUID() },
          )
          .then((res) => {
            settled = true;
            return res;
          })
          .catch((e: unknown) => {
            settled = true;
            err = e;
            throw e;
          });

        await waitBlockedOnPid(txCPid!, '%bank_feed_hook_status%', () => settled, () => err);
        await txC.query(`UPDATE ludy_kernel.channel_connection SET provider = 'telegram' WHERE org_id = $1 AND id = $2`, [
          activeNotFound.testOrgId,
          activeNotFound.connectionId,
        ]);
        await txC.query('COMMIT');
        txCOpen = false;

        await expect(activeDisconnect).rejects.toMatchObject({ code: 'INTERNAL', status: 500 });

        const connRow = (
          await admin((c) =>
            c.query<{ status: string }>('SELECT status FROM ludy_kernel.channel_connection WHERE org_id = $1 AND id = $2', [
              activeNotFound.testOrgId,
              activeNotFound.connectionId,
            ]),
          )
        ).rows[0];
        expect(connRow?.status).toBe('active');
        const credCount = Number(
          (
            await admin((c) =>
              c.query<{ n: string }>('SELECT count(*) AS n FROM ludy_kernel.credential WHERE org_id = $1 AND connection_id = $2', [
                activeNotFound.testOrgId,
                activeNotFound.connectionId,
              ]),
            )
          ).rows[0]?.n ?? 0,
        );
        expect(credCount).toBe(1);
      } finally {
        if (txCOpen) await txC.query('ROLLBACK').catch(() => {});
        if (activeDisconnect) await activeDisconnect.catch(() => {});
        await txC.end().catch(() => {});
        await closeHookTestOrg(activeNotFound.testOrgId);
      }
    });
  });
});
