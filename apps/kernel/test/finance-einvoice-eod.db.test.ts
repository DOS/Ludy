// SPDX-License-Identifier: AGPL-3.0-only
// Cash-register (M) end-of-day (EOD) transmission tracking (#6467, Slice 4 of #2510, ADR-0044) on PostgreSQL 17:
// initializes `pending_eod` on issued M invoices (`not_applicable` on C/K), reconciles `pending_eod` -> `transmitted` / `failed`,
// surfaces Today attention when failed or overdue past Vietnam (UTC+7) day end, and enforces strict guard/tenancy isolation.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createSandboxEInvoiceProvider, type EInvoiceProvider } from '@ludy/einvoice';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, sha256Hex, type BlobStore, type CredentialBroker } from '@ludy/kernel-runtime';
import { enterpriseCheckDigit } from '@ludy/l10n-vn';
import { einvoiceDue, financeCommands, financeQueries } from '@ludy/mod-finance';
import { runEInvoiceIssue } from '../src/einvoice-issue-job.ts';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SELLER_TAX_CODE = '0101234564';
const PREFIX = '010010910';
const BUYER_TAX_CODE = `${PREFIX}${enterpriseCheckDigit(PREFIX)}`;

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

interface EodDraftRow {
  state: string;
  series_id: string | null;
  issued_number: string | null;
  issued_at: Date | null;
  signed_file_id: string | null;
  next_check_at: Date | null;
  eod_transmission_state: string;
  eod_transmitted_at: Date | null;
  idempotency_key: string;
}

