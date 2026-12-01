// Learned per-line account rules (issue #1399) on a real PostgreSQL 17, through the HTTP API where a user acts: an
// approver changes a line's account and approves, which writes the vendor's rule with its provenance in the audited
// command; the next invoice of the vendor is proposed by that rule per line (a month in the description does not
// matter) and the line says which rule chose it; vendor rules come before the vendor default, which comes before rules
// for every vendor; Settings lists rules with provenance, owners and admins add keyword rules and remove any rule, and
// nothing crosses orgs. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb, createPool, type Db } from '@ludy/db';
import type { ExtractClient } from '@ludy/extract-contract';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { kernelCommands, kernelQueries } from '@ludy/kernel';
import { Runtime, defineCommand, fileKey, sha256Hex, type BlobStore } from '@ludy/kernel-runtime';
import { extractAndPropose, financeCommands, financeQueries } from '@ludy/mod-finance';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { createSessionStatusSource } from '../src/sessions.ts';
import { inProcessExtract } from './extract-service.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const FIXTURE = readFileSync(new URL('../../extract/test/fixtures/einvoice-basic.xml', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-account-rules-0123456789';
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

interface Line {
  lineNo: number;
  description: string;
  debitAccount: string;
  reason: string;
  accountRule?: { source: string; ruleId?: string; scope?: string; matchKind?: string };
}

const suite = ADMIN ? describe : describe.skip;

