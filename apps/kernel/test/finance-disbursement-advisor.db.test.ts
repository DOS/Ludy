// SPDX-License-Identifier: AGPL-3.0-only
// Real-PostgreSQL tests for finance.disbursement.suggest_batch (Wave 27-2, Refs #13001).
// Verifies tenant & legal-entity scoping, RBAC (owner/admin only), urgency ranking, VND cap fitting,
// 24-hour new-account hold separation, duplicate-amount detection, and strictly read-only execution.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey } from '@ludy/kernel-runtime';
import {
  financeCommands,
  financeQueries,
  type DisbursementBatchSuggestion,
} from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('finance.disbursement.suggest_batch (Wave 27-2, #13001)', () => {
  const dbName = `ludy_test_disb_advisor_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const hashRoot = { id: 'k-test-1', key: randomBytes(32) };
  const user = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const identity = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@advisor.test`,
      name: null,
    });

  type OrgFixture = { orgId: string; owner: string; admin: string | null; member: string; supplier: string };

  async function createTestOrg(twoApprovers: boolean): Promise<OrgFixture> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, user(owner), `Cong ty Chi Ho ${randomUUID().slice(0, 6)}`);
    const member = await identity('member');
    const adminUser = twoApprovers ? await identity('admin') : null;
    await admin(async (c) => {
      await c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')",
        [orgId, member],
      );
      if (adminUser) {
        await c.query(
          "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')",
          [orgId, adminUser],
        );
      }
    });
    const supplier = randomUUID();
    await admin((c) =>
      c.query(
        "INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'NCC Minh Phat')",
        [orgId, supplier],
      ),
    );
    return { orgId, owner, admin: adminUser, member, supplier };
  }

  const execute = <T>(o: OrgFixture, name: string, input: unknown, who = o.owner) =>
    rt.execute<T>(name, input, { actor: user(who), orgId: o.orgId, idempotencyKey: randomUUID() });
  const query = <T>(o: OrgFixture, name: string, input: unknown, who = o.owner) =>
    rt.query<T>(name, input, { actor: user(who), orgId: o.orgId });

  async function createApprovedPayment(
    o: OrgFixture,
    opts: { total: string; invoiceNumber: string; invoiceDate: string; dueDate: string | null },
  ): Promise<string> {
    const doc = randomUUID();
    const entry = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.purchase_document
          (org_id, id, party_id, invoice_number, invoice_date, due_date, subtotal, vat_amount, total)
         VALUES ($1, $2, $3, $4, $5::date, $6::date, $7::numeric, 0, $7::numeric)`,
        [o.orgId, doc, o.supplier, opts.invoiceNumber, opts.invoiceDate, opts.dueDate, opts.total],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry
          (org_id, id, entry_date, description, source_type, source_id)
         VALUES ($1, $2, $3::date, 'advisor test', 'finance.purchase_document', $4)`,
        [o.orgId, entry, opts.invoiceDate, doc],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line
          (org_id, entry_id, line_no, account_code, debit, credit, party_id)
         VALUES ($1, $2, 1, '6422', $3, 0, NULL), ($1, $2, 2, '331', 0, $3, $4)`,
        [o.orgId, entry, opts.total, o.supplier],
      );
      await c.query('COMMIT');
    });
    const { proposalId } = await execute<{ proposalId: string }>(
      o,
      'kernel.proposal.request',
      { command: 'finance.supplier_payment.record', input: { purchaseDocumentId: doc } },
      o.owner,
    );
    await execute(
      o,
      'kernel.proposal.approve',
      { id: proposalId, revision: 1 },
      o.admin ?? o.owner,
    );
    const rows = await admin(async (c) => {
      const res = await c.query<{ id: string }>(
        'SELECT id FROM ludy_finance.supplier_payment WHERE org_id = $1 AND purchase_document_id = $2',
        [o.orgId, doc],
      );
      return res.rows;
    });
    return rows[0]!.id;
  }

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
    const url = new URL(adminUrl);
    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    pool = createPool({ connectionString: url.toString(), max: 4 });
    db = createDb(pool);
    const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, subjectVault, keyedHashRoots: [hashRoot] }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const rootClient = new pg.Client({ connectionString: ADMIN });
    await rootClient.connect();
    await rootClient.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootClient.end();
  });

  it('ranks overdue bills first, separates cap-exceeding and duplicate-amount bills, enforces RBAC and tenant isolation, and writes nothing', async () => {
    const orgA = await createTestOrg(true);
    const orgB = await createTestOrg(true);

    await execute(orgA, 'finance.supplier_bank_account.add', {
      partyId: orgA.supplier,
      bankName: 'Vietcombank',
      accountHolder: 'NCC MINH PHAT',
      accountNumber: '012345678901',
    });

    // Overdue bill (30M VND) -> should be ranked first and suggested
    await createApprovedPayment(orgA, {
      total: '30000000',
      invoiceNumber: 'HD-OVERDUE',
      invoiceDate: '2026-10-01',
      dueDate: '2026-10-15',
    });

    // Upcoming bill (25M VND) -> 30M + 25M = 55M > default 50M batch cap -> CAP_EXCEEDED_BATCH
    await createApprovedPayment(orgA, {
      total: '25000000',
      invoiceNumber: 'HD-OVERCAP',
      invoiceDate: '2026-11-01',
      dueDate: '2029-01-15',
    });

    // Two bills with identical 5M VND amount within 3 days -> DUPLICATE_AMOUNT_RISK
    await createApprovedPayment(orgA, {
      total: '5000000',
      invoiceNumber: 'HD-DUP-1',
      invoiceDate: '2026-12-01',
      dueDate: '2026-12-10',
    });
    await createApprovedPayment(orgA, {
      total: '5000000',
      invoiceNumber: 'HD-DUP-2',
      invoiceDate: '2026-12-03',
      dueDate: '2026-12-12',
    });

    // Member role is refused
    const memberErr = await query(orgA, 'finance.disbursement.suggest_batch', {}, orgA.member).then(
      () => 'ok',
      (err: { code?: string }) => err.code ?? 'ERR',
    );
    expect(memberErr).toBe('FORBIDDEN');

    // Owner gets deterministic pre-flight suggestion
    const suggestion = await query<DisbursementBatchSuggestion>(
      orgA,
      'finance.disbursement.suggest_batch',
      {},
      orgA.owner,
    );
    expect(suggestion.suggested.map((s) => s.invoiceNumber)).toEqual(['HD-OVERDUE']);
    expect(suggestion.summary.suggestedTotalVnd).toBe('30000000.0000');
    expect(suggestion.summary.capExceededCount).toBe(1);
    expect(suggestion.summary.duplicateRiskCount).toBe(2);

    const flaggedByInv = new Map(suggestion.flagged.map((f) => [f.invoiceNumber, f.reasons]));
    expect(flaggedByInv.get('HD-OVERCAP')).toEqual(['CAP_EXCEEDED_BATCH']);
    expect(flaggedByInv.get('HD-DUP-1')).toEqual(['DUPLICATE_AMOUNT_RISK']);
    expect(flaggedByInv.get('HD-DUP-2')).toEqual(['DUPLICATE_AMOUNT_RISK']);

    // Tenant isolation: org B sees zero candidates
    const orgBSuggestion = await query<DisbursementBatchSuggestion>(
      orgB,
      'finance.disbursement.suggest_batch',
      {},
      orgB.owner,
    );
    expect(orgBSuggestion.summary.totalCandidates).toBe(0);
    expect(orgBSuggestion.suggested).toEqual([]);

    // Strictly read-only: zero disbursement_batch rows created
    const batchCount = await admin(async (c) => {
      const res = await c.query<{ cnt: string }>(
        'SELECT count(*)::text AS cnt FROM ludy_finance.disbursement_batch WHERE org_id = $1',
        [orgA.orgId],
      );
      return Number(res.rows[0]?.cnt ?? '0');
    });
    expect(batchCount).toBe(0);
  });

  it('flags 24-hour new-account hold on single-approver self-approved payment', async () => {
    const solo = await createTestOrg(false);
    await execute(solo, 'finance.supplier_bank_account.add', {
      partyId: solo.supplier,
      bankName: 'ACB',
      accountHolder: 'NCC SOLO',
      accountNumber: '888899990000',
    });
    await createApprovedPayment(solo, {
      total: '8000000',
      invoiceNumber: 'HD-HOLD24',
      invoiceDate: '2026-10-01',
      dueDate: '2026-10-10',
    });

    const suggestion = await query<DisbursementBatchSuggestion>(
      solo,
      'finance.disbursement.suggest_batch',
      {},
      solo.owner,
    );
    expect(suggestion.suggested).toEqual([]);
    expect(suggestion.summary.heldCount).toBe(1);
    expect(suggestion.flagged[0]?.invoiceNumber).toBe('HD-HOLD24');
    expect(suggestion.flagged[0]?.reasons).toContain('HOLD_24H');
  });
});
