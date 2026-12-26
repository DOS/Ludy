// SPDX-License-Identifier: AGPL-3.0-only
// Sales e-invoice drafts and their series (#2500, ADR-0044) on PostgreSQL 17: series are read from the offline provider by owners and admins only and the first is the
// entity's default; a draft is saved with amounts computed by the server (a typed total is refused), with its issues shown and not blocking; it is edited and deleted
// while a draft and refused after; a series of another entity is refused; a viewer reads and writes nothing; the row policies and the state guard hold in SQL; the audit
// carries ids and counts, never the buyer. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { enterpriseCheckDigit } from '@ludy/l10n-vn';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

interface Series {
  id: string;
  legalEntityId: string;
  templateNo: string;
  symbol: string;
  isDefault: boolean;
}
interface Draft {
  id: string;
  legalEntityId: string;
  state: string;
  seriesId: string | null;
  seriesSymbol: string | null;
  seriesKind: string | null;
  subtotal: string;
  vatAmount: string;
  total: string;
  lines: Array<{ lineNo: number; amount: string; vatAmount: string; vatRate: string }>;
  issues: Array<{ field: string; code: string }>;
}

// A synthetic tax code made at run time (the repository holds no checksum-valid one): a nine digit prefix and its check digit, and the same with the check digit off by one.
const PREFIX = '010010910';
const VALID_TAX_CODE = `${PREFIX}${enterpriseCheckDigit(PREFIX)}`;
const BAD_TAX_CODE = `${PREFIX}${((enterpriseCheckDigit(PREFIX) ?? 0) + 1) % 10}`;

// A fixed day inside the 8% period (and in the past), so the default 8% line below passes the rate check on any day the suite runs (#3678).
const IN_PERIOD = '2026-11-03';
const form = (seriesId: string | null, extra: Record<string, unknown> = {}) => ({
  draftId: null,
  legalEntityId: null,
  date: IN_PERIOD,
  seriesId,
  buyer: { kind: 'business', partyId: null, taxCode: VALID_TAX_CODE, name: 'Công ty Mua Thử', address: '1 Phố Thử, Hà Nội', email: null },
  lines: [
    { description: 'Hàng A', unit: 'cái', quantity: '2', unitPrice: '100000', vatRate: '10%' },
    { description: 'Hàng B', unit: null, quantity: '1.5', unitPrice: '33333', vatRate: '8%' },
  ],
  ...extra,
});

