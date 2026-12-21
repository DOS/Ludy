// SPDX-License-Identifier: AGPL-3.0-only
// MFA-gated VietQR scan-to-pay read for approved VND supplier payments (#10711, Wave 6C-2A) on a real PostgreSQL 17:
// - Owner and admin with fresh MFA receive a valid EMVCo/NAPAS VietQR payload, exact integer VND amount, and deterministic memo;
// - Member, viewer, system, and agent actors are refused (FORBIDDEN) with zero before_read audit row;
// - Missing or stale MFA (>5 min) is refused (STEP_UP_REQUIRED) with zero before_read audit row;
// - 24h new/changed-account hold (SUPPLIER_PAYMENT_HELD), non-approved statuses (pending/paid/cancelled/stale),
//   already-exported without reexport confirmation, changed account, voided/mismatched invoice, tampered amount,
//   non-VND currency, unsupported bank BIN, and shredded key are refused;
// - Cross-tenant and cross-legal-entity requests (RLS + defense-in-depth ctx_le_scope) are refused with opaque 404;
// - Audit rows contain metadata only (never account number, holder, supplier name, amount, memo, bankBin, or qrPayload)
//   and nothing is persisted in ludy_kernel.idempotency_key;
// - Returning bank statement line carrying the VietQR memo auto-matches as `amount_note` in `finance.bank.supplier_match`;
// - HTTP RPC route `/api/rpc/supplierPayment/vietqr` returns `Cache-Control: private, no-store` and enforces MFA.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SignJWT } from 'jose';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { BankSupplierMatch, BankSupplierMatches, SupplierPaymentVietQr } from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
  sha256Hex,
  type BlobStore,
} from '@ludy/kernel-runtime';
import { VIETQR_MEMO_PATTERN, buildVietQrPayload } from '@ludy/l10n-vn';
import { financeCommands, financeQueries, isValidVietQrCrc, supplierPaymentVietQrGet } from '@ludy/mod-finance';
import { createAuthenticator } from '../src/auth.ts';
import { loadConfig } from '../src/config.ts';
import { createHttpApp } from '../src/http.ts';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const SECRET = 'test-only-jwt-secret-for-supplier-vietqr-0123456789ab';
const ISSUER = 'ludy-auth';
const suite = ADMIN ? describe : describe.skip;

const NUMBER = '0123 4567 8901';
const NUMBER_DIGITS = '012345678901';
const OTHER = '9988776655';
const HOLDER = 'Nguyen Van Canary';
const SUPPLIER_NAME = 'Cong ty NCC VietQR Canary';

class MemoryStore implements BlobStore {
  async put(_key: string, bytes: Uint8Array) {
    return `content:${sha256Hex(bytes)}`;
  }
  async get(): Promise<Uint8Array> {
    throw new Error('missing blob');
  }
  async delete() {}
}

function keysAndLeaves(value: unknown, keys: string[] = [], leaves: unknown[] = []): { keys: string[]; leaves: unknown[] } {
  if (Array.isArray(value)) {
    for (const item of value) keysAndLeaves(item, keys, leaves);
  } else if (value !== null && typeof value === 'object') {
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      keys.push(key);
      keysAndLeaves(inner, keys, leaves);
    }
  } else {
    leaves.push(value);
  }
  return { keys, leaves };
}

const expectNoAmount = (value: unknown, amounts: readonly string[]) => {
  const { keys, leaves } = keysAndLeaves(value);
  for (const amount of amounts) {
    expect(leaves).not.toContain(amount);
    expect(leaves).not.toContain(Number(amount));
  }
  expect(keys.filter((k) => ['amount', 'total'].includes(k))).toEqual([]);
};

