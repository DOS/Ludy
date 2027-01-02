// SPDX-License-Identifier: AGPL-3.0-only
// Email multi-step drip automation sequences (#8770, email plan v1.x):
// - Sequence CRUD + R2 human approval on current full content hash before activation
// - Editing any step resets approval and moves the sequence back to draft
// - Auto-enrollment when a contact subscribes to a topic (idempotent via partial unique index)
// - Worker dispatch re-verifying live topic consent, suppression, org marketing guard, 3-in-24h cap, and stop_on_reply
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  batchCreateMailMessages,
  countMonthlyBillableOutboundEmails,
  kernelManifest,
  mailAddressHash,
  mailAddressHashes,
} from '@ludy/kernel';
import {
  EMAIL_MAX_24H_MARKETING_PER_ADDRESS,
  lintEmailCampaignContent,
  normalizeEmailSequenceTriggerConfig,
  tableWrite,
  zEmailBlocks,
  zEmailSequenceCreateCall,
  zEmailSequenceCrmTriggerInput,
  zEmailSequenceDecideCall,
  zEmailSequenceEnrollCall,
  zEmailSequenceEnrollFromLandingPageInput,
  zEmailSequenceFunnelInput,
  zEmailSequenceGetInput,
  zEmailSequenceListInput,
  zEmailSequenceRefCall,
  zEmailSequenceStopEnrollmentCall,
  zEmailSequenceTriggerConfig,
  zEmailSequenceUpdateCall,
  zId,
  type EmailBlock,
  type EmailSequenceCrmTriggerResult,
  type EmailSequenceDetail,
  type EmailSequenceEnrollResult,
  type EmailSequenceEnrollmentCounts,
  type EmailSequenceEnrollmentStatus,
  type EmailSequenceEnrollmentView,
  type EmailSequenceFunnel,
  type EmailSequenceList,
  type EmailSequenceStatus,
  type EmailSequenceStepInput,
  type EmailSequenceStepView,
  type EmailSequenceSummary,
  type EmailSequenceTriggerConfig,
  type EmailSequenceTriggerKind,
  type EmailTemplateLocale,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';
import {
  BULK_CAP_DEFER_LIMIT,
  capDeferBaseWakeAt,
  computeCapDeferWakeAt,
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
  computeSequenceFunnel,
  defaultLegalAddressForPack,
  normalizeAndValidateUtmConfig,
  normalizeCampaignSubject,
  renderEmailTemplate,
  resolveEmailDefaultPublicUrl,
  resolveSequenceUtmParams,
  sampleMergeFields,
  slugifyUtmParam,
  utmHashSegment,
  type MarketingFooterContext,
  type SequenceFunnelStepDeliveryMetrics,
} from './domain/index.ts';
import { appendConsentAndSyncSubscription } from './consent.ts';
import { emailManifest } from './manifest.ts';
import { readOrgEmailLocale } from './org-locale.ts';
import { deploymentPublicUrl } from './settings.ts';

const ALL_ROLES = ['owner', 'admin', 'member', 'viewer'] as const;
const MEMBERS = ['owner', 'admin', 'member'] as const;
const ADMINS = ['owner', 'admin'] as const;

const ENROLLMENT_LIST_LIMIT = 100;
const SEQUENCE_FUNNEL_MAX_ENROLLMENTS = 5000;
const STOPPED_ENROLLMENT_STATUSES: readonly EmailSequenceEnrollmentStatus[] = [
  'stopped_unsubscribed',
  'stopped_replied',
  'stopped_suppressed',
  'stopped_manual',
];
const DEFER_DOMAIN_MS = 15 * 60_000;
const DEFER_FREQ_CAP_MS = 60 * 60_000;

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

function parseBlocks(raw: unknown): EmailBlock[] {
  const parsed = zEmailBlocks.safeParse(raw);
  return parsed.success ? parsed.data : [];
}

function parseTriggerConfig(raw: unknown): EmailSequenceTriggerConfig | null {
  if (raw === null || raw === undefined) return null;
  const parsed = zEmailSequenceTriggerConfig.safeParse(raw);
  if (!parsed.success) return null;
  if (parsed.data.tag === undefined && parsed.data.stageId === undefined) return null;
  return parsed.data;
}

function requireValidTriggerConfig(
  triggerKind: EmailSequenceTriggerKind,
  raw: EmailSequenceTriggerConfig | null | undefined,
): EmailSequenceTriggerConfig | null {
  const res = normalizeEmailSequenceTriggerConfig(triggerKind, raw);
  if (!res.ok) {
    throw new DomainError('SEQUENCE_TRIGGER_CONFIG_INVALID', 422, res.message);
  }
  return res.value;
}

function sameTriggerConfig(a: EmailSequenceTriggerConfig | null, b: EmailSequenceTriggerConfig | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return (a.tag ?? null) === (b.tag ?? null) && (a.stageId ?? null) === (b.stageId ?? null);
}

async function assertTriggerStageValid(
  ctx: Pick<CommandContext, 'installed' | 'appEnabled' | 'query'>,
  triggerKind: EmailSequenceTriggerKind,
  triggerConfig: EmailSequenceTriggerConfig | null,
): Promise<void> {
  if ((triggerKind !== 'deal_won' && triggerKind !== 'deal_lost') || !triggerConfig?.stageId) return;
  if (!ctx.installed('crm')) return;
  if (ctx.appEnabled && !(await ctx.appEnabled('crm'))) return;
  const stageRes = await ctx.query<Array<{ id: string; kind: string }>>('crm.stage.list', {});
  if (stageRes.status !== 'ok') return;
  const expectedKind = triggerKind === 'deal_won' ? 'won' : 'lost';
  const found = stageRes.value.find((s) => s.id.toLowerCase() === triggerConfig.stageId!.toLowerCase());
  if (!found || found.kind !== expectedKind) {
    throw new DomainError(
      'SEQUENCE_TRIGGER_STAGE_INVALID',
      422,
      expectedKind === 'won'
        ? 'Giai đoạn cơ hội được chọn không tồn tại hoặc không phải giai đoạn thắng'
        : 'Giai đoạn cơ hội được chọn không tồn tại hoặc không phải giai đoạn thua',
    );
  }
}

export function computeSequenceStepContentHash(step: {
  stepOrder: number;
  delayHours: number;
  locale: EmailTemplateLocale;
  subject: string;
  preheader: string | null;
  blocks: EmailBlock[];
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        stepOrder: step.stepOrder,
        delayHours: step.delayHours,
        locale: step.locale,
        subject: step.subject,
        preheader: step.preheader ?? '',
        blocks: step.blocks,
      }),
    )
    .digest('hex');
}

