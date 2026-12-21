// SPDX-License-Identifier: AGPL-3.0-only
// Wave 34A Slice 3 (#10710): Read-only, client-safe source query for metered @Vy eSign Handoff drafting.
// Supports 3 modes:
//   1. addendum_clauses: Change Order commercial deltas (code, title, description, amountDelta, currency, hoursDeltaMinutes, scheduleDeltaDays).
//   2. handover_clauses: strictly client-safe handover snapshot fields (HARD REDACTION: never selects or passes
//      internalMargin, labor cost, expenses, or retrospective notes).
//   3. unsigned_followup: reads linked envelope via sign.envelope.get ONLY when status IN ('sent', 'in_progress')
//      (otherwise returns followup: null -> aiState: 'empty', 0 AI tokens), computes exact daysWaiting,
//      pendingSignerCount, signedCount, totalSigners, expiresOn; zero raw emails, phones, or signing tokens.
// Enforces: assertCanManage (-> 403), assertNotArchived (-> 409), non-private (-> 422), Sign module active (-> 404),
// global/org/module ('projects' + 'sign') kill switches, checkProjectsVyAccess, and AI budget exhaustion.
import { sql } from 'kysely';
import {
  PROJECT_ESIGN_HANDOFF_NOTES_MAX,
  vietnamToday,
  zProjectEsignHandoffVyDraftInput,
  type ProjectBudgetCurrency,
  type ProjectChangeOrderStatus,
  type ProjectEsignHandoffDraftMode,
  type ProjectHandoverPackKind,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import {
  READERS,
  assertCanManage,
  assertNotArchived,
  loadProject,
  userOf,
  type Trx,
} from './shared.ts';
import { checkProjectsVyAccess } from './tasks-from-note.ts';

const SUMMARY_MD_MAX = 1500;
const MILESTONES_MAX = 25;
const DELIVERABLES_MAX = 30;
const TITLE_MAX = 200;
const DESCRIPTION_MAX = 1000;

export interface ProjectEsignAddendumSource {
  changeOrderId: string;
  code: string;
  title: string;
  description: string | null;
  amountDelta: string;
  currency: ProjectBudgetCurrency;
  hoursDeltaMinutes: number;
  scheduleDeltaDays: number;
  status: ProjectChangeOrderStatus;
}

export interface ProjectEsignHandoverMilestoneSource {
  name: string;
  status: string;
  dueOn: string | null;
  acceptedAt: string | null;
  acceptanceCertificateCode: string | null;
}

export interface ProjectEsignHandoverDeliverableSource {
  title: string;
  taskStatus: string | null;
  latestVerdict: string | null;
}

export interface ProjectEsignHandoverSource {
  packId: string;
  kind: ProjectHandoverPackKind;
  billingMode: string | null;
  startOn: string | null;
  targetOn: string | null;
  totalLoggedHours: string | null;
  billableHours: string | null;
  budgetHours: string | null;
  totalMilestones: number;
  completedMilestones: number;
  totalDeliverables: number;
  approvedDeliverables: number;
  milestones: ProjectEsignHandoverMilestoneSource[];
  deliverables: ProjectEsignHandoverDeliverableSource[];
  clientSummaryMd: string;
}

export interface ProjectEsignUnsignedFollowupSource {
  documentKind: 'change_order' | 'handover_pack' | 'envelope';
  documentCode: string | null;
  documentTitle: string;
  envelopeStatus: 'sent' | 'in_progress';
  daysWaiting: number;
  pendingSignerCount: number;
  signedCount: number;
  totalSigners: number;
  expiresOn: string | null;
}

export interface ProjectEsignHandoffVyDraftSource {
  projectId: string;
  projectName: string;
  todayVn: string;
  mode: ProjectEsignHandoffDraftMode;
  locale: 'vi' | 'en';
  existingNotes: string | null;
  addendum: ProjectEsignAddendumSource | null;
  handover: ProjectEsignHandoverSource | null;
  followup: ProjectEsignUnsignedFollowupSource | null;
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

interface SignEnvelopeLookupSigner {
  signerRole?: string | null;
  status?: string | null;
}

interface SignEnvelopeLookupResult {
  envelope: {
    id: string;
    title: string;
    status: string;
    sourceKind: string | null;
    sourceId: string | null;
    sentAt: string | null;
    createdAt: string;
    expiresAt: string | null;
  };
  signers?: SignEnvelopeLookupSigner[];
}

function clampSingleLine(raw: string | null | undefined, max: number): string {
  if (!raw) return '';
  return raw.replace(/\s+/g, ' ').trim().slice(0, max);
}

function clampMultiLine(raw: string | null | undefined, max: number): string {
  if (!raw) return '';
  return raw.replace(/\r\n?/g, '\n').trim().slice(0, max);
}

function toBudgetCurrency(raw: string | null | undefined): ProjectBudgetCurrency {
  if (raw === 'USD' || raw === 'EUR') return raw;
  return 'VND';
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function asNullableString(val: unknown, maxLen: number): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxLen) : null;
}

async function isSignModuleActive(ctx: Pick<QueryContext, 'installed' | 'appEnabled'>): Promise<boolean> {
  if (!ctx.installed('sign')) return false;
  if (ctx.appEnabled && !(await ctx.appEnabled('sign'))) return false;
  return true;
}

async function loadEsignAiMeta(
  trx: Trx,
  orgId: string,
): Promise<{ todayVn: string; aiStopped: boolean; aiBudgetSpent: boolean }> {
  const { rows } = await sql<{
    today_vn: string;
    ai_stopped: boolean;
    budget_spent: boolean;
  }>`
    SELECT
      pg_catalog.to_char((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM-DD') AS today_vn,
      (
        ludy_kernel.global_kill_switch_on('ai')
        OR EXISTS (
          SELECT 1 FROM ludy_kernel.kill_switch k
           WHERE k.org_id = ${orgId}::uuid
             AND k.released_at IS NULL
             AND (
               k.scope = 'org'
               OR (k.scope = 'module' AND k.target IN ('projects', 'sign'))
             )
        )
      ) AS ai_stopped,
      ludy_kernel.ai_budget_exhausted(${orgId}::uuid, 'projects', NULL::uuid) AS budget_spent`.execute(trx);
  const meta = rows[0];
  return {
    todayVn: meta?.today_vn ?? vietnamToday(),
    aiStopped: meta?.ai_stopped === true,
    aiBudgetSpent: meta?.budget_spent === true,
  };
}

function computeCalendarDaysWaiting(sentAtIso: string | null | undefined, todayVn: string): number {
  if (!sentAtIso) return 0;
  const parsed = new Date(sentAtIso);
  if (Number.isNaN(parsed.getTime())) return 0;
  const sentVn = vietnamToday(parsed);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(sentVn) || !/^\d{4}-\d{2}-\d{2}$/.test(todayVn)) return 0;
  const sentUtc = Date.parse(`${sentVn}T00:00:00Z`);
  const todayUtc = Date.parse(`${todayVn}T00:00:00Z`);
  if (!Number.isFinite(sentUtc) || !Number.isFinite(todayUtc)) return 0;
  return Math.max(0, Math.floor((todayUtc - sentUtc) / 86_400_000));
}

