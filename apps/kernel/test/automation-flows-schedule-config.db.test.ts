// SPDX-License-Identifier: AGPL-3.0-only
// DB tests for schedule triggerConfig validation and schedule.cron timing (#14102):
//   - Refuses creating/updating/enabling a schedule.cron flow without a valid hour (422 + Vietnamese message)
//   - Fails closed when a legacy schedule.cron row with empty trigger_config is swept directly
//   - A schedule.cron flow set to hour: 8 produces exactly 1 candidate and 1 run across 24 hourly ticks (UTC+7)
//   - Monthly dayOfMonth 29..31 clamps to the last day of shorter months (Feb 28 in 2026, Feb 29 in 2028)
//   - Changing triggerEvent without triggerConfig drops the previous event's stale trigger_config
//   - All curated starter templates pass validateFlowTriggerConfig
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  FLOW_STARTER_TEMPLATES,
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type FlowDispatchResult,
  type FlowScheduleCandidatesResult,
} from '@ludy/kernel';
import { validateFlowTriggerConfig, zFlowUpdateInput, type FlowView } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const NOTICE_STEP = [
  {
    id: 'notify',
    kind: 'action' as const,
    actionType: 'kernel.notification.dispatch' as const,
    config: { kind: 'kernel.flow_notice' },
  },
];

describe('validateFlowTriggerConfig unit checks (#14102)', () => {
  it('accepts every starter template triggerConfig', () => {
    for (const tpl of FLOW_STARTER_TEMPLATES) {
      expect(validateFlowTriggerConfig(tpl.triggerEvent, tpl.triggerConfig), tpl.templateKey).toBeNull();
    }
  });

  it('does not synthesize triggerConfig: {} when omitted in zFlowUpdateInput', () => {
    const parsed = zFlowUpdateInput.parse({
      flowId: '01900000-0000-7000-8000-000000000001',
      name: 'Renamed flow',
    });
    expect('triggerConfig' in parsed).toBe(false);
    expect(parsed.triggerConfig).toBeUndefined();
  });

  it('rejects invalid cron and schedule configs with Vietnamese messages', () => {
    expect(validateFlowTriggerConfig('schedule.cron', {})).toMatch(/giờ chạy hợp lệ/);
    expect(validateFlowTriggerConfig('schedule.cron', { hour: 24 })).toMatch(/0 đến 23/);
    expect(validateFlowTriggerConfig('schedule.cron', { hour: 8.5 })).toMatch(/0 đến 23/);
    expect(validateFlowTriggerConfig('schedule.cron', { hour: 8, weekday: 1, dayOfMonth: 15 })).toMatch(
      /không chọn đồng thời/,
    );
    expect(validateFlowTriggerConfig('schedule.cron', { hour: 8, weekday: 7 })).toMatch(/0 \(Chủ nhật\) đến 6/);
    expect(validateFlowTriggerConfig('schedule.cron', { hour: 8, dayOfMonth: 32 })).toMatch(/1 đến 31/);
    expect(validateFlowTriggerConfig('schedule.cron', { hour: 8, withinDays: 7 })).toMatch(/không hợp lệ/);
    expect(validateFlowTriggerConfig('finance.invoice.overdue', { minOverdueDays: 0 })).toMatch(/1 đến 365/);
    expect(validateFlowTriggerConfig('finance.invoice.overdue', { withinDays: 7 })).toMatch(/không hợp lệ/);
    expect(validateFlowTriggerConfig('crm.deal.won', { tag: 'vip' })).toBeNull();
    expect(validateFlowTriggerConfig('schedule.cron', { hour: 8 })).toBeNull();
    expect(validateFlowTriggerConfig('schedule.cron', { hour: 8, weekday: 1 })).toBeNull();
    expect(validateFlowTriggerConfig('schedule.cron', { hour: 8, dayOfMonth: 31 })).toBeNull();
  });
});

