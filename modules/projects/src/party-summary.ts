// SPDX-License-Identifier: AGPL-3.0-only
// Wave 33A Slice 1 (#10399, docs/plan/cross-app-deep-linking.md section 3 Gap 4 & section 6 Wave 2B):
// Customer 360 Projects summary (projects.project.by_party) and Post-Handover Email sequence enrollment options.
// Strictly follows cross-app isolation: reads ONLY ludy_projects.* and ludy_kernel.* (party, contact_point,
// mail_suppression via mailAddressHash, task) and calls Email read queries solely through caller-scoped ctx.query.
import { sql } from 'kysely';
import { mailAddressHash } from '@ludy/kernel';
import {
  isMailAddress,
  vietnamToday,
  zProjectByPartyInput,
  zProjectHandoverEmailEnrollOptionsInput,
  type EmailConsentEventView,
  type EmailContact,
  type EmailContactList,
  type EmailSequenceList,
  type EmailSubscriptionStatus,
  type EmailTopicList,
  type ProjectByPartyItem,
  type ProjectByPartyResult,
  type ProjectByPartyStatusCounts,
  type ProjectHandoverEmailAttestedOptInAction,
  type ProjectHandoverEmailContact,
  type ProjectHandoverEmailDoiAction,
  type ProjectHandoverEmailEnrollOptionsResult,
  type ProjectHandoverEmailIneligibleReason,
  type ProjectHandoverEmailSequenceOption,
  type ProjectHealthStatus,
  type ProjectPartyHandoverStatus,
  type ProjectStatus,
  type ProjectVisibility,
} from '@ludy/kernel-contract';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { READERS, WRITERS, loadProject, userOf } from './shared.ts';

const DUPLICATE_CHAIN_MAX_HOPS = 5;
const EMAIL_CONTACT_LIST_LOOKUP_LIMIT = 200;
const EMAIL_CONTACT_QUERY_MAX_LEN = 200;

export interface PartyProjectProgressInput {
  taskCount: number;
  doneTaskCount: number;
  milestoneCount: number;
  completedMilestoneCount: number;
}

/**
 * Computes deterministic 0..100 integer progress percentage for a Customer 360 project card.
 * Prefers task completion when visible tasks exist; otherwise falls back to milestone completion.
 */
export function computePartyProjectProgressPct(input: PartyProjectProgressInput): number {
  if (input.taskCount > 0) {
    const done = Math.max(0, Math.min(input.doneTaskCount, input.taskCount));
    return Math.round((done / input.taskCount) * 100);
  }
  if (input.milestoneCount > 0) {
    const completed = Math.max(0, Math.min(input.completedMilestoneCount, input.milestoneCount));
    return Math.round((completed / input.milestoneCount) * 100);
  }
  return 0;
}

/**
 * Picks the lexicographically earliest non-empty ISO YYYY-MM-DD date string from a list, or null when none exist.
 */
export function pickEarliestIsoDate(dates: ReadonlyArray<string | null | undefined>): string | null {
  let earliest: string | null = null;
  for (const raw of dates) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    if (earliest === null || trimmed < earliest) {
      earliest = trimmed;
    }
  }
  return earliest;
}

export interface EmailSequenceEligibilityInput {
  hasClientParty: boolean;
  erased: boolean;
  email: string | null;
  suppressed: boolean;
  subscriptionStatus: EmailSubscriptionStatus | null;
}

export interface EmailSequenceEligibilityResult {
  eligible: boolean;
  ineligibleReason: ProjectHandoverEmailIneligibleReason | null;
}

/**
 * Deterministically classifies whether a project client contact can be enrolled into an active Email sequence.
 * Enforces strict PDPL erasure, suppression, and opt-in precedence:
 *   no_client_party > erased > no_email > suppressed > already_subscribed > pending_double_opt_in > eligible.
 */