suite('supplier payment VietQR scan-to-pay read (#10711)', () => {
  const dbName = `ludy_test_supplier_vietqr_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let adminPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let app: ReturnType<typeof createHttpApp>;
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const hashRoot = { id: 'k-test-1', key: randomBytes(32) };

  const user = (userId: string, mode: 'fresh' | 'stale' | 'none' = 'fresh') =>
    mode === 'none'
      ? { type: 'user' as const, userId, aal: 'aal1' as const }
      : {
          type: 'user' as const,
          userId,
          aal: 'aal2' as const,
          mfaAt: mode === 'fresh' ? Math.floor(Date.now() / 1000) : Math.floor(Date.now() / 1000) - 3600,
        };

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

  const unguarded = <T>(fn: (c: pg.Client) => Promise<T>) =>
    admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('SET LOCAL session_replication_role = replica');
        const result = await fn(c);
        await c.query('COMMIT');
        return result;
      } catch (error) {
        await c.query('ROLLBACK');
        throw error;
      }
    });

  const identity = (name: string) =>
    upsertIdentity(db, {
      issuer: ISSUER,
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@vietqr.test`,
      name: null,
    });

  type Org = {
    orgId: string;
    slug: string;
    owner: string;
    admin: string | null;
    member: string;
    viewer: string;
    supplier: string;
    defaultEntityId: string;
  };

  async function org(twoApprovers: boolean): Promise<Org> {
    const owner = await identity('owner');
    const created = await createOrg(rt, user(owner), `Công ty QR ${randomUUID().slice(0, 6)}`);
    const member = await identity('member');
    const viewer = await identity('viewer');
    const adminUser = twoApprovers ? await identity('admin') : null;
    await admin(async (c) => {
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [created.orgId, member]);
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'viewer')", [created.orgId, viewer]);
      if (adminUser) {
        await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')", [created.orgId, adminUser]);
      }
    });
    const entityRow = (await rows<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at LIMIT 1', [created.orgId]))[0];
    const supplier = randomUUID();
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', $3)", [created.orgId, supplier, SUPPLIER_NAME]),
    );
    return {
      orgId: created.orgId,
      slug: created.slug,
      owner,
      admin: adminUser,
      member,
      viewer,
      supplier,
      defaultEntityId: entityRow?.id as string,
    };
  }

  const execute = <T>(o: Org, name: string, input: unknown, who = o.owner, mode: 'fresh' | 'stale' | 'none' = 'fresh') =>
    rt.execute<T>(name, input, { actor: user(who, mode), orgId: o.orgId, idempotencyKey: randomUUID() });

  const vietqrOf = (
    o: Org,
    paymentId: string,
    who = o.owner,
    mode: 'fresh' | 'stale' | 'none' = 'fresh',
    extra: { reexport?: boolean } = {},
  ) =>
    rt.query<SupplierPaymentVietQr>('finance.supplier_payment.vietqr.get', { paymentId, ...extra }, { actor: user(who, mode), orgId: o.orgId });

  const refusalOf = async (promise: Promise<unknown>) =>
    promise.then(
      () => ({ code: 'accepted', status: 200, paymentId: undefined as string | undefined }),
      (error: { code?: string; status?: number; details?: { paymentId?: string } }) => ({
        code: error.code,
        status: error.status,
        paymentId: error.details?.paymentId,
      }),
    );

  const addAccount = (o: Org, bankName = 'Vietcombank', number = NUMBER) =>
    execute<{ id: string; last4: string }>(o, 'finance.supplier_bank_account.add', {
      partyId: o.supplier,
      bankName,
      accountHolder: HOLDER,
      accountNumber: number,
    });

  async function invoice(
    o: Org,
    options: { total?: string; invoiceNumber?: string; dueDate?: string | null; legalEntityId?: string } = {},
  ): Promise<string> {
    const doc = randomUUID();
    const entry = randomUUID();
    const total = options.total ?? '1500000';
    const invoiceNumber = options.invoiceNumber ?? `HD2026${doc.slice(0, 6).toUpperCase()}`;
    const dueDate = options.dueDate === undefined ? '2026-10-31' : options.dueDate;
    const legalEntityId = options.legalEntityId ?? o.defaultEntityId;
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        "INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, party_id, invoice_number, invoice_date, due_date, subtotal, vat_amount, total) VALUES ($1, $2, $3, $4, $5, '2026-10-01', $6, $7::numeric - 100000, 100000, $7)",
        [o.orgId, doc, legalEntityId, o.supplier, invoiceNumber, dueDate, total],
      );
      await c.query(
        "INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id) VALUES ($1, $2, $3, '2026-10-01', 'vietqr payment test', 'finance.purchase_document', $4)",
        [o.orgId, entry, legalEntityId, doc],
      );
      await c.query(
        "INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id) VALUES ($1, $2, 1, '6422', $3, 0, NULL), ($1, $2, 2, '331', 0, $3, $4)",
        [o.orgId, entry, total, o.supplier],
      );
      await c.query('COMMIT');
    });
    return doc;
  }

  async function approvePayment(o: Org, doc: string): Promise<{ id: string; proposalId: string }> {
    const { proposalId } = await execute<{ proposalId: string }>(o, 'kernel.proposal.request', {
      command: 'finance.supplier_payment.record',
      input: { purchaseDocumentId: doc },
    });
    await execute(o, 'kernel.proposal.approve', { id: proposalId, revision: 1 }, o.admin ?? o.owner);
    const found = (await rows<{ id: string }>('SELECT id FROM ludy_finance.supplier_payment WHERE org_id = $1 AND proposal_id = $2', [o.orgId, proposalId]))[0];
    return { id: found?.id as string, proposalId };
  }

  const released = (o: Org, id: string) =>
    unguarded((c) => c.query('UPDATE ludy_finance.supplier_payment SET payable_after = NULL, hold_reason = NULL WHERE org_id = $1 AND id = $2', [o.orgId, id]));

  const auditRows = (o: Org, command: string) =>
    rows<{ id: string; outcome: string; target_type: string | null; target_id: string | null; detail: unknown; full: unknown }>(
      `SELECT a.id, a.outcome, a.target_type, a.target_id, a.detail, to_jsonb(a) AS full
         FROM ludy_kernel.audit_event a
        WHERE a.org_id = $1 AND a.command = $2
        ORDER BY a.id`,
      [o.orgId, command],
    );

  beforeAll(async () => {
    const rootClient = new pg.Client({ connectionString: ADMIN });
    await rootClient.connect();
    await rootClient.query(`CREATE DATABASE ${dbName}`);
    await rootClient.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    db = createDb(pool);
    const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));
    rt = new Runtime(db, {
      manifests: TEST_MANIFESTS,
      subjectVault,
      keyedHashRoots: [hashRoot],
      readAuditKey: randomBytes(32),
    }).register({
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
    app = createHttpApp({
      config,
      runtime: rt,
      store: new MemoryStore(),
      authenticate: createAuthenticator(config, db),
      pool,
      aiEnabled: false,
    });
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootClient = new pg.Client({ connectionString: ADMIN });
    await rootClient.connect();
    await rootClient.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootClient.end();
  });

  it('returns valid EMVCo VietQR payload and deterministic auto-match memo for owner and admin with fresh MFA, and writes metadata-only audit', async () => {
    const o = await org(true);
    await addAccount(o, 'Vietcombank', NUMBER);
    const doc = await invoice(o, { total: '2450000', invoiceNumber: 'HD-2026/0045', dueDate: '2026-11-15' });
    const payment = await approvePayment(o, doc);

    const ownerQr = await vietqrOf(o, payment.id, o.owner, 'fresh');
    const expectedMemo = 'TTHDHD20260045';
    const expectedPayload = buildVietQrPayload({
      bin: '970436',
      accountNumber: NUMBER_DIGITS,
      amount: '2450000',
      memo: expectedMemo,
    });
    expect(expectedPayload).not.toBeNull();
    expect(ownerQr).toEqual({
      paymentId: payment.id,
      supplierName: SUPPLIER_NAME,
      bankName: 'Vietcombank',
      bankBin: '970436',
      accountNumber: NUMBER_DIGITS,
      accountHolder: HOLDER,
      amount: '2450000',
      currency: 'VND',
      memo: expectedMemo,
      qrPayload: expectedPayload,
      invoiceNumber: 'HD-2026/0045',
      dueDate: '2026-11-15',
    });
    expect(ownerQr.memo).toMatch(VIETQR_MEMO_PATTERN);
    expect(isValidVietQrCrc(ownerQr.qrPayload)).toBe(true);

    // Admin with fresh MFA receives the exact same VietQR payload.
    const adminQr = await vietqrOf(o, payment.id, o.admin as string, 'fresh');
    expect(adminQr).toEqual(ownerQr);

    // Audit rows are metadata-only (no account number, holder, supplier name, amount, memo, bankBin, or qrPayload).
    const audits = await auditRows(o, 'finance.supplier_payment.vietqr.get');
    expect(audits).toHaveLength(2);
    for (const row of audits) {
      expect(row.outcome).toBe('ok');
      expect(row.target_type).toBe('finance.supplier_payment');
      expect(row.target_id).toBe(payment.id);
      expect(row.detail).toMatchObject({ read: 'sensitive', stage: 'before_read', kind: 'supplier_payment_vietqr' });
    }
    const serialized = JSON.stringify(audits);
    for (const secret of [NUMBER_DIGITS, NUMBER, HOLDER, SUPPLIER_NAME, 'Canary', expectedMemo, expectedPayload as string, '970436', 'HD-2026/0045']) {
      expect(serialized).not.toContain(secret);
    }
    expectNoAmount(audits, ['2450000']);

    // Pure query never persists secrets in idempotency_key.
    const idem = await rows('SELECT to_jsonb(k) AS k FROM ludy_kernel.idempotency_key k WHERE k.org_id = $1', [o.orgId]);
    for (const secret of [NUMBER_DIGITS, expectedPayload as string, expectedMemo]) {
      expect(JSON.stringify(idem)).not.toContain(secret);
    }

    // After marking hand-over via bank_file.export, a returning bank statement line carrying the VietQR memo
    // auto-matches as `amount_note` in both `finance.bank.supplier_match` and `finance.bank.supplier_matches`,
    // and re-reading VietQR requires explicit `reexport: true` confirmation to prevent accidental double payment.
    await execute(o, 'finance.supplier_payment.bank_file.export', { paymentIds: [payment.id], rows: 1, currency: 'VND' });
    expect(await refusalOf(vietqrOf(o, payment.id, o.owner, 'fresh'))).toEqual({
      code: 'SUPPLIER_PAYMENT_ALREADY_EXPORTED',
      status: 409,
      paymentId: payment.id,
    });
    expect(await vietqrOf(o, payment.id, o.owner, 'fresh', { reexport: true })).toEqual(ownerQr);

    const fileDay = (
      await rows<{ day: string }>(
        "SELECT (first_exported_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS day FROM ludy_finance.supplier_payment WHERE org_id = $1 AND id = $2",
        [o.orgId, payment.id],
      )
    )[0]?.day as string;
    const [line] = await rows<{ id: string }>(
      `INSERT INTO ludy_finance.bank_line (org_id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, bank_ref, counterparty_account)
       VALUES ($1, $2, '1121', $3, 1, $4, $5, '-2450000', $6, $7) RETURNING id`,
      [o.orgId, o.defaultEntityId, randomUUID(), fileDay, `NAPAS247 IBFT ${ownerQr.memo}`, `FT${randomUUID().slice(0, 8)}`, NUMBER_DIGITS],
    );
    const singleMatch = await rt.query<BankSupplierMatch>('finance.bank.supplier_match', { bankLineId: line?.id as string }, { actor: user(o.owner), orgId: o.orgId });
    expect(singleMatch.candidates[0]).toMatchObject({ paymentId: payment.id, reason: 'amount_note' });
    const batchMatch = await rt.query<BankSupplierMatches>('finance.bank.supplier_matches', { bankLineIds: [line?.id as string] }, { actor: user(o.owner), orgId: o.orgId });
    expect(batchMatch.matches[0]?.candidates[0]).toMatchObject({ paymentId: payment.id, reason: 'amount_note' });
  });

  it('refuses member, viewer, system, agent, missing MFA, and stale MFA before committing any before_read audit row', async () => {
    const o = await org(true);
    await addAccount(o, 'Vietcombank', NUMBER);
    const payment = await approvePayment(o, await invoice(o));

    expect(await refusalOf(vietqrOf(o, payment.id, o.member, 'fresh'))).toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(await refusalOf(vietqrOf(o, payment.id, o.viewer, 'fresh'))).toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(
      await refusalOf(
        rt.query('finance.supplier_payment.vietqr.get', { paymentId: payment.id }, { actor: { type: 'system', component: 'worker' }, orgId: o.orgId }),
      ),
    ).toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(
      await refusalOf(
        rt.query(
          'finance.supplier_payment.vietqr.get',
          { paymentId: payment.id },
          { actor: { type: 'agent', agentId: randomUUID(), runId: randomUUID() }, orgId: o.orgId },
        ),
      ),
    ).toMatchObject({ code: 'FORBIDDEN', status: 403 });

    expect(await refusalOf(vietqrOf(o, payment.id, o.owner, 'none'))).toMatchObject({ code: 'STEP_UP_REQUIRED', status: 403 });
    expect(await refusalOf(vietqrOf(o, payment.id, o.owner, 'stale'))).toMatchObject({ code: 'STEP_UP_REQUIRED', status: 403 });
    expect(await refusalOf(vietqrOf(o, payment.id, o.admin as string, 'stale'))).toMatchObject({ code: 'STEP_UP_REQUIRED', status: 403 });

    // No before_read audit row was written for any refused role or step-up check.
    expect(await auditRows(o, 'finance.supplier_payment.vietqr.get')).toEqual([]);
  });

  it('refuses 24h-held, pending/draft, cancelled, stale, paid, changed-account, voided, tampered-amount, non-VND, unsupported-bank, and erased payments', async () => {
    const o = await org(false);
    const account = await addAccount(o, 'Vietcombank', NUMBER);
    const doc = await invoice(o);

    // Pending (draft) proposal UUID is not an approved supplier_payment -> opaque 404.
    const { proposalId } = await execute<{ proposalId: string }>(o, 'kernel.proposal.request', {
      command: 'finance.supplier_payment.record',
      input: { purchaseDocumentId: doc },
    });
    expect(await refusalOf(vietqrOf(o, proposalId))).toEqual({ code: 'SUPPLIER_PAYMENT_NOT_FOUND', status: 404, paymentId: proposalId });

    // Single owner + new account -> 24h hold enforced on database clock.
    await execute(o, 'kernel.proposal.approve', { id: proposalId, revision: 1 }, o.owner);
    const first = (await rows<{ id: string }>('SELECT id FROM ludy_finance.supplier_payment WHERE org_id = $1 AND proposal_id = $2', [o.orgId, proposalId]))[0]?.id as string;
    expect(await refusalOf(vietqrOf(o, first))).toEqual({ code: 'SUPPLIER_PAYMENT_HELD', status: 409, paymentId: first });

    // Once released from hold, VietQR succeeds.
    await released(o, first);
    expect((await vietqrOf(o, first)).bankBin).toBe('970436');

    // Replacing account makes the payment stale -> refused.
    await execute(o, 'finance.supplier_bank_account.replace', {
      accountId: account.id,
      bankName: 'ACB',
      accountHolder: HOLDER,
      accountNumber: OTHER,
    });
    expect(await refusalOf(vietqrOf(o, first))).toEqual({ code: 'SUPPLIER_PAYMENT_NOT_APPROVED', status: 409, paymentId: first });

    // New approval on ACB -> cancelled -> refused.
    const second = await approvePayment(o, doc);
    await released(o, second.id);
    expect((await vietqrOf(o, second.id)).bankBin).toBe('970416');
    await execute(o, 'finance.supplier_payment.cancel', { paymentId: second.id, reason: 'Hủy để kiểm thử' });
    expect(await refusalOf(vietqrOf(o, second.id))).toEqual({ code: 'SUPPLIER_PAYMENT_NOT_APPROVED', status: 409, paymentId: second.id });

    // Paid status -> refused.
    const paidOrg = await org(false);
    await addAccount(paidOrg, 'Vietcombank', NUMBER);
    const paidPay = await approvePayment(paidOrg, await invoice(paidOrg));
    await released(paidOrg, paidPay.id);
    await unguarded((c) => c.query("UPDATE ludy_finance.supplier_payment SET status = 'paid', paid_at = now() WHERE org_id = $1 AND id = $2", [paidOrg.orgId, paidPay.id]));
    expect(await refusalOf(vietqrOf(paidOrg, paidPay.id))).toEqual({ code: 'SUPPLIER_PAYMENT_NOT_APPROVED', status: 409, paymentId: paidPay.id });

    // Retired pinned account bypassing stale trigger -> SUPPLIER_PAYMENT_ACCOUNT_CHANGED.
    const accOrg = await org(false);
    const accRow = await addAccount(accOrg, 'Vietcombank', NUMBER);
    const accPay = await approvePayment(accOrg, await invoice(accOrg));
    await released(accOrg, accPay.id);
    await unguarded((c) => c.query("UPDATE ludy_finance.supplier_bank_account SET status = 'retired', retired_at = now() WHERE org_id = $1 AND id = $2", [accOrg.orgId, accRow.id]));
    expect(await refusalOf(vietqrOf(accOrg, accPay.id))).toEqual({ code: 'SUPPLIER_PAYMENT_ACCOUNT_CHANGED', status: 409, paymentId: accPay.id });

    // Voided invoice -> SUPPLIER_PAYMENT_DOCUMENT.
    const voidOrg = await org(false);
    await addAccount(voidOrg, 'Vietcombank', NUMBER);
    const voidDoc = await invoice(voidOrg);
    const voidPay = await approvePayment(voidOrg, voidDoc);
    await released(voidOrg, voidPay.id);
    await unguarded((c) =>
      c.query("INSERT INTO ludy_finance.purchase_document_void (org_id, document_id, reversal_entry_id, reason) VALUES ($1, $2, $3, 'sai hóa đơn')", [voidOrg.orgId, voidDoc, randomUUID()]),
    );
    expect(await refusalOf(vietqrOf(voidOrg, voidPay.id))).toEqual({ code: 'SUPPLIER_PAYMENT_DOCUMENT', status: 409, paymentId: voidPay.id });

    // Amount tampered away from frozen proposal -> SUPPLIER_PAYMENT_AMOUNT_MISMATCH.
    const amtOrg = await org(false);
    await addAccount(amtOrg, 'Vietcombank', NUMBER);
    const amtPay = await approvePayment(amtOrg, await invoice(amtOrg, { total: '500000' }));
    await released(amtOrg, amtPay.id);
    await unguarded((c) => c.query('UPDATE ludy_finance.supplier_payment SET amount = 499999 WHERE org_id = $1 AND id = $2', [amtOrg.orgId, amtPay.id]));
    expect(await refusalOf(vietqrOf(amtOrg, amtPay.id))).toEqual({ code: 'SUPPLIER_PAYMENT_AMOUNT_MISMATCH', status: 422, paymentId: amtPay.id });

    // Non-VND currency -> SUPPLIER_PAYMENT_CURRENCY.
    const fxOrg = await org(false);
    await addAccount(fxOrg, 'Vietcombank', NUMBER);
    const fxPay = await approvePayment(fxOrg, await invoice(fxOrg));
    await released(fxOrg, fxPay.id);
    await unguarded((c) => c.query("UPDATE ludy_finance.supplier_payment SET currency = 'USD' WHERE org_id = $1 AND id = $2", [fxOrg.orgId, fxPay.id]));
    expect(await refusalOf(vietqrOf(fxOrg, fxPay.id))).toEqual({ code: 'SUPPLIER_PAYMENT_CURRENCY', status: 422, paymentId: fxPay.id });

    // Unsupported bank without verified NAPAS BIN -> SUPPLIER_PAYMENT_VIETQR_UNSUPPORTED_BANK (before unsealing)
    // on BOTH vietqr.get AND vietqr.confirm_handover, leaving export_count untouched at 0.
    const bankOrg = await org(false);
    await addAccount(bankOrg, 'Cake by VPBank', NUMBER);
    const bankPay = await approvePayment(bankOrg, await invoice(bankOrg));
    await released(bankOrg, bankPay.id);
    expect(await refusalOf(vietqrOf(bankOrg, bankPay.id))).toEqual({
      code: 'SUPPLIER_PAYMENT_VIETQR_UNSUPPORTED_BANK',
      status: 422,
      paymentId: bankPay.id,
    });
    expect(
      await refusalOf(execute(bankOrg, 'finance.supplier_payment.vietqr.confirm_handover', { paymentId: bankPay.id })),
    ).toEqual({
      code: 'SUPPLIER_PAYMENT_VIETQR_UNSUPPORTED_BANK',
      status: 422,
      paymentId: bankPay.id,
    });
    expect((await rows<{ export_count: number }>('SELECT export_count FROM ludy_finance.supplier_payment WHERE org_id = $1 AND id = $2', [bankOrg.orgId, bankPay.id]))[0]?.export_count).toBe(0);

    // Shredded supplier subject key -> SUPPLIER_PAYMENT_ACCOUNT_ERASED.
    const eraseOrg = await org(false);
    await addAccount(eraseOrg, 'Vietcombank', NUMBER);
    const erasePay = await approvePayment(eraseOrg, await invoice(eraseOrg));
    await released(eraseOrg, erasePay.id);
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await enterUser(c, eraseOrg.owner, eraseOrg.orgId);
      await c.query('SELECT ludy_kernel.subject_key_shred(ARRAY[$1]::text[])', [`supplier:${eraseOrg.supplier}`]);
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    expect(await refusalOf(vietqrOf(eraseOrg, erasePay.id))).toEqual({ code: 'SUPPLIER_PAYMENT_ACCOUNT_ERASED', status: 422, paymentId: erasePay.id });
  });

  it('refuses cross-tenant, cross-legal-entity (RLS + ctx_le_scope + mismatched invoice entity), and entity-scoped member requests', async () => {
    const o = await org(true);
    await addAccount(o, 'Vietcombank', NUMBER);
    const branchB = (
      await rows<{ id: string }>(
        "INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh B', 'branch', $2) RETURNING id",
        [o.orgId, o.owner],
      )
    )[0]?.id as string;

    const docA = await invoice(o, { legalEntityId: o.defaultEntityId });
    const paymentA = await approvePayment(o, docA);
    const paymentB = await approvePayment(o, await invoice(o, { legalEntityId: branchB }));

    // 1. Cross-tenant owner gets opaque 404.
    const strangerOrg = await org(false);
    expect(await refusalOf(vietqrOf(strangerOrg, paymentA.id, strangerOrg.owner, 'fresh'))).toEqual({
      code: 'SUPPLIER_PAYMENT_NOT_FOUND',
      status: 404,
      paymentId: paymentA.id,
    });

    // 2. Real entity-scoped member (invited strictly to branchB) is refused by RBAC (403 FORBIDDEN).
    const scopedEmail = `scoped-member-${randomUUID().slice(0, 8)}@vietqr.test`;
    const scopedUser = await upsertIdentity(db, { issuer: ISSUER, subject: randomUUID(), email: scopedEmail, name: null });
    const invite = await execute<{ acceptPath: string }>(o, 'kernel.member.invite.create', {
      email: scopedEmail,
      role: 'member',
      legalEntityIds: [branchB],
    });
    const inviteToken = invite.acceptPath.slice(invite.acceptPath.indexOf('#') + 1);
    await rt.executeOrgless('kernel.member.invite.accept', { token: inviteToken }, { actor: user(scopedUser, 'fresh') });
    expect(await refusalOf(vietqrOf(o, paymentB.id, scopedUser, 'fresh'))).toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // 3. Narrowed legal-entity scope (`le_scope = [branchB]`): both RLS (`SET LOCAL ROLE ludy_tenant`) and
    //    defense-in-depth `entity_allowed` (without RLS) refuse `paymentA` with opaque 404 while allowing `paymentB`.
    const adminDb = createDb(adminPool);
    const makeScopedCtx = (
      trx: Parameters<typeof supplierPaymentVietQrGet.handler>[0]['trx'],
    ): Parameters<typeof supplierPaymentVietQrGet.handler>[0] => ({
      trx,
      orgId: o.orgId,
      actor: user(o.admin as string, 'fresh'),
      role: 'admin' as const,
      query: async () => ({ status: 'not_installed' as const, module: 'finance' }),
      reviserOf: () => null,
      agent: null,
      memberVy: null,
      installed: () => true,
      command: () => null,
      open: async () => ({ erased: true as const }),
      openMany: async () => [HOLDER, NUMBER_DIGITS],
    });

    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1,
        'org', ${o.orgId}::uuid,
        'actor', 'user',
        'user', ${o.admin as string}::uuid,
        'role', 'admin',
        'le_scope', jsonb_build_array(${branchB}::text),
        'flags', '[]'::jsonb
      ))`.execute(trx);
      await sql`SET LOCAL ROLE ludy_tenant`.execute(trx);

      await expect(
        supplierPaymentVietQrGet.handler(makeScopedCtx(trx), { paymentId: paymentA.id }),
      ).rejects.toMatchObject({ code: 'SUPPLIER_PAYMENT_NOT_FOUND', status: 404 });

      const allowed = await supplierPaymentVietQrGet.handler(makeScopedCtx(trx), { paymentId: paymentB.id });
      expect(allowed.paymentId).toBe(paymentB.id);
    });

    // Without RLS (superuser role), the handler's own `entity_allowed` check still refuses `paymentA` with opaque 404
    // across VietQR read, bank_file.get, and bank_file.export (P2-C parity).
    const bankFileGet = financeQueries.find((q) => q.name === 'finance.supplier_payment.bank_file.get');
    const bankFileExport = financeCommands.find((c) => c.name === 'finance.supplier_payment.bank_file.export');
    expect(bankFileGet).toBeDefined();
    expect(bankFileExport).toBeDefined();
    await adminDb.transaction().execute(async (trx) => {
      await sql`SELECT ludy_kernel.ctx_write(jsonb_build_object(
        'v', 1,
        'org', ${o.orgId}::uuid,
        'actor', 'user',
        'user', ${o.admin as string}::uuid,
        'role', 'admin',
        'le_scope', jsonb_build_array(${branchB}::text),
        'flags', '[]'::jsonb
      ))`.execute(trx);

      await expect(
        supplierPaymentVietQrGet.handler(makeScopedCtx(trx), { paymentId: paymentA.id }),
      ).rejects.toMatchObject({ code: 'SUPPLIER_PAYMENT_NOT_FOUND', status: 404 });

      await expect(
        bankFileGet!.handler(makeScopedCtx(trx) as never, { paymentIds: [paymentA.id] } as never),
      ).rejects.toMatchObject({ code: 'SUPPLIER_PAYMENT_NOT_FOUND', status: 404 });

      const exportCtx = {
        ...makeScopedCtx(trx),
        audit: () => {},
        emit: () => {},
        now: new Date(),
        idempotencyKey: randomUUID(),
        proposalId: null,
      };
      await expect(
        bankFileExport!.handler(exportCtx as never, { paymentIds: [paymentA.id], rows: 1, currency: 'VND' } as never),
      ).rejects.toMatchObject({ code: 'SUPPLIER_PAYMENT_NOT_FOUND', status: 404 });
    });

    // P2-C: bank_file.export also enforces `a.party_id = p.party_id` even if the account's party_id were tampered.
    const partyOrg = await org(false);
    const partyAcc = await addAccount(partyOrg, 'Vietcombank', NUMBER);
    const partyPay = await approvePayment(partyOrg, await invoice(partyOrg));
    await released(partyOrg, partyPay.id);
    const otherPartyId = randomUUID();
    await admin((c) => c.query("INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'NCC khác')", [partyOrg.orgId, otherPartyId]));
    await unguarded((c) => c.query('UPDATE ludy_finance.supplier_bank_account SET party_id = $3 WHERE org_id = $1 AND id = $2', [partyOrg.orgId, partyAcc.id, otherPartyId]));
    expect(
      await refusalOf(execute(partyOrg, 'finance.supplier_payment.bank_file.export', { paymentIds: [partyPay.id], rows: 1, currency: 'VND' })),
    ).toMatchObject({ code: 'SUPPLIER_PAYMENT_ACCOUNT_CHANGED', status: 409, paymentId: partyPay.id });

    // 4. Database ENABLE ALWAYS trigger (`b_legal_entity`) blocks cross-entity reassignment of purchase_document even under replica role.
    await expect(
      unguarded((c) =>
        c.query('UPDATE ludy_finance.purchase_document SET legal_entity_id = $3 WHERE org_id = $1 AND id = $2', [o.orgId, docA, branchB]),
      ),
    ).rejects.toThrow(/LEGAL_ENTITY_IMMUTABLE/);
  });

  it('serves `/api/rpc/supplierPayment/vietqr` over HTTP with Cache-Control: private, no-store and MFA step-up enforcement', async () => {
    const subject = randomUUID();
    const sessionId = randomUUID();
    const makeToken = (mfa: boolean) =>
      new SignJWT({
        role: 'authenticated',
        email: `http-owner-${subject.slice(0, 8)}@vietqr.test`,
        session_id: sessionId,
        aal: mfa ? 'aal2' : 'aal1',
        is_anonymous: false,
        ...(mfa ? { amr: [{ method: 'totp', timestamp: Math.floor(Date.now() / 1000) }] } : {}),
      })
        .setProtectedHeader({ alg: 'HS256' })
        .setSubject(subject)
        .setIssuer(ISSUER)
        .setAudience('authenticated')
        .setIssuedAt()
        .setExpirationTime('15m')
        .sign(new TextEncoder().encode(SECRET));

    const createdRes = await app.request('/api/rpc/org/create', {
      method: 'POST',
      headers: { authorization: `Bearer ${await makeToken(false)}`, 'content-type': 'application/json' },
      body: JSON.stringify({ json: { name: `HTTP QR ${randomUUID().slice(0, 6)}`, idempotencyKey: randomUUID() } }),
    });
    expect(createdRes.status).toBe(200);
    const created = (await createdRes.json()) as { json: { slug: string; orgId: string } };
    const httpOwner = (await rows<{ user_id: string }>("SELECT user_id FROM ludy_kernel.tenant_member WHERE org_id = $1 AND role = 'owner'", [created.json.orgId]))[0]?.user_id as string;
    const defaultEntityId = (await rows<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at LIMIT 1', [created.json.orgId]))[0]?.id as string;
    const supplier = randomUUID();
    await admin((c) => c.query("INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', $3)", [created.json.orgId, supplier, SUPPLIER_NAME]));
    const httpOrg: Org = {
      orgId: created.json.orgId,
      slug: created.json.slug,
      owner: httpOwner,
      admin: null,
      member: '',
      viewer: '',
      supplier,
      defaultEntityId,
    };
    await addAccount(httpOrg, 'Vietcombank', NUMBER);
    const payment = await approvePayment(httpOrg, await invoice(httpOrg, { total: '3200000', invoiceNumber: 'HD-HTTP/01', dueDate: null }));
    await released(httpOrg, payment.id);

    const postVietQr = async (mfa: boolean, payload: { paymentId: string; reexport?: boolean }) =>
      app.request('/api/rpc/supplierPayment/vietqr', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${await makeToken(mfa)}`,
          'x-ludy-org': httpOrg.slug,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ json: payload }),
      });

    const postHandover = async (mfa: boolean, payload: { paymentId: string; reexport?: boolean }) =>
      app.request('/api/rpc/supplierPayment/confirmVietqrHandover', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${await makeToken(mfa)}`,
          'x-ludy-org': httpOrg.slug,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ json: payload }),
      });

    // Without MFA -> 403 STEP_UP_REQUIRED and still Cache-Control: private, no-store, with export_count untouched.
    const noMfaRes = await postVietQr(false, { paymentId: payment.id });
    expect(noMfaRes.status).toBe(403);
    expect(noMfaRes.headers.get('cache-control')).toBe('private, no-store');
    expect((await rows<{ export_count: number }>('SELECT export_count FROM ludy_finance.supplier_payment WHERE org_id = $1 AND id = $2', [httpOrg.orgId, payment.id]))[0]?.export_count).toBe(0);

    // Pure read with fresh MFA -> 200 OK, valid VietQR payload, dueDate null, Cache-Control: private, no-store,
    // and ZERO state mutation (export_count stays 0 until the owner explicitly confirms handover).
    const okRes = await postVietQr(true, { paymentId: payment.id });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('cache-control')).toBe('private, no-store');
    const body = (await okRes.json()) as { json: SupplierPaymentVietQr };
    expect(body.json).toMatchObject({
      paymentId: payment.id,
      bankBin: '970436',
      accountNumber: NUMBER_DIGITS,
      amount: '3200000',
      currency: 'VND',
      memo: 'TTHDHDHTTP01',
      invoiceNumber: 'HD-HTTP/01',
      dueDate: null,
    });
    expect(isValidVietQrCrc(body.json.qrPayload)).toBe(true);
    expect((await rows<{ export_count: number }>('SELECT export_count FROM ludy_finance.supplier_payment WHERE org_id = $1 AND id = $2', [httpOrg.orgId, payment.id]))[0]?.export_count).toBe(0);

    // Explicit handover confirmation without MFA -> 403 STEP_UP_REQUIRED and Cache-Control: private, no-store (P2-A & P2-B).
    const handoverNoMfa = await postHandover(false, { paymentId: payment.id });
    expect(handoverNoMfa.status).toBe(403);
    expect(handoverNoMfa.headers.get('cache-control')).toBe('private, no-store');

    // R3 runtime guard refuses agent actors on confirm_handover before reaching the handler.
    expect(
      await refusalOf(
        rt.execute(
          'finance.supplier_payment.vietqr.confirm_handover',
          { paymentId: payment.id },
          { actor: { type: 'agent', agentId: randomUUID(), runId: randomUUID() }, orgId: httpOrg.orgId, idempotencyKey: randomUUID() },
        ),
      ),
    ).toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Explicit handover confirmation with fresh MFA -> 200 OK, Cache-Control: private, no-store, stamps export_count = 1 and first_exported_at (zero Excel export).
    const handoverRes = await postHandover(true, { paymentId: payment.id });
    expect(handoverRes.status).toBe(200);
    expect(handoverRes.headers.get('cache-control')).toBe('private, no-store');
    expect(await handoverRes.json()).toEqual({ json: { paymentId: payment.id, marked: true } });
    const marked = (
      await rows<{ export_count: number; first_exported_day: string | null }>(
        "SELECT export_count, (first_exported_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS first_exported_day FROM ludy_finance.supplier_payment WHERE org_id = $1 AND id = $2",
        [httpOrg.orgId, payment.id],
      )
    )[0];
    expect(marked?.export_count).toBe(1);
    expect(marked?.first_exported_day).toMatch(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/);

    // Subsequent QR read or handover without `reexport: true` is refused (409 SUPPLIER_PAYMENT_ALREADY_EXPORTED) to block accidental double payment.
    const secondQrRefused = await postVietQr(true, { paymentId: payment.id });
    expect(secondQrRefused.status).toBe(409);
    expect(secondQrRefused.headers.get('cache-control')).toBe('private, no-store');
    expect((await postHandover(true, { paymentId: payment.id })).status).toBe(409);
    expect((await rows<{ export_count: number }>('SELECT export_count FROM ludy_finance.supplier_payment WHERE org_id = $1 AND id = $2', [httpOrg.orgId, payment.id]))[0]?.export_count).toBe(1);

    // Explicit `reexport: true` succeeds on both read and handover, incrementing export_count to 2.
    expect((await postVietQr(true, { paymentId: payment.id, reexport: true })).status).toBe(200);
    expect((await postHandover(true, { paymentId: payment.id, reexport: true })).status).toBe(200);
    expect((await rows<{ export_count: number }>('SELECT export_count FROM ludy_finance.supplier_payment WHERE org_id = $1 AND id = $2', [httpOrg.orgId, payment.id]))[0]?.export_count).toBe(2);

    // Returning bank statement line for this QR-only payment (ZERO Excel export!) auto-matches immediately as `amount_note`.
    const [qrOnlyLine] = await rows<{ id: string }>(
      `INSERT INTO ludy_finance.bank_line (org_id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, bank_ref, counterparty_account)
       VALUES ($1, $2, '1121', $3, 1, $4, $5, '-3200000', $6, $7) RETURNING id`,
      [httpOrg.orgId, defaultEntityId, randomUUID(), marked?.first_exported_day as string, `NAPAS247 IBFT ${body.json.memo}`, `FT${randomUUID().slice(0, 8)}`, NUMBER_DIGITS],
    );
    const qrMatch = await rt.query<BankSupplierMatch>('finance.bank.supplier_match', { bankLineId: qrOnlyLine?.id as string }, { actor: user(httpOwner), orgId: httpOrg.orgId });
    expect(qrMatch.candidates[0]).toMatchObject({ paymentId: payment.id, reason: 'amount_note' });
    const qrBatchMatch = await rt.query<BankSupplierMatches>('finance.bank.supplier_matches', { bankLineIds: [qrOnlyLine?.id as string] }, { actor: user(httpOwner), orgId: httpOrg.orgId });
    expect(qrBatchMatch.matches[0]?.candidates[0]).toMatchObject({ paymentId: payment.id, reason: 'amount_note' });

    // Racing two concurrent first-time handover confirmations for a fresh payment yields one 200 and one 409.
    const racingPayment = await approvePayment(httpOrg, await invoice(httpOrg, { total: '1800000', invoiceNumber: 'HD-RACE/02' }));
    await released(httpOrg, racingPayment.id);
    const [raceA, raceB] = await Promise.all([
      postHandover(true, { paymentId: racingPayment.id }),
      postHandover(true, { paymentId: racingPayment.id }),
    ]);
    expect([raceA.status, raceB.status].sort()).toEqual([200, 409]);
    expect((await rows<{ export_count: number }>('SELECT export_count FROM ludy_finance.supplier_payment WHERE org_id = $1 AND id = $2', [httpOrg.orgId, racingPayment.id]))[0]?.export_count).toBe(1);

    // P2-E: SQL ORDER BY prefilter + JS matcher fold Vietnamese diacritics on raw invoice numbers and support fallback TTHD<paymentId>.
    const diacriticPayment = await approvePayment(httpOrg, await invoice(httpOrg, { total: '2100000', invoiceNumber: 'HÓA ĐƠN 01' }));
    await released(httpOrg, diacriticPayment.id);
    await execute(httpOrg, 'finance.supplier_payment.vietqr.confirm_handover', { paymentId: diacriticPayment.id });
    const diaDay = (
      await rows<{ day: string }>(
        "SELECT (first_exported_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS day FROM ludy_finance.supplier_payment WHERE org_id = $1 AND id = $2",
        [httpOrg.orgId, diacriticPayment.id],
      )
    )[0]?.day as string;
    const [diaLine] = await rows<{ id: string }>(
      `INSERT INTO ludy_finance.bank_line (org_id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, bank_ref, counterparty_account)
       VALUES ($1, $2, '1121', $3, 1, $4, 'Thanh toan HOA DON 01', '-2100000', $5, $6) RETURNING id`,
      [httpOrg.orgId, defaultEntityId, randomUUID(), diaDay, `FT${randomUUID().slice(0, 8)}`, NUMBER_DIGITS],
    );
    const diaMatch = await rt.query<BankSupplierMatch>('finance.bank.supplier_match', { bankLineId: diaLine?.id as string }, { actor: user(httpOwner), orgId: httpOrg.orgId });
    expect(diaMatch.candidates[0]).toMatchObject({ paymentId: diacriticPayment.id, reason: 'amount_note' });

    const fallbackPayment = await approvePayment(httpOrg, await invoice(httpOrg, { total: '2150000', invoiceNumber: '---' }));
    await released(httpOrg, fallbackPayment.id);
    const fallbackQr = await vietqrOf(httpOrg, fallbackPayment.id, httpOwner, 'fresh');
    expect(fallbackQr.memo).toBe(`TTHD${fallbackPayment.id.replace(/-/g, '').toUpperCase().slice(0, 12)}`);
    await execute(httpOrg, 'finance.supplier_payment.vietqr.confirm_handover', { paymentId: fallbackPayment.id });
    const fbDay = (
      await rows<{ day: string }>(
        "SELECT (first_exported_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS day FROM ludy_finance.supplier_payment WHERE org_id = $1 AND id = $2",
        [httpOrg.orgId, fallbackPayment.id],
      )
    )[0]?.day as string;
    const [fbLine] = await rows<{ id: string }>(
      `INSERT INTO ludy_finance.bank_line (org_id, legal_entity_id, bank_account, import_id, position, value_date, description, amount, bank_ref, counterparty_account)
       VALUES ($1, $2, '1121', $3, 1, $4, $5, '-2150000', $6, $7) RETURNING id`,
      [httpOrg.orgId, defaultEntityId, randomUUID(), fbDay, `NAPAS247 ${fallbackQr.memo}`, `FT${randomUUID().slice(0, 8)}`, NUMBER_DIGITS],
    );
    const fbMatch = await rt.query<BankSupplierMatch>('finance.bank.supplier_match', { bankLineId: fbLine?.id as string }, { actor: user(httpOwner), orgId: httpOrg.orgId });
    expect(fbMatch.candidates[0]).toMatchObject({ paymentId: fallbackPayment.id, reason: 'amount_note' });
  });
});
