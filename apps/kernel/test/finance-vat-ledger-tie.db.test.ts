// SPDX-License-Identifier: AGPL-3.0-only
// The tie-out of the 01/GTGT working to the ledger (#6766), on PostgreSQL 17: finance.vat.ledger_tie answers, per side, the working's VAT, the ledger's turnover of the period (the debit turnover of 133, the credit turnover of
// 3331, entries in force only) and the difference. A manual journal on the account shows up as a difference; the period-end offset (Dr 3331 / Cr 133) is in neither figure; a reversed entry and its reversal are left out; an
// entry of another period is not counted.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { VatLedgerTie } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('the VAT working against the ledger (#6766)', () => {
  const dbName = `ludy_test_vat_tie_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let o: { orgId: string; owner: string; member: string; entity: string };
  let supplier = '';
  let customer = '';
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
  const person = (name: string) => upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@vat-tie.test`, name: null });

  // A recorded invoice with its entry in one transaction (the books insist a document commits with its entry): a purchase (Dr 156, Dr 1331, Cr 331) or a sale (Dr 131, Cr 511, Cr 3331).
  // `adjusts`: the number of the sale this one decreases (a credit note: negative amounts, posted on the other side: Dr 511, Dr 3331, Cr 131).
  async function document(direction: 'purchase' | 'sale', number: string, date: string, subtotal: string, vat: string, party: string, adjusts?: string) {
    const total = String(Number(subtotal) + Number(vat));
    await admin(async (c) => {
      const doc = randomUUID();
      const entry = randomUUID();
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id, correction_kind, corrected_series, corrected_number, corrected_date)
         VALUES ($1, $2, $3, 'C26TAA', $4, $5, 'VND', $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [o.orgId, doc, party, number, date, subtotal, vat, total, direction, o.entity, adjusts ? 'adjustment' : null, adjusts ? 'C26TAA' : null, adjusts ?? null, adjusts ? '2026-10-15' : null],
      );
      await c.query(`INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, $2, $3, $4, 'finance.purchase_document', $5, $6)`, [
        o.orgId,
        entry,
        date,
        `HĐ ${number}`,
        doc,
        o.entity,
      ]);
      const abs = (value: string) => String(Math.abs(Number(value)));
      const lines =
        direction === 'purchase'
          ? [['156', subtotal, '0', null], ['1331', vat, '0', null], ['331', '0', total, party]]
          : adjusts
            ? [['131', '0', abs(total), party], ['511', abs(subtotal), '0', null], ['3331', abs(vat), '0', null]]
            : [['131', total, '0', party], ['511', '0', subtotal, null], ['3331', '0', vat, null]];
      let no = 0;
      for (const [account, debit, credit, partyId] of lines) {
        no += 1;
        await c.query(`INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [o.orgId, entry, no, account, debit, credit, partyId, o.entity]);
      }
      await c.query('COMMIT');
    });
  }

  const ask = (command: string, input: unknown) =>
    rt.execute<{ proposalId: string }>('kernel.proposal.request', { command, input }, { actor: asUser(o.member), orgId: o.orgId, idempotencyKey: randomUUID() });
  async function approve(proposalId: string) {
    const detail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(o.owner), orgId: o.orgId });
    return rt.execute<{ journalEntryId: string }>('kernel.proposal.approve', { id: proposalId, revision: detail.revision }, { actor: asMfa(o.owner), orgId: o.orgId });
  }
  // A general journal voucher between a VAT account and 3388 (other payables, which needs no party), asked for and approved.
  const journal = async (date: string, description: string, debit: string, credit: string, amount: string) =>
    approve(
      (
        await ask('finance.journal_voucher.record', {
          date,
          description,
          lines: [
            { account: debit, debit: amount, credit: '0' },
            { account: credit, debit: '0', credit: amount },
          ],
        })
      ).proposalId,
    );
  const tie = async (period: string) => await rt.query<VatLedgerTie>('finance.vat.ledger_tie', { period }, { actor: asUser(o.owner), orgId: o.orgId });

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
    const owner = await person('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const member = await person('member');
    await admin((c) => c.query('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, member, 'member']));
    const entity = await admin(async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id as string);
    o = { orgId, owner, member, entity };
    supplier = (await rt.execute<{ partyId: string }>('kernel.party.create', { kind: 'organization', name: 'Nhà Cung Cấp Thuế' }, { actor: asUser(owner), orgId, idempotencyKey: randomUUID() })).partyId;
    customer = (await rt.execute<{ partyId: string }>('kernel.party.create', { kind: 'organization', name: 'Khách Hàng Thuế' }, { actor: asUser(owner), orgId, idempotencyKey: randomUUID() })).partyId;
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('ties when the ledger holds what the invoices say, and says nothing of an empty period', async () => {
    await document('purchase', '000101', '2026-10-10', '1000000', '100000', supplier);
    await document('sale', '000201', '2026-10-15', '800000', '80000', customer);
    expect(await tie('2026-10')).toEqual({
      input: { working: '100000', ledger: '100000', difference: '0' },
      output: { working: '80000', ledger: '80000', difference: '0' },
    });
    expect(await tie('2026-09')).toEqual({ input: { working: '0', ledger: '0', difference: '0' }, output: { working: '0', ledger: '0', difference: '0' } });
  });

  it('nets a credit note: its VAT is negative in the working and posted on the other side of 3331, and the two still tie', async () => {
    await document('sale', '000202', '2026-10-16', '-100000', '-10000', customer, '000201');
    const tied = await tie('2026-10');
    expect(tied.output).toEqual({ working: '70000', ledger: '70000', difference: '0' });
    // Parity check (#8358): lightweight SQL totals in finance.vat.ledger_tie match finance.vat.period exactly.
    const report = await rt.query<{ input: { totals: { vat: string } }; output: { totals: { vat: string } } }>('finance.vat.period', { period: '2026-10' }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(tied.input.working).toBe(report.input.totals.vat);
    expect(tied.output.working).toBe(report.output.totals.vat);
  });

  it('shows a manual journal on 133 or 3331 as a difference of its own side, and leaves 33312 (the VAT on imports) out of the output', async () => {
    await journal('2026-10-12', 'Bút toán tay trên 1331', '1331', '3388', '50000');
    await journal('2026-10-18', 'Bút toán tay trên 3331', '3388', '3331', '20000');
    expect(await tie('2026-10')).toEqual({
      input: { working: '100000', ledger: '150000', difference: '50000' },
      output: { working: '70000', ledger: '90000', difference: '20000' },
    });
    // The VAT of an import, Dr 1331 / Cr 33312: input VAT, not the output VAT of a sale.
    await journal('2026-10-14', 'Thuế GTGT hàng nhập khẩu', '1331', '33312', '25000');
    expect(await tie('2026-10')).toEqual({
      input: { working: '100000', ledger: '175000', difference: '75000' },
      output: { working: '70000', ledger: '90000', difference: '20000' },
    });
  });

  it('leaves the period-end offset out of both figures: Dr 3331 / Cr 1331 is the other side of each account', async () => {
    await journal('2026-10-31', 'Khấu trừ thuế GTGT tháng 10', '3331', '1331', '40000');
    expect(await tie('2026-10')).toEqual({
      input: { working: '100000', ledger: '175000', difference: '75000' },
      output: { working: '70000', ledger: '90000', difference: '20000' },
    });
  });

  it('leaves out an entry that was reversed and the reversal, and counts only the entries dated in the period', async () => {
    const wrong = await journal('2026-10-20', 'Ghi nhầm vào 1331', '1331', '3388', '70000');
    await approve((await ask('finance.journal.reverse', { entryId: wrong.journalEntryId, entryDate: '2026-10-21', reason: 'Ghi nhầm' })).proposalId);
    await journal('2026-11-05', 'Bút toán của kỳ sau', '1331', '3388', '30000');
    expect((await tie('2026-10')).input).toEqual({ working: '100000', ledger: '175000', difference: '75000' });
    // November: nothing recorded as an invoice, 30,000 on 133 in the ledger.
    expect((await tie('2026-11')).input).toEqual({ working: '0', ledger: '30000', difference: '30000' });
  });
});
