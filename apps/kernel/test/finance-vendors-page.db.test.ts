// SPDX-License-Identifier: AGPL-3.0-only
// Cursor-paginated vendors list (finance.vendors.page, #8549) on PostgreSQL 17:
// VENDOR_PAGE_SIZE (50) rows per page ordered by (lower(name), name, id), `more` flag,
// cursor traversal with zero gaps or duplicates, `q` filter by name and tax code,
// existing `finance.vendors.list` unchanged, and strict tenant isolation.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { VENDOR_PAGE_SIZE, type Party, type VendorPage } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('cursor-paginated vendors list (finance.vendors.page, #8549)', () => {
  const dbName = `ludy_test_vendors_page_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let multi = { orgId: '', owner: '' };
  let exact = { orgId: '', owner: '' };
  let lastId = '';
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

  const page = (o: { orgId: string; owner: string }, input: Record<string, unknown>) =>
    rt.query<VendorPage>('finance.vendors.page', input, { actor: asUser(o.owner), orgId: o.orgId });
  const list = (o: { orgId: string; owner: string }, input: Record<string, unknown>) =>
    rt.query<Party[]>('finance.vendors.list', input, { actor: asUser(o.owner), orgId: o.orgId });

  const seedVendors = (orgId: string, count: number) =>
    admin((c) =>
      c.query(`INSERT INTO ludy_kernel.party (org_id, name) SELECT $1, 'NCC ' || lpad(g::text, 4, '0') FROM generate_series(1, $2::int) g`, [orgId, count]),
    );

  async function makeOrg(name: string, count: number) {
    const owner = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@vendors-page.test`,
      name: null,
    });
    const { orgId } = await createOrg(rt, asUser(owner), `Tổ chức ${name}`);
    await seedVendors(orgId, count);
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
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    multi = await makeOrg('nhieu', VENDOR_PAGE_SIZE * 2 + 3);
    exact = await makeOrg('vua-du', VENDOR_PAGE_SIZE);
    lastId = (
      await admin((c) =>
        c.query<{ id: string }>(`UPDATE ludy_kernel.party SET tax_code = '0108888881' WHERE org_id = $1 AND name = $2 RETURNING id`, [
          multi.orgId,
          `NCC ${String(VENDOR_PAGE_SIZE * 2 + 3).padStart(4, '0')}`,
        ]),
      )
    ).rows[0]?.id as string;
  }, 240_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('walks all pages via cursor with zero gaps or duplicates and sets more accurately', async () => {
    const p1 = await page(multi, {});
    expect(p1.items).toHaveLength(VENDOR_PAGE_SIZE);
    expect(p1.more).toBe(true);
    expect(p1.items[0]?.name).toBe('NCC 0001');

    const last1 = p1.items.at(-1)!;
    const p2 = await page(multi, { after: { name: last1.name, id: last1.id } });
    expect(p2.items).toHaveLength(VENDOR_PAGE_SIZE);
    expect(p2.more).toBe(true);
    expect(p2.items[0]?.name).toBe(`NCC ${String(VENDOR_PAGE_SIZE + 1).padStart(4, '0')}`);

    const last2 = p2.items.at(-1)!;
    const p3 = await page(multi, { after: { name: last2.name, id: last2.id } });
    expect(p3.items).toHaveLength(3);
    expect(p3.more).toBe(false);
    expect(p3.items.at(-1)?.id).toBe(lastId);

    const allIds = [...p1.items, ...p2.items, ...p3.items].map((v) => v.id);
    expect(new Set(allIds).size).toBe(VENDOR_PAGE_SIZE * 2 + 3);
  });

  it('sets more to false at exact page boundary', async () => {
    const p = await page(exact, {});
    expect(p.items).toHaveLength(VENDOR_PAGE_SIZE);
    expect(p.more).toBe(false);
  });

  it('filters by name and tax code', async () => {
    const byTax = await page(multi, { q: '0108888881' });
    expect(byTax.items.map((v) => v.id)).toEqual([lastId]);
    expect(byTax.more).toBe(false);

    const byName = await page(multi, { q: '0103' });
    expect(byName.items.map((v) => v.id)).toEqual([lastId]);
  });

  it('keeps finance.vendors.list unchanged as a plain array and isolates tenants', async () => {
    const legacy = await list(multi, {});
    expect(Array.isArray(legacy)).toBe(true);
    expect(legacy).toHaveLength(VENDOR_PAGE_SIZE * 2 + 3);

    const otherOrg = await page(exact, { q: '0108888881' });
    expect(otherOrg.items).toEqual([]);
    expect(otherOrg.more).toBe(false);
  });
});
