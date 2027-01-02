// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Ludy Flows Wave 46-1 (#14244):
//   - Scheduled trigger finance.depreciation.due and starter template depreciation_due_review
//   - Reuses evaluateDepreciationPreflight (and liveDepreciationLine) via read-only *_eval query
//   - Strictly returns non-PII aggregate counts and decimal.js totals (zero asset names, asset IDs, or supplier PII)
//   - Reversed depreciation lines still count as due via liveDepreciationLine
//   - Detects unposted_prior_month_gap and mid_month_disposal_proration anomalies
//   - Skips locked periods, empty orgs, fully posted entities, and info-only fully amortized assets
//   - Zero nested R0 audit_event writes from finance.flow.depreciation_due_candidates_eval
//   - Evaluates flow.conditions before burning monthly dedup keys (#14219 pattern)
//   - Applies excludeRunKeys before limit and deduplicates once per (legalEntityId, month)
//   - AI-off deterministic fallback creates R1 review task + link-only notice with ZERO auto-posted vouchers
//   - Strict LLM allowlist excludes legalEntityId, monetary totals, and asset PII from flowAiPreflight
//   - Multi-entity SQL pre-filter + keyset pagination finds active entities past #50
//   - Enforces tenant (LEGAL_ENTITY_NOT_ALLOWED) and legal-entity (blocked) isolation
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  evaluateMonthEndWindow,
  monthEndPeriodBounds,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type FlowAiPreflightResult,
  type FlowDispatchResult,
  type FlowScheduleCandidatesResult,
} from '@ludy/kernel';
import {
  FLOW_SCHEDULE_TRIGGER_EVENTS,
  type FlowDryRunResult,
  type FlowView,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  compactDepreciationRunKey,
  financeCommands,
  financeQueries,
  type FlowDepreciationDueCandidate,
} from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function shiftMonthYm(ym: string, delta: number): string {
  const [y, m] = ym.split('-').map(Number) as [number, number];
  const idx = y * 12 + (m - 1) + delta;
  return `${String(Math.floor(idx / 12)).padStart(4, '0')}-${String((idx % 12) + 1).padStart(2, '0')}`;
}