export function computeSequenceContentHash(input: {
  name?: string | null;
  topicId: string;
  triggerKind: EmailSequenceTriggerKind;
  triggerConfig?: EmailSequenceTriggerConfig | null;
  stopOnReply: boolean;
  stopOnUnsubscribe: boolean;
  utmEnabled?: boolean;
  utmSource?: string | null;
  utmMedium?: string | null;
  utmCampaign?: string | null;
  utmContent?: string | null;
  steps: ReadonlyArray<{
    stepOrder: number;
    delayHours: number;
    locale: EmailTemplateLocale;
    subject: string;
    preheader: string | null;
    blocks: EmailBlock[];
    contentHash: string;
  }>;
}): string {
  const ordered = [...input.steps]
    .sort((a, b) => a.stepOrder - b.stepOrder)
    .map((s) => ({
      stepOrder: s.stepOrder,
      delayHours: s.delayHours,
      locale: s.locale,
      subject: s.subject,
      preheader: s.preheader ?? '',
      blocks: s.blocks,
      contentHash: s.contentHash,
    }));
  const normalizedTriggerConfig =
    input.triggerConfig && (input.triggerConfig.tag !== undefined || input.triggerConfig.stageId !== undefined)
      ? {
          ...(input.triggerConfig.tag !== undefined ? { tag: input.triggerConfig.tag } : {}),
          ...(input.triggerConfig.stageId !== undefined ? { stageId: input.triggerConfig.stageId } : {}),
        }
      : null;
  const basePayload = {
    topicId: input.topicId,
    triggerKind: input.triggerKind,
    ...(normalizedTriggerConfig !== null ? { triggerConfig: normalizedTriggerConfig } : {}),
    stopOnReply: input.stopOnReply,
    stopOnUnsubscribe: input.stopOnUnsubscribe,
    steps: ordered,
  };
  const utmSegment = utmHashSegment(input, input.name, 'sequence');
  const payload = utmSegment ? { ...basePayload, ...utmSegment } : basePayload;
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function requireValidSequenceUtmConfig(input: {
  utmEnabled?: boolean | undefined;
  utmSource?: string | null | undefined;
  utmMedium?: string | null | undefined;
  utmCampaign?: string | null | undefined;
  utmContent?: string | null | undefined;
}) {
  const res = normalizeAndValidateUtmConfig(input);
  if (!res.ok) {
    throw new DomainError(
      'VALIDATION',
      422,
      `Tham số ${res.field} chỉ chấp nhận chữ cái ASCII, chữ số, dấu gạch ngang, gạch dưới hoặc dấu chấm (tối đa 120 ký tự)`,
    );
  }
  return res.value;
}

function normalizeAndValidateSteps(stepsInput: readonly EmailSequenceStepInput[]): Array<{
  stepOrder: number;
  delayHours: number;
  locale: EmailTemplateLocale;
  subject: string;
  preheader: string | null;
  blocks: EmailBlock[];
  contentHash: string;
}> {
  const sorted = [...stepsInput].sort((a, b) => a.stepOrder - b.stepOrder);
  const seen = new Set<number>();
  for (let i = 0; i < sorted.length; i += 1) {
    const step = sorted[i]!;
    if (seen.has(step.stepOrder)) {
      throw new DomainError('SEQUENCE_DUPLICATE_STEP', 422, 'Thứ tự bước trong chuỗi email không được trùng nhau');
    }
    if (step.stepOrder !== i + 1) {
      throw new DomainError('SEQUENCE_STEP_ORDER_INVALID', 422, 'Các bước trong chuỗi email phải đánh số liên tiếp từ 1');
    }
    seen.add(step.stepOrder);
  }
  return sorted.map((s) => {
    const preheader = s.preheader && s.preheader.trim().length > 0 ? s.preheader.trim() : null;
    const locale: EmailTemplateLocale = s.locale === 'en' ? 'en' : 'vi';
    const contentHash = computeSequenceStepContentHash({
      stepOrder: s.stepOrder,
      delayHours: s.delayHours,
      locale,
      subject: s.subject.trim(),
      preheader,
      blocks: s.blocks,
    });
    return {
      stepOrder: s.stepOrder,
      delayHours: s.delayHours,
      locale,
      subject: s.subject.trim(),
      preheader,
      blocks: s.blocks,
      contentHash,
    };
  });
}

function emptyCounts(): EmailSequenceEnrollmentCounts {
  return {
    active: 0,
    completed: 0,
    stoppedUnsubscribed: 0,
    stoppedReplied: 0,
    stoppedSuppressed: 0,
    stoppedManual: 0,
    paused: 0,
    total: 0,
  };
}

function bumpCount(counts: EmailSequenceEnrollmentCounts, status: EmailSequenceEnrollmentStatus, n: number): void {
  counts.total += n;
  switch (status) {
    case 'active':
      counts.active += n;
      break;
    case 'completed':
      counts.completed += n;
      break;
    case 'stopped_unsubscribed':
      counts.stoppedUnsubscribed += n;
      break;
    case 'stopped_replied':
      counts.stoppedReplied += n;
      break;
    case 'stopped_suppressed':
      counts.stoppedSuppressed += n;
      break;
    case 'stopped_manual':
      counts.stoppedManual += n;
      break;
    case 'paused':
      counts.paused += n;
      break;
  }
}

async function readQcLabelEnabled(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<boolean> {
  const setting = await readMarketingSetting(ctx);
  return setting.qcLabelEnabled;
}

async function ensureActiveTopic(ctx: Pick<QueryContext, 'trx' | 'orgId'>, topicId: string): Promise<{ id: string; name: string }> {
  const topic = await ctx.trx
    .selectFrom('ludy_email.topic')
    .select(['id', 'name', 'archived_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', topicId)
    .executeTakeFirst();
  if (!topic || topic.archived_at !== null) {
    throw new DomainError('TOPIC_NOT_FOUND', 404, 'Không tìm thấy chủ đề đăng ký hoặc chủ đề đã lưu trữ');
  }
  return { id: topic.id, name: topic.name };
}

function assertStepsLintClean(
  steps: ReadonlyArray<{ stepOrder: number; subject: string; preheader: string | null; blocks: EmailBlock[] }>,
  qcLabelEnabled: boolean,
): void {
  if (steps.length === 0) {
    throw new DomainError('SEQUENCE_EMPTY_STEPS', 422, 'Chuỗi email cần ít nhất 1 bước trước khi gửi duyệt');
  }
  for (const step of steps) {
    const issues = lintEmailCampaignContent({
      subject: normalizeCampaignSubject(step.subject, qcLabelEnabled),
      preheader: step.preheader ?? '',
      blocks: step.blocks,
      qcLabelEnabled,
    });
    const blocking = issues.find((i) => i.severity === 'error');
    if (blocking) {
      throw new DomainError('SEQUENCE_LINT_ERROR', 422, `Bước ${step.stepOrder}: ${blocking.detail}`);
    }
  }
}

interface SequenceHeaderRow {
  id: string;
  name: string;
  topic_id: string;
  topic_name: string;
  trigger_kind: EmailSequenceTriggerKind;
  trigger_config: unknown;
  status: EmailSequenceStatus;
  stop_on_reply: boolean;
  stop_on_unsubscribe: boolean;
  utm_enabled: boolean;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_content: string | null;
  approved_content_hash: string | null;
  approved_by: string | null;
  approved_at: Date | null;
  ai_drafted: boolean;
  created_by: string | null;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date;
}

function mapStepRow(row: {
  id: string;
  step_order: number;
  delay_hours: number;
  locale: EmailTemplateLocale;
  subject: string;
  preheader: string | null;
  blocks: unknown;
  content_hash: string;
  created_at: Date;
  updated_at: Date;
}): EmailSequenceStepView {
  return {
    id: row.id,
    stepOrder: row.step_order,
    delayHours: row.delay_hours,
    locale: row.locale,
    subject: row.subject,
    preheader: row.preheader,
    blocks: parseBlocks(row.blocks),
    contentHash: row.content_hash,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

async function loadSequenceDetail(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  sequenceId: string,
): Promise<EmailSequenceDetail | null> {
  const row = (await ctx.trx
    .selectFrom('ludy_email.sequence as s')
    .innerJoin('ludy_email.topic as tp', (j) => j.onRef('tp.org_id', '=', 's.org_id').onRef('tp.id', '=', 's.topic_id'))
    .select([
      's.id',
      's.name',
      's.topic_id',
      'tp.name as topic_name',
      's.trigger_kind',
      's.trigger_config',
      's.status',
      's.stop_on_reply',
      's.stop_on_unsubscribe',
      's.utm_enabled',
      's.utm_source',
      's.utm_medium',
      's.utm_campaign',
      's.utm_content',
      's.approved_content_hash',
      's.approved_by',
      's.approved_at',
      's.ai_drafted',
      's.created_by',
      's.updated_by',
      's.created_at',
      's.updated_at',
    ])
    .where('s.org_id', '=', ctx.orgId)
    .where('s.id', '=', sequenceId)
    .executeTakeFirst()) as SequenceHeaderRow | undefined;

  if (!row) return null;

  const stepRows = await ctx.trx
    .selectFrom('ludy_email.sequence_step')
    .select([
      'id',
      'step_order',
      'delay_hours',
      'locale',
      'subject',
      'preheader',
      'blocks',
      'content_hash',
      'created_at',
      'updated_at',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('sequence_id', '=', sequenceId)
    .orderBy('step_order', 'asc')
    .execute();

  const steps = stepRows.map(mapStepRow);
  const triggerConfig = parseTriggerConfig(row.trigger_config);
  const currentContentHash = computeSequenceContentHash({
    name: row.name,
    topicId: row.topic_id,
    triggerKind: row.trigger_kind,
    triggerConfig,
    stopOnReply: row.stop_on_reply,
    stopOnUnsubscribe: row.stop_on_unsubscribe,
    utmEnabled: row.utm_enabled,
    utmSource: row.utm_source,
    utmMedium: row.utm_medium,
    utmCampaign: row.utm_campaign,
    utmContent: row.utm_content,
    steps,
  });

  const { rows: statusAgg } = await sql<{ status: EmailSequenceEnrollmentStatus; cnt: string }>`
    SELECT status, pg_catalog.count(*)::text AS cnt
      FROM ludy_email.sequence_enrollment
     WHERE org_id = ${ctx.orgId}::uuid AND sequence_id = ${sequenceId}::uuid
     GROUP BY status`.execute(ctx.trx);

  const counts = emptyCounts();
  for (const agg of statusAgg) {
    bumpCount(counts, agg.status, Number(agg.cnt));
  }

  const { rows: stepAgg } = await sql<{ current_step: number; cnt: string }>`
    SELECT current_step, pg_catalog.count(*)::text AS cnt
      FROM ludy_email.sequence_enrollment
     WHERE org_id = ${ctx.orgId}::uuid AND sequence_id = ${sequenceId}::uuid AND current_step > 0
     GROUP BY current_step`.execute(ctx.trx);
  const stepMap = new Map<number, number>();
  for (const s of stepAgg) stepMap.set(Number(s.current_step), Number(s.cnt));
  const stepCounts = steps.map((s) => ({ stepOrder: s.stepOrder, count: stepMap.get(s.stepOrder) ?? 0 }));

  const enrollRows = await ctx.trx
    .selectFrom('ludy_email.sequence_enrollment as e')
    .leftJoin('ludy_kernel.contact_point as cp', (j) =>
      j.onRef('cp.org_id', '=', 'e.org_id').onRef('cp.id', '=', 'e.contact_point_id'),
    )
    .leftJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'cp.org_id').onRef('p.id', '=', 'cp.party_id'))
    .select([
      'e.id',
      'e.sequence_id',
      'e.contact_point_id',
      'cp.value_norm as contact_email',
      'p.name as contact_name',
      'e.status',
      'e.current_step',
      'e.next_send_at',
      'e.enrolled_at',
      'e.completed_at',
      'e.stopped_at',
    ])
    .where('e.org_id', '=', ctx.orgId)
    .where('e.sequence_id', '=', sequenceId)
    .orderBy('e.enrolled_at', 'desc')
    .orderBy('e.id', 'desc')
    .limit(ENROLLMENT_LIST_LIMIT)
    .execute();

  const enrollments: EmailSequenceEnrollmentView[] = enrollRows.map((e) => ({
    id: e.id,
    sequenceId: e.sequence_id,
    contactPointId: e.contact_point_id,
    contactEmail: e.contact_email ?? null,
    contactName: e.contact_name ?? null,
    status: e.status,
    currentStep: e.current_step,
    nextSendAt: e.next_send_at ? e.next_send_at.toISOString() : null,
    enrolledAt: e.enrolled_at.toISOString(),
    completedAt: e.completed_at ? e.completed_at.toISOString() : null,
    stoppedAt: e.stopped_at ? e.stopped_at.toISOString() : null,
  }));

  return {
    id: row.id,
    name: row.name,
    topicId: row.topic_id,
    topicName: row.topic_name,
    triggerKind: row.trigger_kind,
    triggerConfig,
    status: row.status,
    stopOnReply: row.stop_on_reply,
    stopOnUnsubscribe: row.stop_on_unsubscribe,
    utmEnabled: row.utm_enabled,
    utmSource: row.utm_source,
    utmMedium: row.utm_medium,
    utmCampaign: row.utm_campaign,
    utmContent: row.utm_content,
    currentContentHash,
    approvedContentHash: row.approved_content_hash,
    approvedBy: row.approved_by,
    approvedAt: row.approved_at ? row.approved_at.toISOString() : null,
    aiDrafted: row.ai_drafted,
    stepCount: steps.length,
    counts,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    steps,
    enrollments,
    stepCounts,
  };
}

// ---------------------------------------------------------------------------
// Queries: email.sequence.list, email.sequence.get, email.sequence.render_context
// ---------------------------------------------------------------------------
export const emailSequenceList = defineQuery({
  name: 'email.sequence.list',
  input: zEmailSequenceListInput,
  access: ALL_ROLES,
  handler: async (ctx, input): Promise<EmailSequenceList> => {
    let q = ctx.trx
      .selectFrom('ludy_email.sequence as s')
      .innerJoin('ludy_email.topic as tp', (j) => j.onRef('tp.org_id', '=', 's.org_id').onRef('tp.id', '=', 's.topic_id'))
      .select([
        's.id',
        's.name',
        's.topic_id',
        'tp.name as topic_name',
        's.trigger_kind',
        's.trigger_config',
        's.status',
        's.stop_on_reply',
        's.stop_on_unsubscribe',
        's.utm_enabled',
        's.utm_source',
        's.utm_medium',
        's.utm_campaign',
        's.utm_content',
        's.approved_content_hash',
        's.approved_by',
        's.approved_at',
        's.ai_drafted',
        's.created_by',
        's.updated_by',
        's.created_at',
        's.updated_at',
      ])
      .where('s.org_id', '=', ctx.orgId);

    if (input.status) q = q.where('s.status', '=', input.status);
    if (input.topicId) q = q.where('s.topic_id', '=', input.topicId);
    if (input.triggerKind) q = q.where('s.trigger_kind', '=', input.triggerKind);

    const rows = (await q.orderBy('s.updated_at', 'desc').orderBy('s.id', 'desc').limit(100).execute()) as SequenceHeaderRow[];
    if (rows.length === 0) return { sequences: [] };

    const seqIds = rows.map((r) => r.id);
    const stepRows = await ctx.trx
      .selectFrom('ludy_email.sequence_step')
      .select([
        'id',
        'sequence_id',
        'step_order',
        'delay_hours',
        'locale',
        'subject',
        'preheader',
        'blocks',
        'content_hash',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('sequence_id', 'in', seqIds)
      .orderBy('step_order', 'asc')
      .execute();

    const stepsBySeq = new Map<string, EmailSequenceStepView[]>();
    for (const sr of stepRows) {
      const list = stepsBySeq.get(sr.sequence_id) ?? [];
      list.push(mapStepRow(sr));
      stepsBySeq.set(sr.sequence_id, list);
    }

    const { rows: aggRows } = await sql<{
      sequence_id: string;
      status: EmailSequenceEnrollmentStatus;
      cnt: string;
    }>`
      SELECT sequence_id, status, pg_catalog.count(*)::text AS cnt
        FROM ludy_email.sequence_enrollment
       WHERE org_id = ${ctx.orgId}::uuid AND sequence_id = ANY(${seqIds}::uuid[])
       GROUP BY sequence_id, status`.execute(ctx.trx);

    const countsBySeq = new Map<string, EmailSequenceEnrollmentCounts>();
    for (const a of aggRows) {
      const c = countsBySeq.get(a.sequence_id) ?? emptyCounts();
      bumpCount(c, a.status, Number(a.cnt));
      countsBySeq.set(a.sequence_id, c);
    }

    const sequences: EmailSequenceSummary[] = rows.map((row) => {
      const steps = stepsBySeq.get(row.id) ?? [];
      const triggerConfig = parseTriggerConfig(row.trigger_config);
      const currentContentHash = computeSequenceContentHash({
        name: row.name,
        topicId: row.topic_id,
        triggerKind: row.trigger_kind,
        triggerConfig,
        stopOnReply: row.stop_on_reply,
        stopOnUnsubscribe: row.stop_on_unsubscribe,
        utmEnabled: row.utm_enabled,
        utmSource: row.utm_source,
        utmMedium: row.utm_medium,
        utmCampaign: row.utm_campaign,
        utmContent: row.utm_content,
        steps,
      });
      return {
        id: row.id,
        name: row.name,
        topicId: row.topic_id,
        topicName: row.topic_name,
        triggerKind: row.trigger_kind,
        triggerConfig,
        status: row.status,
        stopOnReply: row.stop_on_reply,
        stopOnUnsubscribe: row.stop_on_unsubscribe,
        utmEnabled: row.utm_enabled,
        utmSource: row.utm_source,
        utmMedium: row.utm_medium,
        utmCampaign: row.utm_campaign,
        utmContent: row.utm_content,
        currentContentHash,
        approvedContentHash: row.approved_content_hash,
        approvedBy: row.approved_by,
        approvedAt: row.approved_at ? row.approved_at.toISOString() : null,
        aiDrafted: row.ai_drafted,
        stepCount: steps.length,
        counts: countsBySeq.get(row.id) ?? emptyCounts(),
        createdBy: row.created_by,
        updatedBy: row.updated_by,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
      };
    });

    return { sequences };
  },
});

export const emailSequenceGet = defineQuery({
  name: 'email.sequence.get',
  input: zEmailSequenceGetInput,
  access: ALL_ROLES,
  handler: async (ctx, input): Promise<EmailSequenceDetail> => {
    const detail = await loadSequenceDetail(ctx, input.id);
    if (!detail) throw new DomainError('SEQUENCE_NOT_FOUND', 404, 'Không tìm thấy chuỗi email tự động này');
    return detail;
  },
});

// ---------------------------------------------------------------------------
// Commands: create, update, submit, decide, pause, resume, stop_enrollment
// ---------------------------------------------------------------------------
export const emailSequenceCreate = defineCommand({
  name: 'email.sequence.create',
  input: zEmailSequenceCreateCall.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'sequence', [
      'name',
      'topic_id',
      'trigger_kind',
      'trigger_config',
      'status',
      'stop_on_reply',
      'stop_on_unsubscribe',
      'utm_enabled',
      'utm_source',
      'utm_medium',
      'utm_campaign',
      'utm_content',
      'ai_drafted',
      'created_by',
      'updated_by',
    ]),
    tableWrite(emailManifest.tables, 'ludy_email', 'sequence_step', [
      'sequence_id',
      'step_order',
      'delay_hours',
      'locale',
      'subject',
      'preheader',
      'blocks',
      'content_hash',
    ]),
  ],
  handler: async (ctx, input): Promise<EmailSequenceDetail> => {
    if (!isHumanUser(ctx)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên là con người mới tạo được chuỗi email');
    }
    await ensureActiveTopic(ctx, input.topicId);
    const triggerConfig = requireValidTriggerConfig(input.triggerKind, input.triggerConfig);
    await assertTriggerStageValid(ctx, input.triggerKind, triggerConfig);
    const steps = normalizeAndValidateSteps(input.steps);
    const utm = requireValidSequenceUtmConfig(input);
    const actorUserId = ctx.actor.userId;

    const inserted = await ctx.trx
      .insertInto('ludy_email.sequence')
      .values({
        org_id: ctx.orgId,
        name: input.name.trim(),
        topic_id: input.topicId,
        trigger_kind: input.triggerKind,
        trigger_config: triggerConfig ? JSON.stringify(triggerConfig) : null,
        status: 'draft',
        stop_on_reply: input.stopOnReply,
        stop_on_unsubscribe: input.stopOnUnsubscribe,
        utm_enabled: utm.utmEnabled,
        utm_source: utm.utmSource,
        utm_medium: utm.utmMedium,
        utm_campaign: utm.utmCampaign,
        utm_content: utm.utmContent,
        approved_content_hash: null,
        approved_by: null,
        approved_at: null,
        ai_drafted: Boolean(input.aiDrafted),
        created_by: actorUserId,
        updated_by: actorUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    await ctx.trx
      .insertInto('ludy_email.sequence_step')
      .values(
        steps.map((s) => ({
          org_id: ctx.orgId,
          sequence_id: inserted.id,
          step_order: s.stepOrder,
          delay_hours: s.delayHours,
          locale: s.locale,
          subject: s.subject,
          preheader: s.preheader,
          blocks: JSON.stringify(s.blocks),
          content_hash: s.contentHash,
          created_at: ctx.now,
          updated_at: ctx.now,
        })),
      )
      .execute();

    ctx.audit({ sequenceId: inserted.id, topicId: input.topicId, triggerKind: input.triggerKind, stepCount: steps.length, aiDrafted: Boolean(input.aiDrafted) });
    const detail = await loadSequenceDetail(ctx, inserted.id);
    if (!detail) throw new Error(`Missing created email sequence ${inserted.id}`);
    return detail;
  },
});

export const emailSequenceUpdate = defineCommand({
  name: 'email.sequence.update',
  input: zEmailSequenceUpdateCall.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'sequence', [
      'name',
      'topic_id',
      'trigger_kind',
      'trigger_config',
      'status',
      'stop_on_reply',
      'stop_on_unsubscribe',
      'utm_enabled',
      'utm_source',
      'utm_medium',
      'utm_campaign',
      'utm_content',
      'approved_content_hash',
      'approved_by',
      'approved_at',
      'ai_drafted',
      'updated_by',
      'updated_at',
    ]),
    tableWrite(emailManifest.tables, 'ludy_email', 'sequence_step', [
      'sequence_id',
      'step_order',
      'delay_hours',
      'locale',
      'subject',
      'preheader',
      'blocks',
      'content_hash',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'email.sequence', id: input.id }),
  handler: async (ctx, input): Promise<EmailSequenceDetail> => {
    if (!isHumanUser(ctx)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên là con người mới chỉnh sửa được chuỗi email');
    }
    const existing = await ctx.trx
      .selectFrom('ludy_email.sequence')
      .select([
        'id',
        'name',
        'topic_id',
        'trigger_kind',
        'trigger_config',
        'status',
        'stop_on_reply',
        'stop_on_unsubscribe',
        'utm_enabled',
        'utm_source',
        'utm_medium',
        'utm_campaign',
        'utm_content',
        'approved_content_hash',
        'ai_drafted',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('SEQUENCE_NOT_FOUND', 404, 'Không tìm thấy chuỗi email tự động này');
    if (existing.status === 'archived') {
      throw new DomainError('SEQUENCE_ARCHIVED', 409, 'Không thể chỉnh sửa chuỗi email đã lưu trữ');
    }

    const nextTopicId = input.topicId ?? existing.topic_id;
    if (input.topicId && input.topicId !== existing.topic_id) {
      await ensureActiveTopic(ctx, input.topicId);
    }

    const existingTriggerConfig = parseTriggerConfig(existing.trigger_config);
    const nextTriggerKind: EmailSequenceTriggerKind = input.triggerKind ?? existing.trigger_kind;
    const rawNextTriggerConfig =
      input.triggerConfig !== undefined
        ? input.triggerConfig
        : input.triggerKind !== undefined && input.triggerKind !== existing.trigger_kind
          ? null
          : existingTriggerConfig;
    const nextTriggerConfig = requireValidTriggerConfig(nextTriggerKind, rawNextTriggerConfig);
    await assertTriggerStageValid(ctx, nextTriggerKind, nextTriggerConfig);
    const triggerChanged =
      nextTriggerKind !== existing.trigger_kind || !sameTriggerConfig(nextTriggerConfig, existingTriggerConfig);

    const nextName = input.name !== undefined ? input.name.trim() : existing.name;
    const utm = requireValidSequenceUtmConfig({
      utmEnabled: input.utmEnabled !== undefined ? input.utmEnabled : existing.utm_enabled,
      utmSource: input.utmSource !== undefined ? input.utmSource : existing.utm_source,
      utmMedium: input.utmMedium !== undefined ? input.utmMedium : existing.utm_medium,
      utmCampaign: input.utmCampaign !== undefined ? input.utmCampaign : existing.utm_campaign,
      utmContent: input.utmContent !== undefined ? input.utmContent : existing.utm_content,
    });
    const utmChanged =
      utm.utmEnabled !== existing.utm_enabled ||
      utm.utmSource !== existing.utm_source ||
      utm.utmMedium !== existing.utm_medium ||
      utm.utmCampaign !== existing.utm_campaign ||
      utm.utmContent !== existing.utm_content ||
      (existing.utm_enabled && existing.utm_campaign === null && nextName !== existing.name) ||
      (utm.utmEnabled &&
        utm.utmCampaign === null &&
        slugifyUtmParam(nextName, 'sequence') !== slugifyUtmParam(existing.name, 'sequence'));

    const normalizedSteps = input.steps ? normalizeAndValidateSteps(input.steps) : null;
    const behaviorOrStepsChanged =
      normalizedSteps !== null ||
      nextTopicId !== existing.topic_id ||
      triggerChanged ||
      (input.stopOnReply !== undefined && input.stopOnReply !== existing.stop_on_reply) ||
      (input.stopOnUnsubscribe !== undefined && input.stopOnUnsubscribe !== existing.stop_on_unsubscribe) ||
      utmChanged;

    const resetApproval = behaviorOrStepsChanged && (existing.status !== 'draft' || existing.approved_content_hash !== null);
    if ((existing.status === 'active' || existing.status === 'paused') && ctx.role !== 'owner' && ctx.role !== 'admin') {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ chủ doanh nghiệp hoặc quản trị viên mới chỉnh sửa chuỗi email đang chạy hoặc tạm dừng',
      );
    }

    await ctx.trx
      .updateTable('ludy_email.sequence')
      .set({
        name: nextName,
        topic_id: nextTopicId,
        trigger_kind: nextTriggerKind,
        trigger_config: nextTriggerConfig ? JSON.stringify(nextTriggerConfig) : null,
        stop_on_reply: input.stopOnReply ?? existing.stop_on_reply,
        stop_on_unsubscribe: input.stopOnUnsubscribe ?? existing.stop_on_unsubscribe,
        utm_enabled: utm.utmEnabled,
        utm_source: utm.utmSource,
        utm_medium: utm.utmMedium,
        utm_campaign: utm.utmCampaign,
        utm_content: utm.utmContent,
        ai_drafted: input.aiDrafted !== undefined ? input.aiDrafted : existing.ai_drafted,
        ...(resetApproval
          ? {
              status: 'draft',
              approved_content_hash: null,
              approved_by: null,
              approved_at: null,
            }
          : {}),
        updated_by: ctx.actor.userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    if (normalizedSteps !== null) {
      await ctx.trx
        .deleteFrom('ludy_email.sequence_step')
        .where('org_id', '=', ctx.orgId)
        .where('sequence_id', '=', existing.id)
        .execute();

      await ctx.trx
        .insertInto('ludy_email.sequence_step')
        .values(
          normalizedSteps.map((s) => ({
            org_id: ctx.orgId,
            sequence_id: existing.id,
            step_order: s.stepOrder,
            delay_hours: s.delayHours,
            locale: s.locale,
            subject: s.subject,
            preheader: s.preheader,
            blocks: JSON.stringify(s.blocks),
            content_hash: s.contentHash,
            created_at: ctx.now,
            updated_at: ctx.now,
          })),
        )
        .execute();
    }

    ctx.audit({
      sequenceId: existing.id,
      returnedToDraft: resetApproval,
      stepsUpdated: normalizedSteps !== null,
    });
    const detail = await loadSequenceDetail(ctx, existing.id);
    if (!detail) throw new Error(`Missing updated email sequence ${existing.id}`);
    return detail;
  },
});

export const emailSequenceSubmit = defineCommand({
  name: 'email.sequence.submit',
  input: zEmailSequenceRefCall.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  writes: [tableWrite(emailManifest.tables, 'ludy_email', 'sequence', ['status', 'updated_by', 'updated_at'])],
  target: (input) => ({ type: 'email.sequence', id: input.id }),
  handler: async (ctx, input): Promise<EmailSequenceDetail> => {
    if (!isHumanUser(ctx)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên là con người mới gửi duyệt được chuỗi email');
    }
    const existing = await ctx.trx
      .selectFrom('ludy_email.sequence')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('SEQUENCE_NOT_FOUND', 404, 'Không tìm thấy chuỗi email tự động này');
    if (existing.status !== 'draft') {
      throw new DomainError('SEQUENCE_NOT_DRAFT', 409, 'Chỉ gửi duyệt được chuỗi email đang ở trạng thái nháp');
    }

    const detailBefore = await loadSequenceDetail(ctx, existing.id);
    if (!detailBefore) throw new DomainError('SEQUENCE_NOT_FOUND', 404, 'Không tìm thấy chuỗi email tự động này');
    const qcLabelEnabled = await readQcLabelEnabled(ctx);
    assertStepsLintClean(detailBefore.steps, qcLabelEnabled);

    await ctx.trx
      .updateTable('ludy_email.sequence')
      .set({
        status: 'pending_approval',
        updated_by: ctx.actor.userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({ sequenceId: existing.id, contentHash: detailBefore.currentContentHash });
    const detail = await loadSequenceDetail(ctx, existing.id);
    if (!detail) throw new Error(`Missing submitted email sequence ${existing.id}`);
    return detail;
  },
});

export const emailSequenceDecide = defineCommand({
  name: 'email.sequence.decide',
  input: zEmailSequenceDecideCall.omit({ idempotencyKey: true }),
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'sequence', [
      'status',
      'approved_content_hash',
      'approved_by',
      'approved_at',
      'updated_by',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'email.sequence', id: input.id }),
  handler: async (ctx, input): Promise<EmailSequenceDetail> => {
    if (!isHumanUser(ctx)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ doanh nghiệp hoặc quản trị viên là con người mới duyệt được chuỗi email');
    }
    const existing = await ctx.trx
      .selectFrom('ludy_email.sequence')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('SEQUENCE_NOT_FOUND', 404, 'Không tìm thấy chuỗi email tự động này');
    if (existing.status !== 'pending_approval') {
      throw new DomainError('SEQUENCE_NOT_PENDING', 409, 'Chỉ duyệt được chuỗi email đang chờ duyệt');
    }

    const detailBefore = await loadSequenceDetail(ctx, existing.id);
    if (!detailBefore) throw new DomainError('SEQUENCE_NOT_FOUND', 404, 'Không tìm thấy chuỗi email tự động này');
    if (detailBefore.currentContentHash !== input.expectedContentHash) {
      throw new DomainError('SEQUENCE_CONTENT_CHANGED', 409, 'Nội dung chuỗi email đã thay đổi, vui lòng xem lại trước khi duyệt');
    }

    if (input.decision === 'approve') {
      const qcLabelEnabled = await readQcLabelEnabled(ctx);
      assertStepsLintClean(detailBefore.steps, qcLabelEnabled);
      await ctx.trx
        .updateTable('ludy_email.sequence')
        .set({
          status: 'active',
          approved_content_hash: detailBefore.currentContentHash,
          approved_by: ctx.actor.userId,
          approved_at: ctx.now,
          updated_by: ctx.actor.userId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
    } else {
      await ctx.trx
        .updateTable('ludy_email.sequence')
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
    }

    ctx.audit({
      sequenceId: existing.id,
      decision: input.decision,
      contentHash: detailBefore.currentContentHash,
      ...(input.reason ? { hasReason: true } : {}),
    });
    const detail = await loadSequenceDetail(ctx, existing.id);
    if (!detail) throw new Error(`Missing decided email sequence ${existing.id}`);
    return detail;
  },
});

export const emailSequencePause = defineCommand({
  name: 'email.sequence.pause',
  input: zEmailSequenceRefCall.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  writes: [tableWrite(emailManifest.tables, 'ludy_email', 'sequence', ['status', 'updated_by', 'updated_at'])],
  target: (input) => ({ type: 'email.sequence', id: input.id }),
  handler: async (ctx, input): Promise<EmailSequenceDetail> => {
    if (!isHumanUser(ctx)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên là con người mới tạm dừng được chuỗi email');
    }
    const existing = await ctx.trx
      .selectFrom('ludy_email.sequence')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('SEQUENCE_NOT_FOUND', 404, 'Không tìm thấy chuỗi email tự động này');
    if (existing.status !== 'active') {
      throw new DomainError('SEQUENCE_NOT_ACTIVE', 409, 'Chỉ tạm dừng được chuỗi email đang chạy');
    }

    await ctx.trx
      .updateTable('ludy_email.sequence')
      .set({
        status: 'paused',
        updated_by: ctx.actor.userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({ sequenceId: existing.id });
    const detail = await loadSequenceDetail(ctx, existing.id);
    if (!detail) throw new Error(`Missing paused email sequence ${existing.id}`);
    return detail;
  },
});

export const emailSequenceResume = defineCommand({
  name: 'email.sequence.resume',
  input: zEmailSequenceRefCall.omit({ idempotencyKey: true }),
  risk: 'R2',
  sideEffect: 'external',
  access: ADMINS,
  writes: [tableWrite(emailManifest.tables, 'ludy_email', 'sequence', ['status', 'updated_by', 'updated_at'])],
  target: (input) => ({ type: 'email.sequence', id: input.id }),
  handler: async (ctx, input): Promise<EmailSequenceDetail> => {
    if (!isHumanUser(ctx)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ quản trị viên là con người mới bật lại được chuỗi email');
    }
    const existing = await ctx.trx
      .selectFrom('ludy_email.sequence')
      .select(['id', 'status', 'approved_content_hash'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('SEQUENCE_NOT_FOUND', 404, 'Không tìm thấy chuỗi email tự động này');
    if (existing.status !== 'paused') {
      throw new DomainError('SEQUENCE_NOT_PAUSED', 409, 'Chỉ bật lại được chuỗi email đang tạm dừng');
    }

    const detailBefore = await loadSequenceDetail(ctx, existing.id);
    if (!detailBefore) throw new DomainError('SEQUENCE_NOT_FOUND', 404, 'Không tìm thấy chuỗi email tự động này');
    if (!existing.approved_content_hash || existing.approved_content_hash !== detailBefore.currentContentHash) {
      throw new DomainError('SEQUENCE_APPROVAL_REQUIRED', 409, 'Chuỗi email cần được duyệt lại trước khi kích hoạt');
    }

    await ctx.trx
      .updateTable('ludy_email.sequence')
      .set({
        status: 'active',
        updated_by: ctx.actor.userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({ sequenceId: existing.id, contentHash: detailBefore.currentContentHash });
    const detail = await loadSequenceDetail(ctx, existing.id);
    if (!detail) throw new Error(`Missing resumed email sequence ${existing.id}`);
    return detail;
  },
});

export const emailSequenceStopEnrollment = defineCommand({
  name: 'email.sequence.stop_enrollment',
  input: zEmailSequenceStopEnrollmentCall.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'sequence_enrollment', [
      'status',
      'next_send_at',
      'stopped_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'email.sequence_enrollment', id: input.enrollmentId }),
  handler: async (ctx, input): Promise<EmailSequenceEnrollmentView> => {
    if (!isHumanUser(ctx)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên là con người mới dừng được người nhận khỏi chuỗi');
    }
    const existing = await ctx.trx
      .selectFrom('ludy_email.sequence_enrollment')
      .select(['id', 'sequence_id', 'contact_point_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.enrollmentId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('ENROLLMENT_NOT_FOUND', 404, 'Không tìm thấy lượt đăng ký chuỗi email này');

    if (existing.status === 'active' || existing.status === 'paused') {
      await ctx.trx
        .updateTable('ludy_email.sequence_enrollment')
        .set({
          status: 'stopped_manual',
          next_send_at: null,
          stopped_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
    }

    const row = await ctx.trx
      .selectFrom('ludy_email.sequence_enrollment as e')
      .leftJoin('ludy_kernel.contact_point as cp', (j) =>
        j.onRef('cp.org_id', '=', 'e.org_id').onRef('cp.id', '=', 'e.contact_point_id'),
      )
      .leftJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'cp.org_id').onRef('p.id', '=', 'cp.party_id'))
      .select([
        'e.id',
        'e.sequence_id',
        'e.contact_point_id',
        'cp.value_norm as contact_email',
        'p.name as contact_name',
        'e.status',
        'e.current_step',
        'e.next_send_at',
        'e.enrolled_at',
        'e.completed_at',
        'e.stopped_at',
      ])
      .where('e.org_id', '=', ctx.orgId)
      .where('e.id', '=', existing.id)
      .executeTakeFirstOrThrow();

    ctx.audit({ enrollmentId: existing.id, sequenceId: existing.sequence_id });
    return {
      id: row.id,
      sequenceId: row.sequence_id,
      contactPointId: row.contact_point_id,
      contactEmail: row.contact_email ?? null,
      contactName: row.contact_name ?? null,
      status: row.status,
      currentStep: row.current_step,
      nextSendAt: row.next_send_at ? row.next_send_at.toISOString() : null,
      enrolledAt: row.enrolled_at.toISOString(),
      completedAt: row.completed_at ? row.completed_at.toISOString() : null,
      stoppedAt: row.stopped_at ? row.stopped_at.toISOString() : null,
    };
  },
});

// ---------------------------------------------------------------------------
// System commands & queries for worker tick and mail rendering
// ---------------------------------------------------------------------------
export type EmailSequenceOrgCapDeferReason = EmailOrgCapDeferReason;
export type EmailSequenceDeferReason = 'domain_unverified' | 'freq_cap_24h' | EmailSequenceOrgCapDeferReason;

export interface EmailSequenceDispatchResult {
  action:
    | 'noop'
    | 'skipped_inactive'
    | 'stopped_unsubscribed'
    | 'stopped_suppressed'
    | 'stopped_replied'
    | 'deferred'
    | 'completed'
    | 'sent';
  reason?: string;
  deferReason?: EmailSequenceDeferReason;
  deferUntil?: string;
  deferredEnrollmentIds?: string[];
  mailMessageId?: string;
  stepOrder?: number;
  completed?: boolean;
}

async function contactHasInboundReplySince(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  params: { partyId: string | null; emailNorm: string; since: Date },
): Promise<boolean> {
  if (params.partyId) {
    const { rows: byParty } = await sql<{ found: number }>`
      SELECT 1 AS found
        FROM ludy_kernel.conversation c
        JOIN ludy_kernel.conversation_message cm
          ON cm.org_id = c.org_id AND cm.conversation_id = c.id
       WHERE c.org_id = ${ctx.orgId}::uuid
         AND c.party_id = ${params.partyId}::uuid
         AND cm.direction = 'in'
         AND GREATEST(cm.sent_at, cm.received_at) >= ${params.since}
       LIMIT 1`.execute(ctx.trx);
    if (byParty.length > 0) return true;
  }
  const { rows: byEmail } = await sql<{ found: number }>`
    SELECT 1 AS found
      FROM ludy_kernel.conversation_identity ci
      JOIN ludy_kernel.conversation c
        ON c.org_id = ci.org_id AND c.identity_id = ci.id
      JOIN ludy_kernel.conversation_message cm
        ON cm.org_id = c.org_id AND cm.conversation_id = c.id
     WHERE ci.org_id = ${ctx.orgId}::uuid
       AND ci.provider = 'email'
       AND pg_catalog.lower(ci.external_user_id) = ${params.emailNorm}
       AND cm.direction = 'in'
       AND GREATEST(cm.sent_at, cm.received_at) >= ${params.since}
     LIMIT 1`.execute(ctx.trx);
  return byEmail.length > 0;
}

export const emailSequenceDispatchEnrollment = defineCommand({
  name: 'email.sequence.dispatch_enrollment',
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
    tableWrite(emailManifest.tables, 'ludy_email', 'sequence_enrollment', [
      'status',
      'current_step',
      'next_send_at',
      'completed_at',
      'stopped_at',
      'updated_at',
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
  ],
  target: (input) => ({ type: 'email.sequence_enrollment', id: input.enrollmentId }),
  handler: async (ctx, input): Promise<EmailSequenceDispatchResult> => {
    const hasDeferHint = input.orgEmailDeferReason !== undefined || input.orgEmailDeferUntil !== undefined;
    let deferHint: { deferReason: EmailSequenceOrgCapDeferReason; untilMs: number } | null = null;
    if (hasDeferHint) {
      if (ctx.actor.type !== 'system' || ctx.actor.component !== 'email.sequence') {
        throw new DomainError(
          'FORBIDDEN',
          403,
          'Fast-path deferral hints are reserved for the email.sequence worker sweep',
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
      .selectFrom('ludy_email.sequence_enrollment')
      .select([
        'id',
        'sequence_id',
        'contact_point_id',
        'status',
        'current_step',
        'next_send_at',
        'enrolled_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.enrollmentId)
      .forUpdate()
      .executeTakeFirst();

    if (
      !enrollment ||
      enrollment.status !== 'active' ||
      !enrollment.next_send_at ||
      enrollment.next_send_at.getTime() > ctx.now.getTime()
    ) {
      return { action: 'noop' };
    }

    const sequence = await ctx.trx
      .selectFrom('ludy_email.sequence')
      .select([
        'id',
        'name',
        'topic_id',
        'trigger_kind',
        'trigger_config',
        'status',
        'stop_on_reply',
        'stop_on_unsubscribe',
        'utm_enabled',
        'utm_source',
        'utm_medium',
        'utm_campaign',
        'utm_content',
        'approved_content_hash',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', enrollment.sequence_id)
      .executeTakeFirst();

    if (!sequence || sequence.status !== 'active' || !sequence.approved_content_hash) {
      return { action: 'skipped_inactive' };
    }

    const stepRows = await ctx.trx
      .selectFrom('ludy_email.sequence_step')
      .select(['id', 'step_order', 'delay_hours', 'locale', 'subject', 'preheader', 'blocks', 'content_hash', 'created_at', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('sequence_id', '=', sequence.id)
      .orderBy('step_order', 'asc')
      .execute();

    const steps = stepRows.map(mapStepRow);
    const currentHash = computeSequenceContentHash({
      name: sequence.name,
      topicId: sequence.topic_id,
      triggerKind: sequence.trigger_kind,
      triggerConfig: parseTriggerConfig(sequence.trigger_config),
      stopOnReply: sequence.stop_on_reply,
      stopOnUnsubscribe: sequence.stop_on_unsubscribe,
      utmEnabled: sequence.utm_enabled,
      utmSource: sequence.utm_source,
      utmMedium: sequence.utm_medium,
      utmCampaign: sequence.utm_campaign,
      utmContent: sequence.utm_content,
      steps,
    });
    if (currentHash !== sequence.approved_content_hash) {
      return { action: 'skipped_inactive' };
    }

    const stopWith = async (status: EmailSequenceEnrollmentStatus) => {
      await ctx.trx
        .updateTable('ludy_email.sequence_enrollment')
        .set({
          status,
          next_send_at: null,
          stopped_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', enrollment.id)
        .execute();
    };

    const cp = await ctx.trx
      .selectFrom('ludy_kernel.contact_point')
      .select(['id', 'party_id', 'kind', 'value_norm', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', enrollment.contact_point_id)
      .executeTakeFirst();

    if (!cp || cp.erased_at !== null || cp.kind !== 'email' || !cp.value_norm) {
      await stopWith('stopped_suppressed');
      ctx.audit({ enrollmentId: enrollment.id, sequenceId: sequence.id, outcome: 'stopped_suppressed', stopCode: 'erased' });
      return { action: 'stopped_suppressed', reason: 'erased' };
    }

    // 1. Live topic subscription check (never send to unsubscribed contacts).
    const sub = await ctx.trx
      .selectFrom('ludy_email.subscription')
      .select('status')
      .where('org_id', '=', ctx.orgId)
      .where('contact_point_id', '=', cp.id)
      .where('topic_id', '=', sequence.topic_id)
      .executeTakeFirst();

    if (sub?.status !== 'subscribed') {
      await stopWith('stopped_unsubscribed');
      ctx.audit({ enrollmentId: enrollment.id, sequenceId: sequence.id, outcome: 'stopped_unsubscribed' });
      return { action: 'stopped_unsubscribed' };
    }

    // 2. Live mail suppression check (marketing or all; a follow-up email stop, scope `followup`, is no bar to a sequence, #12195).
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

    if (activeSup) {
      await stopWith('stopped_suppressed');
      ctx.audit({ enrollmentId: enrollment.id, sequenceId: sequence.id, outcome: 'stopped_suppressed' });
      return { action: 'stopped_suppressed' };
    }

    // 3. stop_on_reply check (inbound conversation message from this contact since enrolled_at).
    if (sequence.stop_on_reply) {
      const replied = await contactHasInboundReplySince(ctx, {
        partyId: cp.party_id,
        emailNorm: cp.value_norm,
        since: enrollment.enrolled_at,
      });
      if (replied) {
        await stopWith('stopped_replied');
        ctx.audit({ enrollmentId: enrollment.id, sequenceId: sequence.id, outcome: 'stopped_replied' });
        return { action: 'stopped_replied' };
      }
    }

    // Resolve the next step to send.
    const nextStep = steps.find((s) => s.stepOrder > enrollment.current_step);
    if (!nextStep) {
      await ctx.trx
        .updateTable('ludy_email.sequence_enrollment')
        .set({
          status: 'completed',
          next_send_at: null,
          completed_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', enrollment.id)
        .execute();
      ctx.audit({ enrollmentId: enrollment.id, sequenceId: sequence.id, outcome: 'completed' });
      return { action: 'completed' };
    }

    const bulkDeferOrgSequenceEnrollments = async (
      reason: EmailSequenceOrgCapDeferReason,
      excludeEnrollmentId: string,
    ): Promise<string[]> => {
      const { rows: siblings } = await sql<{ id: string }>`
        SELECT e.id
          FROM ludy_email.sequence_enrollment e
          JOIN ludy_email.sequence s
            ON s.org_id = e.org_id AND s.id = e.sequence_id
         WHERE e.org_id = ${ctx.orgId}::uuid
           AND e.id <> ${excludeEnrollmentId}::uuid
           AND e.status = 'active'
           AND e.next_send_at IS NOT NULL
           AND e.next_send_at <= ${ctx.now}
           AND s.status = 'active'
           AND s.approved_content_hash IS NOT NULL
         ORDER BY e.next_send_at ASC, e.id ASC
         LIMIT ${BULK_CAP_DEFER_LIMIT}
         FOR UPDATE OF e SKIP LOCKED`.execute(ctx.trx);

      if (siblings.length === 0) return [];

      const ids: string[] = [];
      const wakeAtIsos: string[] = [];
      for (const sibling of siblings) {
        ids.push(sibling.id);
        wakeAtIsos.push(computeCapDeferWakeAt(ctx.now, reason, sibling.id).toISOString());
      }

      // Multi-arg UNNEST must remain unqualified in PostgreSQL FROM clauses.
      await sql`
        UPDATE ludy_email.sequence_enrollment AS e
           SET next_send_at = v.wake_at,
               updated_at = ${ctx.now}
          FROM unnest(${ids}::uuid[], ${wakeAtIsos}::timestamptz[]) AS v(id, wake_at)
         WHERE e.org_id = ${ctx.orgId}::uuid
           AND e.id = v.id`.execute(ctx.trx);

      return ids;
    };

    // 4. Verified domain check.
    const from = await resolveOrgMarketingFrom(ctx, 'no-reply', null);
    if (!from.ok) {
      const wakeAt = new Date(ctx.now.getTime() + DEFER_DOMAIN_MS);
      await ctx.trx
        .updateTable('ludy_email.sequence_enrollment')
        .set({ next_send_at: wakeAt, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', enrollment.id)
        .execute();
      ctx.audit({ enrollmentId: enrollment.id, sequenceId: sequence.id, outcome: 'deferred', deferCode: 'domain_unverified' });
      return {
        action: 'deferred',
        reason: 'domain_unverified',
        deferReason: 'domain_unverified',
        deferUntil: wakeAt.toISOString(),
      };
    }

    // Fast-path when the same worker sweep tick already observed an org-wide cap or guard pause
    // and the deferral window has not yet rolled over. Still verify the live pause/cap state with
    // an unlocked read so mid-tick guard resumes or cap increases take effect immediately instead
    // of falsely deferring remaining enrollments (avoids locking marketing_setting FOR UPDATE or
    // re-running full 7-day bounce/complaint guard metrics).
    if (deferHint && (await isOrgEmailDeferActive(ctx, deferHint.deferReason, ctx.now))) {
      const deferReason = deferHint.deferReason;
      const baseWakeAt = capDeferBaseWakeAt(ctx.now, deferReason);
      const wakeAt = computeCapDeferWakeAt(ctx.now, deferReason, enrollment.id);
      await ctx.trx
        .updateTable('ludy_email.sequence_enrollment')
        .set({ next_send_at: wakeAt, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', enrollment.id)
        .execute();
      ctx.audit({
        enrollmentId: enrollment.id,
        sequenceId: sequence.id,
        outcome: 'deferred',
        deferCode: deferReason,
        fastPath: true,
      });
      return {
        action: 'deferred',
        reason: deferReason,
        deferReason,
        deferUntil: baseWakeAt.toISOString(),
      };
    }

    // 5. Org marketing guard (complaint/bounce pause), shared warm-up progression, & daily/monthly caps.
    const guard = await enforceMarketingGuardInTx(ctx, ctx.now);
    if (guard.paused) {
      const deferReason: EmailSequenceOrgCapDeferReason = 'guard_paused';
      const baseWakeAt = capDeferBaseWakeAt(ctx.now, deferReason);
      const wakeAt = computeCapDeferWakeAt(ctx.now, deferReason, enrollment.id);
      await ctx.trx
        .updateTable('ludy_email.sequence_enrollment')
        .set({ next_send_at: wakeAt, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', enrollment.id)
        .execute();
      const deferredEnrollmentIds = await bulkDeferOrgSequenceEnrollments(deferReason, enrollment.id);
      ctx.audit({
        enrollmentId: enrollment.id,
        sequenceId: sequence.id,
        outcome: 'deferred',
        deferCode: deferReason,
        bulkDeferredCount: deferredEnrollmentIds.length,
      });
      return {
        action: 'deferred',
        reason: deferReason,
        deferReason,
        deferUntil: baseWakeAt.toISOString(),
        deferredEnrollmentIds,
      };
    }
    const warmup = await progressWarmupIfDueInTx(ctx, ctx.now);
    const commercialSeqQuota = getContextEmailQuota(ctx);
    const commercialSeqOver =
      commercialSeqQuota && commercialSeqQuota.hard !== null
        ? (await countMonthlyBillableOutboundEmails(ctx.trx, ctx.orgId, ctx.now, { includeQueued: true })) >=
          commercialSeqQuota.hard
        : false;
    const monthlyOver =
      commercialSeqOver || guard.status.metrics.sentThisMonth >= guard.status.metrics.effectiveMonthlyCap;
    const dailyOver = guard.status.metrics.sentToday >= warmup.effectiveDailyCap;
    if (monthlyOver || dailyOver) {
      const deferReason: EmailSequenceOrgCapDeferReason = monthlyOver ? 'monthly_cap' : 'daily_cap';
      const baseWakeAt = capDeferBaseWakeAt(ctx.now, deferReason);
      const wakeAt = computeCapDeferWakeAt(ctx.now, deferReason, enrollment.id);
      await ctx.trx
        .updateTable('ludy_email.sequence_enrollment')
        .set({ next_send_at: wakeAt, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', enrollment.id)
        .execute();
      const deferredEnrollmentIds = await bulkDeferOrgSequenceEnrollments(deferReason, enrollment.id);
      ctx.audit({
        enrollmentId: enrollment.id,
        sequenceId: sequence.id,
        outcome: 'deferred',
        deferCode: deferReason,
        bulkDeferredCount: deferredEnrollmentIds.length,
      });
      return {
        action: 'deferred',
        reason: deferReason,
        deferReason,
        deferUntil: baseWakeAt.toISOString(),
        deferredEnrollmentIds,
      };
    }

    // 6. 3-in-24h marketing frequency cap per address.
    const since24h = new Date(ctx.now.getTime() - 86_400_000);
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
    if (Number(freqRows[0]?.cnt ?? '0') >= EMAIL_MAX_24H_MARKETING_PER_ADDRESS) {
      const wakeAt = new Date(ctx.now.getTime() + DEFER_FREQ_CAP_MS);
      await ctx.trx
        .updateTable('ludy_email.sequence_enrollment')
        .set({ next_send_at: wakeAt, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', enrollment.id)
        .execute();
      ctx.audit({ enrollmentId: enrollment.id, sequenceId: sequence.id, outcome: 'deferred', deferCode: 'freq_cap_24h' });
      return {
        action: 'deferred',
        reason: 'freq_cap_24h',
        deferReason: 'freq_cap_24h',
        deferUntil: wakeAt.toISOString(),
      };
    }

    const normalizedSubject = normalizeCampaignSubject(nextStep.subject, guard.status.setting.qcLabelEnabled);
    const mailRecords = await batchCreateMailMessages(ctx, [
      {
        stream: 'marketing',
        source: 'email.sequence',
        sourceId: enrollment.id,
        templateKey: 'email.sequence',
        to: cp.value_norm,
        subject: normalizedSubject,
        status: 'queued',
        payload: {
          enrollmentId: enrollment.id,
          sequenceId: sequence.id,
          stepId: nextStep.id,
          stepOrder: nextStep.stepOrder,
          contactPointId: cp.id,
          topicId: sequence.topic_id,
        },
      },
    ]);

    const mailRecord = mailRecords[0];
    if (!mailRecord || mailRecord.status !== 'queued') {
      await stopWith('stopped_suppressed');
      ctx.audit({ enrollmentId: enrollment.id, sequenceId: sequence.id, outcome: 'stopped_suppressed' });
      return { action: 'stopped_suppressed' };
    }

    const followingStep = steps.find((s) => s.stepOrder > nextStep.stepOrder);
    if (followingStep) {
      const nextSendAt = new Date(ctx.now.getTime() + followingStep.delayHours * 3_600_000);
      await ctx.trx
        .updateTable('ludy_email.sequence_enrollment')
        .set({
          current_step: nextStep.stepOrder,
          next_send_at: nextSendAt,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', enrollment.id)
        .execute();
    } else {
      await ctx.trx
        .updateTable('ludy_email.sequence_enrollment')
        .set({
          current_step: nextStep.stepOrder,
          status: 'completed',
          next_send_at: null,
          completed_at: ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', enrollment.id)
        .execute();
    }

    ctx.audit({
      enrollmentId: enrollment.id,
      sequenceId: sequence.id,
      stepOrder: nextStep.stepOrder,
      mailMessageId: mailRecord.id,
      completed: !followingStep,
    });
    return {
      action: 'sent',
      mailMessageId: mailRecord.id,
      stepOrder: nextStep.stepOrder,
      completed: !followingStep,
    };
  },
});

export const emailSequenceRenderContext = defineQuery({
  name: 'email.sequence.render_context',
  input: z.strictObject({
    sequenceId: zId,
    stepId: zId,
    contactPointId: zId,
    topicId: zId,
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

    const seq = await ctx.trx
      .selectFrom('ludy_email.sequence as s')
      .innerJoin('ludy_email.topic as tp', (j) => j.onRef('tp.org_id', '=', 's.org_id').onRef('tp.id', '=', 's.topic_id'))
      .select([
        's.id',
        's.name',
        's.status',
        's.topic_id',
        's.trigger_kind',
        's.trigger_config',
        's.stop_on_reply',
        's.stop_on_unsubscribe',
        's.utm_enabled',
        's.utm_source',
        's.utm_medium',
        's.utm_campaign',
        's.utm_content',
        's.approved_content_hash',
        'tp.name as topic_name',
        'tp.archived_at as topic_archived_at',
      ])
      .where('s.org_id', '=', ctx.orgId)
      .where('s.id', '=', input.sequenceId)
      .executeTakeFirst();

    if (
      !seq ||
      seq.status !== 'active' ||
      !seq.approved_content_hash ||
      seq.topic_archived_at !== null ||
      seq.topic_id !== input.topicId
    ) {
      return emptyFail('cancelled');
    }

    const allSteps = await ctx.trx
      .selectFrom('ludy_email.sequence_step')
      .select(['id', 'step_order', 'delay_hours', 'locale', 'subject', 'preheader', 'blocks', 'content_hash'])
      .where('org_id', '=', ctx.orgId)
      .where('sequence_id', '=', seq.id)
      .orderBy('step_order', 'asc')
      .execute();

    const step = allSteps.find((s) => s.id === input.stepId);
    if (!step) return emptyFail('cancelled');

    const currentHash = computeSequenceContentHash({
      name: seq.name,
      topicId: seq.topic_id,
      triggerKind: seq.trigger_kind,
      triggerConfig: parseTriggerConfig(seq.trigger_config),
      stopOnReply: seq.stop_on_reply,
      stopOnUnsubscribe: seq.stop_on_unsubscribe,
      utmEnabled: seq.utm_enabled,
      utmSource: seq.utm_source,
      utmMedium: seq.utm_medium,
      utmCampaign: seq.utm_campaign,
      utmContent: seq.utm_content,
      steps: allSteps.map((s) => {
        const stepBlocks = parseBlocks(s.blocks);
        const stepLocale: EmailTemplateLocale = s.locale === 'en' ? 'en' : 'vi';
        return {
          stepOrder: s.step_order,
          delayHours: s.delay_hours,
          locale: stepLocale,
          subject: s.subject,
          preheader: s.preheader,
          blocks: stepBlocks,
          contentHash: computeSequenceStepContentHash({
            stepOrder: s.step_order,
            delayHours: s.delay_hours,
            locale: stepLocale,
            subject: s.subject,
            preheader: s.preheader,
            blocks: stepBlocks,
          }),
        };
      }),
    });
    if (currentHash !== seq.approved_content_hash) return emptyFail('cancelled');

    const from = await resolveOrgMarketingFrom(ctx, 'no-reply', null);
    if (!from.ok) return emptyFail('cancelled');

    const cp = await ctx.trx
      .selectFrom('ludy_kernel.contact_point as cp')
      .leftJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'cp.org_id').onRef('p.id', '=', 'cp.party_id'))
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
      .where('topic_id', '=', seq.topic_id)
      .executeTakeFirst();
    if (sub?.status !== 'subscribed') return emptyFail('unsubscribed');

    const qcLabelEnabled = await readQcLabelEnabled(ctx);
    const subjectTemplate = normalizeCampaignSubject(step.subject, qcLabelEnabled);
    const blocks = parseBlocks(step.blocks);
    const orgLocale = await readOrgEmailLocale(ctx);
    const resolvedPublicUrl = resolveEmailDefaultPublicUrl({
      explicitPublicUrl: input.publicUrl,
      configuredPublicUrl: deploymentPublicUrl(),
      localizationPack: orgLocale.localizationPack,
    });
    const locale: EmailTemplateLocale = step.locale === 'en' ? 'en' : 'vi';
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
          ? `bạn đã đăng ký nhận "${seq.topic_name}"`
          : `you subscribed to "${seq.topic_name}"`,
      unsubscribeUrl: unsubUrl,
      preferencesUrl: unsubUrl,
    };

    const utmParams = resolveSequenceUtmParams(
      {
        name: seq.name,
        utmEnabled: seq.utm_enabled,
        utmSource: seq.utm_source,
        utmMedium: seq.utm_medium,
        utmCampaign: seq.utm_campaign,
        utmContent: seq.utm_content,
      },
      step.step_order,
    );

    const rendered = renderEmailTemplate(
      {
        kind: 'campaign',
        locale,
        subject: subjectTemplate,
        preheader: step.preheader ?? '',
        blocks,
      },
      {
        ...baseFields,
        org_name: from.orgName || input.brandName,
        brand_name: input.brandName,
        recipient_name: cp.party_name ?? '',
        recipient_email: cp.value_norm,
        topic_name: seq.topic_name,
        unsubscribe_url: unsubUrl,
        preferences_url: unsubUrl,
      },
      footer,
      { utm: utmParams },
    );

    return {
      sendable: true,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      fromName: from.name || input.brandName,
      fromAddress: from.address,
      replyTo: from.replyTo,
      listId: `<${seq.topic_id}.${from.domain}>`,
      feedbackId: `${seq.id}:${ctx.orgId}:sequence-step-${step.step_order}:ludy`,
      senderDomainId: from.senderDomainId,
      dkimSelector: from.dkimSelector,
      clickTrackingEnabled: false,
      clickLinks: [],
    };
  },
});

export const emailSequenceFunnel = defineQuery({
  name: 'email.sequence.funnel',
  input: zEmailSequenceFunnelInput,
  access: ALL_ROLES,
  handler: async (ctx, input): Promise<EmailSequenceFunnel> => {
    // Query 1: sequence header, topic name, and ordered steps (max 10 steps).
    const { rows: headerRows } = await sql<{
      seq_id: string;
      seq_name: string;
      seq_status: string;
      topic_name: string;
      stop_on_reply: boolean;
      stop_on_unsubscribe: boolean;
      step_id: string | null;
      step_order: number | null;
      delay_hours: number | null;
      subject: string | null;
    }>`
      SELECT
        s.id AS seq_id,
        s.name AS seq_name,
        s.status AS seq_status,
        t.name AS topic_name,
        s.stop_on_reply,
        s.stop_on_unsubscribe,
        st.id AS step_id,
        st.step_order,
        st.delay_hours,
        st.subject
      FROM ludy_email.sequence s
      JOIN ludy_email.topic t
        ON t.org_id = s.org_id
       AND t.id = s.topic_id
      LEFT JOIN ludy_email.sequence_step st
        ON st.org_id = s.org_id
       AND st.sequence_id = s.id
      WHERE s.org_id = ${ctx.orgId}::uuid
        AND s.id = ${input.sequenceId}::uuid
      ORDER BY st.step_order ASC NULLS LAST`.execute(ctx.trx);

    const first = headerRows[0];
    if (!first) {
      throw new DomainError('SEQUENCE_NOT_FOUND', 404, 'Không tìm thấy chuỗi email tự động này');
    }

    const stepsMeta = headerRows
      .filter((r) => r.step_id !== null && r.step_order !== null)
      .map((r) => ({
        stepId: r.step_id!,
        stepOrder: Number(r.step_order),
        delayHours: Number(r.delay_hours ?? 0),
        subject: r.subject ?? '',
      }));

    // Query 2: bounded enrollments (LIMIT 5001 to detect truncation) using sequence_enrollment_sequence_status_idx.
    const nowMs = Date.now();
    const cutoff =
      input.dateRange === '7d'
        ? new Date(nowMs - 7 * 86_400_000)
        : input.dateRange === '30d'
          ? new Date(nowMs - 30 * 86_400_000)
          : input.dateRange === '90d'
            ? new Date(nowMs - 90 * 86_400_000)
            : null;

    let enrQuery = ctx.trx
      .selectFrom('ludy_email.sequence_enrollment')
      .select(['id', 'status', 'current_step'])
      .where('org_id', '=', ctx.orgId)
      .where('sequence_id', '=', first.seq_id);

    if (cutoff) {
      enrQuery = enrQuery.where('enrolled_at', '>=', cutoff);
    }
    if (input.statusFilter === 'stopped') {
      enrQuery = enrQuery.where('status', 'in', [...STOPPED_ENROLLMENT_STATUSES]);
    } else if (input.statusFilter !== 'all') {
      enrQuery = enrQuery.where('status', '=', input.statusFilter);
    }

    const rawEnrollments = await enrQuery
      .orderBy('enrolled_at', 'desc')
      .orderBy('id', 'desc')
      .limit(SEQUENCE_FUNNEL_MAX_ENROLLMENTS + 1)
      .execute();

    const truncated = rawEnrollments.length > SEQUENCE_FUNNEL_MAX_ENROLLMENTS;
    const boundedEnrollments = truncated ? rawEnrollments.slice(0, SEQUENCE_FUNNEL_MAX_ENROLLMENTS) : rawEnrollments;

    // Query 3: step-attributed delivery and mail_event aggregates (using mail_message_source_idx & mail_event_message_idx).
    // Handles post-30d mail_retention_purge payload strip via ROW_NUMBER() fallback per enrollment.
    let deliveryByStep: SequenceFunnelStepDeliveryMetrics[] = [];
    if (boundedEnrollments.length > 0) {
      const enrollmentIds = boundedEnrollments.map((e) => e.id);
      const { rows: deliveryRows } = await sql<{
        step_order: number;
        sent_cnt: string;
        delivered_cnt: string;
        bounced_cnt: string;
        hard_bounced_cnt: string;
        soft_bounced_cnt: string;
        complained_cnt: string;
        queued_cnt: string;
        failed_cnt: string;
      }>`
        WITH msg_steps AS (
          SELECT
            m.id,
            m.status,
            COALESCE(
              CASE WHEN (m.payload->>'stepOrder') ~ '^[0-9]+$' THEN (m.payload->>'stepOrder')::int END,
              ROW_NUMBER() OVER (PARTITION BY m.source_id ORDER BY m.created_at ASC, m.id ASC)::int
            ) AS step_order
          FROM ludy_kernel.mail_message m
          WHERE m.org_id = ${ctx.orgId}::uuid
            AND m.source = 'email.sequence'
            AND m.source_id = ANY(${enrollmentIds}::uuid[])
        ),
        msg_events AS (
          SELECT
            e.message_id,
            BOOL_OR(e.kind = 'delivered') AS has_delivered,
            BOOL_OR(e.kind = 'bounce_hard') AS has_hard_bounce,
            BOOL_OR(e.kind = 'bounce_soft') AS has_soft_bounce,
            BOOL_OR(e.kind = 'complaint') AS has_complaint
          FROM ludy_kernel.mail_event e
          WHERE e.org_id = ${ctx.orgId}::uuid
            AND e.message_id IN (SELECT id FROM msg_steps)
          GROUP BY e.message_id
        )
        SELECT
          ms.step_order,
          pg_catalog.count(CASE WHEN ms.status IN ('sent', 'delivered', 'bounced', 'complained') THEN 1 END)::text AS sent_cnt,
          pg_catalog.count(CASE WHEN COALESCE(me.has_delivered, false) OR ms.status = 'delivered' THEN 1 END)::text AS delivered_cnt,
          pg_catalog.count(CASE WHEN COALESCE(me.has_hard_bounce, false) OR COALESCE(me.has_soft_bounce, false) OR ms.status = 'bounced' THEN 1 END)::text AS bounced_cnt,
          pg_catalog.count(CASE WHEN COALESCE(me.has_hard_bounce, false) THEN 1 END)::text AS hard_bounced_cnt,
          pg_catalog.count(CASE WHEN COALESCE(me.has_soft_bounce, false) THEN 1 END)::text AS soft_bounced_cnt,
          pg_catalog.count(CASE WHEN COALESCE(me.has_complaint, false) OR ms.status = 'complained' THEN 1 END)::text AS complained_cnt,
          pg_catalog.count(CASE WHEN ms.status IN ('queued', 'sending') THEN 1 END)::text AS queued_cnt,
          pg_catalog.count(CASE WHEN ms.status IN ('failed', 'ambiguous') THEN 1 END)::text AS failed_cnt
        FROM msg_steps ms
        LEFT JOIN msg_events me ON me.message_id = ms.id
        GROUP BY ms.step_order
        ORDER BY ms.step_order ASC`.execute(ctx.trx);

      deliveryByStep = deliveryRows.map((row) => ({
        stepOrder: Number(row.step_order),
        sent: Number(row.sent_cnt ?? '0'),
        delivered: Number(row.delivered_cnt ?? '0'),
        bounced: Number(row.bounced_cnt ?? '0'),
        hardBounced: Number(row.hard_bounced_cnt ?? '0'),
        softBounced: Number(row.soft_bounced_cnt ?? '0'),
        complained: Number(row.complained_cnt ?? '0'),
        queued: Number(row.queued_cnt ?? '0'),
        failed: Number(row.failed_cnt ?? '0'),
      }));
    }

    return computeSequenceFunnel({
      sequence: {
        id: first.seq_id,
        name: first.seq_name,
        status: first.seq_status as EmailSequenceStatus,
        topicName: first.topic_name,
        stepCount: stepsMeta.length,
        stopOnReply: Boolean(first.stop_on_reply),
        stopOnUnsubscribe: Boolean(first.stop_on_unsubscribe),
      },
      filters: {
        dateRange: input.dateRange,
        statusFilter: input.statusFilter,
        language: input.language,
      },
      truncated,
      steps: stepsMeta,
      enrollments: boundedEnrollments.map((e) => ({
        status: e.status as EmailSequenceEnrollmentStatus,
        currentStep: Number(e.current_step),
      })),
      deliveryByStep,
    });
  },
});

export const emailSequenceEnroll = defineCommand({
  name: 'email.sequence.enroll',
  input: zEmailSequenceEnrollCall.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'sequence_enrollment', [
      'sequence_id',
      'contact_point_id',
      'status',
      'current_step',
      'next_send_at',
      'enrolled_at',
      'completed_at',
      'stopped_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'email.sequence', id: input.sequenceId }),
  handler: async (ctx, input): Promise<EmailSequenceEnrollResult> => {
    if (!isHumanUser(ctx)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên là con người mới đăng ký thủ công người nhận vào chuỗi email');
    }

    const seq = await ctx.trx
      .selectFrom('ludy_email.sequence as s')
      .innerJoin('ludy_email.topic as tp', (j) => j.onRef('tp.org_id', '=', 's.org_id').onRef('tp.id', '=', 's.topic_id'))
      .select([
        's.id',
        's.name',
        's.topic_id',
        'tp.archived_at as topic_archived_at',
        's.trigger_kind',
        's.trigger_config',
        's.status',
        's.stop_on_reply',
        's.stop_on_unsubscribe',
        's.utm_enabled',
        's.utm_source',
        's.utm_medium',
        's.utm_campaign',
        's.utm_content',
        's.approved_content_hash',
        's.approved_by',
        's.approved_at',
      ])
      .where('s.org_id', '=', ctx.orgId)
      .where('s.id', '=', input.sequenceId)
      .forShare('s')
      .executeTakeFirst();

    if (!seq) {
      throw new DomainError('SEQUENCE_NOT_FOUND', 404, 'Không tìm thấy chuỗi email tự động này');
    }
    if (seq.topic_archived_at !== null) {
      throw new DomainError('TOPIC_NOT_FOUND', 404, 'Chủ đề đăng ký của chuỗi email này đã lưu trữ');
    }
    if (!seq.approved_content_hash || !seq.approved_by || !seq.approved_at) {
      throw new DomainError('SEQUENCE_NOT_APPROVED', 409, 'Chuỗi email phải được duyệt R2 trước khi đăng ký người nhận');
    }
    if (seq.status !== 'active') {
      throw new DomainError('SEQUENCE_NOT_ACTIVE', 409, 'Chuỗi email phải đang chạy trước khi đăng ký người nhận');
    }

    const stepRows = await ctx.trx
      .selectFrom('ludy_email.sequence_step')
      .select(['id', 'step_order', 'delay_hours', 'locale', 'subject', 'preheader', 'blocks', 'content_hash', 'created_at', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('sequence_id', '=', seq.id)
      .orderBy('step_order', 'asc')
      .execute();

    const steps = stepRows.map(mapStepRow);
    const firstStep = steps[0];
    if (!firstStep) {
      throw new DomainError('SEQUENCE_EMPTY_STEPS', 422, 'Chuỗi email chưa có bước gửi nào');
    }
    const currentHash = computeSequenceContentHash({
      name: seq.name,
      topicId: seq.topic_id,
      triggerKind: seq.trigger_kind,
      triggerConfig: parseTriggerConfig(seq.trigger_config),
      stopOnReply: seq.stop_on_reply,
      stopOnUnsubscribe: seq.stop_on_unsubscribe,
      utmEnabled: seq.utm_enabled,
      utmSource: seq.utm_source,
      utmMedium: seq.utm_medium,
      utmCampaign: seq.utm_campaign,
      utmContent: seq.utm_content,
      steps,
    });
    if (currentHash !== seq.approved_content_hash) {
      throw new DomainError('SEQUENCE_NOT_APPROVED', 409, 'Nội dung chuỗi email đã thay đổi, cần duyệt lại trước khi đăng ký người nhận');
    }

    const cp = await ctx.trx
      .selectFrom('ludy_kernel.contact_point as cp')
      .innerJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'cp.org_id').onRef('p.id', '=', 'cp.party_id'))
      .select(['cp.id', 'cp.value_norm', 'p.name as party_name'])
      .where('cp.org_id', '=', ctx.orgId)
      .where('cp.id', '=', input.contactPointId)
      .where('cp.kind', '=', 'email')
      .where('cp.erased_at', 'is', null)
      .where('cp.value_norm', 'is not', null)
      .where('p.duplicate_of', 'is', null)
      .where('p.erased_at', 'is', null)
      .forShare('cp')
      .executeTakeFirst();

    if (!cp || !cp.value_norm) {
      throw new DomainError('CONTACT_NOT_FOUND', 404, 'Không tìm thấy địa chỉ email liên hệ hợp lệ');
    }

    const hash = await mailAddressHash(ctx, cp.value_norm);
    const { rows: supRows } = await sql<{ reason: string }>`
      SELECT ms.reason
        FROM ludy_kernel.mail_suppression ms
       WHERE ms.org_id = ${ctx.orgId}::uuid
         AND ms.to_hash = ${hash}
         AND ms.scope <> 'followup'
         AND ms.lifted_at IS NULL
       ORDER BY
         CASE
           WHEN ms.reason = 'erasure' THEN 1
           WHEN ms.reason = 'complaint' THEN 2
           WHEN ms.scope = 'all' THEN 3
           ELSE 4
         END ASC
       LIMIT 1
    `.execute(ctx.trx);
    const sup = supRows[0];

    if (sup) {
      if (sup.reason === 'erasure') {
        throw new DomainError('CONTACT_ERASED_SUPPRESSED', 409, 'Địa chỉ email này đã được xóa theo PDPL và không thể đăng ký vào chuỗi');
      }
      if (sup.reason === 'complaint') {
        throw new DomainError('MAIL_COMPLAINT_REQUIRES_DOI', 409, 'Địa chỉ email này đã báo cáo thư rác và không thể đăng ký vào chuỗi');
      }
      throw new DomainError('CONTACT_SUPPRESSED', 409, 'Địa chỉ email này đang nằm trong danh sách chặn gửi');
    }

    const sub = await ctx.trx
      .selectFrom('ludy_email.subscription')
      .select(['status'])
      .where('org_id', '=', ctx.orgId)
      .where('contact_point_id', '=', cp.id)
      .where('topic_id', '=', seq.topic_id)
      .forShare()
      .executeTakeFirst();

    if (sub?.status !== 'subscribed') {
      throw new DomainError('CONTACT_NOT_SUBSCRIBED', 409, 'Liên hệ cần đang đăng ký nhận chủ đề của chuỗi trước khi tham gia');
    }

    const nextSendAt = new Date(ctx.now.getTime() + firstStep.delayHours * 3_600_000);
    type EnrollmentRow = {
      id: string;
      sequence_id: string;
      contact_point_id: string;
      status: EmailSequenceEnrollmentStatus;
      current_step: number;
      next_send_at: Date | null;
      enrolled_at: Date;
      completed_at: Date | null;
      stopped_at: Date | null;
    };
    let alreadyEnrolled = false;
    let enr: EnrollmentRow | undefined;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const { rows: insertedRows } = await sql<EnrollmentRow>`
        INSERT INTO ludy_email.sequence_enrollment (
          org_id, sequence_id, contact_point_id, status, current_step, next_send_at, enrolled_at, completed_at, stopped_at, updated_at
        )
        VALUES (
          ${ctx.orgId}::uuid,
          ${seq.id}::uuid,
          ${cp.id}::uuid,
          'active',
          0,
          ${nextSendAt}::timestamptz,
          ${ctx.now}::timestamptz,
          NULL,
          NULL,
          ${ctx.now}::timestamptz
        )
        ON CONFLICT (org_id, sequence_id, contact_point_id) WHERE status = 'active' DO NOTHING
        RETURNING id, sequence_id, contact_point_id, status, current_step, next_send_at, enrolled_at, completed_at, stopped_at
      `.execute(ctx.trx);

      if (insertedRows[0]) {
        alreadyEnrolled = false;
        enr = insertedRows[0];
        break;
      }

      const existing = await ctx.trx
        .selectFrom('ludy_email.sequence_enrollment')
        .select(['id', 'sequence_id', 'contact_point_id', 'status', 'current_step', 'next_send_at', 'enrolled_at', 'completed_at', 'stopped_at'])
        .where('org_id', '=', ctx.orgId)
        .where('sequence_id', '=', seq.id)
        .where('contact_point_id', '=', cp.id)
        .where('status', '=', 'active')
        .forShare()
        .executeTakeFirst();

      if (existing) {
        alreadyEnrolled = true;
        enr = existing;
        break;
      }
    }

    if (!enr) {
      throw new DomainError('SEQUENCE_ENROLLMENT_CONFLICT', 409, 'Trạng thái đăng ký chuỗi email đang được cập nhật đồng thời, vui lòng thử lại');
    }

    ctx.audit({ sequenceId: seq.id, enrollmentId: enr.id, alreadyEnrolled });
    return {
      enrollment: {
        id: enr.id,
        sequenceId: enr.sequence_id,
        contactPointId: enr.contact_point_id,
        contactEmail: cp.value_norm,
        contactName: cp.party_name ?? null,
        status: enr.status,
        currentStep: Number(enr.current_step),
        nextSendAt: enr.next_send_at ? enr.next_send_at.toISOString() : null,
        enrolledAt: enr.enrolled_at.toISOString(),
        completedAt: enr.completed_at ? enr.completed_at.toISOString() : null,
        stoppedAt: enr.stopped_at ? enr.stopped_at.toISOString() : null,
      },
      alreadyEnrolled,
    };
  },
});

export const emailSequenceEnrollForCrmTrigger = defineCommand({
  name: 'email.sequence.enroll_for_crm_trigger',
  input: zEmailSequenceCrmTriggerInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'sequence_enrollment', [
      'sequence_id',
      'contact_point_id',
      'status',
      'current_step',
      'next_send_at',
      'enrolled_at',
      'completed_at',
      'stopped_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<EmailSequenceCrmTriggerResult> => {
    if (ctx.actor.type !== 'user' && ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Không có quyền kích hoạt chuỗi email từ sự kiện CRM');
    }
    if (
      ctx.actor.type === 'user' &&
      (ctx.actor.mcp || ctx.actor.extension || ctx.actor.bot || ctx.agent || ctx.memberVy || ctx.memberBriefing)
    ) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tác nhân hợp lệ mới kích hoạt được chuỗi email từ sự kiện CRM');
    }

    const candidates = await ctx.trx
      .selectFrom('ludy_email.sequence as s')
      .innerJoin('ludy_email.topic as tp', (j) => j.onRef('tp.org_id', '=', 's.org_id').onRef('tp.id', '=', 's.topic_id'))
      .select([
        's.id',
        's.name',
        's.topic_id',
        's.trigger_kind',
        's.trigger_config',
        's.status',
        's.stop_on_reply',
        's.stop_on_unsubscribe',
        's.utm_enabled',
        's.utm_source',
        's.utm_medium',
        's.utm_campaign',
        's.utm_content',
        's.approved_content_hash',
        's.approved_by',
        's.approved_at',
      ])
      .where('s.org_id', '=', ctx.orgId)
      .where('s.status', '=', 'active')
      .where('s.trigger_kind', '=', input.triggerKind)
      .where('s.approved_content_hash', 'is not', null)
      .where('s.approved_by', 'is not', null)
      .where('s.approved_at', 'is not', null)
      .where('tp.archived_at', 'is', null)
      .orderBy('s.id', 'asc')
      .forShare('s')
      .execute();

    if (candidates.length === 0) {
      return { matchedSequences: 0, enrolledCount: 0, skippedCount: 0 };
    }

    const lowerTags =
      input.triggerKind === 'tag_added' ? new Set(input.tags.map((t) => t.replace(/\s+/g, ' ').trim().toLowerCase())) : null;
    const stageIdLower = input.triggerKind !== 'tag_added' ? input.stageId.toLowerCase() : null;

    const matchingCandidates = candidates.filter((seq) => {
      const cfg = parseTriggerConfig(seq.trigger_config);
      if (input.triggerKind === 'tag_added') {
        const configuredTag = cfg?.tag?.trim().toLowerCase();
        return Boolean(configuredTag && lowerTags?.has(configuredTag));
      }
      if (!cfg?.stageId) return true;
      return cfg.stageId.toLowerCase() === stageIdLower;
    });

    if (matchingCandidates.length === 0) {
      return { matchedSequences: 0, enrolledCount: 0, skippedCount: 0 };
    }

    const seqIds = matchingCandidates.map((s) => s.id);
    const allStepRows = await ctx.trx
      .selectFrom('ludy_email.sequence_step')
      .select(['id', 'sequence_id', 'step_order', 'delay_hours', 'locale', 'subject', 'preheader', 'blocks', 'content_hash', 'created_at', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('sequence_id', 'in', seqIds)
      .orderBy('step_order', 'asc')
      .execute();

    const stepsBySeq = new Map<string, EmailSequenceStepView[]>();
    for (const row of allStepRows) {
      const list = stepsBySeq.get(row.sequence_id) ?? [];
      list.push(mapStepRow(row));
      stepsBySeq.set(row.sequence_id, list);
    }

    const verifiedSequences: Array<{ id: string; topicId: string; firstDelayHours: number }> = [];
    for (const seq of matchingCandidates) {
      const steps = stepsBySeq.get(seq.id) ?? [];
      const firstStep = steps[0];
      if (!firstStep || !seq.approved_content_hash) continue;
      const currentHash = computeSequenceContentHash({
        name: seq.name,
        topicId: seq.topic_id,
        triggerKind: seq.trigger_kind,
        triggerConfig: parseTriggerConfig(seq.trigger_config),
        stopOnReply: seq.stop_on_reply,
        stopOnUnsubscribe: seq.stop_on_unsubscribe,
        utmEnabled: seq.utm_enabled,
        utmSource: seq.utm_source,
        utmMedium: seq.utm_medium,
        utmCampaign: seq.utm_campaign,
        utmContent: seq.utm_content,
        steps,
      });
      if (currentHash !== seq.approved_content_hash) continue;
      verifiedSequences.push({ id: seq.id, topicId: seq.topic_id, firstDelayHours: firstStep.delayHours });
    }

    if (verifiedSequences.length === 0) {
      return { matchedSequences: 0, enrolledCount: 0, skippedCount: 0 };
    }

    // Resolve duplicate parties (kernel.party.mark_duplicate sets duplicate_of without rewriting deal.party_id)
    // to their canonical kept parties within the org before loading email contact points.
    const uniqueInputPartyIds = [...new Set(input.partyIds.map((id) => id.toLowerCase()))];
    const { rows: canonicalRows } = await sql<{ canonical_id: string }>`
      SELECT DISTINCT COALESCE(p.duplicate_of, p.id) AS canonical_id
        FROM ludy_kernel.party p
       WHERE p.org_id = ${ctx.orgId}::uuid
         AND p.id = ANY(${uniqueInputPartyIds}::uuid[])
    `.execute(ctx.trx);
    const canonicalPartyIds = canonicalRows.map((r) => r.canonical_id);
    if (canonicalPartyIds.length === 0) {
      return { matchedSequences: verifiedSequences.length, enrolledCount: 0, skippedCount: 0 };
    }

    const contactRows = await ctx.trx
      .selectFrom('ludy_kernel.contact_point as cp')
      .innerJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'cp.org_id').onRef('p.id', '=', 'cp.party_id'))
      .select(['cp.id', 'cp.value_norm'])
      .where('cp.org_id', '=', ctx.orgId)
      .where(sql<boolean>`cp.party_id = ANY(${canonicalPartyIds}::uuid[])`)
      .where('cp.kind', '=', 'email')
      .where('cp.erased_at', 'is', null)
      .where('cp.value_norm', 'is not', null)
      .where('p.duplicate_of', 'is', null)
      .where('p.erased_at', 'is', null)
      .orderBy('cp.id', 'asc')
      .forShare('cp')
      .execute();

    if (contactRows.length === 0) {
      return { matchedSequences: verifiedSequences.length, enrolledCount: 0, skippedCount: 0 };
    }

    const topicIds = [...new Set(verifiedSequences.map((s) => s.topicId))];
    const cpIds = contactRows.map((c) => c.id);
    const subscribedRows = await ctx.trx
      .selectFrom('ludy_email.subscription')
      .select(['contact_point_id', 'topic_id'])
      .where('org_id', '=', ctx.orgId)
      .where('contact_point_id', 'in', cpIds)
      .where('topic_id', 'in', topicIds)
      .where('status', '=', 'subscribed')
      .orderBy('id', 'asc')
      .forShare()
      .execute();

    const subscribedSet = new Set(subscribedRows.map((r) => `${r.contact_point_id}:${r.topic_id}`));

    // Batch-compute address hashes in one round trip and batch-check active org suppressions.
    const validEmails = contactRows.map((cp) => cp.value_norm).filter((v): v is string => v !== null);
    const hashesByEmail = await mailAddressHashes(ctx, validEmails);
    const hashByCp = new Map<string, string>();
    const uniqueHashes = new Set<string>();
    for (const cp of contactRows) {
      if (!cp.value_norm) continue;
      const hash = hashesByEmail.get(cp.value_norm);
      if (!hash) continue;
      hashByCp.set(cp.id, hash);
      uniqueHashes.add(hash);
    }

    const suppressedHashes = new Set<string>();
    if (uniqueHashes.size > 0) {
      const supRows = await ctx.trx
        .selectFrom('ludy_kernel.mail_suppression')
        .select(['to_hash'])
        .where('org_id', '=', ctx.orgId)
        .where('to_hash', 'in', [...uniqueHashes])
        .where('scope', '<>', 'followup')
        .where('lifted_at', 'is', null)
        .execute();
      for (const s of supRows) suppressedHashes.add(s.to_hash);
    }

    let enrolledCount = 0;
    let skippedCount = 0;
    const toInsert: Array<{ sequence_id: string; contact_point_id: string; next_send_at: string }> = [];

    for (const seq of verifiedSequences) {
      const nextSendAt = new Date(ctx.now.getTime() + seq.firstDelayHours * 3_600_000).toISOString();
      for (const cp of contactRows) {
        const hash = hashByCp.get(cp.id);
        if (!hash || suppressedHashes.has(hash) || !subscribedSet.has(`${cp.id}:${seq.topicId}`)) {
          skippedCount += 1;
          continue;
        }
        toInsert.push({
          sequence_id: seq.id,
          contact_point_id: cp.id,
          next_send_at: nextSendAt,
        });
      }
    }

    if (toInsert.length > 0) {
      const payload = JSON.stringify(toInsert);
      const { rows: inserted } = await sql<{ id: string }>`
        INSERT INTO ludy_email.sequence_enrollment (
          org_id, sequence_id, contact_point_id, status, current_step, next_send_at, enrolled_at, completed_at, stopped_at, updated_at
        )
        SELECT
          ${ctx.orgId}::uuid,
          (elem ->> 'sequence_id')::uuid,
          (elem ->> 'contact_point_id')::uuid,
          'active',
          0,
          (elem ->> 'next_send_at')::timestamptz,
          ${ctx.now}::timestamptz,
          NULL,
          NULL,
          ${ctx.now}::timestamptz
        FROM pg_catalog.jsonb_array_elements(${payload}::jsonb) AS elem
        ON CONFLICT (org_id, sequence_id, contact_point_id) WHERE status = 'active' DO NOTHING
        RETURNING id
      `.execute(ctx.trx);
      enrolledCount = inserted.length;
      skippedCount += toInsert.length - enrolledCount;
    }

    ctx.audit({
      triggerKind: input.triggerKind,
      matchedSequences: verifiedSequences.length,
      enrolledCount,
      skippedCount,
    });
    return {
      matchedSequences: verifiedSequences.length,
      enrolledCount,
      skippedCount,
    };
  },
});

export const emailSequenceEnrollFromLandingPage = defineCommand({
  name: 'email.sequence.enroll_from_landing_page',
  input: zEmailSequenceEnrollFromLandingPageInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  writes: [
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'contact_point', [
      'org_id',
      'party_id',
      'kind',
      'value_norm',
      'source_trust',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(emailManifest.tables, 'ludy_email', 'consent_event', [
      'org_id',
      'contact_point_id',
      'topic_id',
      'action',
      'basis',
      'source',
      'evidence',
      'occurred_at',
    ]),
    tableWrite(emailManifest.tables, 'ludy_email', 'subscription', [
      'org_id',
      'contact_point_id',
      'topic_id',
      'status',
      'latest_event_id',
      'operator_note',
      'created_at',
      'updated_at',
    ]),
    tableWrite(emailManifest.tables, 'ludy_email', 'sequence_enrollment', [
      'sequence_id',
      'contact_point_id',
      'status',
      'current_step',
      'next_send_at',
      'enrolled_at',
      'completed_at',
      'stopped_at',
      'updated_at',
    ]),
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
  ],
  handler: async (
    ctx,
    input,
  ): Promise<{
    enrolled: boolean;
    pendingConfirmation: boolean;
    contactPointId: string | null;
    enrollmentId: string | null;
    skippedReason: string | null;
  }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình hệ thống mới thực hiện được việc này');
    }
    const emailNorm = input.email.trim().toLowerCase();
    if (!emailNorm || !z.email().safeParse(emailNorm).success) {
      return { enrolled: false, pendingConfirmation: false, contactPointId: null, enrollmentId: null, skippedReason: 'invalid_email' };
    }

    const sequence = await ctx.trx
      .selectFrom('ludy_email.sequence')
      .select([
        'id',
        'name',
        'topic_id',
        'trigger_kind',
        'trigger_config',
        'stop_on_reply',
        'stop_on_unsubscribe',
        'utm_enabled',
        'utm_source',
        'utm_medium',
        'utm_campaign',
        'utm_content',
        'status',
        'approved_content_hash',
        'approved_by',
        'approved_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.sequenceId)
      .executeTakeFirst();

    if (!sequence || sequence.status !== 'active' || !sequence.approved_content_hash || !sequence.approved_by || !sequence.approved_at) {
      return { enrolled: false, pendingConfirmation: false, contactPointId: null, enrollmentId: null, skippedReason: 'sequence_inactive' };
    }

    const topic = await ctx.trx
      .selectFrom('ludy_email.topic')
      .select(['id', 'name', 'preference_text', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', sequence.topic_id)
      .executeTakeFirst();
    if (!topic || topic.archived_at !== null) {
      return { enrolled: false, pendingConfirmation: false, contactPointId: null, enrollmentId: null, skippedReason: 'topic_archived' };
    }

    const stepRows = await ctx.trx
      .selectFrom('ludy_email.sequence_step')
      .select(['id', 'step_order', 'delay_hours', 'locale', 'subject', 'preheader', 'blocks', 'content_hash', 'created_at', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('sequence_id', '=', sequence.id)
      .orderBy('step_order', 'asc')
      .execute();
    if (stepRows.length === 0) {
      return { enrolled: false, pendingConfirmation: false, contactPointId: null, enrollmentId: null, skippedReason: 'no_steps' };
    }
    const steps = stepRows.map(mapStepRow);
    const currentHash = computeSequenceContentHash({
      name: sequence.name,
      topicId: sequence.topic_id,
      triggerKind: sequence.trigger_kind,
      triggerConfig: parseTriggerConfig(sequence.trigger_config),
      stopOnReply: sequence.stop_on_reply,
      stopOnUnsubscribe: sequence.stop_on_unsubscribe,
      utmEnabled: sequence.utm_enabled,
      utmSource: sequence.utm_source,
      utmMedium: sequence.utm_medium,
      utmCampaign: sequence.utm_campaign,
      utmContent: sequence.utm_content,
      steps,
    });
    if (currentHash !== sequence.approved_content_hash) {
      return { enrolled: false, pendingConfirmation: false, contactPointId: null, enrollmentId: null, skippedReason: 'hash_mismatch' };
    }

    // Never enroll an erased party or a suppressed email address (hard bounce, complaint, unsubscribe_all, manual, PDPL erasure).
    const party = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'email', 'erased_at', 'duplicate_of'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.partyId)
      .executeTakeFirst();
    if (!party || party.erased_at !== null || party.duplicate_of !== null) {
      return { enrolled: false, pendingConfirmation: false, contactPointId: null, enrollmentId: null, skippedReason: 'party_unavailable' };
    }

    const addressHash = await mailAddressHash(ctx, emailNorm);
    const activeSup = await ctx.trx
      .selectFrom('ludy_kernel.mail_suppression')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('to_hash', '=', addressHash)
      .where('scope', '<>', 'followup')
      .where('lifted_at', 'is', null)
      .limit(1)
      .executeTakeFirst();
    if (activeSup) {
      ctx.audit({ sequenceId: sequence.id, partyId: party.id, enrolled: false, skippedReason: 'suppressed' });
      return { enrolled: false, pendingConfirmation: false, contactPointId: null, enrollmentId: null, skippedReason: 'suppressed' };
    }

    // Fail-closed anti-hijack guard: never attach an unverified visitor email to an existing phone-matched party
    // that has no email or a different email, and never link an email already owned by a different party.
    // Newly created landing-page parties already carry `party.email = emailNorm` (persisted across retries).
    const partyEmailNorm = party.email?.trim().toLowerCase() || null;
    const existingOrgEmailCp = await ctx.trx
      .selectFrom('ludy_kernel.contact_point')
      .select(['id', 'party_id', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('kind', '=', 'email')
      .where('value_norm', '=', emailNorm)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(1)
      .executeTakeFirst();
    if (existingOrgEmailCp && existingOrgEmailCp.party_id !== party.id) {
      ctx.audit({ sequenceId: sequence.id, partyId: party.id, enrolled: false, skippedReason: 'contact_email_mismatch' });
      return { enrolled: false, pendingConfirmation: false, contactPointId: null, enrollmentId: null, skippedReason: 'contact_email_mismatch' };
    }
    const partyOwnsEmail =
      partyEmailNorm === emailNorm ||
      (existingOrgEmailCp !== undefined && existingOrgEmailCp.party_id === party.id);
    if (!partyOwnsEmail) {
      ctx.audit({ sequenceId: sequence.id, partyId: party.id, enrolled: false, skippedReason: 'contact_email_mismatch' });
      return { enrolled: false, pendingConfirmation: false, contactPointId: null, enrollmentId: null, skippedReason: 'contact_email_mismatch' };
    }
    const otherPartyEmailCp = await ctx.trx
      .selectFrom('ludy_kernel.contact_point')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('party_id', '=', party.id)
      .where('kind', '=', 'email')
      .where('erased_at', 'is', null)
      .where('value_norm', '<>', emailNorm)
      .limit(1)
      .executeTakeFirst();
    if (otherPartyEmailCp) {
      ctx.audit({ sequenceId: sequence.id, partyId: party.id, enrolled: false, skippedReason: 'contact_email_mismatch' });
      return { enrolled: false, pendingConfirmation: false, contactPointId: null, enrollmentId: null, skippedReason: 'contact_email_mismatch' };
    }

    let cp = existingOrgEmailCp;
    if (cp && cp.erased_at !== null) {
      return { enrolled: false, pendingConfirmation: false, contactPointId: null, enrollmentId: null, skippedReason: 'erased' };
    }
    if (!cp) {
      cp = await ctx.trx
        .insertInto('ludy_kernel.contact_point')
        .values({
          org_id: ctx.orgId,
          party_id: party.id,
          kind: 'email',
          value_norm: emailNorm,
          source_trust: 'external',
          created_by: null,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning(['id', 'party_id', 'erased_at'])
        .executeTakeFirstOrThrow();
    }

    // Serialize DOI rate checks and subscription sync per recipient + topic.
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_email.lp_doi:${ctx.orgId}:${addressHash}:${sequence.topic_id}`}, 0))`.execute(ctx.trx);

    const currentSub = await ctx.trx
      .selectFrom('ludy_email.subscription')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('contact_point_id', '=', cp.id)
      .where('topic_id', '=', sequence.topic_id)
      .forUpdate()
      .executeTakeFirst();

    // Case 1: Contact already has verified subscribed consent for this topic.
    // Only skip without DOI when an active enrollment already exists in this sequence;
    // any non-active enrollment state (completed, stopped, or never enrolled in this sequence)
    // falls through to Case 2 for address-possession proof (DOI) without downgrading subscription.status.
    if (currentSub?.status === 'subscribed') {
      const activeEnr = await ctx.trx
        .selectFrom('ludy_email.sequence_enrollment')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('sequence_id', '=', sequence.id)
        .where('contact_point_id', '=', cp.id)
        .where('status', '=', 'active')
        .limit(1)
        .executeTakeFirst();
      if (activeEnr) {
        ctx.audit({
          sequenceId: sequence.id,
          partyId: party.id,
          contactPointId: cp.id,
          enrolled: true,
          alreadyEnrolled: true,
          enrollmentId: activeEnr.id,
        });
        return {
          enrolled: true,
          pendingConfirmation: false,
          contactPointId: cp.id,
          enrollmentId: activeEnr.id,
          skippedReason: 'already_enrolled',
        };
      }

      // Recover the confirm-before-link race and retry-after-failed-link window:
      // if THIS submission's opt_in/double_opt_in event was followed directly by a confirm/double_opt_in
      // event with no intervening opt_in/opt_out and no subsequent opt_out, enroll now (or return the
      // enrollment created for it). Use LEAST(occurred_at, created_at) so clock_timestamp() > now()
      // inside signup_form_confirm never breaks enrolled_at >= confirmed_at deduplication.
      const { rows: confirmedRows } = await sql<{ confirmed_at: Date }>`
        SELECT LEAST(conf_ev.occurred_at, conf_ev.created_at) AS confirmed_at
          FROM ludy_email.consent_event opt_ev
          JOIN ludy_email.consent_event conf_ev
            ON conf_ev.org_id = opt_ev.org_id
           AND conf_ev.contact_point_id = opt_ev.contact_point_id
           AND conf_ev.topic_id = opt_ev.topic_id
           AND conf_ev.action = 'confirm'
           AND conf_ev.basis = 'double_opt_in'
           AND (conf_ev.created_at, conf_ev.id) > (opt_ev.created_at, opt_ev.id)
         WHERE opt_ev.org_id = ${ctx.orgId}::uuid
           AND opt_ev.contact_point_id = ${cp.id}::uuid
           AND opt_ev.topic_id = ${sequence.topic_id}::uuid
           AND opt_ev.action = 'opt_in'
           AND opt_ev.basis = 'double_opt_in'
           AND opt_ev.evidence->>'messageId' = ${input.submissionId}
           AND NOT EXISTS (
             SELECT 1
               FROM ludy_email.consent_event mid
              WHERE mid.org_id = opt_ev.org_id
                AND mid.contact_point_id = opt_ev.contact_point_id
                AND mid.topic_id = opt_ev.topic_id
                AND mid.action IN ('opt_in', 'opt_out')
                AND (mid.created_at, mid.id) > (opt_ev.created_at, opt_ev.id)
                AND (mid.created_at, mid.id) < (conf_ev.created_at, conf_ev.id)
           )
           AND NOT EXISTS (
             SELECT 1
               FROM ludy_email.consent_event post
              WHERE post.org_id = opt_ev.org_id
                AND post.contact_point_id = opt_ev.contact_point_id
                AND post.topic_id = opt_ev.topic_id
                AND post.action = 'opt_out'
                AND (post.created_at, post.id) > (conf_ev.created_at, conf_ev.id)
           )
         ORDER BY conf_ev.created_at DESC, conf_ev.id DESC
         LIMIT 1
      `.execute(ctx.trx);
      const confirmedAt = confirmedRows[0]?.confirmed_at;
      if (confirmedAt) {
        const existingForConfirm = await ctx.trx
          .selectFrom('ludy_email.sequence_enrollment')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('sequence_id', '=', sequence.id)
          .where('contact_point_id', '=', cp.id)
          .where('enrolled_at', '>=', confirmedAt)
          .orderBy('enrolled_at', 'desc')
          .orderBy('id', 'desc')
          .limit(1)
          .executeTakeFirst();
        if (existingForConfirm) {
          return {
            enrolled: true,
            pendingConfirmation: false,
            contactPointId: cp.id,
            enrollmentId: existingForConfirm.id,
            skippedReason: 'already_enrolled',
          };
        }

        const firstDelayHours = steps[0]?.delayHours ?? 0;
        const nextSendAt = new Date(ctx.now.getTime() + firstDelayHours * 3_600_000);
        const { rows: inserted } = await sql<{ id: string }>`
          INSERT INTO ludy_email.sequence_enrollment (
            org_id, sequence_id, contact_point_id, status, current_step, next_send_at, enrolled_at, completed_at, stopped_at, updated_at
          )
          VALUES (
            ${ctx.orgId}::uuid,
            ${sequence.id}::uuid,
            ${cp.id}::uuid,
            'active',
            0,
            ${nextSendAt}::timestamptz,
            ${ctx.now}::timestamptz,
            NULL,
            NULL,
            ${ctx.now}::timestamptz
          )
          ON CONFLICT (org_id, sequence_id, contact_point_id) WHERE status = 'active' DO NOTHING
          RETURNING id
        `.execute(ctx.trx);
        let enrollmentId = inserted[0]?.id ?? null;
        const alreadyEnrolled = enrollmentId === null;
        if (!enrollmentId) {
          const raceActive = await ctx.trx
            .selectFrom('ludy_email.sequence_enrollment')
            .select('id')
            .where('org_id', '=', ctx.orgId)
            .where('sequence_id', '=', sequence.id)
            .where('contact_point_id', '=', cp.id)
            .where('status', '=', 'active')
            .limit(1)
            .executeTakeFirst();
          enrollmentId = raceActive?.id ?? null;
        }
        ctx.audit({
          sequenceId: sequence.id,
          partyId: party.id,
          contactPointId: cp.id,
          enrolled: enrollmentId !== null,
          alreadyEnrolled,
          enrollmentId,
          reconciledFromConfirm: true,
        });
        return {
          enrolled: enrollmentId !== null,
          pendingConfirmation: false,
          contactPointId: cp.id,
          enrollmentId,
          skippedReason: alreadyEnrolled ? 'already_enrolled' : null,
        };
      }
    }

    // Case 2: Unconfirmed, previously unsubscribed, or already-subscribed without an active enrollment
    // -> genuine double opt-in (confirm email before enrolling or recording a new form consent event).
    // Never mark an anonymous form submission as subscribed, override an opt-out, or downgrade an
    // existing 'subscribed' topic subscription to 'pending' without inbox confirmation.
    if (input.reconcileOnly === true) {
      return {
        enrolled: false,
        pendingConfirmation: true,
        contactPointId: cp.id,
        enrollmentId: null,
        skippedReason: 'pending_confirmation',
      };
    }

    const priorForSubmission = await ctx.trx
      .selectFrom('ludy_email.consent_event')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('contact_point_id', '=', cp.id)
      .where('topic_id', '=', sequence.topic_id)
      .where(sql<boolean>`evidence->>'messageId' = ${input.submissionId}`)
      .limit(1)
      .executeTakeFirst();
    if (priorForSubmission) {
      return {
        enrolled: false,
        pendingConfirmation: true,
        contactPointId: cp.id,
        enrollmentId: null,
        skippedReason: 'pending_confirmation',
      };
    }

    // Per-recipient hourly cap matching public signup forms (5 DOI mails/hour per recipient + topic)
    // to prevent public landing pages from mail-bombing unconfirmed addresses.
    const oneHourAgo = new Date(ctx.now.getTime() - 3_600_000);
    const { rows: recentDoiRows } = await sql<{ total: string }>`
      SELECT pg_catalog.count(*)::text AS total
      FROM ludy_kernel.mail_message m
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.source = 'email.landing_page.doi'
        AND m.to_hash = ${addressHash}
        AND m.payload->>'topicId' = ${sequence.topic_id}
        AND m.created_at > ${oneHourAgo}::timestamptz
    `.execute(ctx.trx);
    if (Number(recentDoiRows[0]?.total ?? '0') >= 5) {
      ctx.audit({
        sequenceId: sequence.id,
        partyId: party.id,
        contactPointId: cp.id,
        enrolled: false,
        pendingConfirmation: false,
        skippedReason: 'rate_limited',
      });
      return {
        enrolled: false,
        pendingConfirmation: false,
        contactPointId: cp.id,
        enrollmentId: null,
        skippedReason: 'rate_limited',
      };
    }

    const rawConsentVersion = input.emailConsentTextVersion?.trim() || input.consentVersion;
    const { rows: normVerRows } = await sql<{ ver: string }>`
      SELECT ludy_email.normalize_consent_text_version(${ctx.orgId}::uuid, ${rawConsentVersion}) AS ver
    `.execute(ctx.trx);
    const consentTextVersion = normVerRows[0]?.ver ?? 'v1';
    const consentedAt = new Date(input.consentedAt);
    const occurredAt = Number.isFinite(consentedAt.getTime()) ? consentedAt : ctx.now;
    const evidence = {
      channel: 'web_form',
      origin: 'web_form',
      consentTextVersion,
      messageId: input.submissionId,
    };
    // Preserve an existing verified 'subscribed' status so anonymous submissions cannot downgrade a subscriber to 'pending';
    // ludy_social.landing_page_subscription_sync() enrolls on the confirm/double_opt_in latest_event_id transition.
    let eventId: string;
    if (currentSub?.status === 'subscribed') {
      const lockedCp = await ctx.trx
        .selectFrom('ludy_kernel.contact_point')
        .select(['id', 'erased_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', cp.id)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!lockedCp || lockedCp.erased_at !== null) {
        return { enrolled: false, pendingConfirmation: false, contactPointId: null, enrollmentId: null, skippedReason: 'erased' };
      }
      eventId = (
        await ctx.trx
          .insertInto('ludy_email.consent_event')
          .values({
            org_id: ctx.orgId,
            contact_point_id: cp.id,
            topic_id: sequence.topic_id,
            action: 'opt_in',
            basis: 'double_opt_in',
            source: 'origin:web_form',
            evidence: JSON.stringify(evidence),
            occurred_at: occurredAt,
          })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id;
    } else {
      eventId = (
        await appendConsentAndSyncSubscription(ctx, {
          contactPointId: cp.id,
          topicId: sequence.topic_id,
          action: 'opt_in',
          basis: 'double_opt_in',
          source: 'origin:web_form',
          evidence,
          occurredAt,
        })
      ).eventId;
    }

    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select('name')
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    const orgName = (tenant?.name ?? 'Ludy').replace(/\s+/g, ' ').trim().slice(0, 200);
    const topicName = topic.name.replace(/\s+/g, ' ').trim().slice(0, 120);
    const formTitle = input.pageTitle.replace(/\s+/g, ' ').trim().slice(0, 120);
    const subject = `[${orgName}] Xác nhận đăng ký nhận email: ${topicName}`;

    const mailRecords = await batchCreateMailMessages(ctx, [
      {
        stream: 'transactional',
        source: 'email.landing_page.doi',
        sourceId: eventId,
        templateKey: 'email.signup_confirm',
        to: emailNorm,
        subject,
        status: 'queued',
        payload: {
          contactPointId: cp.id,
          topicId: sequence.topic_id,
          orgName,
          topicName,
          preferenceText: topic.preference_text,
          formTitle,
          source: 'origin:web_form',
          consentTextVersion,
        },
      },
    ]);

    const queued = mailRecords[0]?.status === 'queued';
    ctx.audit({
      sequenceId: sequence.id,
      partyId: party.id,
      contactPointId: cp.id,
      enrolled: false,
      pendingConfirmation: queued,
      skippedReason: queued ? 'pending_confirmation' : 'suppressed',
    });
    return {
      enrolled: false,
      pendingConfirmation: queued,
      contactPointId: cp.id,
      enrollmentId: null,
      skippedReason: queued ? 'pending_confirmation' : 'suppressed',
    };
  },
});

export const sequenceCommands = [
  emailSequenceCreate,
  emailSequenceUpdate,
  emailSequenceSubmit,
  emailSequenceDecide,
  emailSequencePause,
  emailSequenceResume,
  emailSequenceEnroll,
  emailSequenceEnrollForCrmTrigger,
  emailSequenceEnrollFromLandingPage,
  emailSequenceStopEnrollment,
  emailSequenceDispatchEnrollment,
];

export const sequenceQueries = [emailSequenceList, emailSequenceGet, emailSequenceRenderContext, emailSequenceFunnel];
