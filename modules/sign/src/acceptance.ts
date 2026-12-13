// SPDX-License-Identifier: AGPL-3.0-only
// Read source query for Vy's deliverable summary on project acceptance minutes (#3812, docs/plan/esign.md Slice 3b).
// Reads project metadata and caller-visible completed tasks strictly via ctx.query('projects.board') inside the human
// caller's own transaction so per-org 'projects' enablement, project access, and le_scope task RLS all apply unchanged.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole, SignSourceKind } from '@ludy/db';
import { zId, type ProjectBoard, type ProjectDetail, type ProjectStatus } from '@ludy/kernel-contract';
import { DomainError, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';

const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];

export interface SignAcceptanceSourceTask {
  id: string;
  title: string;
}

export interface SignAcceptanceSource {
  projectId: string;
  projectName: string;
  projectStatus: ProjectStatus;
  completedTasks: SignAcceptanceSourceTask[];
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

export const signAcceptanceSource = defineQuery({
  name: 'sign.acceptance.source',
  input: z.strictObject({ projectId: zId }),
  access: WRITERS,
  handler: async (ctx: QueryContext, input: { projectId: string }): Promise<SignAcceptanceSource> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Only authenticated workspace members can run this query');
    }

    const boardRes = await ctx.query<ProjectBoard>('projects.board', {
      projectId: input.projectId,
      status: ['done'],
    });
    if (boardRes.status === 'not_installed') {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng projects chưa được bật cho công ty này', {
        module: 'projects',
      });
    }

    const { rows: metaRows } = await sql<{ ai_stopped: boolean; budget_spent: boolean }>`
      SELECT
        (
          ludy_kernel.global_kill_switch_on('ai')
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.kill_switch k
             WHERE k.org_id = ${ctx.orgId}::uuid
               AND k.released_at IS NULL
               AND (k.scope = 'org' OR (k.scope = 'module' AND k.target IN ('sign', 'projects')))
          )
        ) AS ai_stopped,
        ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'sign', NULL::uuid) AS budget_spent
    `.execute(ctx.trx);

    const meta = metaRows[0];
    const board = boardRes.value;
    if (board.project.visibility === 'private') {
      throw new DomainError(
        'SIGN_PRIVATE_PROJECT_ACCEPTANCE_FORBIDDEN',
        422,
        'Dự án riêng tư không lập biên bản nghiệm thu chia sẻ qua eSign',
      );
    }
    const completedTasks: SignAcceptanceSourceTask[] = board.tasks
      .filter((t) => t.status === 'done')
      .map((t) => ({ id: t.id, title: t.title }));

    return {
      projectId: board.project.id,
      projectName: board.project.name,
      projectStatus: board.project.status,
      completedTasks,
      aiStopped: meta?.ai_stopped === true,
      aiBudgetSpent: meta?.budget_spent === true,
    };
  },
});

export interface SignAcceptanceAiStatus {
  aiStopped: boolean;
}

export const signAcceptanceAiStatus = defineQuery({
  name: 'sign.acceptance.ai_status',
  input: z.strictObject({ projectId: zId }),
  access: WRITERS,
  handler: async (ctx: QueryContext, input: { projectId: string }): Promise<SignAcceptanceAiStatus> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Only authenticated workspace members can run this query');
    }

    const projRes = await ctx.query<ProjectDetail>('projects.project.get', { id: input.projectId });
    if (projRes.status === 'not_installed') {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng projects chưa được bật cho công ty này', {
        module: 'projects',
      });
    }
    if (projRes.value.visibility === 'private') {
      throw new DomainError(
        'SIGN_PRIVATE_PROJECT_ACCEPTANCE_FORBIDDEN',
        422,
        'Dự án riêng tư không lập biên bản nghiệm thu chia sẻ qua eSign',
      );
    }

    const { rows } = await sql<{ ai_stopped: boolean }>`
      SELECT
        (
          ludy_kernel.global_kill_switch_on('ai')
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.kill_switch k
             WHERE k.org_id = ${ctx.orgId}::uuid
               AND k.released_at IS NULL
               AND (k.scope = 'org' OR (k.scope = 'module' AND k.target IN ('sign', 'projects')))
          )
        ) AS ai_stopped
    `.execute(ctx.trx);

    return { aiStopped: rows[0]?.ai_stopped === true };
  },
});

