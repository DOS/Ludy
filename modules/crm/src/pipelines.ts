// SPDX-License-Identifier: AGPL-3.0-only
// Multiple sales pipelines per org (plan CRM-2, #11938): up to PIPELINE_MAX_ACTIVE (5) active pipelines per org,
// each owning its ordered open stages plus Won and Lost terminal stages. Owners and admins create, rename, reorder
// and archive pipelines via Runtime.execute(); everyone in the org reads them. Audit rows hold IDs and counts only
// (never pipeline names).
import { sql } from 'kysely';
import {
  DEFAULT_PIPELINE_NAME,
  DEFAULT_PIPELINE_STAGES,
  PIPELINE_MAX_ACTIVE,
  zPipelineArchive,
  zPipelineCreate,
  zPipelineListQuery,
  zPipelineUpdate,
  type SalesPipeline,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

export type PipelineReader = Pick<QueryContext, 'trx' | 'orgId' | 'actor' | 'role'>;

const iso = (value: Date | string): string => new Date(value).toISOString();
const oneLine = (value: string): string => value.replace(/\s+/g, ' ').trim();

// Structural pipeline commands are human-only (owner/admin): no MCP grants, extensions, bots, or background agents.
function requireHumanManager(ctx: CommandContext): string {
  if (
    ctx.actor.type !== 'user' ||
    ctx.actor.mcp !== undefined ||
    ctx.actor.extension !== undefined ||
    ctx.actor.bot !== undefined ||
    ctx.agent !== null ||
    ctx.memberVy !== null ||
    Boolean(ctx.memberBriefing)
  ) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng trên trình duyệt mới quản lý được quy trình bán hàng');
  }
  return ctx.actor.userId;
}

