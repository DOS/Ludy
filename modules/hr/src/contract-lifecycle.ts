// SPDX-License-Identifier: AGPL-3.0-only
// Stage 23 (S23-1, #8478): Contract expiry & Labor Code Art. 20 lifecycle queue,
// VN SME addendum templates, and PDPL-safe link-only Zalo OA / Telegram / Slack reminders.
import {
  HR_SME_ADDENDUM_TEMPLATES,
  buildHrDeepLinkPath,
  tableWrite,
  validateHrChatSummaryMeta,
  vietnamToday,
  zHrContractLifecycleQueueQuery,
  zHrContractLifecycleRemindersSend,
  zHrSmeAddendumTemplatesAsk,
  type HrContractForm,
  type HrContractLifecycleMilestone,
  type HrContractLifecycleQueueItem,
  type HrContractLifecycleQueueView,
  type HrContractLifecycleReminderDispatchItem,
  type HrContractLifecycleRemindersResult,
  type HrContractType,
  type HrSmeAddendumTemplatesResult,
  type HrSummaryMetaResult,
} from '@ludy/kernel-contract';
import {
  analyzeContractRenewalHistory,
  deriveFixedTermEndDateIso,
  diffCalendarDays,
  parseIsoCalendarDate,
} from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { MANAGERS, assertLegalEntityAllowed, legalEntityScopeSql, userOf } from './employees.ts';
import { hrManifest } from './manifest.ts';
import { isoDate as iso } from './payroll-dates.ts';

const CONTRACT_QUEUE_VIEW_MAX = 100;
const CONTRACT_REMINDER_INSERT_CAP = 100;
const DEDUPE_PRECHECK_BATCH_SIZE = 500;

const LIFECYCLE_MILESTONE_ORDER: Readonly<Record<HrContractLifecycleMilestone, number>> = {
  fixed_term_expired: 0,
  fixed_term_expiring: 1,
  addendum_pending: 2,
};

interface EvaluatedContractLifecycleItem {
  item: HrContractLifecycleQueueItem;
  managerChannelId: string | null;
}

interface ContractLifecycleQueueBundle {
  dateVn: string;
  tenantSlug: string | null;
  orgAdminChannelId: string | null;
  allEvaluated: EvaluatedContractLifecycleItem[];
  view: HrContractLifecycleQueueView;
}

function buildContractReminderMeta(
  item: HrContractLifecycleQueueItem,
  dateVn: string,
): HrSummaryMetaResult {
  const title =
    item.milestone === 'fixed_term_expired'
      ? `Ludy HR: Hop dong lao dong da qua han (${item.employeeCode})`
      : item.milestone === 'fixed_term_expiring'
        ? `Ludy HR: Hop dong lao dong sap het han (${item.employeeCode})`
        : `Ludy HR: Phu luc hop dong dang cho phat hanh (${item.employeeCode})`;
  const status =
    item.milestone === 'fixed_term_expired'
      ? 'expired'
      : item.milestone === 'fixed_term_expiring'
        ? 'expiring'
        : 'draft';
  return validateHrChatSummaryMeta({
    event: 'contract_lifecycle_reminder',
    kind: item.milestone,
    date: dateVn,
    title,
    count: 1,
    status,
  });
}