export async function assertCanUseProjectAcceptanceSource(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'actor'> & Partial<Pick<CommandContext, 'installed'>>,
  sourceKind: SignSourceKind | string,
  sourceId: string | null,
): Promise<void> {
  if (sourceKind !== 'project_acceptance') return;
  if (ctx.actor.type === 'system') return;
  if (ctx.actor.type !== 'user') {
    throw new DomainError('SIGN_FORBIDDEN', 403, 'Only authenticated members can create acceptance envelopes');
  }
  if (!sourceId) {
    throw new DomainError('SIGN_INVALID_SOURCE', 422, 'Linked envelopes require sourceId');
  }
  if (typeof ctx.installed === 'function' && !ctx.installed('projects')) {
    throw new DomainError('SIGN_SOURCE_NOT_FOUND', 404, 'Project not found');
  }

  const { rows } = await sql<{ state: number }>`
    SELECT ludy_sign.check_project_acceptance_source(${ctx.orgId}::uuid, ${sourceId}::uuid) AS state
  `.execute(ctx.trx);
  const state = Number(rows[0]?.state ?? 0);
  if (state === 0) {
    throw new DomainError('SIGN_SOURCE_NOT_FOUND', 404, 'Project not found');
  }
  if (state === 1) {
    throw new DomainError(
      'SIGN_PRIVATE_PROJECT_ACCEPTANCE_FORBIDDEN',
      422,
      'Dự án riêng tư không lập biên bản nghiệm thu chia sẻ qua eSign',
    );
  }
}

function isAcceptanceCheckViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const pgErr = err as { code?: unknown; message?: unknown };
  return (
    pgErr.code === '23514' &&
    typeof pgErr.message === 'string' &&
    pgErr.message.includes('SIGN_PRIVATE_PROJECT_ACCEPTANCE_FORBIDDEN')
  );
}

export async function insertEnvelopeGuardingProjectAcceptance<T>(
  sourceKind: SignSourceKind | string,
  insertFn: () => Promise<T>,
): Promise<T> {
  if (sourceKind !== 'project_acceptance') {
    return await insertFn();
  }
  try {
    return await insertFn();
  } catch (err) {
    if (!isAcceptanceCheckViolation(err)) {
      throw err;
    }
    throw new DomainError(
      'SIGN_PRIVATE_PROJECT_ACCEPTANCE_FORBIDDEN',
      422,
      'Dự án riêng tư không lập biên bản nghiệm thu chia sẻ qua eSign',
    );
  }
}

export interface SignAcceptanceCompletedRecentItem {
  envelopeId: string;
  projectId: string;
  certificateCode: string | null;
}

const SIGN_ACCEPTANCE_RECENT_DAYS_DEFAULT = 30;
const SIGN_ACCEPTANCE_RECENT_DAYS_MAX = 90;
const SIGN_ACCEPTANCE_RECENT_LIMIT_DEFAULT = 100;
const SIGN_ACCEPTANCE_RECENT_LIMIT_MAX = 100;

export const signAcceptanceCompletedRecent = defineQuery({
  name: 'sign.acceptance.completed_recent',
  input: z.strictObject({
    lookbackDays: z.number().int().min(1).max(SIGN_ACCEPTANCE_RECENT_DAYS_MAX).optional(),
    limit: z.number().int().min(1).max(SIGN_ACCEPTANCE_RECENT_LIMIT_MAX).optional(),
  }),
  access: 'system',
  handler: async (ctx: QueryContext, input: { lookbackDays?: number; limit?: number }): Promise<SignAcceptanceCompletedRecentItem[]> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Only system workers can query recent completed acceptance envelopes');
    }
    const lookbackDays = input.lookbackDays ?? SIGN_ACCEPTANCE_RECENT_DAYS_DEFAULT;
    const limit = input.limit ?? SIGN_ACCEPTANCE_RECENT_LIMIT_DEFAULT;
    const cutoff = new Date(Date.now() - lookbackDays * 24 * 60 * 60 * 1000);
    const rows = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select(['id', 'source_id', 'certificate_code'])
      .where('org_id', '=', ctx.orgId)
      .where('source_kind', '=', 'project_acceptance')
      .where('source_id', 'is not', null)
      .where('status', '=', 'completed')
      .where('completed_at', '>=', cutoff)
      .orderBy('completed_at', 'desc')
      .orderBy('id', 'asc')
      .limit(limit)
      .execute();

    return rows
      .filter((r): r is typeof r & { source_id: string } => typeof r.source_id === 'string' && r.source_id.length > 0)
      .map((r) => ({
        envelopeId: r.id,
        projectId: r.source_id,
        certificateCode: r.certificate_code ?? null,
      }));
  },
});

export const signAcceptanceQueries = [
  signAcceptanceSource,
  signAcceptanceAiStatus,
  signAcceptanceCompletedRecent,
];
