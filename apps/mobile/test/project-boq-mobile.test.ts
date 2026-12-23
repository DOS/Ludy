// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Mobile Project BOQ Budget Lines, Variance Tracking, Cost-Line Pickers,
// and Click-Only Metered @Vy BOQ Advisor (issue #12053, Wave 38B Slice 2).

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import type { StepUpGate } from '../src/auth/step-up.ts';
import type { KeyValue } from '../src/auth/vault.ts';
import { MESSAGES } from '../src/i18n.ts';
import { disconnectDeviceAndWipe, wipeLocalMobileData } from '../src/screens/account/model.ts';
import {
  MAX_CACHED_BOQ_LINES,
  MAX_CACHED_BOQ_PROJECTS,
  bindBoqCacheSessionWipe,
  createTeamworkBoqCache,
  sanitizeProjectBoqSnapshot,
  type BoqSessionLifecycleSource,
  type CachedBoqLine,
  type CachedProjectBoqSnapshot,
} from '../src/screens/teamwork/boq-cache.ts';
import {
  applyBoqRetagSuggestionsOnServer,
  applyBoqStarterRowsOnServer,
  buildBoqEditPatch,
  computeBoqLineVarianceMetrics,
  computeBoqProgressBarWidthPct,
  computeBoqUtilizationPct,
  countBoqLinesByFilter,
  createBoqActionLock,
  createBoqLineOnServer,
  createBoqRequestFence,
  deriveBudgetLineDisplayStatus,
  filterBoqLines,
  groupBoqRetagSuggestionsByLine,
  loadBoqPickerOptions,
  loadProjectBoqFromServer,
  purgeBoqCacheOnError,
  requestVyBoqAdviceOnServer,
  shouldMirrorBoqRevisedFromPlanned,
  sumBoqMoneyStrings,
  updateBoqLineOnServer,
  validateBoqAlertThresholdPct,
  validateBoqCode,
  validateBoqMoneyInput,
  validateBoqName,
  type BoqClient,
  type BoqEditBaseline,
  type BoqVyAdviseApiResult,
  type BoqVyRetagSuggestion,
} from '../src/screens/teamwork/boq-model.ts';
import { sanitizeProjectFieldOpsSnapshot } from '../src/screens/teamwork/field-ops-cache.ts';
import {
  acceptWorkOrderOnServer,
  createCashAdvanceOnServer,
  issueProjectMaterialOnServer,
  loadProjectFieldOpsFromServer,
  settleCashAdvanceExpenseOnServer,
  syncWorkOrderDetailIntoSnapshot,
  type FieldOpsClient,
} from '../src/screens/teamwork/field-ops-model.ts';
import { TEAMWORK_BOQ_MESSAGES } from '../src/screens/teamwork/i18n-boq.ts';

function memoryKeyValue(): KeyValue & { data: Map<string, string>; removed: string[] } {
  const data = new Map<string, string>();
  const removed: string[] = [];
  return {
    data,
    removed,
    async get(key) {
      return data.get(key) ?? null;
    },
    async set(key, value) {
      data.set(key, value);
    },
    async remove(key) {
      removed.push(key);
      data.delete(key);
    },
  };
}

function fakeCrypto(seed = 1) {
  let n = seed;
  return {
    randomBytes(len: number): Uint8Array {
      n += 1;
      const out = new Uint8Array(len);
      for (let i = 0; i < len; i += 1) {
        out[i] = (n * 31 + i * 17) & 0xff;
      }
      return out;
    },
  };
}

function allowStepUp(): StepUpGate {
  return {
    confirm: vi.fn(async () => true),
    run: vi.fn(async (_prompt, action) => ({ ok: true as const, value: await action() })),
    reset: vi.fn(),
  };
}

function makeBoqLine(overrides: Partial<CachedBoqLine> = {}): CachedBoqLine {
  return {
    id: overrides.id ?? 'line-1',
    projectId: overrides.projectId ?? 'proj-1',
    code: overrides.code ?? 'MAT-01',
    name: overrides.name ?? 'Structural steel',
    category: overrides.category ?? 'materials',
    unit: overrides.unit ?? 'ton',
    plannedQuantity: overrides.plannedQuantity ?? '10',
    plannedUnitRate: overrides.plannedUnitRate ?? '15000000.0000',
    plannedAmount: overrides.plannedAmount ?? '150000000.0000',
    revisedAmount: overrides.revisedAmount ?? '150000000.0000',
    currency: overrides.currency ?? 'VND',
    changeOrderId: overrides.changeOrderId ?? null,
    sourceKind: overrides.sourceKind ?? 'manual',
    alertThresholdPct: overrides.alertThresholdPct ?? 80,
    status: overrides.status ?? 'active',
    sortOrder: overrides.sortOrder ?? 10,
    note: overrides.note ?? null,
    actualExpenseAmount: overrides.actualExpenseAmount ?? '60000000.0000',
    actualMaterialAmount: overrides.actualMaterialAmount ?? '30000000.0000',
    actualAmount: overrides.actualAmount ?? '90000000.0000',
    committedWorkOrderAmount: overrides.committedWorkOrderAmount ?? '20000000.0000',
    committedAdvanceAmount: overrides.committedAdvanceAmount ?? '10000000.0000',
    committedAmount: overrides.committedAmount ?? '30000000.0000',
    totalExposureAmount: overrides.totalExposureAmount ?? '120000000.0000',
    remainingAmount: overrides.remainingAmount ?? '30000000.0000',
    varianceAmount: overrides.varianceAmount ?? '-30000000.0000',
    actualUtilizationPct: overrides.actualUtilizationPct ?? '60.00',
    exposureUtilizationPct: overrides.exposureUtilizationPct ?? '80.00',
    varianceStatus: overrides.varianceStatus ?? 'warning',
    expenseCount: overrides.expenseCount ?? 2,
    materialIssueCount: overrides.materialIssueCount ?? 1,
    openWorkOrderCount: overrides.openWorkOrderCount ?? 1,
    openAdvanceCount: overrides.openAdvanceCount ?? 1,
    updatedAt: overrides.updatedAt ?? '2026-12-20T08:00:00.000Z',
  };
}

function makeBoqSnapshot(
  projectId = 'proj-1',
  overrides: Partial<CachedProjectBoqSnapshot> = {},
): CachedProjectBoqSnapshot {
  return {
    projectId,
    projectName: overrides.projectName ?? `Project ${projectId}`,
    projectCurrency: overrides.projectCurrency ?? 'VND',
    savedAt: overrides.savedAt ?? 1_760_000_000_000,
    canManage: overrides.canManage ?? true,
    canWrite: overrides.canWrite ?? true,
    lines: overrides.lines ?? [makeBoqLine({ projectId })],
    linesTotal: overrides.linesTotal ?? (overrides.lines?.length ?? 1),
    linesTruncated: overrides.linesTruncated ?? false,
    unallocated: overrides.unallocated ?? {
      laborCostAmount: '0.0000',
      actualExpenseAmount: '5000000.0000',
      actualMaterialAmount: '0.0000',
      actualAmount: '5000000.0000',
      committedWorkOrderAmount: '0.0000',
      committedAdvanceAmount: '0.0000',
      committedAmount: '0.0000',
      totalExposureAmount: '5000000.0000',
      expenseCount: 1,
      materialIssueCount: 0,
      openWorkOrderCount: 0,
      openAdvanceCount: 0,
    },
    totals: overrides.totals ?? {
      plannedTotal: '150000000.0000',
      revisedTotal: '150000000.0000',
      laborCostTotal: '0.0000',
      actualExpenseTotal: '65000000.0000',
      actualMaterialTotal: '30000000.0000',
      actualTotal: '95000000.0000',
      committedWorkOrderTotal: '20000000.0000',
      committedAdvanceTotal: '10000000.0000',
      committedTotal: '30000000.0000',
      totalExposureTotal: '125000000.0000',
      remainingTotal: '25000000.0000',
      varianceTotal: '-25000000.0000',
      activeLineCount: 1,
      lockedLineCount: 0,
      overBudgetLineCount: 0,
      warningLineCount: 1,
      projectBudgetAmount: '200000000.0000',
      budgetAllocationDelta: '-50000000.0000',
    },
  };
}