function extractSafeHandoverSnapshot(
  rawSnapshot: unknown,
  packId: string,
  kind: ProjectHandoverPackKind,
  clientSummaryMd: string,
): ProjectEsignHandoverSource {
  const snap = isRecord(rawSnapshot) ? rawSnapshot : {};
  // Strictly client-safe extraction: NEVER reads internalMargin, expenses, labor cost, or retro fields.
  const proj = isRecord(snap.project) ? snap.project : {};
  const hours = isRecord(snap.hours) ? snap.hours : {};
  const portal = isRecord(snap.portal) ? snap.portal : {};

  const rawMilestones = Array.isArray(snap.milestones) ? snap.milestones : [];
  const milestones: ProjectEsignHandoverMilestoneSource[] = [];
  let totalMilestones = 0;
  let completedMilestones = 0;
  for (const item of rawMilestones) {
    if (!isRecord(item)) continue;
    const name = clampSingleLine(asNullableString(item.name, 140), 140);
    if (!name) continue;
    const status = asNullableString(item.status, 32) ?? 'open';
    const acceptedAt = asNullableString(item.acceptedAt, 40);
    totalMilestones += 1;
    if (status === 'completed' || acceptedAt !== null) {
      completedMilestones += 1;
    }
    if (milestones.length < MILESTONES_MAX) {
      milestones.push({
        name,
        status,
        dueOn: asNullableString(item.dueOn, 20),
        acceptedAt,
        acceptanceCertificateCode: asNullableString(item.acceptanceCertificateCode, 64),
      });
    }
  }

  const rawDeliverables = Array.isArray(portal.deliverables) ? portal.deliverables : [];
  const deliverables: ProjectEsignHandoverDeliverableSource[] = [];
  let totalDeliverables = 0;
  let approvedDeliverables = 0;
  for (const item of rawDeliverables) {
    if (!isRecord(item)) continue;
    const title = clampSingleLine(asNullableString(item.title, 160), 160);
    if (!title) continue;
    const latestVerdict = asNullableString(item.latestVerdict, 32);
    totalDeliverables += 1;
    if (latestVerdict === 'approved') {
      approvedDeliverables += 1;
    }
    if (deliverables.length < DELIVERABLES_MAX) {
      deliverables.push({
        title,
        taskStatus: asNullableString(item.taskStatus, 32),
        latestVerdict,
      });
    }
  }

  return {
    packId,
    kind,
    billingMode: asNullableString(proj.billingMode, 40),
    startOn: asNullableString(proj.startOn, 20),
    targetOn: asNullableString(proj.targetOn, 20),
    totalLoggedHours: asNullableString(hours.totalLoggedHours, 32),
    billableHours: asNullableString(hours.billableHours, 32),
    budgetHours: asNullableString(hours.budgetHours, 32),
    totalMilestones,
    completedMilestones,
    totalDeliverables,
    approvedDeliverables,
    milestones,
    deliverables,
    clientSummaryMd: clampMultiLine(clientSummaryMd, SUMMARY_MD_MAX),
  };
}

