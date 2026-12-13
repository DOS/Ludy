// SPDX-License-Identifier: AGPL-3.0-only
// Carry-over of opening invoice breakdowns after reversing and re-importing the opening entry (#6906, slice 2 of #6898), on PostgreSQL 17.
// Checked here:
// - reverse opening entry -> import new opening entry -> carry_over_preview classifies fitting and skipped (exceeds_line, party_missing, issue_date_after_opening);
// - carry_over inserts fitting rows atomically into the new opening entry, writes a zero-PII audit event, and returns carriedCount and skippedCount;
// - re-running carry_over_preview / carry_over skips the already carried lines with reason already_has_invoices and inserts nothing;
// - non-human actors (agent, system) and non-manager roles (member, viewer) are rejected with FORBIDDEN (403);
// - missing in-force opening entry is rejected with OPENING_INVOICE_NO_OPENING_ENTRY (409);
// - tenant isolation and legal entity scope are enforced.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  OpeningInvoiceCarryOverPreviewResult,
  OpeningInvoiceCarryOverResult,
  OpeningInvoiceListResult,
  OpeningInvoiceReplace,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('opening invoice carry-over after opening entry reversal (#6906)', () => {
  const dbName = `ludy_test_opening_invoice_carryover_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let o: { orgId: string; owner: string; admin: string; member: string; viewer: string; scoped: string };
  let other: { orgId: string; owner: string; entity: string };
  let defaultEntity = '';
  let branch = '';
  let firstOpeningId = '';
  let secondOpeningId = '';
  const parties: Record<'fit' | 'exceeds' | 'missing' | 'supplier', string> = {
    fit: '',
    exceeds: '',
    missing: '',
    supplier: '',
  };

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

  const person = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@carryover.test`,
      name: null,
    });

  const party = (name: string, orgId = o.orgId) => {
    const id = randomUUID();
    return admin((c) => c.query("INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', $3)", [orgId, id, name])).then(() => id);
  };

  type Line = { account: string; debit?: string; credit?: string; party?: string | null };

  async function postEntry(source: string, date: string, lines: Line[], reverses: string | null = null, legalEntityId = branch, orgId = o.orgId): Promise<string> {
    return admin(async (c) => {
      await c.query('BEGIN');
      const id = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id, reverses_entry_id) VALUES ($1, $2, $3, 'carryover test', $4, $5, $6, $7)`,
        [orgId, id, date, source, randomUUID(), legalEntityId, reverses],
      );
      let n = 1;
      for (const l of lines) {
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [orgId, id, n++, l.account, l.debit ?? '0', l.credit ?? '0', l.party ?? null, legalEntityId],
        );
      }
      await c.query('COMMIT');
      return id;
    });
  }

  const replace = (input: Partial<OpeningInvoiceReplace> & Pick<OpeningInvoiceReplace, 'partyId' | 'accountCode' | 'invoices'>, actor = o.owner) =>
    rt.execute('finance.opening_invoice.replace', { legalEntityId: branch, ...input }, { actor: asUser(actor), orgId: o.orgId, idempotencyKey: randomUUID() });

  const preview = (legalEntityId = branch, actor = o.owner, orgId = o.orgId) =>
    rt.query<OpeningInvoiceCarryOverPreviewResult>('finance.opening_invoice.carry_over_preview', { legalEntityId }, { actor: asUser(actor), orgId });

  const carryOver = (legalEntityId = branch, actor = o.owner, orgId = o.orgId) =>
    rt.execute('finance.opening_invoice.carry_over', { legalEntityId }, { actor: asUser(actor), orgId, idempotencyKey: randomUUID() }) as Promise<OpeningInvoiceCarryOverResult>;

  const list = (legalEntityId = branch, actor = o.owner, orgId = o.orgId) =>
    rt.query<OpeningInvoiceListResult>('finance.opening_invoice.list', { legalEntityId }, { actor: asUser(actor), orgId });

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

    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    o = {
      orgId,
      owner,
      admin: await person('admin'),
      member: await person('member'),
      viewer: await person('viewer'),
      scoped: await person('scoped'),
    };
    for (const [user, role] of [
      [o.admin, 'admin'],
      [o.member, 'member'],
      [o.scoped, 'member'],
      [o.viewer, 'viewer'],
    ] as const) {
      await admin((c) => c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, user, role]));
    }
    defaultEntity = String((await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))).rows[0]?.id);
    branch = String(
      (
        await admin((c) =>
          c.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhanh', 'branch', $2) RETURNING id`, [orgId, owner]),
        )
      ).rows[0]?.id,
    );
    await admin((c) =>
      c.query(`INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)`, [
        orgId,
        o.scoped,
        defaultEntity,
        owner,
      ]),
    );

    parties.fit = await party('Khach Fit');
    parties.exceeds = await party('Khach Exceeds');
    parties.missing = await party('Khach Missing');
    parties.supplier = await party('Nha cung cap S');

    // First opening entry on 2025-12-31.
    const firstLines: Line[] = [
      { account: '131', debit: '1000000', party: parties.fit },
      { account: '131', debit: '800000', party: parties.exceeds },
      { account: '131', debit: '500000', party: parties.missing },
      { account: '331', credit: '600000', party: parties.supplier },
      { account: '421', credit: '1700000' },
    ];
    firstOpeningId = await postEntry('finance.opening_balance', '2025-12-31', firstLines);

    // Enter opening invoice breakdowns on the first opening entry.
    await replace({
      partyId: parties.fit,
      accountCode: '131',
      invoices: [
        { invoiceNumber: 'FIT-1', issueDate: '2025-10-15', dueDate: '2025-11-15', amount: '400000' },
        { invoiceNumber: 'FIT-LATE', issueDate: '2025-12-20', dueDate: null, amount: '300000' },
      ],
    });
    await replace({
      partyId: parties.exceeds,
      accountCode: '131',
      invoices: [{ invoiceNumber: 'EXC-1', issueDate: '2025-09-01', dueDate: null, amount: '700000' }],
    });
    await replace({
      partyId: parties.missing,
      accountCode: '131',
      invoices: [{ invoiceNumber: 'MIS-1', issueDate: '2025-08-01', dueDate: null, amount: '500000' }],
    });
    await replace({
      partyId: parties.supplier,
      accountCode: '331',
      invoices: [{ invoiceNumber: 'SUP-1', issueDate: '2025-11-01', dueDate: '2025-11-30', amount: '600000' }],
    });

    // Reverse the first opening entry.
    await postEntry(
      'finance.reversal',
      '2025-12-31',
      firstLines.map((l) => ({ account: l.account, debit: l.credit ?? '0', credit: l.debit ?? '0', party: l.party ?? null })),
      firstOpeningId,
    );

    // Import the new opening entry dated 2025-11-30:
    // - parties.fit: 131 debit 1,000,000 -> FIT-1 (2025-10-15) fits; FIT-LATE (2025-12-20 > 2025-11-30) skipped as issue_date_after_opening.
    // - parties.exceeds: 131 debit lowered to 500,000 -> EXC-1 (700,000) skipped as exceeds_line.
    // - parties.missing: omitted from new entry -> MIS-1 skipped as party_missing.
    // - parties.supplier: 331 credit 600,000 -> SUP-1 fits.
    secondOpeningId = await postEntry('finance.opening_balance', '2025-11-30', [
      { account: '131', debit: '1000000', party: parties.fit },
      { account: '131', debit: '500000', party: parties.exceeds },
      { account: '331', credit: '600000', party: parties.supplier },
      { account: '421', credit: '900000' },
    ]);

    const otherOwner = await person('other');
    const otherOrgId = (await createOrg(rt, asUser(otherOwner), `Other ${randomUUID().slice(0, 6)}`)).orgId;
    const otherEntity = String((await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [otherOrgId]))).rows[0]?.id);
    other = { orgId: otherOrgId, owner: otherOwner, entity: otherEntity };
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('previews fitting and skipped invoices without writing to the database', async () => {
    const plan = await preview();
    expect(plan.sourceEntryId).toBe(firstOpeningId);
    expect(plan.targetEntryId).toBe(secondOpeningId);
    expect(plan.targetOpeningDate).toBe('2025-11-30');

    expect(plan.fitting.map((i) => [i.accountCode, i.invoiceNumber, i.amount, i.side])).toEqual([
      ['131', 'FIT-1', '400000', 'receivable'],
      ['331', 'SUP-1', '600000', 'payable'],
    ]);

    expect(plan.skipped.map((i) => [i.invoiceNumber, i.reason])).toEqual([
      ['EXC-1', 'exceeds_line'],
      ['FIT-LATE', 'issue_date_after_opening'],
      ['MIS-1', 'party_missing'],
    ]);

    // Preview writes nothing.
    const current = await list();
    expect(current.lines.every((l) => l.invoices.length === 0)).toBe(true);
    expect(current.inertInvoices).toBe(5);
  });

  it('carries fitting rows atomically, audits without PII, and skips as already_has_invoices on re-run', async () => {
    const result = await carryOver(branch, o.admin);
    expect(result.sourceEntryId).toBe(firstOpeningId);
    expect(result.targetEntryId).toBe(secondOpeningId);
    expect(result.carriedCount).toBe(2);
    expect(result.skippedCount).toBe(3);
    expect(result.skipped.map((i) => [i.invoiceNumber, i.reason])).toEqual([
      ['EXC-1', 'exceeds_line'],
      ['FIT-LATE', 'issue_date_after_opening'],
      ['MIS-1', 'party_missing'],
    ]);

    // Verify rows landed on the new opening entry.
    const after = await list();
    const fitLine = after.lines.find((l) => l.partyId === parties.fit);
    const supLine = after.lines.find((l) => l.partyId === parties.supplier);
    expect(fitLine?.invoices.map((i) => [i.invoiceNumber, i.amount])).toEqual([['FIT-1', '400000']]);
    expect(supLine?.invoices.map((i) => [i.invoiceNumber, i.amount])).toEqual([['SUP-1', '600000']]);

    // Verify audit event has counts/IDs and no PII (no party names or invoice numbers).
    const audits = await admin((c) =>
      c.query<{ command: string; detail: Record<string, unknown> }>(
        `SELECT command, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'finance.opening_invoice.carry_over' ORDER BY occurred_at DESC LIMIT 1`,
        [o.orgId],
      ),
    );
    expect(audits.rows).toHaveLength(1);
    expect(audits.rows[0]?.detail).toEqual({
      legal_entity_id: branch,
      source_entry_id: firstOpeningId,
      target_entry_id: secondOpeningId,
      carried_count: 2,
      skipped_count: 3,
    });

    // Re-running skips already populated lines with already_has_invoices and inserts 0 rows.
    const secondPreview = await preview();
    expect(secondPreview.fitting).toEqual([]);
    expect(secondPreview.skipped.map((i) => [i.invoiceNumber, i.reason])).toEqual([
      ['EXC-1', 'exceeds_line'],
      ['FIT-1', 'already_has_invoices'],
      ['FIT-LATE', 'already_has_invoices'],
      ['MIS-1', 'party_missing'],
      ['SUP-1', 'already_has_invoices'],
    ]);

    const secondRun = await carryOver();
    expect(secondRun.carriedCount).toBe(0);
    expect(secondRun.skippedCount).toBe(5);
  });

  it('rejects non-human actors, non-manager roles, missing opening entry, and enforces tenant isolation', async () => {
    await expect(preview(branch, o.member)).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(preview(branch, o.viewer)).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(carryOver(branch, o.member)).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(carryOver(branch, o.viewer)).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(preview(branch, o.scoped)).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      rt.execute('finance.opening_invoice.carry_over', { legalEntityId: branch }, { actor: { type: 'system', component: 'finance' }, orgId: o.orgId, idempotencyKey: randomUUID() }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      rt.execute(
        'finance.opening_invoice.carry_over',
        { legalEntityId: branch },
        { actor: { type: 'agent', agentId: randomUUID(), runId: randomUUID() }, orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Default entity has no opening entry in force.
    await expect(preview(defaultEntity)).rejects.toMatchObject({ code: 'OPENING_INVOICE_NO_OPENING_ENTRY', status: 409 });
    await expect(carryOver(defaultEntity)).rejects.toMatchObject({ code: 'OPENING_INVOICE_NO_OPENING_ENTRY', status: 409 });

    // Other org cannot see or touch this org's branch or invoices.
    await expect(preview(other.entity, other.owner, other.orgId)).rejects.toMatchObject({ code: 'OPENING_INVOICE_NO_OPENING_ENTRY', status: 409 });
    await expect(preview(branch, other.owner, other.orgId)).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED', status: 403 });
  });

  it('serializes opening_invoice.carry_over with opening_invoice.replace via per-line advisory locks (#8547)', async () => {
    const setupEntity = async (label: string) => {
      const entityId = String(
        (
          await admin((c) =>
            c.query<{ id: string }>(`INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, $2, 'branch', $3) RETURNING id`, [o.orgId, label, o.owner]),
          )
        ).rows[0]?.id,
      );
      const p1 = await party(`Khach ${label} 1`);
      const p2 = await party(`Nha cung cap ${label} 2`);
      const lines: Line[] = [
        { account: '131', debit: '1000000', party: p1 },
        { account: '331', credit: '600000', party: p2 },
        { account: '421', credit: '400000' },
      ];
      const oldId = await postEntry('finance.opening_balance', '2025-12-31', lines, null, entityId);
      await replace({ legalEntityId: entityId, partyId: p1, accountCode: '131', invoices: [{ invoiceNumber: 'CARRY-1', issueDate: '2025-10-10', dueDate: null, amount: '400000' }] });
      await replace({ legalEntityId: entityId, partyId: p2, accountCode: '331', invoices: [{ invoiceNumber: 'CARRY-2', issueDate: '2025-10-11', dueDate: null, amount: '300000' }] });
      await postEntry(
        'finance.reversal',
        '2025-12-31',
        lines.map((l) => ({ account: l.account, debit: l.credit ?? '0', credit: l.debit ?? '0', party: l.party ?? null })),
        oldId,
        entityId,
      );
      const newId = await postEntry('finance.opening_balance', '2025-12-31', lines, null, entityId);
      return { entityId, newId, p1, p2 };
    };

    // 1. Deterministic lock serialization: holding the per-line advisory lock for line 1 blocks carry_over until
    // the holder commits its invoice, after which carry_over sees already_has_invoices for line 1 and only carries line 2.
    const det = await setupEntity('LockDet');
    const holder = new pg.Client({ connectionString: adminUrl });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))`, [`finance.opening_invoice:${o.orgId}:${det.newId}:1`]);

      let settled = false;
      const carryPromise = carryOver(det.entityId, o.owner).finally(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(settled).toBe(false);

      // Holder writes an invoice for line 1 and commits, simulating opening_invoice.replace winning the lock.
      await holder.query(
        `INSERT INTO ludy_finance.opening_invoice (org_id, legal_entity_id, entry_id, line_no, invoice_number, issue_date, due_date, amount, created_by)
         VALUES ($1, $2, $3, 1, 'MANUAL-1', '2025-10-01', null, 500000, $4)`,
        [o.orgId, det.entityId, det.newId, o.owner],
      );
      await holder.query('COMMIT');

      const res = await carryPromise;
      expect(res.carriedCount).toBe(1);
      expect(res.skippedCount).toBe(1);
      expect(res.skipped.map((s) => [s.invoiceNumber, s.reason])).toEqual([['CARRY-1', 'already_has_invoices']]);
    } finally {
      await holder.end();
    }

    const detList = await list(det.entityId);
    expect(detList.lines.find((l) => l.partyId === det.p1)?.invoices.map((i) => i.invoiceNumber)).toEqual(['MANUAL-1']);
    expect(detList.lines.find((l) => l.partyId === det.p2)?.invoices.map((i) => i.invoiceNumber)).toEqual(['CARRY-2']);

    // 2. Concurrent carry_over + replace on the same target line: both succeed cleanly with no error or duplicates.
    const conc = await setupEntity('LockConc');
    const [carryRes, replaceRes] = await Promise.all([
      carryOver(conc.entityId, o.owner),
      replace({
        legalEntityId: conc.entityId,
        partyId: conc.p1,
        accountCode: '131',
        invoices: [{ invoiceNumber: 'REPL-1', issueDate: '2025-10-05', dueDate: null, amount: '600000' }],
      }),
    ]);
    expect(replaceRes).toMatchObject({ count: 1, invoicedAmount: '600000' });
    expect(carryRes.carriedCount + carryRes.skippedCount).toBe(2);
    const concList = await list(conc.entityId);
    expect(concList.lines.find((l) => l.partyId === conc.p1)?.invoices.map((i) => i.invoiceNumber)).toEqual(['REPL-1']);
    expect(concList.lines.find((l) => l.partyId === conc.p2)?.invoices.map((i) => i.invoiceNumber)).toEqual(['CARRY-2']);
  });
});
