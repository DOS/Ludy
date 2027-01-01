// SPDX-License-Identifier: AGPL-3.0-only
// Wave J3: Visual Multi-Branch Customer Journey Builder commands & queries (#13110).
// - Strict DAG validation (acyclic, max 25 nodes, strict whitelist)
// - R2 human owner/admin approval on canonical content hash before activation
// - Zero-side-effect dry-run preview simulator
// - Bounded worker execution with live consent/ZNS opt-in, quiet hours (UTC+7), and frequency cap guards
import { sql } from 'kysely';
import { z } from 'zod';
import {
  batchCreateMailMessages,
  countMonthlyBillableOutboundEmails,
  kernelManifest,
  mailAddressHash,
  resolvePartyZnsConsents,
} from '@ludy/kernel';
import {
  EMAIL_JOURNEY_DEFAULT_MAX_STEPS,
  EMAIL_JOURNEY_LIVE_CONDITION_FIELDS,
  EMAIL_JOURNEY_LIVE_TRIGGER_KINDS,
  EMAIL_JOURNEY_TEMPLATES,
  EMAIL_MAX_24H_MARKETING_PER_ADDRESS,
  findUnsupportedLiveJourneyIssues,
  lintEmailCampaignContent,
  tableWrite,
  validateJourneyGraph,
  zEmailJourneyCreateInput,
  zEmailJourneyDecideInput,
  zEmailJourneyDryRunInput,
  zEmailJourneyDryRunSample,
  zEmailJourneyEnrollInput,
  zEmailJourneyGetInput,
  zEmailJourneyListInput,
  zEmailJourneyRefInput,
  zEmailJourneyStopEnrollmentInput,
  zEmailJourneyTemplatesInput,
  zEmailJourneyUpdateInput,
  zId,
  zJourneyGraph,
  type EmailJourneyCounts,
  type EmailJourneyDetail,
  type EmailJourneyDryRunResult,
  type EmailJourneyDryRunSample,
  type EmailJourneyEnrollResult,
  type EmailJourneyEnrollmentStatus,
  type EmailJourneyEnrollmentView,
  type EmailJourneyExitReason,
  type EmailJourneyList,
  type EmailJourneyNodeStat,
  type EmailJourneyStatus,
  type EmailJourneyStepOutcome,
  type EmailJourneySummary,
  type EmailJourneyTemplateKey,
  type EmailJourneyTemplatesResult,
  type EmailJourneyTriggerKind,
  type EmailTemplateLocale,
  type JourneyGraph,
  type JourneyNode,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type QueryContext,
} from '@ludy/kernel-runtime';
import {
  BULK_CAP_DEFER_LIMIT,
  capDeferBaseWakeAt,
  computeCapDeferWakeAt,
  type CapDeferQuietHours,
  type EmailOrgCapDeferReason,
} from './cap-defer.ts';
import {
  enforceMarketingGuardInTx,
  getContextEmailQuota,
  isOrgEmailDeferActive,
  progressWarmupIfDueInTx,
  readMarketingSetting,
  resolveOrgMarketingFrom,
  type CampaignRenderContextResult,
} from './campaigns.ts';
import {
  defaultLegalAddressForPack,
  normalizeCampaignSubject,
  renderEmailTemplate,
  resolveEmailDefaultPublicUrl,
  sampleMergeFields,
  type MarketingFooterContext,
} from './domain/index.ts';
import {
  computeJourneyContentHash,
  evaluateJourneyCondition,
  extractTriggerKindFromGraph,
  findNextEdge,
  isVietnamQuietHour,
  nextActiveWindowAfterQuietHours,
  simulateJourneyDryRun,
} from './journey-graph.ts';
import { emailManifest } from './manifest.ts';
import { readOrgEmailLocale } from './org-locale.ts';
import { deploymentPublicUrl } from './settings.ts';

const ALL_ROLES = ['owner', 'admin', 'member', 'viewer'] as const;
const MEMBERS = ['owner', 'admin', 'member'] as const;
const ADMINS = ['owner', 'admin'] as const;

const RECENT_ENROLLMENTS_LIMIT = 50;
const MAX_INLINE_STEPS_PER_TICK = 5;
const DEFER_DOMAIN_MS = 15 * 60_000;
const LIVE_TRIGGER_KIND_SET: ReadonlySet<string> = new Set(EMAIL_JOURNEY_LIVE_TRIGGER_KINDS);
const LIVE_CONDITION_FIELD_SET: ReadonlySet<string> = new Set(EMAIL_JOURNEY_LIVE_CONDITION_FIELDS);

export type EmailJourneyOrgCapDeferReason = EmailOrgCapDeferReason;
export type EmailJourneyDeferReason = 'quiet_hours' | 'domain' | EmailJourneyOrgCapDeferReason;

type JourneyQuietHours = CapDeferQuietHours;

function assertJourneyLiveCapabilitiesSupported(graph: JourneyGraph): void {
  const issues = findUnsupportedLiveJourneyIssues(graph);
  if (issues.length === 0) return;
  const first = issues[0]!;
  switch (first.code) {
    case 'JOURNEY_ZNS_NOT_ENABLED':
      throw new DomainError('JOURNEY_ZNS_NOT_ENABLED', 422, first.message);
    case 'JOURNEY_TRIGGER_UNSUPPORTED':
      throw new DomainError('JOURNEY_TRIGGER_UNSUPPORTED', 422, first.message);
    case 'JOURNEY_CONDITION_UNSUPPORTED':
      throw new DomainError('JOURNEY_CONDITION_UNSUPPORTED', 422, first.message);
  }
}

function isHumanUser<T extends Pick<QueryContext, 'actor' | 'agent' | 'memberVy' | 'memberBriefing'>>(
  ctx: T,
): ctx is T & { actor: { type: 'user'; userId: string } } {
  return (
    ctx.actor.type === 'user' &&
    !ctx.actor.mcp &&
    !ctx.actor.extension &&
    !ctx.actor.bot &&
    !ctx.agent &&
    !ctx.memberVy &&
    !ctx.memberBriefing
  );
}

function parseGraphOrThrow(raw: unknown, maxSteps: number): { graph: JourneyGraph; hasExternalActions: boolean } {
  const check = validateJourneyGraph(raw, maxSteps);
  if (!check.valid) {
    throw new DomainError(
      'JOURNEY_GRAPH_INVALID',
      422,
      check.issues[0]?.message ?? 'Journey graph failed DAG validation',
    );
  }
  const parsed = zJourneyGraph.parse(raw);
  return { graph: parsed, hasExternalActions: check.hasExternalActions };
}

function parseStoredGraph(raw: unknown): JourneyGraph {
  const parsed = zJourneyGraph.safeParse(raw);
  if (parsed.success) return parsed.data;
  return {
    version: 1,
    entryNodeId: 'trigger',
    nodes: [
      { id: 'trigger', type: 'trigger', label: 'Trigger', triggerKind: 'manual' },
      { id: 'exit', type: 'exit', label: 'Exit' },
    ],
    edges: [{ from: 'trigger', to: 'exit', branch: 'next' }],
  };
}

function emptyCounts(): EmailJourneyCounts {
  return {
    active: 0,
    waiting: 0,
    completed: 0,
    exited: 0,
    paused: 0,
    failed: 0,
    total: 0,
  };
}

function bumpCount(counts: EmailJourneyCounts, status: EmailJourneyEnrollmentStatus, n: number): void {
  counts.total += n;
  switch (status) {
    case 'active':
      counts.active += n;
      break;
    case 'waiting':
      counts.waiting += n;
      break;
    case 'completed':
      counts.completed += n;
      break;
    case 'exited':
      counts.exited += n;
      break;
    case 'paused':
      counts.paused += n;
      break;
    case 'failed':
      counts.failed += n;
      break;
  }
}