function extractStoredHandoverEnvelopeId(rawSnapshot: unknown): string | null {
  if (!isRecord(rawSnapshot)) return null;
  const esign = isRecord(rawSnapshot.esign) ? rawSnapshot.esign : null;
  if (!esign) return null;
  return asNullableString(esign.envelopeId, 64);
}

export const projectEsignHandoffVyDraftSource = defineQuery({
  name: 'projects.esign_handoff.vy_draft_source',
  input: zProjectEsignHandoffVyDraftInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectEsignHandoffVyDraftSource> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    // Manager-only RBAC gate BEFORE reading any commercial, handover, or Sign data.
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    if (project.visibility === 'private') {
      throw new DomainError(
        'PROJECT_ESIGN_PRIVATE_FORBIDDEN',
        422,
        'Dự án riêng tư không sử dụng hồ sơ eSign chia sẻ',
      );
    }

    if (!(await isSignModuleActive(ctx))) {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Ludy eSign chưa được bật cho công ty này', {
        module: 'sign',
      });
    }

    const [vyAccess, aiMeta] = await Promise.all([
      checkProjectsVyAccess(ctx, { requireNotes: false }),
      loadEsignAiMeta(ctx.trx, ctx.orgId),
    ]);

    const locale: 'vi' | 'en' = input.locale ?? 'vi';
    const existingNotes = input.existingNotes
      ? clampMultiLine(input.existingNotes, PROJECT_ESIGN_HANDOFF_NOTES_MAX)
      : null;

    const base: ProjectEsignHandoffVyDraftSource = {
      projectId: project.id,
      projectName: clampSingleLine(project.name, TITLE_MAX),
      todayVn: aiMeta.todayVn,
      mode: input.mode,
      locale,
      existingNotes: existingNotes && existingNotes.length > 0 ? existingNotes : null,
      addendum: null,
      handover: null,
      followup: null,
      aiAllowed: vyAccess.reason !== 'forbidden',
      aiStopped: vyAccess.reason === 'paused' || aiMeta.aiStopped,
      aiBudgetSpent: vyAccess.reason === 'budget' || aiMeta.aiBudgetSpent,
    };

    if (input.mode === 'addendum_clauses') {
      const row = await ctx.trx
        .selectFrom('ludy_projects.project_change_order')
        .select([
          'id',
          'code',
          'title',
          'description',
          'amount_delta',
          'hours_delta_minutes',
          'schedule_delta_days',
          'status',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', input.changeOrderId!)
        .executeTakeFirst();

      if (!row) {
        throw new DomainError('CHANGE_ORDER_NOT_FOUND', 404, 'Không tìm thấy phụ lục thay đổi phạm vi');
      }

      base.addendum = {
        changeOrderId: row.id,
        code: clampSingleLine(row.code, 40),
        title: clampSingleLine(row.title, TITLE_MAX),
        description: row.description ? clampMultiLine(row.description, DESCRIPTION_MAX) : null,
        amountDelta: String(row.amount_delta),
        currency: toBudgetCurrency(project.budget_currency),
        hoursDeltaMinutes: Number(row.hours_delta_minutes ?? 0),
        scheduleDeltaDays: Number(row.schedule_delta_days ?? 0),
        status: row.status as ProjectChangeOrderStatus,
      };
      return base;
    }

    if (input.mode === 'handover_clauses') {
      // HARD REDACTION: strictly select client-safe columns only; never retro_what_went_well,
      // retro_what_to_improve, retro_action_items, project_expense, or cost rates.
      const row = await ctx.trx
        .selectFrom('ludy_projects.project_handover_pack')
        .select(['id', 'kind', 'status', 'snapshot_json', 'client_summary_md'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', input.packId!)
        .executeTakeFirst();

      if (!row) {
        throw new DomainError('HANDOVER_PACK_NOT_FOUND', 404, 'Không tìm thấy gói bàn giao dự án');
      }

      base.handover = extractSafeHandoverSnapshot(
        row.snapshot_json,
        row.id,
        row.kind as ProjectHandoverPackKind,
        row.client_summary_md ?? '',
      );
      return base;
    }

    // Mode: unsigned_followup
    let targetEnvelopeId: string | null = input.envelopeId ?? null;
    let documentKind: 'change_order' | 'handover_pack' | 'envelope' = 'envelope';
    let documentCode: string | null = null;
    let documentTitle = '';
    let allowStandalone = false;

    if (input.changeOrderId) {
      const co = await ctx.trx
        .selectFrom('ludy_projects.project_change_order')
        .select(['id', 'code', 'title', 'esign_envelope_id'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', input.changeOrderId)
        .executeTakeFirst();
      if (!co) {
        throw new DomainError('CHANGE_ORDER_NOT_FOUND', 404, 'Không tìm thấy phụ lục thay đổi phạm vi');
      }
      if (input.envelopeId && co.esign_envelope_id !== input.envelopeId) {
        throw new DomainError(
          'PROJECT_ESIGN_ENVELOPE_MISMATCH',
          422,
          'Hồ sơ eSign không khớp với phụ lục thay đổi phạm vi này',
        );
      }
      targetEnvelopeId = co.esign_envelope_id ?? null;
      documentKind = 'change_order';
      documentCode = clampSingleLine(co.code, 40) || null;
      documentTitle = clampSingleLine(co.title, TITLE_MAX);
      allowStandalone = true;
    } else if (input.packId) {
      const pack = await ctx.trx
        .selectFrom('ludy_projects.project_handover_pack')
        .select(['id', 'kind', 'snapshot_json'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', input.packId)
        .executeTakeFirst();
      if (!pack) {
        throw new DomainError('HANDOVER_PACK_NOT_FOUND', 404, 'Không tìm thấy gói bàn giao dự án');
      }
      const linkedEnvId = extractStoredHandoverEnvelopeId(pack.snapshot_json);
      if (input.envelopeId && linkedEnvId !== input.envelopeId) {
        throw new DomainError(
          'PROJECT_ESIGN_ENVELOPE_MISMATCH',
          422,
          'Hồ sơ eSign không khớp với gói bàn giao này',
        );
      }
      targetEnvelopeId = linkedEnvId;
      documentKind = 'handover_pack';
      documentTitle =
        pack.kind === 'retainer_end'
          ? locale === 'en'
            ? `Retainer Cycle Handover - ${base.projectName}`
            : `Bàn giao chu kỳ Retainer - ${base.projectName}`
          : locale === 'en'
            ? `Project Handover Acceptance - ${base.projectName}`
            : `Biên bản nghiệm thu bàn giao - ${base.projectName}`;
    }

    if (!targetEnvelopeId) {
      return base;
    }

    let lookupValue: SignEnvelopeLookupResult | null = null;
    try {
      const lookup = await ctx.query<SignEnvelopeLookupResult>('sign.envelope.get', {
        envelopeId: targetEnvelopeId,
      });
      if (lookup.status === 'ok') {
        lookupValue = lookup.value;
      }
    } catch (err: unknown) {
      if (err instanceof DomainError && err.code === 'SIGN_ENVELOPE_NOT_FOUND') {
        return base;
      }
      throw err;
    }

    if (!lookupValue) {
      return base;
    }

    const { envelope, signers } = lookupValue;
    const belongsToProject =
      (envelope.sourceKind === 'project_acceptance' && envelope.sourceId === project.id) ||
      (allowStandalone && envelope.sourceKind === 'standalone');
    if (!belongsToProject) {
      throw new DomainError(
        'SIGN_ENVELOPE_NOT_FOUND',
        404,
        'Không tìm thấy hồ sơ eSign thuộc dự án này',
      );
    }

    // Only pending envelopes ('sent' or 'in_progress') produce a follow-up reminder.
    // Completed, draft, declined, voided, or expired envelopes return followup: null -> aiState: 'empty' (0 tokens).
    if (envelope.status !== 'sent' && envelope.status !== 'in_progress') {
      return base;
    }

    const nonCcSigners = (signers ?? []).filter((s) => s.signerRole !== 'cc');
    const totalSigners = nonCcSigners.length;
    const signedCount = nonCcSigners.filter((s) => s.status === 'signed').length;
    const pendingSignerCount = Math.max(0, totalSigners - signedCount);
    const daysWaiting = computeCalendarDaysWaiting(envelope.sentAt ?? envelope.createdAt, aiMeta.todayVn);
    const expiresOn =
      envelope.expiresAt && !Number.isNaN(new Date(envelope.expiresAt).getTime())
        ? vietnamToday(new Date(envelope.expiresAt))
        : null;

    // Never pass signer emails, phones, signing URLs, or signing tokens.
    base.followup = {
      documentKind,
      documentCode,
      documentTitle: documentTitle || clampSingleLine(envelope.title, TITLE_MAX),
      envelopeStatus: envelope.status,
      daysWaiting,
      pendingSignerCount,
      signedCount,
      totalSigners,
      expiresOn,
    };
    return base;
  },
});

export const projectEsignHandoffDraftQueries = [projectEsignHandoffVyDraftSource] as const;
