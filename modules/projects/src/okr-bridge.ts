// SPDX-License-Identifier: AGPL-3.0-only
// Shared HR OKR bridge helpers (#6619 Wave 13, extracted for #9636 Wave 27 Slice 1).
// Every HR OKR lookup goes exclusively through ctx.query('hr.okr.alignment_options', ...) under the caller's
// own role and RLS, with a standalone fallback when the HR module is off, uninstalled or forbidden.
import {
  type HrOkrAlignmentKeyResult,
  type HrOkrAlignmentObjective,
  type HrOkrAlignmentOptionsAsk,
  type HrOkrAlignmentOptionsResult,
  type ProjectGoalHrAlignment,
} from '@ludy/kernel-contract';
import { DomainError, type QueryContext } from '@ludy/kernel-runtime';

export interface HrOkrRefRow {
  hr_okr_objective_id: string | null;
  hr_okr_key_result_id: string | null;
}

export interface HrAlignmentMaps {
  objectivesById: Map<string, HrOkrAlignmentObjective>;
  keyResultsById: Map<string, { objective: HrOkrAlignmentObjective; keyResult: HrOkrAlignmentKeyResult }>;
}

export async function hrModuleAvailable(ctx: QueryContext): Promise<boolean> {
  if (!ctx.installed('hr')) return false;
  if (ctx.appEnabled && !(await ctx.appEnabled('hr'))) return false;
  return true;
}

export async function fetchHrOkrAlignment(
  ctx: QueryContext,
  ask: HrOkrAlignmentOptionsAsk,
): Promise<{ hrAvailable: boolean; objectives: HrOkrAlignmentObjective[] }> {
  if (!(await hrModuleAvailable(ctx))) {
    return { hrAvailable: false, objectives: [] };
  }
  try {
    const res = await ctx.query<HrOkrAlignmentOptionsResult>('hr.okr.alignment_options', ask);
    if (res.status !== 'ok') {
      return { hrAvailable: false, objectives: [] };
    }
    return { hrAvailable: true, objectives: res.value.objectives };
  } catch (error) {
    if (error instanceof DomainError && error.code === 'MODULE_OFF') {
      return { hrAvailable: false, objectives: [] };
    }
    if (error instanceof DomainError && error.code === 'FORBIDDEN') {
      return { hrAvailable: true, objectives: [] };
    }
    throw error;
  }
}

/**
 * Validates a caller-chosen HR OKR objective / key result pair through the HR contract and returns the
 * canonical pair (a key result alone resolves its parent objective). Throws when HR is off, the id is not
 * visible to the caller, or the key result does not belong to the chosen objective.
 */
export async function resolveHrOkrBridgeIds(
  ctx: QueryContext,
  objectiveId: string | null,
  keyResultId: string | null,
): Promise<{ objectiveId: string | null; keyResultId: string | null }> {
  if (objectiveId === null && keyResultId === null) {
    return { objectiveId: null, keyResultId: null };
  }
  const { hrAvailable, objectives } = await fetchHrOkrAlignment(ctx, {
    includeArchived: false,
    ...(objectiveId !== null ? { objectiveIds: [objectiveId] } : {}),
    ...(keyResultId !== null ? { keyResultIds: [keyResultId] } : {}),
  });
  if (!hrAvailable) {
    throw new DomainError('PROJECT_GOAL_HR_OFF', 409, 'Ứng dụng Nhân sự (OKR) đang tắt nên không thể liên kết OKR HR');
  }

  let matchedObjective: HrOkrAlignmentObjective | undefined;
  let matchedKeyResult: HrOkrAlignmentKeyResult | undefined;

  if (keyResultId !== null) {
    for (const obj of objectives) {
      const kr = obj.keyResults.find((item) => item.id === keyResultId);
      if (kr) {
        matchedObjective = obj;
        matchedKeyResult = kr;
        break;
      }
    }
    if (!matchedKeyResult || !matchedObjective) {
      throw new DomainError('PROJECT_GOAL_HR_OKR_NOT_FOUND', 404, 'Không tìm thấy kết quả then chốt HR hoặc bạn không có quyền truy cập');
    }
    if (objectiveId !== null && matchedKeyResult.objectiveId !== objectiveId) {
      throw new DomainError('PROJECT_GOAL_HR_OKR_MISMATCH', 422, 'Kết quả then chốt HR không thuộc mục tiêu OKR đã chọn');
    }
    return { objectiveId: matchedObjective.id, keyResultId: matchedKeyResult.id };
  }

  matchedObjective = objectives.find((obj) => obj.id === objectiveId);
  if (!matchedObjective) {
    throw new DomainError('PROJECT_GOAL_HR_OKR_NOT_FOUND', 404, 'Không tìm thấy mục tiêu OKR HR hoặc bạn không có quyền truy cập');
  }
  return { objectiveId: matchedObjective.id, keyResultId: null };
}