suite('cash-register e-invoice EOD transmission tracking (#6467)', () => {
  const dbName = `ludy_test_einvoice_eod_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rt: Runtime;
  let worker: Runtime;
  const store = new MemoryStore();
  const broker = {} as CredentialBroker;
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
  const rows = <T extends pg.QueryResultRow = Record<string, unknown>>(text: string, values: unknown[] = []) =>
    admin(async (c) => (await c.query<T>(text, values)).rows);
  const fixture = (text: string, values: unknown[]) =>
    admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(text, values);
      await c.query('COMMIT');
    });
  const identity = (name: string) =>
    upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@eod.test`, name: null });

  type Org = {
    orgId: string;
    owner: string;
    admin: string;
    entityId: string;
    codedSeriesId: string;
    nonCodedSeriesId: string;
    cashRegisterSeriesId: string;
  };

  async function makeOrg(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty MTT ${randomUUID().slice(0, 6)}`);
    const adminUser = await identity('admin');
    await admin((c) => c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')", [orgId, adminUser]));
    await rt.execute('kernel.org.set_tax_code', { taxCode: SELLER_TAX_CODE }, { actor: asUser(owner), orgId, idempotencyKey: randomUUID() });
    const entityId = (await rows<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))[0]?.id ?? '';
    const channel = randomUUID();
    await admin(async (c) => {
      await c.query('INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, $3, $4, $5, $6)', [
        orgId,
        channel,
        'einvoice_sandbox',
        `acct-${channel.slice(0, 8)}`,
        'Hóa đơn thử',
        owner,
      ]);
      await c.query("INSERT INTO ludy_finance.einvoice_connection (org_id, channel_connection_id, provider, seller_tax_code) VALUES ($1, $2, 'einvoice_sandbox', $3)", [
        orgId,
        channel,
        SELLER_TAX_CODE,
      ]);
    });
    const synced = await rt.execute<{ series: Array<{ id: string; symbol: string }> }>(
      'finance.einvoice_series.sync',
      { legalEntityId: null, provider: 'sandbox' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    return {
      orgId,
      owner,
      admin: adminUser,
      entityId,
      codedSeriesId: synced.series.find((s) => s.symbol === 'C26TSB')!.id,
      nonCodedSeriesId: synced.series.find((s) => s.symbol === 'K26TSB')!.id,
      cashRegisterSeriesId: synced.series.find((s) => s.symbol === 'C26MSB')!.id,
    };
  }

  const execute = <T>(o: Pick<Org, 'orgId' | 'owner'>, name: string, input: unknown, user = o.owner) =>
    rt.execute<T>(name, input, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });
  const query = <T>(o: Pick<Org, 'orgId' | 'owner'>, name: string, input: unknown, user = o.owner) =>
    rt.query<T>(name, input, { actor: asUser(user), orgId: o.orgId });

  async function issueWithSeries(o: Org, seriesId: string, provider: EInvoiceProvider, consumer = false): Promise<string> {
    const saved = await execute<{ id: string }>(o, 'finance.einvoice_draft.save', {
      draftId: null,
      legalEntityId: null,
      date: '2026-11-03',
      seriesId,
      buyer: consumer
        ? { kind: 'consumer', partyId: null, taxCode: null, name: null, address: null, email: null }
        : { kind: 'business', partyId: null, taxCode: BUYER_TAX_CODE, name: 'Công ty Mua', address: '1 Phố Thử', email: null },
      lines: [{ description: 'Cà phê sữa', unit: 'ly', quantity: '2', unitPrice: '35000', vatRate: '8%' }],
    });
    const { proposalId } = await execute<{ proposalId: string }>(o, 'kernel.proposal.request', {
      command: 'finance.einvoice.issue',
      input: { draftId: saved.id },
    });
    await execute(o, 'kernel.proposal.approve', { id: proposalId, revision: 1 }, o.admin);
    const done = await runEInvoiceIssue({ runtime: worker, broker, store, providers: { sandbox: provider } }, { orgId: o.orgId, draftId: saved.id });
    expect(done).toEqual({ action: 'issue', state: 'issued' });
    return saved.id;
  }

  const draftRow = async (o: Org, id: string) =>
    (
      await rows<EodDraftRow>(
        'SELECT state, series_id, issued_number, issued_at, signed_file_id, next_check_at, eod_transmission_state, eod_transmitted_at, idempotency_key FROM ludy_finance.einvoice_draft WHERE org_id = $1 AND id = $2',
        [o.orgId, id],
      )
    )[0] as EodDraftRow;

  async function inUserSql<T>(o: Org, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await enterUser(c, o.owner, o.orgId);
      return await fn(c);
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      c.release();
    }
  }

  async function inSystemSql<T>(o: Org, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await workerPool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [o.orgId]);
      return await fn(c);
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      c.release();
    }
  }

  const refusedUser = (o: Org, sqlText: string, params: unknown[], expectedMsg: string) =>
    inUserSql(o, (c) => expect(c.query(sqlText, params)).rejects.toMatchObject({ code: '42501', message: expect.stringContaining(expectedMsg) }));

  const refusedSystem = (o: Org, sqlText: string, params: unknown[], expectedMsg: string) =>
    inSystemSql(o, (c) => expect(c.query(sqlText, params)).rejects.toMatchObject({ code: '42501', message: expect.stringContaining(expectedMsg) }));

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
    pool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    db = createDb(pool);
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 2 });
    workerDb = createDb(workerPool);
    const register = (target: Db) =>
      new Runtime(target, { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...financeCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
      });
    rt = register(db);
    worker = register(workerDb);
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('initializes pending_eod for cash_register (M) and not_applicable for C/K, and maps fields on list/get', async () => {
    const o = await makeOrg();
    const { provider } = createSandboxEInvoiceProvider();

    const cId = await issueWithSeries(o, o.codedSeriesId, provider);
    const kId = await issueWithSeries(o, o.nonCodedSeriesId, provider);
    const mId = await issueWithSeries(o, o.cashRegisterSeriesId, provider, true);

    expect(await draftRow(o, cId)).toMatchObject({ eod_transmission_state: 'not_applicable', eod_transmitted_at: null });
    expect(await draftRow(o, kId)).toMatchObject({ eod_transmission_state: 'not_applicable', eod_transmitted_at: null });
    expect(await draftRow(o, mId)).toMatchObject({ eod_transmission_state: 'pending_eod', eod_transmitted_at: null });

    const mGet = await query<{ issuedAt: string | null; eodTransmissionState: string; eodTransmittedAt: string | null }>(o, 'finance.einvoice_draft.get', { draftId: mId });
    expect(mGet).toMatchObject({ issuedAt: expect.any(String), eodTransmissionState: 'pending_eod', eodTransmittedAt: null });

    const listed = await query<Array<{ id: string; issuedAt: string | null; eodTransmissionState: string; eodTransmittedAt: string | null }>>(o, 'finance.einvoice_draft.list', {});
    expect(listed.find((d) => d.id === cId)).toMatchObject({ eodTransmissionState: 'not_applicable', eodTransmittedAt: null });
    expect(listed.find((d) => d.id === mId)).toMatchObject({ issuedAt: expect.any(String), eodTransmissionState: 'pending_eod', eodTransmittedAt: null });
  });

  it('reconciles pending_eod -> transmitted and failed via worker sweep and job_eod', async () => {
    const o = await makeOrg();
    const { provider, control } = createSandboxEInvoiceProvider();
    const m1 = await issueWithSeries(o, o.cashRegisterSeriesId, provider, true);
    const m2 = await issueWithSeries(o, o.cashRegisterSeriesId, provider, true);
    const m1Key = (await draftRow(o, m1)).idempotency_key;
    const m2Key = (await draftRow(o, m2)).idempotency_key;

    // Age issued_at past the 10-second sweep margin so einvoice_due sees both M invoices.
    await fixture("UPDATE ludy_finance.einvoice_draft SET issued_at = pg_catalog.now() - interval '1 minute' WHERE org_id = $1 AND id = ANY($2::uuid[])", [o.orgId, [m1, m2]]);
    const dueIds = (await einvoiceDue(workerDb, null)).filter((r) => r.orgId === o.orgId).map((r) => r.draftId);
    expect(dueIds).toEqual(expect.arrayContaining([m1, m2]));

    // While sandbox still reports pending_eod, worker backs off next_check_at so sweep stops polling every minute.
    expect(await runEInvoiceIssue({ runtime: worker, broker, store, providers: { sandbox: provider } }, { orgId: o.orgId, draftId: m1 })).toEqual({
      action: 'eod',
      state: 'pending_eod',
    });
    const backedOff = await draftRow(o, m1);
    expect(backedOff.eod_transmission_state).toBe('pending_eod');
    expect(backedOff.next_check_at).not.toBeNull();
    expect((await einvoiceDue(workerDb, null)).filter((r) => r.orgId === o.orgId).map((r) => r.draftId)).not.toContain(m1);

    // Transition m1 -> transmitted.
    const transmittedAt = '2026-11-03T16:30:00.000Z';
    control.setEodStatus(m1Key, 'transmitted', transmittedAt);
    await fixture("UPDATE ludy_finance.einvoice_draft SET next_check_at = pg_catalog.now() - interval '1 second' WHERE org_id = $1 AND id = $2", [o.orgId, m1]);
    expect(await runEInvoiceIssue({ runtime: worker, broker, store, providers: { sandbox: provider } }, { orgId: o.orgId, draftId: m1 })).toEqual({
      action: 'eod',
      state: 'transmitted',
    });
    const m1Done = await draftRow(o, m1);
    expect(m1Done.eod_transmission_state).toBe('transmitted');
    expect(m1Done.eod_transmitted_at?.toISOString()).toBe(transmittedAt);
    expect(m1Done.next_check_at).toBeNull();
    expect(await runEInvoiceIssue({ runtime: worker, broker, store, providers: { sandbox: provider } }, { orgId: o.orgId, draftId: m1 })).toEqual({
      action: 'none',
      state: 'STATE_ISSUED',
    });

    // Transition m2 -> failed (backs off next_check_at so sweep stops polling immediately, while staying eligible for later reconciliation).
    control.setEodStatus(m2Key, 'failed');
    expect(await runEInvoiceIssue({ runtime: worker, broker, store, providers: { sandbox: provider } }, { orgId: o.orgId, draftId: m2 })).toEqual({
      action: 'eod',
      state: 'failed',
    });
    const m2Done = await draftRow(o, m2);
    expect(m2Done.eod_transmission_state).toBe('failed');
    expect(m2Done.eod_transmitted_at).toBeNull();
    expect(m2Done.next_check_at).not.toBeNull();
    expect((await einvoiceDue(workerDb, null)).filter((r) => r.orgId === o.orgId).map((r) => r.draftId)).not.toContain(m2);

    // Re-polling m2 while provider still reports failed stays failed without hitting EINVOICE_STATE and backs off next_check_at.
    await fixture("UPDATE ludy_finance.einvoice_draft SET next_check_at = pg_catalog.now() - interval '1 second' WHERE org_id = $1 AND id = $2", [o.orgId, m2]);
    expect((await einvoiceDue(workerDb, null)).filter((r) => r.orgId === o.orgId).map((r) => r.draftId)).toContain(m2);
    expect(await runEInvoiceIssue({ runtime: worker, broker, store, providers: { sandbox: provider } }, { orgId: o.orgId, draftId: m2 })).toEqual({
      action: 'eod',
      state: 'failed',
    });
    const m2StillFailed = await draftRow(o, m2);
    expect(m2StillFailed.eod_transmission_state).toBe('failed');
    expect(m2StillFailed.next_check_at).not.toBeNull();

    // Once provider later reports transmitted and next_check_at is due, sweep + worker reconcile failed -> transmitted.
    const m2TransmittedAt = '2026-11-03T16:40:00.000Z';
    control.setEodStatus(m2Key, 'transmitted', m2TransmittedAt);
    await fixture("UPDATE ludy_finance.einvoice_draft SET next_check_at = pg_catalog.now() - interval '1 second' WHERE org_id = $1 AND id = $2", [o.orgId, m2]);
    expect((await einvoiceDue(workerDb, null)).filter((r) => r.orgId === o.orgId).map((r) => r.draftId)).toContain(m2);
    expect(await runEInvoiceIssue({ runtime: worker, broker, store, providers: { sandbox: provider } }, { orgId: o.orgId, draftId: m2 })).toEqual({
      action: 'eod',
      state: 'transmitted',
    });
    const m2Recovered = await draftRow(o, m2);
    expect(m2Recovered.eod_transmission_state).toBe('transmitted');
    expect(m2Recovered.eod_transmitted_at?.toISOString()).toBe(m2TransmittedAt);
    expect(m2Recovered.next_check_at).toBeNull();
  });

  it('surfaces Today attention when cash-register EOD is failed or overdue past Vietnam (UTC+7) day end', async () => {
    const o = await makeOrg();
    const { provider, control } = createSandboxEInvoiceProvider();
    const mId = await issueWithSeries(o, o.cashRegisterSeriesId, provider, true);
    const key = (await draftRow(o, mId)).idempotency_key;

    const todayItems = async () =>
      rt.query<Array<{ id: string; count?: number; href: string }>>('finance.today', {}, { actor: asUser(o.owner), orgId: o.orgId });

    // Issued right now (today in Vietnam time): pending_eod is NOT overdue yet.
    expect((await todayItems()).find((i) => i.id === `einvoice-attention:${o.entityId}`)).toBeUndefined();

    // Aged past Vietnam day boundary (25 hours ago): pending_eod IS overdue.
    await fixture("UPDATE ludy_finance.einvoice_draft SET issued_at = pg_catalog.now() - interval '25 hours' WHERE org_id = $1 AND id = $2", [o.orgId, mId]);
    expect((await todayItems()).find((i) => i.id === `einvoice-attention:${o.entityId}`)).toMatchObject({ count: 1, href: '/sales-invoices' });

    // Transmitted clears Today attention.
    control.setEodStatus(key, 'transmitted', '2026-11-03T16:30:00.000Z');
    await runEInvoiceIssue({ runtime: worker, broker, store, providers: { sandbox: provider } }, { orgId: o.orgId, draftId: mId });
    expect((await todayItems()).find((i) => i.id === `einvoice-attention:${o.entityId}`)).toBeUndefined();

    // Failed EOD raises Today attention immediately even on the same Vietnam day.
    const mFailed = await issueWithSeries(o, o.cashRegisterSeriesId, provider, true);
    const failedKey = (await draftRow(o, mFailed)).idempotency_key;
    control.setEodStatus(failedKey, 'failed');
    await runEInvoiceIssue({ runtime: worker, broker, store, providers: { sandbox: provider } }, { orgId: o.orgId, draftId: mFailed });
    expect((await todayItems()).find((i) => i.id === `einvoice-attention:${o.entityId}`)).toMatchObject({ count: 1 });
  });

  it('enforces draft guard immutability and system-only EOD transitions, and isolates org tenancy', async () => {
    const o = await makeOrg();
    const other = await makeOrg();
    const { provider } = createSandboxEInvoiceProvider();

    const codedId = await issueWithSeries(o, o.codedSeriesId, provider);
    const cashId = await issueWithSeries(o, o.cashRegisterSeriesId, provider, true);
    const draft = await execute<{ id: string }>(o, 'finance.einvoice_draft.save', {
      draftId: null,
      legalEntityId: null,
      date: '2026-11-03',
      seriesId: o.cashRegisterSeriesId,
      buyer: { kind: 'consumer', partyId: null, taxCode: null, name: null, address: null, email: null },
      lines: [{ description: 'Trà đá', unit: 'ly', quantity: '1', unitPrice: '10000', vatRate: '8%' }],
    });

    // 1. Non-system user cannot insert or update eod_transmission_state / eod_transmitted_at on draft or issued rows.
    await refusedUser(
      o,
      "INSERT INTO ludy_finance.einvoice_draft (org_id, legal_entity_id, invoice_date, buyer_kind, subtotal, vat_amount, total, eod_transmission_state) VALUES ($1, $2, '2026-11-03', 'consumer', 10000, 800, 10800, 'pending_eod')",
      [o.orgId, o.entityId],
      'EINVOICE_NOT_DRAFT',
    );
    await refusedUser(
      o,
      "UPDATE ludy_finance.einvoice_draft SET eod_transmission_state = 'pending_eod' WHERE org_id = $1 AND id = $2",
      [o.orgId, draft.id],
      'EINVOICE_FIELD_LOCKED',
    );
    await refusedUser(
      o,
      "UPDATE ludy_finance.einvoice_draft SET eod_transmission_state = 'transmitted', eod_transmitted_at = pg_catalog.now() WHERE org_id = $1 AND id = $2",
      [o.orgId, cashId],
      'EINVOICE_NOT_DRAFT',
    );

    // 2. System actor cannot set EOD on insert, draft, non-cash-register issued invoice, or together with other columns.
    await refusedSystem(
      o,
      "INSERT INTO ludy_finance.einvoice_draft (org_id, legal_entity_id, invoice_date, buyer_kind, subtotal, vat_amount, total, eod_transmission_state) VALUES ($1, $2, '2026-11-03', 'consumer', 10000, 800, 10800, 'pending_eod')",
      [o.orgId, o.entityId],
      'EINVOICE_STATE',
    );
    await refusedSystem(
      o,
      "UPDATE ludy_finance.einvoice_draft SET eod_transmission_state = 'pending_eod' WHERE org_id = $1 AND id = $2",
      [o.orgId, draft.id],
      'EINVOICE_STATE',
    );
    // Non-cash-register (C) issued invoice cannot transition EOD state.
    await refusedSystem(
      o,
      "UPDATE ludy_finance.einvoice_draft SET eod_transmission_state = 'pending_eod' WHERE org_id = $1 AND id = $2",
      [o.orgId, codedId],
      'EINVOICE_STATE',
    );
    // System EOD update CANNOT alter issued_number, issued_at, total, signed_file_id, etc. in the same UPDATE.
    await refusedSystem(
      o,
      "UPDATE ludy_finance.einvoice_draft SET eod_transmission_state = 'transmitted', eod_transmitted_at = pg_catalog.now(), issued_number = '9999999' WHERE org_id = $1 AND id = $2",
      [o.orgId, cashId],
      'EINVOICE_STATE',
    );
    await refusedSystem(
      o,
      "UPDATE ludy_finance.einvoice_draft SET eod_transmission_state = 'transmitted', eod_transmitted_at = pg_catalog.now(), total = 999999 WHERE org_id = $1 AND id = $2",
      [o.orgId, cashId],
      'EINVOICE_STATE',
    );
    await refusedSystem(
      o,
      "UPDATE ludy_finance.einvoice_draft SET eod_transmission_state = 'transmitted', eod_transmitted_at = pg_catalog.now(), issued_at = pg_catalog.now() WHERE org_id = $1 AND id = $2",
      [o.orgId, cashId],
      'EINVOICE_STATE',
    );
    // Cannot mark transmitted without eod_transmitted_at.
    await refusedSystem(
      o,
      "UPDATE ludy_finance.einvoice_draft SET eod_transmission_state = 'transmitted' WHERE org_id = $1 AND id = $2",
      [o.orgId, cashId],
      'EINVOICE_STATE',
    );

    // 3. Valid system transition -> transmitted is terminal (cannot revert to pending_eod or failed).
    const beforeCash = await draftRow(o, cashId);
    await worker.execute(
      'finance.einvoice.job_eod',
      { draftId: cashId, result: { outcome: 'transmitted', transmittedAt: '2026-11-03T16:45:00.000Z' } },
      { actor: { type: 'system', component: 'finance.einvoice' }, orgId: o.orgId },
    );
    const afterCash = await draftRow(o, cashId);
    expect(afterCash.eod_transmission_state).toBe('transmitted');
    expect(afterCash.issued_number).toBe(beforeCash.issued_number);
    expect(afterCash.signed_file_id).toBe(beforeCash.signed_file_id);

    await refusedSystem(
      o,
      "UPDATE ludy_finance.einvoice_draft SET eod_transmission_state = 'failed', eod_transmitted_at = NULL WHERE org_id = $1 AND id = $2",
      [o.orgId, cashId],
      'EINVOICE_STATE',
    );

    // 4. Org tenancy isolation: another org cannot read or update org A's EOD draft.
    await expect(query(other, 'finance.einvoice_draft.get', { draftId: cashId })).rejects.toMatchObject({ code: 'EINVOICE_DRAFT_NOT_FOUND' });
    const otherRes = await worker.execute<{ recorded: boolean }>(
      'finance.einvoice.job_eod',
      { draftId: cashId, result: { outcome: 'failed' } },
      { actor: { type: 'system', component: 'finance.einvoice' }, orgId: other.orgId },
    );
    expect(otherRes.recorded).toBe(false);
    expect((await draftRow(o, cashId)).eod_transmission_state).toBe('transmitted');
  });
});