suite('Ludy Flows Wave 46-1 finance.depreciation.due (#14244)', () => {
  const dbName = `ludy_test_flows_w46_depr_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let orgA = '';
  let orgB = '';
  let orgMany = '';
  let ownerA = '';
  let ownerB = '';
  let ownerMany = '';
  let entityA1 = '';
  let entityA2 = '';
  let entityB1 = '';
  let todayIso = '';

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const asSystem = { type: 'system' as const, component: 'kernel.flows' };

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function seedAsset(opts: {
    orgId: string;
    legalEntityId: string;
    kind: 'fixed_asset' | 'prepaid_cost';
    name: string;
    cost: string;
    startMonth: string;
    months: number;
    endedMonth?: string | null;
    endReason?: string | null;
    endedBy?: string | null;
    broughtForwardAmount?: string;
    broughtForwardMonths?: number;
  }): Promise<string> {
    const id = randomUUID();
    const assetAccount = opts.kind === 'fixed_asset' ? '2111' : '242';
    const accumulatedAccount = opts.kind === 'fixed_asset' ? '2141' : null;
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.fixed_asset (
           org_id, id, kind, name, cost, asset_account, accumulated_account, expense_account,
           start_month, months, legal_entity_id, ended_month, end_reason, ended_by,
           brought_forward_amount, brought_forward_months
         ) VALUES (
           $1, $2, $3, $4, $5::numeric, $6, $7, '6422',
           $8::date, $9, $10, $11::date, $12, $13,
           $14::numeric, $15
         )`,
        [
          opts.orgId,
          id,
          opts.kind,
          opts.name,
          opts.cost,
          assetAccount,
          accumulatedAccount,
          `${opts.startMonth}-01`,
          opts.months,
          opts.legalEntityId,
          opts.endedMonth ? `${opts.endedMonth}-01` : null,
          opts.endReason ?? null,
          opts.endedBy ?? null,
          opts.broughtForwardAmount ?? '0',
          opts.broughtForwardMonths ?? 0,
        ],
      ),
    );
    return id;
  }

  async function seedLiveDeprLine(opts: {
    orgId: string;
    legalEntityId: string;
    assetId: string;
    month: string;
    amount: string;
    creditAccount: string;
  }): Promise<void> {
    const entryId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, $3::date, 'Depr posted live', 'finance.depreciation', $4, $5)`,
          [opts.orgId, entryId, `${opts.month}-01`, randomUUID(), opts.legalEntityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
           VALUES ($1, $2, 1, '6422', $3::numeric, 0, $4), ($1, $2, 2, $5, 0, $3::numeric, $4)`,
          [opts.orgId, entryId, opts.amount, opts.legalEntityId, opts.creditAccount],
        );
        await c.query(
          `INSERT INTO ludy_finance.depreciation_line (org_id, asset_id, month, amount, entry_id, legal_entity_id)
           VALUES ($1, $2, $3::date, $4::numeric, $5, $6)`,
          [opts.orgId, opts.assetId, `${opts.month}-01`, opts.amount, entryId, opts.legalEntityId],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
  }

  async function seedReversedDeprLine(opts: {
    orgId: string;
    legalEntityId: string;
    assetId: string;
    month: string;
    amount: string;
    creditAccount: string;
  }): Promise<void> {
    const entryId = randomUUID();
    const reversalId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, $3::date, 'Depr posted then reversed', 'finance.depreciation', $4, $5)`,
          [opts.orgId, entryId, `${opts.month}-01`, randomUUID(), opts.legalEntityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
           VALUES ($1, $2, 1, '6422', $3::numeric, 0, $4), ($1, $2, 2, $5, 0, $3::numeric, $4)`,
          [opts.orgId, entryId, opts.amount, opts.legalEntityId, opts.creditAccount],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id, reverses_entry_id)
           VALUES ($1, $2, $3::date, 'Depr reversal', 'finance.journal_voucher', $4, $5, $6)`,
          [opts.orgId, reversalId, `${opts.month}-01`, randomUUID(), opts.legalEntityId, entryId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
           VALUES ($1, $2, 1, '6422', 0, $3::numeric, $4), ($1, $2, 2, $5, $3::numeric, 0, $4)`,
          [opts.orgId, reversalId, opts.amount, opts.legalEntityId, opts.creditAccount],
        );
        await c.query(
          `INSERT INTO ludy_finance.depreciation_line (org_id, asset_id, month, amount, entry_id, legal_entity_id)
           VALUES ($1, $2, $3::date, $4::numeric, $5, $6)`,
          [opts.orgId, opts.assetId, `${opts.month}-01`, opts.amount, entryId, opts.legalEntityId],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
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

    ownerA = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w46-depr-test',
      subject: randomUUID(),
      email: 'owner-a@flows-w46.test',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w46-depr-test',
      subject: randomUUID(),
      email: 'owner-b@flows-w46.test',
      name: 'Owner B',
    });
    ownerMany = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w46-depr-test',
      subject: randomUUID(),
      email: 'owner-many@flows-w46.test',
      name: 'Owner Many',
    });

    orgA = (await createOrg(app, asUser(ownerA), 'Depreciation Flow Org A')).orgId;
    orgB = (await createOrg(app, asUser(ownerB), 'Depreciation Flow Org B')).orgId;
    orgMany = (await createOrg(app, asUser(ownerMany), 'Depreciation Many Entities Org')).orgId;

    await admin(async (c) => {
      const vnNow = await c.query<{ today: string }>(
        `SELECT pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS today`,
      );
      todayIso = vnNow.rows[0]!.today;

      entityA1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgA],
        )
      ).rows[0]!.id;
      entityA2 = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Chi nhánh A2', 'branch', $3)`,
        [orgA, entityA2, ownerA],
      );
      entityB1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgB],
        )
      ).rows[0]!.id;
    });
  });

  afterAll(async () => {
    for (const p of pools) await p.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('installs depreciation_due_review, detects due/reversed/anomalous lines, scrubs PII/totals, skips locked periods, enforces isolation, and writes zero nested audits', async () => {
    expect(FLOW_SCHEDULE_TRIGGER_EVENTS).toContain('finance.depreciation.due');

    const installed = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'depreciation_due_review', enable: false, legalEntityId: entityA1 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(installed.triggerEvent).toBe('finance.depreciation.due');
    expect(installed.status).toBe('draft');

    const targetWindow = evaluateMonthEndWindow(todayIso, { leadDays: 15, graceDaysAfter: 15 })[0]!;
    const targetMonth = targetWindow.period;
    const prevMonth = shiftMonthYm(targetMonth, -1);
    const singleWindowCfg =
      targetWindow.monthEndDate >= todayIso
        ? { leadDays: 15, graceDaysAfter: 0 }
        : { leadDays: 0, graceDaysAfter: 15 };

    await app.execute(
      'kernel.flow.update',
      { flowId: installed.id, triggerConfig: singleWindowCfg },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const flow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: installed.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );

    // 1. Seed fixed asset starting prevMonth with no prior line -> due + unposted_prior_month_gap (1,000,000/mo).
    const faId = await seedAsset({
      orgId: orgA,
      legalEntityId: entityA1,
      kind: 'fixed_asset',
      name: 'Secret CEO Server Rack',
      cost: '12000000',
      startMonth: prevMonth,
      months: 12,
    });

    // 2. Seed prepaid cost with reversed depreciation line for targetMonth -> still due via liveDepreciationLine (500,000/mo).
    const prepaidId = await seedAsset({
      orgId: orgA,
      legalEntityId: entityA1,
      kind: 'prepaid_cost',
      name: 'Secret Annual Insurance CCDC',
      cost: '6000000',
      startMonth: targetMonth,
      months: 12,
    });
    await seedReversedDeprLine({
      orgId: orgA,
      legalEntityId: entityA1,
      assetId: prepaidId,
      month: targetMonth,
      amount: '500000',
      creditAccount: '242',
    });

    // 3. Seed entityA2 asset (must stay isolated from entityA1 flow) and an info-only fully amortized asset on orgB.
    const a2AssetId = await seedAsset({
      orgId: orgA,
      legalEntityId: entityA2,
      kind: 'fixed_asset',
      name: 'Secret Branch A2 Car',
      cost: '24000000',
      startMonth: targetMonth,
      months: 24,
    });
    await seedAsset({
      orgId: orgB,
      legalEntityId: entityB1,
      kind: 'fixed_asset',
      name: 'Fully Amortized Info Only',
      cost: '12000000',
      startMonth: prevMonth,
      months: 12,
      broughtForwardAmount: '12000000',
      broughtForwardMonths: 12,
    });

    // Info-only fully amortized asset alone must NOT emit a review candidate.
    const orgBEval = await worker.query<FlowDepreciationDueCandidate[]>(
      'finance.flow.depreciation_due_candidates_eval',
      { legalEntityId: entityB1, month: targetMonth, limit: 10 },
      { orgId: orgB, actor: asSystem },
    );
    expect(orgBEval).toEqual([]);

    // Fully posted entity (live unreversed depreciation line for targetMonth) must NOT emit a candidate.
    const postedOrg = (await createOrg(app, asUser(ownerB), 'Depr Fully Posted Org')).orgId;
    const postedEntity = await admin(async (c) =>
      (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [postedOrg])).rows[0]!.id,
    );
    const postedAssetId = await seedAsset({
      orgId: postedOrg,
      legalEntityId: postedEntity,
      kind: 'fixed_asset',
      name: 'Fully Posted Current Asset',
      cost: '12000000',
      startMonth: targetMonth,
      months: 12,
    });
    await seedLiveDeprLine({
      orgId: postedOrg,
      legalEntityId: postedEntity,
      assetId: postedAssetId,
      month: targetMonth,
      amount: '1000000',
      creditAccount: '2141',
    });
    const postedEval = await worker.query<FlowDepreciationDueCandidate[]>(
      'finance.flow.depreciation_due_candidates_eval',
      { legalEntityId: postedEntity, month: targetMonth, limit: 10 },
      { orgId: postedOrg, actor: asSystem },
    );
    expect(postedEval).toEqual([]);

    // Mid-month disposal warning (endedMonth = targetMonth) triggers review even when targetMonth line is already posted.
    const disposalOrg = (await createOrg(app, asUser(ownerB), 'Depr Mid-Month Disposal Org')).orgId;
    const disposalEntity = await admin(async (c) =>
      (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [disposalOrg])).rows[0]!.id,
    );
    const disposalAssetId = await seedAsset({
      orgId: disposalOrg,
      legalEntityId: disposalEntity,
      kind: 'fixed_asset',
      name: 'Disposed Mid-Month Asset',
      cost: '12000000',
      startMonth: targetMonth,
      months: 12,
      endedMonth: targetMonth,
      endReason: 'Mid-month disposal test',
      endedBy: ownerB,
    });
    await seedLiveDeprLine({
      orgId: disposalOrg,
      legalEntityId: disposalEntity,
      assetId: disposalAssetId,
      month: targetMonth,
      amount: '1000000',
      creditAccount: '2141',
    });
    const disposalEval = await worker.query<FlowDepreciationDueCandidate[]>(
      'finance.flow.depreciation_due_candidates_eval',
      { legalEntityId: disposalEntity, month: targetMonth, limit: 10 },
      { orgId: disposalOrg, actor: asSystem },
    );
    expect(disposalEval).toHaveLength(1);
    expect(disposalEval[0]).toMatchObject({
      dueCount: 0,
      postedCount: 1,
      warningAnomalyCount: 1,
      blockingAnomalyCount: 0,
      hasAnomalies: true,
      needsReview: true,
    });

    // 4. Mid-month / non-window suppression check (when today is not month-end day).
    if (todayIso !== targetWindow.monthEndDate) {
      await app.execute(
        'kernel.flow.update',
        { flowId: flow.id, triggerConfig: { leadDays: 0, graceDaysAfter: 0 } },
        { orgId: orgA, actor: asUser(ownerA) },
      );
      const midMonthSweep = await worker.execute<FlowScheduleCandidatesResult>(
        'kernel.flow.schedule_candidates',
        { flowId: flow.id, limit: 10 },
        { orgId: orgA, actor: asSystem },
      );
      expect(midMonthSweep.candidates).toEqual([]);
      await app.execute(
        'kernel.flow.update',
        { flowId: flow.id, triggerConfig: singleWindowCfg },
        { orgId: orgA, actor: asUser(ownerA) },
      );
    }

    const auditCountBefore = await admin(async (c) =>
      (await c.query<{ cnt: number }>('SELECT count(*)::int AS cnt FROM ludy_kernel.audit_event WHERE org_id = $1', [orgA])).rows[0]!.cnt,
    );
    const journalCountBefore = await admin(async (c) =>
      (await c.query<{ cnt: number }>('SELECT count(*)::int AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1', [orgA])).rows[0]!.cnt,
    );

    // 5. Read-only *_eval query writes ZERO nested audit_event rows and scrubs all asset PII.
    const evalRows = await worker.query<FlowDepreciationDueCandidate[]>(
      'finance.flow.depreciation_due_candidates_eval',
      { legalEntityId: entityA1, month: targetMonth, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    const auditCountAfterEval = await admin(async (c) =>
      (await c.query<{ cnt: number }>('SELECT count(*)::int AS cnt FROM ludy_kernel.audit_event WHERE org_id = $1', [orgA])).rows[0]!.cnt,
    );
    expect(auditCountAfterEval).toBe(auditCountBefore);

    expect(evalRows).toHaveLength(1);
    expect(evalRows[0]).toMatchObject({
      legalEntityId: entityA1,
      hasData: true,
      status: 'active',
      month: targetMonth,
      reportingDate: targetWindow.monthEndDate,
      currency: 'VND',
      periodLocked: false,
      canPrepareProposal: true,
      dueCount: 2,
      fixedAssetDueCount: 1,
      prepaidDueCount: 1,
      warningAnomalyCount: 1,
      blockingAnomalyCount: 0,
      dueMonthlyCharge: '1500000',
      fixedDueMonthlyCharge: '1000000',
      prepaidDueMonthlyCharge: '500000',
      hasAnomalies: true,
      needsReview: true,
      truncated: false,
    });

    const evalSerialized = JSON.stringify(evalRows);
    for (const secret of [
      'Secret CEO Server Rack',
      'Secret Annual Insurance CCDC',
      'Secret Branch A2 Car',
      faId,
      prepaidId,
      a2AssetId,
    ]) {
      expect(evalSerialized).not.toContain(secret);
    }

    // 6. excludeRunKeys applies before limit.
    const excluded = await worker.query<FlowDepreciationDueCandidate[]>(
      'finance.flow.depreciation_due_candidates_eval',
      {
        legalEntityId: entityA1,
        month: targetMonth,
        limit: 1,
        excludeRunKeys: [compactDepreciationRunKey(entityA1, targetMonth)],
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(excluded).toEqual([]);

    // 7. Cross-org lookup rejected with LEGAL_ENTITY_NOT_ALLOWED.
    await expect(
      worker.query<FlowDepreciationDueCandidate[]>(
        'finance.flow.depreciation_due_candidates_eval',
        { legalEntityId: entityB1, limit: 10 },
        { orgId: orgA, actor: asSystem },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED' });

    // 8. Cross-entity dispatch against entityA1 flow is blocked.
    const crossEntityDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.depreciation.due',
        rawPayload: { legalEntityId: entityA2, month: targetMonth },
        idempotencyKey: `sched:${flow.id}:depr:cross-entity-test`,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(crossEntityDispatch.status).toBe('blocked');

    // 9. Locked period is skipped.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.period_lock (org_id, legal_entity_id, locked_from, locked_through)
         VALUES ($1, $2, $3::date, $4::date)
         ON CONFLICT (org_id, legal_entity_id) DO UPDATE SET locked_from = EXCLUDED.locked_from, locked_through = EXCLUDED.locked_through`,
        [orgA, entityA1, `${prevMonth}-01`, targetWindow.monthEndDate],
      ),
    );
    const lockedEval = await worker.query<FlowDepreciationDueCandidate[]>(
      'finance.flow.depreciation_due_candidates_eval',
      { legalEntityId: entityA1, month: targetMonth, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(lockedEval).toEqual([]);
    await admin((c) =>
      c.query('DELETE FROM ludy_finance.period_lock WHERE org_id = $1 AND legal_entity_id = $2', [orgA, entityA1]),
    );

    // 10. Scheduled sweep + AI-off deterministic fallback dispatch creates R1 review task + link-only notice
    //     with zero asset PII and zero auto-posted journal entries.
    const sweep1 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep1.candidates).toHaveLength(1);
    const cand = sweep1.candidates[0]!;
    expect(cand.idempotencyKey.length).toBeLessThanOrEqual(160);
    expect(cand.rawPayload).toEqual({ legalEntityId: entityA1, month: targetMonth });

    const deferred = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: cand.triggerEventId,
        triggerEventType: 'finance.depreciation.due',
        rawPayload: {
          ...cand.rawPayload,
          assetName: 'SPOOFED_ASSET',
          dueMonthlyCharge: '1',
        },
        idempotencyKey: cand.idempotencyKey,
        deferAiSteps: true,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(deferred.status).toBe('waiting_ai');
    expect(deferred.runId).toBeTruthy();

    // Strict LLM allowlist excludes legalEntityId, monetary totals, and asset PII.
    const preflight = await worker.execute<FlowAiPreflightResult>(
      'kernel.flow.ai_preflight',
      {
        runId: deferred.runId!,
        stepIndex: 0,
        rawPayload: {
          ...cand.rawPayload,
          assetName: 'PREFLIGHT_SPOOF',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(preflight.proceed).toBe(true);
    if (preflight.proceed && preflight.request.kind === 'ai.summarize') {
      const reqSerialized = JSON.stringify({
        sourceText: preflight.request.sourceText,
        facts: preflight.request.facts,
      });
      for (const secret of [
        entityA1,
        'legalEntityId',
        'Secret CEO Server Rack',
        'Secret Annual Insurance CCDC',
        'SPOOFED_ASSET',
        'PREFLIGHT_SPOOF',
        faId,
        prepaidId,
        '1500000',
        '1000000',
        '500000',
        'dueMonthlyCharge',
        'fixedDueMonthlyCharge',
        'prepaidDueMonthlyCharge',
        'closingNbv',
      ]) {
        expect(reqSerialized).not.toContain(secret);
      }
      expect((preflight.request.fallbackText ?? '').length).toBeGreaterThan(0);
      expect((preflight.request.fallbackText ?? '').length).toBeLessThanOrEqual(600);
    }

    // Deduplication: repeat sweep on entityA1 yields 0 candidates (deferred waiting_ai run holds the monthly key).
    const sweepRepeat = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweepRepeat.candidates).toEqual([]);

    // Archive entityA1's copy before installing the template again for entityA2 (one active copy per org).
    await app.execute(
      'kernel.flow.archive',
      { flowId: flow.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );

    // Complete with deterministic fallback directly on a fresh entityA2 flow.
    const installedA2 = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'depreciation_due_review', enable: false, legalEntityId: entityA2 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    await app.execute(
      'kernel.flow.update',
      { flowId: installedA2.id, triggerConfig: singleWindowCfg },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const flowA2 = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: installedA2.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const sweepA2 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flowA2.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweepA2.candidates).toHaveLength(1);
    const runA2 = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flowA2.id,
        triggerEventId: sweepA2.candidates[0]!.triggerEventId,
        triggerEventType: 'finance.depreciation.due',
        rawPayload: { ...sweepA2.candidates[0]!.rawPayload, assetName: 'SPOOFED_A2' },
        idempotencyKey: sweepA2.candidates[0]!.idempotencyKey,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(runA2.status).toBe('succeeded');

    await admin(async (c) => {
      const tasks = await c.query<{ title: string; description: string | null }>(
        `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 AND legal_entity_id = $2`,
        [orgA, entityA2],
      );
      expect(tasks.rows).toHaveLength(1);
      const text = `${tasks.rows[0]!.title}\n${tasks.rows[0]!.description ?? ''}`;
      expect(text).toContain(targetMonth);
      expect(text).toContain('Không tự động ghi sổ');
      expect(text).toContain('1000000');
      expect(text).not.toContain('Secret Branch A2 Car');
      expect(text).not.toContain('SPOOFED_A2');
      expect(text).not.toContain(a2AssetId);

      const journalCountAfter = (
        await c.query<{ cnt: number }>('SELECT count(*)::int AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1', [orgA])
      ).rows[0]!.cnt;
      expect(journalCountAfter).toBe(journalCountBefore);
    });
  });

  it('evaluates flow.conditions before burning monthly dedup keys and paginates past >50 legal entities', async () => {
    const condOrg = (await createOrg(app, asUser(ownerA), 'Depr Conditions Org')).orgId;
    const condEntity = await admin(async (c) =>
      (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [condOrg])).rows[0]!.id,
    );
    const targetWindow = evaluateMonthEndWindow(todayIso, { leadDays: 15, graceDaysAfter: 15 })[0]!;
    const targetMonth = targetWindow.period;
    const singleWindowCfg =
      targetWindow.monthEndDate >= todayIso
        ? { leadDays: 15, graceDaysAfter: 0 }
        : { leadDays: 0, graceDaysAfter: 15 };

    const installed = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'depreciation_due_review', enable: false, legalEntityId: condEntity },
      { orgId: condOrg, actor: asUser(ownerA) },
    );
    await app.execute(
      'kernel.flow.update',
      {
        flowId: installed.id,
        triggerConfig: singleWindowCfg,
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'depreciation.dueCount', op: 'gte', value: 2 }],
        },
      },
      { orgId: condOrg, actor: asUser(ownerA) },
    );
    const condFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: installed.id },
      { orgId: condOrg, actor: asUser(ownerA) },
    );

    await seedAsset({
      orgId: condOrg,
      legalEntityId: condEntity,
      kind: 'fixed_asset',
      name: 'First Cond Asset',
      cost: '12000000',
      startMonth: targetMonth,
      months: 12,
    });

    const unmet = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: condFlow.id, limit: 10 },
      { orgId: condOrg, actor: asSystem },
    );
    expect(unmet.candidates).toEqual([]);
    const runsAfterUnmet = await admin(async (c) =>
      (await c.query<{ cnt: number }>('SELECT count(*)::int AS cnt FROM ludy_kernel.automation_flow_run WHERE org_id = $1 AND flow_id = $2', [condOrg, condFlow.id])).rows[0]!.cnt,
    );
    expect(runsAfterUnmet).toBe(0);

    await seedAsset({
      orgId: condOrg,
      legalEntityId: condEntity,
      kind: 'prepaid_cost',
      name: 'Second Cond Prepaid',
      cost: '6000000',
      startMonth: targetMonth,
      months: 12,
    });
    const met = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: condFlow.id, limit: 10 },
      { orgId: condOrg, actor: asSystem },
    );
    expect(met.candidates).toHaveLength(1);
    expect(met.candidates[0]?.rawPayload).toEqual({ legalEntityId: condEntity, month: targetMonth });

    // Multi-entity pagination past 50 entities with no assets (55 total + 1 active entity #56).
    const activeEntity = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        for (let i = 0; i < 55; i += 1) {
          await c.query(
            `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
             VALUES ($1, $2, $3, 'branch', $4)`,
            [orgMany, randomUUID(), `Empty Branch ${i}`, ownerMany],
          );
        }
        await c.query(
          `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
           VALUES ($1, $2, 'Active Branch 56', 'branch', $3)`,
          [orgMany, activeEntity, ownerMany],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    await seedAsset({
      orgId: orgMany,
      legalEntityId: activeEntity,
      kind: 'fixed_asset',
      name: 'Branch 56 Active Asset',
      cost: '12000000',
      startMonth: targetMonth,
      months: 12,
    });

    const manyInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'depreciation_due_review', enable: false },
      { orgId: orgMany, actor: asUser(ownerMany) },
    );
    await app.execute(
      'kernel.flow.update',
      { flowId: manyInstalled.id, triggerConfig: singleWindowCfg },
      { orgId: orgMany, actor: asUser(ownerMany) },
    );
    const manyFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: manyInstalled.id },
      { orgId: orgMany, actor: asUser(ownerMany) },
    );
    const manySweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: manyFlow.id, limit: 10 },
      { orgId: orgMany, actor: asSystem },
    );
    expect(manySweep.candidates).toHaveLength(1);
    expect(manySweep.candidates[0]?.rawPayload).toEqual({
      legalEntityId: activeEntity,
      month: targetMonth,
    });
  });

  it('retains a review candidate when >5,000 fixed assets exist and the oldest 5,000 are fully amortized (#14276)', async () => {
    const truncOrg = (await createOrg(app, asUser(ownerB), 'Depr Truncated 5001 Org')).orgId;
    const truncEntity = await admin(async (c) =>
      (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [truncOrg])).rows[0]!.id,
    );
    const targetWindow = evaluateMonthEndWindow(todayIso, { leadDays: 15, graceDaysAfter: 15 })[0]!;
    const targetMonth = targetWindow.period;
    const oldStartMonth = shiftMonthYm(targetMonth, -24);

    // Seed 5,000 oldest rows already fully amortized (so evaluateDepreciationPreflight returns
    // dueCount=0, anomalies=[], heldBackCount=0) plus 1 newer due asset at row #5001.
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_finance.fixed_asset (
           org_id, kind, name, cost, asset_account, accumulated_account, expense_account,
           start_month, months, legal_entity_id, brought_forward_amount, brought_forward_months
         )
         SELECT
           $1::uuid,
           'fixed_asset',
           'Fully Amortized Historical Asset ' || gs,
           12000000::numeric,
           '2111',
           '2141',
           '6422',
           $2::date,
           12,
           $3::uuid,
           12000000::numeric,
           12
         FROM pg_catalog.generate_series(1, 5000) AS gs`,
        [truncOrg, `${oldStartMonth}-01`, truncEntity],
      );
    });
    const newerAssetId = await seedAsset({
      orgId: truncOrg,
      legalEntityId: truncEntity,
      kind: 'fixed_asset',
      name: 'Secret Asset Beyond 5000 Cap',
      cost: '12000000',
      startMonth: targetMonth,
      months: 12,
    });

    const evalRows = await worker.query<FlowDepreciationDueCandidate[]>(
      'finance.flow.depreciation_due_candidates_eval',
      { legalEntityId: truncEntity, month: targetMonth, limit: 10 },
      { orgId: truncOrg, actor: asSystem },
    );
    expect(evalRows).toHaveLength(1);
    expect(evalRows[0]).toMatchObject({
      legalEntityId: truncEntity,
      hasData: true,
      status: 'active',
      month: targetMonth,
      dueCount: 0,
      needsReview: true,
      truncated: true,
    });
    const serialized = JSON.stringify(evalRows);
    expect(serialized).not.toContain('Secret Asset Beyond 5000 Cap');
    expect(serialized).not.toContain(newerAssetId);
  });

  it('previews real caller-scoped depreciation candidates in kernel.flow.dry_run with zero PII (#14329)', async () => {
    const dryRunOrg = (await createOrg(app, asUser(ownerA), 'Depr Dry Run Org')).orgId;
    const activeEntity = await admin(async (c) =>
      (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [dryRunOrg])).rows[0]!.id,
    );
    const lockedEntity = randomUUID();
    const emptyEntity = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Locked Depr Branch', 'branch', $3),
                ($1, $4, 'Empty Depr Branch', 'branch', $3)`,
        [dryRunOrg, lockedEntity, ownerA, emptyEntity],
      );
    });

    const targetWindow = evaluateMonthEndWindow(todayIso, { leadDays: 15, graceDaysAfter: 15 })[0]!;
    const targetMonth = targetWindow.period;
    const secretAssetName = 'Secret DryRun Machine XYZ-99';
    const activeAssetId = await seedAsset({
      orgId: dryRunOrg,
      legalEntityId: activeEntity,
      kind: 'fixed_asset',
      name: secretAssetName,
      cost: '12000000',
      startMonth: targetMonth,
      months: 12,
    });
    await seedAsset({
      orgId: dryRunOrg,
      legalEntityId: lockedEntity,
      kind: 'fixed_asset',
      name: 'Locked Branch Asset',
      cost: '6000000',
      startMonth: targetMonth,
      months: 12,
    });
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.period_lock (org_id, legal_entity_id, locked_from, locked_through)
         VALUES ($1, $2, $3::date, $4::date)
         ON CONFLICT (org_id, legal_entity_id) DO UPDATE SET locked_from = EXCLUDED.locked_from, locked_through = EXCLUDED.locked_through`,
        [dryRunOrg, lockedEntity, `${targetMonth}-01`, targetWindow.monthEndDate],
      ),
    );

    // Wide explicit window returns real aggregate preview for activeEntity (skips lockedEntity & emptyEntity, zero PII).
    const widePreview = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      {
        triggerType: 'schedule',
        triggerEvent: 'finance.depreciation.due',
        triggerConfig: { leadDays: 15, graceDaysAfter: 15 },
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'depreciation.dueCount', op: 'gte', value: 1 }],
        },
        limit: 10,
      },
      { orgId: dryRunOrg, actor: asUser(ownerA) },
    );
    expect(widePreview.triggerEvent).toBe('finance.depreciation.due');
    expect(widePreview.checked).toBe(1);
    expect(widePreview.matched).toBe(1);
    expect(widePreview.samples).toHaveLength(1);
    expect(widePreview.samples[0]!.recordId).toBe(activeEntity);
    expect(widePreview.samples[0]!.matched).toBe(true);
    expect(widePreview.samples[0]!.summary).toMatchObject({
      legalEntityId: activeEntity,
      hasData: true,
      status: 'active',
      month: targetMonth,
      reportingDate: targetWindow.monthEndDate,
      dueCount: 1,
      fixedAssetDueCount: 1,
      prepaidDueCount: 0,
      dueMonthlyCharge: '1000000',
      needsReview: true,
      truncated: false,
    });
    const serialized = JSON.stringify(widePreview);
    expect(serialized).not.toContain(secretAssetName);
    expect(serialized).not.toContain(activeAssetId);
    expect(serialized).not.toContain(lockedEntity);
    expect(serialized).not.toContain(emptyEntity);

    // Limit cap is honored strictly.
    const limitedPreview = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      {
        triggerType: 'schedule',
        triggerEvent: 'finance.depreciation.due',
        triggerConfig: { leadDays: 15, graceDaysAfter: 15 },
        limit: 1,
      },
      { orgId: dryRunOrg, actor: asUser(ownerA) },
    );
    expect(limitedPreview.checked).toBe(1);
    expect(limitedPreview.samples).toHaveLength(1);

    // Saved-flow dry run without explicit triggerConfig falls back to current month when outside the default window.
    const installed = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'depreciation_due_review', enable: false },
      { orgId: dryRunOrg, actor: asUser(ownerA) },
    );
    const savedWindow =
      evaluateMonthEndWindow(todayIso, { leadDays: 5, graceDaysAfter: 5 })[0] ??
      monthEndPeriodBounds(todayIso.slice(0, 7), todayIso)!;
    const savedPreview = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { flowId: installed.id, limit: 10 },
      { orgId: dryRunOrg, actor: asUser(ownerA) },
    );
    expect(savedPreview.checked).toBe(savedWindow.period === targetMonth ? 1 : 2);

    // Explicit narrow triggerConfig returns empty when today is outside the month-end window.
    if (todayIso !== targetWindow.monthEndDate) {
      const narrowPreview = await app.query<FlowDryRunResult>(
        'kernel.flow.dry_run',
        {
          flowId: installed.id,
          triggerConfig: { leadDays: 0, graceDaysAfter: 0 },
          limit: 10,
        },
        { orgId: dryRunOrg, actor: asUser(ownerA) },
      );
      expect(narrowPreview.checked).toBe(0);
      expect(narrowPreview.samples).toEqual([]);
    }

    // Cross-org isolation: ownerB cannot dry-run dryRunOrg's entity.
    await expect(
      app.query<FlowDryRunResult>(
        'kernel.flow.dry_run',
        {
          triggerType: 'schedule',
          triggerEvent: 'finance.depreciation.due',
          legalEntityId: activeEntity,
          limit: 5,
        },
        { orgId: orgB, actor: asUser(ownerB) },
      ),
    ).rejects.toThrow();
  });
});
