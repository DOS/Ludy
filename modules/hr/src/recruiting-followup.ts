// SPDX-License-Identifier: AGPL-3.0-only
// Stage 22 (S22-1, #8389): VN SME JD templates, recruiting interview/scorecard/offer follow-up queue,
// and PDPL-safe link-only Zalo OA / Telegram / Slack reminders.
import {
  HR_SME_JD_TEMPLATES,
  buildHrDeepLinkPath,
  isGlobalPack,
  localDateInTimeZone,
  resolveOrgTimezone,
  tableWrite,
  validateHrChatSummaryMeta,
  zHrRecruitingFollowUpQueueQuery,
  zHrRecruitingRemindersSend,
  zHrSmeJdTemplatesAsk,
  type HrRecruitingFollowUpMilestone,
  type HrRecruitingFollowUpQueueItem,
  type HrRecruitingFollowUpQueueView,
  type HrRecruitingReminderDispatchItem,
  type HrRecruitingRemindersResult,
  type HrSmeJdTemplatesResult,
  type LocalizationPack,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { MANAGERS, assertLegalEntityAllowed, legalEntityScopeSql, userOf } from './employees.ts';
import { hrManifest } from './manifest.ts';
import { loadInterviewerNames } from './recruiting.ts';

const FOLLOWUP_QUEUE_MAX = 100;
const FOLLOWUP_MILESTONE_ORDER: Readonly<Record<HrRecruitingFollowUpMilestone, number>> = {
  scorecard_overdue: 0,
  offer_ready_to_hire: 1,
  interview_upcoming: 2,
};

interface EvaluatedFollowUpQueueItem {
  item: HrRecruitingFollowUpQueueItem;
  managerChannelId: string | null;
}

interface RecruitingFollowUpQueueBundle {
  dateLocal: string;
  isGlobal: boolean;
  view: HrRecruitingFollowUpQueueView;
  evaluatedItems: EvaluatedFollowUpQueueItem[];
  orgAdminChannelId: string | null;
  tenantSlug: string | null;
}

function toIsoStringOrNull(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return typeof value === 'string' ? value : value.toISOString();
}

function buildRecruitingReminderMeta(
  item: HrRecruitingFollowUpQueueItem,
  dateLocal: string,
  globalPack: boolean,
): Record<string, string | number | null> {
  const title = globalPack
    ? item.milestone === 'scorecard_overdue'
      ? `Ludy HR: Interview scorecard overdue (${item.candidateCode})`
      : item.milestone === 'offer_ready_to_hire'
        ? `Ludy HR: Candidate ready to hire (${item.candidateCode})`
        : `Ludy HR: Upcoming candidate interview (${item.candidateCode})`
    : item.milestone === 'scorecard_overdue'
      ? `Ludy HR: Qua han cham phieu phong van (${item.candidateCode})`
      : item.milestone === 'offer_ready_to_hire'
        ? `Ludy HR: Ung vien san sang nhan viec (${item.candidateCode})`
        : `Ludy HR: Nhac lich phong van ung vien (${item.candidateCode})`;
  const status =
    item.milestone === 'scorecard_overdue'
      ? 'overdue'
      : item.milestone === 'offer_ready_to_hire'
        ? 'ready'
        : 'upcoming';
  const checked = validateHrChatSummaryMeta({
    event: 'recruiting_follow_up_reminder',
    kind: item.milestone,
    date: dateLocal,
    title,
    count: 1,
    status,
  });
  if (!checked.ok) {
    throw new DomainError(checked.code, 422, checked.message);
  }
  return checked.value;
}

async function loadRecruitingFollowUpQueue(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  args: {
    legalEntityId?: string;
    milestone?: HrRecruitingFollowUpMilestone;
    horizonDays: number;
    candidateIds?: readonly string[];
    includeAllEvaluated?: boolean;
    now: Date;
  },
): Promise<RecruitingFollowUpQueueBundle> {
  if (args.legalEntityId !== undefined) {
    const entity = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', args.legalEntityId)
      .executeTakeFirst();
    if (!entity) {
      throw new DomainError('HR_LEGAL_ENTITY_NOT_FOUND', 404, 'Không tìm thấy pháp nhân này');
    }
    await assertLegalEntityAllowed(ctx, entity.id);
  }

  const nowMs = args.now.getTime();
  const horizonEndMs = nowMs + args.horizonDays * 24 * 60 * 60 * 1000;
  const overdueCutoffMs = nowMs - 24 * 60 * 60 * 1000;

  let candQuery = ctx.trx
    .selectFrom('ludy_hr.candidate as c')
    .leftJoin('ludy_hr.job_opening as o', (j) =>
      j.onRef('o.org_id', '=', 'c.org_id').onRef('o.id', '=', 'c.opening_id'),
    )
    .leftJoin('ludy_hr.department as d', (j) =>
      j.onRef('d.org_id', '=', 'o.org_id').onRef('d.id', '=', 'o.department_id'),
    )
    .leftJoin('ludy_kernel.calendar_event as ce', (j) =>
      j
        .onRef('ce.org_id', '=', 'c.org_id')
        .onRef('ce.id', '=', 'c.interview_event_id')
        .on('ce.status', '=', 'active'),
    )
    .select([
      'c.id',
      'c.legal_entity_id',
      'c.opening_id',
      'o.title as opening_title',
      'o.department_id',
      'd.name as department_name',
      'd.manager_user_id',
      'd.archived_at as department_archived_at',
      'c.display_name',
      'c.stage',
      'c.interview_event_id',
      'c.interview_starts_at',
      'ce.id as active_interview_event_id',
      'ce.user_id as interviewer_user_id',
    ])
    .where('c.org_id', '=', ctx.orgId)
    .where('c.erased_at', 'is', null)
    .where('c.hired_employee_id', 'is', null)
    .where('c.stage', 'not in', ['hired', 'rejected'])
    .where(legalEntityScopeSql('c.legal_entity_id'));
  if (args.legalEntityId !== undefined) {
    candQuery = candQuery.where('c.legal_entity_id', '=', args.legalEntityId);
  }
  if (args.candidateIds !== undefined && args.candidateIds.length > 0) {
    candQuery = candQuery.where('c.id', 'in', [...new Set(args.candidateIds)]);
  }

  const [tenantRow, candidates, chatChannels] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['slug', 'localization_pack', 'country_code'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst(),
    candQuery.execute(),
    ctx.trx
      .selectFrom('ludy_hr.chat_channel')
      .select(['id', 'kind', 'saved_by', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('enabled', '=', true)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute(),
  ]);

  const localizationPack: LocalizationPack =
    tenantRow?.localization_pack === 'global' ? 'global' : 'vn';
  const globalPack = isGlobalPack(localizationPack);
  const orgTimezone = resolveOrgTimezone({
    localizationPack,
    countryCode: tenantRow?.country_code ?? null,
  });
  const dateLocal = localDateInTimeZone(args.now, orgTimezone);

  const candidateIds = candidates.map((c) => c.id);
  const managerUserIds = candidates
    .map((c) => (c.department_archived_at === null ? c.manager_user_id : null))
    .filter((id): id is string => id !== null);
  const channelSaverIds = chatChannels.map((c) => c.saved_by);
  const relevantUserIds = [...new Set([...managerUserIds, ...channelSaverIds])];

  const [
    scorecardRows,
    acceptedOffers,
    submittedPreboardings,
    memberRows,
    roleAssignments,
    chatLinks,
    interviewerNames,
  ] = await Promise.all([
    candidateIds.length > 0
      ? ctx.trx
          .selectFrom('ludy_hr.interview_scorecard')
          .select(['candidate_id'])
          .distinct()
          .where('org_id', '=', ctx.orgId)
          .where('candidate_id', 'in', candidateIds)
          .execute()
      : Promise.resolve([] as Array<{ candidate_id: string }>),
    candidateIds.length > 0
      ? ctx.trx
          .selectFrom('ludy_hr.job_offer')
          .select(['candidate_id', 'decided_at', 'updated_at'])
          .where('org_id', '=', ctx.orgId)
          .where('status', '=', 'accepted')
          .where('candidate_id', 'in', candidateIds)
          .orderBy('updated_at', 'desc')
          .execute()
      : Promise.resolve([] as Array<{ candidate_id: string; decided_at: Date | string | null; updated_at: Date | string }>),
    candidateIds.length > 0
      ? ctx.trx
          .selectFrom('ludy_hr.preboarding_invite')
          .select(['candidate_id', 'submitted_at', 'updated_at'])
          .where('org_id', '=', ctx.orgId)
          .where('status', '=', 'submitted')
          .where('candidate_id', 'in', candidateIds)
          .orderBy('updated_at', 'desc')
          .execute()
      : Promise.resolve(
          [] as Array<{ candidate_id: string | null; submitted_at: Date | string | null; updated_at: Date | string }>,
        ),
    relevantUserIds.length > 0
      ? ctx.trx
          .selectFrom('ludy_kernel.tenant_member')
          .select(['user_id', 'role'])
          .where('org_id', '=', ctx.orgId)
          .where('user_id', 'in', relevantUserIds)
          .execute()
      : Promise.resolve([] as Array<{ user_id: string; role: string }>),
    relevantUserIds.length > 0
      ? ctx.trx
          .selectFrom('ludy_kernel.role_assignment')
          .select(['user_id', 'legal_entity_id'])
          .where('org_id', '=', ctx.orgId)
          .where('user_id', 'in', relevantUserIds)
          .execute()
      : Promise.resolve([] as Array<{ user_id: string; legal_entity_id: string | null }>),
    relevantUserIds.length > 0
      ? ctx.trx
          .selectFrom('ludy_hr.member_chat_link')
          .select(['user_id', 'channel_id'])
          .where('org_id', '=', ctx.orgId)
          .where('user_id', 'in', relevantUserIds)
          .where('kind', 'in', ['telegram', 'zalo_oa'])
          .where('revoked_at', 'is', null)
          .where('consent_given_at', 'is not', null)
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .execute()
      : Promise.resolve([] as Array<{ user_id: string; channel_id: string }>),
    loadInterviewerNames(
      ctx,
      candidates.map((c) => (c.active_interview_event_id !== null ? c.interviewer_user_id : null)),
    ),
  ]);

  const scorecardCandidateIds = new Set(scorecardRows.map((r) => r.candidate_id));
  const acceptedOfferAtByCand = new Map<string, string>();
  for (const row of acceptedOffers) {
    if (!acceptedOfferAtByCand.has(row.candidate_id)) {
      const iso = toIsoStringOrNull(row.decided_at ?? row.updated_at);
      if (iso) acceptedOfferAtByCand.set(row.candidate_id, iso);
    }
  }
  const submittedPreboardingAtByCand = new Map<string, string>();
  for (const row of submittedPreboardings) {
    if (!row.candidate_id) continue;
    if (!submittedPreboardingAtByCand.has(row.candidate_id)) {
      const iso = toIsoStringOrNull(row.submitted_at ?? row.updated_at);
      if (iso) submittedPreboardingAtByCand.set(row.candidate_id, iso);
    }
  }

  const roleByUserId = new Map<string, string>();
  for (const m of memberRows) {
    roleByUserId.set(m.user_id, m.role);
  }
  const assignmentsByUser = new Map<string, Array<string | null>>();
  for (const ra of roleAssignments) {
    const arr = assignmentsByUser.get(ra.user_id) ?? [];
    arr.push(ra.legal_entity_id);
    assignmentsByUser.set(ra.user_id, arr);
  }
  // Only owners/admins can open hr.recruiting.candidate.get from the deep link.
  const inLeScope = (userId: string, legalEntityId: string): boolean => {
    const role = roleByUserId.get(userId);
    if (role === 'owner') return true;
    if (role !== 'admin') return false;
    const raList = assignmentsByUser.get(userId);
    if (raList && raList.length > 0) {
      return raList.includes(null) || raList.includes(legalEntityId);
    }
    return true;
  };

  const standingChannels = chatChannels.filter((c) => {
    const saverRole = roleByUserId.get(c.saved_by);
    return saverRole === 'owner' || saverRole === 'admin';
  });
  const standingPersonalIds = new Set(
    standingChannels.filter((c) => c.kind === 'telegram' || c.kind === 'zalo_oa').map((c) => c.id),
  );
  const orgAdminChannel =
    standingChannels.find((c) => c.kind === 'slack') ??
    standingChannels.find((c) => c.kind === 'telegram') ??
    null;

  const personalChannelByUser = new Map<string, string>();
  for (const link of chatLinks) {
    if (!standingPersonalIds.has(link.channel_id)) continue;
    const role = roleByUserId.get(link.user_id);
    if (role !== 'owner' && role !== 'admin') continue;
    if (!personalChannelByUser.has(link.user_id)) {
      personalChannelByUser.set(link.user_id, link.channel_id);
    }
  }

  const evaluatedAll: EvaluatedFollowUpQueueItem[] = [];
  let interviewUpcomingCount = 0;
  let scorecardOverdueCount = 0;
  let offerReadyToHireCount = 0;

  for (const cand of candidates) {
    const hasAcceptedOffer = acceptedOfferAtByCand.has(cand.id);
    const hasSubmittedPreboarding = submittedPreboardingAtByCand.has(cand.id);
    const hasActiveInterview =
      cand.interview_starts_at !== null &&
      (cand.interview_event_id === null || cand.active_interview_event_id !== null);
    const interviewIso = hasActiveInterview ? toIsoStringOrNull(cand.interview_starts_at) : null;
    const interviewMs = interviewIso !== null ? Date.parse(interviewIso) : Number.NaN;

    let milestone: HrRecruitingFollowUpMilestone | null = null;
    let milestoneAt: string | null = null;
    let hoursDelta = 0;

    if (hasAcceptedOffer || hasSubmittedPreboarding) {
      milestone = 'offer_ready_to_hire';
      milestoneAt =
        acceptedOfferAtByCand.get(cand.id) ??
        submittedPreboardingAtByCand.get(cand.id) ??
        null;
      const readyMs = milestoneAt ? Date.parse(milestoneAt) : Number.NaN;
      hoursDelta = Number.isFinite(readyMs)
        ? Math.max(0, Math.floor((nowMs - readyMs) / 3_600_000))
        : 0;
      offerReadyToHireCount += 1;
    } else if (cand.stage === 'interview' && Number.isFinite(interviewMs)) {
      if (interviewMs < overdueCutoffMs && !scorecardCandidateIds.has(cand.id)) {
        milestone = 'scorecard_overdue';
        milestoneAt = new Date(interviewMs).toISOString();
        hoursDelta = Math.max(1, Math.floor((nowMs - interviewMs) / 3_600_000));
        scorecardOverdueCount += 1;
      } else if (interviewMs >= nowMs && interviewMs <= horizonEndMs) {
        milestone = 'interview_upcoming';
        milestoneAt = new Date(interviewMs).toISOString();
        hoursDelta = Math.max(0, Math.ceil((interviewMs - nowMs) / 3_600_000));
        interviewUpcomingCount += 1;
      }
    }

    if (milestone === null) continue;

    const activeManagerUserId =
      cand.department_archived_at === null ? (cand.manager_user_id ?? null) : null;
    let managerChannelId: string | null = null;
    if (activeManagerUserId !== null) {
      const mgrRole = roleByUserId.get(activeManagerUserId);
      if (
        (mgrRole === 'owner' || mgrRole === 'admin') &&
        inLeScope(activeManagerUserId, cand.legal_entity_id)
      ) {
        managerChannelId = personalChannelByUser.get(activeManagerUserId) ?? null;
      }
    }

    const interviewerUserId =
      cand.active_interview_event_id !== null ? cand.interviewer_user_id : null;

    evaluatedAll.push({
      managerChannelId,
      item: {
        candidateId: cand.id,
        candidateCode: `UV-${cand.id.slice(0, 8).toUpperCase()}`,
        displayName: cand.display_name,
        legalEntityId: cand.legal_entity_id,
        openingId: cand.opening_id,
        openingTitle: cand.opening_title ?? null,
        departmentId: cand.department_id ?? null,
        departmentName: cand.department_name ?? null,
        stage: cand.stage,
        milestone,
        interviewStartsAt: interviewIso,
        interviewerUserId,
        interviewerName: interviewerUserId ? (interviewerNames.get(interviewerUserId) ?? null) : null,
        hasAcceptedOffer,
        hasSubmittedPreboarding,
        milestoneAt,
        hoursDelta,
        managerUserId: activeManagerUserId,
        hasManagerChatOptIn: managerChannelId !== null,
      },
    });
  }

  evaluatedAll.sort((a, b) => {
    const rankDiff =
      FOLLOWUP_MILESTONE_ORDER[a.item.milestone] - FOLLOWUP_MILESTONE_ORDER[b.item.milestone];
    if (rankDiff !== 0) return rankDiff;
    const atA = a.item.milestoneAt ?? '9999-12-31T23:59:59.999Z';
    const atB = b.item.milestoneAt ?? '9999-12-31T23:59:59.999Z';
    const atDiff = atA.localeCompare(atB);
    if (atDiff !== 0) return atDiff;
    const nameDiff = a.item.displayName.localeCompare(b.item.displayName, globalPack ? 'en' : 'vi');
    if (nameDiff !== 0) return nameDiff;
    return a.item.candidateId.localeCompare(b.item.candidateId);
  });

  const filtered =
    args.milestone !== undefined
      ? evaluatedAll.filter((entry) => entry.item.milestone === args.milestone)
      : evaluatedAll;
  const bounded = filtered.slice(0, FOLLOWUP_QUEUE_MAX);

  return {
    dateLocal,
    isGlobal: globalPack,
    tenantSlug: tenantRow?.slug ?? null,
    orgAdminChannelId: orgAdminChannel?.id ?? null,
    evaluatedItems: args.includeAllEvaluated ? filtered : bounded,
    view: {
      totalPending: evaluatedAll.length,
      interviewUpcomingCount,
      scorecardOverdueCount,
      offerReadyToHireCount,
      adminChannelReady: orgAdminChannel !== null,
      items: bounded.map((entry) => entry.item),
    },
  };
}

export const recruitingJdTemplates = defineQuery({
  name: 'hr.recruiting.jd_templates',
  input: zHrSmeJdTemplatesAsk,
  access: MANAGERS,
  handler: async (ctx): Promise<HrSmeJdTemplatesResult> => {
    userOf(ctx.actor);
    return { templates: [...HR_SME_JD_TEMPLATES] };
  },
});

export const recruitingFollowUpQueue = defineQuery({
  name: 'hr.recruiting.follow_up_queue',
  input: zHrRecruitingFollowUpQueueQuery,
  access: MANAGERS,
  sensitive: true,
  target: (input) =>
    input.legalEntityId !== undefined ? { type: 'kernel.legal_entity', id: input.legalEntityId } : null,
  auditDetail: (input) => ({
    ...(input.milestone !== undefined ? { milestone: input.milestone } : {}),
    horizon_days: `days_${input.horizonDays ?? 3}`,
  }),
  handler: async (ctx, input): Promise<HrRecruitingFollowUpQueueView> => {
    userOf(ctx.actor);
    const parsed = zHrRecruitingFollowUpQueueQuery.parse(input);
    const bundle = await loadRecruitingFollowUpQueue(ctx, {
      ...(parsed.legalEntityId !== undefined ? { legalEntityId: parsed.legalEntityId } : {}),
      ...(parsed.milestone !== undefined ? { milestone: parsed.milestone } : {}),
      horizonDays: parsed.horizonDays,
      now: new Date(),
    });
    return bundle.view;
  },
});

export const recruitingRemindersSend = defineCommand({
  name: 'hr.recruiting.reminders.send',
  input: zHrRecruitingRemindersSend,
  risk: 'R2',
  sideEffect: 'external',
  access: MANAGERS,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'chat_delivery', [
      'org_id',
      'channel_id',
      'recipient_user_id',
      'kind',
      'dedupe_key',
      'deep_link_path',
      'summary_meta',
      'status',
    ]),
  ],
  handler: async (ctx, input): Promise<HrRecruitingRemindersResult> => {
    userOf(ctx.actor);
    const parsed = zHrRecruitingRemindersSend.parse(input);
    const bundle = await loadRecruitingFollowUpQueue(ctx, {
      ...(parsed.legalEntityId !== undefined ? { legalEntityId: parsed.legalEntityId } : {}),
      ...(parsed.milestone !== undefined ? { milestone: parsed.milestone } : {}),
      ...(parsed.candidateIds !== undefined ? { candidateIds: parsed.candidateIds } : {}),
      horizonDays: parsed.horizonDays,
      includeAllEvaluated: true,
      now: ctx.now,
    });

    interface PlannedDelivery {
      candidateId: string;
      milestone: HrRecruitingFollowUpMilestone;
      channelId: string;
      recipientUserId: string | null;
      dedupeKey: string;
      deepLinkPath: string;
      summaryMetaJson: string;
    }

    const candidateKeys: string[] = [];
    for (const entry of bundle.evaluatedItems) {
      if (entry.managerChannelId ?? bundle.orgAdminChannelId) {
        candidateKeys.push(
          `rec_rem:${entry.item.candidateId}:${entry.item.milestone}:${bundle.dateLocal}`,
        );
      }
    }

    const existingKeys = new Set<string>();
    const DEDUPE_LOOKUP_BATCH = 500;
    for (let i = 0; i < candidateKeys.length; i += DEDUPE_LOOKUP_BATCH) {
      const batch = candidateKeys.slice(i, i + DEDUPE_LOOKUP_BATCH);
      const existingRows = await ctx.trx
        .selectFrom('ludy_hr.chat_delivery')
        .select(['dedupe_key'])
        .where('org_id', '=', ctx.orgId)
        .where('dedupe_key', 'in', batch)
        .execute();
      for (const r of existingRows) {
        existingKeys.add(r.dedupe_key);
      }
    }

    const planned: PlannedDelivery[] = [];
    const deduplicatedItems: HrRecruitingReminderDispatchItem[] = [];
    const skippedItems: HrRecruitingReminderDispatchItem[] = [];
    const deferredItems: HrRecruitingReminderDispatchItem[] = [];

    for (const entry of bundle.evaluatedItems) {
      const { item, managerChannelId } = entry;
      const targetChannelId = managerChannelId ?? bundle.orgAdminChannelId;
      const recipientUserId = managerChannelId !== null ? item.managerUserId : null;

      if (!targetChannelId) {
        skippedItems.push({
          candidateId: item.candidateId,
          milestone: item.milestone,
          queuedChannels: 0,
          deduplicated: false,
          skippedNoChannel: true,
        });
        continue;
      }

      const dedupeKey = `rec_rem:${item.candidateId}:${item.milestone}:${bundle.dateLocal}`;
      if (existingKeys.has(dedupeKey)) {
        deduplicatedItems.push({
          candidateId: item.candidateId,
          milestone: item.milestone,
          queuedChannels: 0,
          deduplicated: true,
          skippedNoChannel: false,
        });
        continue;
      }

      if (planned.length >= FOLLOWUP_QUEUE_MAX) {
        deferredItems.push({
          candidateId: item.candidateId,
          milestone: item.milestone,
          queuedChannels: 0,
          deduplicated: false,
          skippedNoChannel: false,
        });
        continue;
      }

      const deepLinkPath = buildHrDeepLinkPath(
        bundle.tenantSlug,
        `/hr/recruiting?candidateId=${encodeURIComponent(item.candidateId)}`,
      );
      if (!deepLinkPath) {
        throw new DomainError('HR_CHAT_DEEP_LINK_INVALID', 422, 'Đường dẫn thông báo HR không hợp lệ');
      }

      const summaryMeta = buildRecruitingReminderMeta(item, bundle.dateLocal, bundle.isGlobal);
      planned.push({
        candidateId: item.candidateId,
        milestone: item.milestone,
        channelId: targetChannelId,
        recipientUserId,
        dedupeKey,
        deepLinkPath,
        summaryMetaJson: JSON.stringify(summaryMeta),
      });
    }

    const queuedKeys = new Set<string>();
    if (planned.length > 0 && !parsed.dryRun) {
      const insertedRows = await ctx.trx
        .insertInto('ludy_hr.chat_delivery')
        .values(
          planned.map((p) => ({
            org_id: ctx.orgId,
            channel_id: p.channelId,
            recipient_user_id: p.recipientUserId,
            kind: 'recruiting_follow_up_reminder',
            dedupe_key: p.dedupeKey,
            deep_link_path: p.deepLinkPath,
            summary_meta: p.summaryMetaJson,
            status: 'queued' as const,
          })),
        )
        .onConflict((oc) => oc.constraint('chat_delivery_dedupe_uq').doNothing())
        .returning(['dedupe_key'])
        .execute();
      for (const r of insertedRows) {
        queuedKeys.add(r.dedupe_key);
      }
    }

    const itemKey = (candidateId: string, milestone: HrRecruitingFollowUpMilestone) =>
      `${candidateId}:${milestone}`;
    const resultByItem = new Map<string, HrRecruitingReminderDispatchItem>();
    let queuedCount = 0;
    let deduplicatedCount = deduplicatedItems.length;

    for (const d of deduplicatedItems) {
      resultByItem.set(itemKey(d.candidateId, d.milestone), d);
    }
    for (const s of skippedItems) {
      resultByItem.set(itemKey(s.candidateId, s.milestone), s);
    }
    for (const df of deferredItems) {
      resultByItem.set(itemKey(df.candidateId, df.milestone), df);
    }
    for (const p of planned) {
      const wasQueued = !parsed.dryRun && queuedKeys.has(p.dedupeKey);
      const isDeduplicated = !parsed.dryRun && !wasQueued;
      if (wasQueued) queuedCount += 1;
      if (isDeduplicated) deduplicatedCount += 1;
      resultByItem.set(itemKey(p.candidateId, p.milestone), {
        candidateId: p.candidateId,
        milestone: p.milestone,
        queuedChannels: wasQueued ? 1 : 0,
        deduplicated: isDeduplicated,
        skippedNoChannel: false,
      });
    }

    const items = bundle.evaluatedItems.flatMap((entry) => {
      const item = resultByItem.get(itemKey(entry.item.candidateId, entry.item.milestone));
      return item ? [item] : [];
    });

    ctx.audit({
      dateVn: bundle.dateLocal,
      dryRun: parsed.dryRun,
      horizonDays: parsed.horizonDays,
      ...(parsed.legalEntityId !== undefined ? { legalEntityId: parsed.legalEntityId } : {}),
      ...(parsed.milestone !== undefined ? { milestone: parsed.milestone } : {}),
      candidatesCount: bundle.evaluatedItems.length,
      queuedCount,
      deduplicatedCount,
      skippedNoChannelCount: skippedItems.length,
    });

    return {
      dryRun: parsed.dryRun,
      dateVn: bundle.dateLocal,
      candidatesCount: bundle.evaluatedItems.length,
      queuedCount,
      deduplicatedCount,
      skippedNoChannelCount: skippedItems.length,
      items,
    };
  },
});

export const hrRecruitingFollowUpCommands = [recruitingRemindersSend];
export const hrRecruitingFollowUpQueries = [recruitingJdTemplates, recruitingFollowUpQueue];