suite('Ludy Flows schedule triggerConfig validation & cron timing (#14102)', () => {
  const dbName = `ludy_test_flows_14102_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let owner = '';
  let secondAdmin = '';
  let orgId = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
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

    const appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    const workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);

    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    app = new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: null })],
    });
    worker = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: null })],
    });

    owner = await upsertIdentity(appDb, {
      issuer: 'flows-14102-test',
      subject: randomUUID(),
      email: 'owner@flows-14102.test',
      name: 'Owner',
    });
    secondAdmin = await upsertIdentity(appDb, {
      issuer: 'flows-14102-test',
      subject: randomUUID(),
      email: 'admin2@flows-14102.test',
      name: 'Admin Two',
    });
    ({ orgId } = await createOrg(app, asUser(owner), 'Flows 14102 Org'));
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin')`,
        [orgId, secondAdmin],
      );
    });
  }, 120_000);

  afterAll(async () => {
    vi.useRealTimers();
    for (const pool of pools) await pool.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  }, 60_000);

  it('refuses creating, updating, or enabling schedule.cron without a valid hour (422 + Vietnamese message)', async () => {
    await expect(
      app.execute(
        'kernel.flow.create',
        {
          name: 'Missing hour cron',
          triggerType: 'schedule',
          triggerEvent: 'schedule.cron',
          steps: NOTICE_STEP,
        },
        { orgId, actor: asUser(owner) },
      ),
    ).rejects.toMatchObject({
      code: 'VALIDATION',
      status: 422,
      message: expect.stringMatching(/giờ chạy hợp lệ/),
    });

    // Legacy draft row in DB with empty trigger_config cannot be enabled.
    const legacyId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.automation_flow (
           org_id, id, name, status, trigger_type, trigger_event, trigger_config, conditions, steps,
           required_modules, max_risk, created_by, updated_by, logic_author_ids
         ) VALUES ($1, $2, 'Legacy Cron', 'draft', 'schedule', 'schedule.cron', '{}'::jsonb,
           '{"combinator":"and","rules":[]}'::jsonb, $3::jsonb, ARRAY['kernel'], 'R1', $4, $4, ARRAY[$4]::uuid[])`,
        [orgId, legacyId, JSON.stringify(NOTICE_STEP), owner],
      );
    });

    await expect(
      app.execute('kernel.flow.enable', { flowId: legacyId }, { orgId, actor: asUser(owner) }),
    ).rejects.toMatchObject({
      code: 'VALIDATION',
      status: 422,
      message: expect.stringMatching(/giờ chạy hợp lệ/),
    });

    // Even if forced enabled in SQL, the sweeper fails closed and emits zero candidates.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.automation_flow SET status = 'enabled', enabled_by = $3, enabled_at = now()
         WHERE org_id = $1 AND id = $2`,
        [orgId, legacyId, owner],
      );
    });
    const sweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: legacyId, limit: 10 },
      { orgId, actor: asSystem },
    );
    expect(sweep.candidates).toEqual([]);

    await admin(async (c) => {
      await c.query(`UPDATE ludy_kernel.automation_flow SET status = 'archived' WHERE org_id = $1 AND id = $2`, [
        orgId,
        legacyId,
      ]);
    });
  });

  it('drops stale trigger_config when triggerEvent changes without triggerConfig and validates switching to schedule.cron', async () => {
    const overdue = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Overdue switch test',
        triggerType: 'schedule',
        triggerEvent: 'finance.invoice.overdue',
        triggerConfig: { minOverdueDays: 7 },
        steps: NOTICE_STEP,
      },
      { orgId, actor: asUser(owner) },
    );
    expect(overdue.triggerConfig).toEqual({ minOverdueDays: 7 });

    // Switching to schedule.cron without triggerConfig is refused 422.
    await expect(
      app.execute(
        'kernel.flow.update',
        { flowId: overdue.id, triggerEvent: 'schedule.cron' },
        { orgId, actor: asUser(owner) },
      ),
    ).rejects.toMatchObject({
      code: 'VALIDATION',
      status: 422,
      message: expect.stringMatching(/giờ chạy hợp lệ/),
    });

    // Switching to another schedule trigger without triggerConfig clears the stale minOverdueDays.
    const switched = await app.execute<FlowView>(
      'kernel.flow.update',
      { flowId: overdue.id, triggerEvent: 'crm.deal.stale' },
      { orgId, actor: asUser(owner) },
    );
    expect(switched.triggerEvent).toBe('crm.deal.stale');
    expect(switched.triggerConfig).toEqual({});

    await expect(
      app.execute(
        'kernel.flow.update',
        { flowId: overdue.id, triggerEvent: 'schedule.cron', triggerConfig: { hour: 25 } },
        { orgId, actor: asUser(owner) },
      ),
    ).rejects.toMatchObject({
      code: 'VALIDATION',
      status: 422,
      message: expect.stringMatching(/0 đến 23/),
    });
  });

  it('preserves trigger_config and enabled status on name-only updates omitting triggerConfig', async () => {
    const overdue = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Overdue 30d original',
        triggerType: 'schedule',
        triggerEvent: 'finance.invoice.overdue',
        triggerConfig: { minOverdueDays: 30 },
        steps: NOTICE_STEP,
      },
      { orgId, actor: asUser(owner) },
    );
    const renamedOverdue = await app.execute<FlowView>(
      'kernel.flow.update',
      { flowId: overdue.id, name: 'Overdue 30d renamed' },
      { orgId, actor: asUser(owner) },
    );
    expect(renamedOverdue.name).toBe('Overdue 30d renamed');
    expect(renamedOverdue.triggerConfig).toEqual({ minOverdueDays: 30 });

    const cronFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Cron 08:00 original',
        triggerType: 'schedule',
        triggerEvent: 'schedule.cron',
        triggerConfig: { hour: 8 },
        steps: NOTICE_STEP,
      },
      { orgId, actor: asUser(owner) },
    );
    const enabledCron = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: cronFlow.id },
      { orgId, actor: asUser(owner) },
    );
    expect(enabledCron.status).toBe('enabled');

    // A name-only update by a second admin must keep { hour: 8 } and must NOT pause the enabled flow.
    const renamedCron = await app.execute<FlowView>(
      'kernel.flow.update',
      { flowId: cronFlow.id, name: 'Cron 08:00 renamed' },
      { orgId, actor: asUser(secondAdmin) },
    );
    expect(renamedCron.name).toBe('Cron 08:00 renamed');
    expect(renamedCron.triggerConfig).toEqual({ hour: 8 });
    expect(renamedCron.status).toBe('enabled');

    await app.execute('kernel.flow.archive', { flowId: cronFlow.id }, { orgId, actor: asUser(owner) });
    await app.execute('kernel.flow.archive', { flowId: overdue.id }, { orgId, actor: asUser(owner) });
  });

  it('produces exactly 1 run across 24 hourly ticks for schedule.cron hour: 8 (UTC+7)', async () => {
    const flow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Daily 08:00 Notice',
        triggerType: 'schedule',
        triggerEvent: 'schedule.cron',
        triggerConfig: { hour: 8 },
        steps: NOTICE_STEP,
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute('kernel.flow.enable', { flowId: flow.id }, { orgId, actor: asUser(owner) });

    vi.useFakeTimers({ toFake: ['Date'] });
    const firedHours: number[] = [];
    try {
      for (let h = 0; h < 24; h += 1) {
        const hh = String(h).padStart(2, '0');
        vi.setSystemTime(new Date(`2026-12-20T${hh}:00:00+07:00`));
        const sweep = await worker.execute<FlowScheduleCandidatesResult>(
          'kernel.flow.schedule_candidates',
          { flowId: flow.id, limit: 10 },
          { orgId, actor: asSystem },
        );
        for (const cand of sweep.candidates) {
          firedHours.push(h);
          const dispatched = await worker.execute<FlowDispatchResult>(
            'kernel.flow.dispatch',
            {
              flowId: flow.id,
              triggerEventId: cand.triggerEventId,
              triggerEventType: cand.triggerEventType,
              idempotencyKey: cand.idempotencyKey,
              rawPayload: cand.rawPayload,
            },
            { orgId, actor: asSystem },
          );
          expect(dispatched.deduplicated).toBe(false);
        }
      }

      // Second sweep at 08:00 is deduplicated by the run idempotency key.
      vi.setSystemTime(new Date('2026-12-20T08:30:00+07:00'));
      const repeat = await worker.execute<FlowScheduleCandidatesResult>(
        'kernel.flow.schedule_candidates',
        { flowId: flow.id, limit: 10 },
        { orgId, actor: asSystem },
      );
      expect(repeat.candidates).toEqual([]);
    } finally {
      vi.useRealTimers();
    }

    expect(firedHours).toEqual([8]);
    const runCount = await admin(async (c) => {
      const res = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ludy_kernel.automation_flow_run WHERE org_id = $1 AND flow_id = $2`,
        [orgId, flow.id],
      );
      return res.rows[0]?.n ?? 0;
    });
    expect(runCount).toBe(1);
  });

  it('clamps monthly dayOfMonth 31 to Feb 28 (2026) and Feb 29 (2028) and enforces weekday', async () => {
    const monthly = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Monthly day 31 at 08:00',
        triggerType: 'schedule',
        triggerEvent: 'schedule.cron',
        triggerConfig: { hour: 8, dayOfMonth: 31 },
        steps: NOTICE_STEP,
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute('kernel.flow.enable', { flowId: monthly.id }, { orgId, actor: asUser(owner) });

    const weekly = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Weekly Monday at 09:00',
        triggerType: 'schedule',
        triggerEvent: 'schedule.cron',
        triggerConfig: { hour: 9, weekday: 1 },
        steps: NOTICE_STEP,
      },
      { orgId, actor: asUser(owner) },
    );
    await app.execute('kernel.flow.enable', { flowId: weekly.id }, { orgId, actor: asUser(owner) });

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-02-27T08:00:00+07:00'));
      expect(
        (
          await worker.execute<FlowScheduleCandidatesResult>(
            'kernel.flow.schedule_candidates',
            { flowId: monthly.id, limit: 10 },
            { orgId, actor: asSystem },
          )
        ).candidates,
      ).toHaveLength(0);

      vi.setSystemTime(new Date('2026-02-28T08:00:00+07:00'));
      expect(
        (
          await worker.execute<FlowScheduleCandidatesResult>(
            'kernel.flow.schedule_candidates',
            { flowId: monthly.id, limit: 10 },
            { orgId, actor: asSystem },
          )
        ).candidates,
      ).toHaveLength(1);

      vi.setSystemTime(new Date('2028-02-28T08:00:00+07:00'));
      expect(
        (
          await worker.execute<FlowScheduleCandidatesResult>(
            'kernel.flow.schedule_candidates',
            { flowId: monthly.id, limit: 10 },
            { orgId, actor: asSystem },
          )
        ).candidates,
      ).toHaveLength(0);

      vi.setSystemTime(new Date('2028-02-29T08:00:00+07:00'));
      expect(
        (
          await worker.execute<FlowScheduleCandidatesResult>(
            'kernel.flow.schedule_candidates',
            { flowId: monthly.id, limit: 10 },
            { orgId, actor: asSystem },
          )
        ).candidates,
      ).toHaveLength(1);

      // 2026-12-21 is Monday; 2026-12-22 is Tuesday.
      vi.setSystemTime(new Date('2026-12-21T09:00:00+07:00'));
      expect(
        (
          await worker.execute<FlowScheduleCandidatesResult>(
            'kernel.flow.schedule_candidates',
            { flowId: weekly.id, limit: 10 },
            { orgId, actor: asSystem },
          )
        ).candidates,
      ).toHaveLength(1);

      vi.setSystemTime(new Date('2026-12-22T09:00:00+07:00'));
      expect(
        (
          await worker.execute<FlowScheduleCandidatesResult>(
            'kernel.flow.schedule_candidates',
            { flowId: weekly.id, limit: 10 },
            { orgId, actor: asSystem },
          )
        ).candidates,
      ).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
