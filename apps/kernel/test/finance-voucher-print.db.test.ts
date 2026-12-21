// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { FinanceVoucherPrintPayloadResult } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));

const suite = ADMIN ? describe : describe.skip;

suite('finance.voucher.print_payload', () => {
  const dbName = `ludy_test_${Math.random().toString(36).substring(2, 7)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let _runtime: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });
  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@test.local`, name: null });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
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
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 2 });
    db = createDb(pool);
    _runtime = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries]
    });
  });

  afterAll(async () => {
    if (pool) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  const setupOrg = async () => {
    const owner = await person('owner');
    const { orgId } = await createOrg(_runtime, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    return { orgId, owner };
  };

  const request = (command: string, input: any, orgId: string, owner: string) =>
    _runtime.execute<{ proposalId: string }>('kernel.proposal.request', { command, idempotencyKey: randomUUID(), input }, { actor: asUser(owner), orgId });

  const approve = async (proposalId: string, orgId: string, owner: string) => {
    const detail = await _runtime.query<{ revision: number }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(owner), orgId });
    return _runtime.execute<any>(
      'kernel.proposal.approve',
      { id: proposalId, revision: detail.revision },
      { actor: asMfa(owner), orgId }
    );
  };

  it('prints a cash voucher (02-TT)', async () => {
    const { orgId, owner } = await setupOrg();
    
    const { proposalId } = await request('finance.voucher.record', {
      type: 'cash_payment',
      date: '2023-01-01',
      cashAccount: '1111',
      description: 'test desc',
      lines: [{ account: '6422', amount: '1000' }]
    }, orgId, owner);
    await approve(proposalId, orgId, owner);
    const { rows: [{ id: voucherId }] } = await admin(async (c) => c.query(`SELECT v.id FROM ludy_finance.cash_voucher v WHERE v.org_id = $1 AND v.proposal_id = $2`, [orgId, proposalId]));

    const res = await _runtime.query<FinanceVoucherPrintPayloadResult>('finance.voucher.print_payload', { id: voucherId }, { actor: asUser(owner), orgId });
    if (!res) throw new Error('Expected result');
    expect(res.template).toBe('02-TT');
    expect(res.lines).toHaveLength(1);
    expect(res.lines[0]!.debitAccount).toBe('6422');
    expect(res.lines[0]!.creditAccount).toBe('1111');
    expect(res.draftWatermark).toBe(false);
  });

  it('prints a reversed cash voucher with watermark', async () => {
    const { orgId, owner } = await setupOrg();
    
    const { proposalId } = await request('finance.voucher.record', {
      type: 'cash_receipt',
      date: '2023-01-01',
      cashAccount: '1111',
      description: 'test desc 2',
      lines: [{ account: '711', amount: '1000' }]
    }, orgId, owner);
    await approve(proposalId, orgId, owner);
    const { rows: [{ id: voucherId, entry_id: journalEntryId }] } = await admin(async (c) => c.query(`SELECT v.id, e.id AS entry_id FROM ludy_finance.cash_voucher v JOIN ludy_finance.journal_entry e ON e.org_id = v.org_id AND e.source_id = v.id AND e.source_type = 'finance.cash_voucher' AND e.reverses_entry_id IS NULL WHERE v.org_id = $1 AND v.proposal_id = $2`, [orgId, proposalId]));

    const { proposalId: revId } = await request('finance.journal.reverse', {
      entryId: journalEntryId,
      entryDate: '2023-01-02',
      reason: 'reverse test'
    }, orgId, owner);
    await approve(revId, orgId, owner);

    const res = await _runtime.query<FinanceVoucherPrintPayloadResult>('finance.voucher.print_payload', { id: voucherId }, { actor: asUser(owner), orgId });
    if (!res) throw new Error('Expected result');
    expect(res.draftWatermark).toBe(true);
    expect(res.watermarkKind).toBe('reversed');
  });

  it('prints latest active revision (source_revision = 2) of a reversed and re-posted cash voucher without reversed watermark', async () => {
    const { orgId, owner } = await setupOrg();

    const { proposalId } = await request('finance.voucher.record', {
      type: 'cash_payment',
      date: '2023-01-01',
      cashAccount: '1111',
      description: 're-posted cash voucher test',
      lines: [{ account: '6422', amount: '1000' }],
    }, orgId, owner);
    await approve(proposalId, orgId, owner);
    const { rows: rev1Rows } = await admin(async (c) =>
      c.query<{ id: string; entry_id: string; legal_entity_id: string }>(
        `SELECT v.id, e.id AS entry_id, v.legal_entity_id
           FROM ludy_finance.cash_voucher v
           JOIN ludy_finance.journal_entry e
             ON e.org_id = v.org_id AND e.source_id = v.id
            AND e.source_type = 'finance.cash_voucher' AND e.reverses_entry_id IS NULL
          WHERE v.org_id = $1 AND v.proposal_id = $2`,
        [orgId, proposalId],
      ),
    );
    const { id: voucherId, entry_id: rev1EntryId, legal_entity_id: legalEntityId } = rev1Rows[0]!;

    const { proposalId: revProposalId } = await request('finance.journal.reverse', {
      entryId: rev1EntryId,
      entryDate: '2023-01-02',
      reason: 'reverse before repost',
    }, orgId, owner);
    await approve(revProposalId, orgId, owner);

    const rev2EntryId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, source_type, source_id, source_revision, entry_date, description)
           VALUES ($1, $2, $3, 'finance.cash_voucher', $4, 2, '2023-01-03', 'Re-posted revision 2')`,
          [orgId, rev2EntryId, legalEntityId, voucherId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, memo, legal_entity_id)
           VALUES ($1, $2, 1, '6421', 1000, 0, 'Re-posted revision 2', $3)`,
          [orgId, rev2EntryId, legalEntityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, memo, legal_entity_id)
           VALUES ($1, $2, 2, '1111', 0, 1000, 'Re-posted revision 2', $3)`,
          [orgId, rev2EntryId, legalEntityId],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    const res = await _runtime.query<FinanceVoucherPrintPayloadResult>('finance.voucher.print_payload', { id: voucherId }, { actor: asUser(owner), orgId });
    expect(res.template).toBe('02-TT');
    expect(res.draftWatermark).toBe(false);
    expect(res.watermarkKind).toBeUndefined();
    expect(res.lines).toEqual([
      { debitAccount: '6421', creditAccount: '1111', amount: '1000', currency: 'VND', memo: 'Re-posted revision 2' },
    ]);
  });

  it('keeps purchase_document at single revision (journal_entry_document_one_revision) and reflects active vs voided watermark', async () => {
    const { orgId, owner } = await setupOrg();
    const pd1 = randomUUID();
    const je1Id = randomUUID();

    let legalEntityId = '';
    await admin(async (c) => {
      const { rows } = await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`, [orgId]);
      legalEntityId = rows[0]!.id;
      const partyId = randomUUID();
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, name) VALUES ($1, $2, 'Single Revision Vendor')`, [orgId, partyId]);
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, direction, total, subtotal, vat_amount, currency, invoice_date, invoice_number, party_id)
           VALUES ($1, $2, $3, 'purchase', 2000, 2000, 0, 'VND', '2023-01-01', 'INV-REV1', $4)`,
          [orgId, pd1, legalEntityId, partyId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, source_type, source_id, source_revision, entry_date, description)
           VALUES ($1, $2, $3, 'finance.purchase_document', $4, 1, '2023-01-01', 'Purchase revision 1')`,
          [orgId, je1Id, legalEntityId, pd1],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, memo, legal_entity_id)
           VALUES ($1, $2, 1, '6422', 2000, 0, 'Purchase revision 1', $3)`,
          [orgId, je1Id, legalEntityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, memo, legal_entity_id)
           VALUES ($1, $2, 2, '331', 0, 2000, 'Purchase revision 1', $3)`,
          [orgId, je1Id, legalEntityId],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    // Active revision 1 prints cleanly without draft/reversed watermark.
    const activeRes = await _runtime.query<FinanceVoucherPrintPayloadResult>('finance.voucher.print_payload', { id: pd1 }, { actor: asUser(owner), orgId });
    expect(activeRes.template).toBe('01-VT');
    expect(activeRes.draftWatermark).toBe(false);
    expect(activeRes.watermarkKind).toBeUndefined();
    expect(activeRes.lines).toEqual([
      { debitAccount: '6422', creditAccount: '331', amount: '2000', currency: 'VND', memo: 'Purchase revision 1' },
    ]);

    // Reverse and void revision 1 (journal_entry_reversal_voids requires purchase_document_void in the same tx),
    // then verify DB invariant #1928 refuses source_revision = 2 for purchase_document.
    const revJeId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, source_type, source_id, reverses_entry_id, entry_date, description)
           VALUES ($1, $2, $3, 'finance.reversal', $4, $4, '2023-01-02', 'Reversal of purchase revision 1')`,
          [orgId, revJeId, legalEntityId, je1Id],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, memo, legal_entity_id)
           VALUES ($1, $2, 1, '6422', 0, 2000, 'Purchase revision 1', $3)`,
          [orgId, revJeId, legalEntityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, memo, legal_entity_id)
           VALUES ($1, $2, 2, '331', 2000, 0, 'Purchase revision 1', $3)`,
          [orgId, revJeId, legalEntityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.purchase_document_void (org_id, document_id, created_at, voided_by, reversal_entry_id, reason, legal_entity_id)
           VALUES ($1, $2, '2023-01-02', $3, $4, 'void before attempted repost', $5)`,
          [orgId, pd1, owner, revJeId, legalEntityId],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    const rev2Error = await admin(async (c) => {
      await c.query('BEGIN');
      try {
        const rev2JeId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, source_type, source_id, source_revision, entry_date, description)
           VALUES ($1, $2, $3, 'finance.purchase_document', $4, 2, '2023-01-03', 'Attempted revision 2')`,
          [orgId, rev2JeId, legalEntityId, pd1],
        );
        await c.query('COMMIT');
        return null;
      } catch (err) {
        await c.query('ROLLBACK').catch(() => {});
        return err as { code?: string; constraint?: string };
      }
    });
    expect(rev2Error).toMatchObject({ code: '23514', constraint: 'journal_entry_document_one_revision' });

    const voidedRes = await _runtime.query<FinanceVoucherPrintPayloadResult>('finance.voucher.print_payload', { id: pd1 }, { actor: asUser(owner), orgId });
    expect(voidedRes.draftWatermark).toBe(true);
    expect(voidedRes.watermarkKind).toBe('voided');
    expect(voidedRes.lines).toEqual([
      { debitAccount: '6422', creditAccount: '331', amount: '2000', currency: 'VND', memo: 'Purchase revision 1' },
    ]);
  });

  it('prints a voided purchase document', async () => {
    const { orgId, owner } = await setupOrg();
    const pd1 = randomUUID();
    
    await admin(async (c) => {
      const { rows } = await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`, [orgId]);
      const e1 = rows[0]!.id;
      const partyId = randomUUID();
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, name) VALUES ($1, $2, 'Test Party')`, [orgId, partyId]);
      await c.query('BEGIN');
      try {
        await c.query(`INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, direction, total, subtotal, vat_amount, currency, invoice_date, invoice_number, party_id) VALUES ($1, $2, $3, 'purchase', 2000, 2000, 0, 'VND', '2023-01-01', 'INV1', $4)`, [orgId, pd1, e1, partyId]);
        const jeId = randomUUID();
        const revJeId = randomUUID();
        await c.query(`INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, source_type, source_id, entry_date, description) VALUES ($1, $2, $3, 'finance.purchase_document', $4, '2023-01-01', 'Voided purchase test')`, [orgId, jeId, e1, pd1]);
        await c.query(`INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id) VALUES ($1, $2, 1, '6422', 2000, 0, $3)`, [orgId, jeId, e1]);
        await c.query(`INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id) VALUES ($1, $2, 2, '1111', 0, 2000, $3)`, [orgId, jeId, e1]);
        await c.query(`INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, source_type, source_id, reverses_entry_id, entry_date, description) VALUES ($1, $2, $3, 'finance.reversal', $4, $4, '2023-01-02', 'Void reversal')`, [orgId, revJeId, e1, jeId]);
        await c.query(`INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id) VALUES ($1, $2, 1, '6422', 0, 2000, $3)`, [orgId, revJeId, e1]);
        await c.query(`INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id) VALUES ($1, $2, 2, '1111', 2000, 0, $3)`, [orgId, revJeId, e1]);
        await c.query(`INSERT INTO ludy_finance.purchase_document_void (org_id, document_id, created_at, voided_by, reversal_entry_id, reason, legal_entity_id) VALUES ($1, $2, '2023-01-02', $3, $4, 'void test', $5)`, [orgId, pd1, owner, revJeId, e1]);
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    const res = await _runtime.query<FinanceVoucherPrintPayloadResult>('finance.voucher.print_payload', { id: pd1 }, { actor: asUser(owner), orgId });
    if (!res) throw new Error('Expected result');
    expect(res.draftWatermark).toBe(true);
    expect(res.watermarkKind).toBe('voided');
  });

  it('prints purchase credit-memo adjustment journal without dropping VAT 1331', async () => {
    const { orgId, owner } = await setupOrg();
    const pd1 = randomUUID();

    await admin(async (c) => {
      const { rows } = await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`, [orgId]);
      const e1 = rows[0]!.id;
      const partyId = randomUUID();
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, name) VALUES ($1, $2, 'Vendor Adj')`, [orgId, partyId]);
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, direction, total, subtotal, vat_amount, currency, invoice_date, invoice_number, party_id) VALUES ($1, $2, $3, 'purchase', -110, -100, -10, 'VND', '2023-01-01', 'ADJ-P1', $4)`,
          [orgId, pd1, e1, partyId],
        );
        const jeId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, source_type, source_id, entry_date, description) VALUES ($1, $2, $3, 'finance.purchase_document', $4, '2023-01-01', 'Purchase credit memo')`,
          [orgId, jeId, e1, pd1],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, memo, legal_entity_id) VALUES ($1, $2, 1, '6422', 0, 100, 'Purchase credit memo', $3)`,
          [orgId, jeId, e1],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, memo, legal_entity_id) VALUES ($1, $2, 2, '1331', 0, 10, 'Thuế GTGT Purchase credit memo', $3)`,
          [orgId, jeId, e1],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, memo, legal_entity_id) VALUES ($1, $2, 3, '331', 110, 0, 'Purchase credit memo', $3)`,
          [orgId, jeId, e1],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    const res = await _runtime.query<FinanceVoucherPrintPayloadResult>('finance.voucher.print_payload', { id: pd1 }, { actor: asUser(owner), orgId });
    if (!res) throw new Error('Expected result');
    expect(res.template).toBe('01-VT');
    expect(res.lines).toEqual([
      { debitAccount: '331', creditAccount: '6422', amount: '100', currency: 'VND', memo: 'Purchase credit memo' },
      { debitAccount: '331', creditAccount: '1331', amount: '10', currency: 'VND', memo: 'Thuế GTGT Purchase credit memo' },
    ]);
  });

  it('prints sales adjustment journal without dropping VAT 3331', async () => {
    const { orgId, owner } = await setupOrg();
    const pd1 = randomUUID();

    await admin(async (c) => {
      const { rows } = await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`, [orgId]);
      const e1 = rows[0]!.id;
      const partyId = randomUUID();
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, name) VALUES ($1, $2, 'Customer Adj')`, [orgId, partyId]);
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, direction, total, subtotal, vat_amount, currency, invoice_date, invoice_number, party_id) VALUES ($1, $2, $3, 'sale', -110, -100, -10, 'VND', '2023-01-01', 'ADJ-S1', $4)`,
          [orgId, pd1, e1, partyId],
        );
        const jeId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, source_type, source_id, entry_date, description) VALUES ($1, $2, $3, 'finance.purchase_document', $4, '2023-01-01', 'Sales credit memo')`,
          [orgId, jeId, e1, pd1],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, memo, legal_entity_id) VALUES ($1, $2, 1, '131', 0, 110, 'Sales credit memo', $3)`,
          [orgId, jeId, e1],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, memo, legal_entity_id) VALUES ($1, $2, 2, '511', 100, 0, 'Sales credit memo', $3)`,
          [orgId, jeId, e1],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, memo, legal_entity_id) VALUES ($1, $2, 3, '3331', 10, 0, 'Thuế GTGT Sales credit memo', $3)`,
          [orgId, jeId, e1],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    const res = await _runtime.query<FinanceVoucherPrintPayloadResult>('finance.voucher.print_payload', { id: pd1 }, { actor: asUser(owner), orgId });
    if (!res) throw new Error('Expected result');
    expect(res.template).toBe('02-VT');
    expect(res.lines).toEqual([
      { debitAccount: '511', creditAccount: '131', amount: '100', currency: 'VND', memo: 'Sales credit memo' },
      { debitAccount: '3331', creditAccount: '131', amount: '10', currency: 'VND', memo: 'Thuế GTGT Sales credit memo' },
    ]);
  });

  it('prints pending cash voucher proposal returns draft', async () => {
    const { orgId, owner } = await setupOrg();
    
    const { proposalId: p1 } = await request('finance.voucher.record', {
      type: 'cash_payment',
      date: '2023-01-01',
      cashAccount: '1111',
      description: 'test',
      lines: [{ account: '6422', amount: '1000' }]
    }, orgId, owner);

    const res = await _runtime.query<FinanceVoucherPrintPayloadResult>('finance.voucher.print_payload', { id: p1 }, { actor: asUser(owner), orgId });
    if (!res) throw new Error('Expected result');
    expect(res.draftWatermark).toBe(true);
    expect(res.watermarkKind).toBe('draft');
  });

  it('prints unposted sale purchase_document with 5111 on Credit and output VAT 33311 paired against 131', async () => {
    const { orgId, owner } = await setupOrg();
    const pd1 = randomUUID();

    await admin(async (c) => {
      const { rows } = await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`, [orgId]);
      const e1 = rows[0]!.id;
      const partyId = randomUUID();
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, name) VALUES ($1, $2, 'Customer Unposted')`, [orgId, partyId]);
      await c.query('BEGIN');
      try {
        await c.query(`SET LOCAL session_replication_role = 'replica'`);
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, direction, total, subtotal, vat_amount, currency, invoice_date, invoice_series, invoice_number, party_id) VALUES ($1, $2, $3, 'sale', 1100000, 1000000, 100000, 'VND', '2026-05-01', '1C26T', 'S001', $4)`,
          [orgId, pd1, e1, partyId],
        );
        await c.query(
          `INSERT INTO ludy_finance.purchase_line (org_id, document_id, line_no, description, amount, debit_account, credit_account, legal_entity_id) VALUES ($1, $2, 1, 'Dịch vụ tư vấn', 1000000, NULL, '5111', $3)`,
          [orgId, pd1, e1],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    const res = await _runtime.query<FinanceVoucherPrintPayloadResult>('finance.voucher.print_payload', { id: pd1 }, { actor: asUser(owner), orgId });
    expect(res.template).toBe('02-VT');
    expect(res.draftWatermark).toBe(true);
    expect(res.watermarkKind).toBe('draft');
    expect(res.currency).toBe('VND');
    expect(res.totalAmount).toBe('1100000.0000');
    expect(res.lines).toEqual([
      expect.objectContaining({ debitAccount: '131', creditAccount: '5111', amount: '1000000', currency: 'VND', memo: 'Dịch vụ tư vấn' }),
      expect.objectContaining({ debitAccount: '131', creditAccount: '33311', amount: '100000', currency: 'VND', memo: 'Thuế GTGT' }),
    ]);
  });

  it('prints unposted foreign-currency purchase_document lines and total in booked VND rather than tagging VND amounts as USD', async () => {
    const { orgId, owner } = await setupOrg();
    const pd1 = randomUUID();

    await admin(async (c) => {
      const { rows } = await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`, [orgId]);
      const e1 = rows[0]!.id;
      const partyId = randomUUID();
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, name) VALUES ($1, $2, 'USD Vendor')`, [orgId, partyId]);
      await c.query('BEGIN');
      try {
        await c.query(`SET LOCAL session_replication_role = 'replica'`);
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, direction, total, subtotal, vat_amount, currency, exchange_rate, exchange_rate_source, foreign_subtotal, foreign_vat_amount, foreign_total, invoice_date, invoice_series, invoice_number, party_id) VALUES ($1, $2, $3, 'purchase', 25400000, 25400000, 0, 'USD', 25400, 'entered', 1000, 0, 1000, '2026-05-01', '1C26T', 'FX001', $4)`,
          [orgId, pd1, e1, partyId],
        );
        await c.query(
          `INSERT INTO ludy_finance.purchase_line (org_id, document_id, line_no, description, amount, debit_account, credit_account, legal_entity_id) VALUES ($1, $2, 1, 'Cloud hosting USD', 25400000, '6422', NULL, $3)`,
          [orgId, pd1, e1],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    const res = await _runtime.query<FinanceVoucherPrintPayloadResult>('finance.voucher.print_payload', { id: pd1 }, { actor: asUser(owner), orgId });
    expect(res.template).toBe('01-VT');
    expect(res.currency).toBe('VND');
    expect(res.totalAmount).toBe('25400000.0000');
    expect(res.amountInWords).toBeTruthy();
    expect(res.lines).toEqual([
      expect.objectContaining({ debitAccount: '6422', creditAccount: '331', amount: '25400000', currency: 'VND', memo: 'Cloud hosting USD' }),
    ]);
  });

  it('prints pending cash voucher proposal with fxSettlement including 515 FX gain line', async () => {
    const { orgId, owner } = await setupOrg();
    const fxDocId = randomUUID();
    const partyId = randomUUID();

    await admin(async (c) => {
      const { rows } = await c.query<{ id: string }>(`SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1`, [orgId]);
      const e1 = rows[0]!.id;
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, name) VALUES ($1, $2, 'FX Supplier')`, [orgId, partyId]);
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (org_id, id, legal_entity_id, direction, total, subtotal, vat_amount, currency, exchange_rate, exchange_rate_source, foreign_subtotal, foreign_vat_amount, foreign_total, invoice_date, invoice_series, invoice_number, party_id) VALUES ($1, $2, $3, 'purchase', 2450000, 2450000, 0, 'USD', 24500, 'entered', 100, 0, 100, '2026-05-01', '1C26T', 'FX002', $4)`,
          [orgId, fxDocId, e1, partyId],
        );
        const jeId = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, source_type, source_id, entry_date, description) VALUES ($1, $2, $3, 'finance.purchase_document', $4, '2026-05-01', 'USD purchase')`,
          [orgId, jeId, e1, fxDocId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id) VALUES ($1, $2, 1, '6422', 2450000, 0, $3)`,
          [orgId, jeId, e1],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id) VALUES ($1, $2, 2, '331', 0, 2450000, $3, $4)`,
          [orgId, jeId, partyId, e1],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    const { proposalId } = await request(
      'finance.voucher.record',
      {
        type: 'bank_debit',
        date: '2026-05-10',
        cashAccount: '1121',
        partyId,
        description: 'Pay USD supplier invoice',
        lines: [
          {
            account: '331',
            amount: '2401000',
            fxSettlement: { documentId: fxDocId, foreignAmount: '100', exchangeRate: '24010' },
          },
        ],
      },
      orgId,
      owner,
    );

    const res = await _runtime.query<FinanceVoucherPrintPayloadResult>('finance.voucher.print_payload', { id: proposalId }, { actor: asUser(owner), orgId });
    expect(res.template).toBe('UNC');
    expect(res.draftWatermark).toBe(true);
    expect(res.watermarkKind).toBe('draft');
    expect(res.lines).toEqual([
      expect.objectContaining({ debitAccount: '331', creditAccount: '1121', amount: '2401000', currency: 'VND' }),
      expect.objectContaining({ debitAccount: '331', creditAccount: '515', amount: '49000', currency: 'VND' }),
    ]);
  });

  it('cross org access returns 404', async () => {
    const { orgId, owner } = await setupOrg();
    const { orgId: org2, owner: owner2 } = await setupOrg();
    
    const { proposalId } = await request('finance.voucher.record', {
      type: 'cash_payment',
      date: '2023-01-01',
      cashAccount: '1111',
      description: 'test desc',
      lines: [{ account: '6422', amount: '1000' }]
    }, orgId, owner);
    await approve(proposalId, orgId, owner);
    const { rows: [{ id: voucherId }] } = await admin(async (c) => c.query(`SELECT v.id FROM ludy_finance.cash_voucher v WHERE v.org_id = $1 AND v.proposal_id = $2`, [orgId, proposalId]));

    await expect(_runtime.query('finance.voucher.print_payload', { id: voucherId }, { actor: asUser(owner2), orgId: org2 })).rejects.toThrow('Không tìm thấy chứng từ');
  });
});
