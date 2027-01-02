// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Ludy Flows schedule sweep audit volume (#14101):
//   - Two sweeps on an org with an enabled finance.payable.overdue flow and nothing due write
//     0 finance.flow.*, 0 hr.flow.*, 0 kernel.flow.schedule_candidates, and 0 kernel.flow.mark_swept audit rows.
//   - With one overdue payable due, exactly 1 run is enqueued, dispatched, and audited with 0 nested finance.flow.* rows.
//   - Fair rotation (last_swept_at) uses one bounded kernel.flow.mark_swept command per org when rotating.
//   - Per-org concurrency cap skips advancing last_swept_at while saturated.
//   - Non-system actors are denied (403) on the new read-only system queries and kernel.flow.mark_swept.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { FLOW_LIMITS, addCalendarDays, type FlowView } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import {
  runAutomationFlowJob,
  sweepAutomationFlowSchedules,
  type AutomationFlowRunJob,
} from '../src/automation-flows-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Flows schedule sweep audit reduction (#14101)', () => {
  const dbName = `ludy_test_flows_14101_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let workerDb: Db;
  let orgId = '';
  let owner = '';
  let entity1 = '';
  let entity2 = '';
  let todayIso = '';

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function auditCommandsSince(sinceIso: string): Promise<string[]> {
    return admin(async (c) => {
      const { rows } = await c.query<{ command: string }>(
        `SELECT command
         FROM ludy_kernel.audit_event
         WHERE org_id = $1 AND occurred_at >= $2::timestamptz
         ORDER BY occurred_at ASC, id ASC`,
        [orgId, sinceIso],
      );
      return rows.map((r) => r.command);
    });
  }

  async function dbNowIso(): Promise<string> {
    return admin(async (c) => {
      const { rows } = await c.query<{ now: string }>(`SELECT pg_catalog.now()::text AS now`);
      return rows[0]!.now;
    });
  }

  let supplierSeq = 1;

  async function seedPayableInvoice(legalEntityId: string, dueDate: string, total: string): Promise<void> {
    const docId = randomUUID();
    const partyId = randomUUID();
    const fileId = randomUUID();
    const entryId = randomUUID();
    const seq = supplierSeq;
    supplierSeq += 1;
    const taxCode = `010${String(seq).padStart(7, '0')}`;
    const invoiceDate = addCalendarDays(dueDate, -15);
    const sha256 = createHash('sha256').update(`${docId}:po.pdf`).digest('hex');
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, name, kind, tax_code)
         VALUES ($1, $2, $3, 'organization', $4)`,
        [orgId, partyId, `Test Supplier Co ${seq}`, taxCode],
      );
      await c.query(
        `INSERT INTO ludy_kernel.file (
           org_id, id, sha256, storage_key, filename, content_type, size_bytes, source, created_by
         ) VALUES ($1, $2, $3, $4, 'purchase.pdf', 'application/pdf', 256, 'upload', $5)`,
        [orgId, fileId, sha256, `org/${orgId}/${sha256}`, owner],
      );
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (
           org_id, id, legal_entity_id, direction, party_id, invoice_number,
           invoice_date, due_date, currency, subtotal, vat_amount, total, source_file_id, created_by
         ) VALUES (
           $1, $2, $3, 'purchase', $4, $5,
           $6::date, $7::date, 'VND', $8::numeric, 0, $8::numeric, $9, $10
         )`,
        [orgId, docId, legalEntityId, partyId, `PO-${docId.slice(0, 8)}`, invoiceDate, dueDate, total, fileId, owner],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (
           org_id, id, entry_date, description, source_type, source_id, legal_entity_id
         ) VALUES ($1, $2, $3::date, 'Supplier purchase invoice', 'finance.purchase_document', $4, $5)`,
        [orgId, entryId, invoiceDate, docId, legalEntityId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (
           org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id
         ) VALUES
           ($1, $2, 1, '6422', $3::numeric, 0, NULL, $4),
           ($1, $2, 2, '331', 0, $3::numeric, $5, $4)`,
        [orgId, entryId, total, legalEntityId, partyId],
      );
      await c.query('COMMIT');
    });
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
        commands: [...kernelCommands, ...financeCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
      });
      return { rt, db };
    };

    const appBuilt = buildRuntime(login('ludy_app', 'test-app-pw'));
    const workerBuilt = buildRuntime(login('ludy_worker', 'test-worker-pw'));
    app = appBuilt.rt;
    worker = workerBuilt.rt;
    workerDb = workerBuilt.db;

    owner = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-14101-test',
      subject: randomUUID(),
      email: 'owner@flows-14101.test',
      name: 'Owner',
    });
    orgId = (await createOrg(app, asUser(owner), 'Flows Sweep Audit Org')).orgId;

    await admin(async (c) => {
      const vnNow = await c.query<{ today: string }>(
        `SELECT pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS today`,
      );
      todayIso = vnNow.rows[0]!.today;
      entity1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgId],
        )
      ).rows[0]!.id;
      entity2 = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Chi nhánh 2', 'branch', $3)`,
        [orgId, entity2, owner],
      );
    });
  });

  afterAll(async () => {
    for (const p of pools) await p.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('writes zero audit rows on empty sweeps, audits one dispatch when due, rotates with one mark_swept, and respects concurrency cap', async () => {
    const flow1 = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'payable_overdue_review', enable: true, legalEntityId: entity1 },
      { orgId, actor: asUser(owner) },
    );
    expect(flow1.status).toBe('enabled');

    // Non-system actors cannot call the system-only read queries or mark_swept.
    await expect(
      app.query(
        'kernel.flow.schedule_candidates_eval',
        { flowId: flow1.id, limit: 5 },
        { orgId, actor: asUser(owner) },
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      app.execute(
        'kernel.flow.mark_swept',
        { flowIds: [flow1.id] },
        { orgId, actor: asUser(owner) },
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      app.query(
        'finance.flow.overdue_payable_candidates_eval',
        { legalEntityId: entity1, limit: 5 },
        { orgId, actor: asUser(owner) },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // 1. Two sweeps with nothing due must write zero finance.flow.*, hr.flow.*,
    //    kernel.flow.schedule_candidates, and kernel.flow.mark_swept audit rows.
    const t0 = await dbNowIso();
    for (let i = 0; i < 2; i += 1) {
      const enqueued: AutomationFlowRunJob[] = [];
      const sweep = await sweepAutomationFlowSchedules(
        {
          workerDb,
          runtime: worker,
          enqueueRun: async (job) => {
            enqueued.push(job);
          },
        },
        { maxFlows: 100, concurrency: 2, timeBudgetMs: 10_000 },
      );
      expect(sweep.flowsChecked).toBe(1);
      expect(sweep.candidatesEnqueued).toBe(0);
      expect(sweep.failures).toBe(0);
      expect(enqueued).toHaveLength(0);
    }
    const emptyAudit = await auditCommandsSince(t0);
    expect(emptyAudit.filter((c) => c.startsWith('finance.flow.'))).toEqual([]);
    expect(emptyAudit.filter((c) => c.startsWith('hr.flow.'))).toEqual([]);
    expect(emptyAudit).not.toContain('kernel.flow.schedule_candidates');
    expect(emptyAudit).not.toContain('kernel.flow.mark_swept');

    // 2. Seed one overdue payable -> exactly 1 candidate enqueued, dispatched, and audited
    //    with zero nested finance.flow.* or kernel.flow.schedule_candidates audit rows.
    await seedPayableInvoice(entity1, addCalendarDays(todayIso, -10), '12000000');
    const t1 = await dbNowIso();
    const enqueuedDue: AutomationFlowRunJob[] = [];
    const dueSweep = await sweepAutomationFlowSchedules(
      {
        workerDb,
        runtime: worker,
        enqueueRun: async (job) => {
          enqueuedDue.push(job);
        },
      },
      { maxFlows: 100, concurrency: 2, timeBudgetMs: 10_000 },
    );
    expect(dueSweep.candidatesEnqueued).toBe(1);
    expect(dueSweep.failures).toBe(0);
    expect(enqueuedDue).toHaveLength(1);

    const dispatched = await runAutomationFlowJob({ runtime: worker }, enqueuedDue[0]!);
    expect(dispatched.status).toBe('waiting_ai');
    expect(dispatched.runId).toBeTruthy();
    expect(dispatched.deduplicated).toBe(false);

    const dueAudit = await auditCommandsSince(t1);
    expect(dueAudit.filter((c) => c === 'kernel.flow.dispatch')).toHaveLength(1);
    expect(dueAudit.filter((c) => c.startsWith('finance.flow.'))).toEqual([]);
    expect(dueAudit).not.toContain('kernel.flow.schedule_candidates');

    // 3. Fair rotation with maxFlows == enabled flow count stamps both flows in ONE mark_swept row.
    //    Use kernel.flow.create because install_template enforces one instance per templateKey per org.
    const flow2 = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Payable Review Entity 2',
        triggerType: 'schedule',
        triggerEvent: 'finance.payable.overdue',
        triggerConfig: flow1.triggerConfig,
        conditions: flow1.conditions,
        legalEntityId: entity2,
        steps: flow1.steps,
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: flow2.id },
      { orgId, actor: asUser(owner) },
    );
    const t2 = await dbNowIso();
    const rotSweep = await sweepAutomationFlowSchedules(
      {
        workerDb,
        runtime: worker,
        enqueueRun: async () => {},
      },
      { maxFlows: 2, concurrency: 2, timeBudgetMs: 10_000 },
    );
    expect(rotSweep.flowsChecked).toBe(2);
    expect(rotSweep.failures).toBe(0);

    const rotAudit = await auditCommandsSince(t2);
    expect(rotAudit.filter((c) => c === 'kernel.flow.mark_swept')).toHaveLength(1);
    expect(rotAudit.filter((c) => c.startsWith('finance.flow.'))).toEqual([]);
    expect(rotAudit).not.toContain('kernel.flow.schedule_candidates');

    const stampedAfterRot = await admin(async (c) => {
      const { rows } = await c.query<{ id: string; last_swept_at: string | null }>(
        `SELECT id, last_swept_at::text
         FROM ludy_kernel.automation_flow
         WHERE org_id = $1 AND id = ANY($2::uuid[])`,
        [orgId, [flow1.id, flow2.id]],
      );
      return new Map(rows.map((r) => [r.id, r.last_swept_at]));
    });
    expect(stampedAfterRot.get(flow1.id)).toBeTruthy();
    expect(stampedAfterRot.get(flow2.id)).toBeTruthy();

    // 4. Per-org concurrency cap prevents advancing last_swept_at while saturated.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.automation_flow
         SET last_swept_at = NULL
         WHERE org_id = $1 AND id = ANY($2::uuid[])`,
        [orgId, [flow1.id, flow2.id]],
      );
      for (let i = 0; i < FLOW_LIMITS.MAX_CONCURRENT_ACTIVE_RUNS_PER_ORG; i += 1) {
        const ev = randomUUID();
        await c.query(
          `INSERT INTO ludy_kernel.automation_flow_run (
             org_id, id, flow_id, flow_version, trigger_event_id, trigger_event_type,
             idempotency_key, causation_root_event_id, recursion_depth, acting_user_id,
             status, lease_expires_at, started_at, updated_at
           ) VALUES (
             $1, $2, $3, 1, $4, 'finance.payable.overdue',
             $5, $4, 0, $6,
             'running', pg_catalog.now() + interval '10 minutes', pg_catalog.now(), pg_catalog.now()
           )`,
          [orgId, randomUUID(), flow1.id, ev, `cap-test:${i}:${randomUUID()}`, owner],
        );
      }
    });

    const t3 = await dbNowIso();
    const cappedEnqueued: AutomationFlowRunJob[] = [];
    const cappedSweep = await sweepAutomationFlowSchedules(
      {
        workerDb,
        runtime: worker,
        enqueueRun: async (job) => {
          cappedEnqueued.push(job);
        },
      },
      { maxFlows: 2, concurrency: 2, timeBudgetMs: 10_000 },
    );
    expect(cappedSweep.candidatesEnqueued).toBe(0);
    expect(cappedEnqueued).toHaveLength(0);

    const cappedAudit = await auditCommandsSince(t3);
    expect(cappedAudit.filter((c) => c === 'kernel.flow.mark_swept')).toHaveLength(0);
    const stampedAfterCap = await admin(async (c) => {
      const { rows } = await c.query<{ id: string; last_swept_at: string | null }>(
        `SELECT id, last_swept_at::text
         FROM ludy_kernel.automation_flow
         WHERE org_id = $1 AND id = ANY($2::uuid[])`,
        [orgId, [flow1.id, flow2.id]],
      );
      return rows;
    });
    expect(stampedAfterCap.every((r) => r.last_swept_at === null)).toBe(true);

    // 5. Same-org fair rotation when one flow fills the remaining org concurrency slots under default
    //    maxFlows (needsRotation === false): the checked flow must rotate behind the starved sibling.
    //    Seed a fresh overdue payable on entity2 (entity1 already has its bucket dispatched above),
    //    keep MAX_CONCURRENT_ACTIVE_RUNS_PER_ORG - 1 active runs so flow1 takes the single free slot,
    //    and ensure flow1 is ordered before flow2 initially.
    await seedPayableInvoice(entity1, addCalendarDays(todayIso, -45), '15000000');
    await seedPayableInvoice(entity2, addCalendarDays(todayIso, -10), '9000000');
    const [orderedFirst, orderedSecond] = [flow1.id, flow2.id].sort();
    await admin(async (c) => {
      // Finalize the step 2 waiting_ai run so it no longer consumes a live concurrency slot
      // while preserving its row/idempotency key for the already-dispatched bucket.
      await c.query(
        `UPDATE ludy_kernel.automation_flow_run
         SET status = 'succeeded', lease_expires_at = NULL, finished_at = pg_catalog.now()
         WHERE org_id = $1 AND id = $2`,
        [orgId, dispatched.runId],
      );
      await c.query(
        `DELETE FROM ludy_kernel.automation_flow_run
         WHERE org_id = $1 AND idempotency_key LIKE 'cap-test:%'`,
        [orgId],
      );
      await c.query(
        `UPDATE ludy_kernel.automation_flow
         SET last_swept_at = CASE WHEN id = $2::uuid THEN pg_catalog.now() - interval '2 hours' ELSE pg_catalog.now() - interval '1 hour' END
         WHERE org_id = $1 AND id = ANY($3::uuid[])`,
        [orgId, orderedFirst, [flow1.id, flow2.id]],
      );
      // Leave exactly 1 free slot so orderedFirst consumes it and orderedSecond hits remainingOrgCapacity === 0.
      for (let i = 0; i < FLOW_LIMITS.MAX_CONCURRENT_ACTIVE_RUNS_PER_ORG - 1; i += 1) {
        const ev = randomUUID();
        await c.query(
          `INSERT INTO ludy_kernel.automation_flow_run (
             org_id, id, flow_id, flow_version, trigger_event_id, trigger_event_type,
             idempotency_key, causation_root_event_id, recursion_depth, acting_user_id,
             status, lease_expires_at, started_at, updated_at
           ) VALUES (
             $1, $2, $3, 1, $4, 'finance.payable.overdue',
             $5, $4, 0, $6,
             'running', pg_catalog.now() + interval '10 minutes', pg_catalog.now(), pg_catalog.now()
           )`,
          [orgId, randomUUID(), flow1.id, ev, `rot-cap-test:${i}:${randomUUID()}`, owner],
        );
      }
    });

    const t4 = await dbNowIso();
    const rotCapEnqueued: AutomationFlowRunJob[] = [];
    const rotCapSweep = await sweepAutomationFlowSchedules(
      {
        workerDb,
        runtime: worker,
        enqueueRun: async (job) => {
          rotCapEnqueued.push(job);
        },
      },
      { maxFlows: 100, concurrency: 2, timeBudgetMs: 10_000 },
    );
    expect(rotCapSweep.flowsChecked).toBe(1);
    expect(rotCapSweep.candidatesEnqueued).toBe(1);
    expect(rotCapEnqueued[0]?.flowId).toBe(orderedFirst);

    const rotCapAudit = await auditCommandsSince(t4);
    expect(rotCapAudit.filter((c) => c === 'kernel.flow.mark_swept')).toHaveLength(1);

    const sweptAfterRotCap = await admin(async (c) => {
      const { rows } = await c.query<{ id: string; last_swept_at: Date }>(
        `SELECT id, last_swept_at
         FROM ludy_kernel.automation_flow
         WHERE org_id = $1 AND id = ANY($2::uuid[])`,
        [orgId, [flow1.id, flow2.id]],
      );
      return new Map(rows.map((r) => [r.id, r.last_swept_at.getTime()]));
    });
    expect(sweptAfterRotCap.get(orderedFirst!)!).toBeGreaterThan(
      sweptAfterRotCap.get(orderedSecond!)!,
    );

    // Once active slots free up, the previously starved sibling runs first on the next sweep.
    await admin(async (c) => {
      await c.query(
        `DELETE FROM ludy_kernel.automation_flow_run
         WHERE org_id = $1 AND idempotency_key LIKE 'rot-cap-test:%'`,
        [orgId],
      );
    });
    const nextEnqueued: AutomationFlowRunJob[] = [];
    const followUpSweep = await sweepAutomationFlowSchedules(
      {
        workerDb,
        runtime: worker,
        enqueueRun: async (job) => {
          nextEnqueued.push(job);
        },
      },
      { maxFlows: 100, concurrency: 2, timeBudgetMs: 10_000 },
    );
    expect(followUpSweep.candidatesEnqueued).toBe(2);
    expect(nextEnqueued[0]?.flowId).toBe(orderedSecond);
  });
});