describe('BOQ pure BigInt decimal math & validators', () => {
  it('computes exact variance, remaining, utilization, and 5-state display status with zero float drift', () => {
    // Large 14-digit decimal amounts beyond IEEE-754 safe integer precision for 4-decimal math.
    const healthy = computeBoqLineVarianceMetrics({
      revisedAmount: '90000000000000.0000',
      actualAmount: '30000000000000.1234',
      committedAmount: '15000000000000.2345',
      alertThresholdPct: 80,
    });
    expect(healthy.totalExposureAmount).toBe('45000000000000.3579');
    expect(healthy.remainingAmount).toBe('44999999999999.6421');
    // Kernel formula: varianceAmount = revisedAmount - actualAmount
    expect(healthy.varianceAmount).toBe('59999999999999.8766');
    expect(healthy.exposureUtilizationPct).toBe('50.00');
    expect(healthy.varianceStatus).toBe('healthy');
    expect(healthy.displayStatus).toBe('under');
    expect(healthy.progressBarPct).toBe(50);

    const warning = computeBoqLineVarianceMetrics({
      revisedAmount: '100000000',
      actualAmount: '50000000',
      committedAmount: '30000000',
      alertThresholdPct: 80,
    });
    expect(warning.exposureUtilizationPct).toBe('80.00');
    expect(warning.varianceStatus).toBe('warning');
    expect(warning.displayStatus).toBe('warning');

    const overCommitted = computeBoqLineVarianceMetrics({
      revisedAmount: '100000000',
      actualAmount: '80000000',
      committedAmount: '35000000',
      alertThresholdPct: 80,
    });
    expect(overCommitted.remainingAmount).toBe('-15000000');
    expect(overCommitted.varianceAmount).toBe('20000000');
    expect(overCommitted.varianceStatus).toBe('over_budget');
    expect(overCommitted.displayStatus).toBe('over_committed');
    expect(overCommitted.progressBarPct).toBe(100);

    const overActual = computeBoqLineVarianceMetrics({
      revisedAmount: '100000000',
      actualAmount: '105000000',
      committedAmount: '10000000',
      alertThresholdPct: 80,
    });
    expect(overActual.varianceAmount).toBe('-5000000');
    expect(overActual.varianceStatus).toBe('over_budget');
    expect(overActual.displayStatus).toBe('over_budget');
    expect(overActual.progressBarPct).toBe(100);

    const noBudget = computeBoqLineVarianceMetrics({
      revisedAmount: '0',
      actualAmount: '0',
      committedAmount: '0',
      alertThresholdPct: 80,
    });
    expect(noBudget.exposureUtilizationPct).toBeNull();
    expect(noBudget.varianceStatus).toBe('no_budget');
    expect(noBudget.displayStatus).toBe('no_budget');
    expect(noBudget.progressBarPct).toBe(0);
  });

  it('rounds utilization percentages half-up and clamps progress bar widths strictly in [0, 100]', () => {
    expect(computeBoqUtilizationPct('1', '3')).toBe('33.33');
    expect(computeBoqUtilizationPct('2', '3')).toBe('66.67');
    expect(computeBoqUtilizationPct('50', '0')).toBeNull();
    expect(computeBoqProgressBarWidthPct(null)).toBe(0);
    expect(computeBoqProgressBarWidthPct('-5.00')).toBe(0);
    expect(computeBoqProgressBarWidthPct('84.50')).toBe(85);
    expect(computeBoqProgressBarWidthPct('189.99')).toBe(100);
    expect(
      deriveBudgetLineDisplayStatus({
        varianceStatus: 'over_budget',
        actualAmount: '100',
        revisedAmount: '100',
      }),
    ).toBe('over_committed');
    expect(sumBoqMoneyStrings(['1000.1234', '2000.8766', '0.5'])).toBe('3001.5');
  });

  it('validates BOQ codes, names, thresholds, and non-negative currency inputs', () => {
    expect(validateBoqCode(' MAT-01 ')).toEqual({ ok: true, value: 'MAT-01' });
    expect(validateBoqCode('')).toEqual({ ok: false });
    expect(validateBoqCode('A'.repeat(33))).toEqual({ ok: false });
    expect(validateBoqCode('BAD\u0000CODE')).toEqual({ ok: false });

    expect(validateBoqName(' Steel ')).toEqual({ ok: true, value: 'Steel' });
    expect(validateBoqName('   ')).toEqual({ ok: false });

    expect(validateBoqAlertThresholdPct('')).toEqual({ ok: true, value: 80 });
    expect(validateBoqAlertThresholdPct('95')).toEqual({ ok: true, value: 95 });
    expect(validateBoqAlertThresholdPct('0')).toEqual({ ok: false });
    expect(validateBoqAlertThresholdPct('201')).toEqual({ ok: false });
    expect(validateBoqAlertThresholdPct('80.5')).toEqual({ ok: false });

    expect(validateBoqMoneyInput('0', 'VND', 'vi')).toEqual({ ok: true, value: '0' });
    expect(validateBoqMoneyInput('150.000.000', 'VND', 'vi')).toEqual({
      ok: true,
      value: '150000000',
    });
    expect(validateBoqMoneyInput('1500.000', 'VND', 'vi')).toEqual({ ok: false });
    expect(validateBoqMoneyInput('12.50', 'VND', 'en')).toEqual({ ok: false });
    expect(validateBoqMoneyInput('1,250.50', 'USD', 'en')).toEqual({
      ok: true,
      value: '1250.5',
    });
    expect(validateBoqMoneyInput('1.250,75', 'EUR', 'vi')).toEqual({
      ok: true,
      value: '1250.75',
    });
    expect(validateBoqMoneyInput('12,345', 'USD', 'vi')).toEqual({
      ok: true,
      value: '12.345',
    });
    expect(validateBoqMoneyInput('-500', 'VND', 'vi')).toEqual({ ok: false });
  });

  it('filters and counts BOQ lines accurately', () => {
    const lines = [
      makeBoqLine({ id: 'l1', status: 'active', varianceStatus: 'healthy' }),
      makeBoqLine({ id: 'l2', status: 'active', varianceStatus: 'warning' }),
      makeBoqLine({ id: 'l3', status: 'locked', varianceStatus: 'over_budget' }),
      makeBoqLine({ id: 'l4', status: 'archived', varianceStatus: 'over_budget' }),
    ];
    expect(countBoqLinesByFilter(lines)).toEqual({
      all: 4,
      active: 3,
      attention: 2,
      archived: 1,
    });
    expect(filterBoqLines(lines, 'attention').map((l) => l.id)).toEqual(['l2', 'l3']);
    expect(filterBoqLines(lines, 'archived').map((l) => l.id)).toEqual(['l4']);
  });

  it('mirrors planned edits into revised when untouched and preserves explicit revised keep', () => {
    const unrevisedBaseline: BoqEditBaseline = {
      code: 'MAT-01',
      name: 'Steel',
      category: 'materials',
      unit: 'kg',
      plannedAmount: '100',
      revisedAmount: '100',
      baselinePlannedRaw: '100.0000',
      baselineRevisedRaw: '100.0000',
      changeOrderId: null,
      thresholdPct: '80',
      note: '',
    };

    // Case 1: untouched line with no prior revision mirrors planned edits into revised.
    expect(
      shouldMirrorBoqRevisedFromPlanned({ baseline: unrevisedBaseline, revisedTouched: false }),
    ).toBe(true);
    const mirroredPatch = buildBoqEditPatch({
      baseline: unrevisedBaseline,
      draft: { ...unrevisedBaseline, plannedAmount: '200', revisedAmount: '200' },
      revisedTouched: false,
    });
    expect(mirroredPatch).toEqual({ plannedAmount: '200' });

    // Case 2: manager edits planned to 200 and explicitly keeps revised at 100 (revisedTouched=true).
    expect(
      shouldMirrorBoqRevisedFromPlanned({ baseline: unrevisedBaseline, revisedTouched: true }),
    ).toBe(false);
    const keepRevisedPatch = buildBoqEditPatch({
      baseline: unrevisedBaseline,
      draft: { ...unrevisedBaseline, plannedAmount: '200', revisedAmount: '100' },
      revisedTouched: true,
    });
    expect(keepRevisedPatch).toEqual({ plannedAmount: '200', revisedAmount: '100' });

    // Case 3: line with prior revision (planned 100 != revised 120) does not mirror planned into revised.
    const revisedBaseline: BoqEditBaseline = {
      ...unrevisedBaseline,
      revisedAmount: '120',
      baselineRevisedRaw: '120.0000',
    };
    expect(
      shouldMirrorBoqRevisedFromPlanned({ baseline: revisedBaseline, revisedTouched: false }),
    ).toBe(false);
    expect(
      buildBoqEditPatch({
        baseline: revisedBaseline,
        draft: { ...revisedBaseline, plannedAmount: '110' },
        revisedTouched: false,
      }),
    ).toEqual({ plannedAmount: '110' });
    expect(
      buildBoqEditPatch({
        baseline: revisedBaseline,
        draft: { ...revisedBaseline, revisedAmount: '130' },
        revisedTouched: true,
      }),
    ).toEqual({ revisedAmount: '130' });

    // Case 4: line created from a change order has planned == revised AND changeOrderId set;
    // kernel treats it as prior revision and does NOT auto-sync revised from planned.
    const changeOrderBaseline: BoqEditBaseline = {
      ...unrevisedBaseline,
      changeOrderId: 'co-1',
    };
    expect(
      shouldMirrorBoqRevisedFromPlanned({ baseline: changeOrderBaseline, revisedTouched: false }),
    ).toBe(false);
    expect(
      buildBoqEditPatch({
        baseline: changeOrderBaseline,
        draft: { ...changeOrderBaseline, plannedAmount: '200' },
        revisedTouched: false,
      }),
    ).toEqual({ plannedAmount: '200' });
    expect(
      buildBoqEditPatch({
        baseline: changeOrderBaseline,
        draft: { ...changeOrderBaseline, plannedAmount: '200', revisedAmount: '200' },
        revisedTouched: true,
      }),
    ).toEqual({ plannedAmount: '200', revisedAmount: '200' });
  });
});