async function ensureActiveTopic(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  topicId: string,
): Promise<{ id: string; name: string }> {
  const topic = await ctx.trx
    .selectFrom('ludy_email.topic')
    .select(['id', 'name', 'archived_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', topicId)
    .executeTakeFirst();
  if (!topic || topic.archived_at !== null) {
    throw new DomainError('TOPIC_NOT_FOUND', 404, 'Topic not found or archived');
  }
  return { id: topic.id, name: topic.name };
}

function assertJourneyEmailNodesLintClean(graph: JourneyGraph, qcLabelEnabled: boolean): void {
  for (const node of graph.nodes) {
    if (node.type !== 'action_email') continue;
    const issues = lintEmailCampaignContent({
      subject: normalizeCampaignSubject(node.subject, qcLabelEnabled),
      preheader: node.preheader ?? '',
      blocks: node.blocks,
      qcLabelEnabled,
    });
    const blocking = issues.find((i) => i.severity === 'error');
    if (blocking) {
      throw new DomainError('JOURNEY_LINT_ERROR', 422, `Node "${node.label}": ${blocking.detail}`);
    }
  }
}

interface JourneyRow {
  id: string;
  name: string;
  description: string | null;
  template_key: EmailJourneyTemplateKey | null;
  topic_id: string;
  topic_name: string;
  trigger_kind: EmailJourneyTriggerKind;
  status: EmailJourneyStatus;
  graph: unknown;
  quiet_hours_enabled: boolean;
  quiet_start_hour: number;
  quiet_end_hour: number;
  max_steps_per_enrollment: number;
  max_sends_per_24h: number;
  requires_external_approval: boolean;
  content_hash: string;
  approved_content_hash: string | null;
  approved_at: Date | null;
  ai_drafted: boolean;
  created_at: Date;
  updated_at: Date;
}

function mapSummary(row: JourneyRow, counts: EmailJourneyCounts): EmailJourneySummary {
  const graph = parseStoredGraph(row.graph);
  const hasExternalActions = graph.nodes.some((n) => n.type === 'action_email' || n.type === 'action_zns');
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    templateKey: row.template_key,
    topicId: row.topic_id,
    topicName: row.topic_name,
    triggerKind: row.trigger_kind,
    status: row.status,
    nodeCount: graph.nodes.length,
    hasExternalActions,
    quietHoursEnabled: row.quiet_hours_enabled,
    quietStartHour: row.quiet_start_hour,
    quietEndHour: row.quiet_end_hour,
    maxStepsPerEnrollment: row.max_steps_per_enrollment,
    maxSendsPer24h: row.max_sends_per_24h,
    requiresExternalApproval: row.requires_external_approval,
    aiDrafted: row.ai_drafted,
    contentHash: row.content_hash,
    approvedContentHash: row.approved_content_hash,
    approvedAt: row.approved_at ? row.approved_at.toISOString() : null,
    counts,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

async function loadJourneyDetail(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  journeyId: string,
): Promise<EmailJourneyDetail | null> {
  const row = (await ctx.trx
    .selectFrom('ludy_email.journey as j')
    .innerJoin('ludy_email.topic as tp', (join) =>
      join.onRef('tp.org_id', '=', 'j.org_id').onRef('tp.id', '=', 'j.topic_id'),
    )
    .select([
      'j.id',
      'j.name',
      'j.description',
      'j.template_key',
      'j.topic_id',
      'tp.name as topic_name',
      'j.trigger_kind',
      'j.status',
      'j.graph',
      'j.quiet_hours_enabled',
      'j.quiet_start_hour',
      'j.quiet_end_hour',
      'j.max_steps_per_enrollment',
      'j.max_sends_per_24h',
      'j.requires_external_approval',
      'j.content_hash',
      'j.approved_content_hash',
      'j.approved_at',
      'j.ai_drafted',
      'j.created_at',
      'j.updated_at',
    ])
    .where('j.org_id', '=', ctx.orgId)
    .where('j.id', '=', journeyId)
    .executeTakeFirst()) as JourneyRow | undefined;

  if (!row) return null;

  const graph = parseStoredGraph(row.graph);

  const { rows: statusAgg } = await sql<{ status: EmailJourneyEnrollmentStatus; cnt: string }>`
    SELECT status, pg_catalog.count(*)::text AS cnt
      FROM ludy_email.journey_enrollment
     WHERE org_id = ${ctx.orgId}::uuid AND journey_id = ${journeyId}::uuid
     GROUP BY status`.execute(ctx.trx);

  const counts = emptyCounts();
  for (const agg of statusAgg) {
    bumpCount(counts, agg.status, Number(agg.cnt));
  }

  const { rows: logAgg } = await sql<{ node_id: string; outcome: EmailJourneyStepOutcome; cnt: string }>`
    SELECT node_id, outcome, pg_catalog.count(*)::text AS cnt
      FROM ludy_email.journey_step_log
     WHERE org_id = ${ctx.orgId}::uuid AND journey_id = ${journeyId}::uuid
     GROUP BY node_id, outcome`.execute(ctx.trx);

  const { rows: reachedAgg } = await sql<{ node_id: string; reached_cnt: string }>`
    SELECT node_id, pg_catalog.count(DISTINCT enrollment_id)::text AS reached_cnt
      FROM ludy_email.journey_step_log
     WHERE org_id = ${ctx.orgId}::uuid AND journey_id = ${journeyId}::uuid
     GROUP BY node_id`.execute(ctx.trx);

  const { rows: activeNodeAgg } = await sql<{ current_node_id: string; cnt: string }>`
    SELECT current_node_id, pg_catalog.count(*)::text AS cnt
      FROM ludy_email.journey_enrollment
     WHERE org_id = ${ctx.orgId}::uuid
       AND journey_id = ${journeyId}::uuid
       AND status IN ('active', 'waiting')
     GROUP BY current_node_id`.execute(ctx.trx);

  const activeByNode = new Map<string, number>();
  for (const a of activeNodeAgg) activeByNode.set(a.current_node_id, Number(a.cnt));

  const reachedByNode = new Map<string, number>();
  for (const r of reachedAgg) reachedByNode.set(r.node_id, Number(r.reached_cnt));

  const statByNode = new Map<string, EmailJourneyNodeStat>();
  for (const node of graph.nodes) {
    statByNode.set(node.id, {
      nodeId: node.id,
      reached: reachedByNode.get(node.id) ?? 0,
      executed: 0,
      branchYes: 0,
      branchNo: 0,
      skippedConsent: 0,
      deferred: 0,
      activeHere: activeByNode.get(node.id) ?? 0,
    });
  }
  for (const agg of logAgg) {
    const stat = statByNode.get(agg.node_id);
    if (!stat) continue;
    const n = Number(agg.cnt);
    if (agg.outcome === 'executed' || agg.outcome === 'entered' || agg.outcome === 'exited' || agg.outcome === 'scheduled_wait') {
      stat.executed += n;
    } else if (agg.outcome === 'branch_yes') {
      stat.branchYes += n;
    } else if (agg.outcome === 'branch_no') {
      stat.branchNo += n;
    } else if (agg.outcome === 'skipped_consent' || agg.outcome === 'skipped_freq_cap') {
      stat.skippedConsent += n;
    } else if (agg.outcome === 'deferred_quiet_hours' || agg.outcome === 'deferred_cap' || agg.outcome === 'deferred_domain') {
      stat.deferred += n;
    }
  }

  const enrollRows = await ctx.trx
    .selectFrom('ludy_email.journey_enrollment as e')
    .leftJoin('ludy_kernel.contact_point as cp', (join) =>
      join.onRef('cp.org_id', '=', 'e.org_id').onRef('cp.id', '=', 'e.contact_point_id'),
    )
    .leftJoin('ludy_kernel.party as p', (join) =>
      join.onRef('p.org_id', '=', 'cp.org_id').onRef('p.id', '=', 'cp.party_id'),
    )
    .select([
      'e.id',
      'e.journey_id',
      'e.contact_point_id',
      'e.party_id',
      'cp.value_norm as contact_email',
      'p.name as contact_name',
      'e.current_node_id',
      'e.status',
      'e.exit_reason',
      'e.next_run_at',
      'e.step_count',
      'e.enrolled_at',
      'e.completed_at',
      'e.updated_at',
    ])
    .where('e.org_id', '=', ctx.orgId)
    .where('e.journey_id', '=', journeyId)
    .orderBy('e.enrolled_at', 'desc')
    .orderBy('e.id', 'desc')
    .limit(RECENT_ENROLLMENTS_LIMIT)
    .execute();

  const recentEnrollments: EmailJourneyEnrollmentView[] = enrollRows.map((e) => ({
    id: e.id,
    journeyId: e.journey_id,
    contactPointId: e.contact_point_id,
    partyId: e.party_id ?? null,
    contactEmail: e.contact_email ?? null,
    contactName: e.contact_name ?? null,
    currentNodeId: e.current_node_id,
    status: e.status,
    exitReason: e.exit_reason ?? null,
    nextRunAt: e.next_run_at ? e.next_run_at.toISOString() : null,
    stepCount: e.step_count,
    enrolledAt: e.enrolled_at.toISOString(),
    completedAt: e.completed_at ? e.completed_at.toISOString() : null,
    updatedAt: e.updated_at.toISOString(),
  }));

  return {
    ...mapSummary(row, counts),
    graph,
    nodeStats: graph.nodes.map((n) => statByNode.get(n.id)!),
    recentEnrollments,
  };
}

async function resolveContactLiveProfile(
  ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date },
  params: {
    contactPointId: string;
    topicId: string | null;
    since?: Date;
    snapshot?: unknown;
  },
): Promise<{
  emailNorm: string | null;
  emailHash: string | null;
  partyId: string | null;
  erased: boolean;
  profile: EmailJourneyDryRunSample;
}> {
  const cp = await ctx.trx
    .selectFrom('ludy_kernel.contact_point')
    .select(['id', 'party_id', 'kind', 'value_norm', 'erased_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', params.contactPointId)
    .executeTakeFirst();

  if (!cp || cp.erased_at !== null || cp.kind !== 'email' || !cp.value_norm) {
    return {
      emailNorm: null,
      emailHash: null,
      partyId: cp?.party_id ?? null,
      erased: true,
      profile: {
        emailSubscribed: false,
        emailSuppressed: true,
        znsOptedIn: false,
        hasOpenQuote: false,
        orderCount: 0,
        daysInactive: 0,
        hasReplied: false,
        sendsLast24h: 0,
        tags: [],
        simulatedVietnamHour: 10,
      },
    };
  }

  let emailSubscribed = false;
  if (params.topicId) {
    const sub = await ctx.trx
      .selectFrom('ludy_email.subscription')
      .select('status')
      .where('org_id', '=', ctx.orgId)
      .where('contact_point_id', '=', cp.id)
      .where('topic_id', '=', params.topicId)
      .executeTakeFirst();
    emailSubscribed = sub?.status === 'subscribed';
  }

  const hash = await mailAddressHash(ctx, cp.value_norm);
  const activeSup = await ctx.trx
    .selectFrom('ludy_kernel.mail_suppression')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('to_hash', '=', hash)
    .where('scope', '<>', 'followup')
    .where('lifted_at', 'is', null)
    .limit(1)
    .executeTakeFirst();

  const now = ctx.now ?? new Date();
  const since24h = new Date(now.getTime() - 86_400_000);
  const { rows: freqRows } = await sql<{ cnt: string }>`
    SELECT pg_catalog.count(*)::text AS cnt
      FROM ludy_kernel.mail_message
     WHERE org_id = ${ctx.orgId}::uuid
       AND stream = 'marketing'
       AND to_hash = ${hash}
       AND (
         status IN ('queued', 'sending')
         OR (
           status IN ('sent', 'delivered', 'bounced', 'complained', 'ambiguous')
           AND COALESCE(sent_at, created_at) >= ${since24h}
         )
       )`.execute(ctx.trx);

  let znsOptedIn = false;
  if (cp.party_id) {
    const party = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'phone', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', cp.party_id)
      .executeTakeFirst();
    if (party) {
      const consents = await resolvePartyZnsConsents(ctx, [party]);
      const consent = consents.get(party.id);
      znsOptedIn = Boolean(consent?.proven && !consent.revoked);
    }
  }

  const replySince = params.since ?? new Date(now.getTime() - 30 * 86_400_000);
  let hasReplied = false;
  if (cp.party_id) {
    const { rows: byParty } = await sql<{ found: number }>`
      SELECT 1 AS found
        FROM ludy_kernel.conversation c
        JOIN ludy_kernel.conversation_message cm
          ON cm.org_id = c.org_id AND cm.conversation_id = c.id
       WHERE c.org_id = ${ctx.orgId}::uuid
         AND c.party_id = ${cp.party_id}::uuid
         AND cm.direction = 'in'
         AND GREATEST(cm.sent_at, cm.received_at) >= ${replySince}
       LIMIT 1`.execute(ctx.trx);
    hasReplied = byParty.length > 0;
  }
  if (!hasReplied) {
    const { rows: byEmail } = await sql<{ found: number }>`
      SELECT 1 AS found
        FROM ludy_kernel.conversation_identity ci
        JOIN ludy_kernel.conversation c
          ON c.org_id = ci.org_id AND c.identity_id = ci.id
        JOIN ludy_kernel.conversation_message cm
          ON cm.org_id = c.org_id AND cm.conversation_id = c.id
       WHERE ci.org_id = ${ctx.orgId}::uuid
         AND ci.provider = 'email'
         AND pg_catalog.lower(ci.external_user_id) = ${cp.value_norm}
         AND cm.direction = 'in'
         AND GREATEST(cm.sent_at, cm.received_at) >= ${replySince}
       LIMIT 1`.execute(ctx.trx);
    hasReplied = byEmail.length > 0;
  }

  const snapObj =
    params.snapshot && typeof params.snapshot === 'object' && !Array.isArray(params.snapshot)
      ? (params.snapshot as Record<string, unknown>)
      : {};
  const snapTags = Array.isArray(snapObj.tags)
    ? snapObj.tags.filter((t): t is string => typeof t === 'string')
    : [];

  return {
    emailNorm: cp.value_norm,
    emailHash: hash,
    partyId: cp.party_id ?? null,
    erased: false,
    profile: {
      emailSubscribed,
      emailSuppressed: Boolean(activeSup),
      znsOptedIn,
      hasOpenQuote: false,
      orderCount: 0,
      daysInactive: 0,
      hasReplied,
      sendsLast24h: Number(freqRows[0]?.cnt ?? '0'),
      tags: snapTags,
      simulatedVietnamHour: 10,
    },
  };
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------
export const emailJourneyList = defineQuery({
  name: 'email.journey.list',
  input: zEmailJourneyListInput,
  access: MEMBERS,
  handler: async (ctx, input): Promise<EmailJourneyList> => {
    let q = ctx.trx
      .selectFrom('ludy_email.journey as j')
      .innerJoin('ludy_email.topic as tp', (join) =>
        join.onRef('tp.org_id', '=', 'j.org_id').onRef('tp.id', '=', 'j.topic_id'),
      )
      .select([
        'j.id',
        'j.name',
        'j.description',
        'j.template_key',
        'j.topic_id',
        'tp.name as topic_name',
        'j.trigger_kind',
        'j.status',
        'j.graph',
        'j.quiet_hours_enabled',
        'j.quiet_start_hour',
        'j.quiet_end_hour',
        'j.max_steps_per_enrollment',
        'j.max_sends_per_24h',
        'j.requires_external_approval',
        'j.content_hash',
        'j.approved_content_hash',
        'j.approved_at',
        'j.ai_drafted',
        'j.created_at',
        'j.updated_at',
      ])
      .where('j.org_id', '=', ctx.orgId);

    if (input.status) q = q.where('j.status', '=', input.status);

    const rows = (await q.orderBy('j.updated_at', 'desc').orderBy('j.id', 'desc').limit(100).execute()) as JourneyRow[];
    if (rows.length === 0) return { journeys: [] };

    const ids = rows.map((r) => r.id);
    const { rows: aggRows } = await sql<{
      journey_id: string;
      status: EmailJourneyEnrollmentStatus;
      cnt: string;
    }>`
      SELECT journey_id, status, pg_catalog.count(*)::text AS cnt
        FROM ludy_email.journey_enrollment
       WHERE org_id = ${ctx.orgId}::uuid AND journey_id = ANY(${ids}::uuid[])
       GROUP BY journey_id, status`.execute(ctx.trx);

    const countsById = new Map<string, EmailJourneyCounts>();
    for (const agg of aggRows) {
      const c = countsById.get(agg.journey_id) ?? emptyCounts();
      bumpCount(c, agg.status, Number(agg.cnt));
      countsById.set(agg.journey_id, c);
    }

    return {
      journeys: rows.map((row) => mapSummary(row, countsById.get(row.id) ?? emptyCounts())),
    };
  },
});

export const emailJourneyGet = defineQuery({
  name: 'email.journey.get',
  input: zEmailJourneyGetInput,
  access: MEMBERS,
  handler: async (ctx, input): Promise<EmailJourneyDetail> => {
    const detail = await loadJourneyDetail(ctx, input.id);
    if (!detail) throw new DomainError('JOURNEY_NOT_FOUND', 404, 'Customer journey not found');
    return detail;
  },
});

export const emailJourneyTemplates = defineQuery({
  name: 'email.journey.templates',
  input: zEmailJourneyTemplatesInput,
  access: ALL_ROLES,
  handler: async (_ctx, input): Promise<EmailJourneyTemplatesResult> => {
    const locale: EmailTemplateLocale = input.locale === 'en' ? 'en' : 'vi';
    return {
      templates: EMAIL_JOURNEY_TEMPLATES.map((t) => ({
        key: t.key,
        triggerKind: t.triggerKind,
        nameVi: t.nameVi,
        nameEn: t.nameEn,
        descriptionVi: t.descriptionVi,
        descriptionEn: t.descriptionEn,
        category: t.category,
        graph: t.buildGraph(locale),
      })),
    };
  },
});

export const emailJourneyDryRun = defineQuery({
  name: 'email.journey.dry_run',
  input: zEmailJourneyDryRunInput,
  access: MEMBERS,
  handler: async (ctx, input): Promise<EmailJourneyDryRunResult> => {
    let graph: JourneyGraph;
    let topicId: string | null = input.topicId ?? null;
    let quietHoursEnabled = input.quietHoursEnabled ?? true;
    let quietStartHour = input.quietStartHour ?? 21;
    let quietEndHour = input.quietEndHour ?? 8;
    let maxStepsPerEnrollment = input.maxStepsPerEnrollment ?? EMAIL_JOURNEY_DEFAULT_MAX_STEPS;
    let maxSendsPer24h = input.maxSendsPer24h ?? 2;

    if (input.journeyId) {
      const row = await ctx.trx
        .selectFrom('ludy_email.journey')
        .select([
          'topic_id',
          'graph',
          'quiet_hours_enabled',
          'quiet_start_hour',
          'quiet_end_hour',
          'max_steps_per_enrollment',
          'max_sends_per_24h',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.journeyId)
        .executeTakeFirst();
      if (!row) throw new DomainError('JOURNEY_NOT_FOUND', 404, 'Customer journey not found');
      topicId = input.topicId ?? row.topic_id;
      graph = input.graph ?? parseStoredGraph(row.graph);
      quietHoursEnabled = input.quietHoursEnabled ?? row.quiet_hours_enabled;
      quietStartHour = input.quietStartHour ?? row.quiet_start_hour;
      quietEndHour = input.quietEndHour ?? row.quiet_end_hour;
      maxStepsPerEnrollment = input.maxStepsPerEnrollment ?? row.max_steps_per_enrollment;
      maxSendsPer24h = input.maxSendsPer24h ?? row.max_sends_per_24h;
    } else if (input.graph) {
      graph = input.graph;
    } else {
      throw new DomainError('JOURNEY_GRAPH_INVALID', 422, 'Either journeyId or graph is required for dry-run');
    }

    let profile: EmailJourneyDryRunSample = zEmailJourneyDryRunSample.parse(input.sample ?? {});
    if (input.contactPointId) {
      const live = await resolveContactLiveProfile(ctx, {
        contactPointId: input.contactPointId,
        topicId,
      });
      profile = {
        ...live.profile,
        ...(input.sample ? input.sample : {}),
        emailSubscribed: live.profile.emailSubscribed,
        emailSuppressed: live.profile.emailSuppressed,
        znsOptedIn: live.profile.znsOptedIn,
        hasReplied: input.sample?.hasReplied ?? false,
        sendsLast24h: live.profile.sendsLast24h,
      };
    }

    return simulateJourneyDryRun({
      graph,
      profile,
      quietHoursEnabled,
      quietStartHour,
      quietEndHour,
      maxStepsPerEnrollment,
      maxSendsPer24h,
    });
  },
});

export interface JourneyFunnelSnapshot {
  subscribedContacts: number;
  activeJourneys: number;
  activeTemplateKeys: EmailJourneyTemplateKey[];
  activeEnrollments: number;
  completedEnrollments: number;
  exitedUnsubscribed: number;
}

export const emailJourneyFunnelSnapshot = defineQuery({
  name: 'email.journey.funnel_snapshot',
  input: z.strictObject({}),
  access: MEMBERS,
  handler: async (ctx): Promise<JourneyFunnelSnapshot> => {
    const { rows: subRows } = await sql<{ cnt: string }>`
      SELECT pg_catalog.count(DISTINCT contact_point_id)::text AS cnt
        FROM ludy_email.subscription
       WHERE org_id = ${ctx.orgId}::uuid AND status = 'subscribed'`.execute(ctx.trx);

    const activeRows = await ctx.trx
      .selectFrom('ludy_email.journey')
      .select(['template_key'])
      .where('org_id', '=', ctx.orgId)
      .where('status', '=', 'active')
      .execute();

    const { rows: enrollAgg } = await sql<{
      active_cnt: string;
      completed_cnt: string;
      unsub_cnt: string;
    }>`
      SELECT
        pg_catalog.count(*) FILTER (WHERE status IN ('active', 'waiting'))::text AS active_cnt,
        pg_catalog.count(*) FILTER (WHERE status = 'completed')::text AS completed_cnt,
        pg_catalog.count(*) FILTER (WHERE exit_reason = 'unsubscribed')::text AS unsub_cnt
      FROM ludy_email.journey_enrollment
      WHERE org_id = ${ctx.orgId}::uuid`.execute(ctx.trx);

    const templateKeys = activeRows
      .map((r) => r.template_key)
      .filter((k): k is EmailJourneyTemplateKey => k !== null);

    return {
      subscribedContacts: Number(subRows[0]?.cnt ?? '0'),
      activeJourneys: activeRows.length,
      activeTemplateKeys: [...new Set(templateKeys)],
      activeEnrollments: Number(enrollAgg[0]?.active_cnt ?? '0'),
      completedEnrollments: Number(enrollAgg[0]?.completed_cnt ?? '0'),
      exitedUnsubscribed: Number(enrollAgg[0]?.unsub_cnt ?? '0'),
    };
  },
});

export const emailJourneyRenderContext = defineQuery({
  name: 'email.journey.render_context',
  input: z.strictObject({
    journeyId: zId,
    enrollmentId: zId.optional(),
    nodeId: z.string().trim().min(1).max(64),
    contactPointId: zId,
    topicId: zId,
    contentHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    brandName: z.string().default('Ludy'),
    publicUrl: z.string().trim().min(1).max(340).optional(),
    unsubscribeUrl: z.string().nullable().default(null),
  }),
  access: 'system',
  handler: async (ctx, input): Promise<CampaignRenderContextResult> => {
    const emptyFail = (
      skipReason: NonNullable<CampaignRenderContextResult['skipReason']>,
    ): CampaignRenderContextResult => ({
      sendable: false,
      skipReason,
      subject: '',
      html: '',
      text: '',
      fromName: input.brandName,
      fromAddress: '',
      replyTo: null,
      listId: '',
      feedbackId: '',
    });

    const journey = await ctx.trx
      .selectFrom('ludy_email.journey as j')
      .innerJoin('ludy_email.topic as tp', (join) =>
        join.onRef('tp.org_id', '=', 'j.org_id').onRef('tp.id', '=', 'j.topic_id'),
      )
      .select([
        'j.id',
        'j.status',
        'j.topic_id',
        'j.graph',
        'j.content_hash',
        'j.approved_content_hash',
        'tp.name as topic_name',
        'tp.archived_at as topic_archived_at',
      ])
      .where('j.org_id', '=', ctx.orgId)
      .where('j.id', '=', input.journeyId)
      .executeTakeFirst();

    if (
      !journey ||
      journey.status !== 'active' ||
      !journey.approved_content_hash ||
      journey.approved_content_hash !== journey.content_hash ||
      !input.contentHash ||
      input.contentHash !== journey.content_hash ||
      journey.topic_archived_at !== null ||
      journey.topic_id !== input.topicId
    ) {
      return emptyFail('cancelled');
    }

    if (input.enrollmentId) {
      const enrollment = await ctx.trx
        .selectFrom('ludy_email.journey_enrollment')
        .select(['status'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.enrollmentId)
        .where('journey_id', '=', journey.id)
        .executeTakeFirst();
      if (!enrollment || enrollment.status === 'exited' || enrollment.status === 'paused' || enrollment.status === 'failed') {
        return emptyFail('cancelled');
      }
    }

    const graph = parseStoredGraph(journey.graph);
    const node = graph.nodes.find((n) => n.id === input.nodeId);
    if (!node || node.type !== 'action_email') return emptyFail('cancelled');

    const from = await resolveOrgMarketingFrom(ctx, 'no-reply', null);
    if (!from.ok) return emptyFail('cancelled');

    const cp = await ctx.trx
      .selectFrom('ludy_kernel.contact_point as cp')
      .leftJoin('ludy_kernel.party as p', (join) =>
        join.onRef('p.org_id', '=', 'cp.org_id').onRef('p.id', '=', 'cp.party_id'),
      )
      .select(['cp.id', 'cp.value_norm', 'cp.erased_at', 'p.name as party_name'])
      .where('cp.org_id', '=', ctx.orgId)
      .where('cp.id', '=', input.contactPointId)
      .executeTakeFirst();
    if (!cp || cp.erased_at !== null || !cp.value_norm) return emptyFail('erased');

    const sub = await ctx.trx
      .selectFrom('ludy_email.subscription')
      .select('status')
      .where('org_id', '=', ctx.orgId)
      .where('contact_point_id', '=', cp.id)
      .where('topic_id', '=', journey.topic_id)
      .executeTakeFirst();
    if (sub?.status !== 'subscribed') return emptyFail('unsubscribed');

    const setting = await readMarketingSetting(ctx);
    const subjectTemplate = normalizeCampaignSubject(node.subject, setting.qcLabelEnabled);
    const orgLocale = await readOrgEmailLocale(ctx);
    const resolvedPublicUrl = resolveEmailDefaultPublicUrl({
      explicitPublicUrl: input.publicUrl,
      configuredPublicUrl: deploymentPublicUrl(),
      localizationPack: orgLocale.localizationPack,
    });
    const locale: EmailTemplateLocale = node.locale === 'en' ? 'en' : 'vi';
    const baseFields = sampleMergeFields(from.orgName || input.brandName, input.brandName, resolvedPublicUrl, {
      locale,
      localizationPack: orgLocale.localizationPack,
    });
    const unsubUrl = input.unsubscribeUrl ?? baseFields.unsubscribe_url ?? `${resolvedPublicUrl}/unsubscribe/preview`;
    const footer: MarketingFooterContext = {
      legalName: from.orgName || input.brandName,
      legalAddress:
        orgLocale.address?.trim() ||
        defaultLegalAddressForPack(orgLocale.localizationPack, locale, orgLocale.countryCode),
      topicReason:
        locale === 'vi'
          ? `bạn đã đăng ký nhận "${journey.topic_name}"`
          : `you subscribed to "${journey.topic_name}"`,
      unsubscribeUrl: unsubUrl,
      preferencesUrl: unsubUrl,
    };

    const rendered = renderEmailTemplate(
      {
        kind: 'campaign',
        locale,
        subject: subjectTemplate,
        preheader: node.preheader ?? '',
        blocks: node.blocks,
      },
      {
        ...baseFields,
        org_name: from.orgName || input.brandName,
        brand_name: input.brandName,
        recipient_name: cp.party_name ?? '',
        recipient_email: cp.value_norm,
        topic_name: journey.topic_name,
        unsubscribe_url: unsubUrl,
        preferences_url: unsubUrl,
      },
      footer,
    );

    return {
      sendable: true,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      fromName: from.name || input.brandName,
      fromAddress: from.address,
      replyTo: from.replyTo,
      listId: `<${journey.topic_id}.${from.domain}>`,
      feedbackId: `${journey.id}:${ctx.orgId}:journey-${node.id}:ludy`,
      senderDomainId: from.senderDomainId,
      dkimSelector: from.dkimSelector,
    };
  },
});

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------
export const emailJourneyCreate = defineCommand({
  name: 'email.journey.create',
  input: zEmailJourneyCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'journey', [
      'name',
      'description',
      'template_key',
      'topic_id',
      'trigger_kind',
      'status',
      'graph',
      'quiet_hours_enabled',
      'quiet_start_hour',
      'quiet_end_hour',
      'max_steps_per_enrollment',
      'max_sends_per_24h',
      'requires_external_approval',
      'content_hash',
      'ai_drafted',
      'created_by',
      'updated_by',
    ]),
  ],
  handler: async (ctx, input): Promise<EmailJourneyDetail> => {
    if (!isHumanUser(ctx)) {
      throw new DomainError('FORBIDDEN', 403, 'Only human members may create customer journeys');
    }
    await ensureActiveTopic(ctx, input.topicId);
    const { graph } = parseGraphOrThrow(input.graph, input.maxStepsPerEnrollment);
    assertJourneyLiveCapabilitiesSupported(graph);
    const triggerKind = extractTriggerKindFromGraph(graph);
    const contentHash = computeJourneyContentHash({
      topicId: input.topicId,
      triggerKind,
      graph,
      quietHoursEnabled: input.quietHoursEnabled,
      quietStartHour: input.quietStartHour,
      quietEndHour: input.quietEndHour,
      maxStepsPerEnrollment: input.maxStepsPerEnrollment,
      maxSendsPer24h: input.maxSendsPer24h,
      requiresExternalApproval: input.requiresExternalApproval,
    });

    const inserted = await ctx.trx
      .insertInto('ludy_email.journey')
      .values({
        org_id: ctx.orgId,
        name: input.name.trim(),
        description: input.description?.trim() ? input.description.trim() : null,
        template_key: input.templateKey ?? null,
        topic_id: input.topicId,
        trigger_kind: triggerKind,
        status: 'draft',
        graph: JSON.stringify(graph),
        quiet_hours_enabled: input.quietHoursEnabled,
        quiet_start_hour: input.quietStartHour,
        quiet_end_hour: input.quietEndHour,
        max_steps_per_enrollment: input.maxStepsPerEnrollment,
        max_sends_per_24h: input.maxSendsPer24h,
        requires_external_approval: input.requiresExternalApproval,
        content_hash: contentHash,
        approved_content_hash: null,
        approved_by: null,
        approved_at: null,
        ai_drafted: Boolean(input.aiDrafted),
        created_by: ctx.actor.userId,
        updated_by: ctx.actor.userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    ctx.audit({
      journeyId: inserted.id,
      topicId: input.topicId,
      triggerKind,
      templateKey: input.templateKey ?? null,
      nodeCount: graph.nodes.length,
      aiDrafted: Boolean(input.aiDrafted),
    });
    const detail = await loadJourneyDetail(ctx, inserted.id);
    if (!detail) throw new Error(`Missing created journey ${inserted.id}`);
    return detail;
  },
});

export const emailJourneyUpdate = defineCommand({
  name: 'email.journey.update',
  input: zEmailJourneyUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'journey', [
      'name',
      'description',
      'template_key',
      'topic_id',
      'trigger_kind',
      'status',
      'graph',
      'quiet_hours_enabled',
      'quiet_start_hour',
      'quiet_end_hour',
      'max_steps_per_enrollment',
      'max_sends_per_24h',
      'requires_external_approval',
      'content_hash',
      'approved_content_hash',
      'approved_by',
      'approved_at',
      'ai_drafted',
      'updated_by',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'email.journey', id: input.id }),
  handler: async (ctx, input): Promise<EmailJourneyDetail> => {
    if (!isHumanUser(ctx)) {
      throw new DomainError('FORBIDDEN', 403, 'Only human members may update customer journeys');
    }
    const existing = await ctx.trx
      .selectFrom('ludy_email.journey')
      .select(['id', 'status', 'topic_id', 'content_hash', 'ai_drafted'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('JOURNEY_NOT_FOUND', 404, 'Customer journey not found');
    if (existing.status === 'archived') {
      throw new DomainError('JOURNEY_ARCHIVED', 409, 'Archived customer journeys cannot be edited');
    }
    if ((existing.status === 'active' || existing.status === 'paused') && ctx.role !== 'owner' && ctx.role !== 'admin') {
      throw new DomainError('FORBIDDEN', 403, 'Only owners or admins may edit active or paused journeys');
    }

    await ensureActiveTopic(ctx, input.topicId);
    const { graph } = parseGraphOrThrow(input.graph, input.maxStepsPerEnrollment);
    assertJourneyLiveCapabilitiesSupported(graph);
    const triggerKind = extractTriggerKindFromGraph(graph);
    const contentHash = computeJourneyContentHash({
      topicId: input.topicId,
      triggerKind,
      graph,
      quietHoursEnabled: input.quietHoursEnabled,
      quietStartHour: input.quietStartHour,
      quietEndHour: input.quietEndHour,
      maxStepsPerEnrollment: input.maxStepsPerEnrollment,
      maxSendsPer24h: input.maxSendsPer24h,
      requiresExternalApproval: input.requiresExternalApproval,
    });

    const contentChanged = contentHash !== existing.content_hash;
    const mustResetDraft = contentChanged || existing.status === 'pending_approval';

    await ctx.trx
      .updateTable('ludy_email.journey')
      .set({
        name: input.name.trim(),
        description: input.description?.trim() ? input.description.trim() : null,
        template_key: input.templateKey ?? null,
        topic_id: input.topicId,
        trigger_kind: triggerKind,
        graph: JSON.stringify(graph),
        quiet_hours_enabled: input.quietHoursEnabled,
        quiet_start_hour: input.quietStartHour,
        quiet_end_hour: input.quietEndHour,
        max_steps_per_enrollment: input.maxStepsPerEnrollment,
        max_sends_per_24h: input.maxSendsPer24h,
        requires_external_approval: input.requiresExternalApproval,
        content_hash: contentHash,
        ...(mustResetDraft
          ? {
              status: 'draft' as const,
              approved_content_hash: null,
              approved_by: null,
              approved_at: null,
            }
          : {}),
        ai_drafted: input.aiDrafted !== undefined ? Boolean(input.aiDrafted) : existing.ai_drafted,
        updated_by: ctx.actor.userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({ journeyId: existing.id, resetToDraft: mustResetDraft, nodeCount: graph.nodes.length });
    const detail = await loadJourneyDetail(ctx, existing.id);
    if (!detail) throw new Error(`Missing updated journey ${existing.id}`);
    return detail;
  },
});

export const emailJourneySubmit = defineCommand({
  name: 'email.journey.submit',
  input: zEmailJourneyRefInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'journey', ['status', 'updated_by', 'updated_at']),
  ],
  target: (input) => ({ type: 'email.journey', id: input.id }),
  handler: async (ctx, input): Promise<EmailJourneyDetail> => {
    if (!isHumanUser(ctx)) {
      throw new DomainError('FORBIDDEN', 403, 'Only human members may submit journeys for approval');
    }
    const existing = await ctx.trx
      .selectFrom('ludy_email.journey')
      .select(['id', 'status', 'graph', 'max_steps_per_enrollment'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('JOURNEY_NOT_FOUND', 404, 'Customer journey not found');
    if (existing.status !== 'draft') {
      throw new DomainError('JOURNEY_NOT_DRAFT', 409, 'Only draft journeys can be submitted for approval');
    }

    const { graph } = parseGraphOrThrow(existing.graph, existing.max_steps_per_enrollment);
    assertJourneyLiveCapabilitiesSupported(graph);
    const setting = await readMarketingSetting(ctx);
    assertJourneyEmailNodesLintClean(graph, setting.qcLabelEnabled);

    await ctx.trx
      .updateTable('ludy_email.journey')
      .set({
        status: 'pending_approval',
        updated_by: ctx.actor.userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({ journeyId: existing.id, status: 'pending_approval' });
    const detail = await loadJourneyDetail(ctx, existing.id);
    if (!detail) throw new Error(`Missing submitted journey ${existing.id}`);
    return detail;
  },
});

export const emailJourneyDecide = defineCommand({
  name: 'email.journey.decide',
  input: zEmailJourneyDecideInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: ADMINS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'journey', [
      'status',
      'approved_content_hash',
      'approved_by',
      'approved_at',
      'updated_by',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'email.journey', id: input.id }),
  handler: async (ctx, input): Promise<EmailJourneyDetail> => {
    if (!isHumanUser(ctx)) {
      throw new DomainError('JOURNEY_APPROVAL_HUMAN_ONLY', 403, 'Only a human owner or admin may approve journeys');
    }
    const existing = await ctx.trx
      .selectFrom('ludy_email.journey')
      .select(['id', 'status', 'topic_id', 'graph', 'max_steps_per_enrollment', 'content_hash'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('JOURNEY_NOT_FOUND', 404, 'Customer journey not found');
    if (existing.status !== 'pending_approval' && existing.status !== 'draft') {
      throw new DomainError('JOURNEY_NOT_PENDING', 409, 'Journey must be in draft or pending approval to decide');
    }
    if (existing.content_hash !== input.expectedContentHash) {
      throw new DomainError('JOURNEY_CONTENT_CHANGED', 409, 'Journey changed after review; reload and approve again');
    }

    if (input.decision === 'reject') {
      await ctx.trx
        .updateTable('ludy_email.journey')
        .set({
          status: 'draft',
          approved_content_hash: null,
          approved_by: null,
          approved_at: null,
          updated_by: ctx.actor.userId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
      ctx.audit({ journeyId: existing.id, decision: 'reject' });
    } else {
      await ensureActiveTopic(ctx, existing.topic_id);
      const { graph } = parseGraphOrThrow(existing.graph, existing.max_steps_per_enrollment);
      assertJourneyLiveCapabilitiesSupported(graph);
      const setting = await readMarketingSetting(ctx);
      assertJourneyEmailNodesLintClean(graph, setting.qcLabelEnabled);

      await ctx.trx
        .updateTable('ludy_email.journey')
        .set({
          status: 'active',
          approved_content_hash: existing.content_hash,
          approved_by: ctx.actor.userId,
          approved_at: ctx.now,
          updated_by: ctx.actor.userId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
      ctx.audit({ journeyId: existing.id, decision: 'approve', contentHash: existing.content_hash });
    }

    const detail = await loadJourneyDetail(ctx, existing.id);
    if (!detail) throw new Error(`Missing decided journey ${existing.id}`);
    return detail;
  },
});

export const emailJourneyPause = defineCommand({
  name: 'email.journey.pause',
  input: zEmailJourneyRefInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  writes: [tableWrite(emailManifest.tables, 'ludy_email', 'journey', ['status', 'updated_by', 'updated_at'])],
  target: (input) => ({ type: 'email.journey', id: input.id }),
  handler: async (ctx, input): Promise<EmailJourneyDetail> => {
    if (!isHumanUser(ctx)) throw new DomainError('FORBIDDEN', 403, 'Human admin required');
    const existing = await ctx.trx
      .selectFrom('ludy_email.journey')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('JOURNEY_NOT_FOUND', 404, 'Customer journey not found');
    if (existing.status !== 'active') {
      throw new DomainError('JOURNEY_NOT_ACTIVE', 409, 'Only active journeys can be paused');
    }
    await ctx.trx
      .updateTable('ludy_email.journey')
      .set({ status: 'paused', updated_by: ctx.actor.userId, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();
    ctx.audit({ journeyId: existing.id, status: 'paused' });
    return (await loadJourneyDetail(ctx, existing.id))!;
  },
});

export const emailJourneyResume = defineCommand({
  name: 'email.journey.resume',
  input: zEmailJourneyRefInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: ADMINS,
  writes: [tableWrite(emailManifest.tables, 'ludy_email', 'journey', ['status', 'updated_by', 'updated_at'])],
  target: (input) => ({ type: 'email.journey', id: input.id }),
  handler: async (ctx, input): Promise<EmailJourneyDetail> => {
    if (!isHumanUser(ctx)) throw new DomainError('JOURNEY_APPROVAL_HUMAN_ONLY', 403, 'Human admin required');
    const existing = await ctx.trx
      .selectFrom('ludy_email.journey')
      .select(['id', 'status', 'graph', 'max_steps_per_enrollment', 'content_hash', 'approved_content_hash'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('JOURNEY_NOT_FOUND', 404, 'Customer journey not found');
    if (existing.status !== 'paused') {
      throw new DomainError('JOURNEY_NOT_PAUSED', 409, 'Only paused journeys can be resumed');
    }
    if (!existing.approved_content_hash || existing.approved_content_hash !== existing.content_hash) {
      throw new DomainError('JOURNEY_APPROVAL_REQUIRED', 409, 'Journey requires fresh approval before resuming');
    }
    const { graph } = parseGraphOrThrow(existing.graph, existing.max_steps_per_enrollment);
    assertJourneyLiveCapabilitiesSupported(graph);
    await ctx.trx
      .updateTable('ludy_email.journey')
      .set({ status: 'active', updated_by: ctx.actor.userId, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();
    ctx.audit({ journeyId: existing.id, status: 'active' });
    return (await loadJourneyDetail(ctx, existing.id))!;
  },
});

export const emailJourneyArchive = defineCommand({
  name: 'email.journey.archive',
  input: zEmailJourneyRefInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'journey', ['status', 'updated_by', 'updated_at']),
    tableWrite(emailManifest.tables, 'ludy_email', 'journey_enrollment', [
      'status',
      'exit_reason',
      'next_run_at',
      'completed_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'email.journey', id: input.id }),
  handler: async (ctx, input): Promise<EmailJourneyDetail> => {
    if (!isHumanUser(ctx)) throw new DomainError('FORBIDDEN', 403, 'Human admin required');
    const existing = await ctx.trx
      .selectFrom('ludy_email.journey')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('JOURNEY_NOT_FOUND', 404, 'Customer journey not found');
    await ctx.trx
      .updateTable('ludy_email.journey')
      .set({ status: 'archived', updated_by: ctx.actor.userId, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();
    await ctx.trx
      .updateTable('ludy_email.journey_enrollment')
      .set({
        status: 'exited',
        exit_reason: 'journey_archived',
        next_run_at: null,
        completed_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('journey_id', '=', existing.id)
      .where('status', 'in', ['active', 'waiting', 'paused'])
      .execute();
    ctx.audit({ journeyId: existing.id, status: 'archived' });
    return (await loadJourneyDetail(ctx, existing.id))!;
  },
});

export const emailJourneyEnroll = defineCommand({
  name: 'email.journey.enroll',
  input: zEmailJourneyEnrollInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'journey_enrollment', [
      'journey_id',
      'contact_point_id',
      'party_id',
      'current_node_id',
      'status',
      'next_run_at',
      'step_count',
      'context_snapshot',
    ]),
  ],
  target: (input) => ({ type: 'email.journey', id: input.journeyId }),
  handler: async (ctx, input): Promise<EmailJourneyEnrollResult> => {
    const journey = await ctx.trx
      .selectFrom('ludy_email.journey')
      .select(['id', 'topic_id', 'status', 'graph', 'content_hash', 'approved_content_hash'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.journeyId)
      .forShare()
      .executeTakeFirst();
    if (!journey) throw new DomainError('JOURNEY_NOT_FOUND', 404, 'Customer journey not found');
    if (journey.status !== 'active' || !journey.approved_content_hash || journey.approved_content_hash !== journey.content_hash) {
      throw new DomainError('JOURNEY_NOT_ACTIVE', 409, 'Only active, approved journeys can enroll contacts');
    }
    const graph = parseStoredGraph(journey.graph);
    assertJourneyLiveCapabilitiesSupported(graph);

    const live = await resolveContactLiveProfile(ctx, {
      contactPointId: input.contactPointId,
      topicId: journey.topic_id,
    });
    if (live.erased || !live.emailNorm) {
      throw new DomainError('CONTACT_NOT_FOUND', 404, 'Contact email not found or erased');
    }
    if (!live.profile.emailSubscribed) {
      throw new DomainError('CONTACT_NOT_SUBSCRIBED', 422, 'Contact must be subscribed to the journey topic');
    }
    if (live.profile.emailSuppressed) {
      throw new DomainError('CONTACT_SUPPRESSED', 422, 'Contact email is suppressed');
    }

    const existing = await ctx.trx
      .selectFrom('ludy_email.journey_enrollment as e')
      .leftJoin('ludy_kernel.contact_point as cp', (join) =>
        join.onRef('cp.org_id', '=', 'e.org_id').onRef('cp.id', '=', 'e.contact_point_id'),
      )
      .leftJoin('ludy_kernel.party as p', (join) =>
        join.onRef('p.org_id', '=', 'cp.org_id').onRef('p.id', '=', 'cp.party_id'),
      )
      .select([
        'e.id',
        'e.journey_id',
        'e.contact_point_id',
        'e.party_id',
        'cp.value_norm as contact_email',
        'p.name as contact_name',
        'e.current_node_id',
        'e.status',
        'e.exit_reason',
        'e.next_run_at',
        'e.step_count',
        'e.enrolled_at',
        'e.completed_at',
        'e.updated_at',
      ])
      .where('e.org_id', '=', ctx.orgId)
      .where('e.journey_id', '=', journey.id)
      .where('e.contact_point_id', '=', input.contactPointId)
      .where('e.status', 'in', ['active', 'waiting'])
      .executeTakeFirst();

    if (existing) {
      return {
        alreadyEnrolled: true,
        enrollment: {
          id: existing.id,
          journeyId: existing.journey_id,
          contactPointId: existing.contact_point_id,
          partyId: existing.party_id ?? null,
          contactEmail: existing.contact_email ?? null,
          contactName: existing.contact_name ?? null,
          currentNodeId: existing.current_node_id,
          status: existing.status,
          exitReason: existing.exit_reason ?? null,
          nextRunAt: existing.next_run_at ? existing.next_run_at.toISOString() : null,
          stepCount: existing.step_count,
          enrolledAt: existing.enrolled_at.toISOString(),
          completedAt: existing.completed_at ? existing.completed_at.toISOString() : null,
          updatedAt: existing.updated_at.toISOString(),
        },
      };
    }

    const inserted = await ctx.trx
      .insertInto('ludy_email.journey_enrollment')
      .values({
        org_id: ctx.orgId,
        journey_id: journey.id,
        contact_point_id: input.contactPointId,
        party_id: live.partyId,
        current_node_id: graph.entryNodeId,
        status: 'active',
        exit_reason: null,
        next_run_at: ctx.now,
        step_count: 0,
        context_snapshot: JSON.stringify(input.contextSnapshot ?? {}),
        enrolled_at: ctx.now,
        completed_at: null,
        updated_at: ctx.now,
      })
      .onConflict((oc) => oc.doNothing())
      .returning([
        'id',
        'journey_id',
        'contact_point_id',
        'party_id',
        'current_node_id',
        'status',
        'exit_reason',
        'next_run_at',
        'step_count',
        'enrolled_at',
        'completed_at',
        'updated_at',
      ])
      .executeTakeFirst();

    if (!inserted) {
      const raced = await ctx.trx
        .selectFrom('ludy_email.journey_enrollment')
        .select([
          'id',
          'journey_id',
          'contact_point_id',
          'party_id',
          'current_node_id',
          'status',
          'exit_reason',
          'next_run_at',
          'step_count',
          'enrolled_at',
          'completed_at',
          'updated_at',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('journey_id', '=', journey.id)
        .where('contact_point_id', '=', input.contactPointId)
        .where('status', 'in', ['active', 'waiting'])
        .executeTakeFirstOrThrow();
      return {
        alreadyEnrolled: true,
        enrollment: {
          id: raced.id,
          journeyId: raced.journey_id,
          contactPointId: raced.contact_point_id,
          partyId: raced.party_id ?? null,
          contactEmail: live.emailNorm,
          contactName: null,
          currentNodeId: raced.current_node_id,
          status: raced.status,
          exitReason: raced.exit_reason ?? null,
          nextRunAt: raced.next_run_at ? raced.next_run_at.toISOString() : null,
          stepCount: raced.step_count,
          enrolledAt: raced.enrolled_at.toISOString(),
          completedAt: raced.completed_at ? raced.completed_at.toISOString() : null,
          updatedAt: raced.updated_at.toISOString(),
        },
      };
    }

    ctx.audit({ journeyId: journey.id, enrollmentId: inserted.id, contactPointId: input.contactPointId });
    return {
      alreadyEnrolled: false,
      enrollment: {
        id: inserted.id,
        journeyId: inserted.journey_id,
        contactPointId: inserted.contact_point_id,
        partyId: inserted.party_id ?? null,
        contactEmail: live.emailNorm,
        contactName: null,
        currentNodeId: inserted.current_node_id,
        status: inserted.status,
        exitReason: inserted.exit_reason ?? null,
        nextRunAt: inserted.next_run_at ? inserted.next_run_at.toISOString() : null,
        stepCount: inserted.step_count,
        enrolledAt: inserted.enrolled_at.toISOString(),
        completedAt: inserted.completed_at ? inserted.completed_at.toISOString() : null,
        updatedAt: inserted.updated_at.toISOString(),
      },
    };
  },
});

export const emailJourneyStopEnrollment = defineCommand({
  name: 'email.journey.stop_enrollment',
  input: zEmailJourneyStopEnrollmentInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'journey_enrollment', [
      'status',
      'exit_reason',
      'next_run_at',
      'completed_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'email.journey_enrollment', id: input.enrollmentId }),
  handler: async (ctx, input): Promise<EmailJourneyEnrollmentView> => {
    const existing = await ctx.trx
      .selectFrom('ludy_email.journey_enrollment')
      .select(['id', 'journey_id', 'contact_point_id', 'party_id', 'current_node_id', 'status', 'step_count', 'enrolled_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.enrollmentId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('ENROLLMENT_NOT_FOUND', 404, 'Journey enrollment not found');

    const updated = await ctx.trx
      .updateTable('ludy_email.journey_enrollment')
      .set({
        status: 'exited',
        exit_reason: 'manual_stop',
        next_run_at: null,
        completed_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning([
        'id',
        'journey_id',
        'contact_point_id',
        'party_id',
        'current_node_id',
        'status',
        'exit_reason',
        'next_run_at',
        'step_count',
        'enrolled_at',
        'completed_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow();

    ctx.audit({ journeyId: updated.journey_id, enrollmentId: updated.id, exitReason: 'manual_stop' });
    return {
      id: updated.id,
      journeyId: updated.journey_id,
      contactPointId: updated.contact_point_id,
      partyId: updated.party_id ?? null,
      contactEmail: null,
      contactName: null,
      currentNodeId: updated.current_node_id,
      status: updated.status,
      exitReason: updated.exit_reason ?? null,
      nextRunAt: null,
      stepCount: updated.step_count,
      enrolledAt: updated.enrolled_at.toISOString(),
      completedAt: updated.completed_at ? updated.completed_at.toISOString() : null,
      updatedAt: updated.updated_at.toISOString(),
    };
  },
});

// ---------------------------------------------------------------------------
// Bounded Worker Step Executor (`email.journey.dispatch_enrollment`)
// ---------------------------------------------------------------------------
export interface EmailJourneyDispatchResult {
  action: 'noop' | 'progressed' | 'waiting' | 'deferred' | 'completed' | 'exited' | 'failed' | 'skipped_inactive';
  stepsProcessed: number;
  exitReason?: EmailJourneyExitReason | null;
  deferReason?: EmailJourneyDeferReason;
  deferUntil?: string;
  deferredEnrollmentIds?: string[];
}

export const emailJourneyDispatchEnrollment = defineCommand({
  name: 'email.journey.dispatch_enrollment',
  input: z
    .strictObject({
      enrollmentId: zId,
      orgEmailDeferReason: z.enum(['guard_paused', 'daily_cap', 'monthly_cap']).optional(),
      orgEmailDeferUntil: z.string().datetime().optional(),
    })
    .superRefine((val, issueCtx) => {
      const hasReason = val.orgEmailDeferReason !== undefined;
      const hasUntil = val.orgEmailDeferUntil !== undefined;
      if (hasReason !== hasUntil) {
        issueCtx.addIssue({
          code: 'custom',
          message: 'orgEmailDeferReason and orgEmailDeferUntil must be provided together',
        });
      }
    }),
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'journey_enrollment', [
      'current_node_id',
      'status',
      'exit_reason',
      'next_run_at',
      'step_count',
      'context_snapshot',
      'completed_at',
      'updated_at',
    ]),
    tableWrite(emailManifest.tables, 'ludy_email', 'journey_step_log', [
      'journey_id',
      'enrollment_id',
      'node_id',
      'node_type',
      'step_index',
      'outcome',
      'next_node_id',
      'detail',
      'executed_at',
    ]),
    tableWrite(emailManifest.tables, 'ludy_email', 'marketing_setting', [
      'warmup_daily_cap',
      'warmup_last_scaled_on',
      'guard_paused_at',
      'guard_pause_reason',
      'guard_complaint_rate',
      'guard_bounce_rate',
      'updated_at',
    ]),
    tableWrite(emailManifest.tables, 'ludy_email', 'campaign', ['status', 'paused_at', 'pause_reason', 'updated_at']),
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'mail_message', [
      'org_id',
      'id',
      'stream',
      'source',
      'source_id',
      'template_key',
      'to_address',
      'to_hash',
      'subject',
      'payload',
      'message_id_header',
      'status',
      'error_code',
      'created_by',
    ]),
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'notification', [
      'org_id',
      'id',
      'user_id',
      'kind',
      'dedupe_key',
      'event_id',
      'subject_type',
      'subject_id',
      'detail',
      'created_at',
    ]),
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'task', [
      'org_id',
      'title',
      'description',
      'assignee_position_id',
      'source',
      'source_ref',
      'created_by_type',
      'due',
      'tainted',
    ]),
  ],
  target: (input) => ({ type: 'email.journey_enrollment', id: input.enrollmentId }),
  handler: async (ctx, input): Promise<EmailJourneyDispatchResult> => {
    const hasDeferHint = input.orgEmailDeferReason !== undefined || input.orgEmailDeferUntil !== undefined;
    let deferHint: { deferReason: EmailJourneyOrgCapDeferReason; untilMs: number } | null = null;
    if (hasDeferHint) {
      if (ctx.actor.type !== 'system' || ctx.actor.component !== 'email.journey') {
        throw new DomainError(
          'FORBIDDEN',
          403,
          'Fast-path deferral hints are reserved for the email.journey worker sweep',
        );
      }
      if (!input.orgEmailDeferReason || !input.orgEmailDeferUntil) {
        throw new DomainError(
          'VALIDATION',
          422,
          'orgEmailDeferReason and orgEmailDeferUntil must be provided together',
        );
      }
      const untilMs = Date.parse(input.orgEmailDeferUntil);
      const maxAllowedUntilMs = capDeferBaseWakeAt(ctx.now, input.orgEmailDeferReason).getTime();
      if (!Number.isFinite(untilMs) || untilMs > maxAllowedUntilMs) {
        throw new DomainError(
          'VALIDATION',
          422,
          'orgEmailDeferUntil exceeds the allowed deferral window for this reason',
        );
      }
      if (untilMs > ctx.now.getTime()) {
        deferHint = { deferReason: input.orgEmailDeferReason, untilMs };
      }
    }

    const enrollment = await ctx.trx
      .selectFrom('ludy_email.journey_enrollment')
      .select([
        'id',
        'journey_id',
        'contact_point_id',
        'party_id',
        'current_node_id',
        'status',
        'next_run_at',
        'step_count',
        'context_snapshot',
        'enrolled_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.enrollmentId)
      .forUpdate()
      .executeTakeFirst();

    if (
      !enrollment ||
      (enrollment.status !== 'active' && enrollment.status !== 'waiting') ||
      !enrollment.next_run_at ||
      enrollment.next_run_at.getTime() > ctx.now.getTime()
    ) {
      return { action: 'noop', stepsProcessed: 0 };
    }

    const journey = await ctx.trx
      .selectFrom('ludy_email.journey')
      .select([
        'id',
        'topic_id',
        'status',
        'graph',
        'quiet_hours_enabled',
        'quiet_start_hour',
        'quiet_end_hour',
        'max_steps_per_enrollment',
        'max_sends_per_24h',
        'content_hash',
        'approved_content_hash',
        'ai_drafted',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', enrollment.journey_id)
      .executeTakeFirst();

    if (
      !journey ||
      journey.status !== 'active' ||
      !journey.approved_content_hash ||
      journey.approved_content_hash !== journey.content_hash
    ) {
      return { action: 'skipped_inactive', stepsProcessed: 0 };
    }

    const graph = parseStoredGraph(journey.graph);
    const nodeById = new Map<string, JourneyNode>(graph.nodes.map((n) => [n.id, n]));

    const logStep = async (entry: {
      nodeId: string;
      nodeType: JourneyNode['type'];
      stepIndex: number;
      outcome: EmailJourneyStepOutcome;
      nextNodeId: string | null;
      detail?: Record<string, unknown>;
    }) => {
      await ctx.trx
        .insertInto('ludy_email.journey_step_log')
        .values({
          org_id: ctx.orgId,
          journey_id: journey.id,
          enrollment_id: enrollment.id,
          node_id: entry.nodeId,
          node_type: entry.nodeType,
          step_index: entry.stepIndex,
          outcome: entry.outcome,
          next_node_id: entry.nextNodeId,
          detail: JSON.stringify(entry.detail ?? {}),
          executed_at: ctx.now,
        })
        .execute();
    };

    const logCapDeferralDeduped = async (
      node: JourneyNode,
      currentStepCount: number,
      reason: EmailJourneyOrgCapDeferReason,
      wakeAt: Date,
    ) => {
      // Journeys are strictly acyclic DAGs so an enrollment visits a node at most once;
      // suppress duplicate deferred_cap rows for (enrollment_id, node_id) even if another
      // deferral outcome (quiet hours / domain) interleaved earlier (#13215).
      const existing = await ctx.trx
        .selectFrom('ludy_email.journey_step_log')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('enrollment_id', '=', enrollment.id)
        .where('node_id', '=', node.id)
        .where('outcome', '=', 'deferred_cap')
        .limit(1)
        .executeTakeFirst();
      if (existing) return;
      await logStep({
        nodeId: node.id,
        nodeType: node.type,
        stepIndex: Math.min(100, Math.max(1, currentStepCount + 1)),
        outcome: 'deferred_cap',
        nextNodeId: node.id,
        detail: { reason, wakeAt: wakeAt.toISOString() },
      });
    };

    const bulkDeferOrgEmailEnrollments = async (
      reason: EmailJourneyOrgCapDeferReason,
      excludeEnrollmentId: string,
    ): Promise<string[]> => {
      const { rows: siblings } = await sql<{
        id: string;
        journey_id: string;
        current_node_id: string;
        step_count: number;
        quiet_hours_enabled: boolean;
        quiet_start_hour: number;
        quiet_end_hour: number;
      }>`
        SELECT
          e.id,
          e.journey_id,
          e.current_node_id,
          e.step_count,
          j.quiet_hours_enabled,
          j.quiet_start_hour,
          j.quiet_end_hour
          FROM ludy_email.journey_enrollment e
          JOIN ludy_email.journey j
            ON j.org_id = e.org_id AND j.id = e.journey_id
         WHERE e.org_id = ${ctx.orgId}::uuid
           AND e.id <> ${excludeEnrollmentId}::uuid
           AND e.status = 'active'
           AND e.next_run_at IS NOT NULL
           AND e.next_run_at <= ${ctx.now}
           AND j.status = 'active'
           AND j.approved_content_hash IS NOT NULL
           AND j.approved_content_hash = j.content_hash
           AND pg_catalog.jsonb_typeof(j.graph -> 'nodes') = 'array'
           AND EXISTS (
             SELECT 1
               FROM pg_catalog.jsonb_array_elements(j.graph -> 'nodes') AS n
              WHERE n ->> 'id' = e.current_node_id
                AND n ->> 'type' = 'action_email'
           )
         ORDER BY e.next_run_at ASC, e.id ASC
         LIMIT ${BULK_CAP_DEFER_LIMIT}
         FOR UPDATE OF e SKIP LOCKED`.execute(ctx.trx);

      if (siblings.length === 0) return [];

      const ids: string[] = [];
      const journeyIds: string[] = [];
      const nodeIds: string[] = [];
      const stepIndexes: number[] = [];
      const wakeAtIsos: string[] = [];
      for (const sibling of siblings) {
        ids.push(sibling.id);
        journeyIds.push(sibling.journey_id);
        nodeIds.push(sibling.current_node_id);
        stepIndexes.push(Math.min(100, Math.max(1, sibling.step_count + 1)));
        wakeAtIsos.push(
          computeCapDeferWakeAt(ctx.now, reason, sibling.id, {
            enabled: sibling.quiet_hours_enabled,
            startHour: sibling.quiet_start_hour,
            endHour: sibling.quiet_end_hour,
          }).toISOString(),
        );
      }

      // Multi-arg UNNEST must remain unqualified in PostgreSQL FROM clauses.
      await sql`
        UPDATE ludy_email.journey_enrollment AS e
           SET next_run_at = v.wake_at,
               updated_at = ${ctx.now}
          FROM unnest(${ids}::uuid[], ${wakeAtIsos}::timestamptz[]) AS v(id, wake_at)
         WHERE e.org_id = ${ctx.orgId}::uuid
           AND e.id = v.id`.execute(ctx.trx);

      await sql`
        INSERT INTO ludy_email.journey_step_log (
          org_id,
          journey_id,
          enrollment_id,
          node_id,
          node_type,
          step_index,
          outcome,
          next_node_id,
          detail,
          executed_at
        )
        SELECT
          ${ctx.orgId}::uuid,
          v.journey_id,
          v.enrollment_id,
          v.node_id,
          'action_email',
          v.step_index,
          'deferred_cap',
          v.node_id,
          pg_catalog.jsonb_build_object('reason', ${reason}::text, 'wakeAt', v.wake_at_iso),
          ${ctx.now}
        FROM unnest(
          ${ids}::uuid[],
          ${journeyIds}::uuid[],
          ${nodeIds}::text[],
          ${stepIndexes}::smallint[],
          ${wakeAtIsos}::text[]
        ) AS v(enrollment_id, journey_id, node_id, step_index, wake_at_iso)
        WHERE NOT EXISTS (
          SELECT 1
            FROM ludy_email.journey_step_log l
           WHERE l.org_id = ${ctx.orgId}::uuid
             AND l.enrollment_id = v.enrollment_id
             AND l.node_id = v.node_id
             AND l.outcome = 'deferred_cap'
        )`.execute(ctx.trx);

      return ids;
    };

    const finishEnrollment = async (
      status: 'completed' | 'exited' | 'paused' | 'failed',
      exitReason: EmailJourneyExitReason | null,
      currentNodeId: string,
      stepCount: number,
      snapshot: Record<string, unknown>,
    ) => {
      await ctx.trx
        .updateTable('ludy_email.journey_enrollment')
        .set({
          current_node_id: currentNodeId,
          status,
          exit_reason: exitReason,
          next_run_at: null,
          step_count: stepCount,
          context_snapshot: JSON.stringify(snapshot),
          completed_at: status === 'paused' ? null : ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', enrollment.id)
        .execute();
    };

    const live = await resolveContactLiveProfile(ctx, {
      contactPointId: enrollment.contact_point_id,
      topicId: journey.topic_id,
      since: enrollment.enrolled_at,
      snapshot: enrollment.context_snapshot,
    });

    const snapshot: Record<string, unknown> =
      enrollment.context_snapshot && typeof enrollment.context_snapshot === 'object' && !Array.isArray(enrollment.context_snapshot)
        ? { ...(enrollment.context_snapshot as Record<string, unknown>) }
        : {};

    if (live.erased || !live.emailNorm) {
      await finishEnrollment('exited', 'contact_erased', enrollment.current_node_id, enrollment.step_count, snapshot);
      ctx.audit({ journeyId: journey.id, enrollmentId: enrollment.id, outcome: 'exited', exitReason: 'contact_erased' });
      return { action: 'exited', stepsProcessed: 0, exitReason: 'contact_erased' };
    }

    if (!live.profile.emailSubscribed) {
      await finishEnrollment('exited', 'unsubscribed', enrollment.current_node_id, enrollment.step_count, snapshot);
      ctx.audit({ journeyId: journey.id, enrollmentId: enrollment.id, outcome: 'exited', exitReason: 'unsubscribed' });
      return { action: 'exited', stepsProcessed: 0, exitReason: 'unsubscribed' };
    }

    if (live.profile.emailSuppressed) {
      await finishEnrollment('exited', 'suppressed', enrollment.current_node_id, enrollment.step_count, snapshot);
      ctx.audit({ journeyId: journey.id, enrollmentId: enrollment.id, outcome: 'exited', exitReason: 'suppressed' });
      return { action: 'exited', stepsProcessed: 0, exitReason: 'suppressed' };
    }

    let currentNodeId = enrollment.current_node_id;
    let stepCount = enrollment.step_count;
    let stepsProcessed = 0;
    let sendsCount24h = live.profile.sendsLast24h;
    const effectiveMaxSends = Math.min(journey.max_sends_per_24h, EMAIL_MAX_24H_MARKETING_PER_ADDRESS);

    // If waking from a `wait` node, advance immediately to its `next` edge.
    if (enrollment.status === 'waiting') {
      const waitNode = nodeById.get(currentNodeId);
      if (waitNode?.type === 'wait') {
        const nextAfterWait = findNextEdge(graph.edges, waitNode.id, 'next');
        if (!nextAfterWait) {
          await finishEnrollment('completed', 'completed_exit_node', currentNodeId, stepCount, snapshot);
          return { action: 'completed', stepsProcessed: 0 };
        }
        currentNodeId = nextAfterWait.to;
      }
    }

    while (stepsProcessed < MAX_INLINE_STEPS_PER_TICK) {
      if (stepCount >= journey.max_steps_per_enrollment) {
        await finishEnrollment('exited', 'max_steps_exceeded', currentNodeId, stepCount, snapshot);
        ctx.audit({ journeyId: journey.id, enrollmentId: enrollment.id, outcome: 'exited', exitReason: 'max_steps_exceeded' });
        return { action: 'exited', stepsProcessed, exitReason: 'max_steps_exceeded' };
      }

      const node = nodeById.get(currentNodeId);
      if (!node) {
        await finishEnrollment('exited', 'node_missing', currentNodeId, stepCount, snapshot);
        return { action: 'exited', stepsProcessed, exitReason: 'node_missing' };
      }

      if (node.type === 'trigger') {
        stepCount += 1;
        stepsProcessed += 1;
        if (!LIVE_TRIGGER_KIND_SET.has(node.triggerKind)) {
          await logStep({
            nodeId: node.id,
            nodeType: node.type,
            stepIndex: stepCount,
            outcome: 'failed',
            nextNodeId: null,
            detail: { triggerKind: node.triggerKind, reason: 'trigger_unsupported' },
          });
          await finishEnrollment('failed', null, node.id, stepCount, snapshot);
          ctx.audit({
            journeyId: journey.id,
            enrollmentId: enrollment.id,
            outcome: 'failed',
            haltReason: 'trigger_unsupported',
            nodeId: node.id,
            triggerKind: node.triggerKind,
          });
          return { action: 'failed', stepsProcessed };
        }
        const next = findNextEdge(graph.edges, node.id, 'next');
        await logStep({ nodeId: node.id, nodeType: node.type, stepIndex: stepCount, outcome: 'entered', nextNodeId: next?.to ?? null });
        if (!next) {
          await finishEnrollment('completed', 'completed_exit_node', node.id, stepCount, snapshot);
          return { action: 'completed', stepsProcessed };
        }
        currentNodeId = next.to;
        continue;
      }

      if (node.type === 'wait') {
        stepCount += 1;
        stepsProcessed += 1;
        const next = findNextEdge(graph.edges, node.id, 'next');
        const resumeAt = new Date(ctx.now.getTime() + node.delayHours * 3_600_000);
        await logStep({
          nodeId: node.id,
          nodeType: node.type,
          stepIndex: stepCount,
          outcome: 'scheduled_wait',
          nextNodeId: next?.to ?? null,
          detail: { delayHours: node.delayHours, resumeAt: resumeAt.toISOString() },
        });
        await ctx.trx
          .updateTable('ludy_email.journey_enrollment')
          .set({
            current_node_id: node.id,
            status: 'waiting',
            next_run_at: resumeAt,
            step_count: stepCount,
            context_snapshot: JSON.stringify(snapshot),
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', enrollment.id)
          .execute();
        return { action: 'waiting', stepsProcessed };
      }

      if (node.type === 'condition') {
        stepCount += 1;
        stepsProcessed += 1;
        if (!LIVE_CONDITION_FIELD_SET.has(node.field)) {
          await logStep({
            nodeId: node.id,
            nodeType: node.type,
            stepIndex: stepCount,
            outcome: 'failed',
            nextNodeId: null,
            detail: { field: node.field, reason: 'condition_not_backed' },
          });
          await finishEnrollment('failed', null, node.id, stepCount, snapshot);
          ctx.audit({
            journeyId: journey.id,
            enrollmentId: enrollment.id,
            outcome: 'failed',
            haltReason: 'condition_not_backed',
            nodeId: node.id,
            field: node.field,
          });
          return { action: 'failed', stepsProcessed };
        }
        const matched = evaluateJourneyCondition(node, live.profile);
        const branch = matched ? 'yes' : 'no';
        const next = findNextEdge(graph.edges, node.id, branch);
        await logStep({
          nodeId: node.id,
          nodeType: node.type,
          stepIndex: stepCount,
          outcome: matched ? 'branch_yes' : 'branch_no',
          nextNodeId: next?.to ?? null,
          detail: { field: node.field, matched },
        });
        if (!next) {
          await finishEnrollment('completed', 'completed_exit_node', node.id, stepCount, snapshot);
          return { action: 'completed', stepsProcessed };
        }
        currentNodeId = next.to;
        continue;
      }

      if (node.type === 'action_email') {
        const next = findNextEdge(graph.edges, node.id, 'next');
        if (journey.quiet_hours_enabled && isVietnamQuietHour(ctx.now, journey.quiet_start_hour, journey.quiet_end_hour)) {
          const wakeAt = nextActiveWindowAfterQuietHours(ctx.now, journey.quiet_start_hour, journey.quiet_end_hour);
          await logStep({
            nodeId: node.id,
            nodeType: node.type,
            stepIndex: Math.min(100, Math.max(1, stepCount + 1)),
            outcome: 'deferred_quiet_hours',
            nextNodeId: node.id,
            detail: { wakeAt: wakeAt.toISOString() },
          });
          await ctx.trx
            .updateTable('ludy_email.journey_enrollment')
            .set({
              current_node_id: node.id,
              status: 'active',
              next_run_at: wakeAt,
              step_count: stepCount,
              context_snapshot: JSON.stringify(snapshot),
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', enrollment.id)
            .execute();
          return { action: 'deferred', stepsProcessed, deferReason: 'quiet_hours', deferUntil: wakeAt.toISOString() };
        }

        if (sendsCount24h >= effectiveMaxSends) {
          stepCount += 1;
          stepsProcessed += 1;
          await logStep({
            nodeId: node.id,
            nodeType: node.type,
            stepIndex: stepCount,
            outcome: 'skipped_freq_cap',
            nextNodeId: next?.to ?? null,
            detail: { sendsCount24h, cap: effectiveMaxSends },
          });
          if (!next) {
            await finishEnrollment('completed', 'completed_exit_node', node.id, stepCount, snapshot);
            return { action: 'completed', stepsProcessed };
          }
          currentNodeId = next.to;
          continue;
        }

        const from = await resolveOrgMarketingFrom(ctx, 'no-reply', null);
        if (!from.ok) {
          const wakeAt = new Date(ctx.now.getTime() + DEFER_DOMAIN_MS);
          await logStep({
            nodeId: node.id,
            nodeType: node.type,
            stepIndex: Math.min(100, Math.max(1, stepCount + 1)),
            outcome: 'deferred_domain',
            nextNodeId: node.id,
          });
          await ctx.trx
            .updateTable('ludy_email.journey_enrollment')
            .set({
              current_node_id: node.id,
              status: 'active',
              next_run_at: wakeAt,
              step_count: stepCount,
              context_snapshot: JSON.stringify(snapshot),
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', enrollment.id)
            .execute();
          return { action: 'deferred', stepsProcessed, deferReason: 'domain', deferUntil: wakeAt.toISOString() };
        }

        const journeyQuietHours: JourneyQuietHours = {
          enabled: journey.quiet_hours_enabled,
          startHour: journey.quiet_start_hour,
          endHour: journey.quiet_end_hour,
        };

        // Fast-path when the same worker sweep tick already observed an org-wide cap or guard pause
        // and the deferral window has not yet rolled over. Still verify the live pause/cap state with
        // an unlocked read so mid-tick guard resumes or cap increases take effect immediately instead
        // of falsely deferring remaining enrollments (avoids locking marketing_setting FOR UPDATE or
        // re-running full 7-day bounce/complaint guard metrics).
        if (deferHint && (await isOrgEmailDeferActive(ctx, deferHint.deferReason, ctx.now))) {
          const deferReason = deferHint.deferReason;
          const baseWakeAt = capDeferBaseWakeAt(ctx.now, deferReason);
          const wakeAt = computeCapDeferWakeAt(ctx.now, deferReason, enrollment.id, journeyQuietHours);
          await logCapDeferralDeduped(node, stepCount, deferReason, wakeAt);
          await ctx.trx
            .updateTable('ludy_email.journey_enrollment')
            .set({
              current_node_id: node.id,
              status: 'active',
              next_run_at: wakeAt,
              step_count: stepCount,
              context_snapshot: JSON.stringify(snapshot),
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', enrollment.id)
            .execute();
          ctx.audit({ journeyId: journey.id, enrollmentId: enrollment.id, outcome: 'deferred_cap', deferReason, fastPath: true });
          return { action: 'deferred', stepsProcessed, deferReason, deferUntil: baseWakeAt.toISOString() };
        }

        const guard = await enforceMarketingGuardInTx(ctx, ctx.now);
        if (guard.paused) {
          const deferReason: EmailJourneyOrgCapDeferReason = 'guard_paused';
          const baseWakeAt = capDeferBaseWakeAt(ctx.now, deferReason);
          const wakeAt = computeCapDeferWakeAt(ctx.now, deferReason, enrollment.id, journeyQuietHours);
          await logCapDeferralDeduped(node, stepCount, deferReason, wakeAt);
          await ctx.trx
            .updateTable('ludy_email.journey_enrollment')
            .set({
              current_node_id: node.id,
              status: 'active',
              next_run_at: wakeAt,
              step_count: stepCount,
              context_snapshot: JSON.stringify(snapshot),
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', enrollment.id)
            .execute();
          const deferredEnrollmentIds = await bulkDeferOrgEmailEnrollments(deferReason, enrollment.id);
          ctx.audit({
            journeyId: journey.id,
            enrollmentId: enrollment.id,
            outcome: 'deferred_cap',
            deferReason,
            bulkDeferredCount: deferredEnrollmentIds.length,
          });
          return {
            action: 'deferred',
            stepsProcessed,
            deferReason,
            deferUntil: baseWakeAt.toISOString(),
            deferredEnrollmentIds,
          };
        }

        // Shared warm-up progression for journey-only orgs under the same health limits (#13215).
        const warmup = await progressWarmupIfDueInTx(ctx, ctx.now);

        const commercialJourneyQuota = getContextEmailQuota(ctx);
        const commercialJourneyOver =
          commercialJourneyQuota && commercialJourneyQuota.hard !== null
            ? (await countMonthlyBillableOutboundEmails(ctx.trx, ctx.orgId, ctx.now, { includeQueued: true })) >=
              commercialJourneyQuota.hard
            : false;
        const monthlyOver =
          commercialJourneyOver || guard.status.metrics.sentThisMonth >= guard.status.metrics.effectiveMonthlyCap;
        const dailyOver = guard.status.metrics.sentToday >= warmup.effectiveDailyCap;
        if (monthlyOver || dailyOver) {
          const deferReason: EmailJourneyOrgCapDeferReason = monthlyOver ? 'monthly_cap' : 'daily_cap';
          const baseWakeAt = capDeferBaseWakeAt(ctx.now, deferReason);
          const wakeAt = computeCapDeferWakeAt(ctx.now, deferReason, enrollment.id, journeyQuietHours);
          await logCapDeferralDeduped(node, stepCount, deferReason, wakeAt);
          await ctx.trx
            .updateTable('ludy_email.journey_enrollment')
            .set({
              current_node_id: node.id,
              status: 'active',
              next_run_at: wakeAt,
              step_count: stepCount,
              context_snapshot: JSON.stringify(snapshot),
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', enrollment.id)
            .execute();
          const deferredEnrollmentIds = await bulkDeferOrgEmailEnrollments(deferReason, enrollment.id);
          ctx.audit({
            journeyId: journey.id,
            enrollmentId: enrollment.id,
            outcome: 'deferred_cap',
            deferReason,
            bulkDeferredCount: deferredEnrollmentIds.length,
          });
          return {
            action: 'deferred',
            stepsProcessed,
            deferReason,
            deferUntil: baseWakeAt.toISOString(),
            deferredEnrollmentIds,
          };
        }

        // Re-query 24h per-address marketing frequency cap AFTER enforceMarketingGuardInTx acquires the
        // marketing_setting row lock so concurrent journey/sequence workers cannot race past the cap.
        const lockedEmailHash = live.emailHash ?? (await mailAddressHash(ctx, live.emailNorm));
        const lockedSince24h = new Date(ctx.now.getTime() - 86_400_000);
        const { rows: lockedFreqRows } = await sql<{ cnt: string }>`
          SELECT pg_catalog.count(*)::text AS cnt
            FROM ludy_kernel.mail_message
           WHERE org_id = ${ctx.orgId}::uuid
             AND stream = 'marketing'
             AND to_hash = ${lockedEmailHash}
             AND (
               status IN ('queued', 'sending')
               OR (
                 status IN ('sent', 'delivered', 'bounced', 'complained', 'ambiguous')
                 AND COALESCE(sent_at, created_at) >= ${lockedSince24h}
               )
             )`.execute(ctx.trx);
        sendsCount24h = Number(lockedFreqRows[0]?.cnt ?? '0');
        if (sendsCount24h >= effectiveMaxSends) {
          stepCount += 1;
          stepsProcessed += 1;
          await logStep({
            nodeId: node.id,
            nodeType: node.type,
            stepIndex: stepCount,
            outcome: 'skipped_freq_cap',
            nextNodeId: next?.to ?? null,
            detail: { sendsCount24h, cap: effectiveMaxSends },
          });
          if (!next) {
            await finishEnrollment('completed', 'completed_exit_node', node.id, stepCount, snapshot);
            return { action: 'completed', stepsProcessed };
          }
          currentNodeId = next.to;
          continue;
        }

        const normalizedSubject = normalizeCampaignSubject(node.subject, guard.status.setting.qcLabelEnabled);
        const mailRecords = await batchCreateMailMessages(ctx, [
          {
            stream: 'marketing',
            source: 'email.journey',
            sourceId: enrollment.id,
            templateKey: 'email.journey',
            to: live.emailNorm,
            subject: normalizedSubject,
            status: 'queued',
            payload: {
              enrollmentId: enrollment.id,
              journeyId: journey.id,
              nodeId: node.id,
              contactPointId: enrollment.contact_point_id,
              topicId: journey.topic_id,
              contentHash: journey.content_hash,
            },
          },
        ]);

        const mailRecord = mailRecords[0];
        if (!mailRecord || mailRecord.status !== 'queued') {
          await finishEnrollment('exited', 'suppressed', node.id, stepCount, snapshot);
          return { action: 'exited', stepsProcessed, exitReason: 'suppressed' };
        }

        sendsCount24h += 1;
        stepCount += 1;
        stepsProcessed += 1;
        await logStep({
          nodeId: node.id,
          nodeType: node.type,
          stepIndex: stepCount,
          outcome: 'executed',
          nextNodeId: next?.to ?? null,
          detail: { channel: 'email', mailMessageId: mailRecord.id },
        });
        if (!next) {
          await finishEnrollment('completed', 'completed_exit_node', node.id, stepCount, snapshot);
          return { action: 'completed', stepsProcessed };
        }
        currentNodeId = next.to;
        continue;
      }

      if (node.type === 'action_zns') {
        stepCount += 1;
        stepsProcessed += 1;
        await logStep({
          nodeId: node.id,
          nodeType: node.type,
          stepIndex: stepCount,
          outcome: 'failed',
          nextNodeId: null,
          detail: { channel: 'zns', reason: 'zns_not_enabled' },
        });
        await finishEnrollment('failed', null, node.id, stepCount, snapshot);
        ctx.audit({
          journeyId: journey.id,
          enrollmentId: enrollment.id,
          outcome: 'failed',
          haltReason: 'zns_not_enabled',
          nodeId: node.id,
        });
        return { action: 'failed', stepsProcessed };
      }

      if (node.type === 'action_tag') {
        const next = findNextEdge(graph.edges, node.id, 'next');
        const normalized = node.tag.trim().toLowerCase();
        if (node.operation === 'add') {
          if (!live.profile.tags.some((t) => t.trim().toLowerCase() === normalized)) {
            live.profile.tags.push(node.tag);
          }
        } else {
          live.profile.tags = live.profile.tags.filter((t) => t.trim().toLowerCase() !== normalized);
        }
        snapshot.tags = live.profile.tags;
        stepCount += 1;
        stepsProcessed += 1;
        await ctx.emit('email.journey.tag_applied', {
          journeyId: journey.id,
          enrollmentId: enrollment.id,
          contactPointId: enrollment.contact_point_id,
          partyId: live.partyId,
          tag: node.tag,
          operation: node.operation,
        });
        await logStep({
          nodeId: node.id,
          nodeType: node.type,
          stepIndex: stepCount,
          outcome: 'executed',
          nextNodeId: next?.to ?? null,
          detail: { tag: node.tag, operation: node.operation },
        });
        if (!next) {
          await finishEnrollment('completed', 'completed_exit_node', node.id, stepCount, snapshot);
          return { action: 'completed', stepsProcessed };
        }
        currentNodeId = next.to;
        continue;
      }

      if (node.type === 'action_crm_task') {
        const next = findNextEdge(graph.edges, node.id, 'next');
        const dueDate = new Date(ctx.now.getTime() + node.dueInHours * 3_600_000).toISOString();
        const taskRow = await ctx.trx
          .insertInto('ludy_kernel.task')
          .values({
            org_id: ctx.orgId,
            title: node.taskTitle,
            description: node.taskDescription ?? null,
            assignee_position_id: null,
            source: 'schedule',
            source_ref: JSON.stringify({
              type: 'email.journey',
              journeyId: journey.id,
              enrollmentId: enrollment.id,
              nodeId: node.id,
              partyId: live.partyId,
            }),
            created_by_type: 'system',
            due: dueDate,
            tainted: Boolean(journey.ai_drafted),
          })
          .returning('id')
          .executeTakeFirstOrThrow();

        stepCount += 1;
        stepsProcessed += 1;
        await logStep({
          nodeId: node.id,
          nodeType: node.type,
          stepIndex: stepCount,
          outcome: 'executed',
          nextNodeId: next?.to ?? null,
          detail: { taskId: taskRow.id },
        });
        if (!next) {
          await finishEnrollment('completed', 'completed_exit_node', node.id, stepCount, snapshot);
          return { action: 'completed', stepsProcessed };
        }
        currentNodeId = next.to;
        continue;
      }

      // exit node
      stepCount += 1;
      stepsProcessed += 1;
      await logStep({
        nodeId: node.id,
        nodeType: node.type,
        stepIndex: stepCount,
        outcome: 'exited',
        nextNodeId: null,
      });
      await finishEnrollment('completed', 'completed_exit_node', node.id, stepCount, snapshot);
      ctx.audit({ journeyId: journey.id, enrollmentId: enrollment.id, outcome: 'completed', stepCount });
      return { action: 'completed', stepsProcessed };
    }

    // Reached per-tick inline budget: yield cleanly to next worker sweep.
    await ctx.trx
      .updateTable('ludy_email.journey_enrollment')
      .set({
        current_node_id: currentNodeId,
        status: 'active',
        next_run_at: ctx.now,
        step_count: stepCount,
        context_snapshot: JSON.stringify(snapshot),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', enrollment.id)
      .execute();

    ctx.audit({ journeyId: journey.id, enrollmentId: enrollment.id, outcome: 'progressed', stepsProcessed, currentNodeId });
    return { action: 'progressed', stepsProcessed };
  },
});

export const journeyQueries = [
  emailJourneyList,
  emailJourneyGet,
  emailJourneyTemplates,
  emailJourneyDryRun,
  emailJourneyFunnelSnapshot,
  emailJourneyRenderContext,
] as const;

export const journeyCommands = [
  emailJourneyCreate,
  emailJourneyUpdate,
  emailJourneySubmit,
  emailJourneyDecide,
  emailJourneyPause,
  emailJourneyResume,
  emailJourneyArchive,
  emailJourneyEnroll,
  emailJourneyStopEnrollment,
  emailJourneyDispatchEnrollment,
] as const;
