// SPDX-License-Identifier: AGPL-3.0-only
// Contacts of the CRM on PostgreSQL 17 (CRM slice 1, step K4, #2228): a person or a company added by hand, a duplicate tax
// code refused with the existing party named, search without Vietnamese marks ("nguyen" finds "Nguyễn") and through the
// phone key, the TypeScript and SQL phone keys agreeing on every case of one table, filters and sorts as a saved view
// stores them, cursor paging that lists every contact once, and the isolation of orgs and roles. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL)
// to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { PHONE_KEY_CASES, type ContactPage, type FilterAst } from '@ludy/kernel-contract';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { Runtime } from '@ludy/kernel-runtime';

import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('contacts on PostgreSQL (CRM K4, #2228)', () => {
  const dbName = `ludy_test_contacts_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let worker: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  async function person(name: string) {
    return upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@contacts.test`, name: null });
  }
  type Org = { orgId: string; owner: string; admin: string; lan: string; viewer: string };
  async function org(): Promise<Org> {
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const o = { orgId, owner, admin: await person('admin'), lan: await person('lan'), viewer: await person('viewer') };
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')", [orgId, o.admin, o.lan, o.viewer]),
    );
    return o;
  }
  const exec = <O>(o: Org, user: string, name: string, input: unknown) => rt.execute<O>(name, input, { actor: asUser(user), orgId: o.orgId });
  const create = (o: Org, user: string, input: Record<string, unknown>) => exec<{ partyId: string; version: number }>(o, user, 'kernel.party.create', { kind: 'person', ...input });
  const list = (o: Org, user: string, input: Record<string, unknown> = {}) => rt.query<ContactPage>('crm.contact.list', input, { actor: asUser(user), orgId: o.orgId });
  const names = async (o: Org, user: string, input: Record<string, unknown> = {}) => (await list(o, user, input)).items.map((c) => c.name);
  const all = (...conditions: FilterAst['all']): { filters: FilterAst } => ({ filters: { v: 1, all: conditions } });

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
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...crmCommands], queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries] });
  });

  afterAll(async () => {
    await workerPool?.end();
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  async function liveAgent(o: Org) {
    const installed = await rt.execute<{ agentId: string; positionId: string }>(
      'kernel.agent.template.install',
      { templateKey: 'crm.scheduler' },
      { actor: asMfa(o.owner), orgId: o.orgId },
    );
    await rt.execute(
      'kernel.task.create',
      { title: 'Wake scheduler for test', assigneePositionId: installed.positionId },
      { actor: asUser(o.owner), orgId: o.orgId },
    );
    const started = await worker.execute<{ runId: string | null }>(
      'kernel.agent.run.start',
      { agentId: installed.agentId },
      { actor: { type: 'system' as const, component: 'kernel.agent' }, orgId: o.orgId },
    );
    expect(started.runId).toMatch(/^[0-9a-f-]{36}$/);
    return { type: 'agent' as const, agentId: installed.agentId, runId: started.runId as string };
  }

  it('gives every phone of the one table of cases the same key in SQL as in TypeScript', async () => {
    // The TypeScript side runs the same table in packages/kernel-contract/test/phone.test.ts.
    const keys = await admin(async (c) => {
      const out: Array<string | null> = [];
      for (const [phone] of PHONE_KEY_CASES) out.push((await c.query<{ k: string | null }>('SELECT ludy_kernel.phone_key($1) AS k', [phone])).rows[0]?.k ?? null);
      return out;
    });
    expect(keys).toEqual(PHONE_KEY_CASES.map(([, key]) => key));
    // No phone, no key.
    expect((await admin((c) => c.query<{ k: string | null }>('SELECT ludy_kernel.phone_key(NULL) AS k'))).rows[0]?.k).toBeNull();
  });

  it('backs the party phone key with an expression index the planner can use, and lets tenants call the function', async () => {
    const o = await org();
    await create(o, o.lan, { name: 'Có số', phone: '0912 345 678' });
    const plan = await admin(async (c) => {
      await c.query('SET enable_seqscan = off');
      return (
        await c.query<{ 'QUERY PLAN': string }>(`EXPLAIN SELECT id FROM ludy_kernel.party WHERE org_id = $1 AND ludy_kernel.phone_key(phone) = '0912345678'`, [o.orgId])
      ).rows
        .map((r) => r['QUERY PLAN'])
        .join('\n');
    });
    expect(plan).toMatch(/party_phone_key(?:_pattern)?_idx/);
    const executable = await admin((c) =>
      c.query<{ ok: boolean }>("SELECT has_function_privilege('ludy_tenant', 'ludy_kernel.phone_key(text)', 'EXECUTE') AS ok, has_function_privilege('public', 'ludy_kernel.phone_key(text)', 'EXECUTE') AS pub"),
    );
    expect(executable.rows[0]).toMatchObject({ ok: true, pub: false });
    // The stored phone is never rewritten.
    expect((await admin((c) => c.query<{ phone: string }>('SELECT phone FROM ludy_kernel.party WHERE org_id = $1', [o.orgId]))).rows[0]?.phone).toBe('0912 345 678');
  });

  it('uses party_contact_search_idx and party_phone_key_pattern_idx for contact search and phone prefix queries', async () => {
    const o = await org();
    await create(o, o.lan, { kind: 'organization', name: 'Công ty Nguyễn Hoàng', email: 'hoang@example.vn', phone: '0912 345 678', taxCode: '0101234567' });
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, kind, name, email, phone)
         SELECT $1, 'person', 'Khách hàng ' || g, 'khach' || g || '@example.test', '098' || lpad(g::text, 7, '0')
         FROM generate_series(1, 2000) g`,
        [o.orgId],
      );
      await c.query('VACUUM ANALYZE ludy_kernel.party');
    });
    const plans = await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL enable_seqscan = off');
      const phonePrefix = (
        await c.query<{ 'QUERY PLAN': string }>(
          `EXPLAIN SELECT p.id FROM ludy_kernel.party p WHERE p.org_id = $1 AND p.phone IS NOT NULL AND ludy_kernel.phone_key(p.phone) LIKE $2`,
          [o.orgId, '0912345%'],
        )
      ).rows
        .map((r) => r['QUERY PLAN'])
        .join('\n');
      const textSearch = (
        await c.query<{ 'QUERY PLAN': string }>(
          `EXPLAIN SELECT p.id FROM ludy_kernel.party p
           WHERE p.org_id = $1 AND p.duplicate_of IS NULL
             AND ludy_kernel.search_vector(p.name || ' ' || COALESCE(p.email, '') || ' ' || COALESCE(p.phone, '') || ' ' || COALESCE(p.tax_code, '')) @@ ludy_kernel.search_query($2)`,
          [o.orgId, 'nguyen'],
        )
      ).rows
        .map((r) => r['QUERY PLAN'])
        .join('\n');
      const combinedSearch = (
        await c.query<{ 'QUERY PLAN': string }>(
          `EXPLAIN SELECT p.id FROM ludy_kernel.party p
           WHERE p.org_id = $1 AND p.duplicate_of IS NULL
             AND (
               ludy_kernel.search_vector(p.name || ' ' || COALESCE(p.email, '') || ' ' || COALESCE(p.phone, '') || ' ' || COALESCE(p.tax_code, '')) @@ ludy_kernel.search_query($2)
               OR (p.phone IS NOT NULL AND ludy_kernel.phone_key(p.phone) LIKE $3)
             )`,
          [o.orgId, '0912 345', '0912345%'],
        )
      ).rows
        .map((r) => r['QUERY PLAN'])
        .join('\n');
      await c.query('ROLLBACK');
      return { phonePrefix, textSearch, combinedSearch };
    });
    console.info('[contacts EXPLAIN phonePrefix]\n' + plans.phonePrefix);
    console.info('[contacts EXPLAIN textSearch]\n' + plans.textSearch);
    console.info('[contacts EXPLAIN combinedSearch]\n' + plans.combinedSearch);
    expect(plans.phonePrefix).toContain('party_phone_key_pattern_idx');
    expect(plans.textSearch).toContain('party_contact_search_idx');
    expect(plans.combinedSearch).toContain('party_contact_search_idx');
    expect(plans.combinedSearch).toContain('party_phone_key_pattern_idx');
  });

  it('adds a person or a company by hand, checked as an edit is, and refuses a used tax code naming the party', async () => {
    const o = await org();
    const made = await create(o, o.lan, { kind: 'organization', name: '  Công ty  TNHH Nguyễn  ', taxCode: '0101234567', address: '12 Lê Lợi, Hà Nội', email: 'lien-he@example.com', phone: '+84 912 345 678' });
    const row = (await admin((c) => c.query('SELECT * FROM ludy_kernel.party WHERE org_id = $1 AND id = $2', [o.orgId, made.partyId]))).rows[0];
    expect(row).toMatchObject({ kind: 'organization', name: 'Công ty TNHH Nguyễn', tax_code: '0101234567', address: '12 Lê Lợi, Hà Nội', email: 'lien-he@example.com', phone: '+84 912 345 678', source_trust: 'user', version: 1 });
    expect(made.version).toBe(1);
    // Only a name is needed.
    await expect(create(o, o.lan, { name: 'Trần Văn B' })).resolves.toMatchObject({ version: 1 });
    // The same checks as an edit.
    await expect(create(o, o.lan, { name: '   ' })).rejects.toMatchObject({ code: 'INVALID_PARTY_NAME', status: 422 });
    await expect(create(o, o.lan, { name: 'x'.repeat(301) })).rejects.toMatchObject({ code: 'INVALID_PARTY_NAME' });
    await expect(create(o, o.lan, { name: 'A', email: 'không-phải-email' })).rejects.toMatchObject({ code: 'INVALID_EMAIL' });
    await expect(create(o, o.lan, { name: 'A', phone: 'gọi tôi' })).rejects.toMatchObject({ code: 'INVALID_PHONE' });
    await expect(create(o, o.lan, { name: 'A', taxCode: '12345' })).rejects.toMatchObject({ code: 'INVALID_TAX_CODE' });
    await expect(create(o, o.lan, { name: 'A', address: 'x'.repeat(600) })).rejects.toMatchObject({ code: 'INVALID_ADDRESS' });
    await expect(create(o, o.lan, { kind: 'company', name: 'A' })).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
    // A used tax code refuses and names the existing party, written with or without the formatting.
    const dup = await create(o, o.admin, { name: 'Bản sao', taxCode: '0101234567' }).catch((e: unknown) => e);
    expect(dup).toMatchObject({ code: 'PARTY_TAX_CODE_TAKEN', status: 409, details: { partyId: made.partyId, name: 'Công ty TNHH Nguyễn' } });
    expect((dup as Error).message).toContain('Công ty TNHH Nguyễn');
    // Two at once with a new tax code: one is made, the other refused, never two.
    const both = await Promise.allSettled([create(o, o.lan, { name: 'Cùng lúc A', taxCode: '0309876543' }), create(o, o.admin, { name: 'Cùng lúc B', taxCode: '0309876543' })]);
    expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(both.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: 'PARTY_TAX_CODE_TAKEN' } });
    expect((await admin((c) => c.query("SELECT count(*)::int AS n FROM ludy_kernel.party WHERE org_id = $1 AND tax_code = '0309876543'", [o.orgId]))).rows[0]?.n).toBe(1);
    // Another org may use the same tax code.
    const other = await org();
    await expect(create(other, other.owner, { name: 'Ở tổ chức khác', taxCode: '0101234567' })).resolves.toBeTruthy();

    // A conflict with an existing person's tax code (national ID, #2255) returns a generic 409 without naming or identifying that person.
    const secretPerson = await create(o, o.lan, { kind: 'person', name: 'Nguyễn Thị Bí Mật', taxCode: '012345678901' });
    for (const kind of ['person', 'organization'] as const) {
      const personDup = await create(o, o.admin, { kind, name: 'Bản sao cá nhân', taxCode: '012345678901' }).catch((e: unknown) => e);
      expect(personDup).toMatchObject({ code: 'PARTY_TAX_CODE_TAKEN', status: 409 });
      expect((personDup as { details?: unknown }).details).toBeUndefined();
      expect((personDup as Error).message).not.toContain('Nguyễn Thị Bí Mật');
      expect((personDup as Error).message).not.toContain(secretPerson.partyId);
    }
  });

  it('lets owners, admins and members add contacts, never viewers or agents, and keeps names and contact details out of the audit row', async () => {
    const o = await org();
    await create(o, o.owner, { name: 'Do chủ' });
    await create(o, o.admin, { name: 'Do quản trị' });
    await create(o, o.lan, { name: 'Do thành viên' });
    await expect(create(o, o.viewer, { name: 'Do người xem' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const agent = await liveAgent(o);
    await expect(worker.execute('kernel.party.create', { kind: 'person', name: 'Do máy' }, { actor: agent, orgId: o.orgId })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
      details: { rule: 'agent_access' },
    });
    expect((await admin((c) => c.query("SELECT count(*)::int AS n FROM ludy_kernel.party WHERE org_id = $1 AND name LIKE 'Do %'", [o.orgId]))).rows[0]?.n).toBe(3);

    const made = await create(o, o.lan, { kind: 'organization', name: 'Công ty Bí Mật', taxCode: '0108888880', address: '9 Phố Bí Mật', email: 'bi-mat@example.vn', phone: '0988 777 777' });
    const audit = (await admin((c) => c.query<{ detail: unknown; command: string }>("SELECT command, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.party.create' AND detail ->> 'partyId' = $2", [o.orgId, made.partyId]))).rows;
    expect(audit).toHaveLength(1);
    const detail = JSON.stringify(audit[0]?.detail);
    for (const secret of ['Bí Mật', '0108888880', 'bi-mat@example.vn', '0988', '9 Phố']) expect(detail).not.toContain(secret);
    expect(audit[0]?.detail).toMatchObject({ partyId: made.partyId, kind: 'organization', fields: ['name', 'taxCode', 'address', 'email', 'phone'] });
    // The party's timeline says it was added, with fixed text.
    const activity = (await admin((c) => c.query<{ summary: string }>("SELECT summary FROM ludy_kernel.activity WHERE org_id = $1 AND record_id = $2 AND kind = 'party.created'", [o.orgId, made.partyId]))).rows;
    expect(activity).toEqual([{ summary: 'Thêm liên hệ' }]);
  });

  it('shows a contact’s timeline, oldest first and in fixed words, to every role of its org only', async () => {
    const o = await org();
    const other = await org();
    const made = await create(o, o.lan, { name: 'Có lịch sử', phone: '0912 345 678' });
    await exec(o, o.admin, 'kernel.party.update', { partyId: made.partyId, version: made.version, name: 'Có lịch sử mới', taxCode: null, address: null, email: null, phone: '0912 345 678' });
    const timeline = (org_: Org, user: string, partyId: string) => rt.query<{ items: Array<{ kind: string; summary: string; actorType: string }>; more: boolean }>('kernel.party.timeline', { partyId }, { actor: asUser(user), orgId: org_.orgId });
    const got = await timeline(o, o.viewer, made.partyId);
    expect(got.items.map((e) => [e.kind, e.summary, e.actorType])).toEqual([
      ['party.created', 'Thêm liên hệ', 'user'],
      ['party.updated', 'Đổi tên', 'user'],
    ]);
    expect(got.more).toBe(false);
    // The summaries are fixed words: no name or contact detail.
    expect(JSON.stringify(got)).not.toContain('0912');
    // Another org cannot read it, and an unknown contact is not found.
    await expect(timeline(other, other.owner, made.partyId)).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });
    await expect(timeline(o, o.lan, randomUUID())).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND' });
  });

  describe('the list', () => {
    let o: Org;
    let other: Org;
    beforeAll(async () => {
      o = await org();
      other = await org();
      await create(o, o.lan, { kind: 'organization', name: 'Công ty Nguyễn Hoàng', taxCode: '0101234567', email: 'kinh.doanh@example.com', phone: '+84 912 345 678' });
      await create(o, o.lan, { name: 'Trần Văn B', phone: '0903 000 000' });
      await create(o, o.lan, { name: 'Lê Thị Cúc', email: 'cuc@example.vn' });
      await create(o, o.lan, { kind: 'organization', name: 'Đặng Gia Hưng', taxCode: '0109999999', address: 'Hải Phòng' });
      await create(o, o.lan, { name: 'Phạm Thị D' });
      await create(other, other.owner, { name: 'Nguyễn của tổ chức khác', phone: '0912 345 678' });
    });

    it('lists the contacts by name, every role the same, and none of another org', async () => {
      const expected = ['Công ty Nguyễn Hoàng', 'Lê Thị Cúc', 'Phạm Thị D', 'Trần Văn B', 'Đặng Gia Hưng'];
      const got = await names(o, o.lan);
      expect([...got].sort()).toEqual([...expected].sort());
      expect(await names(o, o.viewer)).toEqual(got);
      expect(await names(o, o.owner)).toEqual(got);
      expect(await names(other, other.owner)).toEqual(['Nguyễn của tổ chức khác']);
      const first = (await list(o, o.lan)).items.find((c) => c.name === 'Công ty Nguyễn Hoàng');
      expect(first).toEqual({
        id: expect.any(String),
        kind: 'organization',
        name: 'Công ty Nguyễn Hoàng',
        taxCode: '0101234567',
        address: null,
        email: 'kinh.doanh@example.com',
        phone: '+84 912 345 678',
        jobTitle: null,
        website: null,
        version: 1,
        createdAt: expect.any(String),
        company: null,
        peopleCount: 0,
        openDeals: 0,
        referrals: { customers: 0, won: 0 },
        loyalty: {
          tierCode: 'member',
          tierName: 'Thành viên',
          accentColor: 'slate',
          ltvTotal: '0',
          windowSpend: '0',
          orderCount: 0,
          windowOrderCount: 0,
          currency: 'VND',
          isRepeatBuyer: false,
          isManualOverride: false,
          nextTierCode: 'silver',
          nextTierName: 'Bạc',
          amountToNextTier: '5000000',
          progressPct: 0,
        },
        actorOrigin: 'ui',
        tainted: false,
      });
    });

    it('finds "Nguyễn" by typing "nguyen", whatever the case, marks or punctuation', async () => {
      expect(await names(o, o.lan, all({ field: 'search', op: 'contains', value: 'nguyen' }))).toEqual(['Công ty Nguyễn Hoàng']);
      expect(await names(o, o.lan, all({ field: 'search', op: 'contains', value: 'NGUYỄN' }))).toEqual(['Công ty Nguyễn Hoàng']);
      expect(await names(o, o.lan, all({ field: 'search', op: 'contains', value: 'le thi cuc' }))).toEqual(['Lê Thị Cúc']);
      expect(await names(o, o.lan, all({ field: 'search', op: 'contains', value: 'dang gia' }))).toEqual(['Đặng Gia Hưng']);
      expect(await names(o, o.lan, all({ field: 'search', op: 'contains', value: 'đặng' }))).toEqual(['Đặng Gia Hưng']);
      expect(await names(o, o.lan, all({ field: 'search', op: 'contains', value: 'xyz' }))).toEqual([]);
      // The email, the tax code and the phone are searched too, and a wildcard is a character.
      expect(await names(o, o.lan, all({ field: 'search', op: 'contains', value: 'cuc@example' }))).toEqual(['Lê Thị Cúc']);
      expect(await names(o, o.lan, all({ field: 'search', op: 'contains', value: '0109999' }))).toEqual(['Đặng Gia Hưng']);
      expect(await names(o, o.lan, all({ field: 'search', op: 'contains', value: '%' }))).toEqual([]);
    });

    it('finds a phone number written any way through its key', async () => {
      for (const typed of ['0912 345 678', '+84 912 345 678', '84912345678', '0912345', '+84 912 345', '0084 912']) {
        expect(await names(o, o.lan, all({ field: 'search', op: 'contains', value: typed })), typed).toEqual(['Công ty Nguyễn Hoàng']);
      }
      expect(await names(o, o.lan, all({ field: 'search', op: 'contains', value: '0903000' }))).toEqual(['Trần Văn B']);
      // Another org's contact with the same phone is not listed.
      expect(await names(o, o.lan, all({ field: 'search', op: 'contains', value: '0912 345 678' }))).not.toContain('Nguyễn của tổ chức khác');
    });

    it('filters by kind and by what is recorded', async () => {
      expect([...(await names(o, o.lan, all({ field: 'kind', op: 'is', value: 'organization' })))].sort()).toEqual(['Công ty Nguyễn Hoàng', 'Đặng Gia Hưng']);
      expect(await names(o, o.lan, all({ field: 'has_email', op: 'is', value: true, }))).toHaveLength(2);
      expect(await names(o, o.lan, all({ field: 'has_phone', op: 'is', value: true }))).toHaveLength(2);
      expect(await names(o, o.lan, all({ field: 'has_tax_code', op: 'is', value: false }))).toHaveLength(3);
      // Deals (K1): a contact has an open deal while one of its deals is in an open stage, not once it is won or lost.
      expect(await names(o, o.lan, all({ field: 'has_open_deal', op: 'is', value: true }))).toEqual([]);
      expect(await names(o, o.lan, all({ field: 'has_open_deal', op: 'is', value: false }))).toHaveLength(5);
      const stages = await exec<Array<{ id: string; kind: string }>>(o, o.lan, 'crm.pipeline.setup', {});
      const trans = (await list(o, o.lan, all({ field: 'search', op: 'contains', value: 'Trần Văn B' }))).items[0];
      const cuc = (await list(o, o.lan, all({ field: 'search', op: 'contains', value: 'Lê Thị Cúc' }))).items[0];
      const open = stages.find((s) => s.kind === 'open');
      const won = stages.find((s) => s.kind === 'won');
      // A deal starts in an open stage; Cúc's is won at once.
      const deal = (partyId: string | undefined, title: string) =>
        exec<{ id: string; version: number }>(o, o.lan, 'crm.deal.create', { partyId, title, amount: '1000000', expectedClose: null, ...(open ? { stageId: open.id } : {}) });
      const opened = await deal(trans?.id, 'Báo giá cho Trần Văn B');
      const closed = await deal(cuc?.id, 'Đã chốt với Lê Thị Cúc');
      await exec(o, o.lan, 'crm.deal.move', { dealId: closed.id, version: closed.version, stageId: won?.id });
      expect(await names(o, o.lan, all({ field: 'has_open_deal', op: 'is', value: true }))).toEqual(['Trần Văn B']);
      expect(await names(o, o.lan, all({ field: 'has_open_deal', op: 'is', value: false }))).toHaveLength(4);
      // Won and lost deals are not open: the contact leaves the list once its only open deal is won.
      await exec(o, o.lan, 'crm.deal.move', { dealId: opened.id, version: opened.version, stageId: won?.id });
      expect(await names(o, o.lan, all({ field: 'has_open_deal', op: 'is', value: true }))).toEqual([]);
      // Another org's deals never count here.
      expect(await names(other, other.owner, all({ field: 'has_open_deal', op: 'is', value: true }))).toEqual([]);
      expect(await names(o, o.lan, all({ field: 'created', op: 'within_last_days', value: 1 }))).toHaveLength(5);
      // Conditions are ANDed.
      expect(await names(o, o.lan, all({ field: 'kind', op: 'is', value: 'organization' }, { field: 'has_email', op: 'is', value: true }))).toEqual(['Công ty Nguyễn Hoàng']);
    });

    it('applies a saved view of the contacts, and a view cannot widen what the member reads', async () => {
      const view = await exec<{ viewId: string }>(o, o.lan, 'kernel.saved_view.save', {
        scope: 'crm.party',
        name: 'Công ty có email',
        filters: { v: 1, all: [{ field: 'kind', op: 'is', value: 'organization' }, { field: 'has_email', op: 'is', value: true }] },
        sort: { field: 'name', dir: 'desc' },
        shared: true,
      });
      const views = await rt.query<Array<{ id: string; filters: FilterAst; sort: { field: string; dir: 'asc' | 'desc' } | null }>>('kernel.saved_view.list', { scope: 'crm.party' }, { actor: asUser(o.viewer), orgId: o.orgId });
      const stored = views.find((v) => v.id === view.viewId);
      // A viewer opens the shared view: the same contacts as the filter typed by hand.
      expect(await names(o, o.viewer, { filters: stored?.filters, sort: stored?.sort })).toEqual(['Công ty Nguyễn Hoàng']);
      // Another org applying it lists its own contacts, never ours.
      expect(await names(other, other.owner, { filters: stored?.filters, sort: stored?.sort })).toEqual([]);
      expect(await names(other, other.owner, { filters: { v: 1, all: [{ field: 'search', op: 'contains', value: 'nguyen' }] } })).toEqual(['Nguyễn của tổ chức khác']);
    });

    it('sorts by name, creation and change, either way, and pages by cursor listing every contact once', async () => {
      const asc = await names(o, o.lan, { sort: { field: 'name', dir: 'asc' } });
      expect(await names(o, o.lan, { sort: { field: 'name', dir: 'desc' } })).toEqual([...asc].reverse());
      const created = await names(o, o.lan, { sort: { field: 'created', dir: 'asc' } });
      expect(created[0]).toBe('Công ty Nguyễn Hoàng');
      expect(created.at(-1)).toBe('Phạm Thị D');
      expect(await names(o, o.lan, { sort: { field: 'created', dir: 'desc' } })).toEqual([...created].reverse());
      expect(await names(o, o.lan, { sort: { field: 'updated', dir: 'desc' } })).toHaveLength(5);
      for (const sort of [{ field: 'name', dir: 'asc' }, { field: 'name', dir: 'desc' }, { field: 'created', dir: 'desc' }, { field: 'updated', dir: 'asc' }]) {
        const seen: string[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < 10; page++) {
          const got = await list(o, o.lan, { sort, limit: 2, ...(cursor ? { cursor } : {}) });
          expect(got.items.length).toBeLessThanOrEqual(2);
          seen.push(...got.items.map((c) => c.name));
          if (got.next === null) break;
          cursor = got.next;
        }
        expect(seen, JSON.stringify(sort)).toEqual(await names(o, o.lan, { sort }));
        expect(new Set(seen).size).toBe(5);
      }
      // A page stays stable while a contact is added: the next page never repeats one already shown.
      const first = await list(o, o.lan, { limit: 2, sort: { field: 'name', dir: 'asc' } });
      await create(o, o.lan, { name: 'Aaa vừa thêm' });
      const second = await list(o, o.lan, { limit: 2, sort: { field: 'name', dir: 'asc' }, cursor: first.next as string });
      expect(second.items.map((c) => c.name).filter((n) => first.items.some((f) => f.name === n))).toEqual([]);
    });

    it('pages through contacts with the longest names, and refuses a forged cursor with 422', async () => {
      const long = await org();
      const stem = 'CÔNG TY CỔ PHẦN ĐẦU TƯ XÂY DỰNG VÀ PHÁT TRIỂN HẠ TẦNG ĐÔ THỊ NGUYỄN TRẦN LÊ PHẠM '.repeat(3).slice(0, 290);
      for (const [i, letter] of ['A', 'B', 'C'].entries()) await create(long, long.lan, { kind: 'organization', name: `${stem}${letter}${i}` });
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 5; page++) {
        const got = await list(long, long.lan, { limit: 1, ...(cursor ? { cursor } : {}) });
        seen.push(...got.items.map((c) => c.name));
        // The cursor carries the last name, 290 characters of Vietnamese here, and stays inside the input's limit.
        if (got.next !== null) expect(got.next.length).toBeLessThan(2000);
        if (got.next === null) break;
        cursor = got.next;
      }
      expect(seen).toHaveLength(3);
      expect(new Set(seen).size).toBe(3);
      // A cursor made up by hand: not an id, an id of nothing, another org's contact, or a valid one for another sort.
      const forge = (payload: object) => Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
      const mine = (await list(long, long.lan)).items[0];
      const theirs = (await list(other, other.owner)).items[0];
      const refused = (cursor: string, sort?: object) => expect(list(long, long.lan, { cursor, ...(sort ? { sort } : {}) })).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
      for (const id of ['-'.repeat(36), "'; DROP TABLE ludy_kernel.party; --", 'không-phải-id']) await refused(forge({ f: 'name', d: 'asc', id, v: 'x' }));
      await refused(forge({ f: 'name', d: 'asc', id: mine?.id }));
      // A value that is not a time the server wrote never reaches a cast; a made-up name only narrows this org's list.
      for (const v of ['2026-13-45T00:00:00.000000Z', '2026-11-01 00:00:00+00', '2026-11-01T25:00:00.000000Z', "1'; DROP TABLE x; --"]) {
        await refused(forge({ f: 'created', d: 'asc', id: mine?.id, v }), { field: 'created', dir: 'asc' });
      }
      // The same id with a sort the cursor did not come from, and a cursor too long for the input.
      await refused(forge({ f: 'created', d: 'asc', id: mine?.id, v: 'x' }));
      await refused('x'.repeat(2001));
      // A foreign contact's id only names a position: nothing of that org is read or listed.
      const foreign = await list(long, long.lan, { cursor: forge({ f: 'name', d: 'asc', id: theirs?.id, v: 'A' }) });
      expect(foreign.items.every((c) => !c.name.includes('tổ chức khác'))).toBe(true);
    });

    it('keeps paging stable when the contact a page ended on is edited before "Load more"', async () => {
      const drift = await org();
      for (const name of ['Một', 'Hai', 'Ba', 'Bốn']) await create(drift, drift.lan, { name });
      const sort = { field: 'updated', dir: 'desc' } as const;
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 6; page++) {
        const got = await list(drift, drift.lan, { sort, limit: 2, ...(cursor ? { cursor } : {}) });
        seen.push(...got.items.map((c) => c.name));
        if (got.next === null) break;
        cursor = got.next;
        if (page === 0) {
          // Another member edits the last contact shown: its updated time jumps ahead of everything on page 2.
          const last = got.items.at(-1);
          await exec(drift, drift.admin, 'kernel.party.update', { partyId: last?.id, version: last?.version, name: `${last?.name} (sửa)`, taxCode: null, address: null, email: null, phone: null });
        }
      }
      expect(seen).toHaveLength(4);
      expect(new Set(seen.map((n) => n.replace(' (sửa)', ''))).size).toBe(4);
    });

    it('leaves out a duplicate, answers 422 to an unknown field, sort or cursor, and a cursor from another sort', async () => {
      const dup = await create(o, o.lan, { name: 'Bản sao Trần Văn B' });
      const keep = (await list(o, o.lan, { filters: all({ field: 'search', op: 'contains', value: 'Trần Văn B' }).filters })).items.find((c) => c.name === 'Trần Văn B');
      await exec(o, o.owner, 'kernel.party.mark_duplicate', { partyId: dup.partyId, keepId: keep?.id });
      expect(await names(o, o.lan, all({ field: 'search', op: 'contains', value: 'Trần Văn B' }))).toEqual(['Trần Văn B']);
      await expect(list(o, o.lan, all({ field: 'color', op: 'is', value: 'red' }))).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
      await expect(list(o, o.lan, all({ field: 'stage', op: 'in', value: [randomUUID()] }))).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
      await expect(list(o, o.lan, { sort: { field: 'amount', dir: 'asc' } })).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
      await expect(list(o, o.lan, { cursor: 'không-phải-con-trỏ' })).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
      const page = await list(o, o.lan, { limit: 1, sort: { field: 'name', dir: 'asc' } });
      await expect(list(o, o.lan, { limit: 1, sort: { field: 'created', dir: 'asc' }, cursor: page.next as string })).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
      await expect(list(o, o.lan, { limit: 101 })).rejects.toMatchObject({ code: 'VALIDATION', status: 422 });
    });
  });

  // The company a person works at (#2438, CRM-Q5): a column of the person, one command, the table's own rules for every writer.
  describe('the company of a person', () => {
    let o: Org;
    let other: Org;
    const company = (name: string, extra: Record<string, unknown> = {}) => create(o, o.lan, { kind: 'organization', name, ...extra });
    const link = (user: string, partyId: string, companyId: string | null, version: number) => exec<{ partyId: string; version: number }>(o, user, 'kernel.party.set_company', { partyId, companyId, version });
    const row = async (id: string) => (await list(o, o.lan, { limit: 100 })).items.find((c) => c.id === id);
    const versionOf = async (id: string) => Number((await admin((c) => c.query<{ version: number }>('SELECT version FROM ludy_kernel.party WHERE id = $1', [id]))).rows[0]?.version);
    const sqlError = (text: string, values: unknown[]) => admin((c) => c.query(text, values)).then(() => null, (e: { code?: string; message?: string }) => ({ code: e.code, message: e.message }));

    beforeAll(async () => {
      o = await org();
      other = await org();
    });

    it('links a person to a company from either side, shows it on both lists, changes it and clears it, with an audit row of ids only', async () => {
      const lan = await create(o, o.lan, { name: 'Lan Trần', phone: '0912 345 678' });
      const acme = await company('Công ty Acme', { taxCode: '0102030406' });
      const beta = await company('Công ty Beta');
      expect(await row(lan.partyId)).toMatchObject({ kind: 'person', company: null, peopleCount: 0 });
      const linked = await link(o.lan, lan.partyId, acme.partyId, lan.version);
      expect(linked.version).toBe(lan.version + 1);
      expect(await row(lan.partyId)).toMatchObject({ company: { id: acme.partyId, name: 'Công ty Acme' } });
      expect(await row(acme.partyId)).toMatchObject({ kind: 'organization', company: null, peopleCount: 1 });
      // Changing it is one action; the old company loses the person.
      const moved = await link(o.admin, lan.partyId, beta.partyId, linked.version);
      expect(await row(lan.partyId)).toMatchObject({ company: { id: beta.partyId } });
      expect(await row(acme.partyId)).toMatchObject({ peopleCount: 0 });
      expect(await row(beta.partyId)).toMatchObject({ peopleCount: 1 });
      // The same link again changes nothing and keeps the version.
      expect((await link(o.lan, lan.partyId, beta.partyId, moved.version)).version).toBe(moved.version);
      const cleared = await link(o.owner, lan.partyId, null, moved.version);
      expect(await row(lan.partyId)).toMatchObject({ company: null });
      expect(await row(beta.partyId)).toMatchObject({ peopleCount: 0 });
      expect(cleared.version).toBe(moved.version + 1);
      // The audit rows hold ids and no name, number or tax code.
      const audit = (await admin((c) => c.query<{ detail: Record<string, unknown> }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.party.set_company' AND outcome = 'ok' ORDER BY id", [o.orgId]))).rows;
      expect(audit.filter((r) => 'partyId' in r.detail).map((r) => Object.keys(r.detail).sort())).toEqual([['companyId', 'partyId', 'previousCompanyId'], ['companyId', 'partyId', 'previousCompanyId'], ['companyId', 'partyId', 'previousCompanyId']]);
      expect(JSON.stringify(audit)).not.toMatch(/Acme|Beta|Lan Trần|0102030406|0912/);
      expect(audit.filter((r) => 'partyId' in r.detail)[2]?.detail).toMatchObject({ partyId: lan.partyId, companyId: null, previousCompanyId: beta.partyId });
      // The link again, with nothing to change, wrote no fact.
      expect(audit.filter((r) => !('partyId' in r.detail))).toHaveLength(1);
    });

    it('refuses a company of another org, a person as the company, a company as the person, a merged company, itself and a stale version', async () => {
      const lan = await create(o, o.lan, { name: 'Minh Lê' });
      const friend = await create(o, o.lan, { name: 'Bạn của Minh' });
      const acme = await company('Công ty Gamma');
      const merged = await company('Công ty Gamma (bản sao)');
      const outsider = await create(other, other.lan, { kind: 'organization', name: 'Công ty bên khác' });
      await expect(link(o.lan, lan.partyId, outsider.partyId, lan.version)).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });
      await expect(link(o.lan, lan.partyId, friend.partyId, lan.version)).rejects.toMatchObject({ code: 'PARTY_COMPANY_NOT_ORGANIZATION', status: 422 });
      await expect(link(o.lan, acme.partyId, merged.partyId, 1)).rejects.toMatchObject({ code: 'PARTY_NOT_PERSON', status: 422 });
      await expect(link(o.lan, lan.partyId, lan.partyId, lan.version)).rejects.toMatchObject({ code: 'SAME_PARTY', status: 422 });
      await exec(o, o.owner, 'kernel.party.mark_duplicate', { partyId: merged.partyId, keepId: acme.partyId });
      await expect(link(o.lan, lan.partyId, merged.partyId, lan.version)).rejects.toMatchObject({ code: 'PARTY_IS_DUPLICATE', status: 422 });
      await expect(link(o.lan, lan.partyId, acme.partyId, lan.version + 5)).rejects.toMatchObject({ code: 'PARTY_CHANGED', status: 409 });
      await expect(link(o.lan, randomUUID(), acme.partyId, 1)).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });
      expect(await row(lan.partyId)).toMatchObject({ company: null });
      // A viewer and an agent cannot link.
      await expect(link(o.viewer, lan.partyId, acme.partyId, lan.version)).rejects.toMatchObject({ status: 403 });
      const agent = await liveAgent(o);
      await expect(
        worker.execute('kernel.party.set_company', { partyId: lan.partyId, companyId: acme.partyId, version: lan.version }, { actor: agent, orgId: o.orgId }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403, details: { rule: 'agent_access' } });
    });

    it('holds the same rules in the table for any writer: the kind of both, the same org, itself, a merged company and the kind of a company with people', async () => {
      const lan = await create(o, o.lan, { name: 'Hà Nguyễn' });
      const friend = await create(o, o.lan, { name: 'Bạn của Hà' });
      const acme = await company('Công ty Delta');
      const merged = await company('Công ty Delta (bản sao)');
      const outsider = await create(other, other.lan, { kind: 'organization', name: 'Công ty bên khác nữa' });
      const set = (id: string, value: string | null) => sqlError('UPDATE ludy_kernel.party SET company_id = $2 WHERE id = $1', [id, value]);
      expect(await set(lan.partyId, friend.partyId)).toMatchObject({ code: '23514', message: expect.stringContaining('PARTY_COMPANY_INVALID') });
      expect(await set(acme.partyId, merged.partyId)).toMatchObject({ code: '23514' });
      expect(await set(lan.partyId, lan.partyId)).toMatchObject({ code: '23514' });
      // Another org's company is refused by the guard before the foreign key looks.
      expect(await set(lan.partyId, outsider.partyId)).toMatchObject({ code: '23514' });
      await exec(o, o.owner, 'kernel.party.mark_duplicate', { partyId: merged.partyId, keepId: acme.partyId });
      expect(await set(lan.partyId, merged.partyId)).toMatchObject({ code: '23514', message: expect.stringContaining('PARTY_COMPANY_INVALID') });
      expect(await set(lan.partyId, acme.partyId)).toBeNull();
      // A company with people stays a company, and a person with a company stays a person until the link is cleared.
      expect(await sqlError("UPDATE ludy_kernel.party SET kind = 'person' WHERE id = $1", [acme.partyId])).toMatchObject({ code: '23514', message: expect.stringContaining('PARTY_COMPANY_HAS_PEOPLE') });
      expect(await sqlError("UPDATE ludy_kernel.party SET kind = 'organization' WHERE id = $1", [lan.partyId])).toMatchObject({ code: '23514' });
      // The same insert, as a writer that skips the command.
      expect(await sqlError("INSERT INTO ludy_kernel.party (org_id, kind, name, company_id) VALUES ($1, 'organization', 'Một công ty có công ty', $2)", [o.orgId, acme.partyId])).toMatchObject({ code: '23514' });
    });

    it('shows a person under the company kept when their company was merged into another, and filters by company or by none', async () => {
      const lan = await create(o, o.lan, { name: 'Phúc Đỗ' });
      const solo = await create(o, o.lan, { name: 'Phúc Độc Lập' });
      const kept = await company('Công ty Epsilon');
      const dup = await company('Công ty Epsilon (trùng)');
      await link(o.lan, lan.partyId, dup.partyId, lan.version);
      await exec(o, o.owner, 'kernel.party.mark_duplicate', { partyId: dup.partyId, keepId: kept.partyId });
      // Nothing was re-pointed: the column still names the merged company, and every read shows the one kept.
      expect((await admin((c) => c.query<{ company_id: string }>('SELECT company_id FROM ludy_kernel.party WHERE id = $1', [lan.partyId]))).rows[0]?.company_id).toBe(dup.partyId);
      expect(await row(lan.partyId)).toMatchObject({ company: { id: kept.partyId, name: 'Công ty Epsilon' } });
      expect(await row(kept.partyId)).toMatchObject({ peopleCount: 1 });
      expect(await names(o, o.lan, all({ field: 'company', op: 'is', value: kept.partyId }))).toEqual(['Phúc Đỗ']);
      expect(await names(o, o.lan, all({ field: 'company', op: 'is', value: dup.partyId }))).toEqual([]);
      const without = await names(o, o.lan, all({ field: 'kind', op: 'is', value: 'person' }, { field: 'company', op: 'is_empty' }, { field: 'search', op: 'contains', value: 'Phúc' }));
      expect(without).toEqual(['Phúc Độc Lập']);
      expect(await versionOf(solo.partyId)).toBe(solo.version);
      expect(await row(kept.partyId)).toMatchObject({ openDeals: 0 });
    });

    it('counts the open deals of a company on its row, and not those of the people who work there', async () => {
      const acme = await company('Công ty Zeta');
      const person = await create(o, o.lan, { name: 'Khoa Vũ' });
      await link(o.lan, person.partyId, acme.partyId, person.version);
      const stages = await exec<Array<{ id: string; kind: string }>>(o, o.lan, 'crm.pipeline.setup', {});
      const open = stages.find((s) => s.kind === 'open');
      const won = stages.find((s) => s.kind === 'won');
      const deal = (partyId: string, title: string) => exec<{ id: string; version: number }>(o, o.lan, 'crm.deal.create', { partyId, title, amount: '2000000', expectedClose: null, ...(open ? { stageId: open.id } : {}) });
      const first = await deal(acme.partyId, 'Hợp đồng với Zeta');
      await deal(acme.partyId, 'Gói thứ hai với Zeta');
      await deal(person.partyId, 'Báo giá cho Khoa');
      expect(await row(acme.partyId)).toMatchObject({ peopleCount: 1, openDeals: 2 });
      expect(await row(person.partyId)).toMatchObject({ openDeals: 1 });
      // A won deal is no longer open.
      await exec(o, o.lan, 'crm.deal.move', { dealId: first.id, version: first.version, stageId: won?.id });
      expect(await row(acme.partyId)).toMatchObject({ openDeals: 1 });
    });

    it('takes no new link for a person merged into another, lets one they had be cleared, and records the departure on the company kept', async () => {
      const kept = await company('Công ty Eta');
      const dup = await company('Công ty Eta (trùng)');
      const lan = await create(o, o.lan, { name: 'Trang Mai' });
      const copy = await create(o, o.lan, { name: 'Trang Mai (trùng)' });
      const linked = await link(o.lan, lan.partyId, dup.partyId, lan.version);
      await exec(o, o.owner, 'kernel.party.mark_duplicate', { partyId: copy.partyId, keepId: lan.partyId });
      // A merged person is hidden from the lists: a new link would never show, so it is refused and names the person kept.
      await expect(link(o.lan, copy.partyId, kept.partyId, await versionOf(copy.partyId))).rejects.toMatchObject({ code: 'PARTY_IS_DUPLICATE', status: 422 });
      // The company the person worked at is merged into another; the person leaves it: the departure is on the company kept, where the counts put them.
      await exec(o, o.owner, 'kernel.party.mark_duplicate', { partyId: dup.partyId, keepId: kept.partyId });
      await link(o.lan, lan.partyId, null, linked.version);
      const departures = await admin((c) => c.query<{ record_id: string }>("SELECT record_id FROM ludy_kernel.activity WHERE org_id = $1 AND kind = 'party.person_unlinked'", [o.orgId]));
      expect(departures.rows.map((r) => r.record_id)).toContain(kept.partyId);
      expect(departures.rows.map((r) => r.record_id)).not.toContain(dup.partyId);
    });

    it('holds in the table that a company people work at is merged only into another company, for any writer', async () => {
      const lan = await create(o, o.lan, { name: 'Việt Hà' });
      const boss = await create(o, o.lan, { name: 'Chủ Việt Hà' });
      const staffed = await company('Công ty Theta');
      const other = await company('Công ty Iota');
      const empty = await company('Công ty Kappa');
      await link(o.lan, lan.partyId, staffed.partyId, lan.version);
      const merge = (id: string, into: string) => sqlError('UPDATE ludy_kernel.party SET duplicate_of = $2 WHERE id = $1', [id, into]);
      // Into a person: refused while people work at it (the table says so even when the command's own check is skipped).
      expect(await merge(staffed.partyId, boss.partyId)).toMatchObject({ code: '23514', message: expect.stringContaining('PARTY_COMPANY_HAS_PEOPLE') });
      // A company with no one working at it may go anywhere, and a staffed one into another company.
      expect(await merge(empty.partyId, boss.partyId)).toBeNull();
      expect(await merge(staffed.partyId, other.partyId)).toBeNull();
    });

    it('creates, validates, and returns optional jobTitle and website on contacts without leaking values to audit (#6495)', async () => {
      const o = await org();
      const created = await create(o, o.lan, {
        kind: 'person',
        name: 'Nguyễn Thị Lan',
        email: 'lan@example.com',
        jobTitle: '  Giám đốc   tài chính ',
        website: '  https://example.com/gioi-thieu  ',
      });
      const got = await rt.query<{ jobTitle: string | null; website: string | null }>(
        'crm.contact.get',
        { partyId: created.partyId },
        { actor: asUser(o.lan), orgId: o.orgId },
      );
      expect(got).toMatchObject({
        jobTitle: 'Giám đốc tài chính',
        website: 'https://example.com/gioi-thieu',
      });
      const listed = await list(o, o.viewer);
      expect(listed.items.find((c) => c.id === created.partyId)).toMatchObject({
        jobTitle: 'Giám đốc tài chính',
        website: 'https://example.com/gioi-thieu',
      });

      const audit = (
        await admin((c) =>
          c.query<{ detail: Record<string, unknown> }>(
            "SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.party.create' AND detail ->> 'partyId' = $2",
            [o.orgId, created.partyId],
          ),
        )
      ).rows[0];
      expect(audit?.detail).toMatchObject({ fields: ['name', 'email', 'jobTitle', 'website'] });
      expect(JSON.stringify(audit?.detail)).not.toContain('Giám đốc tài chính');
      expect(JSON.stringify(audit?.detail)).not.toContain('https://example.com/gioi-thieu');

      await expect(create(o, o.lan, { name: 'A', jobTitle: 'x'.repeat(121) })).rejects.toMatchObject({ code: 'INVALID_JOB_TITLE', status: 422 });
      await expect(create(o, o.lan, { name: 'A', jobTitle: 'a\u0007b' })).rejects.toMatchObject({ code: 'INVALID_JOB_TITLE', status: 422 });
      for (const badWebsite of [
        'javascript:alert(1)',
        'data:text/html,<script>alert(1)</script>',
        'ftp://example.com',
        'http:example.com',
        'https://user:pass@example.com',
        'http://localhost:3000',
        'http://127.0.0.1',
        'http://169.254.169.254/latest',
        `https://example.com/${'a'.repeat(240)}`,
      ]) {
        await expect(create(o, o.lan, { name: 'A', website: badWebsite }), badWebsite).rejects.toMatchObject({ code: 'INVALID_WEBSITE', status: 422 });
      }
    });
  });
});