async function loadContractLifecycleQueue(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  args: {
    legalEntityId?: string;
    milestone?: HrContractLifecycleMilestone;
    horizonDays: number;
    employeeIds?: readonly string[];
    now: Date;
  },
): Promise<ContractLifecycleQueueBundle> {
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

  const dateVn = vietnamToday(args.now);
  const todayCal = parseIsoCalendarDate(dateVn);
  if (!todayCal) {
    throw new DomainError('INTERNAL', 500, 'Lỗi xử lý ngày hệ thống');
  }

  const uniqueEmpFilter =
    args.employeeIds !== undefined && args.employeeIds.length > 0 ? [...new Set(args.employeeIds)] : null;

  let empQuery = ctx.trx
    .selectFrom('ludy_hr.payroll_employee as e')
    .leftJoin('ludy_hr.department as d', (j) =>
      j.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'),
    )
    .select([
      'e.id',
      'e.display_name',
      'e.legal_entity_id',
      'e.department_id',
      'd.name as department_name',
      'd.manager_user_id',
      'd.archived_at as department_archived_at',
    ])
    .where('e.org_id', '=', ctx.orgId)
    .where('e.status', '=', 'active')
    .where('e.erased_at', 'is', null)
    .where(legalEntityScopeSql('e.legal_entity_id'));
  if (args.legalEntityId !== undefined) {
    empQuery = empQuery.where('e.legal_entity_id', '=', args.legalEntityId);
  }
  if (uniqueEmpFilter !== null) {
    empQuery = empQuery.where('e.id', 'in', uniqueEmpFilter);
  }

  let employmentQuery = ctx.trx
    .selectFrom('ludy_hr.payroll_employment')
    .select([
      'id',
      'employee_id',
      'effective_from',
      'contract_type',
      'contract_form',
      'term_months',
      'contract_end_on',
      'fixed_term_sequence',
      'probation_end_on',
      'created_at',
    ])
    .where('org_id', '=', ctx.orgId)
    .where(legalEntityScopeSql('legal_entity_id'))
    .orderBy('employee_id', 'asc')
    .orderBy('effective_from', 'asc')
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc');
  if (args.legalEntityId !== undefined) {
    employmentQuery = employmentQuery.where('legal_entity_id', '=', args.legalEntityId);
  }
  if (uniqueEmpFilter !== null) {
    employmentQuery = employmentQuery.where('employee_id', 'in', uniqueEmpFilter);
  }

  let draftAddendumQuery = ctx.trx
    .selectFrom('ludy_hr.contract_addendum')
    .select(['id', 'employee_id', 'employment_id', 'addendum_number', 'effective_on', 'created_at'])
    .where('org_id', '=', ctx.orgId)
    .where('status', '=', 'draft')
    .where(legalEntityScopeSql('legal_entity_id'))
    .orderBy('effective_on', 'asc')
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc');
  if (args.legalEntityId !== undefined) {
    draftAddendumQuery = draftAddendumQuery.where('legal_entity_id', '=', args.legalEntityId);
  }
  if (uniqueEmpFilter !== null) {
    draftAddendumQuery = draftAddendumQuery.where('employee_id', 'in', uniqueEmpFilter);
  }

  // Stage 1: load tenant slug, LE-scoped active employees, employments, draft addendums, and enabled chat channels.
  const [tenantRow, employees, employments, draftAddendums, chatChannels] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['slug'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst(),
    empQuery.execute(),
    employmentQuery.execute(),
    draftAddendumQuery.execute(),
    ctx.trx
      .selectFrom('ludy_hr.chat_channel')
      .select(['id', 'kind', 'saved_by', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('enabled', '=', true)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute(),
  ]);

  const managerUserIds = employees
    .map((e) => (e.department_archived_at === null ? e.manager_user_id : null))
    .filter((id): id is string => id !== null);
  const channelSaverIds = chatChannels.map((c) => c.saved_by);
  const relevantUserIds = [...new Set([...managerUserIds, ...channelSaverIds])];

  // Stage 2: query tenant_member, role_assignment, and member_chat_link ONLY for relevantUserIds (no full-org scans).
  const [memberRows, roleAssignments, chatLinks] =
    relevantUserIds.length > 0
      ? await Promise.all([
          ctx.trx
            .selectFrom('ludy_kernel.tenant_member')
            .select(['user_id', 'role'])
            .where('org_id', '=', ctx.orgId)
            .where('user_id', 'in', relevantUserIds)
            .execute(),
          ctx.trx
            .selectFrom('ludy_kernel.role_assignment')
            .select(['user_id', 'legal_entity_id'])
            .where('org_id', '=', ctx.orgId)
            .where('user_id', 'in', relevantUserIds)
            .execute(),
          ctx.trx
            .selectFrom('ludy_hr.member_chat_link')
            .select(['user_id', 'channel_id'])
            .where('org_id', '=', ctx.orgId)
            .where('user_id', 'in', relevantUserIds)
            .where('kind', 'in', ['telegram', 'zalo_oa'])
            .where('revoked_at', 'is', null)
            .where('consent_given_at', 'is not', null)
            .orderBy('created_at', 'desc')
            .orderBy('id', 'desc')
            .execute(),
        ])
      : [
          [] as Array<{ user_id: string; role: string }>,
          [] as Array<{ user_id: string; legal_entity_id: string | null }>,
          [] as Array<{ user_id: string; channel_id: string }>,
        ];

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
  // Org admin fallback strictly uses slack or telegram (never zalo_oa).
  const orgAdminChannel =
    standingChannels.find((c) => c.kind === 'slack') ??
    standingChannels.find((c) => c.kind === 'telegram') ??
    null;

  // Manager personal channel opt-ins are strictly limited to owner/admin roles.
  const personalChannelByUser = new Map<string, string>();
  for (const link of chatLinks) {
    if (!standingPersonalIds.has(link.channel_id)) continue;
    const role = roleByUserId.get(link.user_id);
    if (role !== 'owner' && role !== 'admin') continue;
    if (!personalChannelByUser.has(link.user_id)) {
      personalChannelByUser.set(link.user_id, link.channel_id);
    }
  }

  const termsByEmp = new Map<string, typeof employments>();
  for (const row of employments) {
    const arr = termsByEmp.get(row.employee_id) ?? [];
    arr.push(row);
    termsByEmp.set(row.employee_id, arr);
  }

  const draftAddendumByEmp = new Map<string, (typeof draftAddendums)[number]>();
  for (const row of draftAddendums) {
    if (!draftAddendumByEmp.has(row.employee_id)) {
      draftAddendumByEmp.set(row.employee_id, row);
    }
  }

  const evaluatedAll: EvaluatedContractLifecycleItem[] = [];
  let fixedTermExpiredCount = 0;
  let fixedTermExpiringCount = 0;
  let addendumPendingCount = 0;
  let mustConvertCount = 0;

  for (const emp of employees) {
    const empTerms = termsByEmp.get(emp.id);
    if (!empTerms || empTerms.length === 0) continue;

    const latestTerm = empTerms[empTerms.length - 1];
    if (!latestTerm) continue;

    const art20 = analyzeContractRenewalHistory(
      empTerms.map((t) => ({
        effectiveFrom: iso(t.effective_from),
        contractType: t.contract_type as HrContractType,
        contractForm: (t.contract_form as HrContractForm | null) ?? null,
        termMonths: t.term_months,
        contractEndOn: t.contract_end_on === null ? null : iso(t.contract_end_on),
        fixedTermSequence: t.fixed_term_sequence,
        probationEndOn: t.probation_end_on === null ? null : iso(t.probation_end_on),
      })),
    );

    const isDefiniteContract =
      latestTerm.contract_type === 'fixed_term' ||
      (latestTerm.contract_type === 'none' &&
        latestTerm.contract_end_on !== null &&
        latestTerm.probation_end_on === null);

    let contractEndOn: string | null = null;
    if (isDefiniteContract) {
      if (latestTerm.contract_end_on !== null) {
        contractEndOn = iso(latestTerm.contract_end_on);
      } else if (latestTerm.contract_type === 'fixed_term' && latestTerm.term_months !== null) {
        contractEndOn = deriveFixedTermEndDateIso(iso(latestTerm.effective_from), latestTerm.term_months);
      } else {
        contractEndOn = art20.activeFixedTermEndOn;
      }
    }

    const draftAddendum = draftAddendumByEmp.get(emp.id) ?? null;
    let milestone: HrContractLifecycleMilestone | null = null;
    let daysDelta = 0;

    if (contractEndOn !== null) {
      const endCal = parseIsoCalendarDate(contractEndOn);
      if (endCal) {
        const delta = diffCalendarDays(todayCal, endCal);
        if (delta < 0) {
          milestone = 'fixed_term_expired';
          daysDelta = delta;
          fixedTermExpiredCount += 1;
        } else if (delta <= args.horizonDays) {
          milestone = 'fixed_term_expiring';
          daysDelta = delta;
          fixedTermExpiringCount += 1;
        }
      }
    }

    if (milestone === null && draftAddendum !== null) {
      const effectiveCal = parseIsoCalendarDate(iso(draftAddendum.effective_on));
      daysDelta = effectiveCal ? diffCalendarDays(todayCal, effectiveCal) : 0;
      milestone = 'addendum_pending';
      addendumPendingCount += 1;
    }

    if (milestone === null) continue;

    if (art20.mustConvertToIndefinite) {
      mustConvertCount += 1;
    }

    const activeManagerUserId =
      emp.department_archived_at === null ? (emp.manager_user_id ?? null) : null;
    let managerChannelId: string | null = null;
    if (activeManagerUserId !== null) {
      const mgrRole = roleByUserId.get(activeManagerUserId);
      if (
        (mgrRole === 'owner' || mgrRole === 'admin') &&
        inLeScope(activeManagerUserId, emp.legal_entity_id)
      ) {
        managerChannelId = personalChannelByUser.get(activeManagerUserId) ?? null;
      }
    }

    evaluatedAll.push({
      managerChannelId,
      item: {
        employeeId: emp.id,
        employeeCode: `NV-${emp.id.slice(0, 8).toUpperCase()}`,
        displayName: emp.display_name,
        legalEntityId: emp.legal_entity_id,
        departmentId: emp.department_id,
        departmentName: emp.department_name ?? null,
        employmentId: latestTerm.id,
        contractType: latestTerm.contract_type as HrContractType,
        contractEndOn,
        consecutiveFixedTermCount: art20.consecutiveFixedTermCount,
        mustConvertToIndefinite: art20.mustConvertToIndefinite,
        milestone,
        daysDelta,
        addendumId: draftAddendum?.id ?? null,
        addendumNumber: draftAddendum?.addendum_number ?? null,
        managerUserId: activeManagerUserId,
        hasManagerChatOptIn: managerChannelId !== null,
      },
    });
  }

  evaluatedAll.sort((a, b) => {
    const rankDiff =
      LIFECYCLE_MILESTONE_ORDER[a.item.milestone] - LIFECYCLE_MILESTONE_ORDER[b.item.milestone];
    if (rankDiff !== 0) return rankDiff;
    const deltaDiff = a.item.daysDelta - b.item.daysDelta;
    if (deltaDiff !== 0) return deltaDiff;
    const nameDiff = a.item.displayName.localeCompare(b.item.displayName, 'vi');
    if (nameDiff !== 0) return nameDiff;
    return a.item.employeeId.localeCompare(b.item.employeeId);
  });

  const filtered =
    args.milestone !== undefined
      ? evaluatedAll.filter((entry) => entry.item.milestone === args.milestone)
      : evaluatedAll;
  const boundedViewItems = filtered.slice(0, CONTRACT_QUEUE_VIEW_MAX);

  return {
    dateVn,
    tenantSlug: tenantRow?.slug ?? null,
    orgAdminChannelId: orgAdminChannel?.id ?? null,
    allEvaluated: filtered,
    view: {
      totalPending: evaluatedAll.length,
      fixedTermExpiredCount,
      fixedTermExpiringCount,
      addendumPendingCount,
      mustConvertCount,
      adminChannelReady: orgAdminChannel !== null,
      items: boundedViewItems.map((entry) => entry.item),
    },
  };
}

export const contractAddendumTemplates = defineQuery({
  name: 'hr.contract.addendum_templates',
  input: zHrSmeAddendumTemplatesAsk,
  access: MANAGERS,
  handler: async (ctx): Promise<HrSmeAddendumTemplatesResult> => {
    userOf(ctx.actor);
    return { templates: [...HR_SME_ADDENDUM_TEMPLATES] };
  },
});

export const contractLifecycleQueue = defineQuery({
  name: 'hr.contract.lifecycle_queue',
  input: zHrContractLifecycleQueueQuery,
  access: MANAGERS,
  sensitive: true,
  target: (input) =>
    input.legalEntityId !== undefined ? { type: 'kernel.legal_entity', id: input.legalEntityId } : null,
  auditDetail: (input) => ({
    ...(input.milestone !== undefined ? { milestone: input.milestone } : {}),
    horizon_days: `days_${input.horizonDays ?? 30}`,
  }),
  handler: async (ctx, input): Promise<HrContractLifecycleQueueView> => {
    userOf(ctx.actor);
    const parsed = zHrContractLifecycleQueueQuery.parse(input);
    const bundle = await loadContractLifecycleQueue(ctx, {
      ...(parsed.legalEntityId !== undefined ? { legalEntityId: parsed.legalEntityId } : {}),
      ...(parsed.milestone !== undefined ? { milestone: parsed.milestone } : {}),
      horizonDays: parsed.horizonDays,
      now: new Date(),
    });
    return bundle.view;
  },
});

export const contractRemindersSend = defineCommand({
  name: 'hr.contract.reminders.send',
  input: zHrContractLifecycleRemindersSend,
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
  handler: async (ctx, input): Promise<HrContractLifecycleRemindersResult> => {
    userOf(ctx.actor);
    const parsed = zHrContractLifecycleRemindersSend.parse(input);
    const bundle = await loadContractLifecycleQueue(ctx, {
      ...(parsed.legalEntityId !== undefined ? { legalEntityId: parsed.legalEntityId } : {}),
      ...(parsed.milestone !== undefined ? { milestone: parsed.milestone } : {}),
      ...(parsed.employeeIds !== undefined ? { employeeIds: parsed.employeeIds } : {}),
      horizonDays: parsed.horizonDays,
      now: ctx.now,
    });

    interface PlannedDelivery {
      employeeId: string;
      milestone: HrContractLifecycleMilestone;
      channelId: string;
      recipientUserId: string | null;
      dedupeKey: string;
      deepLinkPath: string;
      summaryMetaJson: string;
    }

    const planned: PlannedDelivery[] = [];
    const skippedItems: HrContractLifecycleReminderDispatchItem[] = [];
    let skippedNoChannelCount = 0;
    let skippedRefusedCount = 0;

    for (const entry of bundle.allEvaluated) {
      const { item, managerChannelId } = entry;
      const targetChannelId = managerChannelId ?? bundle.orgAdminChannelId;
      const recipientUserId = managerChannelId !== null ? item.managerUserId : null;

      if (!targetChannelId) {
        skippedNoChannelCount += 1;
        skippedItems.push({
          employeeId: item.employeeId,
          milestone: item.milestone,
          queuedChannels: 0,
          deduplicated: false,
          skippedNoChannel: true,
        });
        continue;
      }

      const deepLinkPath = buildHrDeepLinkPath(
        bundle.tenantSlug,
        `/hr/employees?employeeId=${encodeURIComponent(item.employeeId)}&tab=contracts`,
      );
      if (!deepLinkPath) {
        throw new DomainError('HR_CHAT_DEEP_LINK_INVALID', 422, 'Đường dẫn thông báo HR không hợp lệ');
      }

      const dedupeKey = `contract_rem:${item.employeeId}:${item.milestone}:${bundle.dateVn}`;
      const summaryMetaResult = buildContractReminderMeta(item, bundle.dateVn);
      if (!summaryMetaResult.ok) {
        // Fail closed per item: skip and record the refusal without aborting the rest of the org batch.
        skippedRefusedCount += 1;
        skippedItems.push({
          employeeId: item.employeeId,
          milestone: item.milestone,
          queuedChannels: 0,
          deduplicated: false,
          skippedNoChannel: false,
          skippedRefused: true,
          skipCode: summaryMetaResult.code,
        });
        continue;
      }

      planned.push({
        employeeId: item.employeeId,
        milestone: item.milestone,
        channelId: targetChannelId,
        recipientUserId,
        dedupeKey,
        deepLinkPath,
        summaryMetaJson: JSON.stringify(summaryMetaResult.value),
      });
    }

    const existingKeys = new Set<string>();
    const plannedKeys = planned.map((p) => p.dedupeKey);
    for (let i = 0; i < plannedKeys.length; i += DEDUPE_PRECHECK_BATCH_SIZE) {
      const chunk = plannedKeys.slice(i, i + DEDUPE_PRECHECK_BATCH_SIZE);
      const existingRows = await ctx.trx
        .selectFrom('ludy_hr.chat_delivery')
        .select(['dedupe_key'])
        .where('org_id', '=', ctx.orgId)
        .where('dedupe_key', 'in', chunk)
        .execute();
      for (const r of existingRows) {
        existingKeys.add(r.dedupe_key);
      }
    }

    const newPlanned = planned.filter((p) => !existingKeys.has(p.dedupeKey));
    const toInsert = newPlanned.slice(0, CONTRACT_REMINDER_INSERT_CAP);
    const deferredItems = newPlanned.slice(CONTRACT_REMINDER_INSERT_CAP);
    const deferredKeys = new Set(deferredItems.map((p) => p.dedupeKey));

    const queuedKeys = new Set<string>();
    const raceDeduplicatedKeys = new Set<string>();

    if (!parsed.dryRun && toInsert.length > 0) {
      const insertedRows = await ctx.trx
        .insertInto('ludy_hr.chat_delivery')
        .values(
          toInsert.map((p) => ({
            org_id: ctx.orgId,
            channel_id: p.channelId,
            recipient_user_id: p.recipientUserId,
            kind: 'contract_lifecycle_reminder',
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
      for (const p of toInsert) {
        if (!queuedKeys.has(p.dedupeKey)) {
          raceDeduplicatedKeys.add(p.dedupeKey);
        }
      }
    }

    const itemKey = (employeeId: string, milestone: HrContractLifecycleMilestone) =>
      `${employeeId}:${milestone}`;
    const resultByItem = new Map<string, HrContractLifecycleReminderDispatchItem>();
    let queuedCount = 0;
    let deduplicatedCount = 0;

    for (const p of planned) {
      const isExistingOrRaceDedupe = existingKeys.has(p.dedupeKey) || raceDeduplicatedKeys.has(p.dedupeKey);
      const wasQueued = !parsed.dryRun && !isExistingOrRaceDedupe && !deferredKeys.has(p.dedupeKey) && queuedKeys.has(p.dedupeKey);
      const isDeduplicated = isExistingOrRaceDedupe;
      if (wasQueued) queuedCount += 1;
      if (isDeduplicated) deduplicatedCount += 1;
      resultByItem.set(itemKey(p.employeeId, p.milestone), {
        employeeId: p.employeeId,
        milestone: p.milestone,
        queuedChannels: wasQueued ? 1 : 0,
        deduplicated: isDeduplicated,
        skippedNoChannel: false,
      });
    }
    for (const s of skippedItems) {
      resultByItem.set(itemKey(s.employeeId, s.milestone), s);
    }

    const items = bundle.allEvaluated.map(
      (entry) => resultByItem.get(itemKey(entry.item.employeeId, entry.item.milestone))!,
    );

    ctx.audit({
      dateVn: bundle.dateVn,
      dryRun: parsed.dryRun,
      horizonDays: parsed.horizonDays,
      ...(parsed.legalEntityId !== undefined ? { legalEntityId: parsed.legalEntityId } : {}),
      ...(parsed.milestone !== undefined ? { milestone: parsed.milestone } : {}),
      employeesCount: bundle.allEvaluated.length,
      queuedCount,
      deduplicatedCount,
      skippedNoChannelCount,
      skippedRefusedCount,
      deferredCount: deferredItems.length,
    });

    return {
      dryRun: parsed.dryRun,
      dateVn: bundle.dateVn,
      employeesCount: bundle.allEvaluated.length,
      queuedCount,
      deduplicatedCount,
      skippedNoChannelCount,
      skippedRefusedCount,
      deferredCount: deferredItems.length,
      items,
    };
  },
});

export const hrContractLifecycleCommands = [contractRemindersSend];
export const hrContractLifecycleQueries = [contractAddendumTemplates, contractLifecycleQueue];
