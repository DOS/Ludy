// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic unit tests for sweepVyRoutines bounded cross-org concurrency,
// per-org fairness, and wall-clock time budgeting (#13533).
import { describe, expect, it, vi } from 'vitest';
import type { VyRoutineSynthesisInput, VyRoutineSynthesisOutput, VyRoutineWriter } from '@ludy/agent';
import type { Db } from '@ludy/db';
import type { VyRoutineDeferBusyResult, VyRoutineRunRuntimeContext } from '@ludy/kernel';
import type { VyRoutineRunView, VyRoutineView } from '@ludy/kernel-contract';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import {
  VY_ROUTINE_SWEEP_DEFAULT_CONCURRENCY,
  VY_ROUTINE_SWEEP_DEFAULT_PER_ORG_CONCURRENCY,
  VY_ROUTINE_SWEEP_DEFAULT_TIME_BUDGET_MS,
  VY_ROUTINE_SWEEP_EXPIRE_SECONDS,
  sweepVyRoutines,
} from '../src/vy-routines-worker.ts';

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeUuid(prefix: string, index: number): string {
  const suffix = index.toString(16).padStart(12, '0');
  return `${prefix}-0000-4000-8000-${suffix}`;
}

function makeRoutine(routineId: string, name: string, ownerUserId: string): VyRoutineView {
  const iso = '2026-12-28T01:00:00.000Z';
  return {
    id: routineId,
    ownerUserId,
    legalEntityId: null,
    name,
    description: '',
    instruction: 'Morning summary',
    starterKind: 'morning_executive_brief',
    scheduleKind: 'daily',
    scheduleCron: '0 8 * * *',
    timezone: 'Asia/Ho_Chi_Minh',
    coworkerPlan: [{ stepKey: 'vy_today', coworkerKey: 'gm', domainRead: 'today_summary', actionKind: 'none' }],
    unhiredPolicy: 'deterministic_fallback',
    maxProposalsPerRun: 5,
    status: 'active',
    haltReason: null,
    nextRunAt: iso,
    lastRunAt: null,
    lastRunStatus: null,
    createdBy: ownerUserId,
    createdAt: iso,
    updatedAt: iso,
  };
}

function makeRun(runId: string, routineId: string, routineName: string, ownerUserId: string): VyRoutineRunView {
  const iso = '2026-12-28T01:00:00.000Z';
  return {
    id: runId,
    routineId,
    routineName,
    ownerUserId,
    triggerKind: 'scheduled',
    triggeredByUserId: null,
    scheduledFor: iso,
    executionMode: 'open_core_deterministic',
    executionOwner: 'worker',
    sourceScope: 'org',
    privateRead: false,
    status: 'running',
    attemptCount: 1,
    leaseExpiresAt: iso,
    startedAt: iso,
    finishedAt: null,
    wakeDeadlineAt: null,
    tainted: false,
    summary: null,
    deterministicCounts: {},
    aiRunId: null,
    aiTokensUsed: 0,
    aiCostMicrousd: '0',
    linkedTaskId: null,
    externalGrantId: null,
    externalWakeDeliveryId: null,
    errorCode: null,
    createdAt: iso,
    updatedAt: iso,
  };
}

const DEFAULT_RUNTIME_CONTEXT: VyRoutineRunRuntimeContext = {
  modeBGrantId: null,
  globalAiKilled: false,
  killedModules: [],
  hiredCoworkers: ['gm'],
};

interface FakeSweepHarnessOptions {
  reclaimRows?: Array<{ org_id: string; run_id: string; routine_id: string; execution_owner: 'worker' | 'external_mcp' }>;
  dueRows?: Array<{ org_id: string; routine_id: string }>;
  coworkerPlan?: VyRoutineView['coworkerPlan'];
  runtimeContext?: Partial<VyRoutineRunRuntimeContext>;
  domainReadResult?: {
    recordsReadCount: number;
    counts: Record<string, number | string | boolean | null>;
    summary: string;
    privateRead: boolean;
  };
  appOn?: (orgId: string, module: string) => boolean | Promise<boolean>;
  onClaim?: (orgId: string, routineId: string) => void | Promise<void>;
  onReclaim?: (orgId: string, runId: string) => void | Promise<void>;
  onFinishRun?: (orgId: string, runId: string) => void;
  startDailyError?: Error | undefined;
  deferBusyResult?: VyRoutineDeferBusyResult | undefined;
  synthesize?: (input: VyRoutineSynthesisInput) => Promise<VyRoutineSynthesisOutput>;
}