describe('BOQ Keychain cache scoping, LRU, epoch isolation, and session wipe', () => {
  it('isolates snapshots by serverUrl, orgId, userId and enforces LRU & line limits', async () => {
    const kv = memoryKeyValue();
    const cache = createTeamworkBoqCache(kv);
    const scopeA = {
      serverUrl: 'https://ludy.example',
      orgId: 'org-a',
      orgSlug: 'acme',
      userId: 'user-1',
    };

    for (let i = 1; i <= MAX_CACHED_BOQ_PROJECTS + 2; i += 1) {
      await cache.saveProject(
        scopeA,
        makeBoqSnapshot(`proj-${i}`, { savedAt: 1_760_000_000_000 + i * 1000 }),
      );
    }

    const loadedA = await cache.load(scopeA);
    expect(loadedA?.projects).toHaveLength(MAX_CACHED_BOQ_PROJECTS);
    expect(loadedA?.projects[0]?.projectId).toBe(`proj-${MAX_CACHED_BOQ_PROJECTS + 2}`);
    expect(await cache.loadProject(scopeA, 'proj-1')).toBeNull();

    // Wrong org, wrong user, or wrong server cannot read cached snapshot.
    expect(
      await cache.load({ serverUrl: 'https://ludy.example', orgId: 'org-b', userId: 'user-1' }),
    ).toBeNull();
    expect(
      await cache.load({ serverUrl: 'https://ludy.example', orgId: 'org-a', userId: 'user-2' }),
    ).toBeNull();
    expect(
      await cache.load({ serverUrl: 'https://other.example', orgId: 'org-a', userId: 'user-1' }),
    ).toBeNull();

    // Verified slug lookup works for matching user and rejects other users.
    expect(
      (await cache.loadByVerifiedSlug('https://ludy.example', 'acme', 'user-1'))?.orgId,
    ).toBe('org-a');
    expect(await cache.loadByVerifiedSlug('https://ludy.example', 'acme', 'user-2')).toBeNull();

    // Line sanitizer clips safely to MAX_CACHED_BOQ_LINES.
    const manyLines = Array.from({ length: MAX_CACHED_BOQ_LINES + 5 }, (_, idx) =>
      makeBoqLine({ id: `l-${idx}`, code: `C-${idx}` }),
    );
    const sanitized = sanitizeProjectBoqSnapshot(makeBoqSnapshot('proj-big', { lines: manyLines }));
    expect(sanitized?.lines).toHaveLength(MAX_CACHED_BOQ_LINES);
    expect(sanitized?.linesTruncated).toBe(true);
  });

  it('cancels stale saveProject writes across clear() epoch bumps and purges on 401/403', async () => {
    const kv = memoryKeyValue();
    const cache = createTeamworkBoqCache(kv);
    const scope = {
      serverUrl: 'https://ludy.example',
      orgId: 'org-a',
      orgSlug: 'acme',
      userId: 'user-1',
    };

    const startEpoch = cache.epoch();
    await cache.clear();
    const rejected = await cache.saveProject(scope, makeBoqSnapshot('proj-1'), {
      expectedEpoch: startEpoch,
    });
    expect(rejected).toBeNull();
    expect(await cache.load(scope)).toBeNull();

    await cache.saveProject(scope, makeBoqSnapshot('proj-1'));
    await cache.saveProject(scope, makeBoqSnapshot('proj-2'));

    expect(
      await purgeBoqCacheOnError({
        kind: 'forbidden',
        cache,
        scope,
        projectId: 'proj-1',
      }),
    ).toBe('project');
    expect(await cache.loadProject(scope, 'proj-1')).toBeNull();
    expect(await cache.loadProject(scope, 'proj-2')).not.toBeNull();

    expect(
      await purgeBoqCacheOnError({
        kind: 'auth',
        cache,
        scope,
        projectId: 'proj-2',
      }),
    ).toBe('scope');
    expect(await cache.load(scope)).toBeNull();

    // MODULE_OFF (kernel app gate 404) classifies as module-disabled and purges full scope.
    await cache.saveProject(scope, makeBoqSnapshot('proj-1'));
    await cache.saveProject(scope, makeBoqSnapshot('proj-2'));
    const moduleOffClient = {
      projects: {
        budgetLines: {
          list: vi.fn(async () => {
            throw Object.assign(new Error('Module off'), { status: 404, code: 'MODULE_OFF' });
          }),
          varianceSummary: vi.fn(async () => {
            throw Object.assign(new Error('Module off'), { status: 404, code: 'MODULE_OFF' });
          }),
        },
      },
    } as unknown as BoqClient;
    const modOffRes = await loadProjectBoqFromServer({
      client: moduleOffClient,
      projectId: 'proj-1',
      projectName: 'Site Alpha',
    });
    expect(modOffRes).toEqual({
      ok: false,
      kind: 'module-disabled',
      code: 'MODULE_OFF',
      message: 'Module off',
    });
    if (!modOffRes.ok) {
      expect(
        await purgeBoqCacheOnError({
          kind: modOffRes.kind,
          cache,
          scope,
          projectId: 'proj-1',
        }),
      ).toBe('scope');
    }
    expect(await cache.load(scope)).toBeNull();
  });

  it('wipes BOQ cache on org switch, user switch, sign-out, and device disconnect', async () => {
    const kv = memoryKeyValue();
    const cache = createTeamworkBoqCache(kv);
    let currentState: SessionState = {
      status: 'active',
      serverUrl: 'https://ludy.example',
      orgSlug: 'org-1',
    };
    let currentUser: string | null = null;
    const listeners = new Set<() => void>();
    const source: BoqSessionLifecycleSource = {
      state: () => currentState,
      boundUserId: () => currentUser,
      subscribe: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };
    const onClear = vi.fn();
    const unsub = bindBoqCacheSessionWipe(source, cache, onClear);

    // Initial null -> user-1 bind should NOT clear cache.
    currentUser = 'user-1';
    for (const fn of listeners) fn();
    expect(onClear).not.toHaveBeenCalled();

    // Switching org clears immediately.
    currentState = {
      status: 'active',
      serverUrl: 'https://ludy.example',
      orgSlug: 'org-2',
    };
    for (const fn of listeners) fn();
    expect(onClear).toHaveBeenCalledTimes(1);

    // Signing out clears again.
    currentState = { status: 'signed-out', notice: null };
    for (const fn of listeners) fn();
    expect(onClear).toHaveBeenCalledTimes(2);
    unsub();

    // Account wipe & disconnect helpers invoke clearTeamworkBoqCache.
    const clearBoq = vi.fn(async () => {});
    const baseDeps = {
      clearQueryCache: () => {},
      clearApprovalsCache: async () => {},
      clearContactsCache: async () => {},
      clearConversationsCache: async () => {},
      clearMeetingsCache: async () => {},
      clearCaptureQueue: async () => {},
      clearTeamworkBoqCache: clearBoq,
      clearDeploymentAi: () => {},
    };
    await wipeLocalMobileData(baseDeps);
    expect(clearBoq).toHaveBeenCalledTimes(1);

    await disconnectDeviceAndWipe({
      ...baseDeps,
      signOut: async () => {},
    });
    expect(clearBoq).toHaveBeenCalledTimes(2);
  });
});

