// SPDX-License-Identifier: AGPL-3.0-only
// Read-only source query for Wave 33A Slice 3 (#10461):
// Metered @Vy Client Account Delivery & Renewal Brief (projects.project.client_delivery_brief_source).
//
// Hard Negative Boundary:
// - Enforces ctx.role !== null && ctx.role !== 'viewer' (viewers receive { aiAllowed: false, ...empty } with zero queries).
// - Resolves canonical + merged duplicate_of parties in ludy_kernel.party (org_id = ctx.orgId, erased_at IS NULL);
//   missing, erased, or cross-org parties return empty (zero existence oracle).
// - Relies on Postgres RLS under ctx.trx for #2604 project_visibility and le_scope task filtering
//   (matching by_party in party-summary.ts), and reuses loadProjectsAiMeta(ctx.trx, ctx.orgId).
// - NEVER selects or returns budgetAmount, budgetHours, defaultHourlyCostRate, margin, internal notes/retrospectives,
//   allowedEmails, portalTokenHash, milestone billing/money columns, or contact PII (email, phone, taxCode).
import { sql } from 'kysely';
import { z } from 'zod';
import {
  PROJECT_CLIENT_DELIVERY_BRIEF_MAX_MILESTONES_PER_PROJECT,
  PROJECT_CLIENT_DELIVERY_BRIEF_MAX_PROJECTS,
  vietnamToday,
  zId,
  type ProjectByPartyStatusCounts,
  type ProjectHealthStatus,
  type ProjectPartyHandoverStatus,
  type ProjectStatus,
} from '@ludy/kernel-contract';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { computePartyProjectProgressPct, pickEarliestIsoDate } from './party-summary.ts';
import { loadProjectsAiMeta } from './roadmap.ts';
import { READERS, userOf } from './shared.ts';

const DUPLICATE_CHAIN_MAX_HOPS = 5;

export interface ProjectClientDeliveryBriefMilestoneItem {
  name: string;
  targetOn: string | null;
  isOverdue: boolean;
}

export interface ProjectClientDeliveryBriefProjectItem {
  id: string;
  name: string;
  status: ProjectStatus;
  healthStatus: ProjectHealthStatus | null;
  targetOn: string | null;
  nextDueOn: string | null;
  isOverdue: boolean;
  progressPct: number;
  taskCount: number;
  openTaskCount: number;
  doneTaskCount: number;
  overdueTaskCount: number;
  milestoneCount: number;
  completedMilestoneCount: number;
  overdueMilestoneCount: number;
  upcomingMilestones: ProjectClientDeliveryBriefMilestoneItem[];
  hasLivePortal: boolean;
  pendingPortalDocCount: number;
  awaitingReviewPortalDocCount: number;
  overduePortalDocCount: number;
  pendingDeliverableApprovalCount: number;
  changesRequestedDeliverableCount: number;
  handoverStatus: ProjectPartyHandoverStatus;
  handoverCompleted: boolean;
}

export interface ProjectClientDeliveryBriefSource {
  partyId: string;
  partyName: string;
  todayVn: string;
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  totalVisible: number;
  counts: ProjectByPartyStatusCounts;
  projects: ProjectClientDeliveryBriefProjectItem[];
}

function emptySource(
  partyId: string,
  todayVn: string,
  flags: { aiAllowed: boolean; aiStopped: boolean; aiBudgetSpent: boolean },
): ProjectClientDeliveryBriefSource {
  return {
    partyId,
    partyName: '',
    todayVn,
    aiAllowed: flags.aiAllowed,
    aiStopped: flags.aiStopped,
    aiBudgetSpent: flags.aiBudgetSpent,
    totalVisible: 0,
    counts: {
      active: 0,
      onHold: 0,
      done: 0,
      archived: 0,
    },
    projects: [],
  };
}

interface PartyResolutionRow {
  id: string;
  name: string;
  duplicate_of: string | null;
  erased_at: Date | null;
}

/**
 * Walks duplicate_of links within the caller's org to resolve the canonical party without selecting PII.
 * Returns null if the starting party is missing or cross-org; sets erased=true if any node in the chain is erased.
 */