function createFakeSweepHarness(options: FakeSweepHarnessOptions) {
  const reclaimRows = options.reclaimRows ?? [];
  const dueRows = options.dueRows ?? [];
  const claimedRoutineIds: string[] = [];
  const reclaimedRunIds: string[] = [];
  const finishedRunIds: string[] = [];
  const deferBusyCalls: Array<{ orgId: string; input: Record<string, unknown> }> = [];
  const recordedStepKinds: string[] = [];
  const recordedSteps: Array<Record<string, unknown>> = [];
  const runToMeta = new Map<string, { orgId: string; routineId: string }>();

  let runCounter = 0;

  const workerDb = {
    getExecutor: () => ({
      transformQuery: (node: unknown) => node,
      compileQuery: (node: unknown) => ({ sql: JSON.stringify(node), parameters: [], query: node }),
      executeQuery: async (compiled: { sql: string }) => {
        if (compiled.sql.includes('vy_routine_runs_reclaimable')) {
          return { rows: reclaimRows };
        }
        if (compiled.sql.includes('vy_routines_due')) {
          return { rows: dueRows };
        }
        throw new Error(`Unexpected SQL in vy-routines-worker test: ${compiled.sql}`);
      },
      withPlugins: () => workerDb.getExecutor(),
    }),
  } as unknown as Db;

  const execute = vi.fn(async (name: string, input: Record<string, unknown>, ctx: { orgId: string }) => {
    const orgId = ctx.orgId;
    if (name === 'kernel.vy.routine.claim_tick') {
      const routineId = String(input.routineId);
      claimedRoutineIds.push(routineId);
      if (options.onClaim) await options.onClaim(orgId, routineId);
      runCounter += 1;
      const runId = makeUuid('00000001', runCounter);
      const ownerId = makeUuid('00000002', runCounter);
      const routineName = `${orgId}:${routineId}`;
      runToMeta.set(runId, { orgId, routineId });
      return {
        claimed: true,
        routine: {
          ...makeRoutine(routineId, routineName, ownerId),
          ...(options.coworkerPlan ? { coworkerPlan: options.coworkerPlan } : {}),
        },
        routineRun: makeRun(runId, routineId, routineName, ownerId),
        runtimeContext: { ...DEFAULT_RUNTIME_CONTEXT, ...options.runtimeContext },
      };
    }

    if (name === 'kernel.vy.routine.reclaim_stale') {
      const runId = String(input.runId);
      reclaimedRunIds.push(runId);
      if (options.onReclaim) await options.onReclaim(orgId, runId);
      const row = reclaimRows.find((r) => r.run_id === runId);
      const routineId = row?.routine_id ?? makeUuid('00000003', 1);
      const ownerId = makeUuid('00000002', 999);
      const routineName = `${orgId}:reclaim:${runId}`;
      runToMeta.set(runId, { orgId, routineId });
      return {
        action: 'execute_worker',
        fallbackFromMcp: false,
        routine: makeRoutine(routineId, routineName, ownerId),
        routineRun: makeRun(runId, routineId, routineName, ownerId),
        runtimeContext: { ...DEFAULT_RUNTIME_CONTEXT, ...options.runtimeContext },
      };
    }

    if (name === 'kernel.vy.routine.record_step') {
      recordedStepKinds.push(String(input.kind));
      recordedSteps.push(input);
      return { stepId: makeUuid('00000004', 1), stepOrder: recordedStepKinds.length };
    }

    if (name === 'kernel.vy.routine.defer_busy') {
      deferBusyCalls.push({ orgId, input });
      if (options.deferBusyResult) return options.deferBusyResult;
      return { action: 'requeued', retryAt: '2026-12-28T01:01:00.000Z', run: makeRun(String(input.runId), makeUuid('00000003', 1), 'busy', makeUuid('00000002', 1)) };
    }

    if (name === 'kernel.member_vy.run.start_daily') {
      if (options.startDailyError) throw options.startDailyError;
      const subjectId = String(input.subjectId);
      return {
        agentId: makeUuid('00000005', 1),
        runId: subjectId,
        resultId: makeUuid('00000006', 1),
        expiresAt: '2026-12-28T02:00:00.000Z',
      };
    }

    if (name === 'kernel.member_vy.result.store') {
      return { stored: true, status: 'ready' };
    }

    if (name === 'kernel.vy.routine.finish_run') {
      const runId = String(input.runId);
      finishedRunIds.push(runId);
      options.onFinishRun?.(orgId, runId);
      return { ok: true };
    }

    if (name === 'kernel.member_vy.run.finish') {
      return { ok: true };
    }

    throw new Error(`Unexpected execute call in vy-routines-worker test: ${name}`);
  });

  const query = vi.fn(async (name: string) => {
    if (name === 'kernel.vy.routine.domain_read' || name === 'kernel.vy.routine.domain_read_system') {
      return (
        options.domainReadResult ?? {
          recordsReadCount: 1,
          counts: { open_tasks: 1 },
          summary: '1 open task',
          privateRead: false,
        }
      );
    }
    if (name === 'kernel.member_vy.run.check') {
      return { ok: true };
    }
    throw new Error(`Unexpected query call in vy-routines-worker test: ${name}`);
  });

  const appOn = vi.fn(async (orgId: string, module: string) =>
    options.appOn ? options.appOn(orgId, module) : true,
  );

  const runtime = { execute, query, appOn } as unknown as Runtime;

  const writer: VyRoutineWriter | null = options.synthesize
    ? { synthesize: options.synthesize }
    : null;

  return {
    runtime,
    workerDb,
    writer,
    claimedRoutineIds,
    reclaimedRunIds,
    finishedRunIds,
    deferBusyCalls,
    recordedStepKinds,
    recordedSteps,
    runToMeta,
  };
}