describe('BOQ RPC helpers, offline write block, and click-only @Vy advisor staleness fencing', () => {
  function makeMockBoqClient() {
    const vyAdviseResult: BoqVyAdviseApiResult = {
      projectId: 'proj-1',
      projectName: 'Site Alpha',
      mode: 'starter',
      asOfDate: '2026-12-23',
      locale: 'vi',
      truncated: false,
      metrics: {
        currency: 'VND',
        projectBudgetAmount: '200000000.0000',
        plannedTotal: '0.0000',
        revisedTotal: '0.0000',
        actualTotal: '0.0000',
        committedTotal: '0.0000',
        totalExposureTotal: '0.0000',
        remainingTotal: '0.0000',
        unallocatedExposureTotal: '0.0000',
        budgetAllocationDelta: null,
        activeLineCount: 0,
        lockedLineCount: 0,
        overBudgetLineCount: 0,
        warningLineCount: 0,
        untaggedItemCount: 0,
      },
      flags: [],
      starterRows: [
        {
          code: 'MAT-01',
          name: 'Core materials',
          category: 'materials',
          unit: 'lot',
          plannedAmount: '80000000.0000',
          alertThresholdPct: 80,
          rationale: 'Main material package',
        },
      ],
      retagSuggestions: [],
      recommendedActions: [],
      agent: 'gm',
      operation: 'projects.boq_advisor',
      summary: 'Deterministic starter BOQ generated with AI off.',
      highlights: ['1 starter line proposed'],
      source: 'deterministic',
      aiState: 'off',
      fallbackReason: 'off',
      tainted: true,
      humanApprovalRequired: true,
    };

    const budgetLines = {
      list: vi.fn(async () => ({
        projectId: 'proj-1',
        projectCurrency: 'VND' as const,
        lines: [],
        activeCount: 1,
        canManageProject: true,
        canWrite: true,
      })),
      varianceSummary: vi.fn(async () => {
        const snap = makeBoqSnapshot('proj-1');
        return {
          projectId: 'proj-1',
          projectCurrency: 'VND' as const,
          lines: snap.lines.map((l) => ({
            ...l,
            milestoneId: null,
            changeOrderId: null,
            sourceQuoteLineNo: null,
            createdBy: null,
            createdByDisplayName: null,
            createdAt: l.updatedAt,
          })),
          unallocated: snap.unallocated,
          totals: snap.totals,
          byCategory: [],
          marginSummary: {} as never,
        };
      }),
      create: vi.fn(
        async (input: Parameters<BoqClient['projects']['budgetLines']['create']>[0]) => ({
          line: {
            ...makeBoqLine({
              code: input.code,
              name: input.name,
              plannedAmount: input.plannedAmount ?? '0',
            }),
            milestoneId: null,
            changeOrderId: null,
            sourceQuoteLineNo: null,
            createdBy: null,
            createdByDisplayName: null,
            createdAt: '2026-12-23T00:00:00.000Z',
          },
        }),
      ),
      update: vi.fn(
        async (input: Parameters<BoqClient['projects']['budgetLines']['update']>[0]) => ({
          line: {
            ...makeBoqLine({ id: input.budgetLineId, status: input.status ?? 'active' }),
            milestoneId: null,
            changeOrderId: null,
            sourceQuoteLineNo: null,
            createdBy: null,
            createdByDisplayName: null,
            createdAt: '2026-12-23T00:00:00.000Z',
          },
        }),
      ),
      bulkUpsert: vi.fn(
        async (input: Parameters<BoqClient['projects']['budgetLines']['bulkUpsert']>[0]) => ({
          projectId: input.projectId,
          createdCount: input.items.length,
          updatedCount: 0,
          skippedCodes: [],
          lines: [],
        }),
      ),
      batchAssign: vi.fn(
        async (input: Parameters<BoqClient['projects']['budgetLines']['batchAssign']>[0]) => ({
          projectId: input.projectId,
          budgetLineId: input.budgetLineId,
          updatedCount: input.items.length,
          skippedCount: 0,
          updatedByKind: {
            expense: 1,
            material_issue: 0,
            work_order: 0,
            cash_advance: 0,
          },
        }),
      ),
      vyAdvise: vi.fn(async () => vyAdviseResult),
    };

    return {
      client: { projects: { budgetLines } } as unknown as BoqClient,
      budgetLines,
    };
  }

  it('loads BOQ list + variance without auto-calling vyAdvise and blocks all writes offline', async () => {
    const { client, budgetLines } = makeMockBoqClient();
    const loaded = await loadProjectBoqFromServer({
      client,
      projectId: 'proj-1',
      projectName: 'Site Alpha',
    });
    expect(loaded.ok).toBe(true);
    expect(budgetLines.list).toHaveBeenCalledWith({ projectId: 'proj-1', includeArchived: true });
    expect(budgetLines.varianceSummary).toHaveBeenCalledWith({
      projectId: 'proj-1',
      includeArchived: true,
    });
    expect(budgetLines.vyAdvise).not.toHaveBeenCalled();

    const crypto = fakeCrypto();
    const createOff = await createBoqLineOnServer({
      client,
      crypto,
      projectId: 'proj-1',
      currency: 'VND',
      code: 'MAT-02',
      name: 'Concrete',
      category: 'materials',
      plannedAmount: '10000000',
      isOffline: true,
    });
    expect(createOff).toEqual({ ok: false, kind: 'offline', code: 'OFFLINE', message: null });

    const updateOff = await updateBoqLineOnServer({
      client,
      crypto,
      projectId: 'proj-1',
      budgetLineId: 'line-1',
      currency: 'VND',
      status: 'archived',
      isOffline: true,
    });
    expect(updateOff).toEqual({ ok: false, kind: 'offline', code: 'OFFLINE', message: null });

    const vyOff = await requestVyBoqAdviceOnServer({
      client,
      projectId: 'proj-1',
      mode: 'starter',
      locale: 'vi',
      isOffline: true,
    });
    expect(vyOff).toEqual({ ok: false, kind: 'offline', code: 'OFFLINE', message: null });

    const bulkOff = await applyBoqStarterRowsOnServer({
      client,
      crypto,
      projectId: 'proj-1',
      expectedCurrency: 'VND',
      rows: [
        {
          code: 'MAT-01',
          name: 'Steel',
          category: 'materials',
          unit: 'lot',
          plannedAmount: '50000000',
          alertThresholdPct: 80,
        },
      ],
      isOffline: true,
    });
    expect(bulkOff).toEqual({ ok: false, kind: 'offline', code: 'OFFLINE', message: null });

    const retagOff = await applyBoqRetagSuggestionsOnServer({
      client,
      crypto,
      projectId: 'proj-1',
      suggestions: [],
      isOffline: true,
    });
    expect(retagOff).toEqual({ ok: false, kind: 'offline', code: 'OFFLINE', message: null });
    expect(budgetLines.create).not.toHaveBeenCalled();
    expect(budgetLines.update).not.toHaveBeenCalled();
    expect(budgetLines.bulkUpsert).not.toHaveBeenCalled();
    expect(budgetLines.batchAssign).not.toHaveBeenCalled();
    expect(budgetLines.vyAdvise).not.toHaveBeenCalled();
  });

  it('invokes @Vy advisor on explicit request, fences stale responses, and applies starter/retag confirmations safely', async () => {
    const { client, budgetLines } = makeMockBoqClient();
    const crypto = fakeCrypto(5);

    const fence = createBoqRequestFence();
    const tokenA = fence.next('org-1|user-1', 'proj-1');
    expect(fence.isCurrent(tokenA)).toBe(true);
    const tokenB = fence.next('org-1|user-1', 'proj-2');
    expect(fence.isCurrent(tokenA)).toBe(false);
    expect(fence.isCurrent(tokenB)).toBe(true);
    fence.invalidate();
    expect(fence.isCurrent(tokenB)).toBe(false);

    const lock = createBoqActionLock();
    expect(lock.tryAcquire('boq:vy:starter')).toBe(true);
    expect(lock.tryAcquire('boq:vy:starter')).toBe(false);
    lock.release('boq:vy:starter');
    expect(lock.isBusy('boq:vy:starter')).toBe(false);

    const advice = await requestVyBoqAdviceOnServer({
      client,
      projectId: 'proj-1',
      mode: 'starter',
      locale: 'vi',
    });
    expect(advice.ok).toBe(true);
    if (advice.ok) {
      expect(advice.value.source).toBe('deterministic');
      expect(advice.value.aiState).toBe('off');
      expect(advice.value.humanApprovalRequired).toBe(true);
    }

    const bulkRes = await applyBoqStarterRowsOnServer({
      client,
      crypto,
      projectId: 'proj-1',
      expectedCurrency: 'VND',
      rows: [
        {
          code: 'MAT-01',
          name: 'Core materials',
          category: 'materials',
          unit: 'lot',
          plannedAmount: '80.000.000',
          alertThresholdPct: 80,
        },
      ],
      locale: 'vi',
    });
    expect(bulkRes.ok).toBe(true);
    expect(budgetLines.bulkUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'proj-1',
        expectedCurrency: 'VND',
        onConflict: 'skip',
        items: [
          expect.objectContaining({
            code: 'MAT-01',
            plannedAmount: '80000000',
            sourceKind: 'template',
          }),
        ],
      }),
    );

    // USD under Vietnamese locale: "12,345" validates once to canonical "12.345" and MUST NOT be
    // re-parsed as dot-grouped "12345" when canonicalAmounts is true.
    const parsedUsdVi = validateBoqMoneyInput('12,345', 'USD', 'vi');
    expect(parsedUsdVi).toEqual({ ok: true, value: '12.345' });
    if (parsedUsdVi.ok) {
      const usdBulkRes = await applyBoqStarterRowsOnServer({
        client,
        crypto,
        projectId: 'proj-1',
        expectedCurrency: 'USD',
        rows: [
          {
            code: 'USD-01',
            name: 'Imported sensor',
            category: 'equipment',
            unit: 'unit',
            plannedAmount: parsedUsdVi.value,
            alertThresholdPct: 80,
          },
        ],
        canonicalAmounts: true,
        locale: 'vi',
      });
      expect(usdBulkRes.ok).toBe(true);
      expect(budgetLines.bulkUpsert).toHaveBeenLastCalledWith(
        expect.objectContaining({
          expectedCurrency: 'USD',
          items: [expect.objectContaining({ code: 'USD-01', plannedAmount: '12.345' })],
        }),
      );
    }

    const suggestions: BoqVyRetagSuggestion[] = [
      {
        itemKind: 'expense',
        itemId: 'exp-1',
        itemLabel: 'Steel invoice',
        itemAmount: '12000000.0000',
        suggestedBudgetLineId: 'line-1',
        suggestedBudgetLineCode: 'MAT-01',
        suggestedBudgetLineName: 'Materials',
        confidence: 'high',
        reason: 'Matches material keyword',
      },
      {
        itemKind: 'material_issue',
        itemId: 'mat-1',
        itemLabel: 'Cement bags',
        itemAmount: '5000000.0000',
        suggestedBudgetLineId: 'line-1',
        suggestedBudgetLineCode: 'MAT-01',
        suggestedBudgetLineName: 'Materials',
        confidence: 'medium',
        reason: 'Material issue',
      },
      {
        itemKind: 'cash_advance',
        itemId: 'adv-1',
        itemLabel: 'Site advance',
        itemAmount: '3000000.0000',
        suggestedBudgetLineId: 'line-2',
        suggestedBudgetLineCode: 'SUB-01',
        suggestedBudgetLineName: 'Subcontractor',
        confidence: 'high',
        reason: 'Subcontractor advance',
      },
    ];
    expect(groupBoqRetagSuggestionsByLine(suggestions)).toHaveLength(2);

    const retagRes = await applyBoqRetagSuggestionsOnServer({
      client,
      crypto,
      projectId: 'proj-1',
      suggestions,
    });
    expect(retagRes.ok).toBe(true);
    expect(budgetLines.batchAssign).toHaveBeenCalledTimes(2);
    expect(budgetLines.batchAssign).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        projectId: 'proj-1',
        budgetLineId: 'line-1',
        onlyIfUnallocated: true,
        items: [
          { kind: 'expense', id: 'exp-1' },
          { kind: 'material_issue', id: 'mat-1' },
        ],
      }),
    );
  });
});