async function resolveCanonicalPartyNoPii(
  ctx: QueryContext,
  partyId: string,
): Promise<{ party: PartyResolutionRow; erased: boolean } | null> {
  const first = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', 'name', 'duplicate_of', 'erased_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', partyId)
    .executeTakeFirst();
  if (!first) return null;
  if (first.erased_at !== null) {
    return { party: first, erased: true };
  }

  let current = first;
  const visited = new Set<string>([current.id]);
  for (let hop = 0; hop < DUPLICATE_CHAIN_MAX_HOPS && current.duplicate_of !== null; hop++) {
    if (visited.has(current.duplicate_of)) break;
    visited.add(current.duplicate_of);
    const parent = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'name', 'duplicate_of', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', current.duplicate_of)
      .executeTakeFirst();
    if (!parent) return null;
    if (parent.erased_at !== null) {
      return { party: parent, erased: true };
    }
    current = parent;
  }

  if (current.duplicate_of !== null) return null;
  return { party: current, erased: false };
}

interface BriefProjectRow {
  id: string;
  name: string;
  status: string;
  health_status: string | null;
  target_on: string | null;
}

interface BriefTaskAggRow {
  project_id: string;
  task_count: number;
  open_task_count: number;
  done_task_count: number;
  overdue_task_count: number;
  next_task_due_on: string | null;
}

interface BriefMilestoneAggRow {
  project_id: string;
  milestone_count: number;
  completed_milestone_count: number;
  overdue_milestone_count: number;
  next_milestone_due_on: string | null;
}

interface BriefOpenMilestoneRow {
  project_id: string;
  name: string;
  target_on: string | null;
}

interface BriefPortalLinkAggRow {
  project_id: string;
  live_portal_link_count: number;
}

interface BriefPortalDocAggRow {
  project_id: string;
  pending_doc_count: number;
  awaiting_review_doc_count: number;
  overdue_doc_count: number;
  next_doc_due_on: string | null;
}

interface BriefPortalDeliverableAggRow {
  project_id: string;
  pending_approval_count: number;
  changes_requested_count: number;
}

interface BriefHandoverAggRow {
  project_id: string;
  status: string;
}

function toHandoverStatus(raw: string | null | undefined): ProjectPartyHandoverStatus {
  if (raw === 'draft' || raw === 'approved' || raw === 'published_to_portal') {
    return raw;
  }
  return 'none';
}