// One transaction-scoped advisory lock per org for pipeline/stage structural edits and deal placement.
export async function lockPipelineOrg(ctx: CommandContext): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${'ludy_crm.pipeline:' + ctx.orgId}, 0))`.execute(ctx.trx);
}

interface PipelineRow {
  id: string;
  name: string;
  is_default: boolean;
  position: number;
  archived_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
  stage_count: number;
  open_deal_count: number;
}

function pipelineView(row: PipelineRow): SalesPipeline {
  return {
    id: row.id,
    name: row.name,
    isDefault: row.is_default,
    position: row.position,
    archivedAt: row.archived_at === null ? null : iso(row.archived_at),
    openDealCount: row.open_deal_count,
    stageCount: row.stage_count,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export async function loadPipelines(
  ctx: PipelineReader,
  opts?: { includeArchived?: boolean | undefined },
): Promise<SalesPipeline[]> {
  const includeArchived = opts?.includeArchived ?? false;
  const { rows } = await sql<PipelineRow>`
    SELECT
      p.id,
      p.name,
      p.is_default,
      p.position,
      p.archived_at,
      p.created_at,
      p.updated_at,
      (
        SELECT pg_catalog.count(*)::int
        FROM ludy_crm.pipeline_stage s
        WHERE s.org_id = p.org_id AND s.pipeline_id = p.id
      ) AS stage_count,
      (
        SELECT pg_catalog.count(*)::int
        FROM ludy_crm.deal d
        JOIN ludy_crm.pipeline_stage s
          ON s.org_id = d.org_id AND s.id = d.stage_id
        WHERE d.org_id = p.org_id AND s.pipeline_id = p.id AND s.kind = 'open'
      ) AS open_deal_count
    FROM ludy_crm.pipeline p
    WHERE p.org_id = ${ctx.orgId}::uuid
      AND (${includeArchived}::boolean OR p.archived_at IS NULL)
    ORDER BY (p.archived_at IS NOT NULL) ASC, p.position ASC, p.id ASC
  `.execute(ctx.trx);
  return rows.map(pipelineView);
}

async function loadPipelineById(ctx: PipelineReader, pipelineId: string): Promise<SalesPipeline> {
  const { rows } = await sql<PipelineRow>`
    SELECT
      p.id,
      p.name,
      p.is_default,
      p.position,
      p.archived_at,
      p.created_at,
      p.updated_at,
      (
        SELECT pg_catalog.count(*)::int
        FROM ludy_crm.pipeline_stage s
        WHERE s.org_id = p.org_id AND s.pipeline_id = p.id
      ) AS stage_count,
      (
        SELECT pg_catalog.count(*)::int
        FROM ludy_crm.deal d
        JOIN ludy_crm.pipeline_stage s
          ON s.org_id = d.org_id AND s.id = d.stage_id
        WHERE d.org_id = p.org_id AND s.pipeline_id = p.id AND s.kind = 'open'
      ) AS open_deal_count
    FROM ludy_crm.pipeline p
    WHERE p.org_id = ${ctx.orgId}::uuid
      AND p.id = ${pipelineId}::uuid
    LIMIT 1
  `.execute(ctx.trx);
  const row = rows[0];
  if (!row) throw new DomainError('PIPELINE_NOT_FOUND', 404, 'Không tìm thấy quy trình bán hàng này');
  return pipelineView(row);
}

export async function loadDefaultPipelineId(ctx: PipelineReader): Promise<string | null> {
  const row = await ctx.trx
    .selectFrom('ludy_crm.pipeline')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .orderBy('is_default', 'desc')
    .orderBy(sql`(archived_at IS NOT NULL)`, 'asc')
    .orderBy('position', 'asc')
    .orderBy('id', 'asc')
    .limit(1)
    .executeTakeFirst();
  return row?.id ?? null;
}

// Ensures the org's default pipeline exists (exact default shape so MCP first-deal creation passes mcp_write_row_ok).
export async function ensureDefaultPipeline(ctx: CommandContext): Promise<string> {
  const existing = await ctx.trx
    .selectFrom('ludy_crm.pipeline')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('is_default', '=', true)
    .limit(1)
    .executeTakeFirst();
  if (existing) return existing.id;
  const inserted = await ctx.trx
    .insertInto('ludy_crm.pipeline')
    .values({
      org_id: ctx.orgId,
      name: DEFAULT_PIPELINE_NAME,
      is_default: true,
      position: 1,
      archived_at: null,
      created_at: ctx.now,
      updated_at: ctx.now,
    })
    .onConflict((oc) => oc.column('org_id').where(sql<boolean>`is_default = true`).doNothing())
    .returning('id')
    .executeTakeFirst();
  if (inserted) return inserted.id;
  const retry = await ctx.trx
    .selectFrom('ludy_crm.pipeline')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('is_default', '=', true)
    .limit(1)
    .executeTakeFirstOrThrow();
  return retry.id;
}

export async function assertActivePipeline(
  ctx: PipelineReader,
  pipelineId: string,
): Promise<{ id: string; name: string; is_default: boolean; position: number; archived_at: Date | string | null }> {
  const row = await ctx.trx
    .selectFrom('ludy_crm.pipeline')
    .select(['id', 'name', 'is_default', 'position', 'archived_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', pipelineId)
    .executeTakeFirst();
  if (!row) throw new DomainError('PIPELINE_NOT_FOUND', 404, 'Không tìm thấy quy trình bán hàng này');
  if (row.archived_at !== null) throw new DomainError('PIPELINE_ARCHIVED', 422, 'Quy trình bán hàng này đã được lưu trữ');
  return row;
}

export const pipelineList = defineQuery({
  name: 'crm.pipeline.list',
  input: zPipelineListQuery,
  access: ALL,
  handler: async (ctx, input): Promise<SalesPipeline[]> => loadPipelines(ctx, { includeArchived: input.includeArchived }),
});

export const pipelineCreate = defineCommand({
  name: 'crm.pipeline.create',
  input: zPipelineCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input): Promise<SalesPipeline> => {
    requireHumanManager(ctx);
    const name = oneLine(input.name);
    if (!name) throw new DomainError('INVALID_PIPELINE_NAME', 422, 'Tên quy trình bán hàng không được để trống');

    await lockPipelineOrg(ctx);

    // Ensure the default pipeline and its default stages exist first so every org always has a valid default pipeline.
    const defaultId = await ensureDefaultPipeline(ctx);
    const defaultHasStages = await ctx.trx
      .selectFrom('ludy_crm.pipeline_stage')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('pipeline_id', '=', defaultId)
      .limit(1)
      .executeTakeFirst();
    if (!defaultHasStages) {
      await ctx.trx
        .insertInto('ludy_crm.pipeline_stage')
        .values(
          DEFAULT_PIPELINE_STAGES.map((s, i) => ({
            org_id: ctx.orgId,
            pipeline_id: defaultId,
            name: s.name,
            kind: s.kind,
            position: i + 1,
            created_at: ctx.now,
            updated_at: ctx.now,
          })),
        )
        .execute();
    }

    const stats = await sql<{ active_count: number; max_position: number }>`
      SELECT
        pg_catalog.count(*) FILTER (WHERE archived_at IS NULL)::int AS active_count,
        COALESCE(pg_catalog.max(position), 0)::int AS max_position
      FROM ludy_crm.pipeline
      WHERE org_id = ${ctx.orgId}::uuid
    `.execute(ctx.trx);
    const activeCount = stats.rows[0]?.active_count ?? 0;
    if (activeCount >= PIPELINE_MAX_ACTIVE) {
      throw new DomainError('PIPELINE_LIMIT_REACHED', 422, `Tổ chức chỉ được có tối đa ${PIPELINE_MAX_ACTIVE} quy trình bán hàng đang hoạt động`);
    }
    const nextPosition = Math.min(32767, (stats.rows[0]?.max_position ?? 0) + 1);

    let templateStages: Array<{ name: string; kind: 'open' | 'won' | 'lost'; position: number; win_probability: number | null }> = [];
    if (input.copyFromPipelineId) {
      const source = await ctx.trx
        .selectFrom('ludy_crm.pipeline')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.copyFromPipelineId)
        .executeTakeFirst();
      if (!source) throw new DomainError('PIPELINE_NOT_FOUND', 404, 'Không tìm thấy quy trình bán hàng mẫu này');
      const sourceStages = await ctx.trx
        .selectFrom('ludy_crm.pipeline_stage')
        .select(['name', 'kind', 'position', 'win_probability'])
        .where('org_id', '=', ctx.orgId)
        .where('pipeline_id', '=', source.id)
        .orderBy('position', 'asc')
        .orderBy('id', 'asc')
        .execute();
      templateStages = sourceStages.map((s, i) => ({
        name: s.name,
        kind: s.kind as 'open' | 'won' | 'lost',
        position: i + 1,
        win_probability: s.win_probability,
      }));
    }

    const inserted = await ctx.trx
      .insertInto('ludy_crm.pipeline')
      .values({
        org_id: ctx.orgId,
        name,
        is_default: false,
        position: nextPosition,
        archived_at: null,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    const stagesToSeed =
      templateStages.length > 0
        ? templateStages
        : DEFAULT_PIPELINE_STAGES.map((s, i) => ({
            name: s.name,
            kind: s.kind,
            position: i + 1,
            win_probability: null,
          }));

    const insertedStages = await ctx.trx
      .insertInto('ludy_crm.pipeline_stage')
      .values(
        stagesToSeed.map((s) => ({
          org_id: ctx.orgId,
          pipeline_id: inserted.id,
          name: s.name,
          kind: s.kind,
          position: s.position,
          created_at: ctx.now,
          updated_at: ctx.now,
        })),
      )
      .returning(['id', 'position', 'kind'])
      .execute();

    // pipeline_stage_born_unset resets win_probability to NULL on INSERT; apply cloned custom probabilities via UPDATE in the same transaction.
    if (templateStages.length > 0) {
      const probByPosition = new Map<number, number>();
      for (const s of templateStages) {
        if (s.kind === 'open' && s.win_probability !== null) {
          probByPosition.set(s.position, s.win_probability);
        }
      }
      for (const st of insertedStages) {
        const customProb = probByPosition.get(st.position);
        if (st.kind === 'open' && customProb !== undefined) {
          await ctx.trx
            .updateTable('ludy_crm.pipeline_stage')
            .set({ win_probability: customProb, updated_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', st.id)
            .execute();
        }
      }
    }

    ctx.audit({ pipelineId: inserted.id, position: nextPosition, stages: stagesToSeed.length });
    return loadPipelineById(ctx, inserted.id);
  },
});

export const pipelineUpdate = defineCommand({
  name: 'crm.pipeline.update',
  input: zPipelineUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'crm.pipeline', id: input.pipelineId }),
  handler: async (ctx, input): Promise<SalesPipeline> => {
    requireHumanManager(ctx);
    await lockPipelineOrg(ctx);
    const before = await assertActivePipeline(ctx, input.pipelineId);

    const patch: { name?: string; position?: number; updated_at: Date } = { updated_at: ctx.now };
    const changed: string[] = [];
    if (input.name !== undefined) {
      const name = oneLine(input.name);
      if (!name) throw new DomainError('INVALID_PIPELINE_NAME', 422, 'Tên quy trình bán hàng không được để trống');
      if (name !== before.name) {
        patch.name = name;
        changed.push('name');
      }
    }
    if (input.position !== undefined && input.position !== before.position) {
      patch.position = input.position;
      changed.push('position');
    }

    if (changed.length > 0) {
      await ctx.trx
        .updateTable('ludy_crm.pipeline')
        .set(patch)
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', before.id)
        .execute();
    }
    ctx.audit({ pipelineId: before.id, changed });
    return loadPipelineById(ctx, before.id);
  },
});

export const pipelineArchive = defineCommand({
  name: 'crm.pipeline.archive',
  input: zPipelineArchive,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'crm.pipeline', id: input.pipelineId }),
  handler: async (ctx, input): Promise<SalesPipeline> => {
    requireHumanManager(ctx);
    await lockPipelineOrg(ctx);

    const row = await ctx.trx
      .selectFrom('ludy_crm.pipeline')
      .select(['id', 'is_default', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.pipelineId)
      .executeTakeFirst();
    if (!row) throw new DomainError('PIPELINE_NOT_FOUND', 404, 'Không tìm thấy quy trình bán hàng này');
    if (row.archived_at !== null) throw new DomainError('PIPELINE_ALREADY_ARCHIVED', 409, 'Quy trình bán hàng này đã được lưu trữ trước đó');
    if (row.is_default) throw new DomainError('PIPELINE_DEFAULT_CANNOT_ARCHIVE', 422, 'Không thể lưu trữ quy trình bán hàng mặc định');

    const activeRes = await sql<{ n: number }>`
      SELECT pg_catalog.count(*)::int AS n
      FROM ludy_crm.pipeline
      WHERE org_id = ${ctx.orgId}::uuid
        AND archived_at IS NULL
    `.execute(ctx.trx);
    if ((activeRes.rows[0]?.n ?? 0) <= 1) {
      throw new DomainError('PIPELINE_LAST_ACTIVE', 422, 'Cần giữ lại ít nhất một quy trình bán hàng đang hoạt động');
    }

    const openDeal = await ctx.trx
      .selectFrom('ludy_crm.deal as d')
      .innerJoin('ludy_crm.pipeline_stage as s', (j) => j.onRef('s.org_id', '=', 'd.org_id').onRef('s.id', '=', 'd.stage_id'))
      .select('d.id')
      .where('d.org_id', '=', ctx.orgId)
      .where('s.pipeline_id', '=', row.id)
      .where('s.kind', '=', 'open')
      .limit(1)
      .executeTakeFirst();
    if (openDeal) {
      throw new DomainError(
        'PIPELINE_HAS_OPEN_DEALS',
        409,
        'Quy trình vẫn còn cơ hội đang mở; hãy chuyển hoặc đóng các cơ hội trước khi lưu trữ',
      );
    }

    await ctx.trx
      .updateTable('ludy_crm.pipeline')
      .set({ archived_at: ctx.now, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    ctx.audit({ pipelineId: row.id });
    return loadPipelineById(ctx, row.id);
  },
});

export const pipelineCommands = [pipelineCreate, pipelineUpdate, pipelineArchive];
export const pipelineQueries = [pipelineList];
