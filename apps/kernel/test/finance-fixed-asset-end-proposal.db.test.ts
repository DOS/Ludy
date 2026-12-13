// SPDX-License-Identifier: AGPL-3.0-only
// The disposal voucher proposal of a fixed asset's end, kept in ludy_finance.fixed_asset_end_proposal (#6715, slice 2b), on PostgreSQL 17.
// The ended fixed_asset row stays frozen; a proposal (or none, for an asset ended as something else) is an append-only row, the latest row of an asset is the live link, and an asset is tracked when it has a row.
// An ended asset is asked again for its disposal voucher only after a rejected, failed or expired proposal or an end made as something else, for the month its end holds.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { FixedAsset, FixedAssetCreate } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('disposal proposals of an ended fixed asset (#6715)', () => {
  const dbName = `ludy_test_fep_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  type Org = { orgId: string; owner: string; admin: string; member: string };
  let o: Org;
  let b: Org;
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

  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@fep.test`, name: null });
  // Everything one org does, bound to that org: the member asks, the owner approves with a fresh second factor (P10, P11).
  const kit = (org: Org) => {
    const run = <T>(command: string, input: unknown, user = org.member) => rt.execute<T>(command, input, { actor: asUser(user), orgId: org.orgId, idempotencyKey: randomUUID() });
    const approve = async (proposalId: string) => {
      const detail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(org.owner), orgId: org.orgId });
      return rt.execute<{ code: string }>('kernel.proposal.approve', { id: proposalId, revision: detail.revision }, { actor: asMfa(org.owner), orgId: org.orgId });
    };
    const request = (month: string) => run<{ proposalId: string }>('kernel.proposal.request', { command: 'finance.depreciation.record', input: { month } });
    const postMonth = async (month: string) => approve((await request(month)).proposalId);
    const create = (input: FixedAssetCreate) => run<{ assetId: string }>('finance.fixed_asset.create', input);
    const list = () => rt.query<FixedAsset[]>('finance.fixed_assets.list', {}, { actor: asUser(org.member), orgId: org.orgId });
    const end = (assetId: string, month: string, disposal?: 'disposed' | 'written_off') =>
      run<{ assetId: string; proposalId: string | null }>('finance.fixed_asset.end', { assetId, month, reason: 'Hỏng không sửa được', ...(disposal ? { disposal } : {}) }, org.admin);
    // Reverses the entry of the latest line of `assetId` for `month`.
    const reverseMonth = async (assetId: string, month: string) => {
      const row = await admin(async (c) =>
        (
          await c.query(
            `SELECT d.entry_id, e.entry_date::text AS date FROM ludy_finance.depreciation_line d JOIN ludy_finance.journal_entry e ON e.org_id = d.org_id AND e.id = d.entry_id
              WHERE d.org_id = $1 AND d.asset_id = $2 AND d.month = $3 ORDER BY d.generation DESC LIMIT 1`,
            [org.orgId, assetId, `${month}-01`],
          )
        ).rows[0],
      );
      const asked = await run<{ proposalId: string }>('kernel.proposal.request', { command: 'finance.journal.reverse', input: { entryId: row.entry_id, entryDate: row.date, reason: 'Khấu hao sai' } });
      await approve(asked.proposalId);
    };
    const lines = (assetId: string, month: string) =>
      admin(async (c) => (await c.query(`SELECT generation, entry_id FROM ludy_finance.depreciation_line WHERE org_id = $1 AND asset_id = $2 AND month = $3 ORDER BY generation`, [org.orgId, assetId, `${month}-01`])).rows as Array<{ generation: number; entry_id: string }>);
    const reject = (proposalId: string) => rt.execute('kernel.proposal.reject', { id: proposalId, reason: 'Sai' }, { actor: asUser(org.owner), orgId: org.orgId });
    const links = (assetId: string) =>
      admin(async (c) => (await c.query(`SELECT proposal_id FROM ludy_finance.fixed_asset_end_proposal WHERE org_id = $1 AND asset_id = $2 ORDER BY created_at, id`, [org.orgId, assetId])).rows.map((r) => r.proposal_id as string | null));
    return { run, approve, request, postMonth, create, list, end, reverseMonth, lines, reject, links };
  };

  const machine = (over: Partial<FixedAssetCreate> = {}): FixedAssetCreate => ({
    kind: 'fixed_asset',
    name: 'Máy cắt CNC',
    cost: '36000000',
    assetAccount: '2111',
    accumulatedAccount: '2141',
    expenseAccount: '6422',
    startMonth: '2026-01',
    months: 36,
    ...over,
  });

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
    const makeOrg = async (label: string): Promise<Org> => {
      const owner = await person(`${label}-owner`);
      const { orgId } = await createOrg(rt, asUser(owner), `Org ${label} ${randomUUID().slice(0, 6)}`);
      // A second approver, so the owner may approve what the admin asked for (P10, four-eyes).
      const second = await person(`${label}-admin`);
      const org = { orgId, owner, admin: second, member: await person(`${label}-member`) };
      for (const [user, role] of [
        [org.member, 'member'],
        [second, 'admin'],
      ] as const) {
        await admin((c) => c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, user, role]));
      }
      return org;
    };
    o = await makeOrg('a');
    b = await makeOrg('b');
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });


  // An insert as the table's owner (the guard trigger fires for every writer).
  const insertLink = (org: Org, assetId: string, proposalId: string | null) =>
    admin((c) => c.query(`INSERT INTO ludy_finance.fixed_asset_end_proposal (org_id, asset_id, proposal_id, created_by) VALUES ($1, $2, $3, $4)`, [org.orgId, assetId, proposalId, org.owner]));

  it('proposes the disposal voucher again after a rejected proposal, once, for the month the end holds', async () => {
    const A = kit(o);
    const vice = (await A.create(machine({ name: 'Êtô', cost: '6000000', months: 12, startMonth: '2026-10' }))).assetId;
    // End as non-disposal first so ended_month is set and tracked (#6715 re-propose path on an already-ended asset).
    await A.end(vice, '2026-09');
    const first = await A.end(vice, '2026-09', 'disposed');
    expect(await A.links(vice)).toEqual([null, first.proposalId]);
    // One proposal waits: a plain second end, another month and a second disposal are all refused, and nothing new is recorded.
    await expect(A.end(vice, '2026-09')).rejects.toMatchObject({ code: 'ASSET_ENDED' });
    await expect(A.end(vice, '2026-09', 'written_off')).rejects.toMatchObject({ code: 'ASSET_DISPOSAL_PROPOSED', status: 409 });
    await expect(A.end(vice, '2026-08', 'disposed')).rejects.toMatchObject({ code: 'ASSET_END_MONTH_SET', status: 422 });
    expect(await A.links(vice)).toEqual([null, first.proposalId]);
    await A.reject(first.proposalId as string);
    const second = await A.end(vice, '2026-09', 'written_off');
    expect(second.proposalId).toEqual(expect.any(String));
    expect(second.proposalId).not.toBe(first.proposalId);
    // The ended row is as it was; the link is a new row and the latest wins.
    expect(await A.links(vice)).toEqual([null, first.proposalId, second.proposalId]);
    expect((await A.list()).find((a) => a.id === vice)?.ended).toMatchObject({ month: '2026-09' });
    // Approved and posted: no third one.
    await A.approve(second.proposalId as string);
    await expect(A.end(vice, '2026-09', 'disposed')).rejects.toMatchObject({ code: 'ASSET_DISPOSAL_PROPOSED' });
  });

  it('proposes a disposal voucher for an asset that was ended as something else', async () => {
    const A = kit(o);
    const vase = (await A.create(machine({ name: 'Bình', cost: '6000000', months: 12, startMonth: '2026-10' }))).assetId;
    expect(await A.end(vase, '2026-09')).toEqual({ assetId: vase, proposalId: null });
    // The end is tracked by a row with no proposal.
    expect(await A.links(vase)).toEqual([null]);
    const later = await A.end(vase, '2026-09', 'disposed');
    expect(later.proposalId).toEqual(expect.any(String));
    expect(await A.links(vase)).toEqual([null, later.proposalId]);
  });

  it('keeps refusing a second end of an asset ended before the link was kept', async () => {
    const A = kit(o);
    const old = (await A.create(machine({ name: 'Tủ cũ', cost: '6000000', months: 12, startMonth: '2026-10' }))).assetId;
    await A.end(old, '2026-09');
    // An end made before the table has no row. The owner of the table removes it here, as no tenant could.
    await admin((c) => c.query(`DELETE FROM ludy_finance.fixed_asset_end_proposal WHERE org_id = $1 AND asset_id = $2`, [o.orgId, old]));
    await expect(A.end(old, '2026-09', 'disposed')).rejects.toMatchObject({ code: 'ASSET_ENDED' });
    expect(await A.links(old)).toEqual([]);
  });

  it('takes a row only for an ended asset, names a proposal once, and lets an end with no proposal repeat', async () => {
    const A = kit(o);
    const open = (await A.create(machine({ name: 'Bàn', cost: '6000000', months: 12, startMonth: '2026-10' }))).assetId;
    await expect(insertLink(o, open, randomUUID())).rejects.toMatchObject({ code: '23514' });
    const done = (await A.create(machine({ name: 'Ghế', cost: '6000000', months: 12, startMonth: '2026-10' }))).assetId;
    await A.end(done, '2026-09');
    const proposal = randomUUID();
    await insertLink(o, done, proposal);
    await expect(insertLink(o, done, proposal)).rejects.toMatchObject({ code: '23505' });
    await insertLink(o, done, null);
    await insertLink(o, done, null);
    expect((await A.links(done)).length).toBe(4);
  });

  it('keeps the ended row frozen and the links of another org out of reach', async () => {
    const A = kit(o);
    const B = kit(b);
    const bench = (await B.create(machine({ name: 'Bàn B', cost: '6000000', months: 12, startMonth: '2026-10' }))).assetId;
    const benchEnd = await B.end(bench, '2026-09', 'disposed');
    await B.approve(benchEnd.proposalId as string);
    // Org A neither sees org B's link nor can it end or propose for org B's asset.
    expect(await A.links(bench)).toEqual([]);
    await expect(A.end(bench, '2026-09', 'disposed')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    // The ended row never changes, whatever is recorded beside it.
    await expect(admin((c) => c.query(`UPDATE ludy_finance.fixed_asset SET end_reason = 'Khác' WHERE org_id = $1 AND id = $2`, [b.orgId, bench]))).rejects.toMatchObject({ code: '55000' });
  });

  it('reports server-computed disposal state on finance.fixed_assets.list for every asset state and isolates tenants (#6902)', async () => {
    const A = kit(o);
    const B = kit(b);
    const stateOf = async (k: ReturnType<typeof kit>, assetId: string) => (await k.list()).find((a) => a.id === assetId)?.disposal;

    // 1. Open fixed asset -> none
    const openAsset = (await A.create(machine({ name: 'Máy khoan mở', cost: '6000000', months: 12, startMonth: '2026-10' }))).assetId;
    expect(await stateOf(A, openAsset)).toBe('none');

    // 2. Ended prepaid cost -> none (prepaid costs never have a disposal voucher)
    const prepaid = (
      await A.create({
        kind: 'prepaid_cost',
        name: 'Công cụ dụng cụ',
        cost: '2400000',
        assetAccount: '242',
        accumulatedAccount: null,
        expenseAccount: '6422',
        startMonth: '2026-10',
        months: 12,
      })
    ).assetId;
    await A.end(prepaid, '2026-09');
    expect(await stateOf(A, prepaid)).toBe('none');

    // 3. Legacy ended fixed asset with no link row -> not_tracked
    const legacy = (await A.create(machine({ name: 'Tủ cũ không link', cost: '6000000', months: 12, startMonth: '2026-10' }))).assetId;
    await A.end(legacy, '2026-09');
    await admin((c) => c.query(`DELETE FROM ludy_finance.fixed_asset_end_proposal WHERE org_id = $1 AND asset_id = $2`, [o.orgId, legacy]));
    expect(await stateOf(A, legacy)).toBe('not_tracked');

    // 4. Ended as something else (proposal_id IS NULL) -> can_propose
    const otherEnd = (await A.create(machine({ name: 'Bàn dừng khác', cost: '6000000', months: 12, startMonth: '2026-10' }))).assetId;
    await A.end(otherEnd, '2026-09');
    expect(await stateOf(A, otherEnd)).toBe('can_propose');

    // 5. Deferred disposal lifecycle on an open asset (#8506): pending -> waiting; rejected -> none (still open); re-proposed -> waiting; executed -> done
    const lifecycle = (await A.create(machine({ name: 'Máy tiện vòng đời', cost: '6000000', months: 12, startMonth: '2026-10' }))).assetId;
    const p1 = await A.end(lifecycle, '2026-09', 'disposed');
    expect(await stateOf(A, lifecycle)).toBe('waiting');
    await A.reject(p1.proposalId as string);
    expect(await stateOf(A, lifecycle)).toBe('none');
    const p2 = await A.end(lifecycle, '2026-09', 'written_off');
    expect(await stateOf(A, lifecycle)).toBe('waiting');
    await A.approve(p2.proposalId as string);
    expect(await stateOf(A, lifecycle)).toBe('done');

    // 6. Approved (not yet executed) -> waiting; failed -> can_propose (on an already-ended asset)
    const approvedFailed = (await A.create(machine({ name: 'Máy hàn chờ chạy', cost: '6000000', months: 12, startMonth: '2026-10' }))).assetId;
    await A.end(approvedFailed, '2026-09');
    const pApproved = await A.end(approvedFailed, '2026-09', 'disposed');
    await admin((c) =>
      c.query(`UPDATE ludy_kernel.proposal SET status = 'approved', decided_by = $3, decided_at = now(), executed_command_id = gen_random_uuid() WHERE org_id = $1 AND id = $2`, [
        o.orgId,
        pApproved.proposalId,
        o.owner,
      ]),
    );
    expect(await stateOf(A, approvedFailed)).toBe('waiting');
    await admin((c) => c.query(`UPDATE ludy_kernel.proposal SET status = 'failed' WHERE org_id = $1 AND id = $2`, [o.orgId, pApproved.proposalId]));
    expect(await stateOf(A, approvedFailed)).toBe('can_propose');

    // 7. Expired -> can_propose (on an already-ended asset)
    const expiredAsset = (await A.create(machine({ name: 'Máy in hết hạn', cost: '6000000', months: 12, startMonth: '2026-10' }))).assetId;
    await A.end(expiredAsset, '2026-09');
    const pExpired = await A.end(expiredAsset, '2026-09', 'disposed');
    await admin((c) => c.query(`UPDATE ludy_kernel.proposal SET status = 'expired', decided_at = now() WHERE org_id = $1 AND id = $2`, [o.orgId, pExpired.proposalId]));
    expect(await stateOf(A, expiredAsset)).toBe('can_propose');

    // 8. Tenant isolation: Org B's ended asset stays invisible to Org A and keeps its own state in Org B.
    const orgBAsset = (await B.create(machine({ name: 'Tài sản B', cost: '6000000', months: 12, startMonth: '2026-10' }))).assetId;
    await B.end(orgBAsset, '2026-09', 'disposed');
    expect(await stateOf(B, orgBAsset)).toBe('waiting');
    expect(await stateOf(A, orgBAsset)).toBeUndefined();
  });
});