describe('Field Ops cost-line picker (budgetLineId) wiring & offline cache fallback', () => {
  it('loads BOQ picker options online and falls back to Keychain cache offline', async () => {
    const kv = memoryKeyValue();
    const boqCache = createTeamworkBoqCache(kv);
    const scope = {
      serverUrl: 'https://ludy.example',
      orgId: 'org-1',
      orgSlug: 'acme',
      userId: 'user-1',
    };
    await boqCache.saveProject(
      scope,
      makeBoqSnapshot('proj-1', {
        lines: [
          makeBoqLine({ id: 'line-active', code: 'MAT-01', name: 'Steel', status: 'active' }),
          makeBoqLine({ id: 'line-arch', code: 'OLD-01', name: 'Old', status: 'archived' }),
        ],
      }),
    );

    const listMock = vi.fn(async () => ({
      projectId: 'proj-1',
      projectCurrency: 'VND' as const,
      lines: [
        {
          ...makeBoqLine({ id: 'line-live', code: 'SUB-01', name: 'Electrical' }),
          milestoneId: null,
          changeOrderId: null,
          sourceQuoteLineNo: null,
          createdBy: null,
          createdByDisplayName: null,
          createdAt: '2026-12-23T00:00:00.000Z',
        },
      ],
      activeCount: 1,
      canManageProject: true,
      canWrite: true,
    }));

    const onlineOpts = await loadBoqPickerOptions({
      client: { projects: { budgetLines: { list: listMock } } },
      cache: boqCache,
      cacheScope: scope,
      projectId: 'proj-1',
      isOffline: false,
    });
    expect(onlineOpts.map((o) => o.id)).toEqual(['line-live']);

    const offlineOpts = await loadBoqPickerOptions({
      client: { projects: { budgetLines: { list: listMock } } },
      cache: boqCache,
      cacheScope: scope,
      projectId: 'proj-1',
      isOffline: true,
    });
    expect(offlineOpts.map((o) => o.id)).toEqual(['line-active', 'line-arch']);

    // Forbidden (403) purges cached BOQ project and returns [] without leaking stale cache.
    const forbiddenList = vi.fn(async () => {
      const err = Object.assign(new Error('Forbidden'), { status: 403, code: 'FORBIDDEN' });
      throw err;
    });
    const forbiddenOpts = await loadBoqPickerOptions({
      client: { projects: { budgetLines: { list: forbiddenList } } },
      cache: boqCache,
      cacheScope: scope,
      projectId: 'proj-1',
      isOffline: false,
    });
    expect(forbiddenOpts).toEqual([]);
    expect(await boqCache.loadProject(scope, 'proj-1')).toBeNull();
  });

  it('forwards budgetLineId across work order accept, cash advance create/settle, material issue, and field-ops snapshots', async () => {
    const acceptMock = vi.fn(async () => ({
      workOrder: {} as never,
      grossTotal: '50000000.0000',
      financeFallbackReason: null,
    }));
    const createCaMock = vi.fn(async () => ({ advance: { recipientName: 'Nam' } as never }));
    const settleCaMock = vi.fn(async () => ({ advance: { openRemainingAmount: '0' } as never }));
    const issueMatMock = vi.fn(async () => ({ issue: { itemName: 'Steel' } as never }));

    const fieldOpsClient: FieldOpsClient = {
      projects: {
        workOrders: {
          list: vi.fn(async () => ({
            items: [
              {
                id: 'wo-1',
                projectId: 'proj-1',
                vendorName: 'Sub A',
                vendorKind: 'company',
                title: 'Framing',
                agreedAmount: '50000000.0000',
                currency: 'VND',
                vatRate: 'KCT',
                dueOn: null,
                status: 'submitted',
                acceptedAmount: null,
                acceptedVatAmount: null,
                payableStatus: 'none',
                financeProposalId: null,
                latestRoundNo: 1,
                latestClaimedAmount: '50000000.0000',
                pitReminderRequired: false,
                vendorPartyId: null,
                budgetLineId: 'line-wo',
                updatedAt: '2026-12-23T00:00:00.000Z',
              },
            ],
            total: 1,
            summary: {
              totalCount: 1,
              openCount: 0,
              submittedCount: 1,
              acceptedCount: 0,
              agreedTotalByCurrency: { VND: '50000000.0000' },
              acceptedTotalByCurrency: {},
            },
            financeEnabled: false,
          })) as unknown as FieldOpsClient['projects']['workOrders']['list'],
          get: vi.fn() as unknown as FieldOpsClient['projects']['workOrders']['get'],
          accept: acceptMock as unknown as FieldOpsClient['projects']['workOrders']['accept'],
          requestRevision: vi.fn() as unknown as FieldOpsClient['projects']['workOrders']['requestRevision'],
          auditSubmission: vi.fn() as unknown as FieldOpsClient['projects']['workOrders']['auditSubmission'],
        },
        cashAdvances: {
          list: vi.fn(async () => ({
            items: [
              {
                id: 'ca-1',
                projectId: 'proj-1',
                recipientName: 'Nam',
                advanceDate: '2026-12-20',
                dueDate: null,
                amount: '10000000.0000',
                settledExpenseAmount: '0.0000',
                returnedCashAmount: '0.0000',
                overspendReimbursedAmount: '0.0000',
                openRemainingAmount: '10000000.0000',
                currency: 'VND',
                purpose: 'Site materials',
                status: 'open',
                isOverdue: false,
                financeAdvanceId: null,
                financeAdvanceProposalId: null,
                settlementCount: 0,
                unbridgedReceiptCount: 0,
                unbridgedCashReturnCount: 0,
                recipientPartyId: null,
                canManage: true,
                budgetLineId: 'line-ca',
                updatedAt: '2026-12-23T00:00:00.000Z',
              },
            ],
            totalCount: 1,
            hasMore: false,
            projectCurrency: 'VND',
            canManageProject: true,
            canWrite: true,
            summary: {
              totalAdvancedAmount: '10000000.0000',
              totalSettledExpenseAmount: '0.0000',
              totalReturnedCashAmount: '0.0000',
              totalOverspendAmount: '0.0000',
              openAdvanceAmount: '10000000.0000',
              openAdvanceCount: 1,
              overdueOpenCount: 0,
            },
          })) as unknown as FieldOpsClient['projects']['cashAdvances']['list'],
          liveFinanceStatus: vi.fn(async () => ({
            financeEnabled: false,
            items: [],
          })) as unknown as FieldOpsClient['projects']['cashAdvances']['liveFinanceStatus'],
          create: createCaMock as unknown as FieldOpsClient['projects']['cashAdvances']['create'],
          settleExpense: settleCaMock as unknown as FieldOpsClient['projects']['cashAdvances']['settleExpense'],
          recordCashReturn: vi.fn() as unknown as FieldOpsClient['projects']['cashAdvances']['recordCashReturn'],
          proposeFinanceAdvance: vi.fn() as unknown as FieldOpsClient['projects']['cashAdvances']['proposeFinanceAdvance'],
          proposeFinanceSettlement: vi.fn() as unknown as FieldOpsClient['projects']['cashAdvances']['proposeFinanceSettlement'],
        },
        materials: {
          list: vi.fn(async () => ({
            items: [
              {
                id: 'mat-1',
                projectId: 'proj-1',
                sourceKind: 'manual',
                itemCode: 'STL',
                itemName: 'Steel bar',
                unit: 'kg',
                issuedOn: '2026-12-20',
                quantity: '100',
                returnedQuantity: '0',
                netQuantity: '100',
                unitCost: '20000.0000',
                unitCostProvisional: false,
                netCostAmount: '2000000.0000',
                currency: 'VND',
                status: 'issued',
                returnCount: 0,
                canManage: true,
                budgetLineId: 'line-mat',
                updatedAt: '2026-12-23T00:00:00.000Z',
              },
            ],
            totalCount: 1,
            hasMore: false,
            projectCurrency: 'VND',
            canManageProject: true,
            canWrite: true,
            canDirectStockWrite: false,
            summary: {
              totalIssuedCount: 1,
              activeIssueCount: 1,
              totalNetCostAmount: '2000000.0000',
              provisionalCount: 0,
              hasProvisionalCost: false,
              manualCount: 1,
              financeStockCount: 0,
            },
          })) as unknown as FieldOpsClient['projects']['materials']['list'],
          financeCatalog: vi.fn() as unknown as FieldOpsClient['projects']['materials']['financeCatalog'],
          issue: issueMatMock as unknown as FieldOpsClient['projects']['materials']['issue'],
          returnMaterial: vi.fn() as unknown as FieldOpsClient['projects']['materials']['returnMaterial'],
        },
      },
    };

    const loaded = await loadProjectFieldOpsFromServer({
      client: fieldOpsClient,
      projectId: 'proj-1',
      projectName: 'Site Alpha',
    });
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.value.workOrders[0]?.budgetLineId).toBe('line-wo');
      expect(loaded.value.cashAdvances[0]?.budgetLineId).toBe('line-ca');
      expect(loaded.value.materials[0]?.budgetLineId).toBe('line-mat');
      const sanitized = sanitizeProjectFieldOpsSnapshot(loaded.value);
      expect(sanitized?.workOrders[0]?.budgetLineId).toBe('line-wo');
      expect(sanitized?.cashAdvances[0]?.budgetLineId).toBe('line-ca');
      expect(sanitized?.materials[0]?.budgetLineId).toBe('line-mat');

      // Clearing budgetLineId to null on fresh work-order detail must overwrite stale assignment.
      const unlinked = syncWorkOrderDetailIntoSnapshot(loaded.value, {
        id: 'wo-1',
        projectId: 'proj-1',
        vendorName: 'Sub A',
        vendorKind: 'company',
        title: 'Framing',
        agreedAmount: '50000000.0000',
        currency: 'VND',
        vatRate: 'KCT',
        dueOn: null,
        status: 'submitted',
        acceptedAmount: null,
        acceptedVatAmount: null,
        payableStatus: 'none',
        financeProposalId: null,
        pitReminderRequired: false,
        vendorPartyId: null,
        budgetLineId: null,
        updatedAt: '2026-12-23T01:00:00.000Z',
        submissions: [],
      } as unknown as Parameters<typeof syncWorkOrderDetailIntoSnapshot>[1]);
      expect(unlinked).not.toBeNull();
      expect(unlinked?.workOrders[0]?.budgetLineId).toBeNull();
    }

    const crypto = fakeCrypto(9);
    const stepUp = allowStepUp();

    // Untouched BOQ picker omits budgetLineId so server inherits current work-order assignment.
    const untouchedAcceptRes = await acceptWorkOrderOnServer({
      client: fieldOpsClient,
      stepUp,
      crypto,
      projectId: 'proj-1',
      workOrderId: 'wo-1',
      currency: 'VND',
      acceptedAmount: '50000000',
      budgetLineId: undefined,
      createFinancePayableProposal: false,
      stepUpPrompt: 'confirm',
    });
    expect(untouchedAcceptRes.ok).toBe(true);
    const untouchedCall = acceptMock.mock.calls[0]?.[0] as Record<string, unknown> | undefined;
    expect(untouchedCall).toBeDefined();
    expect(Object.prototype.hasOwnProperty.call(untouchedCall, 'budgetLineId')).toBe(false);

    // Explicitly clearing BOQ picker sends budgetLineId: null.
    const clearedAcceptRes = await acceptWorkOrderOnServer({
      client: fieldOpsClient,
      stepUp,
      crypto,
      projectId: 'proj-1',
      workOrderId: 'wo-1',
      currency: 'VND',
      acceptedAmount: '50000000',
      budgetLineId: null,
      createFinancePayableProposal: false,
      stepUpPrompt: 'confirm',
    });
    expect(clearedAcceptRes.ok).toBe(true);
    expect(acceptMock).toHaveBeenCalledWith(expect.objectContaining({ budgetLineId: null }));

    // Explicitly selecting a BOQ line sends that budgetLineId.
    const acceptRes = await acceptWorkOrderOnServer({
      client: fieldOpsClient,
      stepUp,
      crypto,
      projectId: 'proj-1',
      workOrderId: 'wo-1',
      currency: 'VND',
      acceptedAmount: '50000000',
      budgetLineId: 'line-wo',
      createFinancePayableProposal: false,
      stepUpPrompt: 'confirm',
    });
    expect(acceptRes.ok).toBe(true);
    expect(acceptMock).toHaveBeenCalledWith(expect.objectContaining({ budgetLineId: 'line-wo' }));

    const createCaRes = await createCashAdvanceOnServer({
      client: fieldOpsClient,
      crypto,
      projectId: 'proj-1',
      recipientName: 'Nam',
      advanceDate: '2026-12-23',
      amount: '10000000',
      currency: 'VND',
      purpose: 'Site materials',
      budgetLineId: 'line-ca',
    });
    expect(createCaRes.ok).toBe(true);
    expect(createCaMock).toHaveBeenCalledWith(expect.objectContaining({ budgetLineId: 'line-ca' }));

    const settleCaRes = await settleCashAdvanceExpenseOnServer({
      client: fieldOpsClient,
      crypto,
      projectId: 'proj-1',
      advanceId: 'ca-1',
      currency: 'VND',
      category: 'contractor',
      title: 'Sub invoice',
      incurredOn: '2026-12-23',
      amount: '4000000',
      budgetLineId: 'line-settle',
    });
    expect(settleCaRes.ok).toBe(true);
    expect(settleCaMock).toHaveBeenCalledWith(
      expect.objectContaining({ budgetLineId: 'line-settle' }),
    );

    const issueManualRes = await issueProjectMaterialOnServer({
      client: fieldOpsClient,
      stepUp,
      crypto,
      projectId: 'proj-1',
      sourceKind: 'manual',
      issuedOn: '2026-12-23',
      quantity: '50',
      currency: 'VND',
      itemName: 'Steel bar',
      unit: 'kg',
      unitCost: '20000',
      budgetLineId: 'line-mat',
      stepUpPrompt: 'confirm',
    });
    expect(issueManualRes.ok).toBe(true);
    expect(issueMatMock).toHaveBeenCalledWith(expect.objectContaining({ budgetLineId: 'line-mat' }));

    const issueStockRes = await issueProjectMaterialOnServer({
      client: fieldOpsClient,
      stepUp,
      crypto,
      projectId: 'proj-1',
      sourceKind: 'finance_stock',
      issuedOn: '2026-12-23',
      quantity: '10',
      financeStockItemId: 'stock-1',
      budgetLineId: 'line-stock',
      stepUpPrompt: 'confirm',
    });
    expect(issueStockRes.ok).toBe(true);
    expect(issueMatMock).toHaveBeenCalledWith(
      expect.objectContaining({ sourceKind: 'finance_stock', budgetLineId: 'line-stock' }),
    );
  });
});