export const projectClientDeliveryBriefSource = defineQuery({
  name: 'projects.project.client_delivery_brief_source',
  input: z.strictObject({
    partyId: zId,
  }),
  access: READERS,
  handler: async (ctx, input): Promise<ProjectClientDeliveryBriefSource> => {
    userOf(ctx.actor);

    const now = new Date();
    const fallbackTodayVn = vietnamToday(now);

    const aiAllowed = ctx.role !== null && ctx.role !== 'viewer';
    if (!aiAllowed) {
      return emptySource(input.partyId, fallbackTodayVn, {
        aiAllowed: false,
        aiStopped: false,
        aiBudgetSpent: false,
      });
    }

    const [meta, resolved] = await Promise.all([
      loadProjectsAiMeta(ctx.trx, ctx.orgId),
      resolveCanonicalPartyNoPii(ctx, input.partyId),
    ]);

    if (!resolved || resolved.erased) {
      return emptySource(input.partyId, meta.todayVn, {
        aiAllowed: true,
        aiStopped: meta.aiStopped,
        aiBudgetSpent: meta.aiBudgetSpent,
      });
    }

    const canonicalId = resolved.party.id;
    const clusterRows = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('erased_at', 'is', null)
      .where((eb) => eb.or([eb('id', '=', canonicalId), eb('duplicate_of', '=', canonicalId)]))
      .execute();
    const partyIds = [...new Set([canonicalId, ...clusterRows.map((r) => r.id)])];

    const [{ rows: statusCountRows }, { rows: projectRows }] = await Promise.all([
      sql<{ status: string; n: number }>`
        SELECT p.status, pg_catalog.count(*)::int AS n
        FROM ludy_projects.project p
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND p.is_template = FALSE
          AND p.client_party_id = ANY(${partyIds}::uuid[])
        GROUP BY p.status`.execute(ctx.trx),
      sql<BriefProjectRow>`
        SELECT
          p.id,
          p.name,
          p.status,
          p.health_status,
          p.target_on::text AS target_on
        FROM ludy_projects.project p
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND p.is_template = FALSE
          AND p.client_party_id = ANY(${partyIds}::uuid[])
          AND p.status <> 'archived'
        ORDER BY
          CASE p.status
            WHEN 'active' THEN 0
            WHEN 'on_hold' THEN 1
            WHEN 'done' THEN 2
            ELSE 3
          END ASC,
          p.updated_at DESC,
          p.id DESC
        LIMIT ${PROJECT_CLIENT_DELIVERY_BRIEF_MAX_PROJECTS}`.execute(ctx.trx),
    ]);

    const counts: ProjectByPartyStatusCounts = {
      active: 0,
      onHold: 0,
      done: 0,
      archived: 0,
    };
    for (const row of statusCountRows) {
      const n = Number(row.n ?? 0);
      if (row.status === 'active') counts.active = n;
      else if (row.status === 'on_hold') counts.onHold = n;
      else if (row.status === 'done') counts.done = n;
      else if (row.status === 'archived') counts.archived = n;
    }

    const totalVisible = counts.active + counts.onHold + counts.done;
    if (projectRows.length === 0) {
      return {
        partyId: input.partyId,
        partyName: resolved.party.name,
        todayVn: meta.todayVn,
        aiAllowed: true,
        aiStopped: meta.aiStopped,
        aiBudgetSpent: meta.aiBudgetSpent,
        totalVisible,
        counts,
        projects: [],
      };
    }

    const projectIds = projectRows.map((p) => p.id);
    const todayVn = meta.todayVn;

    const [
      { rows: taskRows },
      { rows: milestoneRows },
      { rows: openMilestoneRows },
      { rows: portalLinkRows },
      { rows: portalDocRows },
      { rows: portalDeliverableRows },
      { rows: handoverRows },
    ] = await Promise.all([
      sql<BriefTaskAggRow>`
        SELECT
          pt.project_id,
          pg_catalog.count(*)::int AS task_count,
          pg_catalog.count(*) FILTER (WHERE t.status NOT IN ('done', 'cancelled'))::int AS open_task_count,
          pg_catalog.count(*) FILTER (WHERE t.status = 'done')::int AS done_task_count,
          pg_catalog.count(*) FILTER (
            WHERE t.status NOT IN ('done', 'cancelled')
              AND t.due IS NOT NULL
              AND (t.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date < ${todayVn}::date
          )::int AS overdue_task_count,
          pg_catalog.min(
            CASE
              WHEN t.status NOT IN ('done', 'cancelled') AND t.due IS NOT NULL
              THEN (t.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
              ELSE NULL
            END
          )::text AS next_task_due_on
        FROM ludy_projects.project_task pt
        JOIN ludy_kernel.task t
          ON t.org_id = pt.org_id
         AND t.id = pt.task_id
        WHERE pt.org_id = ${ctx.orgId}::uuid
          AND pt.project_id = ANY(${projectIds}::uuid[])
        GROUP BY pt.project_id`.execute(ctx.trx),
      sql<BriefMilestoneAggRow>`
        SELECT
          m.project_id,
          pg_catalog.count(*)::int AS milestone_count,
          pg_catalog.count(*) FILTER (WHERE m.status = 'completed')::int AS completed_milestone_count,
          pg_catalog.count(*) FILTER (
            WHERE m.status = 'open'
              AND m.target_on IS NOT NULL
              AND m.target_on < ${todayVn}::date
          )::int AS overdue_milestone_count,
          pg_catalog.min(
            CASE
              WHEN m.status = 'open' AND m.target_on IS NOT NULL
              THEN m.target_on
              ELSE NULL
            END
          )::text AS next_milestone_due_on
        FROM ludy_projects.project_milestone m
        WHERE m.org_id = ${ctx.orgId}::uuid
          AND m.project_id = ANY(${projectIds}::uuid[])
          AND m.status <> 'archived'
        GROUP BY m.project_id`.execute(ctx.trx),
      sql<BriefOpenMilestoneRow>`
        SELECT ranked.project_id, ranked.name, ranked.target_on
        FROM (
          SELECT
            m.project_id,
            m.name,
            m.target_on::text AS target_on,
            pg_catalog.row_number() OVER (
              PARTITION BY m.project_id
              ORDER BY
                CASE WHEN m.target_on IS NOT NULL AND m.target_on < ${todayVn}::date THEN 0 ELSE 1 END ASC,
                m.target_on ASC NULLS LAST,
                m.sort_key ASC,
                m.id ASC
            ) AS rn
          FROM ludy_projects.project_milestone m
          WHERE m.org_id = ${ctx.orgId}::uuid
            AND m.project_id = ANY(${projectIds}::uuid[])
            AND m.status = 'open'
        ) ranked
        WHERE ranked.rn <= ${PROJECT_CLIENT_DELIVERY_BRIEF_MAX_MILESTONES_PER_PROJECT}`.execute(ctx.trx),
      sql<BriefPortalLinkAggRow>`
        SELECT
          pl.project_id,
          pg_catalog.count(*)::int AS live_portal_link_count
        FROM ludy_projects.portal_link pl
        WHERE pl.org_id = ${ctx.orgId}::uuid
          AND pl.project_id = ANY(${projectIds}::uuid[])
          AND pl.revoked_at IS NULL
          AND pl.expires_at > ${now}::timestamptz
        GROUP BY pl.project_id`.execute(ctx.trx),
      sql<BriefPortalDocAggRow>`
        SELECT
          dr.project_id,
          pg_catalog.count(*) FILTER (WHERE dr.status IN ('requested', 'reupload_requested'))::int AS pending_doc_count,
          pg_catalog.count(*) FILTER (WHERE dr.status = 'uploaded')::int AS awaiting_review_doc_count,
          pg_catalog.count(*) FILTER (
            WHERE dr.status IN ('requested', 'reupload_requested')
              AND dr.due_on IS NOT NULL
              AND dr.due_on < ${todayVn}::date
          )::int AS overdue_doc_count,
          pg_catalog.min(
            CASE
              WHEN dr.status IN ('requested', 'reupload_requested') AND dr.due_on IS NOT NULL
              THEN dr.due_on
              ELSE NULL
            END
          )::text AS next_doc_due_on
        FROM ludy_projects.portal_document_request dr
        JOIN ludy_projects.portal_link pl
          ON pl.org_id = dr.org_id
         AND pl.id = dr.portal_link_id
        WHERE dr.org_id = ${ctx.orgId}::uuid
          AND dr.project_id = ANY(${projectIds}::uuid[])
          AND pl.revoked_at IS NULL
          AND pl.expires_at > ${now}::timestamptz
        GROUP BY dr.project_id`.execute(ctx.trx),
      sql<BriefPortalDeliverableAggRow>`
        SELECT
          pt.project_id,
          pg_catalog.count(*) FILTER (WHERE lv.verdict IS NULL)::int AS pending_approval_count,
          pg_catalog.count(*) FILTER (WHERE lv.verdict = 'changes_requested')::int AS changes_requested_count
        FROM ludy_projects.portal_task pt
        JOIN ludy_projects.portal_link pl
          ON pl.org_id = pt.org_id
         AND pl.id = pt.portal_link_id
        JOIN ludy_kernel.task t
          ON t.org_id = pt.org_id
         AND t.id = pt.task_id
        LEFT JOIN LATERAL (
          SELECT pf.verdict
          FROM ludy_projects.portal_feedback pf
          WHERE pf.org_id = pt.org_id
            AND pf.project_id = pt.project_id
            AND pf.portal_link_id = pt.portal_link_id
            AND pf.portal_task_id = pt.id
            AND pf.verdict IN ('approved', 'changes_requested')
          ORDER BY pf.created_at DESC, pf.id DESC
          LIMIT 1
        ) lv ON TRUE
        WHERE pt.org_id = ${ctx.orgId}::uuid
          AND pt.project_id = ANY(${projectIds}::uuid[])
          AND pt.approval_required = TRUE
          AND pl.revoked_at IS NULL
          AND pl.expires_at > ${now}::timestamptz
        GROUP BY pt.project_id`.execute(ctx.trx),
      sql<BriefHandoverAggRow>`
        SELECT DISTINCT ON (hp.project_id)
          hp.project_id,
          hp.status
        FROM ludy_projects.project_handover_pack hp
        WHERE hp.org_id = ${ctx.orgId}::uuid
          AND hp.project_id = ANY(${projectIds}::uuid[])
        ORDER BY
          hp.project_id,
          CASE hp.status
            WHEN 'published_to_portal' THEN 0
            WHEN 'approved' THEN 1
            ELSE 2
          END ASC,
          hp.updated_at DESC,
          hp.id DESC`.execute(ctx.trx),
    ]);

    const taskMap = new Map(taskRows.map((r) => [r.project_id, r]));
    const milestoneMap = new Map(milestoneRows.map((r) => [r.project_id, r]));
    const portalLinkMap = new Map(portalLinkRows.map((r) => [r.project_id, r]));
    const portalDocMap = new Map(portalDocRows.map((r) => [r.project_id, r]));
    const portalDeliverableMap = new Map(portalDeliverableRows.map((r) => [r.project_id, r]));
    const handoverMap = new Map(handoverRows.map((r) => [r.project_id, r]));

    const openMilestonesByProject = new Map<string, ProjectClientDeliveryBriefMilestoneItem[]>();
    for (const row of openMilestoneRows) {
      const list = openMilestonesByProject.get(row.project_id) ?? [];
      list.push({
        name: row.name,
        targetOn: row.target_on,
        isOverdue: row.target_on !== null && row.target_on < todayVn,
      });
      openMilestonesByProject.set(row.project_id, list);
    }

    const projects: ProjectClientDeliveryBriefProjectItem[] = projectRows.map((p) => {
      const status = p.status as ProjectStatus;
      const isOngoing = status === 'active' || status === 'on_hold';
      const tAgg = taskMap.get(p.id);
      const mAgg = milestoneMap.get(p.id);
      const plAgg = portalLinkMap.get(p.id);
      const docAgg = portalDocMap.get(p.id);
      const delivAgg = portalDeliverableMap.get(p.id);
      const hoAgg = handoverMap.get(p.id);

      const taskCount = Number(tAgg?.task_count ?? 0);
      const openTaskCount = Number(tAgg?.open_task_count ?? 0);
      const doneTaskCount = Number(tAgg?.done_task_count ?? 0);
      const overdueTaskCount = Number(tAgg?.overdue_task_count ?? 0);

      const milestoneCount = Number(mAgg?.milestone_count ?? 0);
      const completedMilestoneCount = Number(mAgg?.completed_milestone_count ?? 0);
      const overdueMilestoneCount = Number(mAgg?.overdue_milestone_count ?? 0);

      const livePortalLinkCount = Number(plAgg?.live_portal_link_count ?? 0);
      const pendingPortalDocCount = Number(docAgg?.pending_doc_count ?? 0);
      const awaitingReviewPortalDocCount = Number(docAgg?.awaiting_review_doc_count ?? 0);
      const overduePortalDocCount = Number(docAgg?.overdue_doc_count ?? 0);

      const pendingDeliverableApprovalCount = Number(delivAgg?.pending_approval_count ?? 0);
      const changesRequestedDeliverableCount = Number(delivAgg?.changes_requested_count ?? 0);

      const handoverStatus = toHandoverStatus(hoAgg?.status);
      const handoverCompleted = handoverStatus === 'approved' || handoverStatus === 'published_to_portal';

      const nextDueOn = isOngoing
        ? pickEarliestIsoDate([
            tAgg?.next_task_due_on,
            mAgg?.next_milestone_due_on,
            docAgg?.next_doc_due_on,
            p.target_on,
          ])
        : null;

      const isOverdue =
        isOngoing &&
        ((p.target_on !== null && p.target_on < todayVn) ||
          overdueTaskCount > 0 ||
          overdueMilestoneCount > 0 ||
          overduePortalDocCount > 0);

      return {
        id: p.id,
        name: p.name,
        status,
        healthStatus: (p.health_status as ProjectHealthStatus | null) ?? null,
        targetOn: p.target_on,
        nextDueOn,
        isOverdue,
        progressPct: computePartyProjectProgressPct({
          taskCount,
          doneTaskCount,
          milestoneCount,
          completedMilestoneCount,
        }),
        taskCount,
        openTaskCount,
        doneTaskCount,
        overdueTaskCount,
        milestoneCount,
        completedMilestoneCount,
        overdueMilestoneCount,
        upcomingMilestones: openMilestonesByProject.get(p.id) ?? [],
        hasLivePortal: livePortalLinkCount > 0,
        pendingPortalDocCount,
        awaitingReviewPortalDocCount,
        overduePortalDocCount,
        pendingDeliverableApprovalCount,
        changesRequestedDeliverableCount,
        handoverStatus,
        handoverCompleted,
      };
    });

    return {
      partyId: input.partyId,
      partyName: resolved.party.name,
      todayVn: meta.todayVn,
      aiAllowed: true,
      aiStopped: meta.aiStopped,
      aiBudgetSpent: meta.aiBudgetSpent,
      totalVisible,
      counts,
      projects,
    };
  },
});

export const projectClientDeliveryBriefQueries = [projectClientDeliveryBriefSource] as const;
