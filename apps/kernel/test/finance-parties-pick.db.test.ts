// SPDX-License-Identifier: AGPL-3.0-only
// The party picker of the voucher forms (finance.parties.pick, #8167) on PostgreSQL 17: the same parties and the same `q` filter (name and tax code) as finance.vendors.list, with `truncated` when more matched than the
// 500 shown, and `include` adding back a party the form already chose when it is outside the first page. finance.vendors.list keeps returning a plain array of at most 500 for its other callers. Another organization's
// parties are never read. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database (CI only: a run without it is skipped, not passed).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { Party } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

interface Pick {
  items: Party[];
  truncated: boolean;
}

suite('the party picker of the voucher forms (#8167)', () => {
  const dbName = `ludy_test_parties_pick_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let big = { orgId: '', owner: '' };
  let exact = { orgId: '', owner: '' };
  let last = '';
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
  const pick = (o: { orgId: string; owner: string }, input: Record<string, unknown>) => rt.query<Pick>('finance.parties.pick', input, { actor: asUser(o.owner), orgId: o.orgId });
  const list = (o: { orgId: string; owner: string }, input: Record<string, unknown>) => rt.query<Party[]>('finance.vendors.list', input, { actor: asUser(o.owner), orgId: o.orgId });
  // `count` parties named "Đối tác 0001", "Đối tác 0002", ... so the order by name is the order of the numbers.
  const parties = (orgId: string, count: number) =>
    admin((c) => c.query(`INSERT INTO ludy_kernel.party (org_id, name) SELECT $1, 'Đối tác ' || lpad(g::text, 4, '0') FROM generate_series(1, $2::int) g`, [orgId, count]));

  async function org(name: string, count: number) {
    const owner = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@parties-pick.test`, name: null });
    const { orgId } = await createOrg(rt, asUser(owner), `Tổ chức ${name}`);
    await parties(orgId, count);
    return { orgId, owner };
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
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...financeCommands], queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries] });
    big = await org('lớn', 501);
    exact = await org('vừa đủ', 500);
    // The 501st party has a tax code the picker finds it by.
    last = (await admin((c) => c.query<{ id: string }>(`UPDATE ludy_kernel.party SET tax_code = '0109999991' WHERE org_id = $1 AND name = 'Đối tác 0501' RETURNING id`, [big.orgId]))).rows[0]?.id as string;
  }, 240_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('shows the first 500 parties by name and says the list was cut when there are more', async () => {
    const page = await pick(big, { all: true });
    expect(page.items).toHaveLength(500);
    expect(page.truncated).toBe(true);
    expect(page.items[0]?.name).toBe('Đối tác 0001');
    expect(page.items.at(-1)?.name).toBe('Đối tác 0500');
    expect(page.items.some((p) => p.id === last)).toBe(false);
  });

  it('is not cut at exactly 500 parties', async () => {
    const page = await pick(exact, { all: true });
    expect(page.items).toHaveLength(500);
    expect(page.truncated).toBe(false);
  });

  it('finds a party after the cut by its name or its tax code', async () => {
    const byName = await pick(big, { all: true, q: 'tác 0501' });
    expect(byName.items.map((p) => p.id)).toEqual([last]);
    expect(byName.truncated).toBe(false);
    const byTaxCode = await pick(big, { all: true, q: '0109999991' });
    expect(byTaxCode.items.map((p) => p.id)).toEqual([last]);
  });

  it('adds back a chosen party that is outside the first page, once, and ignores an id that is not a party of the organization', async () => {
    const withChosen = await pick(big, { all: true, include: [last] });
    expect(withChosen.items).toHaveLength(501);
    expect(withChosen.items.at(-1)?.id).toBe(last);
    expect(withChosen.truncated).toBe(true);
    // A party already in the page is not added twice; an unknown id, or one of another organization, adds nothing.
    const inPage = withChosen.items[0]?.id as string;
    const other = (await pick(exact, { all: true })).items[0]?.id as string;
    const again = await pick(big, { all: true, include: [inPage, randomUUID(), other] });
    expect(again.items).toHaveLength(500);
  });

  it('leaves finance.vendors.list as it was: a plain array of at most 500', async () => {
    const all = await list(big, { all: true });
    expect(Array.isArray(all)).toBe(true);
    expect(all).toHaveLength(500);
    expect((await list(big, { all: true, q: '0501' })).map((p) => p.id)).toEqual([last]);
  });

  it('reads only the parties of the caller\'s organization', async () => {
    const mine = await pick(exact, { all: true, q: '0501' });
    expect(mine.items).toEqual([]);
  });
});
