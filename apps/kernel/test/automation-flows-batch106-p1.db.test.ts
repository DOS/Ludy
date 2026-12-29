// SPDX-License-Identifier: AGPL-3.0-only
// Product-flow DB regression tests for Batch 106 overdue invoice balance & currency alignment (#13631):
//   - P1 #5: Multi-invoice overdue candidate returns oldest.amountDue (not customer total or full invoice total)
//   - P1 #6: Foreign-currency sales invoice aligns invoice.currency with book currency (VND) matching numeric amount
// Security invariants (P1 #1-#4) live in apps/kernel/test/invariant/automation-flows-batch106-security.db.test.ts.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type FlowDispatchResult,
} from '@ludy/kernel';
import type { FlowView } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { messengerCommands, messengerQueries } from '@ludy/mod-messenger';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Batch 106 overdue invoice amountDue & book-currency alignment (#13631)', () => {
  const dbName = `ludy_test_batch106_p1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let owner = '';
  let orgId = '';
  let defaultEntityId = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const SYSTEM_FLOW = { type: 'system' as const, component: 'kernel.flows' };

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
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
    await setRolePasswords(adminUrl, {
      ludy_app: 'test-app-pw',
      ludy_worker: 'test-worker-pw',
    });

    const login = (user: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = user;
      url.password = password;
      return url.toString();
    };

    const buildRuntime = (url: string) => {
      const pool = createPool({ connectionString: url, max: 4 });
      pools.push(pool);
      const db = createDb(pool);
      const rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
        commands: [
          ...kernelCommands,
          ...crmCommands,
          ...financeCommands,
          ...messengerCommands,
          ...projectsCommands,
          ...signCommands,
        ],
        queries: [
          ...kernelQueries({ inboundDomain: null }),
          ...crmQueries,
          ...financeQueries,
          ...messengerQueries,
          ...projectsQueries,
          ...signQueries,
        ],
      });
      return { rt, db };
    };

    const appBuilt = buildRuntime(login('ludy_app', 'test-app-pw'));
    const workerBuilt = buildRuntime(login('ludy_worker', 'test-worker-pw'));
    app = appBuilt.rt;
    worker = workerBuilt.rt;

    owner = await upsertIdentity(appBuilt.db, {
      issuer: 'batch106-p1-test',
      subject: randomUUID(),
      email: 'owner@batch106.test',
      name: 'Owner',
    });

    ({ orgId } = await createOrg(app, asUser(owner), 'Batch 106 Overdue Org'));

    await admin(async (c) => {
      defaultEntityId = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgId],
        )
      ).rows[0]!.id;
    });
  }, 120_000);

  afterAll(async () => {
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('P1 #5 & #6: pairs oldest invoice amountDue on multi-invoice customers and aligns foreign invoice currency with book currency', async () => {
    const multiCustId = randomUUID();
    const oldInvId = randomUUID();
    const newInvId = randomUUID();
    const fxCustId = randomUUID();
    const fxInvId = randomUUID();

    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        // Multi-invoice customer: oldest invoice = 1,000,000 VND with 400,000 paid -> 600,000 due;
        // newer invoice = 2,000,000 VND unpaid -> customer total due = 2,600,000 VND.
        await c.query(
          `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email)
           VALUES
             ($1, $2, 'organization', 'Multi Invoice Customer', 'multi@example.test'),
             ($1, $3, 'organization', 'FX USD Customer', 'fx@example.test')`,
          [orgId, multiCustId, fxCustId],
        );
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (
             org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency,
             subtotal, vat_amount, total, direction, legal_entity_id
           ) VALUES
             ($1, $2, $4, 'C25TAA', 'INV-MULTI-OLD', '2025-01-01', 'VND', '1000000', '0', '1000000', 'sale', $5),
             ($1, $3, $4, 'C25TAA', 'INV-MULTI-NEW', '2025-02-01', 'VND', '2000000', '0', '2000000', 'sale', $5)`,
          [orgId, oldInvId, newInvId, multiCustId, defaultEntityId],
        );
        const eOld = randomUUID();
        const eNew = randomUUID();
        const ePay = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (
             org_id, id, entry_date, description, source_type, source_id, legal_entity_id
           ) VALUES
             ($1, $2, '2025-01-01', 'Old sale', 'finance.purchase_document', $5, $7),
             ($1, $3, '2025-02-01', 'New sale', 'finance.purchase_document', $6, $7),
             ($1, $4, '2025-01-10', 'Partial payment', 'finance.journal_voucher', $4, $7)`,
          [orgId, eOld, eNew, ePay, oldInvId, newInvId, defaultEntityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (
             org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id
           ) VALUES
             ($1, $2, 1, '131', '1000000', '0', $5, $6),
             ($1, $2, 2, '511', '0', '1000000', NULL, $6),
             ($1, $3, 1, '131', '2000000', '0', $5, $6),
             ($1, $3, 2, '511', '0', '2000000', NULL, $6),
             ($1, $4, 1, '112', '400000', '0', NULL, $6),
             ($1, $4, 2, '131', '0', '400000', $5, $6)`,
          [orgId, eOld, eNew, ePay, multiCustId, defaultEntityId],
        );

        // Foreign-currency USD invoice booked in VND (foreign_total = 1000 USD, rate = 25000, total = 25000000 VND).
        const eFx = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (
             org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency,
             exchange_rate, exchange_rate_source, foreign_subtotal, foreign_vat_amount, foreign_total,
             subtotal, vat_amount, total, direction, legal_entity_id
           ) VALUES (
             $1, $2, $3, 'C25TAA', 'INV-FX-USD', '2025-01-15', 'USD',
             '25000', 'invoice', '1000', '0', '1000',
             '25000000', '0', '25000000', 'sale', $4
           )`,
          [orgId, fxInvId, fxCustId, defaultEntityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (
             org_id, id, entry_date, description, source_type, source_id, legal_entity_id
           ) VALUES ($1, $2, '2025-01-15', 'FX USD sale', 'finance.purchase_document', $3, $4)`,
          [orgId, eFx, fxInvId, defaultEntityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (
             org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id
           ) VALUES
             ($1, $2, 1, '131', '25000000', '0', $3, $4),
             ($1, $2, 2, '511', '0', '25000000', NULL, $4)`,
          [orgId, eFx, fxCustId, defaultEntityId],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    // P1 #5: flowOverdueCandidates returns invoice-level oldest.amountDue ('600000') + customerTotalDue ('2600000').
    const candidates = await worker.execute<
      Array<{
        partyId: string;
        invoiceId: string;
        amountDue: string;
        customerTotalDue: string;
        currency: string;
      }>
    >(
      'finance.flow.overdue_candidates',
      { legalEntityId: defaultEntityId, minOverdueDays: 7, limit: 25 },
      { orgId, actor: SYSTEM_FLOW },
    );
    const multiHit = candidates.find((c) => c.partyId === multiCustId);
    expect(multiHit).toBeDefined();
    expect(multiHit!.invoiceId).toBe(oldInvId);
    expect(multiHit!.amountDue).toBe('600000');
    expect(multiHit!.customerTotalDue).toBe('2600000');
    expect(multiHit!.currency).toBe('VND');

    const fxHit = candidates.find((c) => c.partyId === fxCustId);
    expect(fxHit).toBeDefined();
    expect(fxHit!.invoiceId).toBe(fxInvId);
    expect(fxHit!.amountDue).toBe('25000000');
    expect(fxHit!.currency).toBe('VND');

    const checkFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Verify overdue amount & currency snapshot',
        triggerType: 'schedule',
        triggerEvent: 'finance.invoice.overdue',
        steps: [
          {
            id: 'record_vals',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: {
              title: 'SNAP {{trigger.invoice.id}} {{trigger.invoice.amountDue}} {{trigger.invoice.currency}}',
            },
          },
        ],
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute('kernel.flow.enable', { flowId: checkFlow.id }, { orgId, actor: asUser(owner) });

    // Multi-invoice dispatch preserves oldest invoice's remaining amountDue ('600000'), not '1000000' or '2600000'.
    const multiRun = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: checkFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.invoice.overdue',
        rawPayload: {
          invoiceId: oldInvId,
          partyId: multiCustId,
          amountDue: multiHit!.amountDue,
          customerTotalDue: multiHit!.customerTotalDue,
          currency: multiHit!.currency,
          legalEntityId: defaultEntityId,
        },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(multiRun.status).toBe('succeeded');

    // P1 #6: FX USD invoice booked in VND hydrates invoice.currency as 'VND' (both with and without rawPayload.amountDue).
    const fxRun = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: checkFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.invoice.overdue',
        rawPayload: {
          invoiceId: fxInvId,
          partyId: fxCustId,
          legalEntityId: defaultEntityId,
        },
      },
      { orgId, actor: SYSTEM_FLOW },
    );
    expect(fxRun.status).toBe('succeeded');

    await admin(async (c) => {
      const titles = (
        await c.query<{ title: string }>(
          `SELECT title FROM ludy_kernel.task WHERE org_id = $1 AND title LIKE 'SNAP %'`,
          [orgId],
        )
      ).rows.map((r) => r.title);
      expect(titles).toContain(`SNAP ${oldInvId} 600000 VND`);
      expect(titles.some((t) => new RegExp(`^SNAP ${fxInvId} 25000000(\\.0+)? VND$`).test(t))).toBe(true);
      expect(titles.some((t) => t.includes('USD'))).toBe(false);
    });
  });
});