suite('sales e-invoice drafts (#2500)', () => {
  const dbName = `ludy_test_einvoice_drafts_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const identity = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@company.test`, name: null });
  type Org = { orgId: string; owner: string; admin: string; member: string; viewer: string };
  async function org(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty Hóa Đơn ${randomUUID().slice(0, 6)}`);
    const [adminUser, member, viewer] = await Promise.all([identity('admin'), identity('member'), identity('viewer')]);
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')", [orgId, adminUser, member, viewer]),
    );
    return { orgId, owner, admin: adminUser, member, viewer };
  }
  const execute = <T>(o: Org, name: string, input: unknown, user = o.owner) => rt.execute<T>(name, input, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });
  const query = <T>(o: Org, name: string, input: unknown, user = o.owner) => rt.query<T>(name, input, { actor: asUser(user), orgId: o.orgId });
  // The issue job (a later step) moves a draft on as a worker login in the org's system context, with every guard on: this is that path, one transaction per call.
  async function asJob(o: Org, sqlText: string, params: unknown[] = [], mark: string | null = null) {
    const c = await workerPool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [o.orgId]);
      // A forged purge mark (the real one is set inside ludy_kernel.org_purge only): the guards must not take it for the purge.
      if (mark) await c.query("SELECT pg_catalog.set_config('ludy.org_purge', $1, true)", [mark]);
      const result = await c.query(sqlText, params);
      await c.query('COMMIT');
      return result;
    } catch (error) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      c.release();
    }
  }
  // The first step of the machine, `draft` to `submitting`, is a person's approved issue and never the job's (finance-einvoice-issue.db.test.ts tests that path and the guard's
  // refusal of every other); here it is set up as the database owner with the triggers off, so these tests can start from `submitting` and judge the moves that follow.
  const toSubmitting = (o: Org, draftId: string) =>
    admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('SET LOCAL session_replication_role = replica');
        await c.query("UPDATE ludy_finance.einvoice_draft SET state = 'submitting', submitted_at = pg_catalog.now() WHERE org_id = $1 AND id = $2 AND state = 'draft'", [o.orgId, draftId]);
        await c.query('COMMIT');
      } catch (error) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    });
  // Moves a draft to a state as the job does, through the states the machine allows on the way (`draft` to `issued` is `submitting` first).
  const moveDraft = async (o: Org, draftId: string, ...to: Array<'submitting' | 'pending' | 'issued' | 'rejected' | 'failed'>) => {
    for (const state of to) {
      const current = (await admin(async (c) => (await c.query<{ state: string }>('SELECT state FROM ludy_finance.einvoice_draft WHERE org_id = $1 AND id = $2', [o.orgId, draftId])).rows[0]))?.state;
      if (state === 'submitting' && current === 'draft') {
        await toSubmitting(o, draftId);
        continue;
      }
      await asJob(
        o,
        `UPDATE ludy_finance.einvoice_draft SET state = $3, provider_ref = CASE WHEN $3 IN ('pending', 'issued') THEN 'sbx-test' ELSE provider_ref END,
           issued_number = CASE WHEN $3 = 'issued' THEN 'C26TAA/1' ELSE issued_number END, issued_at = CASE WHEN $3 = 'issued' THEN pg_catalog.now() ELSE issued_at END WHERE org_id = $1 AND id = $2`,
        [o.orgId, draftId, state],
      );
    }
  };
  const sync = async (o: Org, legalEntityId: string | null = null) => execute<{ added: number; series: Series[] }>(o, 'finance.einvoice_series.sync', { legalEntityId, provider: 'sandbox' });
  const auditOf = (o: Org, command: string) =>
    admin(async (c) => (await c.query<{ detail: Record<string, unknown>; target_id: string | null }>(`SELECT detail, target_id FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = $2 AND outcome = 'ok' ORDER BY occurred_at`, [o.orgId, command])).rows);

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
    const worker = new URL(adminUrl);
    worker.username = 'ludy_worker';
    worker.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: worker.toString(), max: 2 });
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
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

  it('reads the series from the offline provider once: the first is the default, owners and admins only', async () => {
    const o = await org();
    expect(await query<Series[]>(o, 'finance.einvoice_series.list', {})).toEqual([]);
    const first = await sync(o);
    expect(first.added).toBe(4);
    expect(first.series.map((s) => `${s.templateNo}/${s.symbol}:${s.isDefault}`)).toEqual([
      '1/C26MSB:false',
      '1/C26TSB:true',
      '1/K26TSB:false',
      '2/C26TSM:false',
    ]);
    expect((await sync(o, null)).added).toBe(0);
    expect((await execute<{ added: number }>(o, 'finance.einvoice_series.sync', { legalEntityId: null, provider: 'sandbox' }, o.admin)).added).toBe(0);
    for (const who of [o.member, o.viewer]) await expect(execute(o, 'finance.einvoice_series.sync', { legalEntityId: null, provider: 'sandbox' }, who)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    for (const who of [o.owner, o.admin, o.member, o.viewer]) expect(await query<Series[]>(o, 'finance.einvoice_series.list', {}, who)).toHaveLength(4);
    expect(await auditOf(o, 'finance.einvoice_series.sync')).toMatchObject([{ detail: { provider: 'sandbox', added: 4 } }, { detail: { added: 0 } }, { detail: { added: 0 } }]);
  });

  it('saves a draft with amounts computed by the server, to the whole dong, and refuses a typed total', async () => {
    const o = await org();
    const [series] = (await sync(o)).series;
    const saved = await execute<Draft>(o, 'finance.einvoice_draft.save', form(series?.id ?? null), o.member);
    // Line 1: 2 x 100000 = 200000, VAT 10% = 20000. Line 2: 1.5 x 33333 = 49999.5 -> 50000 (half up), VAT 8% = 4000.
    expect(saved.state).toBe('draft');
    expect(saved.lines.map((l) => [l.amount, l.vatAmount, l.vatRate])).toEqual([
      ['200000', '20000', '10%'],
      ['50000', '4000', '8%'],
    ]);
    expect([saved.subtotal, saved.vatAmount, saved.total]).toEqual(['250000', '24000', '274000']);
    expect(saved.issues).toEqual([]);
    expect(saved).toMatchObject({ seriesSymbol: series?.symbol ?? null, seriesKind: 'cash_register' });
    const bare = await execute<Draft>(o, 'finance.einvoice_draft.save', form(null));
    expect(bare).toMatchObject({ seriesSymbol: null, seriesKind: null });
    // The strict input has no place for a total, an amount or a VAT figure.
    await expect(execute(o, 'finance.einvoice_draft.save', { ...form(series?.id ?? null), total: '1' })).rejects.toBeDefined();
    await expect(
      execute(o, 'finance.einvoice_draft.save', form(series?.id ?? null, { lines: [{ description: 'Hàng', unit: null, quantity: '1', unitPrice: '1', vatRate: '10%', amount: '999' }] })),
    ).rejects.toBeDefined();
    const row = await admin(async (c) => (await c.query('SELECT subtotal::text, vat_amount::text, total::text FROM ludy_finance.einvoice_draft WHERE org_id = $1 AND id = $2', [o.orgId, saved.id])).rows[0]);
    expect(row).toEqual({ subtotal: '250000.0000', vat_amount: '24000.0000', total: '274000.0000' });
  });

  it('saves a draft that fails a check, with its issues, and shows the same issues on a live check', async () => {
    const o = await org();
    const bad = form(null, {
      date: '2999-01-01',
      buyer: { kind: 'business', partyId: null, taxCode: BAD_TAX_CODE, name: null, address: null, email: 'nope' },
      lines: [{ description: ' ', unit: null, quantity: '0', unitPrice: '5', vatRate: '7%' }],
    });
    const saved = await execute<Draft>(o, 'finance.einvoice_draft.save', bad);
    const codes = saved.issues.map((i) => `${i.field}:${i.code}`).sort();
    expect(codes).toEqual(
      [
        'date:DATE_FUTURE',
        'series:SERIES_REQUIRED',
        'buyer.taxCode:BUYER_TAX_CODE_CHECKSUM',
        'buyer.name:BUYER_NAME_REQUIRED',
        'buyer.address:BUYER_ADDRESS_REQUIRED',
        'buyer.email:BUYER_EMAIL_INVALID',
        'lines.1.description:LINE_DESCRIPTION_REQUIRED',
        'lines.1.quantity:LINE_QUANTITY_INVALID',
        'lines.1.vatRate:LINE_VAT_RATE_INVALID',
      ].sort(),
    );
    const { draftId: _draftId, legalEntityId: _entity, ...liveForm } = bad as Record<string, unknown>;
    const live = await query<{ issues: Array<{ field: string; code: string }>; total: string }>(o, 'finance.einvoice_draft.check', liveForm);
    expect(live.issues.map((i) => `${i.field}:${i.code}`).sort()).toEqual(codes);
    // A quantity that is not a number yet is an issue on its field in the live check (the form is being typed), never a refusal.
    const typing = await query<{ issues: Array<{ field: string; code: string }> }>(o, 'finance.einvoice_draft.check', { ...liveForm, lines: [{ description: 'x', unit: null, quantity: 'abc', unitPrice: '', vatRate: '10%' }] });
    expect(typing.issues.map((i) => i.code)).toEqual(expect.arrayContaining(['LINE_QUANTITY_INVALID', 'LINE_PRICE_INVALID']));
    // A consumer needs no buyer details.
    const consumer = await execute<Draft>(o, 'finance.einvoice_draft.save', form(null, { buyer: { kind: 'consumer', partyId: null, taxCode: null, name: null, address: null, email: null } }));
    expect(consumer.issues.map((i) => i.code)).toEqual(['SERIES_REQUIRED']);
  });

  it('edits a draft by replacing its lines, lists and gets it, and deletes it while it is a draft', async () => {
    const o = await org();
    const [series] = (await sync(o)).series;
    const saved = await execute<Draft>(o, 'finance.einvoice_draft.save', form(series?.id ?? null));
    const edited = await execute<Draft>(o, 'finance.einvoice_draft.save', form(series?.id ?? null, { draftId: saved.id, lines: [{ description: 'Chỉ một dòng', unit: null, quantity: '3', unitPrice: '1000', vatRate: 'KCT' }] }), o.admin);
    expect(edited.id).toBe(saved.id);
    expect(edited.lines).toHaveLength(1);
    expect([edited.subtotal, edited.vatAmount, edited.total]).toEqual(['3000', '0', '3000']);
    expect(await query<Array<{ id: string; total: string; seriesSymbol: string | null; seriesKind: string | null }>>(o, 'finance.einvoice_draft.list', {}, o.viewer)).toMatchObject([
      { id: saved.id, total: '3000', seriesSymbol: series?.symbol ?? null, seriesKind: 'cash_register' },
    ]);
    expect((await query<Draft>(o, 'finance.einvoice_draft.get', { draftId: saved.id }, o.viewer)).lines).toHaveLength(1);
    expect(await query<Draft>(o, 'finance.einvoice_draft.get', { draftId: saved.id }, o.viewer)).toMatchObject({ seriesSymbol: series?.symbol ?? null, seriesKind: 'cash_register' });
    expect(await execute(o, 'finance.einvoice_draft.delete', { draftId: saved.id }, o.member)).toEqual({ deleted: true });
    expect(await query<unknown[]>(o, 'finance.einvoice_draft.list', {})).toEqual([]);
    await expect(query(o, 'finance.einvoice_draft.get', { draftId: saved.id })).rejects.toMatchObject({ code: 'EINVOICE_DRAFT_NOT_FOUND' });
    expect(await admin(async (c) => (await c.query('SELECT count(*)::int AS n FROM ludy_finance.einvoice_draft_line WHERE org_id = $1', [o.orgId])).rows[0])).toEqual({ n: 0 });
  });

  it('refuses a viewer every write, another org everything, and a draft that has left the draft state', async () => {
    const o = await org();
    const [series] = (await sync(o)).series;
    await expect(execute(o, 'finance.einvoice_draft.save', form(series?.id ?? null), o.viewer)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const saved = await execute<Draft>(o, 'finance.einvoice_draft.save', form(series?.id ?? null));
    await expect(execute(o, 'finance.einvoice_draft.delete', { draftId: saved.id }, o.viewer)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const other = await org();
    await expect(query(other, 'finance.einvoice_draft.get', { draftId: saved.id })).rejects.toMatchObject({ code: 'EINVOICE_DRAFT_NOT_FOUND' });
    await expect(execute(other, 'finance.einvoice_draft.save', { ...form(null), draftId: saved.id })).rejects.toMatchObject({ code: 'EINVOICE_DRAFT_NOT_FOUND' });
    await expect(execute(other, 'finance.einvoice_draft.save', form(series?.id ?? null))).rejects.toMatchObject({ code: 'EINVOICE_SERIES_NOT_FOUND' });
    // The issue job (a later step) moves a draft on; once it has left `draft` an edit or a delete is refused.
    await moveDraft(o, saved.id, 'submitting');
    await expect(execute(o, 'finance.einvoice_draft.save', form(series?.id ?? null, { draftId: saved.id }))).rejects.toMatchObject({ code: 'EINVOICE_NOT_DRAFT' });
    await expect(execute(o, 'finance.einvoice_draft.delete', { draftId: saved.id })).rejects.toMatchObject({ code: 'EINVOICE_NOT_DRAFT' });
  });

  it('keeps a draft in the entity of its series: a series of another entity is refused, here and by the database', async () => {
    const o = await org();
    const branch = await admin(async (c) => (await c.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh', 'branch', $2) RETURNING id`, [o.orgId, o.owner])).rows[0]?.id as string);
    const main = (await sync(o)).series;
    const branchSeries = (await sync(o, branch)).series;
    expect(branchSeries.every((s) => s.legalEntityId === branch)).toBe(true);
    expect(branchSeries.map((s) => `${s.symbol}:${s.isDefault}`)).toEqual(['C26MSB:false', 'C26TSB:true', 'K26TSB:false', 'C26TSM:false']);
    const mainSeriesId = main[0]?.id as string;
    // A draft of the branch with a series of the main entity.
    await expect(execute(o, 'finance.einvoice_draft.save', form(mainSeriesId, { legalEntityId: branch }))).rejects.toMatchObject({ code: 'EINVOICE_SERIES_ENTITY' });
    const ok = await execute<Draft>(o, 'finance.einvoice_draft.save', form(branchSeries[0]?.id ?? null, { legalEntityId: branch }));
    expect(ok.legalEntityId).toBe(branch);
    // The entity of a draft never changes, and its series stays in it.
    await expect(execute(o, 'finance.einvoice_draft.save', form(branchSeries[0]?.id ?? null, { draftId: ok.id, legalEntityId: main[0]?.legalEntityId }))).rejects.toMatchObject({ code: 'EINVOICE_ENTITY_FIXED' });
    await expect(admin((c) => c.query('UPDATE ludy_finance.einvoice_draft SET series_id = $3 WHERE org_id = $1 AND id = $2', [o.orgId, ok.id, mainSeriesId]))).rejects.toMatchObject({ code: '23503' });
  });

  it('holds the row policies, the grants and the state guard in SQL, as ludy_app in each role\'s context', async () => {
    const o = await org();
    const [series] = (await sync(o)).series;
    const saved = await execute<Draft>(o, 'finance.einvoice_draft.save', form(series?.id ?? null));
    async function inContext<T>(who: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await enterUser(c, who, o.orgId);
        return await fn(c);
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
        c.release();
      }
    }
    const refused = (who: string, sqlText: string, params: unknown[], message: string, code = '42501') =>
      inContext(who, (c) => expect(c.query(sqlText, params)).rejects.toMatchObject({ code, message: expect.stringContaining(message) }));
    const changed = (who: string, sqlText: string, params: unknown[]) => inContext(who, async (c) => (await c.query(sqlText, params)).rowCount);
    // A viewer changes and removes nothing; a member edits a draft but cannot move its state, key or reference.
    expect(await changed(o.viewer, 'UPDATE ludy_finance.einvoice_draft SET buyer_name = $3 WHERE org_id = $1 AND id = $2', [o.orgId, saved.id, 'x'])).toBe(0);
    expect(await changed(o.viewer, 'DELETE FROM ludy_finance.einvoice_draft WHERE org_id = $1 AND id = $2', [o.orgId, saved.id])).toBe(0);
    expect(await changed(o.member, 'UPDATE ludy_finance.einvoice_draft SET buyer_name = $3 WHERE org_id = $1 AND id = $2', [o.orgId, saved.id, 'Tên mới'])).toBe(1);
    await refused(o.member, "UPDATE ludy_finance.einvoice_draft SET state = 'issued' WHERE org_id = $1 AND id = $2", [o.orgId, saved.id], 'EINVOICE_FIELD_LOCKED');
    await refused(o.member, 'UPDATE ludy_finance.einvoice_draft SET idempotency_key = gen_random_uuid() WHERE org_id = $1 AND id = $2', [o.orgId, saved.id], 'EINVOICE_FIELD_LOCKED');
    await refused(o.member, "UPDATE ludy_finance.einvoice_draft SET provider_ref = 'x' WHERE org_id = $1 AND id = $2", [o.orgId, saved.id], 'EINVOICE_FIELD_LOCKED');
    await refused(o.member, "INSERT INTO ludy_finance.einvoice_draft (org_id, state, invoice_date, buyer_kind, subtotal, vat_amount, total) VALUES ($1, 'issued', current_date, 'consumer', 0, 0, 0)", [o.orgId], 'EINVOICE_NOT_DRAFT');
    // A series: owners and admins write, a member does not; the series' own columns are fixed.
    expect(await changed(o.admin, 'UPDATE ludy_finance.einvoice_series SET description = $3 WHERE org_id = $1 AND id = $2', [o.orgId, series?.id, 'mô tả'])).toBe(1);
    expect(await changed(o.member, 'UPDATE ludy_finance.einvoice_series SET description = $3 WHERE org_id = $1 AND id = $2', [o.orgId, series?.id, 'mô tả'])).toBe(0);
    await refused(o.owner, 'UPDATE ludy_finance.einvoice_series SET symbol = $3 WHERE org_id = $1 AND id = $2', [o.orgId, series?.id, 'C26TXX'], 'permission denied');
    // Once the job has moved the draft on, a member can neither edit it, nor its lines, nor delete either (the system context, the job, can).
    await moveDraft(o, saved.id, 'submitting', 'pending');
    await refused(o.member, 'UPDATE ludy_finance.einvoice_draft SET buyer_name = $3 WHERE org_id = $1 AND id = $2', [o.orgId, saved.id, 'z'], 'EINVOICE_NOT_DRAFT');
    await refused(o.member, 'DELETE FROM ludy_finance.einvoice_draft WHERE org_id = $1 AND id = $2', [o.orgId, saved.id], 'EINVOICE_NOT_DRAFT');
    await refused(o.member, 'UPDATE ludy_finance.einvoice_draft_line SET description = $3 WHERE org_id = $1 AND draft_id = $2', [o.orgId, saved.id, 'z'], 'EINVOICE_NOT_DRAFT');
    await refused(o.member, 'DELETE FROM ludy_finance.einvoice_draft_line WHERE org_id = $1 AND draft_id = $2', [o.orgId, saved.id], 'EINVOICE_NOT_DRAFT');
    await refused(o.member, "INSERT INTO ludy_finance.einvoice_draft_line (org_id, draft_id, line_no, description, quantity, unit_price, amount, vat_rate, vat_amount) VALUES ($1, $2, 9, 'x', 1, 1, 1, '10%', 0)", [o.orgId, saved.id], 'EINVOICE_NOT_DRAFT');
    // A line cannot be moved out of the sent draft into another draft of the entity (the guard looks at the draft it leaves as well as the one it goes to).
    const target = await execute<Draft>(o, 'finance.einvoice_draft.save', form(series?.id ?? null));
    await refused(o.member, 'UPDATE ludy_finance.einvoice_draft_line SET draft_id = $3, line_no = 50 WHERE org_id = $1 AND draft_id = $2', [o.orgId, saved.id, target.id], 'EINVOICE_NOT_DRAFT');
    // A person cannot choose a draft's key, and nobody gets an issued or pending draft without the provider's reference.
    const chosen = randomUUID();
    const made = await inContext(o.member, async (c) => (await c.query<{ idempotency_key: string }>("INSERT INTO ludy_finance.einvoice_draft (org_id, idempotency_key, invoice_date, buyer_kind, subtotal, vat_amount, total) VALUES ($1, $2, current_date, 'consumer', 0, 0, 0) RETURNING idempotency_key", [o.orgId, chosen])).rows[0]);
    expect(made?.idempotency_key).not.toBe(chosen);
    await moveDraft(o, target.id, 'submitting');
    await expect(asJob(o, "UPDATE ludy_finance.einvoice_draft SET state = 'issued', provider_ref = NULL WHERE org_id = $1 AND id = $2", [o.orgId, target.id])).rejects.toMatchObject({ code: '23514' });
  });

  // The issue job is a worker login in the org's system context. It moves a draft along the machine of the guard and no other way; every case below runs as that
  // login with the guards on (no replica mode), and the refused ones leave the row as it was.
  it('moves a draft only along the state machine in a system context: no skipped step, no new key, no edit after it left draft, no delete', async () => {
    const o = await org();
    const [series] = (await sync(o)).series;
    const fresh = () => execute<Draft>(o, 'finance.einvoice_draft.save', form(series?.id ?? null));
    const row = async (id: string) =>
      admin(async (c) => (await c.query<{ state: string; provider_ref: string | null; idempotency_key: string; buyer_name: string | null; error_code: string | null }>('SELECT state, provider_ref, idempotency_key, buyer_name, error_code FROM ludy_finance.einvoice_draft WHERE org_id = $1 AND id = $2', [o.orgId, id])).rows[0]);
    const update = (id: string, sets: string, params: unknown[] = [], mark: string | null = null) => asJob(o, `UPDATE ludy_finance.einvoice_draft SET ${sets} WHERE org_id = $1 AND id = $2`, [o.orgId, id, ...params], mark);
    const stuck = (what: Promise<unknown>, code = 'EINVOICE_STATE') => expect(what).rejects.toMatchObject({ code: '42501', message: expect.stringContaining(code) });
    const del = (table: string, where: string, id: string, mark: string | null = null) => asJob(o, `DELETE FROM ludy_finance.${table} WHERE org_id = $1 AND ${where} = $2`, [o.orgId, id], mark);

    // From `draft` the only step is `submitting`; any other state is refused, with or without the provider's reference.
    const a = await fresh();
    const keyA = (await row(a.id))?.idempotency_key;
    for (const to of ['pending', 'issued', 'rejected', 'failed']) await stuck(update(a.id, "state = $3, provider_ref = CASE WHEN $3 IN ('pending', 'issued') THEN 'sbx-1' END", [to]));
    await stuck(update(a.id, "state = 'submitting', provider_ref = 'sbx-1'"));
    await stuck(update(a.id, 'idempotency_key = gen_random_uuid()'));
    await stuck(update(a.id, "provider_ref = 'sbx-1'"));
    expect(await row(a.id)).toMatchObject({ state: 'draft', provider_ref: null, idempotency_key: keyA });
    // The job may not write a draft in a state of its own either: an insert is a `draft` with no reference.
    const insert = (state: string, ref: string | null) =>
      asJob(o, "INSERT INTO ludy_finance.einvoice_draft (org_id, state, provider_ref, invoice_date, buyer_kind, subtotal, vat_amount, total) VALUES ($1, $2, $3, current_date, 'consumer', 0, 0, 0)", [o.orgId, state, ref]);
    await stuck(insert('submitting', null));
    await stuck(insert('draft', 'sbx-1'));
    expect((await insert('draft', null)).rowCount).toBe(1);

    // submitting: the content is frozen, the key stays, and the only ways on are pending, issued, rejected and failed.
    await moveDraft(o, a.id, 'submitting');
    await stuck(update(a.id, "buyer_name = 'Đổi tên'"));
    await stuck(update(a.id, 'idempotency_key = gen_random_uuid()'));
    await stuck(update(a.id, "state = 'draft'"));
    await stuck(update(a.id, "state = 'submitting', provider_ref = 'sbx-1'"));
    // pending: the reference is set once, from empty; it never changes after.
    await moveDraft(o, a.id, 'pending');
    expect(await row(a.id)).toMatchObject({ state: 'pending', provider_ref: 'sbx-test', idempotency_key: keyA });
    await stuck(update(a.id, "provider_ref = 'sbx-2'"));
    await stuck(update(a.id, "state = 'submitting'"));
    await stuck(update(a.id, "state = 'draft'"));
    // issued is terminal: nothing moves it, edits it or removes it, whoever the writer, the purge's mark forged included; its lines are as fixed.
    await moveDraft(o, a.id, 'issued');
    for (const sets of ["state = 'failed'", "state = 'rejected'", "state = 'draft'", "state = 'submitting'", "buyer_name = 'x'", "provider_ref = 'sbx-3'", 'idempotency_key = gen_random_uuid()']) {
      await stuck(update(a.id, sets));
    }
    await stuck(del('einvoice_draft', 'id', a.id));
    await stuck(del('einvoice_draft', 'id', a.id, o.orgId));
    await stuck(del('einvoice_draft_line', 'draft_id', a.id), 'EINVOICE_NOT_DRAFT');
    await stuck(del('einvoice_draft_line', 'draft_id', a.id, o.orgId), 'EINVOICE_NOT_DRAFT');
    await stuck(asJob(o, "UPDATE ludy_finance.einvoice_draft_line SET description = 'x' WHERE org_id = $1 AND draft_id = $2", [o.orgId, a.id]), 'EINVOICE_NOT_DRAFT');
    expect(await row(a.id)).toMatchObject({ state: 'issued', provider_ref: 'sbx-test', idempotency_key: keyA, buyer_name: 'Công ty Mua Thử' });
    expect(await admin(async (c) => (await c.query('SELECT count(*)::int AS n FROM ludy_finance.einvoice_draft_line WHERE org_id = $1 AND draft_id = $2', [o.orgId, a.id])).rows[0])).toEqual({ n: 2 });

    // A rejected invoice's key is never reused: back to `draft` needs a new key and no reference, and a person edits the draft again.
    const b = await fresh();
    const keyB = (await row(b.id))?.idempotency_key;
    await moveDraft(o, b.id, 'submitting', 'rejected');
    await stuck(update(b.id, "state = 'draft', provider_ref = NULL"));
    await stuck(update(b.id, "state = 'pending', provider_ref = 'sbx-1'"));
    await stuck(update(b.id, "state = 'failed'"));
    // Back to `draft` is a clean slate: a new key, and no reference and no submit time of the rejected try (the guard says so).
    await stuck(update(b.id, "state = 'draft', provider_ref = NULL, idempotency_key = gen_random_uuid()"));
    await update(b.id, "state = 'draft', provider_ref = NULL, submitted_at = NULL, idempotency_key = gen_random_uuid()");
    const back = await row(b.id);
    expect(back?.state).toBe('draft');
    expect(back?.idempotency_key).not.toBe(keyB);
    expect(await execute<Draft>(o, 'finance.einvoice_draft.save', form(series?.id ?? null, { draftId: b.id }))).toMatchObject({ id: b.id, state: 'draft' });
    // The same with a reference the provider gave to the rejected invoice: it must be cleared along with the key.
    const b2 = await fresh();
    await moveDraft(o, b2.id, 'submitting');
    await update(b2.id, "state = 'rejected', provider_ref = 'sbx-rej'");
    await stuck(update(b2.id, "state = 'draft', idempotency_key = gen_random_uuid()"));
    await update(b2.id, "state = 'draft', provider_ref = NULL, submitted_at = NULL, idempotency_key = gen_random_uuid()");
    expect((await row(b2.id))?.provider_ref).toBeNull();

    // failed goes back to draft only for a code that says nothing was sent (a new key, a clean slate), never back to submitting, and an invoice whose fate is unknown stays failed.
    const c = await fresh();
    await moveDraft(o, c.id, 'submitting', 'failed');
    await stuck(update(c.id, "state = 'draft'"));
    await stuck(update(c.id, "state = 'pending', provider_ref = 'sbx-1'"));
    await stuck(update(c.id, "state = 'issued', provider_ref = 'sbx-1'"));
    await stuck(update(c.id, "state = 'submitting'"));
    await stuck(update(c.id, "state = 'rejected'"));
    // Failed with no code, or with STATUS_UNKNOWN (the provider may have the invoice): not back to a draft.
    await stuck(update(c.id, "state = 'draft', submitted_at = NULL, idempotency_key = gen_random_uuid()"));
    await update(c.id, "error_code = 'STATUS_UNKNOWN'");
    await stuck(update(c.id, "state = 'draft', submitted_at = NULL, idempotency_key = gen_random_uuid()"));
    // Failed before the send: back to a draft with a new key, no submit time and the code kept.
    const keyC = (await row(c.id))?.idempotency_key;
    await update(c.id, "error_code = 'TAX_CODE_NEEDED'");
    await stuck(update(c.id, "state = 'draft', submitted_at = NULL"));
    await update(c.id, "state = 'draft', submitted_at = NULL, idempotency_key = gen_random_uuid()");
    expect(await row(c.id)).toMatchObject({ state: 'draft', error_code: 'TAX_CODE_NEEDED' });
    expect((await row(c.id))?.idempotency_key).not.toBe(keyC);

    // A draft that has left `draft` is removed only by the org's purge: not by the job, not by an owner, not with the mark forged.
    const d = await fresh();
    await moveDraft(o, d.id, 'submitting');
    await stuck(del('einvoice_draft', 'id', d.id));
    await stuck(del('einvoice_draft', 'id', d.id, o.orgId));
    await expect(execute(o, 'finance.einvoice_draft.delete', { draftId: d.id })).rejects.toMatchObject({ code: 'EINVOICE_NOT_DRAFT' });
    expect((await row(d.id))?.state).toBe('submitting');
    // A line of a draft still in `draft` is a person's to change, and the job may remove it as the system context (the guard looks at the draft's state only).
    const e = await fresh();
    expect((await del('einvoice_draft_line', 'draft_id', e.id)).rowCount).toBe(2);
  });

  it('lets an owner remove the member who made a draft the job has moved on, and the party a draft names', async () => {
    const o = await org();
    const [series] = (await sync(o)).series;
    const saved = await execute<Draft>(o, 'finance.einvoice_draft.save', form(series?.id ?? null), o.member);
    await moveDraft(o, saved.id, 'submitting', 'pending');
    await execute(o, 'kernel.member.remove', { userId: o.member });
    expect(await admin(async (c) => (await c.query('SELECT created_by, state FROM ludy_finance.einvoice_draft WHERE org_id = $1 AND id = $2', [o.orgId, saved.id])).rows[0])).toEqual({ created_by: null, state: 'pending' });
  });

  it('lets only the foreign key empty who made a draft and the party it names, and refuses a statement that changes who made it or when, in every state (#2561)', async () => {
    const o = await org();
    const [series] = (await sync(o)).series;
    const party = await admin(async (c) => (await c.query<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, source_trust) VALUES ($1, 'Khách hàng thử', 'external') RETURNING id", [o.orgId])).rows[0]?.id as string);
    async function inContext<T>(who: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await enterUser(c, who, o.orgId);
        return await fn(c);
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
        c.release();
      }
    }
    const byMember = (sets: string, id: string) => inContext(o.member, (c) => c.query(`UPDATE ludy_finance.einvoice_draft SET ${sets} WHERE org_id = $1 AND id = $2`, [o.orgId, id]));
    const byJob = (sets: string, id: string) => asJob(o, `UPDATE ludy_finance.einvoice_draft SET ${sets} WHERE org_id = $1 AND id = $2`, [o.orgId, id]);
    const stuck = (what: Promise<unknown>, message: string) => expect(what).rejects.toMatchObject({ code: '42501', message: expect.stringContaining(message) });
    const row = async (id: string) =>
      admin(async (c) => (await c.query<{ state: string; created_by: string | null; buyer_party_id: string | null }>('SELECT state, created_by, buyer_party_id FROM ludy_finance.einvoice_draft WHERE org_id = $1 AND id = $2', [o.orgId, id])).rows[0]);
    // A draft the member made, naming the party (set as the database owner: the draft's own rules let a person edit it), then moved on as the job does.
    const made = async (...to: Array<'submitting' | 'pending' | 'issued'>) => {
      const saved = await execute<Draft>(o, 'finance.einvoice_draft.save', form(series?.id ?? null), o.member);
      await admin((c) => c.query('UPDATE ludy_finance.einvoice_draft SET buyer_party_id = $3 WHERE org_id = $1 AND id = $2', [o.orgId, saved.id, party]));
      if (to.length > 0) await moveDraft(o, saved.id, ...to);
      return saved.id;
    };
    const drafts = { draft: await made(), pending: await made('submitting', 'pending'), issued: await made('submitting', 'issued') };

    for (const [state, id] of Object.entries(drafts)) {
      // Who made it and when: no statement changes either, in any state, for a member or for the job (a NULL included, which the guard used to take for the foreign key's).
      for (const sets of ['created_by = NULL', `created_by = '${o.owner}'`, "created_at = pg_catalog.now() - interval '1 day'"]) {
        await stuck(byMember(sets, id), 'EINVOICE_FIELD_LOCKED');
        await stuck(byJob(sets, id), 'EINVOICE_STATE');
      }
      if (state === 'draft') {
        // The party of a draft is still a person's to edit while it is a draft.
        expect((await byMember('buyer_party_id = NULL', id)).rowCount).toBe(1);
      } else {
        await stuck(byMember('buyer_party_id = NULL', id), 'EINVOICE_NOT_DRAFT');
        await stuck(byJob('buyer_party_id = NULL', id), 'EINVOICE_STATE');
      }
      expect(await row(id)).toEqual({ state, created_by: o.member, buyer_party_id: party });
    }

    // The foreign keys' own action still empties both, whatever the state: the party removed, then the member.
    await admin((c) => c.query('DELETE FROM ludy_kernel.party WHERE org_id = $1 AND id = $2', [o.orgId, party]));
    for (const [state, id] of Object.entries(drafts)) expect(await row(id)).toEqual({ state, created_by: o.member, buyer_party_id: null });
    await execute(o, 'kernel.member.remove', { userId: o.member });
    for (const [state, id] of Object.entries(drafts)) expect(await row(id)).toEqual({ state, created_by: null, buyer_party_id: null });
  });

  it('stamps who made a draft and when on insert: the acting user and now, whatever the statement names, and nobody for the system (#2561)', async () => {
    const o = await org();
    const [series] = (await sync(o)).series;
    async function inContext<T>(who: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await enterUser(c, who, o.orgId);
        return await fn(c);
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
        c.release();
      }
    }
    type Stamp = { created_by: string | null; created_at: Date; updated_at: Date };
    const OLD = '2001-02-03T04:05:06Z';
    // The statement names another member, an old time, or nobody: the row comes back with the acting user and the database's time.
    const insert = (columns: string, values: string) =>
      `INSERT INTO ludy_finance.einvoice_draft (org_id, ${columns}invoice_date, buyer_kind, subtotal, vat_amount, total) VALUES ($1, ${values}current_date, 'consumer', 0, 0, 0) RETURNING created_by, created_at, updated_at`;
    const near = (at: Date) => expect(Math.abs(Date.now() - new Date(at).getTime())).toBeLessThan(5 * 60_000);
    for (const who of [o.member, o.admin, o.owner]) {
      const other = who === o.owner ? o.member : o.owner;
      for (const [columns, values] of [
        ['created_by, created_at, updated_at, ', `'${other}', '${OLD}', '${OLD}', `],
        ['created_by, ', 'NULL, '],
        ['', ''],
      ] as const) {
        const row = await inContext(who, async (c) => (await c.query<Stamp>(insert(columns, values), [o.orgId])).rows[0] as Stamp);
        expect(row.created_by).toBe(who);
        near(row.created_at);
        near(row.updated_at);
      }
    }
    // The job (the system context) has no user to name: whatever the statement says, `created_by` is empty and the times are now.
    const system = (await asJob(o, insert('created_by, created_at, updated_at, ', `'${o.member}', '${OLD}', '${OLD}', `), [o.orgId])).rows[0] as Stamp;
    expect(system.created_by).toBeNull();
    near(system.created_at);
    near(system.updated_at);
    // The command still records the acting user, and the times are the database's: nothing changed for a person who saves a draft.
    const saved = await execute<Draft>(o, 'finance.einvoice_draft.save', form(series?.id ?? null), o.member);
    const stored = await admin(async (c) => (await c.query<Stamp>('SELECT created_by, created_at, updated_at FROM ludy_finance.einvoice_draft WHERE org_id = $1 AND id = $2', [o.orgId, saved.id])).rows[0] as Stamp);
    expect(stored.created_by).toBe(o.member);
    near(stored.created_at);
    // A later edit still moves `updated_at` (the commands set it) and never `created_at`. `updated_at` is first put an hour back (as the database owner, which the draft's
    // rules allow for a draft), so the edit has a value written before it to move strictly past, whatever the clocks.
    await admin((c) => c.query("UPDATE ludy_finance.einvoice_draft SET updated_at = pg_catalog.now() - interval '1 hour' WHERE org_id = $1 AND id = $2", [o.orgId, saved.id]));
    const hourAgo = await admin(async (c) => (await c.query<Stamp>('SELECT created_by, created_at, updated_at FROM ludy_finance.einvoice_draft WHERE org_id = $1 AND id = $2', [o.orgId, saved.id])).rows[0] as Stamp);
    const edited = await execute<Draft>(o, 'finance.einvoice_draft.save', form(series?.id ?? null, { draftId: saved.id }), o.member);
    const after = await admin(async (c) => (await c.query<Stamp>('SELECT created_by, created_at, updated_at FROM ludy_finance.einvoice_draft WHERE org_id = $1 AND id = $2', [o.orgId, edited.id])).rows[0] as Stamp);
    expect(after.created_by).toBe(o.member);
    expect(new Date(after.created_at).getTime()).toBe(new Date(stored.created_at).getTime());
    expect(new Date(after.updated_at).getTime()).toBeGreaterThan(new Date(hourAgo.updated_at).getTime());
  });

  it('refuses amounts the database cannot hold, in words, and saves the same series reads from two syncs once', async () => {
    const o = await org();
    const [series] = (await sync(o)).series;
    await expect(
      execute(o, 'finance.einvoice_draft.save', form(series?.id ?? null, { lines: [{ description: 'Quá lớn', unit: null, quantity: '999999999999', unitPrice: '999999999999', vatRate: '10%' }] })),
    ).rejects.toMatchObject({ code: 'EINVOICE_TOTAL_TOO_LARGE' });
    const p = await org();
    const both = await Promise.all([sync(p), sync(p, null)]);
    expect(both.map((r) => r.added).sort()).toEqual([0, 4]);
    const rows = await query<Series[]>(p, 'finance.einvoice_series.list', {});
    expect(rows).toHaveLength(4);
    expect(rows.filter((s) => s.isDefault)).toHaveLength(1);
  });

  it('writes a tax code in its written form, keeps no buyer details on a consumer and lists the drafts of one entity', async () => {
    const o = await org();
    const branch = await admin(async (c) => (await c.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh danh sách', 'branch', $2) RETURNING id`, [o.orgId, o.owner])).rows[0]?.id as string);
    const [series] = (await sync(o)).series;
    const [branchSeries] = (await sync(o, branch)).series;
    // A branch code typed as 13 digits is kept with its dash (the shape a provider takes), a spaced code without its spaces.
    const branchCode = `${VALID_TAX_CODE}001`;
    const saved = await execute<Draft & { buyer: { taxCode: string | null } }>(o, 'finance.einvoice_draft.save', form(series?.id ?? null, { buyer: { kind: 'business', partyId: null, taxCode: branchCode, name: 'Chi nhánh mua', address: '2 Phố Thử', email: null } }));
    expect(saved.buyer.taxCode).toBe(`${VALID_TAX_CODE}-001`);
    expect(saved.issues).toEqual([]);
    expect(saved).toMatchObject({ seriesSymbol: series?.symbol ?? null, seriesKind: 'cash_register' });
    const bare = await execute<Draft>(o, 'finance.einvoice_draft.save', form(null));
    expect(bare).toMatchObject({ seriesSymbol: null, seriesKind: null });
    const spaced = await execute<Draft & { buyer: { taxCode: string | null } }>(o, 'finance.einvoice_draft.save', form(series?.id ?? null, { buyer: { kind: 'business', partyId: null, taxCode: ` ${VALID_TAX_CODE.slice(0, 4)} ${VALID_TAX_CODE.slice(4)} `, name: 'Công ty có dấu cách', address: '3 Phố Thử', email: null } }));
    expect(spaced.buyer.taxCode).toBe(VALID_TAX_CODE);
    // A consumer carries nothing of what the form held before the kind was chosen.
    const consumer = await execute<Draft & { buyer: Record<string, unknown> }>(o, 'finance.einvoice_draft.save', form(series?.id ?? null, { buyer: { kind: 'consumer', partyId: null, taxCode: VALID_TAX_CODE, name: 'Không nên lưu', address: 'x', email: 'x@y.test' } }));
    expect(consumer.buyer).toMatchObject({ kind: 'consumer', taxCode: null, name: null, address: null, email: null });
    // A draft of the branch is not on the main entity's list, and the other way round.
    const onBranch = await execute<Draft>(o, 'finance.einvoice_draft.save', form(branchSeries?.id ?? null, { legalEntityId: branch }));
    const ids = async (entity: string | undefined) => (await query<Array<{ id: string }>>(o, 'finance.einvoice_draft.list', entity ? { legalEntityId: entity } : {})).map((d) => d.id).sort();
    expect(await ids(branch)).toEqual([onBranch.id]);
    expect(await ids(series?.legalEntityId)).toEqual([saved.id, bare.id, spaced.id, consumer.id].sort());
    expect(await ids(undefined)).toEqual([saved.id, bare.id, spaced.id, consumer.id, onBranch.id].sort());
  });

  it('refuses 8% outside its period by the sale date, and keeps the identity of an individual buyer masked in lists (#3678)', async () => {
    const o = await org();
    const [series] = (await sync(o)).series;
    const REFUSED = 'lines.1.vatRate:LINE_VAT_RATE_REDUCED_OUTSIDE_PERIOD';
    const eight = [{ description: 'Hàng', unit: null, quantity: '1', unitPrice: '100000', vatRate: '8%' }];
    const codesOf = async (extra: Record<string, unknown>) => {
      const { draftId: _draftId, legalEntityId: _entity, ...live } = form(series?.id ?? null, { lines: eight, ...extra }) as Record<string, unknown>;
      return (await query<{ issues: Array<{ field: string; code: string }> }>(o, 'finance.einvoice_draft.check', live)).issues.map((i) => `${i.field}:${i.code}`);
    };
    // The last day of the period passes and the next is refused (both can also be "in the future" on the day the suite runs: that is another issue).
    expect(await codesOf({ date: '2026-12-31' })).not.toContain(REFUSED);
    expect(await codesOf({ date: '2027-01-01' })).toContain(REFUSED);
    // A sale made inside the period and invoiced after it is judged on the sale date.
    expect(await codesOf({ date: '2027-01-04', saleDate: '2026-12-30', lateReason: 'Chờ khách xác nhận' })).not.toContain(REFUSED);
    // An individual buyer's identity: kept, masked in the list, whole in the draft, cleared for a business, refused when it is the wrong shape.
    const individual = (identity: unknown) => ({ kind: 'individual', partyId: null, taxCode: null, name: 'Nguyễn Văn Thử', address: null, email: null, identity });
    const saved = await execute<Draft & { buyer: { identity: { kind: string; value: string } | null } }>(o, 'finance.einvoice_draft.save', form(series?.id ?? null, { buyer: individual({ kind: 'cccd', value: ' 012345678901 ' }) }));
    expect(saved.buyer.identity).toEqual({ kind: 'cccd', value: '012345678901', nationality: null });
    expect(saved.issues.map((i) => i.code)).not.toContain('BUYER_IDENTITY_INVALID');
    const listed = (await query<Array<{ id: string; buyerIdentity: { kind: string; masked: string } | null }>>(o, 'finance.einvoice_draft.list', {})).find((d) => d.id === saved.id);
    expect(listed?.buyerIdentity).toEqual({ kind: 'cccd', masked: '•••••••••901' });
    expect(JSON.stringify(listed)).not.toContain('012345678901');
    const business = await execute<Draft & { buyer: { identity: unknown } }>(o, 'finance.einvoice_draft.save', form(series?.id ?? null, { buyer: { ...individual({ kind: 'cccd', value: '012345678901' }), kind: 'business', taxCode: VALID_TAX_CODE, name: 'Công ty Mua', address: '1 Phố Thử' } }));
    expect(business.buyer.identity).toBeNull();
    const wrong = await execute<Draft>(o, 'finance.einvoice_draft.save', form(series?.id ?? null, { buyer: individual({ kind: 'cccd', value: '12345' }) }));
    expect(wrong.issues.map((i) => `${i.field}:${i.code}`)).toContain('buyer.identity:BUYER_IDENTITY_INVALID');
    const stored = await admin(async (c) => (await c.query<{ buyer_identity_kind: string | null; buyer_identity: string | null }>('SELECT buyer_identity_kind, buyer_identity FROM ludy_finance.einvoice_draft WHERE org_id = $1 AND id = $2', [o.orgId, business.id])).rows[0]);
    expect(stored).toEqual({ buyer_identity_kind: null, buyer_identity: null });
  });

  it('asks a passport for the buyer\'s nationality, keeps it with the identity, drops it from any other kind and says "Bán cho người tiêu dùng" for a consumer in the list (#3709)', async () => {
    const o = await org();
    const [series] = (await sync(o)).series;
    const refusal = (promise: Promise<unknown>) => promise.then(() => 'accepted', (error: { code?: string }) => error.code);
    const individual = (identity: unknown) => ({ kind: 'individual', partyId: null, taxCode: null, name: 'John Smith', address: null, email: null, identity });
    type Saved = Draft & { buyer: { identity: { kind: string; value: string; nationality: string | null } | null } };
    const stored = async (id: string) => (await admin(async (c) => (await c.query<{ buyer_nationality: string | null }>('SELECT buyer_nationality FROM ludy_finance.einvoice_draft WHERE org_id = $1 AND id = $2', [o.orgId, id])).rows))[0]?.buyer_nationality;

    // A passport with no nationality, or with one that is not two letters, cannot be saved.
    expect(await refusal(execute(o, 'finance.einvoice_draft.save', form(series?.id ?? null, { buyer: individual({ kind: 'passport', value: 'B1234567', nationality: null }) })))).toBe('EINVOICE_BUYER_NATIONALITY_REQUIRED');
    expect(await refusal(execute(o, 'finance.einvoice_draft.save', form(series?.id ?? null, { buyer: individual({ kind: 'passport', value: 'B1234567', nationality: '  ' }) })))).toBe('EINVOICE_BUYER_NATIONALITY_REQUIRED');
    expect(await refusal(execute(o, 'finance.einvoice_draft.save', form(series?.id ?? null, { buyer: individual({ kind: 'passport', value: 'B1234567', nationality: 'USA' }) })))).toBe('EINVOICE_BUYER_NATIONALITY_INVALID');
    // The form's live check shows the same as an issue on its field while the person types.
    const { draftId: _draftId, legalEntityId: _entity, ...live } = form(series?.id ?? null, { buyer: individual({ kind: 'passport', value: 'B1234567', nationality: null }) }) as Record<string, unknown>;
    expect((await query<{ issues: Array<{ field: string; code: string }> }>(o, 'finance.einvoice_draft.check', live)).issues.map((i) => `${i.field}:${i.code}`)).toContain('buyer.nationality:BUYER_NATIONALITY_REQUIRED');

    // With one it is kept, written in capitals, returned with the identity and stored in its own column.
    const saved = await execute<Saved>(o, 'finance.einvoice_draft.save', form(series?.id ?? null, { buyer: individual({ kind: 'passport', value: 'b1234567', nationality: ' us ' }) }));
    expect(saved.buyer.identity).toEqual({ kind: 'passport', value: 'B1234567', nationality: 'US' });
    expect(saved.issues.map((i) => i.code)).not.toContain('BUYER_NATIONALITY_REQUIRED');
    expect(await stored(saved.id)).toBe('US');
    // The list shows the identity masked and never the nationality.
    const listed = (await query<Array<Record<string, unknown> & { id: string }>>(o, 'finance.einvoice_draft.list', {})).find((d) => d.id === saved.id);
    expect(JSON.stringify(listed)).not.toContain('"US"');

    // Any other kind drops one that was typed, and so does a business.
    const cccd = await execute<Saved>(o, 'finance.einvoice_draft.save', form(series?.id ?? null, { buyer: individual({ kind: 'cccd', value: '012345678901', nationality: 'US' }) }));
    expect(cccd.buyer.identity).toEqual({ kind: 'cccd', value: '012345678901', nationality: null });
    expect(await stored(cccd.id)).toBeNull();
    const business = await execute<Saved>(o, 'finance.einvoice_draft.save', form(series?.id ?? null, { buyer: { ...individual({ kind: 'passport', value: 'B1234567', nationality: 'US' }), kind: 'business', taxCode: VALID_TAX_CODE, name: 'Công ty Mua', address: '1 Phố Thử' } }));
    expect(business.buyer.identity).toBeNull();
    expect(await stored(business.id)).toBeNull();

    // The database holds the other half: a nationality only with a passport, in two capital letters.
    const direct = (set: string) => admin((c) => c.query(`UPDATE ludy_finance.einvoice_draft SET ${set} WHERE org_id = $1 AND id = $2`, [o.orgId, cccd.id]));
    await expect(direct("buyer_nationality = 'US'")).rejects.toMatchObject({ code: '23514' });
    await expect(admin((c) => c.query("UPDATE ludy_finance.einvoice_draft SET buyer_nationality = 'usa' WHERE org_id = $1 AND id = $2", [o.orgId, saved.id]))).rejects.toMatchObject({ code: '23514' });

    // A consumer gave nothing: the list says what the invoice will say.
    const consumer = await execute<Draft>(o, 'finance.einvoice_draft.save', form(series?.id ?? null, { buyer: { kind: 'consumer', partyId: null, taxCode: null, name: 'Left over', address: null, email: null, identity: null } }));
    const consumerRow = (await query<Array<{ id: string; buyerName: string | null }>>(o, 'finance.einvoice_draft.list', {})).find((d) => d.id === consumer.id);
    expect(consumerRow?.buyerName).toBe('Bán cho người tiêu dùng');
  });

  it('audits ids and counts only, never the buyer', async () => {
    const o = await org();
    const [series] = (await sync(o)).series;
    const saved = await execute<Draft>(o, 'finance.einvoice_draft.save', form(series?.id ?? null, { buyer: { kind: 'individual', partyId: null, taxCode: '012345678901', name: 'Nguyễn Văn Bí Mật', address: '9 Phố Kín', email: 'bi.mat@example.test', identity: { kind: 'cccd', value: '987654321098' } } }));
    await execute(o, 'finance.einvoice_draft.delete', { draftId: saved.id });
    const events = await admin(async (c) =>
      (await c.query<{ blob: string }>(`SELECT (detail::text || coalesce(target_id::text, '') || coalesce(input_sha256, '')) AS blob FROM ludy_kernel.audit_event WHERE org_id = $1 AND command LIKE 'finance.einvoice%'`, [o.orgId])).rows.map((r) => r.blob).join(' '),
    );
    for (const secret of ['Bí Mật', 'Phố Kín', 'bi.mat@example.test', '012345678901', '987654321098']) expect(events).not.toContain(secret);
    expect(await auditOf(o, 'finance.einvoice_draft.save')).toMatchObject([{ detail: { lines: 2, total: '274000', created: true, hasIdentity: true } }]);
  });

  it('groups lines via Map across multiple drafts and exposes non-enumerable truncated flag (#8441)', async () => {
    const o = await org();
    const [series] = (await sync(o)).series;
    const d1 = await execute<Draft>(o, 'finance.einvoice_draft.save', form(series?.id ?? null));
    const d2 = await execute<Draft>(o, 'finance.einvoice_draft.save', form(series?.id ?? null, { lines: [{ description: 'Dịch vụ tư vấn', unit: 'gói', quantity: '1', unitPrice: '500000', vatRate: '10%' }] }));
    const listed = await query<Array<{ id: string; total: string; issueCount: number }> & { truncated?: boolean }>(o, 'finance.einvoice_draft.list', {});
    expect(listed).toHaveLength(2);
    expect(listed.truncated).toBe(false);
    expect(listed.find((d) => d.id === d1.id)).toMatchObject({ total: '274000', issueCount: 0 });
    expect(listed.find((d) => d.id === d2.id)).toMatchObject({ total: '550000', issueCount: 0 });
  });

  it('paginates drafts via keyset cursor (invoice_date, id) without duplicates or gaps across same-date ties (#8507)', async () => {
    const o = await org();
    const [series] = (await sync(o)).series;
    const d1 = await execute<Draft>(o, 'finance.einvoice_draft.save', form(series?.id ?? null, { date: '2026-11-01' }));
    const d2 = await execute<Draft>(o, 'finance.einvoice_draft.save', form(series?.id ?? null, { date: '2026-11-02' }));
    const d3 = await execute<Draft>(o, 'finance.einvoice_draft.save', form(series?.id ?? null, { date: '2026-11-02' }));
    const d4 = await execute<Draft>(o, 'finance.einvoice_draft.save', form(series?.id ?? null, { date: '2026-11-03' }));
    const d5 = await execute<Draft>(o, 'finance.einvoice_draft.save', form(series?.id ?? null, { date: '2026-11-03' }));

    const full = await query<Array<{ id: string; date: string }>>(o, 'finance.einvoice_draft.list', {});
    expect(full.map((d) => d.id)).toHaveLength(5);
    expect(new Set(full.map((d) => d.id))).toEqual(new Set([d1.id, d2.id, d3.id, d4.id, d5.id]));

    type Page = {
      items: Array<{ id: string; date: string }>;
      truncated: boolean;
      nextCursor: { invoiceDate: string; id: string } | null;
    };

    const collected: string[] = [];
    let cursor: { invoiceDate: string; id: string } | undefined;
    let pages = 0;
    while (pages < 10) {
      const page = await query<Page>(o, 'finance.einvoice_draft.list', {
        paginated: true,
        limit: 2,
        ...(cursor ? { before: cursor } : {}),
      });
      pages += 1;
      for (const item of page.items) collected.push(item.id);
      if (!page.truncated) {
        expect(page.nextCursor).toBeNull();
        break;
      }
      expect(page.items).toHaveLength(2);
      expect(page.nextCursor).toEqual({
        invoiceDate: page.items[1]!.date,
        id: page.items[1]!.id,
      });
      cursor = page.nextCursor!;
    }

    expect(pages).toBe(3);
    expect(collected).toEqual(full.map((d) => d.id));
    expect(new Set(collected).size).toBe(5);
  });

  it('computes and stores 2-decimal USD drafts in a Global org and preserves an existing VND draft currency on edit (#12017)', async () => {
    const o = await org();
    await admin((c) =>
      c.query("UPDATE ludy_kernel.tenant SET base_currency = 'USD', localization_pack = 'global', country_code = 'US' WHERE org_id = $1", [o.orgId]),
    );

    const usdInput = {
      draftId: null,
      legalEntityId: null,
      date: IN_PERIOD,
      seriesId: null,
      buyer: {
        kind: 'business' as const,
        partyId: null,
        taxCode: '12-3456789',
        name: 'Northwind Trading LLC',
        address: '100 Market St, San Francisco, CA',
        email: 'ap@northwind.example',
      },
      lines: [{ description: 'Monthly plan', unit: 'seat', quantity: '1', unitPrice: '19.99', vatRate: '0%' }],
    };

    const checked = await query<{ subtotal: string; vatAmount: string; total: string; currency?: string; issues: Array<{ field: string; code: string }> }>(
      o,
      'finance.einvoice_draft.check',
      {
        date: usdInput.date,
        seriesId: usdInput.seriesId,
        buyer: usdInput.buyer,
        lines: usdInput.lines,
      },
    );
    expect(checked.currency).toBe('USD');
    expect(checked.total).toBe('19.99');
    expect(checked.issues).toEqual([]);

    const savedUsd = await execute<Draft & { currency: string }>(o, 'finance.einvoice_draft.save', usdInput);
    expect(savedUsd.currency).toBe('USD');
    expect(savedUsd.subtotal).toBe('19.99');
    expect(savedUsd.total).toBe('19.99');
    expect(savedUsd.issues).toEqual([]);

    // Simulate a legacy or order-handed-off VND draft living inside the USD Global org.
    const vndDraftId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.einvoice_draft
          (org_id, id, legal_entity_id, state, invoice_date, currency, buyer_kind, buyer_name, buyer_address, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, 'draft', $4, 'VND', 'business', 'Legacy VND Buyer', '1 Nguyen Hue', 1000000, 0, 1000000)`,
        [o.orgId, vndDraftId, savedUsd.legalEntityId, IN_PERIOD],
      );
      await c.query(
        `INSERT INTO ludy_finance.einvoice_draft_line
          (org_id, legal_entity_id, draft_id, line_no, description, quantity, unit_price, amount, vat_rate, vat_amount)
         VALUES ($1, $2, $3, 1, 'Legacy VND line', 1, 1000000, 1000000, '0%', 0)`,
        [o.orgId, savedUsd.legalEntityId, vndDraftId],
      );
    });

    const listed = await query<Array<{ id: string; currency?: string; total: string; issueCount: number }>>(
      o,
      'finance.einvoice_draft.list',
      {},
    );
    const usdRow = listed.find((r) => r.id === savedUsd.id);
    const vndRow = listed.find((r) => r.id === vndDraftId);
    expect(usdRow?.currency).toBe('USD');
    expect(usdRow?.total).toBe('19.99');
    expect(usdRow?.issueCount).toBe(0);
    expect(vndRow?.currency).toBe('VND');
    expect(vndRow?.total).toBe('1000000');

    // Re-saving the existing VND draft preserves currency='VND' and whole-dong rounding instead of overwriting with USD.
    const resavedVnd = await execute<Draft & { currency: string }>(o, 'finance.einvoice_draft.save', {
      draftId: vndDraftId,
      legalEntityId: savedUsd.legalEntityId,
      date: IN_PERIOD,
      seriesId: null,
      buyer: {
        kind: 'business',
        partyId: null,
        taxCode: null,
        name: 'Legacy VND Buyer',
        address: '1 Nguyen Hue',
        email: null,
      },
      lines: [{ description: 'Updated VND description', unit: null, quantity: '1', unitPrice: '1000000', vatRate: '0%' }],
    });
    expect(resavedVnd.currency).toBe('VND');
    expect(resavedVnd.total).toBe('1000000');
  });
});
