// SPDX-License-Identifier: AGPL-3.0-only
// Dynamic VietQR collection query (`finance.payment_reminder.vietqr`) and named-receipts auto-match parity
// for `LDY <series>-<number>` wire tags alongside legacy `LN...` reminder memos on PostgreSQL 17 (#7910).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  normalizeStatementAmount,
  vietnamToday,
  type BankLineVoucher,
  type PaymentReminderDraft,
  type PaymentReminderSent,
  type PaymentReminderVietQr,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { buildVietQrPayload } from '@ludy/l10n-vn';
import { addDays, financeCommands, financeQueries, isValidVietQrCrc } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const TODAY = vietnamToday();
const dated = (late: number) => addDays(TODAY, -(30 + late));

suite('finance dynamic VietQR collection and LDY/LN auto-match parity (#7910)', () => {
  const dbName = `ludy_test_vietqr_collection_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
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

  const identity = (name: string) =>
    upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@company.test`, name: null });

  type Org = { orgId: string; owner: string; member: string; viewer: string; entity: string };

  async function org(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty VietQR ${randomUUID().slice(0, 6)}`);
    const member = await identity('member');
    const viewer = await identity('viewer');
    await admin(async (c) => {
      await c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')", [
        orgId,
        member,
        viewer,
      ]);
    });
    const entity = await admin(async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id as string);
    return { orgId, owner, member, viewer, entity };
  }

  const execute = <T>(o: Org, name: string, input: unknown, user = o.owner) =>
    rt.execute<T>(name, input, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });
  const query = <T>(o: Org, name: string, input: unknown, user = o.owner) =>
    rt.query<T>(name, input, { actor: asUser(user), orgId: o.orgId });

  const customer = async (o: Org, name: string, email: string | null) =>
    (await execute<{ partyId: string }>(o, 'kernel.party.create', { kind: 'organization', name, ...(email ? { email } : {}) })).partyId;

  async function sale(
    o: Org,
    party: string,
    series: string,
    number: string,
    date: string,
    total: string,
    currency = 'VND',
  ): Promise<string> {
    return admin(async (c) => {
      const doc = randomUUID();
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, $8, 'sale', $9)`,
        [o.orgId, doc, party, series, number, date, currency, total, o.entity],
      );
      const entry = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, $3, 'finance.purchase_document', $4, $5) RETURNING id`,
          [o.orgId, date, `Bán hàng HĐ ${series}-${number}`, doc, o.entity],
        )
      ).rows[0]?.id as string;
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, account_code, debit, credit, party_id, legal_entity_id)
         VALUES ($1, $2, '131', $3, 0, $4, $5), ($1, $2, '511', 0, $3, NULL, $5)`,
        [o.orgId, entry, total, party, o.entity],
      );
      await c.query('COMMIT');
      return doc;
    });
  }

  async function importAndMatchBankLine(o: Org, ref: string, description: string, amount: string): Promise<{ bankLineId: string; voucher: BankLineVoucher }> {
    const day = TODAY.split('-').reverse().join('/');
    await execute(
      o,
      'finance.bank.import',
      {
        bankAccount: '1121',
        filename: `sao-ke-${ref}.xlsx`,
        rows: [
          {
            rowNo: 1,
            date: day,
            description,
            moneyIn: normalizeStatementAmount(amount.replace(/\B(?=(\d{3})+(?!\d))/g, '.')),
            moneyOut: '',
            balance: '',
            reference: ref,
          },
        ],
      },
      o.member,
    );
    const bankLineId = (await admin(async (c) => (await c.query<{ id: string }>('SELECT id FROM ludy_finance.bank_line WHERE org_id = $1 AND bank_ref = $2', [o.orgId, ref])).rows))[0]?.id as string;
    const voucher = await query<BankLineVoucher>(o, 'finance.bank.line_voucher', { bankLineId }, o.member);
    return { bankLineId, voucher };
  }

  beforeAll(async () => {
    const url = new URL(ADMIN as string);
    const baseUrl = new URL(url.toString());
    const baseClient = new pg.Client({ connectionString: baseUrl.toString() });
    await baseClient.connect();
    await baseClient.query(`CREATE DATABASE ${dbName}`);
    await baseClient.end();
    url.pathname = `/${dbName}`;
    adminUrl = url.toString();
    await migrate(adminUrl, MIGRATIONS);
    await setRolePasswords(adminUrl, { app: 'app_pw', worker: 'worker_pw' });
    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'app_pw';
    pool = createPool(appUrl.toString());
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS });
    for (const c of [...kernelCommands, ...financeCommands]) rt.register(c);
    for (const q of [...kernelQueries, ...financeQueries]) rt.registerQuery(q);
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const baseClient = new pg.Client({ connectionString: ADMIN });
    await baseClient.connect();
    await baseClient.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1`, [dbName]);
    await baseClient.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await baseClient.end();
  });

  it('returns dynamic VietQR payload with exact remaining amountDue and auto-matches partial LDY wire tag receipts', async () => {
    const o = await org();
    const p = await customer(o, 'Công ty Minh Khang', 'mk@minhkhang.test');
    const docOld = await sale(o, p, 'C26TAA', '0000101', dated(40), '10000000');
    const docNew = await sale(o, p, 'C26TAA', '0000102', dated(10), '5000000');
    await admin((c) =>
      c.query(`INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number, bank_code) VALUES ($1, $2, '1121', '7766554433', 'VCB')`, [
        o.orgId,
        o.entity,
      ]),
    );

    // Viewer can read dynamic VietQR for the newer open invoice.
    const qr1 = await query<PaymentReminderVietQr>(o, 'finance.payment_reminder.vietqr', { documentId: docNew }, o.viewer);
    expect(qr1.amountDue).toBe('5000000');
    expect(qr1.transferTag).toBe('LDY C26TAA-0000102');
    expect(qr1.wireTag).toBe('LDYC26TAA0000102');
    expect(qr1.qrPayload).toBe(
      buildVietQrPayload({
        bin: '970436',
        accountNumber: '7766554433',
        amount: '5000000',
        memo: 'LDYC26TAA0000102',
      }),
    );
    expect(isValidVietQrCrc(qr1.qrPayload as string)).toBe(true);

    // Customer pays 2,000,000 partially against docNew using the LDY wire tag.
    const { bankLineId, voucher } = await importAndMatchBankLine(o, 'LDY-PARTIAL-1', `CT DEN:${qr1.wireTag} FT20261210`, '2000000');
    expect(voucher.suggested).toMatchObject({
      reason: 'invoice',
      party: { id: p },
      invoice: { series: 'C26TAA', number: '0000102' },
    });
    const asked = await execute<{ proposalId: string }>(
      o,
      'kernel.proposal.request',
      {
        command: 'finance.voucher.record',
        input: {
          type: 'bank_credit',
          date: TODAY,
          cashAccount: '1121',
          partyId: p,
          description: 'Thu tiền một phần theo VietQR',
          lines: [{ account: '131', amount: '2000000' }],
          bankLineId,
          matchedBy: { kind: 'suggested', reason: 'invoice', invoice: { series: 'C26TAA', number: '0000102' } },
        },
      },
      o.member,
    );
    const detail = await query<{ revision: number }>(o, 'kernel.inbox.get', { id: asked.proposalId });
    await execute(o, 'kernel.proposal.approve', { id: asked.proposalId, revision: detail.revision });

    // Remaining amountDue on docNew drops to 3,000,000 (while docOld stays 10,000,000), and dynamic VietQR updates accordingly.
    const qr2 = await query<PaymentReminderVietQr>(o, 'finance.payment_reminder.vietqr', { documentId: docNew }, o.viewer);
    expect(qr2.amountDue).toBe('3000000');
    expect(qr2.qrPayload).toBe(
      buildVietQrPayload({
        bin: '970436',
        accountNumber: '7766554433',
        amount: '3000000',
        memo: 'LDYC26TAA0000102',
      }),
    );
    const qrOld = await query<PaymentReminderVietQr>(o, 'finance.payment_reminder.vietqr', { documentId: docOld }, o.viewer);
    expect(qrOld.amountDue).toBe('10000000');

    // Draft exposes optional transferTag/wireTag per invoice without breaking existing fields.
    const draft = await query<PaymentReminderDraft>(o, 'finance.payment_reminder.draft', { partyId: p });
    const draftNew = draft.invoices.find((i) => i.id === docNew);
    expect(draftNew).toMatchObject({ amountDue: '3000000', transferTag: 'LDY C26TAA-0000102', wireTag: 'LDYC26TAA0000102' });
  });

  it('attributes bank receipts carrying both legacy LN reminder memo and LDY tag to the named invoice', async () => {
    const o = await org();
    const p = await customer(o, 'Công ty Song Song', 'ss@songsong.test');
    await sale(o, p, 'C26TAA', '0000201', dated(40), '8000000');
    const docNew = await sale(o, p, 'C26TAA', '0000202', dated(10), '4000000');
    await admin((c) =>
      c.query(`INSERT INTO ludy_finance.bank_account_number (org_id, legal_entity_id, bank_account, account_number, bank_code) VALUES ($1, $2, '1121', '8877665544', 'VCB')`, [
        o.orgId,
        o.entity,
      ]),
    );
    const d = await query<PaymentReminderDraft>(o, 'finance.payment_reminder.draft', { partyId: p });
    await execute<PaymentReminderSent>(
      o,
      'finance.payment_reminder.send',
      {
        partyId: p,
        level: d.level,
        total: d.total,
        invoiceKey: d.invoiceKey,
        subject: d.words.subject,
        greeting: d.words.greeting,
        lead: d.words.lead,
        closing: d.words.closing,
        payToId: d.payTo[0]?.id ?? null,
      },
      o.member,
    );

    // Bank line contains both legacy LN reminder memo and LDY invoice tag: matcher picks `reminder` (strongest),
    // and namedReceiptsByDocument still recognizes the LDY tag on the bank line so docNew is settled first.
    const { bankLineId, voucher } = await importAndMatchBankLine(o, 'LN-AND-LDY', `CT DEN ${d.memo} LDY C26TAA-0000202`, '4000000');
    expect(voucher.suggested).toMatchObject({ reason: 'reminder', party: { id: p } });
    const asked = await execute<{ proposalId: string }>(
      o,
      'kernel.proposal.request',
      {
        command: 'finance.voucher.record',
        input: {
          type: 'bank_credit',
          date: TODAY,
          cashAccount: '1121',
          partyId: p,
          description: 'Thu tiền theo thư nhắc và VietQR',
          lines: [{ account: '131', amount: '4000000' }],
          bankLineId,
          matchedBy: { kind: 'suggested', reason: 'reminder' },
        },
      },
      o.member,
    );
    const detail = await query<{ revision: number }>(o, 'kernel.inbox.get', { id: asked.proposalId });
    await execute(o, 'kernel.proposal.approve', { id: asked.proposalId, revision: detail.revision });

    // docNew is now fully paid (amountDue = 0, qrPayload = null); only docOld remains open.
    const qrNew = await query<PaymentReminderVietQr>(o, 'finance.payment_reminder.vietqr', { documentId: docNew });
    expect(qrNew.amountDue).toBe('0');
    expect(qrNew.qrPayload).toBeNull();
    const afterDraft = await query<PaymentReminderDraft>(o, 'finance.payment_reminder.draft', { partyId: p });
    expect(afterDraft.invoices.map((i) => [i.number, i.amountDue])).toEqual([['0000201', '8000000']]);
  });
});