export function buildHrAlignmentMaps(objectives: readonly HrOkrAlignmentObjective[]): HrAlignmentMaps {
  const objectivesById = new Map<string, HrOkrAlignmentObjective>();
  const keyResultsById = new Map<string, { objective: HrOkrAlignmentObjective; keyResult: HrOkrAlignmentKeyResult }>();
  for (const obj of objectives) {
    objectivesById.set(obj.id, obj);
    for (const kr of obj.keyResults) {
      keyResultsById.set(kr.id, { objective: obj, keyResult: kr });
    }
  }
  return { objectivesById, keyResultsById };
}

/**
 * Builds the read view of a stored HR OKR reference. An id the caller cannot see through the HR contract
 * (HR off, viewer role, scope) degrades to `accessible: false` with every title masked to null.
 */
export function resolveHrAlignmentView(row: HrOkrRefRow, maps: HrAlignmentMaps): ProjectGoalHrAlignment | null {
  if (row.hr_okr_objective_id === null && row.hr_okr_key_result_id === null) {
    return null;
  }
  const krMatch = row.hr_okr_key_result_id !== null ? maps.keyResultsById.get(row.hr_okr_key_result_id) : undefined;
  const objMatch =
    krMatch?.objective ??
    (row.hr_okr_objective_id !== null ? maps.objectivesById.get(row.hr_okr_objective_id) : undefined);

  if (!objMatch) {
    return {
      objectiveId: row.hr_okr_objective_id,
      keyResultId: row.hr_okr_key_result_id,
      accessible: false,
      objectiveTitle: null,
      quarter: null,
      scope: null,
      keyResultTitle: null,
      keyResultProgressPct: null,
    };
  }
  return {
    objectiveId: objMatch.id,
    keyResultId: row.hr_okr_key_result_id,
    accessible: true,
    objectiveTitle: objMatch.title,
    quarter: objMatch.quarter,
    scope: objMatch.scope,
    keyResultTitle: krMatch?.keyResult.title ?? null,
    keyResultProgressPct: krMatch?.keyResult.progressPct ?? null,
  };
}

/**
 * Looks up the HR OKR titles for a batch of stored references in one HR contract call (archived objectives
 * included so an old link still shows its name) and returns a per-row view resolver.
 */
export async function loadHrAlignmentResolver(
  ctx: QueryContext,
  rows: readonly HrOkrRefRow[],
): Promise<(row: HrOkrRefRow) => ProjectGoalHrAlignment | null> {
  const objectiveIds = Array.from(
    new Set(rows.map((r) => r.hr_okr_objective_id).filter((id): id is string => id !== null)),
  ).slice(0, 200);
  const keyResultIds = Array.from(
    new Set(rows.map((r) => r.hr_okr_key_result_id).filter((id): id is string => id !== null)),
  ).slice(0, 200);
  if (objectiveIds.length === 0 && keyResultIds.length === 0) {
    return () => null;
  }
  const { objectives } = await fetchHrOkrAlignment(ctx, {
    includeArchived: true,
    ...(objectiveIds.length > 0 ? { objectiveIds } : {}),
    ...(keyResultIds.length > 0 ? { keyResultIds } : {}),
  });
  const maps = buildHrAlignmentMaps(objectives);
  return (row) => resolveHrAlignmentView(row, maps);
}