describe('BOQ source hygiene, app lifecycle wiring, touch targets, and VI/EN i18n parity', () => {
  const testDir = dirname(fileURLToPath(import.meta.url));
  const root = join(testDir, '..', 'src');

  it('verifies app wiring, touch targets, and strict mobile hygiene rules', () => {
    const runtimeSrc = readFileSync(join(root, 'runtime.ts'), 'utf8');
    const appSrc = readFileSync(join(root, 'App.tsx'), 'utf8');
    const privacySrc = readFileSync(
      join(root, 'screens', 'account', 'AccountPrivacyScreen.tsx'),
      'utf8',
    );
    const pulseSrc = readFileSync(
      join(root, 'screens', 'teamwork', 'ProjectsPulseView.tsx'),
      'utf8',
    );
    const workspaceSrc = readFileSync(
      join(root, 'screens', 'teamwork', 'TeamworkWorkspaceScreen.tsx'),
      'utf8',
    );
    const boqCacheSrc = readFileSync(join(root, 'screens', 'teamwork', 'boq-cache.ts'), 'utf8');
    const boqModelSrc = readFileSync(join(root, 'screens', 'teamwork', 'boq-model.ts'), 'utf8');
    const boqSheetSrc = readFileSync(
      join(root, 'screens', 'teamwork', 'ProjectBoqSheet.tsx'),
      'utf8',
    );
    const boqI18nSrc = readFileSync(join(root, 'screens', 'teamwork', 'i18n-boq.ts'), 'utf8');
    const fieldOpsSheetSrc = readFileSync(
      join(root, 'screens', 'teamwork', 'ProjectFieldOpsSheet.tsx'),
      'utf8',
    );

    expect(runtimeSrc).toContain('createTeamworkBoqCache(secureKeyValue)');
    expect(runtimeSrc).toContain('bindBoqCacheSessionWipe(session, teamworkBoqCache,');
    expect(runtimeSrc).toContain('sharedBoqIdempotencyStore.clearAll()');
    expect(appSrc).toContain('void teamworkBoqCache.clear()');
    expect(appSrc).toContain('clearTeamworkBoqCache: () => teamworkBoqCache.clear()');
    expect(privacySrc).toContain('clearTeamworkBoqCache: () => teamworkBoqCache.clear()');
    expect(pulseSrc).toContain('onOpenBoq');
    expect(workspaceSrc).toContain('<ProjectBoqSheet');
    expect(boqSheetSrc).toContain('minHeight: 48');
    expect(fieldOpsSheetSrc).toContain('renderBoqCostLinePicker');
    expect(fieldOpsSheetSrc).toContain('renderLinkedBoqBadge');

    for (const src of [boqCacheSrc, boqModelSrc, boqSheetSrc, boqI18nSrc]) {
      expect(src).toContain('// SPDX-License-Identifier: AGPL-3.0-only');
      expect(src).not.toMatch(/@ludy\/l10n-vn|@ludy\/kernel-contract|decimal\.js/);
      expect(src).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
      expect(src).not.toMatch(/AsyncStorage|async-storage|MMKV|WebView|Linking\.openURL/);
      expect(src).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
      expect(src).not.toMatch(/[\u2014\u2013]/);
      expect(src).not.toMatch(/parseFloat\s*\(|Number\s*\(/);
      expect(src).not.toMatch(/trợ lý|assistant/i);
    }
  });

  it('enforces 100% VI/EN i18n parity, {gm} placeholder policy, and zero hardcoded Vy', () => {
    const viKeys = Object.keys(TEAMWORK_BOQ_MESSAGES.vi).sort();
    const enKeys = Object.keys(TEAMWORK_BOQ_MESSAGES.en).sort();
    expect(viKeys).toEqual(enKeys);
    expect(viKeys.length).toBeGreaterThan(70);

    const placeholderSet = (text: string) =>
      [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

    for (const key of viKeys) {
      const k = key as keyof typeof TEAMWORK_BOQ_MESSAGES.vi;
      const viText = TEAMWORK_BOQ_MESSAGES.vi[k];
      const enText = TEAMWORK_BOQ_MESSAGES.en[k];
      expect(viText.trim().length, `empty vi ${key}`).toBeGreaterThan(0);
      expect(enText.trim().length, `empty en ${key}`).toBeGreaterThan(0);
      expect(placeholderSet(viText), `placeholders mismatch ${key}`).toEqual(
        placeholderSet(enText),
      );
      expect(viText, `hardcoded Vy in vi ${key}`).not.toMatch(/\bVy\b/);
      expect(enText, `hardcoded Vy in en ${key}`).not.toMatch(/\bVy\b/);
      expect(viText, `em/en dash vi ${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(enText, `em/en dash en ${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(viText, `assistant wording vi ${key}`).not.toMatch(/trợ lý|assistant/i);
      expect(enText, `assistant wording en ${key}`).not.toMatch(/trợ lý|assistant/i);
      expect(viText, `coworker chat vi ${key}`).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/i);
      expect(enText, `coworker chat en ${key}`).not.toMatch(/Ask\s+(Ly|Uy|Dy|My|Ty)/i);

      // Registered in root MESSAGES catalog.
      expect(MESSAGES.vi[k]).toBe(viText);
      expect(MESSAGES.en[k]).toBe(enText);
    }

    expect(TEAMWORK_BOQ_MESSAGES.vi['teamwork.boq.vy.heading']).toContain('{gm}');
    expect(TEAMWORK_BOQ_MESSAGES.en['teamwork.boq.vy.heading']).toContain('{gm}');
  });
});