describe('sweepVyRoutines bounded concurrency and time budget (#13533)', () => {
  it('defaults leave generous headroom well before pg-boss expireInSeconds', () => {
    expect(VY_ROUTINE_SWEEP_DEFAULT_CONCURRENCY).toBeGreaterThanOrEqual(2);
    expect(VY_ROUTINE_SWEEP_DEFAULT_PER_ORG_CONCURRENCY).toBe(1);
    expect(VY_ROUTINE_SWEEP_DEFAULT_TIME_BUDGET_MS).toBeLessThanOrEqual((VY_ROUTINE_SWEEP_EXPIRE_SECONDS - 60) * 1000);
  });

  it('stops claiming well before expireInSeconds when many routines are due', async () => {
    const dueRows = Array.from({ length: 100 }, (_, i) => ({
      org_id: makeUuid('10000000', i + 1),
      routine_id: makeUuid('20000000', i + 1),
    }));

    let clockMs = 1_700_000_000_000;
    const harness = createFakeSweepHarness({
      dueRows,
      synthesize: async () => {
        // Each run consumes 15 s of virtual time (under the 20 s model timeout).
        clockMs += 15_000;
        return {
          summary: 'Tóm tắt sáng: có 1 việc đang mở.',
          tainted: true,
          mode: 'open_core_metered_ai',
          tokensUsed: 50,
          costMicrousd: '100',
        };
      },
    });

    const result = await sweepVyRoutines({
      runtime: harness.runtime,
      workerDb: harness.workerDb,
      writer: harness.writer,
      now: () => new Date(clockMs),
      concurrency: 4,
      timeBudgetMs: VY_ROUTINE_SWEEP_DEFAULT_TIME_BUDGET_MS,
    });

    expect(result.dueFound).toBe(100);
    expect(result.budgetExhausted).toBe(true);
    // With 4 concurrent slots and 90 s budget (15 s/run), at most 6-9 runs claim before budget trips;
    // the rest stay unclaimed for the next minute sweep well before 180 s expiry.
    expect(result.claimed).toBeGreaterThanOrEqual(4);
    expect(result.claimed).toBeLessThan(15);
    expect(result.claimed + result.deferredByBudget).toBe(100);
    expect(result.executedModeA).toBe(result.claimed);
    expect(harness.claimedRoutineIds).toHaveLength(result.claimed);
    expect(clockMs - 1_700_000_000_000).toBeLessThan(VY_ROUTINE_SWEEP_EXPIRE_SECONDS * 1000);
  });

  it('claims nothing and defers all discovered items when timeBudgetMs is 0', async () => {
    const dueRows = [
      { org_id: makeUuid('10000000', 1), routine_id: makeUuid('20000000', 1) },
      { org_id: makeUuid('10000000', 2), routine_id: makeUuid('20000000', 2) },
    ];
    const harness = createFakeSweepHarness({ dueRows });

    const result = await sweepVyRoutines({
      runtime: harness.runtime,
      workerDb: harness.workerDb,
      writer: null,
      now: () => new Date(1_700_000_000_000),
      timeBudgetMs: 0,
    });

    expect(result.dueFound).toBe(2);
    expect(result.claimed).toBe(0);
    expect(result.budgetExhausted).toBe(true);
    expect(result.deferredByBudget).toBe(2);
    expect(harness.claimedRoutineIds).toEqual([]);
  });

  it('does not let one org with slow runs hold back another org due run', async () => {
    const slowOrg = makeUuid('aaaaaaaa', 1);
    const fastOrgB = makeUuid('bbbbbbbb', 1);
    const fastOrgC = makeUuid('cccccccc', 1);

    // Worst-case SQL order: slowOrg dominates the front of dueRows before fastOrgB and fastOrgC.
    const dueRows = [
      { org_id: slowOrg, routine_id: makeUuid('20000001', 1) },
      { org_id: slowOrg, routine_id: makeUuid('20000001', 2) },
      { org_id: slowOrg, routine_id: makeUuid('20000001', 3) },
      { org_id: fastOrgB, routine_id: makeUuid('20000002', 1) },
      { org_id: fastOrgB, routine_id: makeUuid('20000002', 2) },
      { org_id: fastOrgC, routine_id: makeUuid('20000003', 1) },
    ];

    const slowGates = [deferred<void>(), deferred<void>(), deferred<void>()];
    const slowStarted = [deferred<void>(), deferred<void>(), deferred<void>()];
    let slowInFlight = 0;
    let slowPeakInFlight = 0;
    let slowCallIdx = 0;

    const fastDone = deferred<void>();
    const finishedOrgs: string[] = [];

    const harness = createFakeSweepHarness({
      dueRows,
      onFinishRun: (orgId) => {
        finishedOrgs.push(orgId);
        const fastCount = finishedOrgs.filter((id) => id === fastOrgB || id === fastOrgC).length;
        if (fastCount === 3) fastDone.resolve();
      },
      synthesize: async (input) => {
        if (input.routineName.startsWith(`${slowOrg}:`)) {
          const idx = slowCallIdx;
          slowCallIdx += 1;
          slowInFlight += 1;
          slowPeakInFlight = Math.max(slowPeakInFlight, slowInFlight);
          slowStarted[idx]!.resolve();
          await slowGates[idx]!.promise;
          slowInFlight -= 1;
        }
        return {
          summary: 'Tóm tắt sáng: có 1 việc đang mở.',
          tainted: true,
          mode: 'open_core_metered_ai',
          tokensUsed: 40,
          costMicrousd: '80',
        };
      },
    });

    const sweepPromise = sweepVyRoutines({
      runtime: harness.runtime,
      workerDb: harness.workerDb,
      writer: harness.writer,
      concurrency: 3,
      perOrgConcurrency: 1,
      timeBudgetMs: 90_000,
    });

    // Wait until slowOrg's first run is blocked inside the slow writer AND all fast org runs finish.
    await slowStarted[0]!.promise;
    await fastDone.promise;

    // Every fast org run completed while slowOrg's first run is still blocked,
    // and slowOrg never exceeded its per-org concurrency cap of 1.
    expect(finishedOrgs.filter((id) => id === fastOrgB)).toHaveLength(2);
    expect(finishedOrgs.filter((id) => id === fastOrgC)).toHaveLength(1);
    expect(finishedOrgs.filter((id) => id === slowOrg)).toHaveLength(0);
    expect(slowCallIdx).toBe(1);
    expect(slowPeakInFlight).toBe(1);

    // Release slowOrg runs sequentially and verify full pass completes cleanly.
    slowGates[0]!.resolve();
    await slowStarted[1]!.promise;
    expect(slowPeakInFlight).toBe(1);
    slowGates[1]!.resolve();
    await slowStarted[2]!.promise;
    expect(slowPeakInFlight).toBe(1);
    slowGates[2]!.resolve();

    const result = await sweepPromise;
    expect(result.claimed).toBe(6);
    expect(result.executedModeA).toBe(6);
    expect(result.failures).toBe(0);
    expect(result.budgetExhausted).toBe(false);
    expect(result.deferredByBudget).toBe(0);
  });

  it('does not let a slow reclaimable run in one org block another org due run', async () => {
    const slowOrg = makeUuid('dddddddd', 1);
    const fastOrg = makeUuid('eeeeeeee', 1);

    const reclaimRows = [
      {
        org_id: slowOrg,
        run_id: makeUuid('30000001', 1),
        routine_id: makeUuid('20000010', 1),
        execution_owner: 'worker' as const,
      },
    ];
    const dueRows = [
      { org_id: fastOrg, routine_id: makeUuid('20000020', 1) },
    ];

    const slowStarted = deferred<void>();
    const slowGate = deferred<void>();
    const fastFinished = deferred<void>();
    const finishedOrgs: string[] = [];

    const harness = createFakeSweepHarness({
      reclaimRows,
      dueRows,
      onFinishRun: (orgId) => {
        finishedOrgs.push(orgId);
        if (orgId === fastOrg) fastFinished.resolve();
      },
      synthesize: async (input) => {
        if (input.routineName.startsWith(`${slowOrg}:`)) {
          slowStarted.resolve();
          await slowGate.promise;
        }
        return {
          summary: 'Tóm tắt sáng: có 1 việc đang mở.',
          tainted: true,
          mode: 'open_core_metered_ai',
          tokensUsed: 30,
          costMicrousd: '60',
        };
      },
    });

    const sweepPromise = sweepVyRoutines({
      runtime: harness.runtime,
      workerDb: harness.workerDb,
      writer: harness.writer,
      concurrency: 2,
      timeBudgetMs: 90_000,
    });

    await slowStarted.promise;
    await fastFinished.promise;

    expect(finishedOrgs).toEqual([fastOrg]);

    slowGate.resolve();
    const result = await sweepPromise;
    expect(result.reclaimFound).toBe(1);
    expect(result.dueFound).toBe(1);
    expect(result.claimed).toBe(1);
    expect(result.executedModeA).toBe(2);
    expect(result.failures).toBe(0);
  });

  it('enforces global concurrency cap and runs reclaim before due within the same org', async () => {
    const sharedOrg = makeUuid('ffffffff', 1);
    const otherOrgs = Array.from({ length: 6 }, (_, i) => makeUuid('90000000', i + 1));

    const reclaimRows = [
      {
        org_id: sharedOrg,
        run_id: makeUuid('30000099', 1),
        routine_id: makeUuid('20000099', 1),
        execution_owner: 'worker' as const,
      },
    ];
    const dueRows = [
      { org_id: sharedOrg, routine_id: makeUuid('20000099', 2) },
      ...otherOrgs.map((orgId, i) => ({ org_id: orgId, routine_id: makeUuid('20000100', i + 1) })),
    ];

    const sharedOrgEvents: string[] = [];
    let globalInFlight = 0;
    let peakGlobalInFlight = 0;

    const harness = createFakeSweepHarness({
      reclaimRows,
      dueRows,
      onReclaim: (orgId) => {
        if (orgId === sharedOrg) sharedOrgEvents.push('reclaim:start');
      },
      onClaim: (orgId) => {
        if (orgId === sharedOrg) sharedOrgEvents.push('due:start');
      },
      onFinishRun: (orgId, runId) => {
        if (orgId === sharedOrg) {
          sharedOrgEvents.push(runId === reclaimRows[0]!.run_id ? 'reclaim:finish' : 'due:finish');
        }
      },
      synthesize: async () => {
        globalInFlight += 1;
        peakGlobalInFlight = Math.max(peakGlobalInFlight, globalInFlight);
        await new Promise((resolve) => setTimeout(resolve, 10));
        globalInFlight -= 1;
        return {
          summary: 'Tóm tắt sáng: có 1 việc đang mở.',
          tainted: true,
          mode: 'open_core_metered_ai',
          tokensUsed: 20,
          costMicrousd: '40',
        };
      },
    });

    const result = await sweepVyRoutines({
      runtime: harness.runtime,
      workerDb: harness.workerDb,
      writer: harness.writer,
      concurrency: 3,
      perOrgConcurrency: 1,
      timeBudgetMs: 90_000,
    });

    expect(result.executedModeA).toBe(8);
    expect(result.failures).toBe(0);
    expect(peakGlobalInFlight).toBe(3);
    expect(sharedOrgEvents).toEqual(['reclaim:start', 'reclaim:finish', 'due:start', 'due:finish']);
  });

  it('isolates per-org errors so failing claims do not abort or stall other orgs', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const badOrg = makeUuid('70000000', 1);
      const goodOrg = makeUuid('70000000', 2);
      const dueRows = [
        { org_id: badOrg, routine_id: makeUuid('20000200', 1) },
        { org_id: goodOrg, routine_id: makeUuid('20000200', 2) },
      ];

      const harness = createFakeSweepHarness({
        dueRows,
        onClaim: (orgId) => {
          if (orgId === badOrg) throw new Error('simulated transient claim error');
        },
      });

      const result = await sweepVyRoutines({
        runtime: harness.runtime,
        workerDb: harness.workerDb,
        writer: null,
        concurrency: 2,
      });

      expect(result.dueFound).toBe(2);
      expect(result.failures).toBe(1);
      expect(result.claimed).toBe(1);
      expect(result.executedModeA).toBe(1);
      expect(result.deferredByBudget).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });

  it('calls kernel.vy.routine.defer_busy with lease token on VY_RUN_BUSY without recording a started step (#13529)', async () => {
    const orgId = makeUuid('80000000', 1);
    const routineId = makeUuid('20000300', 1);
    const harness = createFakeSweepHarness({
      dueRows: [{ org_id: orgId, routine_id: routineId }],
      startDailyError: new DomainError('VY_RUN_BUSY', 409, 'busy'),
    });

    const result = await sweepVyRoutines({
      runtime: harness.runtime,
      workerDb: harness.workerDb,
      writer: null,
    });

    expect(result.claimed).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.executedModeA).toBe(0);
    expect(result.failures).toBe(0);
    expect(harness.recordedStepKinds).toEqual([]);
    expect(harness.deferBusyCalls).toHaveLength(1);
    expect(harness.deferBusyCalls[0]).toMatchObject({
      orgId,
      input: {
        expectedAttemptCount: 1,
        expectedLeaseExpiresAt: '2026-12-28T01:00:00.000Z',
      },
    });
  });

  it('counts expired-window VY_RUN_BUSY fail-closed deferral as a sweep failure (#13529)', async () => {
    const orgId = makeUuid('80000000', 2);
    const routineId = makeUuid('20000300', 2);
    const harness = createFakeSweepHarness({
      dueRows: [{ org_id: orgId, routine_id: routineId }],
      startDailyError: new DomainError('VY_RUN_BUSY', 409, 'busy'),
      deferBusyResult: {
        action: 'failed',
        reason: 'busy_window_expired',
        run: makeRun(makeUuid('00000001', 1), routineId, `${orgId}:${routineId}`, makeUuid('00000002', 1)),
      },
    });

    const result = await sweepVyRoutines({
      runtime: harness.runtime,
      workerDb: harness.workerDb,
      writer: null,
    });

    expect(result.claimed).toBe(1);
    expect(result.failures).toBe(1);
    expect(result.skipped).toBe(0);
    expect(result.executedModeA).toBe(0);
    expect(harness.deferBusyCalls).toHaveLength(1);
    expect(harness.recordedStepKinds).toEqual([]);
  });

  it('skips sign_ops_pulse step with app_disabled when sign is turned off (#13755)', async () => {
    const orgId = makeUuid('80000000', 3);
    const routineId = makeUuid('20000300', 3);
    const harness = createFakeSweepHarness({
      dueRows: [{ org_id: orgId, routine_id: routineId }],
      coworkerPlan: [
        { stepKey: 'vy_sign_ops', coworkerKey: 'gm', domainRead: 'sign_ops_pulse', actionKind: 'none' },
      ],
      appOn: (_org, mod) => mod !== 'sign',
    });

    const result = await sweepVyRoutines({
      runtime: harness.runtime,
      workerDb: harness.workerDb,
      writer: null,
    });

    expect(result.executedModeA).toBe(1);
    expect(result.failures).toBe(0);
    expect(harness.recordedSteps.some((s) => {
      const detail = s.detail as { reason?: string; domain_read?: string } | undefined;
      return detail?.reason === 'app_disabled' && detail?.domain_read === 'sign_ops_pulse';
    })).toBe(true);
    expect((harness.runtime.query as ReturnType<typeof vi.fn>)).not.toHaveBeenCalledWith(
      'kernel.vy.routine.domain_read_system',
      expect.anything(),
      expect.anything(),
    );
  });

  it('routes sign_ops_pulse through domain_read_system even in Mode A when sign is enabled (#13797)', async () => {
    const orgId = makeUuid('80000000', 4);
    const routineId = makeUuid('20000300', 4);
    const harness = createFakeSweepHarness({
      dueRows: [{ org_id: orgId, routine_id: routineId }],
      coworkerPlan: [
        { stepKey: 'vy_sign_ops', coworkerKey: 'gm', domainRead: 'sign_ops_pulse', actionKind: 'none' },
      ],
      appOn: () => true,
    });

    const result = await sweepVyRoutines({
      runtime: harness.runtime,
      workerDb: harness.workerDb,
      writer: null,
    });

    expect(result.executedModeA).toBe(1);
    expect(result.failures).toBe(0);
    expect((harness.runtime.query as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      'kernel.vy.routine.domain_read_system',
      expect.objectContaining({ domainRead: 'sign_ops_pulse' }),
      expect.objectContaining({ orgId }),
    );
  });

  it('suppresses AI synthesis when finance kill switch is on for finance_cash_risk (#14044)', async () => {
    const orgId = makeUuid('80000000', 5);
    const routineId = makeUuid('20000300', 5);
    const synthesize = vi.fn(async () => ({
      summary: 'should never run',
      tainted: true as const,
      mode: 'open_core_metered_ai' as const,
      tokensUsed: 10,
      costMicrousd: '10',
    }));
    const harness = createFakeSweepHarness({
      dueRows: [{ org_id: orgId, routine_id: routineId }],
      coworkerPlan: [
        { stepKey: 'ly_cash_risk', coworkerKey: 'finance', domainRead: 'finance_cash_risk', actionKind: 'none' },
      ],
      runtimeContext: { killedModules: ['finance'] },
      domainReadResult: {
        recordsReadCount: 2,
        counts: {
          cash_risk_has_data: true,
          cash_risk_band: 'high_risk',
          cash_risk_low_point_amount: '-2000000',
        },
        summary: 'Rủi ro dòng tiền (high_risk): -2000000 VND',
        privateRead: false,
      },
      synthesize,
    });

    const result = await sweepVyRoutines({
      runtime: harness.runtime,
      workerDb: harness.workerDb,
      writer: harness.writer,
    });

    expect(result.executedModeA).toBe(1);
    expect(result.failures).toBe(0);
    expect(synthesize).not.toHaveBeenCalled();
    expect(
      harness.recordedSteps.some((s) => {
        const detail = s.detail as { reason?: string; domain_read?: string } | undefined;
        return detail?.reason === 'kill_switch' && detail?.domain_read === 'finance_cash_risk';
      }),
    ).toBe(true);
  });

  it('executes morning_ops_executive_digest read-only with AI off, AI on, and per-app disablement (#14387)', async () => {
    const plan: VyRoutineView['coworkerPlan'] = [
      { stepKey: 'vy_finance_overview', coworkerKey: 'gm', domainRead: 'finance_overview', actionKind: 'none' },
      { stepKey: 'vy_hr_pulse', coworkerKey: 'gm', domainRead: 'hr_operations_pulse', actionKind: 'none' },
      { stepKey: 'vy_sign_ops', coworkerKey: 'gm', domainRead: 'sign_ops_pulse', actionKind: 'none' },
    ];
    const orgId = makeUuid('80000000', 6);
    const routineId = makeUuid('20000300', 6);

    // 1. AI-off deterministic execution completes all 3 reads, marks privateRead=true, never calls writer or creates tasks.
    const offHarness = createFakeSweepHarness({
      dueRows: [{ org_id: orgId, routine_id: routineId }],
      coworkerPlan: plan,
      appOn: () => true,
    });
    const offRes = await sweepVyRoutines({
      runtime: offHarness.runtime,
      workerDb: offHarness.workerDb,
      writer: null,
    });
    expect(offRes.executedModeA).toBe(1);
    expect(offRes.failures).toBe(0);
    expect(offHarness.runtime.execute).toHaveBeenCalledWith(
      'kernel.vy.routine.finish_run',
      expect.objectContaining({
        status: 'completed',
        executionMode: 'open_core_deterministic',
        privateRead: true,
        tainted: false,
      }),
      expect.objectContaining({ orgId }),
    );
    expect(offHarness.runtime.execute).not.toHaveBeenCalledWith(
      'kernel.task.create_from_routine_run',
      expect.anything(),
      expect.anything(),
    );
    expect(offHarness.runtime.query).toHaveBeenCalledWith(
      'kernel.vy.routine.domain_read',
      expect.objectContaining({ domainRead: 'finance_overview' }),
      expect.anything(),
    );
    expect(offHarness.runtime.query).toHaveBeenCalledWith(
      'kernel.vy.routine.domain_read',
      expect.objectContaining({ domainRead: 'hr_operations_pulse' }),
      expect.anything(),
    );
    expect(offHarness.runtime.query).toHaveBeenCalledWith(
      'kernel.vy.routine.domain_read_system',
      expect.objectContaining({ domainRead: 'sign_ops_pulse' }),
      expect.objectContaining({ orgId }),
    );

    // 2. AI-on execution calls writer once, still routes sign_ops_pulse via domain_read_system, keeps privateRead=true, and creates zero tasks.
    const synthesize = vi.fn(async () => ({
      summary: 'Tổng hợp sáng hoàn tất: 1 mục mở.',
      tainted: true as const,
      mode: 'open_core_metered_ai' as const,
      tokensUsed: 120,
      costMicrousd: '400',
    }));
    const onHarness = createFakeSweepHarness({
      dueRows: [{ org_id: orgId, routine_id: routineId }],
      coworkerPlan: plan,
      appOn: () => true,
      synthesize,
    });
    const onRes = await sweepVyRoutines({
      runtime: onHarness.runtime,
      workerDb: onHarness.workerDb,
      writer: onHarness.writer,
    });
    expect(onRes.executedModeA).toBe(1);
    expect(onRes.failures).toBe(0);
    expect(synthesize).toHaveBeenCalledTimes(1);
    expect(onHarness.runtime.execute).toHaveBeenCalledWith(
      'kernel.vy.routine.finish_run',
      expect.objectContaining({
        status: 'completed',
        executionMode: 'open_core_metered_ai',
        privateRead: true,
        tainted: true,
        aiTokensUsed: 120,
        aiCostMicrousd: '400',
      }),
      expect.objectContaining({ orgId }),
    );
    expect(onHarness.runtime.query).toHaveBeenCalledWith(
      'kernel.vy.routine.domain_read',
      expect.objectContaining({ domainRead: 'finance_overview' }),
      expect.anything(),
    );
    expect(onHarness.runtime.query).toHaveBeenCalledWith(
      'kernel.vy.routine.domain_read',
      expect.objectContaining({ domainRead: 'hr_operations_pulse' }),
      expect.anything(),
    );
    expect(onHarness.runtime.query).toHaveBeenCalledWith(
      'kernel.vy.routine.domain_read_system',
      expect.objectContaining({ domainRead: 'sign_ops_pulse' }),
      expect.objectContaining({ orgId }),
    );
    expect(onHarness.runtime.execute).not.toHaveBeenCalledWith(
      'kernel.task.create_from_routine_run',
      expect.anything(),
      expect.anything(),
    );

    // 3. Disabling hr skips only hr_operations_pulse while finance_overview and sign_ops_pulse still run.
    const partialAppHarness = createFakeSweepHarness({
      dueRows: [{ org_id: orgId, routine_id: routineId }],
      coworkerPlan: plan,
      appOn: (_org, mod) => mod !== 'hr',
    });
    const partialRes = await sweepVyRoutines({
      runtime: partialAppHarness.runtime,
      workerDb: partialAppHarness.workerDb,
      writer: null,
    });
    expect(partialRes.executedModeA).toBe(1);
    expect(partialRes.failures).toBe(0);
    expect(
      partialAppHarness.recordedSteps.some((s) => {
        const detail = s.detail as { reason?: string; domain_read?: string } | undefined;
        return detail?.reason === 'app_disabled' && detail?.domain_read === 'hr_operations_pulse';
      }),
    ).toBe(true);
    expect(partialAppHarness.runtime.query).toHaveBeenCalledWith(
      'kernel.vy.routine.domain_read',
      expect.objectContaining({ domainRead: 'finance_overview' }),
      expect.anything(),
    );
    expect(partialAppHarness.runtime.query).toHaveBeenCalledWith(
      'kernel.vy.routine.domain_read_system',
      expect.objectContaining({ domainRead: 'sign_ops_pulse' }),
      expect.objectContaining({ orgId }),
    );
  });

  it('executes monthly_ops_close_pulse read-only with AI off, AI on, and per-app disablement (#14503)', async () => {
    const plan: VyRoutineView['coworkerPlan'] = [
      { stepKey: 'vy_month_close', coworkerKey: 'gm', domainRead: 'finance_month_close_status', actionKind: 'none' },
      { stepKey: 'vy_hr_pulse', coworkerKey: 'gm', domainRead: 'hr_operations_pulse', actionKind: 'none' },
      { stepKey: 'vy_sign_ops', coworkerKey: 'gm', domainRead: 'sign_ops_pulse', actionKind: 'none' },
    ];
    const orgId = makeUuid('80000000', 7);
    const routineId = makeUuid('20000300', 7);

    // 1. AI-off deterministic execution completes all 3 reads, marks privateRead=true, never calls writer or creates tasks.
    const offHarness = createFakeSweepHarness({
      dueRows: [{ org_id: orgId, routine_id: routineId }],
      coworkerPlan: plan,
      appOn: () => true,
    });
    const offRes = await sweepVyRoutines({
      runtime: offHarness.runtime,
      workerDb: offHarness.workerDb,
      writer: null,
    });
    expect(offRes.executedModeA).toBe(1);
    expect(offRes.failures).toBe(0);
    expect(offHarness.runtime.execute).toHaveBeenCalledWith(
      'kernel.vy.routine.finish_run',
      expect.objectContaining({
        status: 'completed',
        executionMode: 'open_core_deterministic',
        privateRead: true,
        tainted: false,
      }),
      expect.objectContaining({ orgId }),
    );
    expect(offHarness.runtime.execute).not.toHaveBeenCalledWith(
      'kernel.task.create_from_routine_run',
      expect.anything(),
      expect.anything(),
    );
    expect(offHarness.runtime.query).toHaveBeenCalledWith(
      'kernel.vy.routine.domain_read',
      expect.objectContaining({ domainRead: 'finance_month_close_status' }),
      expect.anything(),
    );
    expect(offHarness.runtime.query).toHaveBeenCalledWith(
      'kernel.vy.routine.domain_read',
      expect.objectContaining({ domainRead: 'hr_operations_pulse' }),
      expect.anything(),
    );
    expect(offHarness.runtime.query).toHaveBeenCalledWith(
      'kernel.vy.routine.domain_read_system',
      expect.objectContaining({ domainRead: 'sign_ops_pulse' }),
      expect.objectContaining({ orgId }),
    );

    // 2. AI-on execution calls writer once, still routes sign_ops_pulse via domain_read_system, keeps privateRead=true, and creates zero tasks.
    const synthesize = vi.fn(async () => ({
      summary: 'Chốt sổ đầu tháng hoàn tất: 1 mục mở.',
      tainted: true as const,
      mode: 'open_core_metered_ai' as const,
      tokensUsed: 140,
      costMicrousd: '500',
    }));
    const onHarness = createFakeSweepHarness({
      dueRows: [{ org_id: orgId, routine_id: routineId }],
      coworkerPlan: plan,
      appOn: () => true,
      synthesize,
    });
    const onRes = await sweepVyRoutines({
      runtime: onHarness.runtime,
      workerDb: onHarness.workerDb,
      writer: onHarness.writer,
    });
    expect(onRes.executedModeA).toBe(1);
    expect(onRes.failures).toBe(0);
    expect(synthesize).toHaveBeenCalledTimes(1);
    expect(onHarness.runtime.execute).toHaveBeenCalledWith(
      'kernel.vy.routine.finish_run',
      expect.objectContaining({
        status: 'completed',
        executionMode: 'open_core_metered_ai',
        privateRead: true,
        tainted: true,
        aiTokensUsed: 140,
        aiCostMicrousd: '500',
      }),
      expect.objectContaining({ orgId }),
    );
    expect(onHarness.runtime.query).toHaveBeenCalledWith(
      'kernel.vy.routine.domain_read',
      expect.objectContaining({ domainRead: 'finance_month_close_status' }),
      expect.anything(),
    );
    expect(onHarness.runtime.query).toHaveBeenCalledWith(
      'kernel.vy.routine.domain_read',
      expect.objectContaining({ domainRead: 'hr_operations_pulse' }),
      expect.anything(),
    );
    expect(onHarness.runtime.query).toHaveBeenCalledWith(
      'kernel.vy.routine.domain_read_system',
      expect.objectContaining({ domainRead: 'sign_ops_pulse' }),
      expect.objectContaining({ orgId }),
    );
    expect(onHarness.runtime.execute).not.toHaveBeenCalledWith(
      'kernel.task.create_from_routine_run',
      expect.anything(),
      expect.anything(),
    );

    // 3. Disabling hr skips only hr_operations_pulse while finance_month_close_status and sign_ops_pulse still run.
    const partialAppHarness = createFakeSweepHarness({
      dueRows: [{ org_id: orgId, routine_id: routineId }],
      coworkerPlan: plan,
      appOn: (_org, mod) => mod !== 'hr',
    });
    const partialRes = await sweepVyRoutines({
      runtime: partialAppHarness.runtime,
      workerDb: partialAppHarness.workerDb,
      writer: null,
    });
    expect(partialRes.executedModeA).toBe(1);
    expect(partialRes.failures).toBe(0);
    expect(
      partialAppHarness.recordedSteps.some((s) => {
        const detail = s.detail as { reason?: string; domain_read?: string } | undefined;
        return detail?.reason === 'app_disabled' && detail?.domain_read === 'hr_operations_pulse';
      }),
    ).toBe(true);
    expect(partialAppHarness.runtime.query).toHaveBeenCalledWith(
      'kernel.vy.routine.domain_read',
      expect.objectContaining({ domainRead: 'finance_month_close_status' }),
      expect.anything(),
    );
    expect(partialAppHarness.runtime.query).toHaveBeenCalledWith(
      'kernel.vy.routine.domain_read_system',
      expect.objectContaining({ domainRead: 'sign_ops_pulse' }),
      expect.objectContaining({ orgId }),
    );
  });

  it('executes weekly_compliance_and_contracts_check read-only with AI off, AI on, and per-app disablement (#14532)', async () => {
    const plan: VyRoutineView['coworkerPlan'] = [
      { stepKey: 'vy_tax_calendar', coworkerKey: 'gm', domainRead: 'finance_tax_calendar_readiness', actionKind: 'none' },
      { stepKey: 'vy_hr_pulse', coworkerKey: 'gm', domainRead: 'hr_operations_pulse', actionKind: 'none' },
      { stepKey: 'vy_sign_ops', coworkerKey: 'gm', domainRead: 'sign_ops_pulse', actionKind: 'none' },
    ];
    const orgId = makeUuid('80000000', 8);
    const routineId = makeUuid('20000300', 8);

    // 1. AI-off deterministic execution completes all 3 reads, marks privateRead=true, never creates tasks.
    const offHarness = createFakeSweepHarness({
      dueRows: [{ org_id: orgId, routine_id: routineId }],
      coworkerPlan: plan,
      appOn: () => true,
    });
    const offRes = await sweepVyRoutines({
      runtime: offHarness.runtime,
      workerDb: offHarness.workerDb,
      writer: null,
    });
    expect(offRes.executedModeA).toBe(1);
    expect(offRes.failures).toBe(0);
    expect(offHarness.runtime.execute).toHaveBeenCalledWith(
      'kernel.vy.routine.finish_run',
      expect.objectContaining({
        status: 'completed',
        executionMode: 'open_core_deterministic',
        privateRead: true,
        tainted: false,
      }),
      expect.objectContaining({ orgId }),
    );
    expect(offHarness.runtime.execute).not.toHaveBeenCalledWith(
      'kernel.task.create_from_routine_run',
      expect.anything(),
      expect.anything(),
    );
    expect(offHarness.runtime.query).toHaveBeenCalledWith(
      'kernel.vy.routine.domain_read',
      expect.objectContaining({ domainRead: 'finance_tax_calendar_readiness' }),
      expect.anything(),
    );
    expect(offHarness.runtime.query).toHaveBeenCalledWith(
      'kernel.vy.routine.domain_read',
      expect.objectContaining({ domainRead: 'hr_operations_pulse' }),
      expect.anything(),
    );
    expect(offHarness.runtime.query).toHaveBeenCalledWith(
      'kernel.vy.routine.domain_read_system',
      expect.objectContaining({ domainRead: 'sign_ops_pulse' }),
      expect.objectContaining({ orgId }),
    );

    // 2. AI-on execution calls writer once, still routes sign_ops_pulse via domain_read_system, keeps privateRead=true, and creates zero tasks.
    const synthesize = vi.fn(async () => ({
      summary: 'Kiểm tra tuân thủ đầu tuần hoàn tất: 1 mục thuế nhà thầu đang mở.',
      tainted: true as const,
      mode: 'open_core_metered_ai' as const,
      tokensUsed: 150,
      costMicrousd: '520',
    }));
    const onHarness = createFakeSweepHarness({
      dueRows: [{ org_id: orgId, routine_id: routineId }],
      coworkerPlan: plan,
      appOn: () => true,
      synthesize,
    });
    const onRes = await sweepVyRoutines({
      runtime: onHarness.runtime,
      workerDb: onHarness.workerDb,
      writer: onHarness.writer,
    });
    expect(onRes.executedModeA).toBe(1);
    expect(onRes.failures).toBe(0);
    expect(synthesize).toHaveBeenCalledTimes(1);
    expect(onHarness.runtime.execute).toHaveBeenCalledWith(
      'kernel.vy.routine.finish_run',
      expect.objectContaining({
        status: 'completed',
        executionMode: 'open_core_metered_ai',
        privateRead: true,
        tainted: true,
        aiTokensUsed: 150,
        aiCostMicrousd: '520',
      }),
      expect.objectContaining({ orgId }),
    );
    expect(onHarness.runtime.query).toHaveBeenCalledWith(
      'kernel.vy.routine.domain_read',
      expect.objectContaining({ domainRead: 'finance_tax_calendar_readiness' }),
      expect.anything(),
    );
    expect(onHarness.runtime.query).toHaveBeenCalledWith(
      'kernel.vy.routine.domain_read',
      expect.objectContaining({ domainRead: 'hr_operations_pulse' }),
      expect.anything(),
    );
    expect(onHarness.runtime.query).toHaveBeenCalledWith(
      'kernel.vy.routine.domain_read_system',
      expect.objectContaining({ domainRead: 'sign_ops_pulse' }),
      expect.objectContaining({ orgId }),
    );
    expect(onHarness.runtime.execute).not.toHaveBeenCalledWith(
      'kernel.task.create_from_routine_run',
      expect.anything(),
      expect.anything(),
    );

    // 3. Disabling finance skips only finance_tax_calendar_readiness while hr_operations_pulse and sign_ops_pulse still run.
    const partialAppHarness = createFakeSweepHarness({
      dueRows: [{ org_id: orgId, routine_id: routineId }],
      coworkerPlan: plan,
      appOn: (_org, mod) => mod !== 'finance',
    });
    const partialRes = await sweepVyRoutines({
      runtime: partialAppHarness.runtime,
      workerDb: partialAppHarness.workerDb,
      writer: null,
    });
    expect(partialRes.executedModeA).toBe(1);
    expect(partialRes.failures).toBe(0);
    expect(
      partialAppHarness.recordedSteps.some((s) => {
        const detail = s.detail as { reason?: string; domain_read?: string } | undefined;
        return detail?.reason === 'app_disabled' && detail?.domain_read === 'finance_tax_calendar_readiness';
      }),
    ).toBe(true);
    expect(partialAppHarness.runtime.query).toHaveBeenCalledWith(
      'kernel.vy.routine.domain_read',
      expect.objectContaining({ domainRead: 'hr_operations_pulse' }),
      expect.anything(),
    );
    expect(partialAppHarness.runtime.query).toHaveBeenCalledWith(
      'kernel.vy.routine.domain_read_system',
      expect.objectContaining({ domainRead: 'sign_ops_pulse' }),
      expect.objectContaining({ orgId }),
    );
  });
});