export function classifyEmailSequenceEligibility(
  input: EmailSequenceEligibilityInput,
): EmailSequenceEligibilityResult {
  if (!input.hasClientParty) {
    return { eligible: false, ineligibleReason: 'no_client_party' };
  }
  if (input.erased) {
    return { eligible: false, ineligibleReason: 'erased' };
  }
  if (!input.email || input.email.trim().length === 0) {
    return { eligible: false, ineligibleReason: 'no_email' };
  }
  if (input.suppressed) {
    return { eligible: false, ineligibleReason: 'suppressed' };
  }
  if (input.subscriptionStatus === 'subscribed') {
    return { eligible: false, ineligibleReason: 'already_subscribed' };
  }
  if (input.subscriptionStatus === 'pending') {
    return { eligible: false, ineligibleReason: 'pending_double_opt_in' };
  }
  return { eligible: true, ineligibleReason: null };
}

function emptyByPartyResult(partyId: string): ProjectByPartyResult {
  return {
    partyId,
    totalVisible: 0,
    truncated: false,
    counts: {
      active: 0,
      onHold: 0,
      done: 0,
      archived: 0,
    },
    projects: [],
  };
}

function toIsoTimestamp(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function normalizePartyEmail(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const normalized = raw.trim().toLowerCase();
  if (!normalized || !isMailAddress(normalized)) return null;
  return normalized;
}

async function isEmailModuleEnabled(ctx: QueryContext): Promise<boolean> {
  if (!ctx.installed('email')) return false;
  if (ctx.appEnabled && !(await ctx.appEnabled('email'))) return false;
  return true;
}

interface PartyResolutionRow {
  id: string;
  name: string;
  email: string | null;
  duplicate_of: string | null;
  erased_at: Date | null;
}

/**
 * Walks duplicate_of links within the caller's org to find the canonical party.
 * Returns null if the starting party does not exist in this org; sets erased=true if any node in the chain is erased.
 */
async function resolveCanonicalParty(
  ctx: QueryContext,
  partyId: string,
): Promise<{ party: PartyResolutionRow; erased: boolean } | null> {
  const first = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', 'name', 'email', 'duplicate_of', 'erased_at'])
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
      .select(['id', 'name', 'email', 'duplicate_of', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', current.duplicate_of)
      .executeTakeFirst();
    if (!parent) return null;
    if (parent.erased_at !== null) {
      return { party: parent, erased: true };
    }
    current = parent;
  }

  // Reject unresolved cycles or chains deeper than DUPLICATE_CHAIN_MAX_HOPS so callers never receive a non-canonical ID.
  if (current.duplicate_of !== null) return null;

  return { party: current, erased: false };
}

interface ProjectByPartyRow {
  id: string;
  name: string;
  status: string;
  visibility: string;
  health_status: string | null;
  start_on: string | null;
  target_on: string | null;
  updated_at: Date | string;
}

interface ProjectTaskAggRow {
  project_id: string;
  task_count: number;
  open_task_count: number;
  done_task_count: number;
  overdue_task_count: number;
  next_task_due_on: string | null;
}

interface ProjectMilestoneAggRow {
  project_id: string;
  milestone_count: number;
  completed_milestone_count: number;
  overdue_milestone_count: number;
  next_milestone_due_on: string | null;
}

interface ProjectPortalLinkAggRow {
  project_id: string;
  live_portal_link_count: number;
}

interface ProjectPortalDocAggRow {
  project_id: string;
  pending_doc_count: number;
  awaiting_review_doc_count: number;
  overdue_doc_count: number;
  next_doc_due_on: string | null;
}

interface ProjectPortalDeliverableAggRow {
  project_id: string;
  pending_approval_count: number;
  changes_requested_count: number;
}

interface ProjectHandoverAggRow {
  project_id: string;
  id: string;
  status: string;
}

function toHandoverStatus(raw: string | null | undefined): ProjectPartyHandoverStatus {
  if (raw === 'draft' || raw === 'approved' || raw === 'published_to_portal') {
    return raw;
  }
  return 'none';
}

export const projectByParty = defineQuery({
  name: 'projects.project.by_party',
  input: zProjectByPartyInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectByPartyResult> => {
    userOf(ctx.actor);

    // Resolve canonical party without leaking existence of missing, erased, or cross-org parties.
    const resolved = await resolveCanonicalParty(ctx, input.partyId);
    if (!resolved || resolved.erased) {
      return emptyByPartyResult(input.partyId);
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

    const now = new Date();
    const todayVn = vietnamToday(now);

    const [{ rows: statusCountRows }, { rows: projectRows }] = await Promise.all([
      sql<{ status: string; n: number }>`
        SELECT p.status, pg_catalog.count(*)::int AS n
        FROM ludy_projects.project p
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND p.is_template = FALSE
          AND p.client_party_id = ANY(${partyIds}::uuid[])
        GROUP BY p.status`.execute(ctx.trx),
      sql<ProjectByPartyRow>`
        SELECT
          p.id,
          p.name,
          p.status,
          p.visibility,
          p.health_status,
          p.start_on::text AS start_on,
          p.target_on::text AS target_on,
          p.updated_at
        FROM ludy_projects.project p
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND p.is_template = FALSE
          AND p.client_party_id = ANY(${partyIds}::uuid[])
          AND (${input.includeArchived}::boolean OR p.status <> 'archived')
        ORDER BY
          CASE p.status
            WHEN 'active' THEN 0
            WHEN 'on_hold' THEN 1
            WHEN 'done' THEN 2
            ELSE 3
          END ASC,
          p.updated_at DESC,
          p.id DESC
        LIMIT ${input.limit}`.execute(ctx.trx),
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

    const totalVisible = input.includeArchived
      ? counts.active + counts.onHold + counts.done + counts.archived
      : counts.active + counts.onHold + counts.done;

    if (projectRows.length === 0) {
      return {
        partyId: input.partyId,
        totalVisible,
        truncated: false,
        counts,
        projects: [],
      };
    }

    const projectIds = projectRows.map((p) => p.id);

    const [
      { rows: taskRows },
      { rows: milestoneRows },
      { rows: portalLinkRows },
      { rows: portalDocRows },
      { rows: portalDeliverableRows },
      { rows: handoverRows },
    ] = await Promise.all([
      sql<ProjectTaskAggRow>`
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
      sql<ProjectMilestoneAggRow>`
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
      sql<ProjectPortalLinkAggRow>`
        SELECT
          pl.project_id,
          pg_catalog.count(*)::int AS live_portal_link_count
        FROM ludy_projects.portal_link pl
        WHERE pl.org_id = ${ctx.orgId}::uuid
          AND pl.project_id = ANY(${projectIds}::uuid[])
          AND pl.revoked_at IS NULL
          AND pl.expires_at > ${now}::timestamptz
        GROUP BY pl.project_id`.execute(ctx.trx),
      sql<ProjectPortalDocAggRow>`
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
      sql<ProjectPortalDeliverableAggRow>`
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
      sql<ProjectHandoverAggRow>`
        SELECT DISTINCT ON (hp.project_id)
          hp.project_id,
          hp.id,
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

    const projects: ProjectByPartyItem[] = projectRows.map((p) => {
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
        visibility: p.visibility as ProjectVisibility,
        healthStatus: (p.health_status as ProjectHealthStatus | null) ?? null,
        startOn: p.start_on,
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
        hasLivePortal: livePortalLinkCount > 0,
        livePortalLinkCount,
        pendingPortalDocCount,
        awaitingReviewPortalDocCount,
        overduePortalDocCount,
        pendingDeliverableApprovalCount,
        changesRequestedDeliverableCount,
        handoverStatus,
        handoverCompleted,
        latestHandoverPackId: hoAgg?.id ?? null,
        updatedAt: toIsoTimestamp(p.updated_at),
      };
    });

    return {
      partyId: input.partyId,
      totalVisible,
      truncated: totalVisible > projects.length,
      counts,
      projects,
    };
  },
});

async function lookupLiveSuppressionByEmail(
  ctx: QueryContext,
  emailNorm: string,
): Promise<{ scope: 'all' | 'marketing' | 'followup'; reason: string } | null> {
  const hash = await mailAddressHash(ctx, emailNorm);
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.mail_suppression')
    .select(['scope', 'reason'])
    .where('org_id', '=', ctx.orgId)
    .where('to_hash', '=', hash)
    .where('lifted_at', 'is', null)
    .execute();

  let picked: { scope: 'all' | 'marketing' | 'followup'; reason: string } | null = null;
  for (const row of rows) {
    if (row.scope !== 'all' && row.scope !== 'marketing') continue;
    if (!picked) {
      picked = { scope: row.scope, reason: row.reason };
      continue;
    }
    if (picked.reason === 'erasure') continue;
    if (row.reason === 'erasure' || (row.scope === 'all' && picked.scope !== 'all')) {
      picked = { scope: row.scope, reason: row.reason };
    }
  }
  return picked;
}

export const projectHandoverEmailEnrollOptions = defineQuery({
  name: 'projects.handover.email_enroll_options',
  input: zProjectHandoverEmailEnrollOptionsInput,
  access: WRITERS,
  handler: async (ctx, input): Promise<ProjectHandoverEmailEnrollOptionsResult> => {
    userOf(ctx.actor);

    // Enforces tenant RLS, #2604 private-project visibility, and template exclusion (404 PROJECT_NOT_FOUND).
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId);

    if (!(await isEmailModuleEnabled(ctx))) {
      return {
        projectId: project.id,
        emailEnabled: false,
        contact: null,
        sequences: [],
      };
    }

    const [seqLookup, topicLookup] = await Promise.all([
      ctx.query<EmailSequenceList>('email.sequence.list', { status: 'active', triggerKind: 'topic_subscribed' }),
      ctx.query<EmailTopicList>('email.topic.list', {}),
    ]);
    if (seqLookup.status !== 'ok' || topicLookup.status !== 'ok') {
      return {
        projectId: project.id,
        emailEnabled: false,
        contact: null,
        sequences: [],
      };
    }

    // Only R2-approved active topic_subscribed sequences on non-archived topics whose approved content matches current content are enrollable via topic opt-in.
    const liveTopicIds = new Set(
      topicLookup.value.topics.filter((t) => t.archivedAt === null).map((t) => t.id),
    );
    const approvedSequences = seqLookup.value.sequences.filter(
      (s) =>
        s.status === 'active' &&
        s.triggerKind === 'topic_subscribed' &&
        s.approvedContentHash !== null &&
        s.approvedContentHash === s.currentContentHash &&
        liveTopicIds.has(s.topicId),
    );

    let contact: ProjectHandoverEmailContact | null = null;
    const subscriptionByTopic = new Map<string, EmailSubscriptionStatus>();

    if (project.client_party_id !== null) {
      const resolved = await resolveCanonicalParty(ctx, project.client_party_id);
      if (resolved) {
        const canonicalParty = resolved.party;
        if (resolved.erased) {
          contact = {
            partyId: canonicalParty.id,
            partyName: null,
            contactPointId: null,
            email: null,
            erased: true,
            suppressed: false,
            suppressionScope: null,
            suppressionReason: null,
          };
        } else {
          // Match email.contact.invite's primary email resolution order:
          // oldest non-erased email contact_point on canonical party, else canonical party.email.
          const cp = await ctx.trx
            .selectFrom('ludy_kernel.contact_point')
            .select(['id', 'value_norm'])
            .where('org_id', '=', ctx.orgId)
            .where('party_id', '=', canonicalParty.id)
            .where('kind', '=', 'email')
            .where('erased_at', 'is', null)
            .where('value_norm', 'is not', null)
            .orderBy('created_at', 'asc')
            .orderBy('id', 'asc')
            .limit(1)
            .executeTakeFirst();

          let contactPointId: string | null = cp?.id ?? null;
          const resolvedEmail = normalizePartyEmail(cp?.value_norm ?? canonicalParty.email);

          let suppressed = false;
          let suppressionScope: 'all' | 'marketing' | 'followup' | null = null;
          let suppressionReason: string | null = null;

          if (resolvedEmail !== null) {
            let matchedContact: EmailContact | undefined;
            if (contactPointId !== null) {
              const contactLookup = await ctx.query<EmailContactList>('email.contact.list', {
                query: resolvedEmail.slice(0, EMAIL_CONTACT_QUERY_MAX_LEN),
                includeErased: false,
                limit: EMAIL_CONTACT_LIST_LOOKUP_LIMIT,
              });
              if (contactLookup.status === 'ok') {
                matchedContact = contactLookup.value.contacts.find((c) => c.id === contactPointId);
              }
            }

            if (matchedContact) {
              contactPointId = matchedContact.id;
              suppressed = matchedContact.suppressed;
              suppressionScope = matchedContact.suppressionScope;
              suppressionReason = matchedContact.suppressionReason;
              for (const sub of matchedContact.subscriptions) {
                subscriptionByTopic.set(sub.topicId, sub.status);
              }
            } else {
              // Exact hash lookup so suppressed addresses without an existing contact_point (or overflowing email.contact.list) are ALWAYS blocked.
              const sup = await lookupLiveSuppressionByEmail(ctx, resolvedEmail);
              if (sup) {
                suppressed = true;
                suppressionScope = sup.scope;
                suppressionReason = sup.reason;
              }
              // When a contact_point exists but was truncated out of email.contact.list (e.g., >200 LIKE matches),
              // derive per-topic status from exact contactPointId consent history (ordered newest first).
              if (contactPointId !== null) {
                const historyLookup = await ctx.query<{ events: EmailConsentEventView[] }>('email.consent.history', {
                  contactPointId,
                  limit: EMAIL_CONTACT_LIST_LOOKUP_LIMIT,
                });
                if (historyLookup.status === 'ok') {
                  for (const ev of historyLookup.value.events) {
                    if (subscriptionByTopic.has(ev.topicId)) continue;
                    if (ev.action === 'opt_out') {
                      subscriptionByTopic.set(ev.topicId, 'unsubscribed');
                    } else if (ev.action === 'confirm') {
                      subscriptionByTopic.set(ev.topicId, 'subscribed');
                    } else if (ev.action === 'opt_in') {
                      subscriptionByTopic.set(ev.topicId, ev.basis === 'double_opt_in' ? 'pending' : 'subscribed');
                    }
                  }
                }
              }
            }
          }

          contact = {
            partyId: canonicalParty.id,
            partyName: canonicalParty.name,
            contactPointId,
            email: resolvedEmail,
            erased: false,
            suppressed,
            suppressionScope,
            suppressionReason,
          };
        }
      }
    }

    const sequences: ProjectHandoverEmailSequenceOption[] = approvedSequences.map((seq) => {
      const subscriptionStatus = subscriptionByTopic.get(seq.topicId) ?? null;
      const classification = classifyEmailSequenceEligibility({
        hasClientParty: contact !== null,
        erased: contact?.erased ?? false,
        email: contact?.email ?? null,
        suppressed: contact?.suppressed ?? false,
        subscriptionStatus,
      });

      let recommendedAction: ProjectHandoverEmailDoiAction | null = null;
      let attestedOptInAction: ProjectHandoverEmailAttestedOptInAction | null = null;

      if (classification.eligible && contact !== null && contact.email !== null) {
        recommendedAction = {
          command: 'email.contact.invite',
          rpcProcedure: 'email.contactInvite',
          mode: 'double_opt_in',
          params: {
            partyId: contact.partyId,
            topicId: seq.topicId,
          },
        };
        if (contact.contactPointId !== null) {
          attestedOptInAction = {
            command: 'email.subscription.change',
            rpcProcedure: 'email.changeSubscription',
            mode: 'human_attested_opt_in',
            params: {
              contactPointId: contact.contactPointId,
              topicId: seq.topicId,
              action: 'opt_in',
              basis: 'in_person',
            },
          };
        } else {
          attestedOptInAction = {
            command: 'email.contact.create',
            rpcProcedure: 'email.createContact',
            mode: 'human_attested_opt_in',
            params: {
              partyId: contact.partyId,
              email: contact.email,
              topicIds: [seq.topicId],
              consentBasis: 'in_person',
            },
          };
        }
      }

      return {
        sequenceId: seq.id,
        sequenceName: seq.name,
        topicId: seq.topicId,
        topicName: seq.topicName,
        stepCount: seq.stepCount,
        stopOnReply: seq.stopOnReply,
        stopOnUnsubscribe: seq.stopOnUnsubscribe,
        subscriptionStatus,
        eligible: classification.eligible,
        ineligibleReason: classification.ineligibleReason,
        recommendedAction,
        attestedOptInAction,
      };
    });

    return {
      projectId: project.id,
      emailEnabled: true,
      contact,
      sequences,
    };
  },
});

export const projectPartySummaryQueries = [
  projectByParty,
  projectHandoverEmailEnrollOptions,
] as const;