suite('learned account rules with provenance (#1399)', () => {
  const dbName = `ludy_test_account_rules_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let runtime: Runtime;
  let workerRuntime: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  const store = new MemoryStore();
  let extract: ExtractClient;
  const owner: Account = { subject: randomUUID(), email: 'owner@account-rules.test', session: randomUUID(), userId: '' };
  const member: Account = { subject: randomUUID(), email: 'member@account-rules.test', session: randomUUID(), userId: '' };
  const other: Account = { subject: randomUUID(), email: 'other@account-rules.test', session: randomUUID(), userId: '' };
  let org = { slug: '', orgId: '' };
  let orgB = { slug: '', orgId: '' };

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: owner.session });
  const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: owner.session, mfaAt: Math.floor(Date.now() / 1000) });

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

  async function rpc(path: string, who: Account, input: unknown, slug: string | null = org.slug, options: { mfa?: boolean } = {}) {
    const response = await app.request(`/api/rpc/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await tokenFor(who, options)}`, 'content-type': 'application/json', ...(slug ? { 'x-ludy-org': slug } : {}) },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    const body = (await response.json().catch(() => null)) as ({ json?: unknown } & Record<string, unknown>) | null;
    return { status: response.status, body: (body && 'json' in body ? body.json : body) as any };
  }

  // The fixture invoice under a new number, with its internet line dated in `month` (the fixture says 9/2026).
  const invoice = (number: string, options: { month?: string | undefined; sellerName?: string | undefined; taxCode?: string | null | undefined } = {}) => {
    let xml = FIXTURE.toString('utf8')
      .replace('<SHDon>1234</SHDon>', `<SHDon>${number}</SHDon>`)
      .replace('tháng 9/2026', `tháng ${options.month ?? '9/2026'}`);
    if (options.sellerName !== undefined) xml = xml.replace('<Ten>CÔNG TY TNHH DỊCH VỤ MẪU</Ten>', `<Ten>${options.sellerName}</Ten>`);
    if (options.taxCode === null) xml = xml.replace('<MST>0101234564</MST>', '');
    else if (options.taxCode !== undefined) xml = xml.replace('<MST>0101234564</MST>', `<MST>${options.taxCode}</MST>`);
    return new TextEncoder().encode(xml);
  };

  async function propose(
    number: string,
    monthOrOptions: string | { month?: string | undefined; sellerName?: string | undefined; taxCode?: string | null | undefined } = {},
  ) {
    const options = typeof monthOrOptions === 'string' ? { month: monthOrOptions } : monthOrOptions;
    const bytes = invoice(number, options);
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(org.orgId, sha256);
    const generation = await store.put(storageKey, bytes);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      { filename: `hd-${number}.xml`, contentType: 'application/xml', sizeBytes: bytes.byteLength, sha256, storageKey, generation, source: 'upload' },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );
    const proposal = await extractAndPropose({ runtime: workerRuntime, store, extractor: null, extract, today: () => '2026-10-13' }, org.orgId, fileId);
    return String(proposal.proposalId);
  }

  const detail = async (id: string) => (await rpc('inbox/get', owner, { id })).body as { revision: number; payload: { lines: Line[] } };
  const lineOf = (lines: Line[], prefix: string) => {
    const line = lines.find((l) => l.description.startsWith(prefix));
    if (!line) throw new Error(`no line ${prefix}`);
    return line;
  };

  const approve = (id: string, revision: number) =>
    runtime.execute<{ documentId: string; journalEntryId: string }>('kernel.proposal.approve', { acceptUnverifiedSignature: true, id, revision }, {
      actor: asMfa(owner.userId),
      orgId: org.orgId,
      idempotencyKey: randomUUID(),
    });

  // Changes the accounts of the lines named by their description's start, then approves the new revision.
  async function editAndApprove(id: string, accounts: Record<string, string>) {
    const before = await detail(id);
    const lineAccounts = Object.entries(accounts).map(([prefix, debitAccount]) => ({ lineNo: lineOf(before.payload.lines, prefix).lineNo, debitAccount }));
    const edited = await rpc('inbox/edit', owner, { id, revision: before.revision, lineAccounts, idempotencyKey: randomUUID() });
    expect(edited).toMatchObject({ status: 200, body: { changed: true } });
    const revised = await detail(id);
    for (const { lineNo } of lineAccounts) {
      expect(revised.payload.lines.find((l) => l.lineNo === lineNo)?.accountRule).toMatchObject({ source: 'user' });
    }
    return approve(id, revised.revision);
  }

  const rules = async () =>
    admin(async (c) =>
      (
        await c.query<{ vendor: boolean; match_kind: string; match_text: string; label: string | null; debit_account: string; confirmed_by: string | null; source_document_id: string | null }>(
          `SELECT vendor_party_id IS NOT NULL AS vendor, match_kind, match_text, label, debit_account, confirmed_by, source_document_id
             FROM ludy_finance.categorization_rule WHERE org_id = $1 ORDER BY match_text`,
          [org.orgId],
        )
      ).rows,
    );

  beforeAll(async () => {
    extract = inProcessExtract();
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
    pool = createPool({ connectionString: appUrl, max: 4 });
    const db = createDb(pool);
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 2 });
    const register = (target: Db, sessions = false) =>
      new Runtime(target, { manifests: TEST_MANIFESTS, ...(sessions ? { sessions: createSessionStatusSource('off'), stepUp: 'required' } : {}) }).register({
        commands: [...kernelCommands, ...financeCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
      });
    runtime = register(db, true);
    workerRuntime = register(createDb(workerPool));
    const config = loadConfig({ DATABASE_URL: appUrl, AUTH_JWT_SECRET: SECRET, AUTH_ISSUER: ISSUER, AUTH_SESSION_CHECK: 'off', MIGRATIONS_DIR: MIGRATIONS, WEB_DIST: '/nonexistent' });
    app = createHttpApp({ config, runtime, store, authenticate: createAuthenticator(config, db), pool, aiEnabled: false });

    for (const who of [owner, member, other]) {
      const me = await rpc('me/get', who, undefined, null);
      expect(me.status).toBe(200);
      who.userId = String(me.body?.userId);
    }
    const created = await rpc('org/create', owner, { name: 'Công ty Quy tắc', idempotencyKey: randomUUID() }, null);
    org = { slug: String(created.body?.slug), orgId: String(created.body?.orgId) };
    const createdB = await rpc('org/create', other, { name: 'Công ty Khác', idempotencyKey: randomUUID() }, null);
    orgB = { slug: String(createdB.body?.slug), orgId: String(createdB.body?.orgId) };
    const invite = await rpc('org/invite', owner, { email: member.email, role: 'member' }, org.slug, { mfa: true });
    expect(invite.status).toBe(200);
    expect((await rpc('invites/accept', member, { token: String(invite.body?.acceptPath).split('#')[1] }, null)).status).toBe(200);
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  let firstDocument = '';

  it('proposes the first invoice by the built-in keywords and learns nothing from an approval as proposed', async () => {
    const id = await propose('9101');
    const { payload } = await detail(id);
    expect(lineOf(payload.lines, 'Cước dịch vụ internet')).toMatchObject({ debitAccount: '6422', accountRule: { source: 'builtin' } });
    expect(lineOf(payload.lines, 'Phí quảng cáo')).toMatchObject({ debitAccount: '6421', accountRule: { source: 'builtin' } });
    // Changing the internet line to prepaid costs (242) teaches the vendor's rule for that item when approved.
    const recorded = await editAndApprove(id, { 'Cước dịch vụ internet': '242' });
    firstDocument = recorded.documentId;
    expect(await rules()).toEqual([
      {
        vendor: true,
        match_kind: 'description',
        match_text: 'cuoc dich vu internet thang',
        label: 'Cước dịch vụ internet tháng 9/2026',
        debit_account: '242',
        confirmed_by: owner.userId,
        source_document_id: firstDocument,
      },
    ]);
    // In the audited command that recorded the invoice.
    const audit = await admin(async (c) =>
      (await c.query<{ detail: { learned_rules: Array<{ lineNo: number; account: string; created: boolean }> } }>(
        `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.purchase.record' AND outcome = 'ok' AND detail ? 'learned_rules'`,
        [org.orgId],
      )).rows,
    );
    expect(audit).toEqual([{ detail: expect.objectContaining({ learned_rules: [expect.objectContaining({ lineNo: 1, account: '242', created: true })] }) }]);
  });

  it('proposes the next invoice per line: the learned rule for the same item, whatever its month, and the vendor default for the rest', async () => {
    const id = await propose('9102', '10/2026');
    const { payload } = await detail(id);
    const internet = lineOf(payload.lines, 'Cước dịch vụ internet');
    expect(internet).toMatchObject({ debitAccount: '242', accountRule: { source: 'learned', scope: 'vendor', matchKind: 'description' } });
    expect(internet.reason).toContain('quy tắc đã học');
    // The Inbox groups by the learned rules behind the accounts (#2379): the one rule, and the two lines the vendor default or the keywords set.
    const ruleId = String((internet.accountRule as { ruleId?: string } | undefined)?.ruleId);
    const pending = (await rpc('inbox/list', owner, { status: 'pending' })).body as Array<{ id: string; learnedRuleIds: string[]; otherRuleLines: number }>;
    expect(pending.find((i) => i.id === id)).toMatchObject({ learnedRuleIds: [ruleId], otherRuleLines: 2 });
    // The detail answers the same as the list.
    expect((await rpc('inbox/get', owner, { id })).body).toMatchObject({ learnedRuleIds: [ruleId], otherRuleLines: 2 });
    // The vendor default is the account of the largest line of the first invoice (242 too); the ad line follows it.
    expect(lineOf(payload.lines, 'Phí quảng cáo')).toMatchObject({ debitAccount: '242', accountRule: { source: 'vendor_default' } });
    // The approver puts the ad line back on 6421: a second rule for this vendor, and the first one is untouched.
    await editAndApprove(id, { 'Phí quảng cáo': '6421' });
    expect((await rules()).map((r) => [r.match_text, r.debit_account])).toEqual([
      ['cuoc dich vu internet thang', '242'],
      ['phi quang cao facebook', '6421'],
    ]);

    // A vendor that sells both: each line now goes where it was approved.
    const third = await propose('9103', '11/2026');
    const lines = (await detail(third)).payload.lines;
    expect(lineOf(lines, 'Cước dịch vụ internet').debitAccount).toBe('242');
    expect(lineOf(lines, 'Phí quảng cáo')).toMatchObject({ debitAccount: '6421', accountRule: { source: 'learned', scope: 'vendor' } });
  });

  it('updates a rule when an approver changes its account again, with the new provenance', async () => {
    const id = await propose('9104');
    type Listed = Array<{ id: string; matchText: string; corrections: number }>;
    const before = (await rpc('accountRules/list', owner, undefined)).body as Listed;
    // Nobody has corrected a rule yet: the lines an approver changed so far had no learned rule behind them (#2379).
    expect(before.map((r) => r.corrections)).toEqual([0, 0]);
    const internetRule = before.find((r) => r.matchText === 'cuoc dich vu internet thang');
    expect(lineOf((await detail(id)).payload.lines, 'Cước dịch vụ internet').accountRule).toMatchObject({ source: 'learned', ruleId: internetRule?.id });
    const recorded = await editAndApprove(id, { 'Cước dịch vụ internet': '6422' });
    // The correction counts once the invoice is approved, on the rule that had proposed the other account.
    const after = (await rpc('accountRules/list', owner, undefined)).body as Listed;
    expect(after.map((r) => [r.matchText, r.corrections])).toEqual(expect.arrayContaining([['cuoc dich vu internet thang', 1], ['phi quang cao facebook', 0]]));
    const internet = (await rules()).find((r) => r.match_text === 'cuoc dich vu internet thang');
    expect(internet).toMatchObject({ debit_account: '6422', source_document_id: recorded.documentId, confirmed_by: owner.userId });
    expect((await rules()).length).toBe(2);
  });

  it('lists the rules in Settings with their provenance, for every role', async () => {
    const list = await rpc('accountRules/list', member, undefined);
    expect(list.status).toBe(200);
    const byText = new Map((list.body as Array<{ matchText: string }>).map((r) => [r.matchText, r]));
    expect(byText.get('phi quang cao facebook')).toMatchObject({
      matchKind: 'description',
      label: 'Phí quảng cáo Facebook',
      accountCode: '6421',
      vendor: { name: expect.any(String) },
      confirmedBy: owner.email,
      sourceDocument: { number: '9102', invoiceDate: expect.any(String) },
    });
    // Another org sees none of them.
    expect((await rpc('accountRules/list', other, undefined, orgB.slug)).body).toEqual([]);
  });

  it('lets owners and admins add a keyword rule for every vendor, which applies after the vendor default', async () => {
    const add = (input: Record<string, unknown>, who = owner) => rpc('accountRules/create', who, input);
    expect(await add({ keyword: 'Chiết khấu', accountCode: '6422' }, member)).toMatchObject({ status: 403 });
    expect(await add({ keyword: '!!', accountCode: '6422' })).toMatchObject({ status: 422, body: { code: 'RULE_TEXT_TOO_SHORT' } });
    expect(await add({ keyword: 'chiết khấu', accountCode: '5111' })).toMatchObject({ status: 422, body: { code: 'REVENUE_ACCOUNT_ON_PURCHASE' } });
    expect(await add({ keyword: 'chiết khấu', accountCode: '9999' })).toMatchObject({ status: 422, body: { code: 'UNKNOWN_ACCOUNT' } });
    const created = await add({ keyword: 'Chiết khấu', accountCode: '6422' });
    expect(created).toMatchObject({ status: 200, body: { id: expect.any(String) } });
    // The same words, with other marks and case, are the same rule.
    expect(await add({ keyword: 'CHIET KHAU', accountCode: '642' })).toMatchObject({ status: 409, body: { code: 'RULE_EXISTS' } });
    expect((await rules()).find((r) => r.match_kind === 'keyword')).toMatchObject({ vendor: false, match_text: 'chiet khau', label: 'Chiết khấu', confirmed_by: owner.userId, source_document_id: null });

    // The vendor default still comes first for this vendor; without it, the keyword rule proposes the discount line.
    let lines = (await detail(await propose('9105'))).payload.lines;
    expect(lineOf(lines, 'Chiết khấu')).toMatchObject({ accountRule: { source: 'vendor_default' } });
    const [vendor] = (await rpc('parties/list', owner, {})).body as Array<{ id: string }>;
    expect(await rpc('parties/setDefaultAccount', owner, { partyId: vendor?.id, accountCode: null })).toMatchObject({ status: 200 });
    lines = (await detail(await propose('9106'))).payload.lines;
    expect(lineOf(lines, 'Chiết khấu')).toMatchObject({ debitAccount: '6422', accountRule: { source: 'learned', scope: 'org', matchKind: 'keyword' } });
    expect(lineOf(lines, 'Chiết khấu').reason).toContain('Chiết khấu');
  });

  it('removes a rule through the audited command, for owners and admins of its org only', async () => {
    const list = (await rpc('accountRules/list', owner, undefined)).body as Array<{ id: string; matchText: string }>;
    const ads = list.find((r) => r.matchText === 'phi quang cao facebook');
    expect(ads).toBeDefined();
    expect(await rpc('accountRules/remove', member, { id: ads?.id })).toMatchObject({ status: 403 });
    expect(await rpc('accountRules/remove', other, { id: ads?.id }, orgB.slug)).toMatchObject({ status: 404, body: { code: 'RULE_NOT_FOUND' } });
    expect(await rpc('accountRules/remove', owner, { id: ads?.id })).toMatchObject({ status: 200, body: { id: ads?.id } });
    expect(await rpc('accountRules/remove', owner, { id: ads?.id })).toMatchObject({ status: 404, body: { code: 'RULE_NOT_FOUND' } });
    const audit = await admin(async (c) =>
      (await c.query<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.categorization_rule.remove' AND outcome = 'ok'`,
        [org.orgId],
      )).rows,
    );
    expect(audit).toEqual([{ detail: expect.objectContaining({ ruleId: ads?.id, matchText: 'phi quang cao facebook', accountCode: '6421' }) }]);
    // With the rule gone and no vendor default, the ad line is proposed by the built-in keywords again.
    const lines = (await detail(await propose('9107'))).payload.lines;
    expect(lineOf(lines, 'Phí quảng cáo')).toMatchObject({ debitAccount: '6421', accountRule: { source: 'builtin' } });
  });

  it('keeps the rule text in normalized form and the rows inside their org at the database', async () => {
    // The CHECK refuses text that is not normalized, whoever writes it.
    await expect(
      admin((c) => c.query(`INSERT INTO ludy_finance.categorization_rule (org_id, match_kind, match_text, debit_account) VALUES ($1, 'keyword', 'Chiết khấu', '6422')`, [org.orgId])),
    ).rejects.toThrow(/categorization_rule_match_text_check/);
    // An account outside the chart is refused like every other account reference.
    await expect(
      admin((c) => c.query(`INSERT INTO ludy_finance.categorization_rule (org_id, match_kind, match_text, debit_account) VALUES ($1, 'keyword', 'abc', '9999')`, [org.orgId])),
    ).rejects.toThrow(/not in the chart of accounts/);
    // What a rule matches never changes in place for the tenant role.
    const client = new pg.Client({ connectionString: new URL(adminUrl).toString() });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE ludy_tenant');
      await expect(client.query(`UPDATE ludy_finance.categorization_rule SET match_text = 'x y'`)).rejects.toThrow(/permission denied/);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      await client.end();
    }
  });

  it('learns no categorization rules and records no learned_rules in audit_event on a non-user approval (#1457)', async () => {
    const systemApprove = defineCommand({
      name: 'kernel.test_system_approve',
      input: z.object({ proposalId: z.uuid() }),
      risk: 'R3',
      sideEffect: 'financial',
      access: 'system',
      handler: async (ctx, input) => {
        const proposal = await ctx.trx
          .selectFrom('ludy_kernel.proposal')
          .select(['payload'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', input.proposalId)
          .forUpdate()
          .executeTakeFirstOrThrow();
        await ctx.trx
          .updateTable('ludy_kernel.proposal')
          .set({ status: 'approved', decided_at: ctx.now, executed_command_id: ctx.commandId })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', input.proposalId)
          .execute();
        const result = await ctx.run<{ documentId: string; journalEntryId: string }>(
          'finance.purchase.record',
          { payload: proposal.payload, acceptFailedChecks: false },
          { proposalId: input.proposalId },
        );
        await ctx.trx
          .updateTable('ludy_kernel.proposal')
          .set({ status: 'executed', result: JSON.stringify(result) })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', input.proposalId)
          .execute();
        return result;
      },
    });
    const systemRuntime = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands, systemApprove],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });

    const id = await propose('9108', { sellerName: 'CÔNG TY DUYỆT HỆ THỐNG', taxCode: null });
    const before = await detail(id);
    const internetLineNo = lineOf(before.payload.lines, 'Cước dịch vụ internet').lineNo;
    const edited = await rpc('inbox/edit', owner, {
      id,
      revision: before.revision,
      lineAccounts: [{ lineNo: internetLineNo, debitAccount: '242' }],
      idempotencyKey: randomUUID(),
    });
    expect(edited).toMatchObject({ status: 200, body: { changed: true } });
    const revised = await detail(id);
    expect(lineOf(revised.payload.lines, 'Cước dịch vụ internet').accountRule).toMatchObject({ source: 'user' });

    const rulesBefore = await rules();
    const recorded = await systemRuntime.execute<{ documentId: string; journalEntryId: string }>(
      'kernel.test_system_approve',
      { proposalId: id },
      { actor: { type: 'system', component: 'test.agent' }, orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(recorded.documentId).toEqual(expect.any(String));
    expect(await rules()).toEqual(rulesBefore);

    const audit = await admin(async (c) =>
      (
        await c.query<{ actor_type: string; outcome: string; detail: Record<string, unknown> }>(
          `SELECT actor_type, outcome, detail
             FROM ludy_kernel.audit_event
            WHERE org_id = $1 AND command = 'finance.purchase.record' AND proposal_id = $2`,
          [org.orgId, id],
        )
      ).rows,
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_type: 'system', outcome: 'ok', detail: { direction: 'purchase' } });
    expect(audit[0]?.detail).not.toHaveProperty('learned_rules');
  });

  it('picks the same oldest party for both suggestion and rule learning when two same-name parties exist (#1457)', async () => {
    const expectSameOldestParty = async (params: {
      sellerName: string;
      storedOldestName: string;
      firstInvoice: string;
      secondInvoice: string;
      olderPartyId: string;
      newerPartyId: string;
      olderCreatedAt: string;
      newerCreatedAt: string;
    }) => {
      // Insert the losing (newer or higher-id) party first so neither insertion order nor id alone picks the winner.
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_kernel.party (org_id, id, name, tax_code, source_trust, created_at)
           VALUES ($1, $2, $3, NULL, 'external', $4::timestamptz),
                  ($1, $5, $6, NULL, 'external', $7::timestamptz)`,
          [org.orgId, params.newerPartyId, params.sellerName, params.newerCreatedAt, params.olderPartyId, params.storedOldestName, params.olderCreatedAt],
        ),
      );
      expect(await rpc('accountRules/create', owner, { keyword: 'internet', accountCode: '6421', vendorPartyId: params.newerPartyId })).toMatchObject({
        status: 200,
      });

      // Extraction must ignore the newer/higher-id party's keyword rule and fall back to builtin (6422).
      const first = await propose(params.firstInvoice, { sellerName: params.sellerName, taxCode: null });
      expect(lineOf((await detail(first)).payload.lines, 'Cước dịch vụ internet')).toMatchObject({
        debitAccount: '6422',
        accountRule: { source: 'builtin' },
      });

      // Approving must bind both the purchase document and the newly learned rule to the exact same oldest party.
      const recorded = await editAndApprove(first, { 'Cước dịch vụ internet': '242' });
      const docParty = await admin(async (c) =>
        (await c.query<{ party_id: string }>(`SELECT party_id FROM ludy_finance.purchase_document WHERE org_id = $1 AND id = $2`, [org.orgId, recorded.documentId])).rows[0]
          ?.party_id,
      );
      expect(docParty).toBe(params.olderPartyId);

      const learned = await admin(async (c) =>
        (
          await c.query<{ id: string; vendor_party_id: string; debit_account: string }>(
            `SELECT id, vendor_party_id, debit_account
               FROM ludy_finance.categorization_rule
              WHERE org_id = $1 AND source_document_id = $2`,
            [org.orgId, recorded.documentId],
          )
        ).rows,
      );
      expect(learned).toEqual([{ id: expect.any(String), vendor_party_id: params.olderPartyId, debit_account: '242' }]);
      const learnedRuleId = learned[0]?.id;

      // The next invoice for the same tax-code-less seller reads its suggestion from that same oldest party's rule.
      const second = await propose(params.secondInvoice, { sellerName: params.sellerName, taxCode: null });
      expect(lineOf((await detail(second)).payload.lines, 'Cước dịch vụ internet')).toMatchObject({
        debitAccount: '242',
        accountRule: { source: 'learned', scope: 'vendor', matchKind: 'description', ruleId: learnedRuleId },
      });
    };

    // 1. Different created_at: newer party inserted first with the smaller id so only created_at ASC picks olderPartyId.
    const [smallerId, largerId] = [randomUUID(), randomUUID()].sort() as [string, string];
    await expectSameOldestParty({
      sellerName: 'CONG TY TRUNG TEN',
      storedOldestName: 'Cong ty Trung Ten',
      firstInvoice: '9201',
      secondInvoice: '9202',
      newerPartyId: smallerId,
      olderPartyId: largerId,
      newerCreatedAt: '2026-10-02T00:00:00Z',
      olderCreatedAt: '2026-10-01T00:00:00Z',
    });

    // 2. Identical created_at: higher id inserted first so only id ASC tie-breaking picks tieSmallerId.
    const [tieSmallerId, tieLargerId] = [randomUUID(), randomUUID()].sort() as [string, string];
    await expectSameOldestParty({
      sellerName: 'CÔNG TY CÙNG THỜI ĐIỂM',
      storedOldestName: 'CÔNG TY CÙNG THỜI ĐIỂM',
      firstInvoice: '9203',
      secondInvoice: '9204',
      newerPartyId: tieLargerId,
      olderPartyId: tieSmallerId,
      newerCreatedAt: '2026-10-01T00:00:00Z',
      olderCreatedAt: '2026-10-01T00:00:00Z',
    });
  });

  it('never picks a party that was merged into another as the same-name party (#5238)', async () => {
    const sellerName = 'CÔNG TY ĐÃ GỘP TRÙNG';
    const mergedId = randomUUID();
    const keptId = randomUUID();
    // The merged duplicate is the OLDER party, so without the filter it would win the oldest-first pick.
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, name, tax_code, source_trust, created_at)
         VALUES ($1, $2, $3, NULL, 'external', '2026-10-01T00:00:00Z'::timestamptz),
                ($1, $4, $3, NULL, 'external', '2026-10-02T00:00:00Z'::timestamptz)`,
        [org.orgId, mergedId, sellerName, keptId],
      );
      await c.query('UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2', [org.orgId, mergedId, keptId]);
    });
    const proposalId = await propose('9205', { sellerName, taxCode: null });
    const recorded = await editAndApprove(proposalId, { 'Cước dịch vụ internet': '242' });
    const docParty = await admin(async (c) =>
      (await c.query<{ party_id: string }>(`SELECT party_id FROM ludy_finance.purchase_document WHERE org_id = $1 AND id = $2`, [org.orgId, recorded.documentId])).rows[0]
        ?.party_id,
    );
    expect(docParty).toBe(keptId);
  });

  it('stores learned rules on the kept canonical party when approving on a merged duplicate and suggests symmetrically (#5349)', async () => {
    const keptId = randomUUID();
    const dupId = randomUUID();
    const keptTaxCode = '0102000019';
    const dupTaxCode = '0102000029';
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, name, tax_code, source_trust)
         VALUES ($1, $2, 'Công ty Giữ Lại', $3, 'external'),
                ($1, $4, 'Công ty Trùng Đã Gộp', $5, 'external')`,
        [org.orgId, keptId, keptTaxCode, dupId, dupTaxCode],
      );
      await c.query('UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2', [org.orgId, dupId, keptId]);
    });

    const dupProposal = await propose('9206', { sellerName: 'Công ty Trùng Đã Gộp', taxCode: dupTaxCode });
    const recorded = await editAndApprove(dupProposal, { 'Cước dịch vụ internet': '242' });
    const docParty = await admin(async (c) =>
      (await c.query<{ party_id: string }>(`SELECT party_id FROM ludy_finance.purchase_document WHERE org_id = $1 AND id = $2`, [org.orgId, recorded.documentId])).rows[0]
        ?.party_id,
    );
    expect(docParty).toBe(dupId);

    const learned = await admin(async (c) =>
      (
        await c.query<{ id: string; vendor_party_id: string; debit_account: string }>(
          `SELECT id, vendor_party_id, debit_account FROM ludy_finance.categorization_rule WHERE org_id = $1 AND source_document_id = $2`,
          [org.orgId, recorded.documentId],
        )
      ).rows,
    );
    expect(learned).toEqual([{ id: expect.any(String), vendor_party_id: keptId, debit_account: '242' }]);
    const ruleId = learned[0]?.id;

    // Both kept and duplicate lookups resolve the same canonical rule.
    const onKept = await detail(await propose('9207', { month: '12/2026', sellerName: 'Công ty Giữ Lại', taxCode: keptTaxCode }));
    expect(lineOf(onKept.payload.lines, 'Cước dịch vụ internet')).toMatchObject({
      debitAccount: '242',
      accountRule: { source: 'learned', scope: 'vendor', matchKind: 'description', ruleId },
    });

    const onDup = await detail(await propose('9208', { month: '01/2027', sellerName: 'Công ty Trùng Đã Gộp', taxCode: dupTaxCode }));
    expect(lineOf(onDup.payload.lines, 'Cước dịch vụ internet')).toMatchObject({
      debitAccount: '242',
      accountRule: { source: 'learned', scope: 'vendor', matchKind: 'description', ruleId },
    });
  });

  it('keeps pre-merge rules on a duplicate party suggesting on the kept party and canonicalizes create (#5349)', async () => {
    const preKeptId = randomUUID();
    const preDupId = randomUUID();
    const preKeptTaxCode = '0102000039';
    const preDupTaxCode = '0102000049';
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, name, tax_code, source_trust)
         VALUES ($1, $2, 'Công ty Gốc Trước Gộp', $3, 'external'),
                ($1, $4, 'Công ty Trùng Trước Gộp', $5, 'external')`,
        [org.orgId, preKeptId, preKeptTaxCode, preDupId, preDupTaxCode],
      ),
    );

    // Learn a description rule and add a keyword rule on preDupId BEFORE it is merged into preKeptId.
    const preRecorded = await editAndApprove(await propose('9209', { sellerName: 'Công ty Trùng Trước Gộp', taxCode: preDupTaxCode }), {
      'Phí quảng cáo': '242',
    });
    const preDescRuleId = await admin(async (c) =>
      (
        await c.query<{ id: string }>(
          `SELECT id FROM ludy_finance.categorization_rule WHERE org_id = $1 AND source_document_id = $2`,
          [org.orgId, preRecorded.documentId],
        )
      ).rows[0]?.id,
    );
    const preKwCreated = await rpc('accountRules/create', owner, { keyword: 'cuoc dich vu', accountCode: '156', vendorPartyId: preDupId });
    expect(preKwCreated).toMatchObject({ status: 200, body: { id: expect.any(String) } });
    const preKwRuleId = String(preKwCreated.body?.id);

    await runtime.execute(
      'kernel.party.mark_duplicate',
      { partyId: preDupId, keepId: preKeptId },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );

    // Looking up the kept party suggests both pre-merge rules learned/created on the merged duplicate.
    const onKept = await detail(await propose('9210', { month: '12/2026', sellerName: 'Công ty Gốc Trước Gộp', taxCode: preKeptTaxCode }));
    expect(lineOf(onKept.payload.lines, 'Cước dịch vụ internet')).toMatchObject({
      debitAccount: '156',
      accountRule: { source: 'learned', scope: 'vendor', matchKind: 'keyword', ruleId: preKwRuleId },
    });
    expect(lineOf(onKept.payload.lines, 'Phí quảng cáo Facebook')).toMatchObject({
      debitAccount: '242',
      accountRule: { source: 'learned', scope: 'vendor', matchKind: 'description', ruleId: preDescRuleId },
    });

    // finance.categorization_rule.create given a duplicate vendorPartyId stores and audits under the kept party.
    const createdViaDup = await rpc('accountRules/create', owner, { keyword: 'quang cao facebook', accountCode: '153', vendorPartyId: preDupId });
    expect(createdViaDup).toMatchObject({ status: 200, body: { id: expect.any(String) } });
    const canonicalRuleId = String(createdViaDup.body?.id);
    const storedRule = await admin(async (c) =>
      (
        await c.query<{ vendor_party_id: string; debit_account: string }>(
          `SELECT vendor_party_id, debit_account FROM ludy_finance.categorization_rule WHERE org_id = $1 AND id = $2`,
          [org.orgId, canonicalRuleId],
        )
      ).rows[0],
    );
    expect(storedRule).toEqual({ vendor_party_id: preKeptId, debit_account: '153' });

    const createAudit = await admin(async (c) =>
      (
        await c.query<{ detail: Record<string, unknown> }>(
          `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.categorization_rule.create' AND outcome = 'ok' AND detail ->> 'ruleId' = $2`,
          [org.orgId, canonicalRuleId],
        )
      ).rows,
    );
    expect(createAudit).toEqual([{ detail: expect.objectContaining({ ruleId: canonicalRuleId, vendorPartyId: preKeptId }) }]);

    // Creating the same keyword on the kept party collides with the canonicalized rule.
    expect(await rpc('accountRules/create', owner, { keyword: 'quang cao facebook', accountCode: '6421', vendorPartyId: preKeptId })).toMatchObject({
      status: 409,
      body: { code: 'RULE_EXISTS' },
    });

    // Nonexistent and cross-org party ids still return 404 PARTY_NOT_FOUND.
    expect(await rpc('accountRules/create', owner, { keyword: 'khong ton tai', accountCode: '6422', vendorPartyId: randomUUID() })).toMatchObject({
      status: 404,
      body: { code: 'PARTY_NOT_FOUND' },
    });
    expect(await rpc('accountRules/create', other, { keyword: 'khac to chuc', accountCode: '6422', vendorPartyId: preDupId }, orgB.slug)).toMatchObject({
      status: 404,
      body: { code: 'PARTY_NOT_FOUND' },
    });
  });

  it('matches empty-name tax-codeless seller via fallback party between lookup and record (#5349)', async () => {
    const firstId = await propose('9211', { sellerName: '', taxCode: null });
    const recorded = await editAndApprove(firstId, { 'Cước dịch vụ internet': '242' });

    const fallbackParty = await admin(async (c) =>
      (
        await c.query<{ id: string; name: string; tax_code: string | null }>(
          `SELECT p.id, p.name, p.tax_code
             FROM ludy_finance.purchase_document d
             JOIN ludy_kernel.party p ON p.org_id = d.org_id AND p.id = d.party_id
            WHERE d.org_id = $1 AND d.id = $2`,
          [org.orgId, recorded.documentId],
        )
      ).rows[0],
    );
    expect(fallbackParty).toEqual({ id: expect.any(String), name: 'Nhà cung cấp chưa rõ tên', tax_code: null });

    const learnedRule = await admin(async (c) =>
      (
        await c.query<{ id: string; vendor_party_id: string }>(
          `SELECT id, vendor_party_id FROM ludy_finance.categorization_rule WHERE org_id = $1 AND source_document_id = $2`,
          [org.orgId, recorded.documentId],
        )
      ).rows[0],
    );
    expect(learnedRule).toEqual({ id: expect.any(String), vendor_party_id: fallbackParty?.id });

    // Next empty/whitespace seller name without tax code matches the same fallback party's learned rule.
    const secondId = await propose('9212', { month: '12/2026', sellerName: '   ', taxCode: null });
    const second = await detail(secondId);
    expect(lineOf(second.payload.lines, 'Cước dịch vụ internet')).toMatchObject({
      debitAccount: '242',
      accountRule: { source: 'learned', scope: 'vendor', matchKind: 'description', ruleId: learnedRule?.id },
    });
  });

  it('handles uppercase party UUIDs on create, single-query tie-breaks, and purchase.record -> learnFromApproval when keepId < partyId (#5622)', async () => {
    const prefix = randomUUID().slice(0, 8);
    const keepId = `${prefix}-0000-4000-8000-0000000000aa`;
    const dupId = `${prefix}-0000-4000-8000-0000000000bb`;
    expect(keepId < dupId).toBe(true);
    const keepTaxCode = '0102000079';
    const dupTaxCode = '0102000089';

    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, name, tax_code, source_trust)
         VALUES ($1, $2, 'Công ty Giữ Lại Hex', $3, 'external'),
                ($1, $4, 'Công ty Trùng Hex', $5, 'external')`,
        [org.orgId, keepId, keepTaxCode, dupId, dupTaxCode],
      ),
    );
    await runtime.execute(
      'kernel.party.mark_duplicate',
      { partyId: dupId, keepId },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );

    // Uppercase hex UUIDs on finance.categorization_rule.create succeed (never 404 PARTY_NOT_FOUND) and resolve to lowercase kept id.
    const createdViaKeptUpper = await rpc('accountRules/create', owner, {
      keyword: 'van phong pham',
      accountCode: '6422',
      vendorPartyId: keepId.toUpperCase(),
    });
    expect(createdViaKeptUpper).toMatchObject({ status: 200, body: { id: expect.any(String) } });

    const createdViaDupUpper = await rpc('accountRules/create', owner, {
      keyword: 'chuyen phat nhanh',
      accountCode: '156',
      vendorPartyId: dupId.toUpperCase(),
    });
    expect(createdViaDupUpper).toMatchObject({ status: 200, body: { id: expect.any(String) } });
    const createdViaDupRuleId = String(createdViaDupUpper.body?.id);

    const storedRows = await admin(async (c) =>
      (
        await c.query<{ id: string; vendor_party_id: string }>(
          `SELECT id, vendor_party_id FROM ludy_finance.categorization_rule WHERE org_id = $1 AND id = ANY($2::uuid[])`,
          [org.orgId, [String(createdViaKeptUpper.body?.id), createdViaDupRuleId]],
        )
      ).rows,
    );
    expect(storedRows).toHaveLength(2);
    for (const row of storedRows) expect(row.vendor_party_id).toBe(keepId);

    const dupAudit = await admin(async (c) =>
      (
        await c.query<{ detail: Record<string, unknown> }>(
          `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.categorization_rule.create' AND outcome = 'ok' AND detail ->> 'ruleId' = $2`,
          [org.orgId, createdViaDupRuleId],
        )
      ).rows[0]?.detail,
    );
    expect(dupAudit).toMatchObject({ ruleId: createdViaDupRuleId, vendorPartyId: keepId });

    // Single-query canonical lookup tie-breaks in favor of the kept party over a pre-merge duplicate rule with a larger id and equal confirmed_at.
    const defaultEntityId = await admin(async (c) =>
      (await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true`, [org.orgId])).rows[0]?.id as string,
    );
    const [smallerRuleId, largerRuleId] = [randomUUID(), randomUUID()].sort() as [string, string];
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.categorization_rule (org_id, id, legal_entity_id, direction, vendor_party_id, match_kind, match_text, label, debit_account, confirmed_at)
         VALUES ($1, $2, $3, 'purchase', $4, 'keyword', 'internet', 'internet kept', '242', '2026-10-05T00:00:00Z'::timestamptz),
                ($1, $5, $3, 'purchase', $6, 'keyword', 'internet', 'internet dup', '156', '2026-10-05T00:00:00Z'::timestamptz)`,
        [org.orgId, smallerRuleId, defaultEntityId, keepId, largerRuleId, dupId],
      ),
    );

    const keptSuggested = await detail(await propose('9213', { sellerName: 'Công ty Giữ Lại Hex', taxCode: keepTaxCode }));
    expect(lineOf(keptSuggested.payload.lines, 'Cước dịch vụ internet')).toMatchObject({
      debitAccount: '242',
      accountRule: { source: 'learned', scope: 'vendor', matchKind: 'keyword', ruleId: smallerRuleId },
    });

    const dupProposalId = await propose('9214', { month: '12/2026', sellerName: 'Công ty Trùng Hex', taxCode: dupTaxCode });
    const dupSuggested = await detail(dupProposalId);
    expect(lineOf(dupSuggested.payload.lines, 'Cước dịch vụ internet')).toMatchObject({
      debitAccount: '242',
      accountRule: { source: 'learned', scope: 'vendor', matchKind: 'keyword', ruleId: smallerRuleId },
    });

    // finance.purchase.record -> learnFromApproval on a merged duplicate with keepId < partyId keeps purchase_document.party_id = dupId and writes rule to keepId.
    const recorded = await editAndApprove(dupProposalId, { 'Phí quảng cáo': '242' });
    const docParty = await admin(async (c) =>
      (await c.query<{ party_id: string }>(`SELECT party_id FROM ludy_finance.purchase_document WHERE org_id = $1 AND id = $2`, [org.orgId, recorded.documentId])).rows[0]
        ?.party_id,
    );
    expect(docParty).toBe(dupId);

    const learned = await admin(async (c) =>
      (
        await c.query<{ id: string; vendor_party_id: string; debit_account: string }>(
          `SELECT id, vendor_party_id, debit_account FROM ludy_finance.categorization_rule WHERE org_id = $1 AND source_document_id = $2`,
          [org.orgId, recorded.documentId],
        )
      ).rows,
    );
    expect(learned).toEqual([{ id: expect.any(String), vendor_party_id: keepId, debit_account: '242' }]);
  });

  describe('learned sales account rules (#1452)', () => {
    let salesOrg = { slug: '', orgId: '' };
    let customerPartyId = '';
    let firstSaleDocId = '';
    let firstSaleRuleId = '';

    const buildInvoiceXml = (
      number: string,
      options: {
        month?: string | undefined;
        sellerName?: string | undefined;
        sellerTaxCode?: string | null | undefined;
        buyerName?: string | undefined;
        buyerTaxCode?: string | null | undefined;
      } = {},
    ) => {
      let xml = FIXTURE.toString('utf8')
        .replace('<SHDon>1234</SHDon>', `<SHDon>${number}</SHDon>`)
        .replace('tháng 9/2026', `tháng ${options.month ?? '9/2026'}`);
      xml = xml.replace(/<NBan>[\s\S]*?<\/NBan>/, (block) => {
        let out = block;
        if (options.sellerName !== undefined) out = out.replace('<Ten>CÔNG TY TNHH DỊCH VỤ MẪU</Ten>', `<Ten>${options.sellerName}</Ten>`);
        if (options.sellerTaxCode === null) out = out.replace('<MST>0101234564</MST>', '');
        else if (options.sellerTaxCode !== undefined) out = out.replace('<MST>0101234564</MST>', `<MST>${options.sellerTaxCode}</MST>`);
        return out;
      });
      xml = xml.replace(/<NMua>[\s\S]*?<\/NMua>/, (block) => {
        let out = block;
        if (options.buyerName !== undefined) out = out.replace('<Ten>CÔNG TY CỔ PHẦN NGƯỜI MUA MẪU</Ten>', `<Ten>${options.buyerName}</Ten>`);
        if (options.buyerTaxCode === null) out = out.replace('<MST>0309876546</MST>', '');
        else if (options.buyerTaxCode !== undefined) out = out.replace('<MST>0309876546</MST>', `<MST>${options.buyerTaxCode}</MST>`);
        return out;
      });
      return new TextEncoder().encode(xml);
    };

    async function proposeSalesOrg(
      number: string,
      options: {
        month?: string | undefined;
        sellerName?: string | undefined;
        sellerTaxCode?: string | null | undefined;
        buyerName?: string | undefined;
        buyerTaxCode?: string | null | undefined;
        legalEntityId?: string | undefined;
      } = {},
    ) {
      const bytes = buildInvoiceXml(number, options);
      const sha256 = sha256Hex(bytes);
      const storageKey = fileKey(salesOrg.orgId, sha256);
      const generation = await store.put(storageKey, bytes);
      const { fileId } = await runtime.execute<{ fileId: string }>(
        'kernel.file.ingest',
        {
          filename: `sale-${number}.xml`,
          contentType: 'application/xml',
          sizeBytes: bytes.byteLength,
          sha256,
          storageKey,
          generation,
          source: 'upload',
          ...(options.legalEntityId ? { legalEntityId: options.legalEntityId } : {}),
        },
        { actor: asUser(owner.userId), orgId: salesOrg.orgId },
      );
      const proposal = await extractAndPropose({ runtime: workerRuntime, store, extractor: null, extract, today: () => '2026-10-13' }, salesOrg.orgId, fileId);
      return String(proposal.proposalId);
    }

    const salesDetail = async (id: string) =>
      (await rpc('inbox/get', owner, { id }, salesOrg.slug)).body as { revision: number; payload: { direction?: string; regime?: string; lines: Line[] } };

    const approveSalesOrg = (id: string, revision: number) =>
      runtime.execute<{ documentId: string; journalEntryId: string }>('kernel.proposal.approve', { acceptUnverifiedSignature: true, id, revision }, {
        actor: asMfa(owner.userId),
        orgId: salesOrg.orgId,
        idempotencyKey: randomUUID(),
      });

    async function editAndApproveSalesOrg(id: string, accounts: Record<string, string>) {
      const before = await salesDetail(id);
      const lineAccounts = Object.entries(accounts).map(([prefix, debitAccount]) => ({ lineNo: lineOf(before.payload.lines, prefix).lineNo, debitAccount }));
      const edited = await rpc('inbox/edit', owner, { id, revision: before.revision, lineAccounts, idempotencyKey: randomUUID() }, salesOrg.slug);
      expect(edited).toMatchObject({ status: 200, body: { changed: true } });
      const revised = await salesDetail(id);
      for (const { lineNo } of lineAccounts) {
        expect(revised.payload.lines.find((l) => l.lineNo === lineNo)?.accountRule).toMatchObject({ source: 'user' });
      }
      return approveSalesOrg(id, revised.revision);
    }

    const salesRulesRows = async (orgId = salesOrg.orgId) =>
      admin(async (c) =>
        (
          await c.query<{
            id: string;
            direction: string;
            vendor_party_id: string | null;
            match_kind: string;
            match_text: string;
            label: string | null;
            debit_account: string;
            confirmed_by: string | null;
            source_document_id: string | null;
          }>(
            `SELECT id, direction, vendor_party_id, match_kind, match_text, label, debit_account, confirmed_by, source_document_id
               FROM ludy_finance.categorization_rule
              WHERE org_id = $1
              ORDER BY direction, match_text`,
            [orgId],
          )
        ).rows,
      );

    beforeAll(async () => {
      const created = await rpc('org/create', owner, { name: 'Công ty Bán hàng Quy tắc', idempotencyKey: randomUUID() }, null);
      salesOrg = { slug: String(created.body?.slug), orgId: String(created.body?.orgId) };
      expect(await rpc('org/setTaxCode', owner, { taxCode: '0101234564' }, salesOrg.slug)).toMatchObject({ status: 200 });
      const invite = await rpc('org/invite', owner, { email: member.email, role: 'member' }, salesOrg.slug, { mfa: true });
      expect(invite.status).toBe(200);
      expect((await rpc('invites/accept', member, { token: String(invite.body?.acceptPath).split('#')[1] }, null)).status).toBe(200);
    });

    it('proposes 511 initially, teaches nothing when unedited, and learns a sale rule with provenance and zero vendor_account_rule when edited', async () => {
      const firstId = await proposeSalesOrg('9301');
      const firstProposal = await salesDetail(firstId);
      expect(firstProposal.payload.direction).toBe('sale');
      expect(lineOf(firstProposal.payload.lines, 'Cước dịch vụ internet')).toMatchObject({ debitAccount: '511', accountRule: { source: 'builtin' } });
      await approveSalesOrg(firstId, firstProposal.revision);
      expect(await salesRulesRows()).toEqual([]);

      const secondId = await proposeSalesOrg('9302');
      const recorded = await editAndApproveSalesOrg(secondId, { 'Cước dịch vụ internet': '5113' });
      firstSaleDocId = recorded.documentId;

      const rows = await salesRulesRows();
      expect(rows).toEqual([
        {
          id: expect.any(String),
          direction: 'sale',
          vendor_party_id: expect.any(String),
          match_kind: 'description',
          match_text: 'cuoc dich vu internet thang',
          label: 'Cước dịch vụ internet tháng 9/2026',
          debit_account: '5113',
          confirmed_by: owner.userId,
          source_document_id: firstSaleDocId,
        },
      ]);
      firstSaleRuleId = rows[0]!.id;
      customerPartyId = rows[0]!.vendor_party_id!;

      // Sales never write a vendor_account_rule row.
      const defaults = await admin(async (c) =>
        (await c.query<{ n: string }>(`SELECT count(*) AS n FROM ludy_finance.vendor_account_rule WHERE org_id = $1`, [salesOrg.orgId])).rows[0]?.n,
      );
      expect(Number(defaults)).toBe(0);

      const audits = await admin(async (c) =>
        (
          await c.query<{ detail: Record<string, unknown> }>(
            `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.purchase.record' AND proposal_id = $2 AND outcome = 'ok'`,
            [salesOrg.orgId, secondId],
          )
        ).rows,
      );
      expect(audits[0]?.detail).toMatchObject({
        direction: 'sale',
        learned_rules: [{ ruleId: firstSaleRuleId, lineNo: 1, account: '5113', created: true }],
      });
    });

    it('proposes the learned sale rule on the customer next invoice and updates provenance plus corrections when overridden', async () => {
      const nextId = await proposeSalesOrg('9303', { month: '11/2026' });
      const nextProposal = await salesDetail(nextId);
      expect(lineOf(nextProposal.payload.lines, 'Cước dịch vụ internet')).toMatchObject({
        debitAccount: '5113',
        reason: 'Theo quy tắc đã học: cùng mặt hàng của khách hàng này',
        accountRule: { source: 'learned', scope: 'vendor', matchKind: 'description', ruleId: firstSaleRuleId },
      });
      expect(lineOf(nextProposal.payload.lines, 'Phí quảng cáo Facebook')).toMatchObject({
        debitAccount: '511',
        accountRule: { source: 'builtin' },
      });

      const corrected = await editAndApproveSalesOrg(nextId, { 'Cước dịch vụ internet': '5118' });
      const listed = (await rpc('accountRules/list', owner, undefined, salesOrg.slug)).body as Array<{
        id: string;
        direction: string;
        accountCode: string;
        corrections: number;
        sourceDocument: { documentId: string } | null;
      }>;
      const updated = listed.find((r) => r.id === firstSaleRuleId);
      expect(updated).toMatchObject({
        direction: 'sale',
        accountCode: '5118',
        corrections: 1,
        sourceDocument: { documentId: corrected.documentId },
      });
    });

    it('matches a customer without a tax code by name for both learning and suggesting', async () => {
      const firstId = await proposeSalesOrg('9304', { buyerName: 'KHÁCH HÀNG KHÔNG MST', buyerTaxCode: null });
      await editAndApproveSalesOrg(firstId, { 'Phí quảng cáo Facebook': '5118' });

      const secondId = await proposeSalesOrg('9305', { month: '12/2026', buyerName: 'Khách hàng không MST', buyerTaxCode: null });
      const secondProposal = await salesDetail(secondId);
      expect(lineOf(secondProposal.payload.lines, 'Phí quảng cáo Facebook')).toMatchObject({
        debitAccount: '5118',
        reason: 'Theo quy tắc đã học: cùng mặt hàng của khách hàng này',
        accountRule: { source: 'learned', scope: 'vendor', matchKind: 'description' },
      });
    });

    it('isolates purchase and sale rules per direction and never applies one direction to the other', async () => {
      // Same party & same keyword can coexist across purchase and sale directions.
      expect(
        await rpc('accountRules/create', owner, { keyword: 'phi dich vu', accountCode: '6422', direction: 'purchase', vendorPartyId: customerPartyId }, salesOrg.slug),
      ).toMatchObject({ status: 200 });
      expect(
        await rpc('accountRules/create', owner, { keyword: 'phi dich vu', accountCode: '5113', direction: 'sale', vendorPartyId: customerPartyId }, salesOrg.slug),
      ).toMatchObject({ status: 200 });

      // Org-wide purchase keyword 'quang cao' -> 6421 must never apply to a sales invoice for customerPartyId.
      expect(await rpc('accountRules/create', owner, { keyword: 'quang cao', accountCode: '6421', direction: 'purchase' }, salesOrg.slug)).toMatchObject({
        status: 200,
      });
      const saleId = await proposeSalesOrg('9306', { month: '12/2026' });
      expect(lineOf((await salesDetail(saleId)).payload.lines, 'Phí quảng cáo Facebook')).toMatchObject({
        debitAccount: '511',
        accountRule: { source: 'builtin' },
      });

      // A purchase invoice from that same counterparty (0309876546) ignores its learned sale rule ('5118' on Cước dịch vụ internet)
      // and gets purchase built-in account '6422'.
      const purchaseId = await proposeSalesOrg('9307', {
        sellerName: 'CÔNG TY CỔ PHẦN NGƯỜI MUA MẪU',
        sellerTaxCode: '0309876546',
        buyerName: 'CÔNG TY TNHH DỊCH VỤ MẪU',
        buyerTaxCode: '0101234564',
      });
      const purchaseProposal = await salesDetail(purchaseId);
      expect(purchaseProposal.payload.direction).toBeUndefined();
      expect(lineOf(purchaseProposal.payload.lines, 'Cước dịch vụ internet')).toMatchObject({
        debitAccount: '6422',
        accountRule: { source: 'builtin' },
      });
    });

    it('validates account rules per direction in settings RPCs, enforces RBAC and DB constraints, and keeps direction immutable', async () => {
      expect(await rpc('accountRules/create', owner, { keyword: 'doanh thu sai', accountCode: '6422', direction: 'sale' }, salesOrg.slug)).toMatchObject({
        status: 422,
        body: { code: 'NOT_REVENUE_ACCOUNT' },
      });
      expect(await rpc('accountRules/create', owner, { keyword: 'chi phi sai', accountCode: '5111', direction: 'purchase' }, salesOrg.slug)).toMatchObject({
        status: 422,
        body: { code: 'REVENUE_ACCOUNT_ON_PURCHASE' },
      });

      const createdSale = await rpc('accountRules/create', owner, { keyword: 'quang cao', accountCode: '711', direction: 'sale' }, salesOrg.slug);
      expect(createdSale).toMatchObject({ status: 200 });
      const createdId = String(createdSale.body?.id);
      expect(await rpc('accountRules/create', owner, { keyword: 'quang cao', accountCode: '5113', direction: 'sale' }, salesOrg.slug)).toMatchObject({
        status: 409,
        body: { code: 'RULE_EXISTS' },
      });

      // Next sales invoice matches the org-wide sales keyword rule ('711').
      const saleMatchedId = await proposeSalesOrg('9308');
      expect(lineOf((await salesDetail(saleMatchedId)).payload.lines, 'Phí quảng cáo Facebook')).toMatchObject({
        debitAccount: '711',
        reason: 'Theo quy tắc đã học: từ khóa "quang cao"',
        accountRule: { source: 'learned', scope: 'org', matchKind: 'keyword', ruleId: createdId },
      });

      // Members can read direction on rules, cannot create or remove sales rules; other org gets 404.
      const memberList = await rpc('accountRules/list', member, undefined, salesOrg.slug);
      expect(memberList.status).toBe(200);
      expect((memberList.body as Array<{ id: string; direction: string }>).find((r) => r.id === createdId)?.direction).toBe('sale');
      expect(await rpc('accountRules/create', member, { keyword: 'khac', accountCode: '5113', direction: 'sale' }, salesOrg.slug)).toMatchObject({ status: 403 });
      expect(await rpc('accountRules/remove', member, { id: createdId }, salesOrg.slug)).toMatchObject({ status: 403 });
      expect(await rpc('accountRules/remove', other, { id: createdId }, orgB.slug)).toMatchObject({ status: 404, body: { code: 'RULE_NOT_FOUND' } });
      expect(await rpc('accountRules/remove', owner, { id: createdId }, salesOrg.slug)).toMatchObject({ status: 200, body: { id: createdId } });

      // DB check & column privilege guard: wrong account-direction pairs fail CHECK, and ludy_tenant cannot UPDATE direction.
      await expect(
        admin((c) =>
          c.query(`INSERT INTO ludy_finance.categorization_rule (org_id, direction, match_kind, match_text, debit_account) VALUES ($1, 'sale', 'keyword', 'db check sale', '6422')`, [
            salesOrg.orgId,
          ]),
        ),
      ).rejects.toThrow(/categorization_rule_direction_account_check/);
      await expect(
        admin((c) =>
          c.query(`INSERT INTO ludy_finance.categorization_rule (org_id, direction, match_kind, match_text, debit_account) VALUES ($1, 'purchase', 'keyword', 'db check pur', '5111')`, [
            salesOrg.orgId,
          ]),
        ),
      ).rejects.toThrow(/categorization_rule_direction_account_check/);

      const client = new pg.Client({ connectionString: new URL(adminUrl).toString() });
      await client.connect();
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL ROLE ludy_tenant');
        await expect(client.query(`UPDATE ludy_finance.categorization_rule SET direction = 'purchase'`)).rejects.toThrow(/permission denied/);
      } finally {
        await client.query('ROLLBACK').catch(() => {});
        await client.end();
      }
    });

    it('learns no sales rule and writes no learned_rules audit entry on a non-user approval', async () => {
      const systemApproveSale = defineCommand({
        name: 'kernel.test_sales_system_approve',
        input: z.object({ proposalId: z.uuid() }),
        risk: 'R3',
        sideEffect: 'financial',
        access: 'system',
        handler: async (ctx, input) => {
          const proposal = await ctx.trx
            .selectFrom('ludy_kernel.proposal')
            .select(['payload'])
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', input.proposalId)
            .forUpdate()
            .executeTakeFirstOrThrow();
          await ctx.trx
            .updateTable('ludy_kernel.proposal')
            .set({ status: 'approved', decided_at: ctx.now, executed_command_id: ctx.commandId })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', input.proposalId)
            .execute();
          const result = await ctx.run<{ documentId: string; journalEntryId: string }>(
            'finance.purchase.record',
            { payload: proposal.payload, acceptFailedChecks: false },
            { proposalId: input.proposalId },
          );
          await ctx.trx
            .updateTable('ludy_kernel.proposal')
            .set({ status: 'executed', result: JSON.stringify(result) })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', input.proposalId)
            .execute();
          return result;
        },
      });
      const systemRuntime = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...financeCommands, systemApproveSale],
        queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
      });

      const id = await proposeSalesOrg('9309', { buyerName: 'KHÁCH HÀNG DUYỆT HỆ THỐNG', buyerTaxCode: null });
      const before = await salesDetail(id);
      const adLineNo = lineOf(before.payload.lines, 'Phí quảng cáo Facebook').lineNo;
      const edited = await rpc('inbox/edit', owner, { id, revision: before.revision, lineAccounts: [{ lineNo: adLineNo, debitAccount: '5113' }], idempotencyKey: randomUUID() }, salesOrg.slug);
      expect(edited).toMatchObject({ status: 200, body: { changed: true } });

      const rulesBefore = await salesRulesRows();
      await systemRuntime.execute(
        'kernel.test_sales_system_approve',
        { proposalId: id },
        { actor: { type: 'system', component: 'test.agent' }, orgId: salesOrg.orgId, idempotencyKey: randomUUID() },
      );
      expect(await salesRulesRows()).toEqual(rulesBefore);
      const audit = await admin(async (c) =>
        (
          await c.query<{ actor_type: string; detail: Record<string, unknown> }>(
            `SELECT actor_type, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.purchase.record' AND proposal_id = $2`,
            [salesOrg.orgId, id],
          )
        ).rows,
      );
      expect(audit[0]).toMatchObject({ actor_type: 'system', detail: { direction: 'sale' } });
      expect(audit[0]?.detail).not.toHaveProperty('learned_rules');
    });

    it('learns nothing on TT99 sales and filters TT133-only revenue rules while keeping TT99-compatible sales rules', async () => {
      const tt99EntityId = await admin(
        async (c) =>
          (
            await c.query<{ id: string }>(
              `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, tax_code, created_by) VALUES ($1, 'Công ty TT99 Bán hàng', 'company', '0312345678', $2) RETURNING id`,
              [salesOrg.orgId, owner.userId],
            )
          ).rows[0]?.id as string,
      );
      await admin((c) =>
        c.query(`INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from) VALUES ($1, $2, 'tt99', '2026.1', '2026-01-01')`, [
          salesOrg.orgId,
          tt99EntityId,
        ]),
      );

      // Approving an edited TT99 sale learns no categorization rule.
      const tt99FirstId = await proposeSalesOrg('9310', { sellerTaxCode: '0312345678', legalEntityId: tt99EntityId });
      const tt99First = await salesDetail(tt99FirstId);
      expect(tt99First.payload.regime).toBe('tt99');
      await editAndApproveSalesOrg(tt99FirstId, { 'Cước dịch vụ internet': '711' });

      const tt99RulesAfterApprove = await admin(async (c) =>
        (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_finance.categorization_rule WHERE org_id = $1 AND legal_entity_id = $2`,
            [salesOrg.orgId, tt99EntityId],
          )
        ).rows,
      );
      expect(tt99RulesAfterApprove).toEqual([]);

      // TT133-only revenue rule ('5113') on tt99EntityId is filtered out on TT99 extraction, while '711' stays offered.
      expect(
        await rpc('accountRules/create', owner, { keyword: 'internet', accountCode: '5113', direction: 'sale', legalEntityId: tt99EntityId }, salesOrg.slug),
      ).toMatchObject({ status: 200 });
      expect(
        await rpc('accountRules/create', owner, { keyword: 'quang cao', accountCode: '711', direction: 'sale', legalEntityId: tt99EntityId }, salesOrg.slug),
      ).toMatchObject({ status: 200 });

      const tt99SecondId = await proposeSalesOrg('9311', { sellerTaxCode: '0312345678', legalEntityId: tt99EntityId });
      const tt99Second = await salesDetail(tt99SecondId);
      expect(lineOf(tt99Second.payload.lines, 'Cước dịch vụ internet')).toMatchObject({
        debitAccount: '511',
        accountRule: { source: 'builtin' },
      });
      expect(lineOf(tt99Second.payload.lines, 'Phí quảng cáo Facebook')).toMatchObject({
        debitAccount: '711',
        accountRule: { source: 'learned', scope: 'org', matchKind: 'keyword' },
      });
    });

    it('canonicalizes merged duplicate customers across learn, create, and suggest (#1452, #5349)', async () => {
      const saleKeptId = randomUUID();
      const saleDupId = randomUUID();
      const saleKeptTaxCode = '0102000059';
      const saleDupTaxCode = '0102000069';
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_kernel.party (org_id, id, name, tax_code, source_trust)
           VALUES ($1, $2, 'Khách hàng Giữ Lại', $3, 'external'),
                  ($1, $4, 'Khách hàng Trùng', $5, 'external')`,
          [salesOrg.orgId, saleKeptId, saleKeptTaxCode, saleDupId, saleDupTaxCode],
        ),
      );

      // Pre-merge keyword rule on saleDupId before merge into saleKeptId.
      const preSaleKw = await rpc(
        'accountRules/create',
        owner,
        { keyword: 'quang cao', accountCode: '5118', direction: 'sale', vendorPartyId: saleDupId },
        salesOrg.slug,
      );
      expect(preSaleKw).toMatchObject({ status: 200, body: { id: expect.any(String) } });
      const preSaleRuleId = String(preSaleKw.body?.id);

      await runtime.execute(
        'kernel.party.mark_duplicate',
        { partyId: saleDupId, keepId: saleKeptId },
        { actor: asUser(owner.userId), orgId: salesOrg.orgId },
      );

      // Lookup on kept party picks up the pre-merge rule from saleDupId.
      const onKeptPre = await salesDetail(await proposeSalesOrg('9312', { buyerName: 'Khách hàng Giữ Lại', buyerTaxCode: saleKeptTaxCode }));
      expect(lineOf(onKeptPre.payload.lines, 'Phí quảng cáo Facebook')).toMatchObject({
        debitAccount: '5118',
        accountRule: { source: 'learned', scope: 'vendor', matchKind: 'keyword', ruleId: preSaleRuleId },
      });

      // Approving an edited line on a sale to the duplicate stores the learned rule under saleKeptId.
      const saleDupProposal = await proposeSalesOrg('9313', { buyerName: 'Khách hàng Trùng', buyerTaxCode: saleDupTaxCode });
      const recordedSale = await editAndApproveSalesOrg(saleDupProposal, { 'Cước dịch vụ internet': '5113' });
      const learnedSale = await admin(async (c) =>
        (
          await c.query<{ id: string; vendor_party_id: string; direction: string }>(
            `SELECT id, vendor_party_id, direction FROM ludy_finance.categorization_rule WHERE org_id = $1 AND source_document_id = $2`,
            [salesOrg.orgId, recordedSale.documentId],
          )
        ).rows,
      );
      expect(learnedSale).toEqual([{ id: expect.any(String), vendor_party_id: saleKeptId, direction: 'sale' }]);
      const learnedSaleRuleId = learnedSale[0]?.id;

      // Both kept and duplicate lookups suggest the newly learned canonical rule.
      const onKeptAfter = await salesDetail(
        await proposeSalesOrg('9314', { month: '12/2026', buyerName: 'Khách hàng Giữ Lại', buyerTaxCode: saleKeptTaxCode }),
      );
      expect(lineOf(onKeptAfter.payload.lines, 'Cước dịch vụ internet')).toMatchObject({
        debitAccount: '5113',
        accountRule: { source: 'learned', scope: 'vendor', matchKind: 'description', ruleId: learnedSaleRuleId },
      });

      const onDupAfter = await salesDetail(
        await proposeSalesOrg('9315', { month: '01/2027', buyerName: 'Khách hàng Trùng', buyerTaxCode: saleDupTaxCode }),
      );
      expect(lineOf(onDupAfter.payload.lines, 'Cước dịch vụ internet')).toMatchObject({
        debitAccount: '5113',
        accountRule: { source: 'learned', scope: 'vendor', matchKind: 'description', ruleId: learnedSaleRuleId },
      });

      // Creating a sales keyword rule targeting the duplicate party stores under saleKeptId.
      const createdSaleViaDup = await rpc(
        'accountRules/create',
        owner,
        { keyword: 'tu van', accountCode: '5113', direction: 'sale', vendorPartyId: saleDupId },
        salesOrg.slug,
      );
      expect(createdSaleViaDup).toMatchObject({ status: 200, body: { id: expect.any(String) } });
      const storedSaleParty = await admin(async (c) =>
        (
          await c.query<{ vendor_party_id: string }>(
            `SELECT vendor_party_id FROM ludy_finance.categorization_rule WHERE org_id = $1 AND id = $2`,
            [salesOrg.orgId, String(createdSaleViaDup.body?.id)],
          )
        ).rows[0]?.vendor_party_id,
      );
      expect(storedSaleParty).toBe(saleKeptId);
    });

    it('matches empty-name tax-codeless customer via fallback party between lookup and record (#1452, #5349)', async () => {
      const firstId = await proposeSalesOrg('9316', { buyerName: '', buyerTaxCode: null });
      const recorded = await editAndApproveSalesOrg(firstId, { 'Phí quảng cáo Facebook': '5118' });

      const fallbackCustomer = await admin(async (c) =>
        (
          await c.query<{ id: string; name: string; tax_code: string | null }>(
            `SELECT p.id, p.name, p.tax_code
               FROM ludy_finance.purchase_document d
               JOIN ludy_kernel.party p ON p.org_id = d.org_id AND p.id = d.party_id
              WHERE d.org_id = $1 AND d.id = $2`,
            [salesOrg.orgId, recorded.documentId],
          )
        ).rows[0],
      );
      expect(fallbackCustomer).toEqual({ id: expect.any(String), name: 'Khách hàng chưa rõ tên', tax_code: null });

      const learnedRule = await admin(async (c) =>
        (
          await c.query<{ id: string; vendor_party_id: string }>(
            `SELECT id, vendor_party_id FROM ludy_finance.categorization_rule WHERE org_id = $1 AND source_document_id = $2`,
            [salesOrg.orgId, recorded.documentId],
          )
        ).rows[0],
      );
      expect(learnedRule).toEqual({ id: expect.any(String), vendor_party_id: fallbackCustomer?.id });

      const secondId = await proposeSalesOrg('9317', { month: '12/2026', buyerName: '   ', buyerTaxCode: null });
      const second = await salesDetail(secondId);
      expect(lineOf(second.payload.lines, 'Phí quảng cáo Facebook')).toMatchObject({
        debitAccount: '5118',
        accountRule: { source: 'learned', scope: 'vendor', matchKind: 'description', ruleId: learnedRule?.id },
      });
    });
  });
});
