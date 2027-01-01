// SPDX-License-Identifier: AGPL-3.0-only
// Email E7 campaigns: draft/review/R2-approval state machine, four-eyes >500 default, [QC] label,
// test sends to org members, throttled recipient snapshotting and 3-in-24h cap dispatch,
// and 7-day rolling complaint/hard-bounce guard (#544, email plan sections 3.3, 3.6, 3.7, 3.11, 3.12).
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  batchCreateMailMessages,
  countMonthlyBillableOutboundEmails,
  kernelManifest,
  mailAddressHash,
  mailAddressHashes,
  notifyMembers,
  outboundEmailQuotaExceededError,
  suppressedEmailHashes,
  unsubscribedEmails,
  type SoftHardQuota,
} from '@ludy/kernel';
import {
  EMAIL_AB_DEFAULT_SPLIT_PERCENT,
  EMAIL_AB_DEFAULT_WAIT_HOURS,
  EMAIL_AB_MIN_RECIPIENTS,
  EMAIL_AB_VARIANTS,
  EMAIL_CAMPAIGN_TEST_SEND_HOURLY_CAP,
  EMAIL_CAMPAIGN_TEST_SEND_MAX_EXTERNAL,
  EMAIL_DEFAULT_FOUR_EYES_ABOVE,
  EMAIL_MAX_24H_MARKETING_PER_ADDRESS,
  isMailAddress,
  lintEmailCampaignContent,
  lintEmailContent,
  tableWrite,
  vietnamDayBounds,
  vietnamMonth,
  vietnamToday,
  zEmailBlock,
  zEmailCampaignAiPersistDraftCall,
  zEmailCampaignAiPersistRewriteCall,
  zEmailCampaignCloneCall,
  zEmailCampaignCreateCall,
  zEmailCampaignDecideCall,
  zEmailCampaignGetInput,
  zEmailCampaignListInput,
  zEmailCampaignPickWinnerCall,
  zEmailCampaignRefCall,
  zEmailCampaignScheduleCall,
  zEmailCampaignTestSendCall,
  zEmailCampaignUpdateCall,
  zEmailGuardResumeCall,
  zEmailLintInput,
  zEmailMarketingSettingUpdateCall,
  zId,
  type EmailAbPhase,
  type EmailAbVariant,
  type EmailAbWinner,
  type EmailAbWinnerMetric,
  type EmailBlock,
  type EmailByoProvider,
  type EmailCampaign,
  type EmailCampaignAbAnalytics,
  type EmailCampaignAbVariantStats,
  type EmailCampaignAnalytics,
  type EmailCampaignApprovalDecision,
  type EmailCampaignApprovalView,
  type EmailCampaignCounts,
  type EmailCampaignDetail,
  type EmailCampaignLinkAnalytics,
  type EmailCampaignLinkBreakdown,
  type EmailCampaignList,
  type EmailCampaignPauseReason,
  type EmailCampaignRecipientStatus,
  type EmailCampaignRecipientView,
  type EmailCampaignReplyThread,
  type EmailCampaignSkipReason,
  type EmailCampaignStatus,
  type EmailCampaignTestSendResult,
  type EmailGuardPauseReason,
  type EmailLintResult,
  type EmailMarketingGuardMetrics,
  type EmailMarketingSetting,
  type EmailMarketingStatus,
  type EmailTemplateLocale,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { loadAudienceRow, resolveSubscribedAudienceCandidates } from './audiences.ts';
import type { EmailOrgCapDeferReason } from './cap-defer.ts';
import { effectiveSpfInclude, effectiveSpfOk, hasPendingSpfRecheck, resolveFrom, type SenderDomainState } from './domain.ts';
import {
  buildRankedCampaignLinkBreakdown,
  campaignContentHash,
  computeLinkClickShare,
  evaluateAbTestWinner,
  evaluateMarketingGuardRates,
  evaluateWarmupScale,
  extractCampaignOutboundLinks,
  extractEmailDomain,
  lintEmailCampaign,
  normalizeCampaignSubject,
  splitAbTestRecipients,
  warmupYesterdayWindow,
  withoutRemoteImages,
} from './domain/campaigns.ts';
import {
  defaultLegalAddressForPack,
  defaultQcLabelForPack,
  normalizeAndValidateUtmConfig,
  renderEmailTemplate,
  resolveCampaignUtmParams,
  resolveEmailDefaultPublicUrl,
  sampleMergeFields,
  type MarketingFooterContext,
} from './domain/index.ts';
import { emailManifest } from './manifest.ts';
import { mcpLatestDecisions } from './mcp-decisions.ts';
import { readOrgEmailLocale } from './org-locale.ts';
import { EMAIL_MARKETING_GUARD_SOURCES } from './senders.ts';
import { complaintsSupported, defaultMonthlySendCap, deploymentBrandName, deploymentPublicUrl, deploymentSender } from './settings.ts';

const MEMBERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const MAX_CAMPAIGNS_PER_ORG = 500;
// The drafts an AI app made that no person has submitted or cancelled yet (#6454): a looping or prompt-injected client cannot fill the 500 above with drafts,
// since the draft command makes a new one each call and nothing deletes one. Only a person submitting or cancelling a draft frees room (editing one keeps it the AI's).
const MAX_OPEN_AI_DRAFTS_PER_ORG = 50;
const DEFAULT_BATCH_LIMIT = 25;
const DEFAULT_PER_DOMAIN_BATCH = 20;
const MAX_SCHEDULE_AHEAD_MS = 90 * 86_400_000;

const addressOf = (sender: string): string => /<([^<>@\s]+@[^<>\s]+)>\s*$/.exec(sender)?.[1] ?? sender.trim();

function isHumanUser<T extends Pick<QueryContext, 'actor' | 'agent' | 'memberVy'>>(
  ctx: T,
): ctx is T & {
  actor: { type: 'user'; userId: string };
} {
  return ctx.actor.type === 'user' && !ctx.actor.mcp && !ctx.actor.extension && !ctx.agent && !ctx.memberVy;
}

function actorIdentifier(ctx: Pick<CommandContext, 'actor' | 'memberVy'>): string {
  if (ctx.actor.type === 'user') return ctx.actor.userId;
  if (ctx.actor.type === 'agent') return ctx.memberVy?.memberUserId ?? ctx.actor.agentId;
  return '00000000-0000-0000-0000-000000000000';
}

function parseBlocks(raw: unknown): EmailBlock[] {
  const parsed = z.array(zEmailBlock).safeParse(raw);
  return parsed.success ? parsed.data : [];
}

interface CampaignRow {
  id: string;
  name: string;
  topic_id: string;
  audience_id: string;
  locale: EmailTemplateLocale;
  from_local_part: string;
  reply_to: string | null;
  subject: string;
  preheader: string;
  blocks: unknown;
  revision: number;
  content_hash: string;
  status: EmailCampaignStatus;
  ai_drafted: boolean;
  scheduled_at: Date | null;
  started_at: Date | null;
  sent_at: Date | null;
  paused_at: Date | null;
  pause_reason: EmailCampaignPauseReason | null;
  cancelled_at: Date | null;
  recipient_snapshot_done: boolean;
  total_recipients: number;
  queued_count: number;
  skipped_count: number;
  created_by: string;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date;
  ab_enabled: boolean;
  ab_subject_b: string | null;
  ab_preheader_b: string | null;
  ab_split_percent: number | null;
  ab_wait_hours: number | null;
  ab_winner_metric: EmailAbWinnerMetric | null;
  ab_test_started_at: Date | null;
  ab_winner: EmailAbWinner | null;
  ab_winner_decided_at: Date | null;
  ab_winner_reason: string | null;
  utm_enabled: boolean;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_content: string | null;
  open_count: number;
}

const CAMPAIGN_COLS = [
  'c.id',
  'c.name',
  'c.topic_id',
  'c.audience_id',
  'c.locale',
  'c.from_local_part',
  'c.reply_to',
  'c.subject',
  'c.preheader',
  'c.blocks',
  'c.revision',
  'c.content_hash',
  'c.status',
  'c.ai_drafted',
  'c.scheduled_at',
  'c.started_at',
  'c.sent_at',
  'c.paused_at',
  'c.pause_reason',
  'c.cancelled_at',
  'c.recipient_snapshot_done',
  'c.total_recipients',
  'c.queued_count',
  'c.skipped_count',
  'c.created_by',
  'c.updated_by',
  'c.created_at',
  'c.updated_at',
  'c.ab_enabled',
  'c.ab_subject_b',
  'c.ab_preheader_b',
  'c.ab_split_percent',
  'c.ab_wait_hours',
  'c.ab_winner_metric',
  'c.ab_test_started_at',
  'c.ab_winner',
  'c.ab_winner_decided_at',
  'c.ab_winner_reason',
  'c.utm_enabled',
  'c.utm_source',
  'c.utm_medium',
  'c.utm_campaign',
  'c.utm_content',
  'c.open_count',
] as const;

interface MarketingSettingRow {
  id: string;
  qc_label_enabled: boolean;
  four_eyes_above: number;
  four_eyes_enabled: boolean;
  click_tracking_enabled: boolean;
  open_tracking_enabled: boolean;
  monthly_send_cap: number | null;
  api_daily_send_cap: number;
  warmup_daily_cap: number;
  warmup_last_scaled_on: Date | string | null;
  max_daily_cap: number;
  guard_paused_at: Date | null;
  guard_pause_reason: EmailGuardPauseReason | null;
  guard_resumed_at: Date | null;
  guard_resumed_by: string | null;
  guard_resume_reason: string | null;
}

const SETTING_COLS = [
  'id',
  'qc_label_enabled',
  'four_eyes_above',
  'four_eyes_enabled',
  'click_tracking_enabled',
  'open_tracking_enabled',
  'monthly_send_cap',
  'api_daily_send_cap',
  'warmup_daily_cap',
  'warmup_last_scaled_on',
  'max_daily_cap',
  'guard_paused_at',
  'guard_pause_reason',
  'guard_resumed_at',
  'guard_resumed_by',
  'guard_resume_reason',
] as const;

const DEFAULT_SETTING: EmailMarketingSetting = {
  qcLabelEnabled: true,
  fourEyesEnabled: true,
  fourEyesAbove: EMAIL_DEFAULT_FOUR_EYES_ABOVE,
  clickTrackingEnabled: false,
  openTrackingEnabled: false,
  monthlySendCap: null,
  apiDailySendCap: 1000,
  warmupDailyCap: 50,
  maxDailyCap: 1000,
  guardPausedAt: null,
  guardPauseReason: null,
  guardResumedAt: null,
  guardResumeReason: null,
};

function settingView(row: MarketingSettingRow | undefined): EmailMarketingSetting {
  if (!row) return { ...DEFAULT_SETTING };
  return {
    qcLabelEnabled: row.qc_label_enabled,
    fourEyesEnabled: row.four_eyes_enabled,
    fourEyesAbove: row.four_eyes_above,
    clickTrackingEnabled: row.click_tracking_enabled,
    openTrackingEnabled: row.open_tracking_enabled,
    monthlySendCap: row.monthly_send_cap,
    apiDailySendCap: row.api_daily_send_cap,
    warmupDailyCap: row.warmup_daily_cap,
    maxDailyCap: row.max_daily_cap,
    guardPausedAt: row.guard_paused_at ? row.guard_paused_at.toISOString() : null,
    guardPauseReason: row.guard_pause_reason,
    guardResumedAt: row.guard_resumed_at ? row.guard_resumed_at.toISOString() : null,
    guardResumeReason: row.guard_resume_reason,
  };
}

async function readMarketingSettingRow(ctx: Pick<QueryContext, 'orgId' | 'trx'>): Promise<MarketingSettingRow | undefined> {
  return (await ctx.trx
    .selectFrom('ludy_email.marketing_setting')
    .select([...SETTING_COLS])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst()) as MarketingSettingRow | undefined;
}

export async function readMarketingSetting(ctx: Pick<QueryContext, 'orgId' | 'trx'>): Promise<EmailMarketingSetting> {
  const row = await readMarketingSettingRow(ctx);
  if (row) return settingView(row);
  const orgLocale = await readOrgEmailLocale(ctx);
  return {
    ...DEFAULT_SETTING,
    qcLabelEnabled: defaultQcLabelForPack(orgLocale.localizationPack),
  };
}

export async function ensureMarketingSettingForWrite(ctx: Pick<CommandContext, 'orgId' | 'trx'>): Promise<MarketingSettingRow> {
  const existing = (await ctx.trx
    .selectFrom('ludy_email.marketing_setting')
    .select([...SETTING_COLS])
    .where('org_id', '=', ctx.orgId)
    .forUpdate()
    .executeTakeFirst()) as MarketingSettingRow | undefined;
  if (existing) return existing;
  const orgLocale = await readOrgEmailLocale(ctx);
  await ctx.trx
    .insertInto('ludy_email.marketing_setting')
    .values({
      org_id: ctx.orgId,
      qc_label_enabled: defaultQcLabelForPack(orgLocale.localizationPack),
    })
    .onConflict((oc) => oc.column('org_id').doNothing())
    .execute();
  return (await ctx.trx
    .selectFrom('ludy_email.marketing_setting')
    .select([...SETTING_COLS])
    .where('org_id', '=', ctx.orgId)
    .forUpdate()
    .executeTakeFirstOrThrow()) as MarketingSettingRow;
}

function campaignView(
  row: CampaignRow & { topic_name: string; audience_name: string },
  qcLabelEnabled?: boolean,
): EmailCampaign {
  const blocks = parseBlocks(row.blocks);
  return {
    id: row.id,
    name: row.name,
    topicId: row.topic_id,
    topicName: row.topic_name,
    audienceId: row.audience_id,
    audienceName: row.audience_name,
    locale: row.locale,
    fromLocalPart: row.from_local_part,
    replyTo: row.reply_to,
    subject: row.subject,
    preheader: row.preheader,
    blocks,
    revision: row.revision,
    contentHash: row.content_hash,
    status: row.status,
    aiDrafted: row.ai_drafted,
    scheduledAt: row.scheduled_at ? row.scheduled_at.toISOString() : null,
    startedAt: row.started_at ? row.started_at.toISOString() : null,
    sentAt: row.sent_at ? row.sent_at.toISOString() : null,
    pausedAt: row.paused_at ? row.paused_at.toISOString() : null,
    pauseReason: row.pause_reason,
    cancelledAt: row.cancelled_at ? row.cancelled_at.toISOString() : null,
    totalRecipients: row.total_recipients,
    queuedCount: row.queued_count,
    skippedCount: row.skipped_count,
    createdBy: row.created_by,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    abEnabled: row.ab_enabled,
    abSubjectB: row.ab_subject_b,
    abPreheaderB: row.ab_preheader_b,
    abSplitPercent: row.ab_split_percent,
    abWaitHours: row.ab_wait_hours,
    abWinnerMetric: row.ab_winner_metric,
    abTestStartedAt: row.ab_test_started_at ? row.ab_test_started_at.toISOString() : null,
    abWinner: row.ab_winner,
    abWinnerDecidedAt: row.ab_winner_decided_at ? row.ab_winner_decided_at.toISOString() : null,
    abWinnerReason: row.ab_winner_reason,
    utmEnabled: row.utm_enabled,
    utmSource: row.utm_source,
    utmMedium: row.utm_medium,
    utmCampaign: row.utm_campaign,
    utmContent: row.utm_content,
    lintIssues: lintEmailCampaign({
      subject: row.subject,
      preheader: row.preheader,
      blocks,
      ...(qcLabelEnabled !== undefined ? { qcLabelEnabled } : {}),
      ...(row.ab_enabled
        ? {
            abEnabled: true,
            abSubjectB: row.ab_subject_b,
            abPreheaderB: row.ab_preheader_b,
          }
        : {}),
    }),
  };
}

interface NormalizedAbConfig {
  abEnabled: boolean;
  abSubjectB: string | null;
  abPreheaderB: string | null;
  abSplitPercent: number | null;
  abWaitHours: number | null;
  abWinnerMetric: EmailAbWinnerMetric | null;
}

function normalizeAndValidateAbConfig(
  input: {
    abEnabled?: boolean | undefined;
    abSubjectB?: string | null | undefined;
    abPreheaderB?: string | null | undefined;
    abSplitPercent?: number | null | undefined;
    abWaitHours?: number | null | undefined;
    abWinnerMetric?: EmailAbWinnerMetric | null | undefined;
  },
  qcLabelEnabled: boolean,
): NormalizedAbConfig {
  if (!input.abEnabled) {
    return {
      abEnabled: false,
      abSubjectB: null,
      abPreheaderB: null,
      abSplitPercent: null,
      abWaitHours: null,
      abWinnerMetric: null,
    };
  }
  const rawSubjectB = input.abSubjectB?.trim() ?? '';
  if (!rawSubjectB) {
    throw new DomainError('VALIDATION', 422, 'Khi bật thử nghiệm A/B, cần nhập tiêu đề bản B');
  }
  const abSubjectB = normalizeCampaignSubject(rawSubjectB, qcLabelEnabled);
  if (abSubjectB.length > 240) {
    throw new DomainError('VALIDATION', 422, 'Tiêu đề bản B sau khi gắn nhãn [QC] không được vượt quá 240 ký tự');
  }
  const rawPreheaderB = input.abPreheaderB?.trim() ?? '';
  const abPreheaderB = rawPreheaderB.length > 0 ? rawPreheaderB : null;
  if (abPreheaderB && abPreheaderB.length > 240) {
    throw new DomainError('VALIDATION', 422, 'Dòng xem trước bản B không được vượt quá 240 ký tự');
  }
  const abSplitPercent = input.abSplitPercent ?? EMAIL_AB_DEFAULT_SPLIT_PERCENT;
  const abWaitHours = input.abWaitHours ?? EMAIL_AB_DEFAULT_WAIT_HOURS;
  const abWinnerMetric: EmailAbWinnerMetric = input.abWinnerMetric ?? 'clicks';
  return {
    abEnabled: true,
    abSubjectB,
    abPreheaderB,
    abSplitPercent,
    abWaitHours,
    abWinnerMetric,
  };
}

function requireValidUtmConfig(input: {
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

async function loadCampaignWithNames(
  ctx: Pick<QueryContext, 'orgId' | 'trx'>,
  id: string,
  lock = false,
): Promise<(CampaignRow & { topic_name: string; audience_name: string }) | undefined> {
  let q = ctx.trx
    .selectFrom('ludy_email.campaign as c')
    .innerJoin('ludy_email.topic as tp', (j) => j.onRef('tp.org_id', '=', 'c.org_id').onRef('tp.id', '=', 'c.topic_id'))
    .innerJoin('ludy_email.audience as au', (j) => j.onRef('au.org_id', '=', 'c.org_id').onRef('au.id', '=', 'c.audience_id'))
    .select([...CAMPAIGN_COLS, 'tp.name as topic_name', 'au.name as audience_name'])
    .where('c.org_id', '=', ctx.orgId)
    .where('c.id', '=', id);
  if (lock) {
    q = q.forUpdate('c');
  }
  return (await q.executeTakeFirst()) as (CampaignRow & { topic_name: string; audience_name: string }) | undefined;
}

export async function resolveOrgMarketingFrom(
  ctx: Pick<QueryContext, 'orgId' | 'trx'>,
  localPart: string,
  replyTo: string | null,
): Promise<
  | {
      ok: true;
      orgName: string;
      address: string;
      name: string;
      replyTo: string | null;
      domain: string;
      senderDomainId: string | null;
      dkimSelector: string | null;
    }
  | { ok: false; orgName: string; spfRecheckPending: boolean }
> {
  const tenant = await ctx.trx.selectFrom('ludy_kernel.tenant').select(['name']).where('org_id', '=', ctx.orgId).executeTakeFirst();
  const orgName = tenant?.name ?? '';
  const rows = await ctx.trx
    .selectFrom('ludy_email.sender_domain')
    .select(['id', 'domain', 'status', 'is_default', 'checked_at', 'spf_ok', 'spf_checked_include', 'dkim_ok', 'dkim_selector', 'dmarc_present'])
    .where('org_id', '=', ctx.orgId)
    .orderBy('domain', 'asc')
    .execute();
  const settingRow = await ctx.trx
    .selectFrom('ludy_email.marketing_setting')
    .select(['byo_provider'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  const byoProvider = (settingRow?.byo_provider as EmailByoProvider | null | undefined) ?? null;
  const spfInclude = effectiveSpfInclude(byoProvider);
  const domains: SenderDomainState[] = rows.map((r) => ({
    domain: r.domain,
    status: r.status,
    isDefault: r.is_default,
    spfOk: effectiveSpfOk({
      checkedAt: r.checked_at,
      spfOk: r.spf_ok,
      spfCheckedInclude: r.spf_checked_include,
      effectiveInclude: spfInclude,
      hasByoProvider: byoProvider !== null,
    }),
    dkimOk: r.dkim_ok,
    dmarcPresent: r.dmarc_present,
  }));
  const fallback = deploymentSender();
  const decision = resolveFrom(
    {
      stream: 'marketing',
      orgName,
      orgReplyTo: replyTo,
      localPart,
      deploymentFrom: fallback ? addressOf(fallback) : '',
      domains,
    },
    spfInclude,
  );
  if (!decision.ok || !decision.domain) {
    return {
      ok: false,
      orgName,
      spfRecheckPending: hasPendingSpfRecheck(
        rows.map((r) => ({
          status: r.status,
          checkedAt: r.checked_at,
          spfOk: r.spf_ok,
          spfCheckedInclude: r.spf_checked_include,
          dkimOk: r.dkim_ok,
          dmarcPresent: r.dmarc_present,
        })),
        spfInclude,
        byoProvider !== null,
      ),
    };
  }
  const matched = rows.find((r) => r.domain === decision.domain);
  return {
    ok: true,
    orgName,
    address: decision.address,
    name: decision.name,
    replyTo: decision.replyTo,
    domain: decision.domain,
    senderDomainId: matched?.id ?? null,
    dkimSelector: matched?.dkim_selector ?? null,
  };
}

async function hasIndependentSecondApprover(
  ctx: Pick<QueryContext, 'orgId' | 'trx' | 'actor'>,
  campaign: Pick<CampaignRow, 'id' | 'revision' | 'content_hash' | 'created_by' | 'updated_by'>,
): Promise<boolean> {
  if (ctx.actor.type === 'system') {
    const { rows } = await sql<{ ok: boolean }>`
      SELECT ludy_email.campaign_has_independent_approver(${campaign.id}::uuid) AS ok`.execute(ctx.trx);
    return rows[0]?.ok === true;
  }
  const approvals = await ctx.trx
    .selectFrom('ludy_email.campaign_approval')
    .select('decided_by')
    .where('org_id', '=', ctx.orgId)
    .where('campaign_id', '=', campaign.id)
    .where('revision', '=', campaign.revision)
    .where('content_hash', '=', campaign.content_hash)
    .where('decision', '=', 'approved')
    .execute();
  return approvals.some((a) => a.decided_by !== campaign.created_by && a.decided_by !== campaign.updated_by);
}

async function computeEstimatedEligibleCount(
  ctx: Pick<QueryContext, 'orgId' | 'trx' | 'query' | 'installed' | 'appEnabled'>,
  audienceId: string,
  topicId: string,
): Promise<number> {
  const audience = await loadAudienceRow(ctx, audienceId);
  const candidates = await resolveSubscribedAudienceCandidates(ctx, audience, topicId);
  if (candidates.length === 0) return 0;
  const hashesByEmail = await mailAddressHashes(
    ctx,
    candidates.map((c) => c.email),
  );
  const uniqueHashes = [...new Set(hashesByEmail.values())];
  const suppressed = new Set<string>();
  if (uniqueHashes.length > 0) {
    const sups = await ctx.trx
      .selectFrom('ludy_kernel.mail_suppression')
      .select('to_hash')
      .where('org_id', '=', ctx.orgId)
      .where('to_hash', 'in', uniqueHashes)
      // A follow-up email stop (scope `followup`, #12178) is no bar to a campaign (#12195): only `all`, `marketing` and a scope not known here block.
      .where('scope', '<>', 'followup')
      .where('lifted_at', 'is', null)
      .execute();
    for (const s of sups) suppressed.add(s.to_hash);
  }
  return candidates.filter((c) => {
    const h = hashesByEmail.get(c.email);
    return !h || !suppressed.has(h);
  }).length;
}

async function computeGuardMetrics(
  ctx: Pick<QueryContext, 'orgId' | 'trx'>,
  setting: EmailMarketingSetting,
  now: Date,
): Promise<{
  metrics: EmailMarketingGuardMetrics;
  breached: boolean;
  pauseReason: EmailGuardPauseReason | null;
}> {
  const sevenDaysAgo = new Date(now.getTime() - 7 * 86_400_000);
  const resumedAt = setting.guardResumedAt ? new Date(setting.guardResumedAt) : null;
  const windowStart = resumedAt && resumedAt.getTime() > sevenDaysAgo.getTime() ? resumedAt : sevenDaysAgo;

  const { rows: sentRows } = await sql<{ sent_cnt: string }>`
    SELECT pg_catalog.count(*)::text AS sent_cnt
      FROM ludy_kernel.mail_message m
     WHERE m.org_id = ${ctx.orgId}::uuid
       AND m.stream = 'marketing'
       AND m.source = ANY(${[...EMAIL_MARKETING_GUARD_SOURCES]}::text[])
       AND m.status IN ('sent', 'delivered', 'bounced', 'complained')
       AND COALESCE(m.sent_at, m.created_at) >= ${windowStart}`.execute(ctx.trx);

  const { rows: evRows } = await sql<{ complaints: string; hard_bounces: string }>`
    SELECT
      pg_catalog.count(DISTINCT CASE WHEN e.kind = 'complaint' THEN e.message_id END)::text AS complaints,
      pg_catalog.count(DISTINCT CASE WHEN e.kind = 'bounce_hard' THEN e.message_id END)::text AS hard_bounces
      FROM ludy_kernel.mail_event e
      JOIN ludy_kernel.mail_message m ON m.org_id = e.org_id AND m.id = e.message_id
     WHERE e.org_id = ${ctx.orgId}::uuid
       AND m.stream = 'marketing'
       AND m.source = ANY(${[...EMAIL_MARKETING_GUARD_SOURCES]}::text[])
       AND COALESCE(m.sent_at, m.created_at) >= ${windowStart}
       AND e.occurred_at >= ${windowStart}
       AND e.kind IN ('complaint', 'bounce_hard')`.execute(ctx.trx);

  const todayStr = vietnamToday(now);
  const { start: todayStart, end: todayEnd } = vietnamDayBounds(todayStr);
  const { rows: todayRows } = await sql<{ today_cnt: string }>`
    SELECT pg_catalog.count(*)::text AS today_cnt
      FROM ludy_kernel.mail_message m
     WHERE m.org_id = ${ctx.orgId}::uuid
       AND m.stream = 'marketing'
       AND m.source = ANY(${[...EMAIL_MARKETING_GUARD_SOURCES]}::text[])
       AND m.status IN ('queued', 'sending', 'sent', 'delivered', 'bounced', 'complained', 'ambiguous')
       AND m.created_at >= ${todayStart}
       AND m.created_at < ${todayEnd}`.execute(ctx.trx);

  const monthStart = vietnamDayBounds(`${vietnamMonth(now)}-01`).start;
  const nextMonthStart = vietnamDayBounds(`${vietnamMonth(new Date(monthStart.getTime() + 32 * 86_400_000))}-01`).start;
  const { rows: monthRows } = await sql<{ month_cnt: string }>`
    SELECT pg_catalog.count(*)::text AS month_cnt
      FROM ludy_kernel.mail_message m
     WHERE m.org_id = ${ctx.orgId}::uuid
       AND m.stream = 'marketing'
       AND m.source = ANY(${[...EMAIL_MARKETING_GUARD_SOURCES]}::text[])
       AND m.status IN ('queued', 'sending', 'sent', 'delivered', 'bounced', 'complained', 'ambiguous')
       AND m.created_at >= ${monthStart}
       AND m.created_at < ${nextMonthStart}`.execute(ctx.trx);

  const sentCount = Number(sentRows[0]?.sent_cnt ?? '0');
  const complaintCount = Number(evRows[0]?.complaints ?? '0');
  const hardBounceCount = Number(evRows[0]?.hard_bounces ?? '0');
  const sentToday = Number(todayRows[0]?.today_cnt ?? '0');
  const sentThisMonth = Number(monthRows[0]?.month_cnt ?? '0');
  const { rows: apiTodayRows } = await sql<{ cnt: number }>`
    SELECT ludy_email.api_daily_usage_today() AS cnt
  `.execute(ctx.trx);
  const apiDailySentToday = Number(apiTodayRows[0]?.cnt ?? 0);
  const evalResult = evaluateMarketingGuardRates({ sentCount, complaintCount, hardBounceCount });
  const byoSettingRow = await ctx.trx
    .selectFrom('ludy_email.marketing_setting')
    .select(['byo_complaints_supported'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  const byoComplaints = byoSettingRow?.byo_complaints_supported ?? null;

  return {
    metrics: {
      windowDays: 7,
      sentCount,
      complaintCount,
      hardBounceCount,
      complaintRate: evalResult.complaintRate,
      hardBounceRate: evalResult.hardBounceRate,
      sentToday,
      effectiveDailyCap: Math.min(setting.warmupDailyCap, setting.maxDailyCap),
      sentThisMonth,
      effectiveMonthlyCap: setting.monthlySendCap ?? defaultMonthlySendCap(),
      apiDailySentToday,
      complaintsSupported: byoComplaints !== null ? byoComplaints : complaintsSupported(),
    },
    breached: evalResult.breached,
    pauseReason: evalResult.reason,
  };
}

// Per-invocation WeakMap carrying pre-resolved commercial outbound email quota into email commands without holding
// DB locks during network fetches, avoiding global mutable state and AsyncLocalStorage.
const contextEmailQuotas = new WeakMap<CommandContext, SoftHardQuota | null>();

export function setContextEmailQuota(ctx: CommandContext, quota: SoftHardQuota | null): void {
  contextEmailQuotas.set(ctx, quota);
}

export function getContextEmailQuota(ctx: CommandContext): SoftHardQuota | null {
  return contextEmailQuotas.get(ctx) ?? null;
}

export async function isOrgEmailDeferActive(
  ctx: CommandContext,
  reason: EmailOrgCapDeferReason,
  now: Date,
): Promise<boolean> {
  const setting = await readMarketingSetting(ctx);
  if (reason === 'guard_paused') {
    return setting.guardPausedAt !== null;
  }
  if (reason === 'daily_cap') {
    const effectiveDailyCap = Math.min(setting.warmupDailyCap, setting.maxDailyCap);
    const { start: todayStart, end: todayEnd } = vietnamDayBounds(vietnamToday(now));
    const { rows } = await sql<{ cnt: string }>`
      SELECT pg_catalog.count(*)::text AS cnt
        FROM ludy_kernel.mail_message m
       WHERE m.org_id = ${ctx.orgId}::uuid
         AND m.stream = 'marketing'
         AND m.source = ANY(${[...EMAIL_MARKETING_GUARD_SOURCES]}::text[])
         AND m.status IN ('queued', 'sending', 'sent', 'delivered', 'bounced', 'complained', 'ambiguous')
         AND m.created_at >= ${todayStart}
         AND m.created_at < ${todayEnd}`.execute(ctx.trx);
    return Number(rows[0]?.cnt ?? '0') >= effectiveDailyCap;
  }
  const commercialQuota = getContextEmailQuota(ctx);
  if (commercialQuota && commercialQuota.hard !== null) {
    const commercialUsed = await countMonthlyBillableOutboundEmails(ctx.trx, ctx.orgId, now, { includeQueued: true });
    if (commercialUsed >= commercialQuota.hard) {
      return true;
    }
  }
  const effectiveMonthlyCap = setting.monthlySendCap ?? defaultMonthlySendCap();
  const monthStart = vietnamDayBounds(`${vietnamMonth(now)}-01`).start;
  const nextMonthStart = vietnamDayBounds(`${vietnamMonth(new Date(monthStart.getTime() + 32 * 86_400_000))}-01`).start;
  const { rows } = await sql<{ cnt: string }>`
    SELECT pg_catalog.count(*)::text AS cnt
      FROM ludy_kernel.mail_message m
     WHERE m.org_id = ${ctx.orgId}::uuid
       AND m.stream = 'marketing'
       AND m.source = ANY(${[...EMAIL_MARKETING_GUARD_SOURCES]}::text[])
       AND m.status IN ('queued', 'sending', 'sent', 'delivered', 'bounced', 'complained', 'ambiguous')
       AND m.created_at >= ${monthStart}
       AND m.created_at < ${nextMonthStart}`.execute(ctx.trx);
  return Number(rows[0]?.cnt ?? '0') >= effectiveMonthlyCap;
}

export async function progressWarmupIfDueInTx(
  ctx: CommandContext,
  now: Date,
): Promise<{
  settingRow: MarketingSettingRow;
  warmupDailyCap: number;
  effectiveDailyCap: number;
  scaled: boolean;
}> {
  const settingRow = await ensureMarketingSettingForWrite(ctx);
  const todayStr = vietnamToday(now);
  const lastScaled =
    settingRow.warmup_last_scaled_on instanceof Date
      ? settingRow.warmup_last_scaled_on.toISOString().slice(0, 10)
      : settingRow.warmup_last_scaled_on;
  let effectiveWarmupCap = settingRow.warmup_daily_cap;
  let scaled = false;

  if ((!lastScaled || lastScaled < todayStr) && settingRow.warmup_daily_cap < settingRow.max_daily_cap) {
    const { start: yesterdayStart, end: todayStart } = warmupYesterdayWindow(now);
    const { rows: prevRows } = await sql<{
      sent_cnt: string;
      complaints: string;
      hard_bounces: string;
    }>`
      SELECT
        pg_catalog.count(DISTINCT m.id)::text AS sent_cnt,
        pg_catalog.count(DISTINCT CASE WHEN e.kind = 'complaint' OR m.status = 'complained' THEN m.id END)::text AS complaints,
        pg_catalog.count(DISTINCT CASE WHEN e.kind = 'bounce_hard' OR m.status = 'bounced' THEN m.id END)::text AS hard_bounces
        FROM ludy_kernel.mail_message m
        LEFT JOIN ludy_kernel.mail_event e
          ON e.org_id = m.org_id
         AND e.message_id = m.id
         AND e.kind IN ('complaint', 'bounce_hard')
       WHERE m.org_id = ${ctx.orgId}::uuid
         AND m.stream = 'marketing'
         AND m.source = ANY(${[...EMAIL_MARKETING_GUARD_SOURCES]}::text[])
         AND m.status IN ('sent', 'delivered', 'bounced', 'complained')
         AND COALESCE(m.sent_at, m.created_at) >= ${yesterdayStart}
         AND COALESCE(m.sent_at, m.created_at) < ${todayStart}`.execute(ctx.trx);
    const decision = evaluateWarmupScale({
      currentWarmupCap: settingRow.warmup_daily_cap,
      maxDailyCap: settingRow.max_daily_cap,
      yesterdaySentCount: Number(prevRows[0]?.sent_cnt ?? '0'),
      yesterdayHardBounceCount: Number(prevRows[0]?.hard_bounces ?? '0'),
      yesterdayComplaintCount: Number(prevRows[0]?.complaints ?? '0'),
    });
    if (decision.shouldScale) {
      effectiveWarmupCap = decision.nextCap;
      scaled = true;
      await ctx.trx
        .updateTable('ludy_email.marketing_setting')
        .set({
          warmup_daily_cap: effectiveWarmupCap,
          warmup_last_scaled_on: todayStr,
          updated_at: now,
        })
        .where('org_id', '=', ctx.orgId)
        .execute();
    } else {
      // Record today's Vietnam date even when yesterday did not qualify so subsequent
      // campaign, journey, and sequence dispatches do not re-scan yesterday's mail while
      // holding the marketing_setting FOR UPDATE lock (#13215).
      await ctx.trx
        .updateTable('ludy_email.marketing_setting')
        .set({ warmup_last_scaled_on: todayStr, updated_at: now })
        .where('org_id', '=', ctx.orgId)
        .execute();
    }
  } else if (!lastScaled) {
    await ctx.trx
      .updateTable('ludy_email.marketing_setting')
      .set({ warmup_last_scaled_on: todayStr, updated_at: now })
      .where('org_id', '=', ctx.orgId)
      .execute();
  }

  const updatedSettingRow: MarketingSettingRow =
    scaled || !lastScaled || lastScaled < todayStr
      ? {
          ...settingRow,
          warmup_daily_cap: effectiveWarmupCap,
          warmup_last_scaled_on: todayStr,
        }
      : settingRow;

  return {
    settingRow: updatedSettingRow,
    warmupDailyCap: effectiveWarmupCap,
    effectiveDailyCap: Math.min(effectiveWarmupCap, settingRow.max_daily_cap),
    scaled,
  };
}

export async function enforceMarketingGuardInTx(
  ctx: CommandContext,
  now: Date,
): Promise<{ paused: boolean; status: EmailMarketingStatus }> {
  const row = await ensureMarketingSettingForWrite(ctx);
  let current = settingView(row);
  let evaluated = await computeGuardMetrics(ctx, current, now);

  if (row.guard_paused_at === null && evaluated.breached && evaluated.pauseReason) {
    const complaintRateFixed = Math.min(1, Math.max(0, Number(evaluated.metrics.complaintRate.toFixed(5))));
    const bounceRateFixed = Math.min(1, Math.max(0, Number(evaluated.metrics.hardBounceRate.toFixed(5))));
    await sql`SELECT ludy_email.marketing_guard_pause(
      ${now.toISOString()}::timestamptz,
      ${evaluated.pauseReason},
      ${String(complaintRateFixed)}::numeric,
      ${String(bounceRateFixed)}::numeric
    )`.execute(ctx.trx);
    const updatedRow = await readMarketingSettingRow(ctx);
    if (!updatedRow) {
      throw new Error(`Missing ludy_email.marketing_setting row for org ${ctx.orgId}`);
    }

    await ctx.trx
      .updateTable('ludy_email.campaign')
      .set({
        status: 'paused',
        paused_at: now,
        pause_reason: 'guard',
        updated_at: now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('status', 'in', ['scheduled', 'sending'])
      .execute();

    const managers = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select('user_id')
      .where('org_id', '=', ctx.orgId)
      .where('role', 'in', ['owner', 'admin'])
      .execute();
    if (managers.length > 0) {
      await notifyMembers(ctx, {
        kind: 'email.guard_paused',
        users: managers.map((m) => m.user_id),
        key: `email_guard_paused:${ctx.orgId}:${now.toISOString().slice(0, 13)}`,
        required: true,
        detail: {
          reason: evaluated.pauseReason,
          complaintRate: String(complaintRateFixed),
          hardBounceRate: String(bounceRateFixed),
        },
      });
    }

    current = settingView(updatedRow);
    evaluated = await computeGuardMetrics(ctx, current, now);
    ctx.audit({
      event: 'marketing_guard_paused',
      pauseReason: evaluated.pauseReason,
      complaintRate: complaintRateFixed,
      hardBounceRate: bounceRateFixed,
    });
    return { paused: true, status: { setting: current, metrics: evaluated.metrics } };
  }

  return {
    paused: row.guard_paused_at !== null,
    status: { setting: current, metrics: evaluated.metrics },
  };
}

const emptyAbVariantStats = (): EmailCampaignAbVariantStats => ({
  total: 0,
  sent: 0,
  delivered: 0,
  bounced: 0,
  clicked: 0,
  unsubscribed: 0,
});

async function computeAbVariantAnalytics(
  ctx: Pick<QueryContext, 'orgId' | 'trx'>,
  campaignId: string,
): Promise<EmailCampaignAbAnalytics> {
  const variantA = emptyAbVariantStats();
  const variantB = emptyAbVariantStats();
  const remainder = emptyAbVariantStats();
  const bucketOf = (phase: string | null, variant: string | null): EmailCampaignAbVariantStats | null => {
    if (phase === 'test' && variant === 'A') return variantA;
    if (phase === 'test' && variant === 'B') return variantB;
    if (phase === 'remainder') return remainder;
    return null;
  };

  const { rows: deliveryRows } = await sql<{
    ab_phase: string | null;
    ab_variant: string | null;
    total_cnt: string;
    sent_cnt: string;
    delivered_cnt: string;
    bounced_cnt: string;
  }>`
    SELECT
      r.ab_phase,
      r.ab_variant,
      pg_catalog.count(DISTINCT r.id)::text AS total_cnt,
      pg_catalog.count(DISTINCT CASE WHEN m.status IN ('sent', 'delivered', 'bounced', 'complained') OR r.status IN ('sent', 'delivered', 'bounced', 'complained') THEN r.id END)::text AS sent_cnt,
      pg_catalog.count(DISTINCT CASE WHEN e.kind = 'delivered' OR m.status = 'delivered' OR r.status = 'delivered' THEN r.id END)::text AS delivered_cnt,
      pg_catalog.count(DISTINCT CASE WHEN e.kind IN ('bounce_hard', 'bounce_soft') OR m.status = 'bounced' OR r.status = 'bounced' THEN r.id END)::text AS bounced_cnt
      FROM ludy_email.campaign_recipient r
      LEFT JOIN ludy_kernel.mail_message m
        ON m.org_id = r.org_id
       AND m.id = r.mail_message_id
      LEFT JOIN ludy_kernel.mail_event e
        ON e.org_id = m.org_id
       AND e.message_id = m.id
       AND e.kind IN ('delivered', 'bounce_hard', 'bounce_soft')
     WHERE r.org_id = ${ctx.orgId}::uuid
       AND r.campaign_id = ${campaignId}::uuid
       AND r.ab_phase IS NOT NULL
     GROUP BY r.ab_phase, r.ab_variant`.execute(ctx.trx);

  for (const row of deliveryRows) {
    const bucket = bucketOf(row.ab_phase, row.ab_variant);
    if (!bucket) continue;
    bucket.total += Number(row.total_cnt ?? '0');
    bucket.sent += Number(row.sent_cnt ?? '0');
    bucket.delivered += Number(row.delivered_cnt ?? '0');
    bucket.bounced += Number(row.bounced_cnt ?? '0');
  }

  const { rows: unsubRows } = await sql<{
    ab_phase: string | null;
    ab_variant: string | null;
    unsub_cnt: string;
  }>`
    SELECT
      r.ab_phase,
      r.ab_variant,
      pg_catalog.count(DISTINCT r.contact_point_id)::text AS unsub_cnt
      FROM ludy_email.campaign_recipient r
      JOIN ludy_email.consent_event ce
        ON ce.org_id = r.org_id
       AND ce.contact_point_id = r.contact_point_id
     WHERE r.org_id = ${ctx.orgId}::uuid
       AND r.campaign_id = ${campaignId}::uuid
       AND r.ab_phase IS NOT NULL
       AND r.mail_message_id IS NOT NULL
       AND ce.action = 'opt_out'
       AND ce.evidence ? 'mailId'
       AND (ce.evidence->>'mailId') = r.mail_message_id::text
     GROUP BY r.ab_phase, r.ab_variant`.execute(ctx.trx);

  for (const row of unsubRows) {
    const bucket = bucketOf(row.ab_phase, row.ab_variant);
    if (!bucket) continue;
    bucket.unsubscribed += Number(row.unsub_cnt ?? '0');
  }

  const { rows: clickRows } = await sql<{ ab_variant: string; clicks: string }>`
    SELECT ab_variant, COALESCE(pg_catalog.sum(click_count), 0)::text AS clicks
      FROM ludy_email.campaign_link
     WHERE org_id = ${ctx.orgId}::uuid
       AND campaign_id = ${campaignId}::uuid
       AND ab_variant IN ('A', 'B', 'winner')
     GROUP BY ab_variant`.execute(ctx.trx);

  for (const row of clickRows) {
    const clicks = Number(row.clicks ?? '0');
    if (row.ab_variant === 'A') variantA.clicked += clicks;
    else if (row.ab_variant === 'B') variantB.clicked += clicks;
    else if (row.ab_variant === 'winner') remainder.clicked += clicks;
  }

  return { variantA, variantB, remainder };
}

async function computeCampaignAnalytics(
  ctx: Pick<QueryContext, 'orgId' | 'trx'>,
  campaignId: string,
  opts: {
    clickTrackingEnabled: boolean;
    openTrackingEnabled: boolean;
    openCount: number;
    abEnabled?: boolean;
  },
): Promise<EmailCampaignAnalytics> {
  const { rows: mailAggRows } = await sql<{
    sent_cnt: string;
    delivered_cnt: string;
    hard_bounced_cnt: string;
    soft_bounced_cnt: string;
    bounced_cnt: string;
    complained_cnt: string;
  }>`
    SELECT
      pg_catalog.count(DISTINCT CASE WHEN m.status IN ('sent', 'delivered', 'bounced', 'complained') THEN m.id END)::text AS sent_cnt,
      pg_catalog.count(DISTINCT CASE WHEN e.kind = 'delivered' OR m.status = 'delivered' THEN m.id END)::text AS delivered_cnt,
      pg_catalog.count(DISTINCT CASE WHEN e.kind = 'bounce_hard' OR m.status = 'bounced' THEN m.id END)::text AS hard_bounced_cnt,
      pg_catalog.count(DISTINCT CASE WHEN e.kind = 'bounce_soft' THEN m.id END)::text AS soft_bounced_cnt,
      pg_catalog.count(DISTINCT CASE WHEN e.kind IN ('bounce_hard', 'bounce_soft') OR m.status = 'bounced' THEN m.id END)::text AS bounced_cnt,
      pg_catalog.count(DISTINCT CASE WHEN e.kind = 'complaint' OR m.status = 'complained' THEN m.id END)::text AS complained_cnt
      FROM ludy_kernel.mail_message m
      LEFT JOIN ludy_kernel.mail_event e
        ON e.org_id = m.org_id
       AND e.message_id = m.id
       AND e.kind IN ('delivered', 'bounce_hard', 'bounce_soft', 'complaint')
     WHERE m.org_id = ${ctx.orgId}::uuid
       AND m.stream = 'marketing'
       AND m.source = 'email.campaign'
       AND m.source_id = ${campaignId}::uuid`.execute(ctx.trx);

  const { rows: unsubRows } = await sql<{ unsub_cnt: string }>`
    SELECT pg_catalog.count(DISTINCT r.contact_point_id)::text AS unsub_cnt
      FROM ludy_email.campaign_recipient r
      JOIN ludy_email.consent_event ce
        ON ce.org_id = r.org_id
       AND ce.contact_point_id = r.contact_point_id
     WHERE r.org_id = ${ctx.orgId}::uuid
       AND r.campaign_id = ${campaignId}::uuid
       AND r.mail_message_id IS NOT NULL
       AND ce.action = 'opt_out'
       AND ce.evidence ? 'mailId'
       AND (ce.evidence->>'mailId') = r.mail_message_id::text`.execute(ctx.trx);

  const { rows: clickTotalRows } = await sql<{ total_clicks: string }>`
    SELECT COALESCE(pg_catalog.sum(click_count), 0)::text AS total_clicks
      FROM ludy_email.campaign_link
     WHERE org_id = ${ctx.orgId}::uuid
       AND campaign_id = ${campaignId}::uuid`.execute(ctx.trx);

  const { rows: linkRows } = await sql<{
    id: string;
    revision: number;
    target_url: string;
    click_count: string;
    last_clicked_at: Date | null;
  }>`
    SELECT
      (pg_catalog.min(id::text))::uuid AS id,
      revision,
      target_url,
      COALESCE(pg_catalog.sum(click_count), 0)::text AS click_count,
      pg_catalog.max(last_clicked_at) AS last_clicked_at
      FROM ludy_email.campaign_link
     WHERE org_id = ${ctx.orgId}::uuid
       AND campaign_id = ${campaignId}::uuid
     GROUP BY revision, target_url
     ORDER BY pg_catalog.sum(click_count) DESC, pg_catalog.min(created_at) ASC, pg_catalog.min(id::text) ASC
     LIMIT 200`.execute(ctx.trx);

  const agg = mailAggRows[0];
  const totalClicks = Number(clickTotalRows[0]?.total_clicks ?? '0');
  const links: EmailCampaignLinkAnalytics[] = linkRows.map((l) => {
    const clickCount = Number(l.click_count ?? '0');
    return {
      id: l.id,
      revision: Number(l.revision),
      targetUrl: l.target_url,
      clickCount,
      clickShare: computeLinkClickShare(clickCount, totalClicks),
      lastClickedAt: l.last_clicked_at ? new Date(l.last_clicked_at).toISOString() : null,
    };
  });

  const { rows: replyCountRows } = await sql<{ reply_cnt: string }>`
    SELECT pg_catalog.count(*)::text AS reply_cnt
      FROM ludy_kernel.conversation
     WHERE org_id = ${ctx.orgId}::uuid
       AND kind = 'email'
       AND campaign_id = ${campaignId}::uuid`.execute(ctx.trx);

  const { rows: replyRows } = await sql<{
    conversation_id: string;
    subject: string | null;
    status: string;
    last_inbound_at: Date | null;
    contact_name: string | null;
    contact_address: string | null;
    preview: string | null;
    suppression_proposal_id: string | null;
    suppression_proposal_status: string | null;
  }>`
    SELECT
      c.id AS conversation_id,
      c.subject,
      c.status,
      c.last_inbound_at,
      i.display_name AS contact_name,
      i.external_user_id AS contact_address,
      (
        SELECT pg_catalog.left(m.body, 400)
        FROM ludy_kernel.conversation_message m
        WHERE m.org_id = c.org_id
          AND m.conversation_id = c.id
          AND m.direction = 'in'
          AND m.platform_removed_at IS NULL
        ORDER BY m.seq DESC
        LIMIT 1
      ) AS preview,
      sp.id AS suppression_proposal_id,
      sp.status AS suppression_proposal_status
    FROM ludy_kernel.conversation c
    LEFT JOIN ludy_kernel.conversation_identity i
      ON i.org_id = c.org_id
     AND i.id = c.identity_id
     AND i.erased_at IS NULL
    LEFT JOIN LATERAL (
      SELECT p.id, p.status
      FROM ludy_kernel.proposal p
      WHERE p.org_id = c.org_id
        AND p.command = 'email.reply.suppress_approved'
        AND p.payload ->> 'conversationId' = c.id::text
      ORDER BY p.created_at DESC, p.id DESC
      LIMIT 1
    ) sp ON TRUE
    WHERE c.org_id = ${ctx.orgId}::uuid
      AND c.kind = 'email'
      AND c.campaign_id = ${campaignId}::uuid
    ORDER BY c.last_inbound_at DESC NULLS LAST, c.id DESC
    LIMIT 50`.execute(ctx.trx);

  const replies: EmailCampaignReplyThread[] = replyRows.map((r) => {
    const flatPreview = (r.preview ?? '').replace(/\s+/g, ' ').trim();
    const preview = flatPreview.length <= 200 ? flatPreview : `${flatPreview.slice(0, 199)}…`;
    return {
      conversationId: r.conversation_id,
      contactName: r.contact_name,
      contactEmail: r.contact_address,
      subject: r.subject,
      preview,
      status: r.status === 'new' || r.status === 'pending' || r.status === 'resolved' ? r.status : 'new',
      lastInboundAt: r.last_inbound_at ? new Date(r.last_inbound_at).toISOString() : null,
      suppressionProposalId: r.suppression_proposal_id,
      suppressionStatus: (r.suppression_proposal_status as EmailCampaignReplyThread['suppressionStatus']) ?? null,
    };
  });

  const ab = opts.abEnabled ? await computeAbVariantAnalytics(ctx, campaignId) : null;

  return {
    sentCount: Number(agg?.sent_cnt ?? '0'),
    deliveredCount: Number(agg?.delivered_cnt ?? '0'),
    bouncedCount: Number(agg?.bounced_cnt ?? '0'),
    hardBouncedCount: Number(agg?.hard_bounced_cnt ?? '0'),
    softBouncedCount: Number(agg?.soft_bounced_cnt ?? '0'),
    complainedCount: Number(agg?.complained_cnt ?? '0'),
    unsubscribedCount: Number(unsubRows[0]?.unsub_cnt ?? '0'),
    replyCount: Number(replyCountRows[0]?.reply_cnt ?? '0'),
    replies,
    clickTrackingEnabled: opts.clickTrackingEnabled,
    totalClicks,
    openTrackingEnabled: opts.openTrackingEnabled,
    openCount: Math.max(0, Number(opts.openCount ?? 0)),
    links,
    ...(ab ? { ab } : {}),
  };
}

async function buildCampaignDetail(
  ctx: Pick<QueryContext, 'orgId' | 'trx' | 'actor' | 'agent' | 'memberVy' | 'query' | 'installed' | 'appEnabled'>,
  row: CampaignRow & { topic_name: string; audience_name: string },
): Promise<EmailCampaignDetail> {
  const setting = await readMarketingSetting(ctx);
  const estimatedEligibleCount =
    row.recipient_snapshot_done && row.total_recipients > 0
      ? row.total_recipients
      : await computeEstimatedEligibleCount(ctx, row.audience_id, row.topic_id);
  const fourEyesRequired = setting.fourEyesEnabled && estimatedEligibleCount > setting.fourEyesAbove;

  const approvals: EmailCampaignApprovalView[] = [];
  if (isHumanUser(ctx)) {
    const appRows = await ctx.trx
      .selectFrom('ludy_email.campaign_approval')
      .select(['id', 'campaign_id', 'revision', 'content_hash', 'decision', 'decided_by', 'reason', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('campaign_id', '=', row.id)
      .orderBy('created_at', 'desc')
      .execute();
    const userIds = [...new Set(appRows.map((a) => a.decided_by))];
    const namesById = new Map<string, string>();
    if (userIds.length > 0) {
      const { rows: profiles } = await sql<{ user_id: string; email: string | null; display_name: string | null }>`
        SELECT user_id, email, display_name FROM ludy_kernel.member_profiles(${userIds}::uuid[])`.execute(ctx.trx);
      for (const p of profiles) {
        namesById.set(p.user_id, p.display_name?.trim() || p.email?.trim() || p.user_id);
      }
    }
    for (const a of appRows) {
      approvals.push({
        id: a.id,
        campaignId: a.campaign_id,
        revision: a.revision,
        contentHash: a.content_hash,
        decision: a.decision as EmailCampaignApprovalDecision,
        decidedBy: a.decided_by,
        decidedByName: namesById.get(a.decided_by) ?? null,
        reason: a.reason,
        createdAt: a.created_at.toISOString(),
      });
    }
  }

  const countRows = await ctx.trx
    .selectFrom('ludy_email.campaign_recipient')
    .select(['status', sql<string>`count(*)::text`.as('cnt')])
    .where('org_id', '=', ctx.orgId)
    .where('campaign_id', '=', row.id)
    .groupBy('status')
    .execute();

  const counts: EmailCampaignCounts = {
    total: 0,
    pending: 0,
    queued: 0,
    skipped: 0,
    sent: 0,
    delivered: 0,
    bounced: 0,
    complained: 0,
    suppressed: 0,
    failed: 0,
    ambiguous: 0,
  };
  for (const cr of countRows) {
    const n = Number(cr.cnt);
    const st = cr.status as EmailCampaignRecipientStatus;
    counts[st] = n;
    counts.total += n;
  }

  const recRows = await ctx.trx
    .selectFrom('ludy_email.campaign_recipient as r')
    .leftJoin('ludy_kernel.contact_point as cp', (j) =>
      j.onRef('cp.org_id', '=', 'r.org_id').onRef('cp.id', '=', 'r.contact_point_id'),
    )
    .select([
      'r.id',
      'r.contact_point_id',
      'cp.value_norm as email',
      'cp.erased_at',
      'r.status',
      'r.skip_reason',
      'r.mail_message_id',
      'r.queued_at',
      'r.sent_at',
      'r.ab_variant',
      'r.ab_phase',
    ])
    .where('r.org_id', '=', ctx.orgId)
    .where('r.campaign_id', '=', row.id)
    .orderBy('r.id', 'asc')
    .limit(200)
    .execute();

  const recipients: EmailCampaignRecipientView[] = recRows.map((r) => ({
    id: r.id,
    contactPointId: r.contact_point_id,
    email: r.erased_at === null ? (r.email ?? null) : null,
    status: r.status as EmailCampaignRecipientStatus,
    skipReason: (r.skip_reason as EmailCampaignSkipReason | null) ?? null,
    mailMessageId: r.mail_message_id,
    queuedAt: r.queued_at ? r.queued_at.toISOString() : null,
    sentAt: r.sent_at ? r.sent_at.toISOString() : null,
    abVariant: (r.ab_variant as EmailAbVariant | null) ?? null,
    abPhase: (r.ab_phase as EmailAbPhase | null) ?? null,
  }));

  const analytics = await computeCampaignAnalytics(ctx, row.id, {
    clickTrackingEnabled: setting.clickTrackingEnabled,
    openTrackingEnabled: setting.openTrackingEnabled,
    openCount: Number(row.open_count ?? 0),
    abEnabled: row.ab_enabled,
  });

  return {
    campaign: campaignView(row, setting.qcLabelEnabled),
    estimatedEligibleCount,
    fourEyesRequired,
    approvals,
    counts,
    recipients,
    analytics,
  };
}

async function assertTopicAndAudienceExist(
  ctx: Pick<QueryContext, 'orgId' | 'trx'>,
  topicId: string,
  audienceId: string,
): Promise<void> {
  const topic = await ctx.trx
    .selectFrom('ludy_email.topic')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', topicId)
    .where('archived_at', 'is', null)
    .executeTakeFirst();
  if (!topic) {
    throw new DomainError('TOPIC_NOT_FOUND', 404, 'Không tìm thấy chủ đề tiếp thị đang hoạt động này');
  }
  const audience = await loadAudienceRow(ctx, audienceId);
  if (audience.archived_at !== null) {
    throw new DomainError('AUDIENCE_ARCHIVED', 409, 'Tệp người nhận đã được lưu trữ');
  }
}

export const emailCampaignList = defineQuery({
  name: 'email.campaign.list',
  input: zEmailCampaignListInput,
  access: MEMBERS,
  handler: async (ctx, input): Promise<EmailCampaignList> => {
    const setting = await readMarketingSetting(ctx);
    let q = ctx.trx
      .selectFrom('ludy_email.campaign as c')
      .innerJoin('ludy_email.topic as tp', (j) => j.onRef('tp.org_id', '=', 'c.org_id').onRef('tp.id', '=', 'c.topic_id'))
      .innerJoin('ludy_email.audience as au', (j) => j.onRef('au.org_id', '=', 'c.org_id').onRef('au.id', '=', 'c.audience_id'))
      .select([...CAMPAIGN_COLS, 'tp.name as topic_name', 'au.name as audience_name'])
      .where('c.org_id', '=', ctx.orgId);
    if (input.status) {
      q = q.where('c.status', '=', input.status);
    }
    const rows = (await q.orderBy('c.updated_at', 'desc').orderBy('c.id', 'desc').execute()) as Array<
      CampaignRow & { topic_name: string; audience_name: string }
    >;
    return { campaigns: rows.map((row) => campaignView(row, setting.qcLabelEnabled)) };
  },
});

export const emailCampaignGet = defineQuery({
  name: 'email.campaign.get',
  input: zEmailCampaignGetInput,
  access: MEMBERS,
  handler: async (ctx, input): Promise<EmailCampaignDetail> => {
    const row = await loadCampaignWithNames(ctx, input.id);
    if (!row) throw new DomainError('CAMPAIGN_NOT_FOUND', 404, 'Không tìm thấy chiến dịch email này');
    return buildCampaignDetail(ctx, row);
  },
});

export const emailCampaignAnalytics = defineQuery({
  name: 'email.campaign.analytics',
  input: zEmailCampaignGetInput,
  access: MEMBERS,
  handler: async (ctx, input): Promise<EmailCampaignAnalytics> => {
    const row = await ctx.trx
      .selectFrom('ludy_email.campaign')
      .select(['id', 'ab_enabled', 'open_count'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .executeTakeFirst();
    if (!row) throw new DomainError('CAMPAIGN_NOT_FOUND', 404, 'Không tìm thấy chiến dịch email này');
    const setting = await readMarketingSetting(ctx);
    return computeCampaignAnalytics(ctx, row.id, {
      clickTrackingEnabled: setting.clickTrackingEnabled,
      openTrackingEnabled: setting.openTrackingEnabled,
      openCount: Number(row.open_count ?? 0),
      abEnabled: row.ab_enabled,
    });
  },
});

export const emailCampaignLinkAnalytics = defineQuery({
  name: 'email.campaign.link_analytics',
  input: zEmailCampaignGetInput,
  access: MEMBERS,
  handler: async (ctx, input): Promise<EmailCampaignLinkBreakdown> => {
    const campaign = await ctx.trx
      .selectFrom('ludy_email.campaign')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .executeTakeFirst();
    if (!campaign) throw new DomainError('CAMPAIGN_NOT_FOUND', 404, 'Không tìm thấy chiến dịch email này');
    const setting = await readMarketingSetting(ctx);

    // Compute campaign-wide totalClicks and per-URL aggregates in a single SQL snapshot
    // so totalClicks and per-link clickShare can never drift under concurrent clicks.
    const { rows: linkRows } = await sql<{
      target_url: string;
      click_count: string;
      last_clicked_at: Date | null;
      campaign_total_clicks: string;
    }>`
      WITH grouped AS (
        SELECT
          target_url,
          COALESCE(pg_catalog.sum(click_count), 0)::bigint AS clicks,
          pg_catalog.max(last_clicked_at) AS last_clicked_at
          FROM ludy_email.campaign_link
         WHERE org_id = ${ctx.orgId}::uuid
           AND campaign_id = ${campaign.id}::uuid
         GROUP BY target_url
      ),
      totals AS (
        SELECT COALESCE(pg_catalog.sum(clicks), 0)::bigint AS total_clicks
          FROM grouped
      )
      SELECT
        g.target_url,
        g.clicks::text AS click_count,
        g.last_clicked_at,
        t.total_clicks::text AS campaign_total_clicks
        FROM grouped g
        CROSS JOIN totals t
       ORDER BY g.clicks DESC, g.target_url ASC
       LIMIT 200`.execute(ctx.trx);

    const totalClicks = Number(linkRows[0]?.campaign_total_clicks ?? '0');
    const links = buildRankedCampaignLinkBreakdown(
      linkRows.map((row) => ({
        targetUrl: row.target_url,
        clickCount: Number(row.click_count ?? '0'),
        lastClickedAt: row.last_clicked_at ? new Date(row.last_clicked_at).toISOString() : null,
      })),
      totalClicks,
    );

    return {
      campaignId: campaign.id,
      clickTrackingEnabled: setting.clickTrackingEnabled,
      totalClicks,
      links,
    };
  },
});

export async function insertCampaignDraftRow(
  ctx: CommandContext,
  input: {
    name: string;
    topicId: string;
    audienceId: string;
    locale: EmailTemplateLocale;
    fromLocalPart: string;
    replyTo?: string | null | undefined;
    subject: string;
    preheader: string;
    blocks: readonly EmailBlock[];
    aiDrafted: boolean;
    abEnabled?: boolean | undefined;
    abSubjectB?: string | null | undefined;
    abPreheaderB?: string | null | undefined;
    abSplitPercent?: number | null | undefined;
    abWaitHours?: number | null | undefined;
    abWinnerMetric?: EmailAbWinnerMetric | null | undefined;
    utmEnabled?: boolean | undefined;
    utmSource?: string | null | undefined;
    utmMedium?: string | null | undefined;
    utmCampaign?: string | null | undefined;
    utmContent?: string | null | undefined;
  },
): Promise<EmailCampaign> {
  const countRow = await ctx.trx
    .selectFrom('ludy_email.campaign')
    .select(sql<string>`count(*)::text`.as('cnt'))
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  if (Number(countRow?.cnt ?? '0') >= MAX_CAMPAIGNS_PER_ORG) {
    throw new DomainError('CAMPAIGN_LIMIT', 409, `Mỗi tổ chức có tối đa ${MAX_CAMPAIGNS_PER_ORG} chiến dịch email`);
  }
  // The row is marked AI drafted for a non-person actor too (below), so the cap follows the same rule.
  const markedAi = !isHumanUser(ctx) || input.aiDrafted;
  if (markedAi) {
    const aiRow = await ctx.trx
      .selectFrom('ludy_email.campaign')
      .select(sql<string>`count(*)::text`.as('cnt'))
      .where('org_id', '=', ctx.orgId)
      .where('ai_drafted', '=', true)
      .where('status', '=', 'draft')
      .executeTakeFirst();
    if (Number(aiRow?.cnt ?? '0') >= MAX_OPEN_AI_DRAFTS_PER_ORG) {
      throw new DomainError('CAMPAIGN_AI_DRAFT_LIMIT', 409, `Có tối đa ${MAX_OPEN_AI_DRAFTS_PER_ORG} bản nháp do AI soạn đang chờ người xem; hãy gửi duyệt hoặc hủy bớt rồi thử lại`);
    }
  }

  await assertTopicAndAudienceExist(ctx, input.topicId, input.audienceId);
  const setting = await readMarketingSetting(ctx);
  const subject = normalizeCampaignSubject(input.subject, setting.qcLabelEnabled);
  if (subject.length > 240) {
    throw new DomainError('VALIDATION', 422, 'Tiêu đề email sau khi gắn nhãn [QC] không được vượt quá 240 ký tự');
  }
  const ab = normalizeAndValidateAbConfig(input, setting.qcLabelEnabled);
  const utm = requireValidUtmConfig(input);
  const replyTo = input.replyTo ? input.replyTo.trim().toLowerCase() : null;
  const issues = lintEmailCampaign({
    subject,
    preheader: input.preheader,
    blocks: input.blocks,
    qcLabelEnabled: setting.qcLabelEnabled,
    ...(ab.abEnabled
      ? {
          abEnabled: true,
          abSubjectB: ab.abSubjectB,
          abPreheaderB: ab.abPreheaderB,
        }
      : {}),
  });
  const blocking = issues.filter((i) => i.code === 'UNSAFE_URL' || i.code === 'MALFORMED_MERGE_FIELD');
  if (blocking.length > 0) {
    throw new DomainError('CAMPAIGN_TEMPLATE_INVALID', 422, blocking[0]!.detail, { issues: blocking });
  }

  const hash = campaignContentHash({
    name: input.name,
    topicId: input.topicId,
    audienceId: input.audienceId,
    locale: input.locale,
    fromLocalPart: input.fromLocalPart,
    replyTo,
    subject,
    preheader: input.preheader,
    blocks: input.blocks,
    ...ab,
    ...utm,
  });
  const aiDrafted = markedAi;

  const inserted = await ctx.trx
    .insertInto('ludy_email.campaign')
    .values({
      org_id: ctx.orgId,
      name: input.name,
      topic_id: input.topicId,
      audience_id: input.audienceId,
      locale: input.locale,
      from_local_part: input.fromLocalPart,
      reply_to: replyTo,
      subject,
      preheader: input.preheader,
      blocks: JSON.stringify(input.blocks),
      revision: 1,
      content_hash: hash,
      ai_drafted: aiDrafted,
      ab_enabled: ab.abEnabled,
      ab_subject_b: ab.abSubjectB,
      ab_preheader_b: ab.abPreheaderB,
      ab_split_percent: ab.abSplitPercent,
      ab_wait_hours: ab.abWaitHours,
      ab_winner_metric: ab.abWinnerMetric,
      utm_enabled: utm.utmEnabled,
      utm_source: utm.utmSource,
      utm_medium: utm.utmMedium,
      utm_campaign: utm.utmCampaign,
      utm_content: utm.utmContent,
      created_by: actorIdentifier(ctx),
    })
    .returning('id')
    .executeTakeFirstOrThrow();

  const loaded = (await loadCampaignWithNames(ctx, inserted.id))!;
  ctx.audit({ campaignId: loaded.id, aiDrafted, abEnabled: ab.abEnabled });
  return campaignView(loaded, setting.qcLabelEnabled);
}

async function updateCampaignDraftRow(
  ctx: CommandContext,
  input: {
    id: string;
    name?: string | undefined;
    topicId?: string | undefined;
    audienceId?: string | undefined;
    locale?: EmailTemplateLocale | undefined;
    fromLocalPart?: string | undefined;
    replyTo?: string | null | undefined;
    subject: string;
    preheader: string;
    blocks: readonly EmailBlock[];
    aiDrafted?: boolean | undefined;
    abEnabled?: boolean | undefined;
    abSubjectB?: string | null | undefined;
    abPreheaderB?: string | null | undefined;
    abSplitPercent?: number | null | undefined;
    abWaitHours?: number | null | undefined;
    abWinnerMetric?: EmailAbWinnerMetric | null | undefined;
    utmEnabled?: boolean | undefined;
    utmSource?: string | null | undefined;
    utmMedium?: string | null | undefined;
    utmCampaign?: string | null | undefined;
    utmContent?: string | null | undefined;
    expectedRevision?: number | undefined;
  },
): Promise<EmailCampaign> {
  const existing = await loadCampaignWithNames(ctx, input.id, true);
  if (!existing) throw new DomainError('CAMPAIGN_NOT_FOUND', 404, 'Không tìm thấy chiến dịch email này');
  if (input.expectedRevision !== undefined && existing.revision !== input.expectedRevision) {
    throw new DomainError('CONFLICT', 409, 'Chiến dịch đã được chỉnh sửa, hãy tải lại trước khi lưu');
  }
  if (existing.status === 'sending' || existing.status === 'sent' || existing.status === 'paused' || existing.status === 'cancelled') {
    throw new DomainError('CAMPAIGN_LOCKED', 409, 'Không thể sửa chiến dịch đang gửi, tạm dừng, đã gửi hoặc đã hủy');
  }

  const nextName = input.name ?? existing.name;
  const nextTopicId = input.topicId ?? existing.topic_id;
  const nextAudienceId = input.audienceId ?? existing.audience_id;
  const nextLocale = input.locale ?? existing.locale;
  const nextFromLocalPart = input.fromLocalPart ?? existing.from_local_part;
  const nextReplyToRaw = input.replyTo !== undefined ? input.replyTo : existing.reply_to;
  const replyTo = nextReplyToRaw ? nextReplyToRaw.trim().toLowerCase() : null;

  await assertTopicAndAudienceExist(ctx, nextTopicId, nextAudienceId);
  const setting = await readMarketingSetting(ctx);
  const subject = normalizeCampaignSubject(input.subject, setting.qcLabelEnabled);
  if (subject.length > 240) {
    throw new DomainError('VALIDATION', 422, 'Tiêu đề email sau khi gắn nhãn [QC] không được vượt quá 240 ký tự');
  }
  const ab = normalizeAndValidateAbConfig(
    {
      abEnabled: input.abEnabled !== undefined ? input.abEnabled : existing.ab_enabled,
      abSubjectB: input.abSubjectB !== undefined ? input.abSubjectB : existing.ab_subject_b,
      abPreheaderB: input.abPreheaderB !== undefined ? input.abPreheaderB : existing.ab_preheader_b,
      abSplitPercent: input.abSplitPercent !== undefined ? input.abSplitPercent : existing.ab_split_percent,
      abWaitHours: input.abWaitHours !== undefined ? input.abWaitHours : existing.ab_wait_hours,
      abWinnerMetric: input.abWinnerMetric !== undefined ? input.abWinnerMetric : existing.ab_winner_metric,
    },
    setting.qcLabelEnabled,
  );
  const utm = requireValidUtmConfig({
    utmEnabled: input.utmEnabled !== undefined ? input.utmEnabled : existing.utm_enabled,
    utmSource: input.utmSource !== undefined ? input.utmSource : existing.utm_source,
    utmMedium: input.utmMedium !== undefined ? input.utmMedium : existing.utm_medium,
    utmCampaign: input.utmCampaign !== undefined ? input.utmCampaign : existing.utm_campaign,
    utmContent: input.utmContent !== undefined ? input.utmContent : existing.utm_content,
  });
  const issues = lintEmailCampaign({
    subject,
    preheader: input.preheader,
    blocks: input.blocks,
    qcLabelEnabled: setting.qcLabelEnabled,
    ...(ab.abEnabled
      ? {
          abEnabled: true,
          abSubjectB: ab.abSubjectB,
          abPreheaderB: ab.abPreheaderB,
        }
      : {}),
  });
  const blocking = issues.filter((i) => i.code === 'UNSAFE_URL' || i.code === 'MALFORMED_MERGE_FIELD');
  if (blocking.length > 0) {
    throw new DomainError('CAMPAIGN_TEMPLATE_INVALID', 422, blocking[0]!.detail, { issues: blocking });
  }

  const hash = campaignContentHash({
    name: nextName,
    topicId: nextTopicId,
    audienceId: nextAudienceId,
    locale: nextLocale,
    fromLocalPart: nextFromLocalPart,
    replyTo,
    subject,
    preheader: input.preheader,
    blocks: input.blocks,
    ...ab,
    ...utm,
  });
  const editor = actorIdentifier(ctx);
  const nextRevision =
    existing.status === 'draft' && existing.content_hash === hash && existing.updated_by === editor
      ? existing.revision
      : existing.revision + 1;
  const aiDrafted = !isHumanUser(ctx) || existing.ai_drafted || Boolean(input.aiDrafted);

  await ctx.trx
    .updateTable('ludy_email.campaign')
    .set({
      name: nextName,
      topic_id: nextTopicId,
      audience_id: nextAudienceId,
      locale: nextLocale,
      from_local_part: nextFromLocalPart,
      reply_to: replyTo,
      subject,
      preheader: input.preheader,
      blocks: JSON.stringify(input.blocks),
      revision: nextRevision,
      content_hash: hash,
      status: 'draft',
      ai_drafted: aiDrafted,
      scheduled_at: null,
      ab_enabled: ab.abEnabled,
      ab_subject_b: ab.abSubjectB,
      ab_preheader_b: ab.abPreheaderB,
      ab_split_percent: ab.abSplitPercent,
      ab_wait_hours: ab.abWaitHours,
      ab_winner_metric: ab.abWinnerMetric,
      utm_enabled: utm.utmEnabled,
      utm_source: utm.utmSource,
      utm_medium: utm.utmMedium,
      utm_campaign: utm.utmCampaign,
      utm_content: utm.utmContent,
      updated_by: editor,
      updated_at: ctx.now,
    })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', input.id)
    .execute();

  const loaded = (await loadCampaignWithNames(ctx, input.id))!;
  ctx.audit({ campaignId: loaded.id, revision: loaded.revision, returnedToDraft: existing.status !== 'draft', aiDrafted, abEnabled: ab.abEnabled });
  return campaignView(loaded, setting.qcLabelEnabled);
}

// The revision of an AI campaign draft that a person sent back (#6590, owner decision 2026-12-05, "Cho làm, phạm vi hẹp"; docs/plan/email.md): the draft an AI app saved with `email.mcp.campaign_draft_save` is
// rewritten in its subject and blocks by the same grant, once a person rejected it in review (`email.campaign.decide`), through the screen's own writer (`updateCampaignDraftRow`: the same [QC] label, lint
// and content hash, a revision one up, so an approval never carries over). Only a draft this very grant made (`ai_grant_id`, set by the database from the sealed context; NULL for every older or person's draft),
// only while it is sent back (its latest decision is a rejection of the revision before the current one), and only its subject and blocks: the audience, sender, language, name and schedule are not in the input
// and stay as they are. The database says the same (`agent_write_guard`, migration 20270503240000). It never submits, so a person reviews and decides again.
export async function reviseSentBackCampaignDraftRow(
  ctx: CommandContext,
  input: { id: string; revision: number; subject: string; blocks: readonly EmailBlock[] },
): Promise<EmailCampaign> {
  if (ctx.actor.type !== 'user' || !ctx.actor.mcp) throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP mới dùng được lệnh này');
  const grant = ctx.actor.mcp;
  const meta = await ctx.trx
    .selectFrom('ludy_email.campaign')
    .select([
      'name',
      'status',
      'revision',
      'preheader',
      'topic_id',
      'audience_id',
      'locale',
      'from_local_part',
      'reply_to',
      'content_hash',
      'ai_drafted',
      'created_by',
      'ai_grant_id',
      'ab_enabled',
      'ab_subject_b',
      'ab_preheader_b',
      'ab_split_percent',
      'ab_wait_hours',
      'ab_winner_metric',
      'utm_enabled',
      'utm_source',
      'utm_medium',
      'utm_campaign',
      'utm_content',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', input.id)
    .forUpdate()
    .executeTakeFirst();
  if (!meta) throw new DomainError('CAMPAIGN_NOT_FOUND', 404, 'Không tìm thấy chiến dịch email này');
  if (!meta.ai_drafted || meta.created_by !== ctx.actor.userId || meta.ai_grant_id === null || meta.ai_grant_id !== grant.grantId) {
    throw new DomainError('DRAFT_NOT_REVISABLE', 403, 'Chỉ sửa được bản nháp do chính kết nối này tạo', { campaignId: input.id });
  }
  if (meta.revision !== input.revision) throw new DomainError('STALE_REVISION', 409, 'Chiến dịch đã được sửa ở nơi khác, hãy đọc lại yêu cầu sửa', { revision: meta.revision });
  // An MCP context cannot read campaign_approval (its policy needs a person), so the latest decision comes from the narrow definer read that answers only for this connection's own drafts (#6590).
  const last = await ctx.trx
    .selectFrom(mcpLatestDecisions().as('d'))
    .select(['d.decision', 'd.revision'])
    .where('d.campaign_id', '=', input.id)
    .executeTakeFirst();
  if (meta.status !== 'draft' || !last || last.decision !== 'rejected' || last.revision !== meta.revision - 1) {
    throw new DomainError('DRAFT_NOT_SENT_BACK', 409, 'Bản nháp chưa được người duyệt gửi lại để sửa', { campaignId: input.id, status: meta.status });
  }
  const setting = await readMarketingSetting(ctx);
  // Nothing to revise when the content the writer would save hashes to what is saved (the same hash the writer computes, so key order and spacing do not matter).
  const abConfig = normalizeAndValidateAbConfig(
    {
      abEnabled: meta.ab_enabled,
      abSubjectB: meta.ab_subject_b,
      abPreheaderB: meta.ab_preheader_b,
      abSplitPercent: meta.ab_split_percent,
      abWaitHours: meta.ab_wait_hours,
      abWinnerMetric: meta.ab_winner_metric,
    },
    setting.qcLabelEnabled,
  );
  const nextHash = campaignContentHash({
    name: meta.name,
    topicId: meta.topic_id,
    audienceId: meta.audience_id,
    locale: meta.locale,
    fromLocalPart: meta.from_local_part,
    replyTo: meta.reply_to,
    subject: normalizeCampaignSubject(input.subject, setting.qcLabelEnabled),
    preheader: meta.preheader,
    blocks: input.blocks,
    ...abConfig,
    utmEnabled: meta.utm_enabled,
    utmSource: meta.utm_source,
    utmMedium: meta.utm_medium,
    utmCampaign: meta.utm_campaign,
    utmContent: meta.utm_content,
  });
  if (nextHash === meta.content_hash) {
    throw new DomainError('NOTHING_TO_REVISE', 422, 'Nội dung mới giống nội dung hiện có, không có gì để sửa');
  }
  return updateCampaignDraftRow(ctx, { id: input.id, subject: input.subject, preheader: meta.preheader, blocks: input.blocks, aiDrafted: true, expectedRevision: input.revision });
}

export const emailCampaignCreate = defineCommand({
  name: 'email.campaign.create',
  input: zEmailCampaignCreateCall.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'campaign', [
      'name',
      'topic_id',
      'audience_id',
      'locale',
      'from_local_part',
      'reply_to',
      'subject',
      'preheader',
      'blocks',
      'revision',
      'content_hash',
      'ai_drafted',
      'ab_enabled',
      'ab_subject_b',
      'ab_preheader_b',
      'ab_split_percent',
      'ab_wait_hours',
      'ab_winner_metric',
      'utm_enabled',
      'utm_source',
      'utm_medium',
      'utm_campaign',
      'utm_content',
      'created_by',
    ]),
  ],
  handler: async (ctx, input): Promise<EmailCampaign> =>
    insertCampaignDraftRow(ctx, { ...input, aiDrafted: Boolean(input.aiDrafted) }),
});

export const emailCampaignUpdate = defineCommand({
  name: 'email.campaign.update',
  input: zEmailCampaignUpdateCall.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'campaign', [
      'name',
      'topic_id',
      'audience_id',
      'locale',
      'from_local_part',
      'reply_to',
      'subject',
      'preheader',
      'blocks',
      'revision',
      'content_hash',
      'status',
      'ai_drafted',
      'scheduled_at',
      'ab_enabled',
      'ab_subject_b',
      'ab_preheader_b',
      'ab_split_percent',
      'ab_wait_hours',
      'ab_winner_metric',
      'utm_enabled',
      'utm_source',
      'utm_medium',
      'utm_campaign',
      'utm_content',
      'updated_by',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<EmailCampaign> => updateCampaignDraftRow(ctx, input),
});

function buildClonedCampaignName(sourceName: string, locale: EmailTemplateLocale, overrideName?: string): string {
  if (overrideName?.trim()) {
    return Array.from(overrideName.trim()).slice(0, 120).join('').trimEnd();
  }
  const suffix = locale === 'vi' ? ' (Bản sao)' : ' (Copy)';
  const maxBase = 120 - Array.from(suffix).length;
  const trimmed = sourceName.trim();
  const chars = Array.from(trimmed);
  const base = chars.length > maxBase ? chars.slice(0, maxBase).join('').trimEnd() : trimmed;
  return `${base || 'Campaign'}${suffix}`.slice(0, 120);
}

export const emailCampaignClone = defineCommand({
  name: 'email.campaign.clone',
  input: zEmailCampaignCloneCall.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'campaign', [
      'name',
      'topic_id',
      'audience_id',
      'locale',
      'from_local_part',
      'reply_to',
      'subject',
      'preheader',
      'blocks',
      'revision',
      'content_hash',
      'ai_drafted',
      'ab_enabled',
      'ab_subject_b',
      'ab_preheader_b',
      'ab_split_percent',
      'ab_wait_hours',
      'ab_winner_metric',
      'utm_enabled',
      'utm_source',
      'utm_medium',
      'utm_campaign',
      'utm_content',
      'created_by',
    ]),
  ],
  handler: async (ctx, input): Promise<EmailCampaign> => {
    const source = await loadCampaignWithNames(ctx, input.id);
    if (!source) throw new DomainError('CAMPAIGN_NOT_FOUND', 404, 'Không tìm thấy chiến dịch email này');
    const cloned = await insertCampaignDraftRow(ctx, {
      name: buildClonedCampaignName(source.name, source.locale, input.name),
      topicId: source.topic_id,
      audienceId: source.audience_id,
      locale: source.locale,
      fromLocalPart: source.from_local_part,
      replyTo: source.reply_to,
      subject: source.subject,
      preheader: source.preheader,
      blocks: parseBlocks(source.blocks),
      aiDrafted: source.ai_drafted,
      abEnabled: source.ab_enabled,
      abSubjectB: source.ab_subject_b,
      abPreheaderB: source.ab_preheader_b,
      abSplitPercent: source.ab_split_percent,
      abWaitHours: source.ab_wait_hours,
      abWinnerMetric: source.ab_winner_metric,
      utmEnabled: source.utm_enabled,
      utmSource: source.utm_source,
      utmMedium: source.utm_medium,
      utmCampaign: source.utm_campaign,
      utmContent: source.utm_content,
    });
    ctx.audit({ campaignId: cloned.id, clonedFromId: source.id });
    return cloned;
  },
});

export const emailCampaignAiDraft = defineCommand({
  name: 'email.campaign.ai_draft',
  input: zEmailCampaignAiPersistDraftCall,
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'campaign', [
      'name',
      'topic_id',
      'audience_id',
      'locale',
      'from_local_part',
      'reply_to',
      'subject',
      'preheader',
      'blocks',
      'revision',
      'content_hash',
      'ai_drafted',
      'ab_enabled',
      'ab_subject_b',
      'ab_preheader_b',
      'ab_split_percent',
      'ab_wait_hours',
      'ab_winner_metric',
      'utm_enabled',
      'utm_source',
      'utm_medium',
      'utm_campaign',
      'utm_content',
      'created_by',
    ]),
  ],
  handler: async (ctx, input): Promise<EmailCampaign> =>
    insertCampaignDraftRow(ctx, { ...input, aiDrafted: true }),
});

export const emailCampaignAiRewrite = defineCommand({
  name: 'email.campaign.ai_rewrite',
  input: zEmailCampaignAiPersistRewriteCall,
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'campaign', [
      'subject',
      'preheader',
      'blocks',
      'revision',
      'content_hash',
      'status',
      'ai_drafted',
      'scheduled_at',
      'ab_enabled',
      'ab_subject_b',
      'ab_preheader_b',
      'ab_split_percent',
      'ab_wait_hours',
      'ab_winner_metric',
      'utm_enabled',
      'utm_source',
      'utm_medium',
      'utm_campaign',
      'utm_content',
      'updated_by',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<EmailCampaign> =>
    updateCampaignDraftRow(ctx, { ...input, aiDrafted: true }),
});

export const emailCampaignSubmit = defineCommand({
  name: 'email.campaign.submit',
  input: zEmailCampaignRefCall.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  writes: [tableWrite(emailManifest.tables, 'ludy_email', 'campaign', ['status', 'updated_at'])],
  handler: async (ctx, input): Promise<EmailCampaign> => {
    if (!isHumanUser(ctx)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên là con người mới gửi duyệt được chiến dịch');
    }
    const existing = await loadCampaignWithNames(ctx, input.id, true);
    if (!existing) throw new DomainError('CAMPAIGN_NOT_FOUND', 404, 'Không tìm thấy chiến dịch email này');
    if (existing.status !== 'draft') {
      throw new DomainError('CAMPAIGN_NOT_DRAFT', 409, 'Chỉ gửi duyệt được chiến dịch đang ở trạng thái nháp');
    }

    const setting = await readMarketingSetting(ctx);
    const blocks = parseBlocks(existing.blocks);
    const effectiveSubject = normalizeCampaignSubject(existing.subject, setting.qcLabelEnabled);
    if (effectiveSubject.length > 240) {
      throw new DomainError('CAMPAIGN_TEMPLATE_INVALID', 422, 'Tiêu đề email sau khi gắn nhãn [QC] không được vượt quá 240 ký tự');
    }
    const effectiveSubjectB = existing.ab_enabled
      ? normalizeCampaignSubject(existing.ab_subject_b ?? '', setting.qcLabelEnabled)
      : null;
    if (existing.ab_enabled && (!existing.ab_subject_b?.trim() || (effectiveSubjectB && effectiveSubjectB.length > 240))) {
      throw new DomainError('CAMPAIGN_TEMPLATE_INVALID', 422, 'Tiêu đề bản B không hợp lệ hoặc vượt quá 240 ký tự sau khi gắn nhãn [QC]');
    }
    const issues = lintEmailCampaign({
      subject: effectiveSubject,
      preheader: existing.preheader,
      blocks,
      qcLabelEnabled: setting.qcLabelEnabled,
      ...(existing.ab_enabled
        ? {
            abEnabled: true,
            abSubjectB: effectiveSubjectB,
            abPreheaderB: existing.ab_preheader_b,
          }
        : {}),
    });
    const blockingErrors = issues.filter((i) => i.severity === 'error');
    if (blockingErrors.length > 0) {
      throw new DomainError('CAMPAIGN_TEMPLATE_INVALID', 422, blockingErrors[0]!.detail, { issues: blockingErrors });
    }
    if (existing.ab_enabled) {
      const eligibleCount = await computeEstimatedEligibleCount(ctx, existing.audience_id, existing.topic_id);
      if (eligibleCount < EMAIL_AB_MIN_RECIPIENTS) {
        throw new DomainError(
          'CAMPAIGN_AB_MIN_RECIPIENTS',
          422,
          `Thử nghiệm A/B cần tối thiểu ${EMAIL_AB_MIN_RECIPIENTS} người nhận hợp lệ (hiện có ${eligibleCount})`,
          { minRequired: EMAIL_AB_MIN_RECIPIENTS, actual: eligibleCount },
        );
      }
    }

    await ctx.trx
      .updateTable('ludy_email.campaign')
      .set({
        status: 'in_review',
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .execute();

    const loaded = (await loadCampaignWithNames(ctx, input.id))!;
    ctx.audit({ campaignId: loaded.id, revision: loaded.revision });
    return campaignView(loaded, setting.qcLabelEnabled);
  },
});

export const emailCampaignDecide = defineCommand({
  name: 'email.campaign.decide',
  input: zEmailCampaignDecideCall.omit({ idempotencyKey: true }),
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'campaign_approval', [
      'campaign_id',
      'revision',
      'content_hash',
      'decision',
      'decided_by',
      'reason',
      'snapshot',
    ]),
    tableWrite(emailManifest.tables, 'ludy_email', 'campaign', ['status', 'revision', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<EmailCampaignDetail> => {
    if (!isHumanUser(ctx)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên là con người mới duyệt được chiến dịch');
    }
    const existing = await loadCampaignWithNames(ctx, input.id, true);
    if (!existing) throw new DomainError('CAMPAIGN_NOT_FOUND', 404, 'Không tìm thấy chiến dịch email này');
    if (existing.status !== 'in_review') {
      throw new DomainError('CAMPAIGN_NOT_IN_REVIEW', 409, 'Chiến dịch này hiện không ở trạng thái chờ duyệt');
    }
    if (
      (input.revision !== undefined && existing.revision !== input.revision) ||
      (input.contentHash !== undefined && existing.content_hash !== input.contentHash)
    ) {
      throw new DomainError('CAMPAIGN_CHANGED', 409, 'Chiến dịch đã thay đổi nội dung kể từ khi mở; hãy tải lại để xem bản mới nhất');
    }

    const setting = await readMarketingSetting(ctx);
    const eligibleCount = await computeEstimatedEligibleCount(ctx, existing.audience_id, existing.topic_id);
    if (input.decision === 'approved' && setting.fourEyesEnabled && eligibleCount > setting.fourEyesAbove) {
      if (existing.created_by === ctx.actor.userId || existing.updated_by === ctx.actor.userId) {
        throw new DomainError(
          'FOUR_EYES_REQUIRED',
          409,
          `Chiến dịch trên ${setting.fourEyesAbove} người nhận cần một chủ sở hữu hoặc quản trị viên khác duyệt (bốn mắt).`,
        );
      }
    }

    const snapshot = {
      name: existing.name,
      topicId: existing.topic_id,
      audienceId: existing.audience_id,
      locale: existing.locale,
      fromLocalPart: existing.from_local_part,
      replyTo: existing.reply_to,
      subject: existing.subject,
      preheader: existing.preheader,
      blocks: parseBlocks(existing.blocks),
      abEnabled: existing.ab_enabled,
      abSubjectB: existing.ab_subject_b,
      abPreheaderB: existing.ab_preheader_b,
      abSplitPercent: existing.ab_split_percent,
      abWaitHours: existing.ab_wait_hours,
      abWinnerMetric: existing.ab_winner_metric,
      utmEnabled: existing.utm_enabled,
      utmSource: existing.utm_source,
      utmMedium: existing.utm_medium,
      utmCampaign: existing.utm_campaign,
      utmContent: existing.utm_content,
      estimatedEligibleCount: eligibleCount,
    };

    await ctx.trx
      .insertInto('ludy_email.campaign_approval')
      .values({
        org_id: ctx.orgId,
        campaign_id: existing.id,
        revision: existing.revision,
        content_hash: existing.content_hash,
        decision: input.decision,
        decided_by: ctx.actor.userId,
        reason: input.reason ?? null,
        snapshot: JSON.stringify(snapshot),
      })
      .execute();

    await ctx.trx
      .updateTable('ludy_email.campaign')
      .set(
        input.decision === 'approved'
          ? {
              status: 'approved',
              updated_at: ctx.now,
            }
          : {
              status: 'draft',
              revision: existing.revision + 1,
              updated_at: ctx.now,
            },
      )
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    const loaded = (await loadCampaignWithNames(ctx, existing.id))!;
    ctx.audit({
      campaignId: loaded.id,
      revision: existing.revision,
      decision: input.decision,
      eligibleCount,
    });
    return buildCampaignDetail(ctx, loaded);
  },
});

export const emailCampaignSchedule = defineCommand({
  name: 'email.campaign.schedule',
  input: zEmailCampaignScheduleCall.omit({ idempotencyKey: true }),
  risk: 'R2',
  sideEffect: 'external',
  access: MANAGERS,
  writes: [tableWrite(emailManifest.tables, 'ludy_email', 'campaign', ['status', 'scheduled_at', 'updated_at'])],
  handler: async (ctx, input): Promise<EmailCampaign> => {
    if (!isHumanUser(ctx)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên là con người mới lên lịch gửi được');
    }
    const existing = await loadCampaignWithNames(ctx, input.id, true);
    if (!existing) throw new DomainError('CAMPAIGN_NOT_FOUND', 404, 'Không tìm thấy chiến dịch email này');
    if (existing.status !== 'approved') {
      throw new DomainError('CAMPAIGN_APPROVAL_REQUIRED', 409, 'Chiến dịch cần được duyệt phiên bản hiện tại trước khi lên lịch gửi');
    }

    const approval = await ctx.trx
      .selectFrom('ludy_email.campaign_approval')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('campaign_id', '=', existing.id)
      .where('revision', '=', existing.revision)
      .where('content_hash', '=', existing.content_hash)
      .where('decision', '=', 'approved')
      .limit(1)
      .executeTakeFirst();
    if (!approval) {
      throw new DomainError('CAMPAIGN_APPROVAL_REQUIRED', 409, 'Không tìm thấy quyết định duyệt khớp với nội dung chiến dịch');
    }

    const setting = await readMarketingSetting(ctx);
    if (setting.guardPausedAt !== null) {
      throw new DomainError('MARKETING_GUARD_PAUSED', 409, 'Luồng tiếp thị của tổ chức đang tạm dừng bởi cơ chế bảo vệ tỷ lệ lỗi');
    }
    const effectiveScheduleSubject = normalizeCampaignSubject(existing.subject, setting.qcLabelEnabled);
    if (effectiveScheduleSubject.length > 240) {
      throw new DomainError('CAMPAIGN_TEMPLATE_INVALID', 422, 'Tiêu đề email sau khi gắn nhãn [QC] không được vượt quá 240 ký tự');
    }
    const effectiveScheduleSubjectB = existing.ab_enabled
      ? normalizeCampaignSubject(existing.ab_subject_b ?? '', setting.qcLabelEnabled)
      : null;
    if (existing.ab_enabled && (!existing.ab_subject_b?.trim() || (effectiveScheduleSubjectB && effectiveScheduleSubjectB.length > 240))) {
      throw new DomainError('CAMPAIGN_TEMPLATE_INVALID', 422, 'Tiêu đề bản B không hợp lệ hoặc vượt quá 240 ký tự sau khi gắn nhãn [QC]');
    }
    const scheduleIssues = lintEmailCampaign({
      subject: effectiveScheduleSubject,
      preheader: existing.preheader,
      blocks: parseBlocks(existing.blocks),
      qcLabelEnabled: setting.qcLabelEnabled,
      ...(existing.ab_enabled
        ? {
            abEnabled: true,
            abSubjectB: effectiveScheduleSubjectB,
            abPreheaderB: existing.ab_preheader_b,
          }
        : {}),
    });
    const scheduleBlocking = scheduleIssues.filter((i) => i.severity === 'error');
    if (scheduleBlocking.length > 0) {
      throw new DomainError('CAMPAIGN_TEMPLATE_INVALID', 422, scheduleBlocking[0]!.detail, { issues: scheduleBlocking });
    }
    const eligibleCount = await computeEstimatedEligibleCount(ctx, existing.audience_id, existing.topic_id);
    if (existing.ab_enabled && eligibleCount < EMAIL_AB_MIN_RECIPIENTS) {
      throw new DomainError(
        'CAMPAIGN_AB_MIN_RECIPIENTS',
        422,
        `Thử nghiệm A/B cần tối thiểu ${EMAIL_AB_MIN_RECIPIENTS} người nhận hợp lệ (hiện có ${eligibleCount})`,
        { minRequired: EMAIL_AB_MIN_RECIPIENTS, actual: eligibleCount },
      );
    }
    if (setting.fourEyesEnabled && eligibleCount > setting.fourEyesAbove && !(await hasIndependentSecondApprover(ctx, existing))) {
      throw new DomainError(
        'FOUR_EYES_REQUIRED',
        409,
        `Số người nhận hiện tại (${eligibleCount}) vượt ngưỡng ${setting.fourEyesAbove}; cần một chủ sở hữu hoặc quản trị viên khác duyệt (bốn mắt).`,
      );
    }
    const { metrics: scheduleQuota } = await computeGuardMetrics(ctx, setting, ctx.now);
    const commercialScheduleQuota = getContextEmailQuota(ctx);
    if (commercialScheduleQuota && commercialScheduleQuota.hard !== null) {
      const commercialUsed = await countMonthlyBillableOutboundEmails(ctx.trx, ctx.orgId, ctx.now, { includeQueued: true });
      if (commercialUsed >= commercialScheduleQuota.hard) {
        throw outboundEmailQuotaExceededError(commercialScheduleQuota.hard, commercialUsed);
      }
    }
    if (scheduleQuota.sentThisMonth >= scheduleQuota.effectiveMonthlyCap) {
      throw new DomainError(
        'MONTHLY_SEND_CAP_EXCEEDED',
        429,
        `Đã đạt hạn mức gửi hàng tháng (${scheduleQuota.sentThisMonth}/${scheduleQuota.effectiveMonthlyCap}); hãy tăng hạn mức gửi tháng hoặc đợi sang tháng sau`,
        {
          sentThisMonth: scheduleQuota.sentThisMonth,
          effectiveMonthlyCap: scheduleQuota.effectiveMonthlyCap,
          estimatedEligibleCount: eligibleCount,
        },
      );
    }

    const from = await resolveOrgMarketingFrom(ctx, existing.from_local_part, existing.reply_to);
    if (!from.ok) {
      throw new DomainError(
        'MARKETING_DOMAIN_REQUIRED',
        422,
        'Cần xác minh tên miền gửi có SPF hoặc DKIM và DMARC trước khi gửi chiến dịch tiếp thị',
      );
    }

    const sendAt = input.sendAt ? new Date(input.sendAt) : ctx.now;
    if (Number.isNaN(sendAt.getTime())) {
      throw new DomainError('VALIDATION', 422, 'Thời điểm lên lịch gửi không hợp lệ');
    }
    if (sendAt.getTime() > ctx.now.getTime() + MAX_SCHEDULE_AHEAD_MS) {
      throw new DomainError('VALIDATION', 422, 'Chỉ lên lịch gửi trước tối đa 90 ngày');
    }

    await ctx.trx
      .updateTable('ludy_email.campaign')
      .set({
        status: 'scheduled',
        scheduled_at: input.sendAt ? sendAt : sql<Date>`LEAST(pg_catalog.now(), ${ctx.now}::timestamptz)`,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    const loaded = (await loadCampaignWithNames(ctx, existing.id))!;
    ctx.audit({
      campaignId: loaded.id,
      scheduledAt: (loaded.scheduled_at ?? sendAt).toISOString(),
      senderDomain: from.domain,
    });
    return campaignView(loaded, setting.qcLabelEnabled);
  },
});

export const emailCampaignPickWinner = defineCommand({
  name: 'email.campaign.pick_winner',
  input: zEmailCampaignPickWinnerCall.omit({ idempotencyKey: true }),
  risk: 'R2',
  sideEffect: 'external',
  access: MANAGERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'campaign', [
      'ab_winner',
      'ab_winner_decided_at',
      'ab_winner_reason',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<EmailCampaignDetail> => {
    if (!isHumanUser(ctx)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên là con người mới chọn bản thắng A/B được');
    }
    const existing = await loadCampaignWithNames(ctx, input.id, true);
    if (!existing) throw new DomainError('CAMPAIGN_NOT_FOUND', 404, 'Không tìm thấy chiến dịch email này');
    if (!existing.ab_enabled) {
      throw new DomainError('CAMPAIGN_AB_NOT_ENABLED', 409, 'Chiến dịch này không bật thử nghiệm A/B');
    }
    if (existing.status !== 'sending' && existing.status !== 'paused') {
      throw new DomainError('CAMPAIGN_AB_NOT_RUNNING', 409, 'Chỉ chọn bản thắng sớm khi chiến dịch đang chạy hoặc tạm dừng');
    }
    if (!existing.recipient_snapshot_done) {
      throw new DomainError('CAMPAIGN_AB_NOT_STARTED', 409, 'Chiến dịch chưa hoàn tất chia nhóm thử nghiệm A/B');
    }
    if (existing.ab_winner !== null) {
      throw new DomainError('CAMPAIGN_AB_WINNER_ALREADY_DECIDED', 409, 'Chiến dịch này đã chốt bản thắng A/B rồi');
    }

    const customNote = input.reason?.trim() ?? '';
    const winnerReason = customNote ? `manual_pick:${customNote.slice(0, 480)}` : 'manual_pick';

    await ctx.trx
      .updateTable('ludy_email.campaign')
      .set({
        ab_winner: input.winner,
        ab_winner_decided_at: ctx.now,
        ab_winner_reason: winnerReason,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    const loaded = (await loadCampaignWithNames(ctx, existing.id))!;
    ctx.audit({
      campaignId: loaded.id,
      winner: input.winner,
      manual: true,
    });
    return buildCampaignDetail(ctx, loaded);
  },
});

export const emailCampaignPause = defineCommand({
  name: 'email.campaign.pause',
  input: zEmailCampaignRefCall.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [tableWrite(emailManifest.tables, 'ludy_email', 'campaign', ['status', 'paused_at', 'pause_reason', 'updated_at'])],
  handler: async (ctx, input): Promise<EmailCampaign> => {
    if (!isHumanUser(ctx)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên là con người mới tạm dừng được chiến dịch');
    }
    const existing = await loadCampaignWithNames(ctx, input.id, true);
    if (!existing) throw new DomainError('CAMPAIGN_NOT_FOUND', 404, 'Không tìm thấy chiến dịch email này');
    if (existing.status !== 'scheduled' && existing.status !== 'sending') {
      throw new DomainError('CAMPAIGN_CANNOT_PAUSE', 409, 'Chỉ tạm dừng được chiến dịch đang lên lịch hoặc đang gửi');
    }

    await ctx.trx
      .updateTable('ludy_email.campaign')
      .set({
        status: 'paused',
        paused_at: ctx.now,
        pause_reason: 'manual',
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    const setting = await readMarketingSetting(ctx);
    const loaded = (await loadCampaignWithNames(ctx, existing.id))!;
    ctx.audit({ campaignId: loaded.id, previousStatus: existing.status });
    return campaignView(loaded, setting.qcLabelEnabled);
  },
});

export const emailCampaignResume = defineCommand({
  name: 'email.campaign.resume',
  input: zEmailCampaignRefCall.omit({ idempotencyKey: true }),
  risk: 'R2',
  sideEffect: 'external',
  access: MANAGERS,
  writes: [tableWrite(emailManifest.tables, 'ludy_email', 'campaign', ['status', 'paused_at', 'pause_reason', 'updated_at'])],
  handler: async (ctx, input): Promise<EmailCampaign> => {
    if (!isHumanUser(ctx)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên là con người mới tiếp tục gửi chiến dịch được');
    }
    const existing = await loadCampaignWithNames(ctx, input.id, true);
    if (!existing) throw new DomainError('CAMPAIGN_NOT_FOUND', 404, 'Không tìm thấy chiến dịch email này');
    if (existing.status !== 'paused') {
      throw new DomainError('CAMPAIGN_NOT_PAUSED', 409, 'Chiến dịch hiện không ở trạng thái tạm dừng');
    }

    const setting = await readMarketingSetting(ctx);
    if (setting.guardPausedAt !== null) {
      throw new DomainError('MARKETING_GUARD_PAUSED', 409, 'Hãy khôi phục bảo vệ tiếp thị của tổ chức trước khi tiếp tục chiến dịch');
    }
    if (setting.fourEyesEnabled) {
      const eligibleCount = await computeEstimatedEligibleCount(ctx, existing.audience_id, existing.topic_id);
      if (eligibleCount > setting.fourEyesAbove && !(await hasIndependentSecondApprover(ctx, existing))) {
        throw new DomainError(
          'FOUR_EYES_REQUIRED',
          409,
          `Số người nhận hiện tại (${eligibleCount}) vượt ngưỡng ${setting.fourEyesAbove}; cần một chủ sở hữu hoặc quản trị viên khác duyệt (bốn mắt).`,
        );
      }
    }
    const { metrics: resumeQuota } = await computeGuardMetrics(ctx, setting, ctx.now);
    const commercialResumeQuota = getContextEmailQuota(ctx);
    if (commercialResumeQuota && commercialResumeQuota.hard !== null) {
      const commercialUsed = await countMonthlyBillableOutboundEmails(ctx.trx, ctx.orgId, ctx.now, { includeQueued: true });
      if (commercialUsed >= commercialResumeQuota.hard) {
        throw outboundEmailQuotaExceededError(commercialResumeQuota.hard, commercialUsed);
      }
    }
    if (resumeQuota.sentThisMonth >= resumeQuota.effectiveMonthlyCap) {
      throw new DomainError(
        'MONTHLY_SEND_CAP_EXCEEDED',
        429,
        `Đã đạt hạn mức gửi hàng tháng (${resumeQuota.sentThisMonth}/${resumeQuota.effectiveMonthlyCap}); hãy tăng hạn mức gửi tháng hoặc đợi sang tháng sau`,
        {
          sentThisMonth: resumeQuota.sentThisMonth,
          effectiveMonthlyCap: resumeQuota.effectiveMonthlyCap,
        },
      );
    }

    const from = await resolveOrgMarketingFrom(ctx, existing.from_local_part, existing.reply_to);
    if (!from.ok) {
      throw new DomainError(
        'MARKETING_DOMAIN_REQUIRED',
        422,
        'Cần xác minh tên miền gửi có SPF hoặc DKIM và DMARC trước khi tiếp tục chiến dịch',
      );
    }

    await ctx.trx
      .updateTable('ludy_email.campaign')
      .set({
        status: 'sending',
        paused_at: null,
        pause_reason: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    const loaded = (await loadCampaignWithNames(ctx, existing.id))!;
    ctx.audit({ campaignId: loaded.id });
    return campaignView(loaded, setting.qcLabelEnabled);
  },
});

export const emailCampaignCancel = defineCommand({
  name: 'email.campaign.cancel',
  input: zEmailCampaignRefCall.omit({ idempotencyKey: true }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'campaign', ['status', 'cancelled_at', 'updated_at']),
    tableWrite(emailManifest.tables, 'ludy_email', 'campaign_recipient', ['status', 'skip_reason', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<EmailCampaign> => {
    if (!isHumanUser(ctx)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên là con người mới hủy được chiến dịch');
    }
    const existing = await loadCampaignWithNames(ctx, input.id, true);
    if (!existing) throw new DomainError('CAMPAIGN_NOT_FOUND', 404, 'Không tìm thấy chiến dịch email này');
    if (existing.status === 'sent' || existing.status === 'cancelled') {
      throw new DomainError('CAMPAIGN_ALREADY_DONE', 409, 'Không thể hủy chiến dịch đã gửi xong hoặc đã hủy');
    }

    await ctx.trx
      .updateTable('ludy_email.campaign')
      .set({
        status: 'cancelled',
        cancelled_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    await ctx.trx
      .updateTable('ludy_email.campaign_recipient')
      .set({
        status: 'skipped',
        skip_reason: 'cancelled',
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('campaign_id', '=', existing.id)
      .where('status', '=', 'pending')
      .execute();

    const setting = await readMarketingSetting(ctx);
    const loaded = (await loadCampaignWithNames(ctx, existing.id))!;
    ctx.audit({ campaignId: loaded.id, previousStatus: existing.status });
    return campaignView(loaded, setting.qcLabelEnabled);
  },
});

export const emailCampaignTestSend = defineCommand({
  name: 'email.campaign.test_send',
  input: zEmailCampaignTestSendCall.omit({ idempotencyKey: true }),
  risk: 'R2',
  sideEffect: 'external',
  access: MANAGERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'marketing_setting', [
      'qc_label_enabled',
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
  handler: async (ctx, input): Promise<EmailCampaignTestSendResult> => {
    if (!isHumanUser(ctx)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên là con người mới gửi thử được chiến dịch');
    }
    const campaign = await loadCampaignWithNames(ctx, input.id);
    if (!campaign) throw new DomainError('CAMPAIGN_NOT_FOUND', 404, 'Không tìm thấy chiến dịch email này');

    const setting = await readMarketingSetting(ctx);
    const blocks = parseBlocks(campaign.blocks);
    const chosenVariant = input.abVariant ?? 'A';
    if (chosenVariant === 'B' && (!campaign.ab_enabled || !campaign.ab_subject_b)) {
      throw new DomainError('VALIDATION', 422, 'Chiến dịch này chưa có tiêu đề bản B để gửi thử');
    }
    const rawTestSubject = chosenVariant === 'B' ? campaign.ab_subject_b! : campaign.subject;
    const effectiveTestSubject = normalizeCampaignSubject(rawTestSubject, setting.qcLabelEnabled);
    if (effectiveTestSubject.length > 240) {
      throw new DomainError('CAMPAIGN_TEMPLATE_INVALID', 422, 'Tiêu đề email sau khi gắn nhãn [QC] không được vượt quá 240 ký tự');
    }
    const issues = lintEmailCampaign({
      subject: normalizeCampaignSubject(campaign.subject, setting.qcLabelEnabled),
      preheader: campaign.preheader,
      blocks,
      qcLabelEnabled: setting.qcLabelEnabled,
      ...(campaign.ab_enabled
        ? {
            abEnabled: true,
            abSubjectB: normalizeCampaignSubject(campaign.ab_subject_b ?? '', setting.qcLabelEnabled),
            abPreheaderB: campaign.ab_preheader_b,
          }
        : {}),
    });
    const blockingErrors = issues.filter((i) => i.severity === 'error');
    if (blockingErrors.length > 0) {
      throw new DomainError('CAMPAIGN_TEMPLATE_INVALID', 422, blockingErrors[0]!.detail, { issues: blockingErrors });
    }

    const from = await resolveOrgMarketingFrom(ctx, campaign.from_local_part, campaign.reply_to);
    if (!from.ok) {
      throw new DomainError(
        'MARKETING_DOMAIN_REQUIRED',
        422,
        'Cần xác minh tên miền gửi có SPF hoặc DKIM và DMARC trước khi gửi thử chiến dịch',
      );
    }

    const requestedIds = [...new Set(input.memberUserIds)];
    const requestedEmails = [...new Set((input.emails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean))];
    if (requestedIds.length === 0 && requestedEmails.length === 0) {
      throw new DomainError('VALIDATION', 422, 'Select at least one member or enter an email address for test sending');
    }
    if (requestedEmails.length > EMAIL_CAMPAIGN_TEST_SEND_MAX_EXTERNAL) {
      throw new DomainError(
        'VALIDATION',
        422,
        `You can test-send to at most ${EMAIL_CAMPAIGN_TEST_SEND_MAX_EXTERNAL} external email addresses per request`,
      );
    }
    for (const em of requestedEmails) {
      if (!isMailAddress(em)) {
        throw new DomainError('VALIDATION', 422, 'Invalid external email address');
      }
    }

    // Serialize test-send rate-limit and quota checks with the shared marketing_setting row lock
    // used by campaign, sequence, and journey dispatches so send order cannot bypass daily/monthly caps.
    const lockedSettingRow = await ensureMarketingSettingForWrite(ctx);
    const liveSetting = settingView(lockedSettingRow);
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`email.campaign.test_send:${ctx.orgId}`}, 0))`.execute(
      ctx.trx,
    );

    const profileByUser = new Map<string, { email: string; displayName: string }>();
    if (requestedIds.length > 0) {
      // Strictly restrict member test sends to active members of this org via ludy_kernel.member_profiles(uuid[]).
      const { rows: profileRows } = await sql<{ user_id: string; email: string | null; display_name: string | null }>`
        SELECT user_id, email, display_name FROM ludy_kernel.member_profiles(${requestedIds}::uuid[])`.execute(ctx.trx);
      for (const r of profileRows) {
        const em = r.email?.trim().toLowerCase() ?? '';
        if (em) {
          profileByUser.set(r.user_id, { email: em, displayName: r.display_name?.trim() || em });
        }
      }
    }

    type TestTarget =
      | { kind: 'member'; userId: string; email: string; displayName: string }
      | { kind: 'external'; email: string; displayName: string; hash: string };

    const validTargets: TestTarget[] = [];
    const seenEmails = new Set<string>();
    for (const userId of requestedIds) {
      const prof = profileByUser.get(userId);
      if (!prof || seenEmails.has(prof.email)) continue;
      seenEmails.add(prof.email);
      validTargets.push({ kind: 'member', userId, ...prof });
    }

    const externalCandidates = requestedEmails.filter((em) => !seenEmails.has(em));
    let skippedCount = 0;
    let externalSuppressedCount = 0;
    let externalUnsubscribedCount = 0;
    let externalFreqCapSkippedCount = 0;
    const externalEmailHashes: string[] = [];
    let sendingManagerReplyTo: string | null = null;
    if (externalCandidates.length > 0) {
      const evaluated = await computeGuardMetrics(ctx, liveSetting, ctx.now);
      if (liveSetting.guardPausedAt || evaluated.breached) {
        throw new DomainError(
          'MARKETING_GUARD_PAUSED',
          422,
          'Marketing sending is paused by the deliverability guard; resolve bounce/complaint limits before sending external test emails',
        );
      }
      // Reuse suppressedEmailHashes('marketing') and unsubscribedEmails() so enqueue checks match marketing opt-out rules.
      const hashByEmail = await mailAddressHashes(ctx, externalCandidates);
      const uniqueHashes = [...new Set(hashByEmail.values())];
      const suppressedHashes = await suppressedEmailHashes(ctx, uniqueHashes, ['marketing'], ctx.now);
      const unsubscribed = await unsubscribedEmails(
        ctx,
        externalCandidates.map((email) => ({ email })),
      );
      if (!from.replyTo && ctx.actor.type === 'user') {
        const { rows: senderRows } = await sql<{ email: string | null }>`
          SELECT email FROM ludy_kernel.member_profiles(ARRAY[${ctx.actor.userId}::uuid])`.execute(ctx.trx);
        const senderEmail = senderRows[0]?.email?.trim().toLowerCase() ?? '';
        if (senderEmail && isMailAddress(senderEmail)) {
          sendingManagerReplyTo = senderEmail;
        }
      }

      // Enforce per-address 24h marketing frequency cap across campaigns, sequences, journeys, and external test sends.
      const dayAgo = new Date(ctx.now.getTime() - 86_400_000);
      const recent24hCounts = new Map<string, number>();
      if (uniqueHashes.length > 0) {
        const { rows: freqRows } = await sql<{ to_hash: string; cnt: string }>`
          SELECT m.to_hash, pg_catalog.count(*)::text AS cnt
            FROM ludy_kernel.mail_message m
           WHERE m.org_id = ${ctx.orgId}::uuid
             AND m.stream = 'marketing'
             AND m.to_hash = ANY(${uniqueHashes}::text[])
             AND (
               m.status IN ('queued', 'sending')
               OR (
                 m.status IN ('sent', 'delivered', 'bounced', 'complained', 'ambiguous')
                 AND COALESCE(m.sent_at, m.created_at) >= ${dayAgo}
               )
             )
           GROUP BY m.to_hash`.execute(ctx.trx);
        for (const r of freqRows) recent24hCounts.set(r.to_hash, Number(r.cnt));
      }

      for (const email of externalCandidates) {
        seenEmails.add(email);
        const hash = hashByEmail.get(email)!;
        externalEmailHashes.push(hash);
        if (suppressedHashes.has(hash)) {
          skippedCount += 1;
          externalSuppressedCount += 1;
          continue;
        }
        if (unsubscribed.emails.has(email)) {
          skippedCount += 1;
          externalUnsubscribedCount += 1;
          continue;
        }
        const priorCount = recent24hCounts.get(hash) ?? 0;
        if (priorCount >= EMAIL_MAX_24H_MARKETING_PER_ADDRESS) {
          skippedCount += 1;
          externalFreqCapSkippedCount += 1;
          continue;
        }
        recent24hCounts.set(hash, priorCount + 1);
        validTargets.push({ kind: 'external', email, displayName: email, hash });
      }
    }

    if (validTargets.length === 0) {
      if (requestedEmails.length === 0) {
        throw new DomainError('NO_MEMBER_RECIPIENTS', 422, 'Chỉ gửi thử được tới thành viên hiện tại có email của tổ chức');
      }
      ctx.audit({
        campaignId: campaign.id,
        queuedCount: 0,
        skippedCount,
        memberCount: 0,
        externalCount: 0,
        externalSuppressedCount,
        externalUnsubscribedCount,
        externalFreqCapSkippedCount,
        ...(externalEmailHashes.length > 0 ? { externalEmailHashes } : {}),
      });
      return { queuedCount: 0, skippedCount, mailedUserIds: [], mailedEmails: [] };
    }

    const hourAgo = new Date(ctx.now.getTime() - 60 * 60 * 1000);
    const { rows: recentTestRows } = await sql<{ n: number }>`
      SELECT pg_catalog.count(*)::integer AS n
        FROM ludy_kernel.mail_message m
       WHERE m.org_id = ${ctx.orgId}::uuid
         AND m.source IN ('email.campaign_test', 'email.campaign_test_external')
         AND m.status IN ('queued', 'sending', 'sent', 'delivered', 'bounced', 'complained', 'ambiguous')
         AND m.created_at >= ${hourAgo}`.execute(ctx.trx);
    const sentInLastHour = Number(recentTestRows[0]?.n ?? 0);
    if (sentInLastHour + validTargets.length > EMAIL_CAMPAIGN_TEST_SEND_HOURLY_CAP) {
      throw new DomainError(
        'TEST_SEND_RATE_LIMITED',
        429,
        `Test-send hourly limit reached (${sentInLastHour}/${EMAIL_CAMPAIGN_TEST_SEND_HOURLY_CAP} per hour for this organization)`,
      );
    }

    const externalTargetCount = validTargets.filter((t) => t.kind === 'external').length;
    if (externalTargetCount > 0) {
      const { metrics: capMetrics } = await computeGuardMetrics(ctx, liveSetting, ctx.now);
      if (capMetrics.sentToday + externalTargetCount > capMetrics.effectiveDailyCap) {
        throw new DomainError(
          'DAILY_CAP_EXCEEDED',
          429,
          `Daily send cap exceeded (${capMetrics.sentToday}/${capMetrics.effectiveDailyCap})`,
        );
      }
      if (capMetrics.sentThisMonth + externalTargetCount > capMetrics.effectiveMonthlyCap) {
        throw new DomainError(
          'MONTHLY_SEND_CAP_EXCEEDED',
          429,
          `Monthly send cap exceeded (${capMetrics.sentThisMonth}/${capMetrics.effectiveMonthlyCap})`,
        );
      }
    }

    const mailRecords = await batchCreateMailMessages(
      ctx,
      validTargets.map((t) => ({
        // External test sends use the marketing stream so queue-time begin checks, suppressions,
        // soft-bounce pauses, and guard counters are enforced identically to real marketing mail.
        stream: t.kind === 'external' ? 'marketing' : 'transactional',
        source: t.kind === 'external' ? 'email.campaign_test_external' : 'email.campaign_test',
        sourceId: campaign.id,
        templateKey: 'email.campaign_test',
        to: t.email,
        subject: chosenVariant === 'B' ? `[TEST B] ${effectiveTestSubject}` : `[TEST] ${effectiveTestSubject}`,
        status: 'queued',
        messageIdDomain: from.domain,
        payload: {
          campaignId: campaign.id,
          campaignRevision: campaign.revision,
          contentHash: campaign.content_hash,
          recipientName: t.displayName,
          recipientEmail: t.email,
          ...(t.kind === 'external' ? { isExternalTest: true } : {}),
          ...(t.kind === 'external' && sendingManagerReplyTo ? { testReplyTo: sendingManagerReplyTo } : {}),
          ...(campaign.ab_enabled ? { abVariant: chosenVariant } : {}),
        },
      })),
    );

    let queuedCount = 0;
    const mailedUserIds: string[] = [];
    const mailedEmails: string[] = [];
    for (let i = 0; i < mailRecords.length; i += 1) {
      const rec = mailRecords[i]!;
      const target = validTargets[i]!;
      if (rec.status === 'suppressed') {
        skippedCount += 1;
      } else {
        queuedCount += 1;
        if (target.kind === 'member') {
          mailedUserIds.push(target.userId);
        } else {
          mailedEmails.push(target.email);
        }
      }
    }

    ctx.audit({
      campaignId: campaign.id,
      queuedCount,
      skippedCount,
      memberCount: mailedUserIds.length,
      externalCount: mailedEmails.length,
      externalSuppressedCount,
      externalUnsubscribedCount,
      externalFreqCapSkippedCount,
      ...(externalEmailHashes.length > 0 ? { externalEmailHashes } : {}),
    });
    return { queuedCount, skippedCount, mailedUserIds, mailedEmails };
  },
});

export const emailMarketingStatus = defineQuery({
  name: 'email.marketing.status',
  input: z.strictObject({}),
  access: MEMBERS,
  handler: async (ctx): Promise<EmailMarketingStatus> => {
    const setting = await readMarketingSetting(ctx);
    const { metrics } = await computeGuardMetrics(ctx, setting, new Date());
    return { setting, metrics };
  },
});

export const emailMarketingSettingUpdate = defineCommand({
  name: 'email.marketing_setting.update',
  input: zEmailMarketingSettingUpdateCall.omit({ idempotencyKey: true }),
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'marketing_setting', [
      'qc_label_enabled',
      'four_eyes_enabled',
      'four_eyes_above',
      'click_tracking_enabled',
      'open_tracking_enabled',
      'monthly_send_cap',
      'api_daily_send_cap',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<EmailMarketingSetting> => {
    if (!isHumanUser(ctx)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên là con người mới sửa cài đặt tiếp thị');
    }
    const existing = await ensureMarketingSettingForWrite(ctx);
    const updated = (await ctx.trx
      .updateTable('ludy_email.marketing_setting')
      .set({
        qc_label_enabled: input.qcLabelEnabled ?? existing.qc_label_enabled,
        four_eyes_enabled: input.fourEyesEnabled ?? existing.four_eyes_enabled,
        four_eyes_above: input.fourEyesAbove ?? existing.four_eyes_above,
        click_tracking_enabled: input.clickTrackingEnabled ?? existing.click_tracking_enabled,
        open_tracking_enabled: input.openTrackingEnabled ?? existing.open_tracking_enabled,
        monthly_send_cap: input.monthlySendCap !== undefined ? input.monthlySendCap : existing.monthly_send_cap,
        api_daily_send_cap: input.apiDailySendCap !== undefined ? input.apiDailySendCap : existing.api_daily_send_cap,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .returning([...SETTING_COLS])
      .executeTakeFirstOrThrow()) as MarketingSettingRow;

    ctx.audit({
      qcLabelEnabled: updated.qc_label_enabled,
      fourEyesEnabled: updated.four_eyes_enabled,
      fourEyesAbove: updated.four_eyes_above,
      clickTrackingEnabled: updated.click_tracking_enabled,
      openTrackingEnabled: updated.open_tracking_enabled,
      monthlySendCap: updated.monthly_send_cap,
      apiDailySendCap: updated.api_daily_send_cap,
    });
    return settingView(updated);
  },
});

export const emailGuardResume = defineCommand({
  name: 'email.guard.resume',
  input: zEmailGuardResumeCall.omit({ idempotencyKey: true }),
  risk: 'R2',
  sideEffect: 'internal',
  access: ['owner'],
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'marketing_setting', [
      'guard_paused_at',
      'guard_pause_reason',
      'guard_resumed_at',
      'guard_resumed_by',
      'guard_resume_reason',
      'updated_at',
    ]),
    tableWrite(emailManifest.tables, 'ludy_email', 'sequence_enrollment', [
      'status',
      'next_send_at',
      'stopped_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<EmailMarketingStatus> => {
    if (!isHumanUser(ctx)) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu tổ chức mới khôi phục được luồng gửi tiếp thị');
    }
    const existing = await ensureMarketingSettingForWrite(ctx);
    if (!existing.guard_paused_at) {
      throw new DomainError('MARKETING_GUARD_NOT_PAUSED', 409, 'Luồng tiếp thị hiện không bị tạm dừng bởi cơ chế bảo vệ');
    }

    const updated = (await ctx.trx
      .updateTable('ludy_email.marketing_setting')
      .set({
        guard_paused_at: null,
        guard_pause_reason: null,
        guard_resumed_at: ctx.now,
        guard_resumed_by: ctx.actor.userId,
        guard_resume_reason: input.reason,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .returning([...SETTING_COLS])
      .executeTakeFirstOrThrow()) as MarketingSettingRow;

    // Bounded recovery for any legacy or rolling-deploy guard-paused sequence enrollments
    // (last 14 days, active tenant with email app enabled, no active or newer enrollment,
    // active approved sequence with remaining steps, contact still non-erased and subscribed).
    // Spread over 1..60 min so dispatch re-runs full live consent, suppression, reply, and cap checks (#13305, #13350).
    const { rows: recoveredRows } = await sql<{ id: string }>`
      WITH candidates AS (
        SELECT DISTINCT ON (e.sequence_id, e.contact_point_id)
          e.id
        FROM ludy_email.sequence_enrollment e
        JOIN ludy_email.sequence s
          ON s.org_id = e.org_id
         AND s.id = e.sequence_id
        JOIN ludy_kernel.tenant t
          ON t.org_id = e.org_id
         AND t.status = 'active'
        JOIN ludy_kernel.contact_point cp
          ON cp.org_id = e.org_id
         AND cp.id = e.contact_point_id
         AND cp.erased_at IS NULL
        JOIN ludy_email.subscription sub
          ON sub.org_id = e.org_id
         AND sub.contact_point_id = e.contact_point_id
         AND sub.topic_id = s.topic_id
         AND sub.status = 'subscribed'
        WHERE e.org_id = ${ctx.orgId}::uuid
          AND e.status = 'paused'
          AND COALESCE(e.stopped_at, e.updated_at) >= ${ctx.now}::timestamptz - interval '14 days'
          AND s.status = 'active'
          AND s.approved_content_hash IS NOT NULL
          AND ludy_kernel.org_app_on(e.org_id, 'email')
          AND EXISTS (
            SELECT 1
              FROM ludy_email.sequence_step st
             WHERE st.org_id = e.org_id
               AND st.sequence_id = e.sequence_id
               AND st.step_order > e.current_step
          )
          AND NOT EXISTS (
            SELECT 1
              FROM ludy_email.sequence_enrollment other_e
             WHERE other_e.org_id = e.org_id
               AND other_e.sequence_id = e.sequence_id
               AND other_e.contact_point_id = e.contact_point_id
               AND other_e.id <> e.id
               AND (
                 other_e.status = 'active'
                 OR other_e.enrolled_at > e.enrolled_at
                 OR (other_e.enrolled_at = e.enrolled_at AND other_e.id > e.id)
               )
          )
        ORDER BY
          e.sequence_id,
          e.contact_point_id,
          e.enrolled_at DESC,
          e.id DESC
      )
      UPDATE ludy_email.sequence_enrollment AS e
         SET status = 'active',
             stopped_at = NULL,
             next_send_at = ${ctx.now}::timestamptz
               + interval '1 minute'
               + (pg_catalog.abs(pg_catalog.hashtextextended(e.id::text, 0) % 3541)::int * interval '1 second'),
             updated_at = ${ctx.now}::timestamptz
        FROM candidates c
       WHERE e.org_id = ${ctx.orgId}::uuid
         AND e.id = c.id
         AND e.status = 'paused'
      RETURNING e.id`.execute(ctx.trx);

    const setting = settingView(updated);
    const { metrics } = await computeGuardMetrics(ctx, setting, ctx.now);
    ctx.audit({
      resumedBy: ctx.actor.userId,
      resumed: true,
      recoveredPausedSequenceEnrollments: recoveredRows.length,
    });
    return { setting, metrics };
  },
});

// ---------------------------------------------------------------------------
// Worker system commands & render-time queries
// ---------------------------------------------------------------------------

async function finalizeCampaignIfDone(
  ctx: CommandContext,
  campaignId: string,
  opts: { onlyIfSending?: boolean } = {},
): Promise<void> {
  // Lock the campaign row FIRST so concurrent finalizers serialize and the second recount
  // observes the first transaction's committed recipient update under READ COMMITTED (#8203).
  const campaign = await ctx.trx
    .selectFrom('ludy_email.campaign')
    .select(['status', 'recipient_snapshot_done', 'ab_enabled', 'ab_winner'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', campaignId)
    .forUpdate()
    .executeTakeFirst();
  if (!campaign) return;
  if (opts.onlyIfSending && campaign.status !== 'sending') return;

  const countsRows = await ctx.trx
    .selectFrom('ludy_email.campaign_recipient')
    .select(['status', sql<string>`count(*)::text`.as('cnt')])
    .where('org_id', '=', ctx.orgId)
    .where('campaign_id', '=', campaignId)
    .groupBy('status')
    .execute();

  let total = 0;
  let remaining = 0;
  let queuedCount = 0;
  let skippedCount = 0;

  for (const r of countsRows) {
    const n = Number(r.cnt);
    total += n;
    if (r.status === 'pending' || r.status === 'queued') {
      remaining += n;
    } else if (r.status === 'skipped') {
      skippedCount += n;
    }
    if (r.status !== 'pending' && r.status !== 'skipped') {
      queuedCount += n;
    }
  }

  const shouldComplete =
    campaign.status === 'sending' &&
    campaign.recipient_snapshot_done &&
    remaining === 0 &&
    (!campaign.ab_enabled || campaign.ab_winner !== null);
  await ctx.trx
    .updateTable('ludy_email.campaign')
    .set({
      total_recipients: total,
      queued_count: queuedCount,
      skipped_count: skippedCount,
      ...(shouldComplete ? { status: 'sent', sent_at: ctx.now } : {}),
      updated_at: ctx.now,
    })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', campaignId)
    .execute();
}

async function reconcileCampaignQueuedRecipients(ctx: CommandContext, campaignId: string): Promise<void> {
  const { rows: settled } = await sql<{ rec_id: string; mail_status: string; mail_sent_at: Date | null }>`
    SELECT r.id AS rec_id, m.status AS mail_status, m.sent_at AS mail_sent_at
      FROM ludy_email.campaign_recipient r
      JOIN ludy_kernel.mail_message m ON m.org_id = r.org_id AND m.id = r.mail_message_id
     WHERE r.org_id = ${ctx.orgId}::uuid
       AND r.campaign_id = ${campaignId}::uuid
       AND r.status = 'queued'
       AND m.status IN ('sent', 'delivered', 'bounced', 'complained', 'suppressed', 'failed', 'ambiguous')
     LIMIT 500
     FOR UPDATE OF r SKIP LOCKED`.execute(ctx.trx);

  const groups = new Map<string, { status: EmailCampaignRecipientStatus; sentAt: Date | null; ids: string[] }>();
  for (const row of settled) {
    const status = row.mail_status as EmailCampaignRecipientStatus;
    const sentAt = row.mail_sent_at ? new Date(row.mail_sent_at) : null;
    const key = `${status}|${sentAt ? sentAt.toISOString() : ''}`;
    const existing = groups.get(key);
    if (existing) {
      existing.ids.push(row.rec_id);
    } else {
      groups.set(key, { status, sentAt, ids: [row.rec_id] });
    }
  }

  for (const group of groups.values()) {
    await ctx.trx
      .updateTable('ludy_email.campaign_recipient')
      .set({
        status: group.status,
        ...(group.sentAt ? { sent_at: group.sentAt } : {}),
        ...(group.status === 'suppressed' ? { skip_reason: 'suppressed' } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', group.ids)
      .executeTakeFirst();
  }
}

export const emailCampaignDispatch = defineCommand({
  name: 'email.campaign.dispatch',
  input: z.strictObject({
    campaignId: zId,
    batchLimit: z.number().int().min(1).max(500).default(DEFAULT_BATCH_LIMIT),
    perDomainCap: z.number().int().min(1).max(500).default(DEFAULT_PER_DOMAIN_BATCH),
  }),
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'marketing_setting', [
      'warmup_daily_cap',
      'warmup_last_scaled_on',
      'guard_paused_at',
      'guard_pause_reason',
      'guard_complaint_rate',
      'guard_bounce_rate',
      'updated_at',
    ]),
    tableWrite(emailManifest.tables, 'ludy_email', 'campaign', [
      'status',
      'started_at',
      'sent_at',
      'paused_at',
      'pause_reason',
      'recipient_snapshot_done',
      'total_recipients',
      'queued_count',
      'skipped_count',
      'ab_test_started_at',
      'ab_winner',
      'ab_winner_decided_at',
      'ab_winner_reason',
      'updated_at',
    ]),
    tableWrite(emailManifest.tables, 'ludy_email', 'campaign_recipient', [
      'campaign_id',
      'contact_point_id',
      'status',
      'mail_message_id',
      'skip_reason',
      'queued_at',
      'ab_variant',
      'ab_phase',
      'updated_at',
    ]),
    tableWrite(emailManifest.tables, 'ludy_email', 'campaign_link', [
      'org_id',
      'campaign_id',
      'revision',
      'url_sha256',
      'target_url',
      'click_count',
      'ab_variant',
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
  handler: async (ctx, input): Promise<{ action: string; queued: number; skipped: number }> => {
    const campaign = await loadCampaignWithNames(ctx, input.campaignId, true);
    if (!campaign) return { action: 'missing', queued: 0, skipped: 0 };

    if (campaign.status === 'scheduled') {
      if (campaign.scheduled_at && campaign.scheduled_at.getTime() > ctx.now.getTime()) {
        return { action: 'not_due', queued: 0, skipped: 0 };
      }
      await ctx.trx
        .updateTable('ludy_email.campaign')
        .set({
          status: 'sending',
          started_at: campaign.started_at ?? ctx.now,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', campaign.id)
        .execute();
    } else if (
      campaign.status === 'paused' &&
      campaign.paused_at &&
      ((campaign.pause_reason === 'daily_cap' && vietnamToday(campaign.paused_at) < vietnamToday(ctx.now)) ||
        (campaign.pause_reason === 'monthly_cap' && vietnamMonth(campaign.paused_at) < vietnamMonth(ctx.now)))
    ) {
      await ctx.trx
        .updateTable('ludy_email.campaign')
        .set({
          status: 'sending',
          paused_at: null,
          pause_reason: null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', campaign.id)
        .execute();
    } else if (campaign.status === 'sending') {
      if (campaign.scheduled_at && campaign.scheduled_at.getTime() > ctx.now.getTime() && !campaign.started_at) {
        return { action: 'not_due', queued: 0, skipped: 0 };
      }
    } else {
      return { action: 'ignored', queued: 0, skipped: 0 };
    }

    await reconcileCampaignQueuedRecipients(ctx, campaign.id);

    const guardCheck = await enforceMarketingGuardInTx(ctx, ctx.now);
    if (guardCheck.paused) {
      await ctx.trx
        .updateTable('ludy_email.campaign')
        .set({
          status: 'paused',
          paused_at: ctx.now,
          pause_reason: 'guard',
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', campaign.id)
        .execute();
      return { action: 'paused_guard', queued: 0, skipped: 0 };
    }

    const from = await resolveOrgMarketingFrom(ctx, campaign.from_local_part, campaign.reply_to);
    if (!from.ok) {
      if (from.spfRecheckPending) {
        return { action: 'deferred_spf_recheck', queued: 0, skipped: 0 };
      }
      await ctx.trx
        .updateTable('ludy_email.campaign')
        .set({
          status: 'paused',
          paused_at: ctx.now,
          pause_reason: 'domain_failing',
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', campaign.id)
        .execute();
      return { action: 'paused_domain', queued: 0, skipped: 0 };
    }

    // Progress warm-up daily cap across Vietnam calendar days only when yesterday reached at least half
    // of the cap and stayed strictly under the hard-bounce and complaint pause thresholds (#8208, #13215).
    const { settingRow, effectiveDailyCap } = await progressWarmupIfDueInTx(ctx, ctx.now);

    if (!campaign.recipient_snapshot_done) {
      const audience = await loadAudienceRow(ctx, campaign.audience_id);
      const candidates = await resolveSubscribedAudienceCandidates(ctx, audience, campaign.topic_id);
      if (campaign.ab_enabled) {
        const hashesByEmail = candidates.length > 0
          ? await mailAddressHashes(ctx, candidates.map((c) => c.email))
          : new Map<string, string>();
        const uniqueCandidateHashes = [...new Set(hashesByEmail.values())];
        const activeSuppressed = new Set<string>();
        if (uniqueCandidateHashes.length > 0) {
          const { rows: sups } = await sql<{ to_hash: string }>`
            SELECT to_hash
              FROM ludy_kernel.mail_suppression
             WHERE org_id = ${ctx.orgId}::uuid
               AND to_hash = ANY(${uniqueCandidateHashes}::text[])
               AND scope <> 'followup'
               AND lifted_at IS NULL`.execute(ctx.trx);
          for (const s of sups) activeSuppressed.add(s.to_hash);
        }
        const eligibleCandidates = candidates.filter((c) => {
          const h = hashesByEmail.get(c.email);
          return !h || !activeSuppressed.has(h);
        });
        if (
          settingRow.four_eyes_enabled &&
          eligibleCandidates.length > settingRow.four_eyes_above &&
          !(await hasIndependentSecondApprover(ctx, campaign))
        ) {
          await ctx.trx
            .updateTable('ludy_email.campaign')
            .set({
              status: 'paused',
              paused_at: ctx.now,
              pause_reason: 'manual',
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', campaign.id)
            .execute();
          return { action: 'paused_four_eyes', queued: 0, skipped: 0 };
        }
        const split = splitAbTestRecipients(
          campaign.id,
          eligibleCandidates,
          campaign.ab_split_percent ?? EMAIL_AB_DEFAULT_SPLIT_PERCENT,
        );
        if (!split.ok) {
          await ctx.trx
            .updateTable('ludy_email.campaign')
            .set({
              status: 'paused',
              paused_at: ctx.now,
              pause_reason: 'manual',
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', campaign.id)
            .execute();
          ctx.audit({
            event: 'campaign_ab_min_recipients_paused',
            campaignId: campaign.id,
            minRequired: split.minRequired,
            actual: split.actual,
          });
          return { action: 'paused_ab_min_recipients', queued: 0, skipped: 0 };
        }
        for (let i = 0; i < split.assignments.length; i += 250) {
          const chunk = split.assignments.slice(i, i + 250);
          await ctx.trx
            .insertInto('ludy_email.campaign_recipient')
            .values(
              chunk.map((a) => ({
                org_id: ctx.orgId,
                campaign_id: campaign.id,
                contact_point_id: a.item.contactPointId,
                status: 'pending' as const,
                ab_phase: a.abPhase,
                ab_variant: a.abVariant,
              })),
            )
            .onConflict((oc) => oc.columns(['org_id', 'campaign_id', 'contact_point_id']).doNothing())
            .execute();
        }
      } else {
        if (settingRow.four_eyes_enabled && candidates.length > settingRow.four_eyes_above && !(await hasIndependentSecondApprover(ctx, campaign))) {
          await ctx.trx
            .updateTable('ludy_email.campaign')
            .set({
              status: 'paused',
              paused_at: ctx.now,
              pause_reason: 'manual',
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', campaign.id)
            .execute();
          return { action: 'paused_four_eyes', queued: 0, skipped: 0 };
        }
        if (candidates.length > 0) {
          for (let i = 0; i < candidates.length; i += 250) {
            const chunk = candidates.slice(i, i + 250);
            await ctx.trx
              .insertInto('ludy_email.campaign_recipient')
              .values(
                chunk.map((c) => ({
                  org_id: ctx.orgId,
                  campaign_id: campaign.id,
                  contact_point_id: c.contactPointId,
                  status: 'pending' as const,
                })),
              )
              .onConflict((oc) => oc.columns(['org_id', 'campaign_id', 'contact_point_id']).doNothing())
              .execute();
          }
        }
      }
      await ctx.trx
        .updateTable('ludy_email.campaign')
        .set({
          recipient_snapshot_done: true,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', campaign.id)
        .execute();
    } else if (
      settingRow.four_eyes_enabled &&
      campaign.total_recipients > settingRow.four_eyes_above &&
      !(await hasIndependentSecondApprover(ctx, campaign))
    ) {
      await ctx.trx
        .updateTable('ludy_email.campaign')
        .set({
          status: 'paused',
          paused_at: ctx.now,
          pause_reason: 'manual',
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', campaign.id)
        .execute();
      return { action: 'paused_four_eyes', queued: 0, skipped: 0 };
    }

    let abTestStartedAt = campaign.ab_test_started_at;
    let abWinner = campaign.ab_winner;

    if (campaign.ab_enabled && !abWinner) {
      const testStatusRows = await ctx.trx
        .selectFrom('ludy_email.campaign_recipient')
        .select(['status', sql<string>`count(*)::text`.as('cnt')])
        .where('org_id', '=', ctx.orgId)
        .where('campaign_id', '=', campaign.id)
        .where('ab_phase', '=', 'test')
        .groupBy('status')
        .execute();
      let pendingTest = 0;
      let queuedTest = 0;
      for (const row of testStatusRows) {
        const n = Number(row.cnt);
        if (row.status === 'pending') pendingTest += n;
        else if (row.status === 'queued') queuedTest += n;
      }
      if (pendingTest === 0) {
        if (abTestStartedAt === null) {
          abTestStartedAt = ctx.now;
          await ctx.trx
            .updateTable('ludy_email.campaign')
            .set({ ab_test_started_at: abTestStartedAt, updated_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', campaign.id)
            .execute();
        }
        if (queuedTest > 0) {
          await finalizeCampaignIfDone(ctx, campaign.id);
          return { action: 'ab_test_in_flight', queued: 0, skipped: 0 };
        }
        const waitMs = (campaign.ab_wait_hours ?? EMAIL_AB_DEFAULT_WAIT_HOURS) * 3_600_000;
        if (ctx.now.getTime() < abTestStartedAt.getTime() + waitMs) {
          await finalizeCampaignIfDone(ctx, campaign.id);
          return { action: 'ab_waiting', queued: 0, skipped: 0 };
        }
        const abAnalytics = await computeAbVariantAnalytics(ctx, campaign.id);
        const decision = evaluateAbTestWinner({
          metric: campaign.ab_winner_metric ?? 'clicks',
          clickTrackingEnabled: settingRow.click_tracking_enabled,
          variantA: abAnalytics.variantA,
          variantB: abAnalytics.variantB,
        });
        await ctx.trx
          .updateTable('ludy_email.campaign')
          .set({
            ab_winner: decision.winner,
            ab_winner_decided_at: ctx.now,
            ab_winner_reason: decision.winnerCode,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', campaign.id)
          .execute();
        abWinner = decision.winner;
        ctx.audit({
          event: 'campaign_ab_winner_decided',
          campaignId: campaign.id,
          winner: decision.winner,
          abWinnerCode: decision.winnerCode,
          metricUsed: decision.metricUsed,
        });
      }
    }

    const remainingDaily = Math.max(0, effectiveDailyCap - guardCheck.status.metrics.sentToday);
    let remainingMonthly = Math.max(
      0,
      guardCheck.status.metrics.effectiveMonthlyCap - guardCheck.status.metrics.sentThisMonth,
    );
    const commercialDispatchQuota = getContextEmailQuota(ctx);
    if (commercialDispatchQuota && commercialDispatchQuota.hard !== null) {
      const commercialUsed = await countMonthlyBillableOutboundEmails(ctx.trx, ctx.orgId, ctx.now, { includeQueued: true });
      remainingMonthly = Math.min(remainingMonthly, Math.max(0, commercialDispatchQuota.hard - commercialUsed));
    }
    if (remainingMonthly === 0 || remainingDaily === 0) {
      let pendingProbe = ctx.trx
        .selectFrom('ludy_email.campaign_recipient')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('campaign_id', '=', campaign.id)
        .where('status', '=', 'pending');
      if (campaign.ab_enabled && !abWinner) {
        pendingProbe = pendingProbe.where('ab_phase', '=', 'test');
      }
      const hasPending = await pendingProbe.limit(1).executeTakeFirst();
      if (hasPending) {
        const capReason = remainingMonthly === 0 ? 'monthly_cap' : 'daily_cap';
        await ctx.trx
          .updateTable('ludy_email.campaign')
          .set({
            status: 'paused',
            paused_at: ctx.now,
            pause_reason: capReason,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', campaign.id)
          .execute();
        return { action: capReason === 'monthly_cap' ? 'paused_monthly_cap' : 'paused_daily_cap', queued: 0, skipped: 0 };
      }
      await finalizeCampaignIfDone(ctx, campaign.id);
      return { action: 'done', queued: 0, skipped: 0 };
    }

    const takeLimit = Math.min(input.batchLimit, remainingDaily, remainingMonthly);
    let pendingQuery = ctx.trx
      .selectFrom('ludy_email.campaign_recipient')
      .select(['id', 'contact_point_id', 'ab_variant', 'ab_phase'])
      .where('org_id', '=', ctx.orgId)
      .where('campaign_id', '=', campaign.id)
      .where('status', '=', 'pending');
    if (campaign.ab_enabled && !abWinner) {
      pendingQuery = pendingQuery.where('ab_phase', '=', 'test');
    }
    const pendingRows = await pendingQuery
      .orderBy('id', 'asc')
      .limit(takeLimit * 2)
      .forUpdate()
      .skipLocked()
      .execute();

    if (pendingRows.length === 0) {
      await finalizeCampaignIfDone(ctx, campaign.id);
      return { action: 'done', queued: 0, skipped: 0 };
    }

    const cpIds = pendingRows.map((r) => r.contact_point_id);
    const cpRows = await ctx.trx
      .selectFrom('ludy_kernel.contact_point as cp')
      .select(['cp.id', 'cp.value_norm', 'cp.erased_at'])
      .where('cp.org_id', '=', ctx.orgId)
      .where('cp.id', 'in', cpIds)
      .execute();
    const cpById = new Map(cpRows.map((c) => [c.id, c]));

    const subRows = await ctx.trx
      .selectFrom('ludy_email.subscription')
      .select(['contact_point_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('topic_id', '=', campaign.topic_id)
      .where('contact_point_id', 'in', cpIds)
      .execute();
    const subStatusByCp = new Map(subRows.map((s) => [s.contact_point_id, s.status]));

    const validEmails = [...new Set(cpRows.filter((c) => c.erased_at === null && c.value_norm).map((c) => c.value_norm!))];
    const hashByEmail = await mailAddressHashes(ctx, validEmails);
    const uniqueHashes = [...new Set(hashByEmail.values())];

    // 3-in-24h marketing cap per address (Decree 91/2020, email plan 3.7) and batch suppression lookup.
    const recent24hCounts = new Map<string, number>();
    const suppressedHashes = new Set<string>();
    if (uniqueHashes.length > 0) {
      const since24h = new Date(ctx.now.getTime() - 86_400_000);
      const { rows: freqRows } = await sql<{ to_hash: string; cnt: string }>`
        SELECT to_hash, pg_catalog.count(*)::text AS cnt
          FROM ludy_kernel.mail_message
         WHERE org_id = ${ctx.orgId}::uuid
           AND stream = 'marketing'
           AND to_hash = ANY(${uniqueHashes}::text[])
           AND (
             status IN ('queued', 'sending')
             OR (
               status IN ('sent', 'delivered', 'bounced', 'complained', 'ambiguous')
               AND COALESCE(sent_at, created_at) >= ${since24h}
             )
           )
         GROUP BY to_hash`.execute(ctx.trx);
      for (const fr of freqRows) {
        recent24hCounts.set(fr.to_hash, Number(fr.cnt));
      }
      const supRows = await ctx.trx
        .selectFrom('ludy_kernel.mail_suppression')
        .select('to_hash')
        .where('org_id', '=', ctx.orgId)
        .where('to_hash', 'in', uniqueHashes)
        .where('scope', '<>', 'followup')
        .where('lifted_at', 'is', null)
        .execute();
      for (const sr of supRows) {
        suppressedHashes.add(sr.to_hash);
      }
    }

    const toQueue: Array<{
      recipientId: string;
      contactPointId: string;
      email: string;
      hash: string;
      abPhase: EmailAbPhase | null;
      abVariant: EmailAbVariant | null;
    }> = [];
    const domainBatchCount = new Map<string, number>();
    const skippedByReason = new Map<EmailCampaignSkipReason, string[]>();
    let skipped = 0;
    const recordSkip = (reason: EmailCampaignSkipReason, id: string): void => {
      const list = skippedByReason.get(reason);
      if (list) list.push(id);
      else skippedByReason.set(reason, [id]);
      skipped += 1;
    };

    for (const pr of pendingRows) {
      if (toQueue.length >= takeLimit) break;
      const cp = cpById.get(pr.contact_point_id);
      if (!cp || cp.erased_at !== null || !cp.value_norm) {
        recordSkip('erased', pr.id);
        continue;
      }

      if (subStatusByCp.get(pr.contact_point_id) !== 'subscribed') {
        recordSkip('unsubscribed', pr.id);
        continue;
      }

      const email = cp.value_norm;
      const hash = hashByEmail.get(email) ?? (await mailAddressHash(ctx, email));
      if (suppressedHashes.has(hash)) {
        recordSkip('suppressed', pr.id);
        continue;
      }

      const priorCount = recent24hCounts.get(hash) ?? 0;
      if (priorCount >= EMAIL_MAX_24H_MARKETING_PER_ADDRESS) {
        recordSkip('freq_cap_24h', pr.id);
        continue;
      }

      // Per-receiving-domain pacing: leave excess for the next tick while staying pending.
      const recvDomain = extractEmailDomain(email);
      const domCount = domainBatchCount.get(recvDomain) ?? 0;
      if (domCount >= input.perDomainCap) {
        continue;
      }
      domainBatchCount.set(recvDomain, domCount + 1);
      recent24hCounts.set(hash, priorCount + 1);
      toQueue.push({
        recipientId: pr.id,
        contactPointId: pr.contact_point_id,
        email,
        hash,
        abPhase: (pr.ab_phase as EmailAbPhase | null) ?? null,
        abVariant: (pr.ab_variant as EmailAbVariant | null) ?? null,
      });
    }

    for (const [reason, ids] of skippedByReason.entries()) {
      await ctx.trx
        .updateTable('ludy_email.campaign_recipient')
        .set({ status: 'skipped', skip_reason: reason, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', ids)
        .executeTakeFirst();
    }

    let queued = 0;
    if (toQueue.length > 0) {
      const effectiveVariantOf = (item: (typeof toQueue)[number]): EmailAbVariant | null => {
        if (!campaign.ab_enabled) return null;
        if (item.abPhase === 'remainder') return 'winner';
        return item.abVariant ?? 'A';
      };

      if (settingRow.click_tracking_enabled) {
        const blocks = parseBlocks(campaign.blocks);
        const sharedFields = {
          ...(from.orgName ? { org_name: from.orgName } : {}),
          brand_name: deploymentBrandName(),
          topic_name: campaign.topic_name,
        };
        const linkVariants = campaign.ab_enabled
          ? [...new Set(toQueue.map((item) => effectiveVariantOf(item) ?? 'A'))]
          : ([''] as const);
        const linkRows = linkVariants.flatMap((variant) => {
          const utmParams = resolveCampaignUtmParams(
            {
              name: campaign.name,
              abEnabled: campaign.ab_enabled,
              utmEnabled: campaign.utm_enabled,
              utmSource: campaign.utm_source,
              utmMedium: campaign.utm_medium,
              utmCampaign: campaign.utm_campaign,
              utmContent: campaign.utm_content,
            },
            variant,
          );
          return extractCampaignOutboundLinks(blocks, sharedFields, utmParams).map((link) => ({
            org_id: ctx.orgId,
            campaign_id: campaign.id,
            revision: campaign.revision,
            url_sha256: link.urlSha256,
            target_url: link.targetUrl,
            click_count: 0,
            ab_variant: variant,
          }));
        });
        if (linkRows.length > 0) {
          await ctx.trx
            .insertInto('ludy_email.campaign_link')
            .values(linkRows)
            .onConflict((oc) => oc.columns(['org_id', 'campaign_id', 'revision', 'url_sha256', 'ab_variant']).doNothing())
            .execute();
        }
      }

      const normalizedSubjectA = normalizeCampaignSubject(campaign.subject, settingRow.qc_label_enabled);
      const normalizedSubjectB =
        campaign.ab_enabled && campaign.ab_subject_b
          ? normalizeCampaignSubject(campaign.ab_subject_b, settingRow.qc_label_enabled)
          : normalizedSubjectA;

      const mailRecords = await batchCreateMailMessages(
        ctx,
        toQueue.map((item) => {
          const effVariant = effectiveVariantOf(item);
          const subjectLetter: EmailAbWinner =
            !campaign.ab_enabled
              ? 'A'
              : effVariant === 'B'
                ? 'B'
                : effVariant === 'winner'
                  ? abWinner === 'B'
                    ? 'B'
                    : 'A'
                  : 'A';
          return {
            stream: 'marketing',
            source: 'email.campaign',
            sourceId: campaign.id,
            templateKey: 'email.campaign',
            to: item.email,
            subject: subjectLetter === 'B' ? normalizedSubjectB : normalizedSubjectA,
            status: 'queued',
            messageIdDomain: from.domain,
            payload: {
              contactPointId: item.contactPointId,
              topicId: campaign.topic_id,
              campaignRevision: campaign.revision,
              clickTrackingEnabled: settingRow.click_tracking_enabled,
              openTrackingEnabled: settingRow.open_tracking_enabled,
              ...(effVariant ? { abVariant: effVariant } : {}),
            },
          };
        }),
      );

      const mailUpdates = mailRecords.map((rec, i) => {
        const item = toQueue[i]!;
        const suppressed = rec.status === 'suppressed';
        if (suppressed) {
          skipped += 1;
        } else {
          queued += 1;
        }
        return {
          id: item.recipientId,
          status: suppressed ? 'skipped' : 'queued',
          skip_reason: suppressed ? 'suppressed' : null,
          mail_message_id: rec.id,
          queued_at: suppressed ? null : ctx.now.toISOString(),
          ab_variant: !suppressed && item.abPhase === 'remainder' ? 'winner' : null,
        };
      });

      await sql`
        UPDATE ludy_email.campaign_recipient AS r
           SET status = u.status,
               skip_reason = u.skip_reason,
               mail_message_id = u.mail_message_id,
               queued_at = u.queued_at,
               ab_variant = COALESCE(r.ab_variant, u.ab_variant),
               updated_at = ${ctx.now}
          FROM pg_catalog.jsonb_to_recordset(${JSON.stringify(mailUpdates)}::jsonb)
            AS u(id uuid, status text, skip_reason text, mail_message_id uuid, queued_at timestamptz, ab_variant text)
         WHERE r.org_id = ${ctx.orgId}::uuid
           AND r.id = u.id`.execute(ctx.trx);
    }

    if (campaign.ab_enabled && !abWinner && abTestStartedAt === null) {
      const stillPendingTest = await ctx.trx
        .selectFrom('ludy_email.campaign_recipient')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('campaign_id', '=', campaign.id)
        .where('ab_phase', '=', 'test')
        .where('status', '=', 'pending')
        .limit(1)
        .executeTakeFirst();
      if (!stillPendingTest) {
        await ctx.trx
          .updateTable('ludy_email.campaign')
          .set({ ab_test_started_at: ctx.now, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', campaign.id)
          .execute();
      }
    }

    await finalizeCampaignIfDone(ctx, campaign.id);

    if (queued > 0 && queued >= remainingMonthly) {
      let pendingAfter = ctx.trx
        .selectFrom('ludy_email.campaign_recipient')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('campaign_id', '=', campaign.id)
        .where('status', '=', 'pending');
      if (campaign.ab_enabled && !abWinner) {
        pendingAfter = pendingAfter.where('ab_phase', '=', 'test');
      }
      const hasPendingAfter = await pendingAfter.limit(1).executeTakeFirst();
      if (hasPendingAfter) {
        await ctx.trx
          .updateTable('ludy_email.campaign')
          .set({
            status: 'paused',
            paused_at: ctx.now,
            pause_reason: 'monthly_cap',
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', campaign.id)
          .execute();
        return { action: 'paused_monthly_cap', queued, skipped };
      }
    }

    return { action: 'dispatched', queued, skipped };
  },
});

export const emailCampaignMailSettled = defineCommand({
  name: 'email.campaign.mail_settled',
  input: z.strictObject({
    mailMessageId: zId,
    outcome: z.enum(['sent', 'failed', 'ambiguous', 'suppressed']),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'campaign_recipient', ['status', 'skip_reason', 'sent_at', 'updated_at']),
    tableWrite(emailManifest.tables, 'ludy_email', 'campaign', ['status', 'sent_at', 'total_recipients', 'queued_count', 'skipped_count', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<{ updated: boolean }> => {
    const rec = await ctx.trx
      .selectFrom('ludy_email.campaign_recipient')
      .select(['id', 'campaign_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('mail_message_id', '=', input.mailMessageId)
      .forUpdate()
      .executeTakeFirst();
    if (!rec) return { updated: false };

    const mailRow = await ctx.trx
      .selectFrom('ludy_kernel.mail_message')
      .select(['status', 'sent_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.mailMessageId)
      .executeTakeFirst();

    const mappedFromInput: EmailCampaignRecipientStatus =
      input.outcome === 'sent'
        ? 'sent'
        : input.outcome === 'ambiguous'
          ? 'ambiguous'
          : input.outcome === 'suppressed'
            ? 'suppressed'
            : 'failed';
    const nextStatus: EmailCampaignRecipientStatus =
      mailRow &&
      (mailRow.status === 'sent' ||
        mailRow.status === 'delivered' ||
        mailRow.status === 'bounced' ||
        mailRow.status === 'complained' ||
        mailRow.status === 'suppressed' ||
        mailRow.status === 'failed' ||
        mailRow.status === 'ambiguous')
        ? mailRow.status
        : mappedFromInput;

    const prevStatus = rec.status as EmailCampaignRecipientStatus;
    await ctx.trx
      .updateTable('ludy_email.campaign_recipient')
      .set({
        status: nextStatus,
        ...(mailRow?.sent_at ? { sent_at: mailRow.sent_at } : input.outcome === 'sent' ? { sent_at: ctx.now } : {}),
        ...(nextStatus === 'suppressed' ? { skip_reason: 'suppressed' } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', rec.id)
      .execute();

    // Update counters by delta only when queued/skipped membership changed, and skip the full
    // recipient recount and campaign row lock unless no unlocked pending/queued rows remain (#8203).
    // FOR KEY SHARE SKIP LOCKED ensures concurrent final settles all enter finalizeCampaignIfDone
    // and serialize on its campaign lock so the last committer marks the campaign sent with exact counts.
    // `nextStatus` is always a settled status (never 'pending' or 'skipped'), so it always counts toward `queued_count`.
    const queuedDelta = prevStatus === 'pending' || prevStatus === 'skipped' ? 1 : 0;
    const skippedDelta = prevStatus === 'skipped' ? -1 : 0;

    const { rows: remainingProbe } = await sql<{ id: string }>`
      SELECT id
        FROM ludy_email.campaign_recipient
       WHERE org_id = ${ctx.orgId}::uuid
         AND campaign_id = ${rec.campaign_id}::uuid
         AND status IN ('pending', 'queued')
       LIMIT 1
       FOR KEY SHARE SKIP LOCKED`.execute(ctx.trx);

    if (remainingProbe.length > 0) {
      if (queuedDelta !== 0 || skippedDelta !== 0) {
        await ctx.trx
          .updateTable('ludy_email.campaign')
          .set({
            queued_count: sql<number>`pg_catalog.greatest(0, queued_count + ${queuedDelta})`,
            skipped_count: sql<number>`pg_catalog.greatest(0, skipped_count + ${skippedDelta})`,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', rec.campaign_id)
          .execute();
      }
    } else {
      await finalizeCampaignIfDone(ctx, rec.campaign_id, {
        onlyIfSending: queuedDelta === 0 && skippedDelta === 0,
      });
    }
    return { updated: true };
  },
});

export const emailCampaignEventSettled = defineCommand({
  name: 'email.campaign.event_settled',
  input: z.strictObject({
    mailMessageId: zId,
    kind: z.enum(['delivered', 'bounce_hard', 'bounce_soft', 'complaint', 'unsubscribe']),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'campaign_recipient', ['status', 'updated_at']),
    tableWrite(emailManifest.tables, 'ludy_email', 'marketing_setting', [
      'guard_paused_at',
      'guard_pause_reason',
      'guard_complaint_rate',
      'guard_bounce_rate',
      'updated_at',
    ]),
    tableWrite(emailManifest.tables, 'ludy_email', 'campaign', ['status', 'paused_at', 'pause_reason', 'updated_at']),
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
  handler: async (ctx, input): Promise<{ guardPaused: boolean }> => {
    const rec = await ctx.trx
      .selectFrom('ludy_email.campaign_recipient')
      .select(['id', 'campaign_id'])
      .where('org_id', '=', ctx.orgId)
      .where('mail_message_id', '=', input.mailMessageId)
      .forUpdate()
      .executeTakeFirst();

    if (rec) {
      const mailRow = await ctx.trx
        .selectFrom('ludy_kernel.mail_message')
        .select('status')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.mailMessageId)
        .executeTakeFirst();
      const nextStatus: EmailCampaignRecipientStatus | null =
        mailRow &&
        (mailRow.status === 'delivered' ||
          mailRow.status === 'bounced' ||
          mailRow.status === 'complained' ||
          mailRow.status === 'suppressed' ||
          mailRow.status === 'failed' ||
          mailRow.status === 'ambiguous')
          ? mailRow.status
          : input.kind === 'delivered'
            ? 'delivered'
            : input.kind === 'bounce_hard'
              ? 'bounced'
              : input.kind === 'complaint'
                ? 'complained'
                : null;
      if (nextStatus) {
        await ctx.trx
          .updateTable('ludy_email.campaign_recipient')
          .set({ status: nextStatus, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', rec.id)
          .execute();
      }
    }

    if (input.kind === 'complaint' || input.kind === 'bounce_hard') {
      const res = await enforceMarketingGuardInTx(ctx, ctx.now);
      return { guardPaused: res.paused };
    }
    return { guardPaused: false };
  },
});

export const emailGuardEvaluate = defineCommand({
  name: 'email.guard.evaluate',
  input: z.strictObject({}),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'marketing_setting', [
      'guard_paused_at',
      'guard_pause_reason',
      'guard_complaint_rate',
      'guard_bounce_rate',
      'updated_at',
    ]),
    tableWrite(emailManifest.tables, 'ludy_email', 'campaign', ['status', 'paused_at', 'pause_reason', 'updated_at']),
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
  handler: async (ctx): Promise<EmailMarketingStatus> => {
    const res = await enforceMarketingGuardInTx(ctx, ctx.now);
    return res.status;
  },
});

export interface CampaignRenderContextLink {
  id: string;
  urlSha256: string;
  targetUrl: string;
}

export interface CampaignRenderContextResult {
  sendable: boolean;
  skipReason?: 'cancelled' | 'paused' | 'erased' | 'unsubscribed' | 'domain_failing' | 'content_changed';
  subject: string;
  html: string;
  text: string;
  fromName: string;
  fromAddress: string;
  replyTo: string | null;
  listId: string;
  feedbackId: string;
  senderDomainId?: string | null;
  dkimSelector?: string | null;
  clickTrackingEnabled?: boolean;
  openTrackingEnabled?: boolean;
  campaignRevision?: number;
  clickLinks?: readonly CampaignRenderContextLink[];
}

export const emailCampaignRenderContext = defineQuery({
  name: 'email.campaign.render_context',
  input: z.strictObject({
    campaignId: zId,
    contactPointId: zId.optional(),
    topicId: zId.optional(),
    campaignRevision: z.number().int().positive().optional(),
    expectedContentHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    clickTrackingSnapshot: z.boolean().optional(),
    openTrackingSnapshot: z.boolean().optional(),
    abVariant: z.enum(EMAIL_AB_VARIANTS).optional(),
    testRecipientName: z.string().optional(),
    testRecipientEmail: z.string().optional(),
    isExternalTest: z.boolean().optional(),
    testReplyTo: z.string().trim().toLowerCase().max(254).refine(isMailAddress, 'Invalid reply-to address').optional(),
    brandName: z.string().default('Ludy'),
    publicUrl: z.string().trim().min(1).max(340).optional(),
    unsubscribeUrl: z.string().nullable().default(null),
  }),
  access: 'system',
  handler: async (ctx, input): Promise<CampaignRenderContextResult> => {
    const campaign = await loadCampaignWithNames(ctx, input.campaignId);
    if (!campaign) {
      throw new DomainError('CAMPAIGN_NOT_FOUND', 404, 'Không tìm thấy chiến dịch email này');
    }

    const from = await resolveOrgMarketingFrom(ctx, campaign.from_local_part, campaign.reply_to);
    if (!from.ok) {
      return {
        sendable: false,
        skipReason: 'domain_failing',
        subject: campaign.subject,
        html: '',
        text: '',
        fromName: from.orgName || input.brandName,
        fromAddress: '',
        replyTo: campaign.reply_to,
        listId: '',
        feedbackId: '',
      };
    }

    const setting = await readMarketingSetting(ctx);
    const useVariantB =
      campaign.ab_enabled &&
      Boolean(campaign.ab_subject_b) &&
      (input.abVariant === 'B' || (input.abVariant === 'winner' && campaign.ab_winner === 'B'));
    const rawSubject = useVariantB ? campaign.ab_subject_b! : campaign.subject;
    const effectivePreheader = useVariantB ? (campaign.ab_preheader_b ?? campaign.preheader) : campaign.preheader;
    const subjectTemplate = normalizeCampaignSubject(rawSubject, setting.qcLabelEnabled);
    const blocks = parseBlocks(campaign.blocks);
    const orgLocale = await readOrgEmailLocale(ctx);
    const resolvedPublicUrl = resolveEmailDefaultPublicUrl({
      explicitPublicUrl: input.publicUrl,
      configuredPublicUrl: deploymentPublicUrl(),
      localizationPack: orgLocale.localizationPack,
    });
    const baseFields = sampleMergeFields(from.orgName || input.brandName, input.brandName, resolvedPublicUrl, {
      locale: campaign.locale,
      localizationPack: orgLocale.localizationPack,
    });
    const linkAbVariant = campaign.ab_enabled ? (input.abVariant ?? 'A') : '';
    const utmParams = resolveCampaignUtmParams(
      {
        name: campaign.name,
        abEnabled: campaign.ab_enabled,
        utmEnabled: campaign.utm_enabled,
        utmSource: campaign.utm_source,
        utmMedium: campaign.utm_medium,
        utmCampaign: campaign.utm_campaign,
        utmContent: campaign.utm_content,
      },
      linkAbVariant,
    );

    if (input.testRecipientEmail) {
      // Reject stale test renders when the draft was modified after queuing (pinned revision/contentHash).
      if (
        (input.campaignRevision !== undefined && campaign.revision !== input.campaignRevision) ||
        (input.expectedContentHash !== undefined && campaign.content_hash !== input.expectedContentHash)
      ) {
        return {
          sendable: false,
          skipReason: 'content_changed',
          subject: subjectTemplate,
          html: '',
          text: '',
          fromName: from.name || input.brandName,
          fromAddress: from.address,
          replyTo: from.replyTo,
          listId: `<${campaign.topic_id}.${from.domain}>`,
          feedbackId: `${campaign.id}:${ctx.orgId}:campaign-test:ludy`,
        };
      }
      // Fail closed at send time if an external test recipient unsubscribed or the org guard paused/breached after enqueue.
      if (input.isExternalTest) {
        if (setting.guardPausedAt) {
          return {
            sendable: false,
            skipReason: 'paused',
            subject: subjectTemplate,
            html: '',
            text: '',
            fromName: from.name || input.brandName,
            fromAddress: from.address,
            replyTo: from.replyTo,
            listId: `<${campaign.topic_id}.${from.domain}>`,
            feedbackId: `${campaign.id}:${ctx.orgId}:campaign-test:ludy`,
          };
        }
        const liveGuard = await computeGuardMetrics(ctx, setting, new Date());
        if (liveGuard.breached) {
          return {
            sendable: false,
            skipReason: 'paused',
            subject: subjectTemplate,
            html: '',
            text: '',
            fromName: from.name || input.brandName,
            fromAddress: from.address,
            replyTo: from.replyTo,
            listId: `<${campaign.topic_id}.${from.domain}>`,
            feedbackId: `${campaign.id}:${ctx.orgId}:campaign-test:ludy`,
          };
        }
        const unsub = await unsubscribedEmails(ctx, [{ email: input.testRecipientEmail }]);
        if (unsub.emails.has(input.testRecipientEmail.trim().toLowerCase())) {
          return {
            sendable: false,
            skipReason: 'unsubscribed',
            subject: subjectTemplate,
            html: '',
            text: '',
            fromName: from.name || input.brandName,
            fromAddress: from.address,
            replyTo: from.replyTo,
            listId: `<${campaign.topic_id}.${from.domain}>`,
            feedbackId: `${campaign.id}:${ctx.orgId}:campaign-test:ludy`,
          };
        }
      }
      const effectiveTestReplyTo = from.replyTo ?? input.testReplyTo ?? null;
      const rendered = renderEmailTemplate(
        {
          kind: 'campaign',
          locale: campaign.locale,
          subject: useVariantB ? `[TEST B] ${subjectTemplate}` : `[TEST] ${subjectTemplate}`,
          preheader: effectivePreheader,
          // A test mail of a draft an AI app wrote carries no remote image (a tracking pixel in it would tell a stranger's server when a member opened it): each shows as its description.
          blocks: campaign.ai_drafted ? withoutRemoteImages(blocks, campaign.locale) : blocks,
        },
        {
          ...baseFields,
          org_name: from.orgName || input.brandName,
          brand_name: input.brandName,
          recipient_name: input.testRecipientName ?? input.testRecipientEmail,
          recipient_email: input.testRecipientEmail,
          topic_name: campaign.topic_name,
        },
        undefined,
        {
          utm: utmParams,
          localizationPack: orgLocale.localizationPack,
          countryCode: orgLocale.countryCode,
          legalAddress: orgLocale.address,
          publicUrl: resolvedPublicUrl,
          isTestEmail: true,
          hasTestReplyTo: Boolean(effectiveTestReplyTo),
        },
      );
      return {
        sendable: true,
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
        fromName: from.name || input.brandName,
        fromAddress: from.address,
        replyTo: effectiveTestReplyTo,
        listId: `<${campaign.topic_id}.${from.domain}>`,
        feedbackId: `${campaign.id}:${ctx.orgId}:campaign-test:ludy`,
        senderDomainId: from.senderDomainId,
        dkimSelector: from.dkimSelector,
        clickTrackingEnabled: false,
        openTrackingEnabled: false,
        clickLinks: [],
      };
    }

    if (campaign.status === 'cancelled') {
      return {
        sendable: false,
        skipReason: 'cancelled',
        subject: subjectTemplate,
        html: '',
        text: '',
        fromName: from.name || input.brandName,
        fromAddress: from.address,
        replyTo: from.replyTo,
        listId: `<${campaign.topic_id}.${from.domain}>`,
        feedbackId: `${campaign.id}:${ctx.orgId}:marketing:ludy`,
      };
    }

    let recipientName = baseFields.recipient_name;
    let recipientEmail = baseFields.recipient_email;
    if (input.contactPointId) {
      const cp = await ctx.trx
        .selectFrom('ludy_kernel.contact_point as cp')
        .innerJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'cp.org_id').onRef('p.id', '=', 'cp.party_id'))
        .select(['cp.value_norm', 'cp.erased_at', 'p.name as party_name'])
        .where('cp.org_id', '=', ctx.orgId)
        .where('cp.id', '=', input.contactPointId)
        .executeTakeFirst();
      if (!cp || cp.erased_at !== null || !cp.value_norm) {
        return {
          sendable: false,
          skipReason: 'erased',
          subject: subjectTemplate,
          html: '',
          text: '',
          fromName: from.name || input.brandName,
          fromAddress: from.address,
          replyTo: from.replyTo,
          listId: `<${campaign.topic_id}.${from.domain}>`,
          feedbackId: `${campaign.id}:${ctx.orgId}:marketing:ludy`,
        };
      }
      const sub = await ctx.trx
        .selectFrom('ludy_email.subscription')
        .select('status')
        .where('org_id', '=', ctx.orgId)
        .where('contact_point_id', '=', input.contactPointId)
        .where('topic_id', '=', input.topicId ?? campaign.topic_id)
        .executeTakeFirst();
      if (sub?.status !== 'subscribed') {
        return {
          sendable: false,
          skipReason: 'unsubscribed',
          subject: subjectTemplate,
          html: '',
          text: '',
          fromName: from.name || input.brandName,
          fromAddress: from.address,
          replyTo: from.replyTo,
          listId: `<${campaign.topic_id}.${from.domain}>`,
          feedbackId: `${campaign.id}:${ctx.orgId}:marketing:ludy`,
        };
      }
      recipientName = cp.party_name;
      recipientEmail = cp.value_norm;
    }

    const unsubUrl = input.unsubscribeUrl ?? baseFields.unsubscribe_url ?? `${resolvedPublicUrl}/unsubscribe/preview`;
    const footer: MarketingFooterContext = {
      legalName: from.orgName || input.brandName,
      legalAddress:
        orgLocale.address?.trim() ||
        defaultLegalAddressForPack(orgLocale.localizationPack, campaign.locale, orgLocale.countryCode),
      topicReason:
        campaign.locale === 'vi'
          ? `bạn đã đăng ký nhận "${campaign.topic_name}"`
          : `you subscribed to "${campaign.topic_name}"`,
      unsubscribeUrl: unsubUrl,
      preferencesUrl: unsubUrl,
    };

    const rendered = renderEmailTemplate(
      {
        kind: 'campaign',
        locale: campaign.locale,
        subject: subjectTemplate,
        preheader: effectivePreheader,
        blocks,
      },
      {
        ...baseFields,
        org_name: from.orgName || input.brandName,
        brand_name: input.brandName,
        recipient_name: recipientName,
        recipient_email: recipientEmail,
        topic_name: campaign.topic_name,
        unsubscribe_url: unsubUrl,
        preferences_url: unsubUrl,
      },
      footer,
      { utm: utmParams },
    );

    const linkRevision = input.campaignRevision ?? campaign.revision;
    const trackingActive = setting.clickTrackingEnabled && (input.clickTrackingSnapshot ?? true);
    const openTrackingActive = setting.openTrackingEnabled && (input.openTrackingSnapshot ?? true);
    const clickLinks: CampaignRenderContextLink[] = trackingActive
      ? (
          await ctx.trx
            .selectFrom('ludy_email.campaign_link')
            .select(['id', 'url_sha256', 'target_url'])
            .where('org_id', '=', ctx.orgId)
            .where('campaign_id', '=', campaign.id)
            .where('revision', '=', linkRevision)
            .where('ab_variant', '=', linkAbVariant)
            .orderBy('created_at', 'asc')
            .orderBy('id', 'asc')
            .execute()
        ).map((l) => ({
          id: l.id,
          urlSha256: l.url_sha256,
          targetUrl: l.target_url,
        }))
      : [];

    return {
      sendable: true,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      fromName: from.name || input.brandName,
      fromAddress: from.address,
      replyTo: from.replyTo,
      listId: `<${campaign.topic_id}.${from.domain}>`,
      feedbackId: `${campaign.id}:${ctx.orgId}:marketing:ludy`,
      senderDomainId: from.senderDomainId,
      dkimSelector: from.dkimSelector,
      clickTrackingEnabled: trackingActive,
      openTrackingEnabled: openTrackingActive,
      campaignRevision: linkRevision,
      clickLinks,
    };
  },
});

export const emailLintQuery = defineQuery({
  name: 'email.lint',
  input: zEmailLintInput,
  access: MEMBERS,
  handler: async (ctx, input): Promise<EmailLintResult> => {
    const setting = await readMarketingSetting(ctx);
    const qcLabelEnabled = input.kind === 'campaign' ? (input.qcLabelEnabled ?? setting.qcLabelEnabled) : false;
    const issues =
      input.kind === 'campaign'
        ? lintEmailCampaignContent({
            subject: input.subject,
            preheader: input.preheader,
            blocks: input.blocks,
            qcLabelEnabled,
            ...(input.abEnabled
              ? {
                  abEnabled: true,
                  abSubjectB: input.abSubjectB ?? null,
                  abPreheaderB: input.abPreheaderB ?? null,
                }
              : {}),
          })
        : lintEmailContent({
            kind: input.kind,
            slot: input.slot ?? null,
            subject: input.subject,
            preheader: input.preheader,
            blocks: input.blocks,
            qcLabelEnabled,
          });
    return {
      issues,
      qcLabelEnabled,
      hasErrors: issues.some((i) => i.severity === 'error'),
      hasWarnings: issues.some((i) => i.severity === 'warning'),
    };
  },
});

export interface EmailWelcomeEnqueueResult {
  queued: boolean;
  mailMessageId?: string | undefined;
  skipReason?:
    | 'unsubscribed'
    | 'already_sent'
    | 'no_template'
    | 'template_unpublished'
    | 'erased'
    | 'suppressed'
    | 'domain_unverified'
    | 'guard_paused'
    | 'daily_cap'
    | 'monthly_cap'
    | 'freq_cap_24h'
    | undefined;
}

// System-only welcome email enqueue triggered once when a subscription becomes active via double opt-in
// confirmation or a single-opt-in signup form (#8187). Goes through the exact same marketing gates
// (active consent, suppression, 3-in-24h cap, daily cap, marketing guard, verified domain, Decree 91/2020 [QC]
// + unsubscribe footer) and stamps `subscription.welcome_sent_at` so re-confirmation never sends again.
export const emailWelcomeEnqueue = defineCommand({
  name: 'email.welcome.enqueue',
  input: z.strictObject({
    contactPointId: zId,
    topicId: zId,
  }),
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'subscription', ['welcome_sent_at', 'updated_at']),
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
  target: (input) => ({ type: 'email.topic', id: input.topicId }),
  handler: async (ctx, input): Promise<EmailWelcomeEnqueueResult> => {
    const sub = await ctx.trx
      .selectFrom('ludy_email.subscription')
      .select(['id', 'status', 'welcome_sent_at'])
      .where('org_id', '=', ctx.orgId)
      .where('contact_point_id', '=', input.contactPointId)
      .where('topic_id', '=', input.topicId)
      .forUpdate()
      .executeTakeFirst();
    if (!sub || sub.status !== 'subscribed') {
      ctx.audit({ contactPointId: input.contactPointId, topicId: input.topicId, queued: false, skipReason: 'unsubscribed' });
      return { queued: false, skipReason: 'unsubscribed' };
    }
    if (sub.welcome_sent_at !== null) {
      ctx.audit({ contactPointId: input.contactPointId, topicId: input.topicId, queued: false, skipReason: 'already_sent' });
      return { queued: false, skipReason: 'already_sent' };
    }

    const topic = await ctx.trx
      .selectFrom('ludy_email.topic')
      .select(['id', 'welcome_template_id', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.topicId)
      .executeTakeFirst();
    if (!topic || topic.archived_at !== null || !topic.welcome_template_id) {
      ctx.audit({ contactPointId: input.contactPointId, topicId: input.topicId, queued: false, skipReason: 'no_template' });
      return { queued: false, skipReason: 'no_template' };
    }

    const tpl = await ctx.trx
      .selectFrom('ludy_email.template as t')
      .innerJoin('ludy_email.template_version as tv', (j) =>
        j
          .onRef('tv.org_id', '=', 't.org_id')
          .onRef('tv.template_id', '=', 't.id')
          .onRef('tv.version', '=', 't.published_version'),
      )
      .select(['t.id', 't.kind', 't.archived_at', 'tv.version', 'tv.subject'])
      .where('t.org_id', '=', ctx.orgId)
      .where('t.id', '=', topic.welcome_template_id)
      .where('t.kind', '=', 'campaign')
      .where('t.archived_at', 'is', null)
      .executeTakeFirst();
    if (!tpl) {
      ctx.audit({ contactPointId: input.contactPointId, topicId: input.topicId, queued: false, skipReason: 'template_unpublished' });
      return { queued: false, skipReason: 'template_unpublished' };
    }

    const cp = await ctx.trx
      .selectFrom('ludy_kernel.contact_point')
      .select(['id', 'kind', 'value_norm', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.contactPointId)
      .executeTakeFirst();
    if (!cp || cp.erased_at !== null || cp.kind !== 'email' || !cp.value_norm) {
      ctx.audit({ contactPointId: input.contactPointId, topicId: input.topicId, queued: false, skipReason: 'erased' });
      return { queued: false, skipReason: 'erased' };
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
    if (activeSup) {
      ctx.audit({ contactPointId: input.contactPointId, topicId: input.topicId, queued: false, skipReason: 'suppressed' });
      return { queued: false, skipReason: 'suppressed' };
    }

    // Pre-enqueue gate only: welcome mail rows store template/contact IDs (never a From address).
    // If SPF recheck is pending after a BYO provider switch, enqueue normally; mail_queued_due and runMailJob
    // hold the queued email.welcome row until DNS re-verification finishes, and email.welcome.render_context
    // resolves the verified From address at delivery render time.
    const fromEligibility = await resolveOrgMarketingFrom(ctx, 'no-reply', null);
    if (!fromEligibility.ok && !fromEligibility.spfRecheckPending) {
      ctx.audit({ contactPointId: input.contactPointId, topicId: input.topicId, queued: false, skipReason: 'domain_unverified' });
      return { queued: false, skipReason: 'domain_unverified' };
    }

    const guard = await enforceMarketingGuardInTx(ctx, ctx.now);
    if (guard.paused) {
      ctx.audit({ contactPointId: input.contactPointId, topicId: input.topicId, queued: false, skipReason: 'guard_paused' });
      return { queued: false, skipReason: 'guard_paused' };
    }
    if (guard.status.metrics.sentToday >= guard.status.metrics.effectiveDailyCap) {
      ctx.audit({ contactPointId: input.contactPointId, topicId: input.topicId, queued: false, skipReason: 'daily_cap' });
      return { queued: false, skipReason: 'daily_cap' };
    }
    if (guard.status.metrics.sentThisMonth >= guard.status.metrics.effectiveMonthlyCap) {
      ctx.audit({ contactPointId: input.contactPointId, topicId: input.topicId, queued: false, skipReason: 'monthly_cap' });
      return { queued: false, skipReason: 'monthly_cap' };
    }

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
      ctx.audit({ contactPointId: input.contactPointId, topicId: input.topicId, queued: false, skipReason: 'freq_cap_24h' });
      return { queued: false, skipReason: 'freq_cap_24h' };
    }

    const normalizedSubject = normalizeCampaignSubject(tpl.subject, guard.status.setting.qcLabelEnabled);
    const mailRecords = await batchCreateMailMessages(ctx, [
      {
        stream: 'marketing',
        source: 'email.welcome',
        sourceId: sub.id,
        templateKey: 'email.welcome',
        to: cp.value_norm,
        subject: normalizedSubject,
        status: 'queued',
        payload: {
          subscriptionId: sub.id,
          contactPointId: cp.id,
          topicId: topic.id,
          templateId: tpl.id,
          templateVersion: tpl.version,
        },
      },
    ]);

    const mailRecord = mailRecords[0];
    if (!mailRecord || mailRecord.status !== 'queued') {
      ctx.audit({ contactPointId: cp.id, topicId: topic.id, queued: false, skipReason: 'suppressed' });
      return { queued: false, skipReason: 'suppressed' };
    }

    await ctx.trx
      .updateTable('ludy_email.subscription')
      .set({ welcome_sent_at: ctx.now, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', sub.id)
      .execute();

    ctx.audit({
      contactPointId: cp.id,
      topicId: topic.id,
      templateId: tpl.id,
      templateVersion: tpl.version,
      queued: true,
    });
    return { queued: true, mailMessageId: mailRecord.id };
  },
});

export const emailWelcomeRenderContext = defineQuery({
  name: 'email.welcome.render_context',
  input: z.strictObject({
    contactPointId: zId,
    topicId: zId,
    templateId: zId,
    templateVersion: z.number().int().positive(),
    brandName: z.string().default('Ludy'),
    publicUrl: z.string().trim().min(1).max(340).optional(),
    unsubscribeUrl: z.string().nullable().default(null),
  }),
  access: 'system',
  handler: async (ctx, input): Promise<CampaignRenderContextResult> => {
    const topic = await ctx.trx
      .selectFrom('ludy_email.topic')
      .select(['id', 'name', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.topicId)
      .executeTakeFirst();
    if (!topic || topic.archived_at !== null) {
      return {
        sendable: false,
        skipReason: 'cancelled',
        subject: '',
        html: '',
        text: '',
        fromName: input.brandName,
        fromAddress: '',
        replyTo: null,
        listId: '',
        feedbackId: '',
      };
    }

    const tpl = await ctx.trx
      .selectFrom('ludy_email.template as t')
      .innerJoin('ludy_email.template_version as tv', (j) =>
        j.onRef('tv.org_id', '=', 't.org_id').onRef('tv.template_id', '=', 't.id'),
      )
      .select(['t.id', 't.locale', 't.kind', 'tv.version', 'tv.subject', 'tv.preheader', 'tv.blocks'])
      .where('t.org_id', '=', ctx.orgId)
      .where('t.id', '=', input.templateId)
      .where('t.kind', '=', 'campaign')
      .where('t.archived_at', 'is', null)
      .where('t.published_version', 'is not', null)
      .where('tv.version', '=', input.templateVersion)
      .executeTakeFirst();
    if (!tpl) {
      return {
        sendable: false,
        skipReason: 'cancelled',
        subject: '',
        html: '',
        text: '',
        fromName: input.brandName,
        fromAddress: '',
        replyTo: null,
        listId: '',
        feedbackId: '',
      };
    }

    const from = await resolveOrgMarketingFrom(ctx, 'no-reply', null);
    if (!from.ok) {
      return {
        sendable: false,
        skipReason: 'domain_failing',
        subject: tpl.subject,
        html: '',
        text: '',
        fromName: from.orgName || input.brandName,
        fromAddress: '',
        replyTo: null,
        listId: '',
        feedbackId: '',
      };
    }

    const setting = await readMarketingSetting(ctx);
    if (setting.guardPausedAt !== null) {
      return {
        sendable: false,
        skipReason: 'paused',
        subject: tpl.subject,
        html: '',
        text: '',
        fromName: from.orgName || input.brandName,
        fromAddress: '',
        replyTo: null,
        listId: '',
        feedbackId: '',
      };
    }
    const subjectTemplate = normalizeCampaignSubject(tpl.subject, setting.qcLabelEnabled);
    const cp = await ctx.trx
      .selectFrom('ludy_kernel.contact_point as cp')
      .innerJoin('ludy_kernel.party as p', (j) => j.onRef('p.org_id', '=', 'cp.org_id').onRef('p.id', '=', 'cp.party_id'))
      .select(['cp.value_norm', 'cp.erased_at', 'p.name as party_name'])
      .where('cp.org_id', '=', ctx.orgId)
      .where('cp.id', '=', input.contactPointId)
      .executeTakeFirst();
    if (!cp || cp.erased_at !== null || !cp.value_norm) {
      return {
        sendable: false,
        skipReason: 'erased',
        subject: subjectTemplate,
        html: '',
        text: '',
        fromName: from.name || input.brandName,
        fromAddress: from.address,
        replyTo: from.replyTo,
        listId: `<${topic.id}.${from.domain}>`,
        feedbackId: `${tpl.id}:${ctx.orgId}:welcome:ludy`,
      };
    }

    const sub = await ctx.trx
      .selectFrom('ludy_email.subscription')
      .select('status')
      .where('org_id', '=', ctx.orgId)
      .where('contact_point_id', '=', input.contactPointId)
      .where('topic_id', '=', topic.id)
      .executeTakeFirst();
    if (sub?.status !== 'subscribed') {
      return {
        sendable: false,
        skipReason: 'unsubscribed',
        subject: subjectTemplate,
        html: '',
        text: '',
        fromName: from.name || input.brandName,
        fromAddress: from.address,
        replyTo: from.replyTo,
        listId: `<${topic.id}.${from.domain}>`,
        feedbackId: `${tpl.id}:${ctx.orgId}:welcome:ludy`,
      };
    }

    const blocks = parseBlocks(tpl.blocks);
    const orgLocale = await readOrgEmailLocale(ctx);
    const resolvedPublicUrl = resolveEmailDefaultPublicUrl({
      explicitPublicUrl: input.publicUrl,
      configuredPublicUrl: deploymentPublicUrl(),
      localizationPack: orgLocale.localizationPack,
    });
    const locale = tpl.locale === 'en' ? 'en' : 'vi';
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
          ? `bạn đã đăng ký nhận "${topic.name}"`
          : `you subscribed to "${topic.name}"`,
      unsubscribeUrl: unsubUrl,
      preferencesUrl: unsubUrl,
    };

    const rendered = renderEmailTemplate(
      {
        kind: 'campaign',
        locale,
        subject: subjectTemplate,
        preheader: tpl.preheader,
        blocks,
      },
      {
        ...baseFields,
        org_name: from.orgName || input.brandName,
        brand_name: input.brandName,
        recipient_name: cp.party_name,
        recipient_email: cp.value_norm,
        topic_name: topic.name,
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
      listId: `<${topic.id}.${from.domain}>`,
      feedbackId: `${tpl.id}:${ctx.orgId}:welcome:ludy`,
      senderDomainId: from.senderDomainId,
      dkimSelector: from.dkimSelector,
      clickTrackingEnabled: false,
      openTrackingEnabled: false,
      clickLinks: [],
    };
  },
});

export const campaignCommands = [
  emailCampaignCreate,
  emailCampaignUpdate,
  emailCampaignClone,
  emailCampaignAiDraft,
  emailCampaignAiRewrite,
  emailCampaignSubmit,
  emailCampaignDecide,
  emailCampaignSchedule,
  emailCampaignPickWinner,
  emailCampaignPause,
  emailCampaignResume,
  emailCampaignCancel,
  emailCampaignTestSend,
  emailMarketingSettingUpdate,
  emailGuardResume,
  emailCampaignDispatch,
  emailCampaignMailSettled,
  emailCampaignEventSettled,
  emailGuardEvaluate,
  emailWelcomeEnqueue,
];

export interface EmailCampaignWorkspaceItem {
  id: string;
  name: string;
  status: string;
  scheduledAt: string | null;
  sentAt: string | null;
  utmEnabled: boolean;
  utmCampaign: string | null;
  totalRecipients: number;
  queuedCount: number;
  openCount: number;
}

export interface EmailCampaignWorkspaceSummaryResult {
  campaigns: EmailCampaignWorkspaceItem[];
  pickerCampaigns: EmailCampaignWorkspaceItem[];
  topics: Array<{ id: string; name: string }>;
  audiences: Array<{ id: string; name: string }>;
  totals: {
    recipients: number;
    opens: number;
  };
}

const ALL_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

export const emailCampaignWorkspaceSummary = defineQuery({
  name: 'email.campaign.workspace_summary',
  input: z.strictObject({
    ids: z.array(zId).max(100).default([]),
    utmCampaign: z.string().trim().max(80).optional(),
    fromDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    toDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    includePicker: z.boolean().optional(),
  }),
  access: ALL_ROLES,
  handler: async (ctx, input): Promise<EmailCampaignWorkspaceSummaryResult> => {
    const isViewer = ctx.actor.type === 'user' && ctx.role === 'viewer';
    const uniqueIds = [...new Set(input.ids)];
    const utm = input.utmCampaign ? input.utmCampaign.trim().toLowerCase() : null;

    const toItem = (row: {
      id: string;
      name: string;
      status: string;
      scheduled_at: Date | null;
      sent_at: Date | null;
      utm_enabled: boolean;
      utm_campaign: string | null;
      total_recipients: number;
      queued_count: number;
      open_count: number;
    }): EmailCampaignWorkspaceItem => ({
      id: row.id,
      name: row.name,
      status: row.status,
      scheduledAt: row.scheduled_at ? row.scheduled_at.toISOString() : null,
      sentAt: row.sent_at ? row.sent_at.toISOString() : null,
      utmEnabled: row.utm_enabled,
      utmCampaign: row.utm_campaign,
      totalRecipients: row.total_recipients,
      queuedCount: row.queued_count,
      openCount: row.open_count,
    });

    const linkedIdSet = new Set(uniqueIds);
    const campaignsPromise =
      uniqueIds.length === 0 && !utm
        ? Promise.resolve([])
        : ctx.trx
            .selectFrom('ludy_email.campaign as c')
            .select([
              'c.id',
              'c.name',
              'c.status',
              'c.scheduled_at',
              'c.started_at',
              'c.sent_at',
              'c.utm_enabled',
              'c.utm_campaign',
              'c.total_recipients',
              'c.queued_count',
              'c.open_count',
            ])
            .where('c.org_id', '=', ctx.orgId)
            .where((eb) => {
              const clauses = [];
              if (uniqueIds.length > 0) clauses.push(eb('c.id', 'in', uniqueIds));
              if (utm) {
                clauses.push(sql<boolean>`pg_catalog.lower(c.utm_campaign) = ${utm}`);
                clauses.push(
                  eb.and([
                    eb('c.utm_enabled', '=', true),
                    eb('c.utm_campaign', 'is', null),
                  ]),
                );
              }
              return eb.or(clauses);
            })
            .orderBy('c.updated_at', 'desc')
            .execute()
            .then((rawRows) =>
              rawRows.filter((row) => {
                if (linkedIdSet.has(row.id)) return true;
                if (!utm) return false;
                const resolved = resolveCampaignUtmParams({
                  name: row.name,
                  utmEnabled: row.utm_enabled,
                  utmCampaign: row.utm_campaign,
                });
                return resolved !== null && resolved.utm_campaign.trim().toLowerCase() === utm;
              }),
            );

    const windowStartMs = input.fromDay ? Date.parse(`${input.fromDay}T00:00:00+07:00`) : null;
    const windowEndMs = input.toDay ? Date.parse(`${input.toDay}T23:59:59.999+07:00`) : null;

    const computeTotals = (
      rows: ReadonlyArray<{
        id: string;
        status: string;
        started_at: Date | null;
        sent_at: Date | null;
        total_recipients: number;
        queued_count: number;
        open_count: number;
      }>,
    ): { recipients: number; opens: number } => {
      const seen = new Set<string>();
      let recipients = 0;
      let opens = 0;
      for (const r of rows) {
        if (seen.has(r.id)) continue;
        seen.add(r.id);
        // Include completed sends, in-flight sends, and sends paused or cancelled partway through
        // (daily/monthly cap, guard, domain failure, or manual stop after dispatch started).
        // Exclude unsent drafts, scheduled, or campaigns paused/cancelled before sending started.
        const isSent = r.status === 'sent';
        const isPartiallyDispatched =
          r.status === 'sending' ||
          ((r.status === 'paused' || r.status === 'cancelled') && r.started_at !== null);
        if (!isSent && !isPartiallyDispatched) continue;
        if (windowStartMs !== null && windowEndMs !== null) {
          const effectiveDate = r.sent_at ?? r.started_at;
          if (!effectiveDate) continue;
          const ts = effectiveDate.getTime();
          if (ts < windowStartMs || ts > windowEndMs) continue;
        }
        // Always count queued_count (actually dispatched recipients, excluding skipped/unsubscribed/suppressed
        // rows) so completed and mid-send campaigns report consistent delivered counts.
        recipients += r.queued_count;
        opens += r.open_count;
      }
      return { recipients, opens };
    };

    if (isViewer) {
      const rows = await campaignsPromise;
      return {
        campaigns: [],
        pickerCampaigns: [],
        topics: [],
        audiences: [],
        totals: computeTotals(rows),
      };
    }

    if (!input.includePicker) {
      const rows = await campaignsPromise;
      return {
        campaigns: rows.map(toItem),
        pickerCampaigns: [],
        topics: [],
        audiences: [],
        totals: computeTotals(rows),
      };
    }

    const [rows, pickerRows, topics, audiences] = await Promise.all([
      campaignsPromise,
      ctx.trx
        .selectFrom('ludy_email.campaign as c')
        .select([
          'c.id',
          'c.name',
          'c.status',
          'c.scheduled_at',
          'c.sent_at',
          'c.utm_enabled',
          'c.utm_campaign',
          'c.total_recipients',
          'c.queued_count',
          'c.open_count',
        ])
        .where('c.org_id', '=', ctx.orgId)
        .where('c.status', '<>', 'cancelled')
        .orderBy('c.updated_at', 'desc')
        .limit(100)
        .execute(),
      ctx.trx
        .selectFrom('ludy_email.topic')
        .select(['id', 'name'])
        .where('org_id', '=', ctx.orgId)
        .where('archived_at', 'is', null)
        .orderBy('is_default', 'desc')
        .orderBy('name', 'asc')
        .limit(50)
        .execute(),
      ctx.trx
        .selectFrom('ludy_email.audience')
        .select(['id', 'name'])
        .where('org_id', '=', ctx.orgId)
        .where('archived_at', 'is', null)
        .orderBy('updated_at', 'desc')
        .limit(50)
        .execute(),
    ]);

    return {
      campaigns: rows.map(toItem),
      pickerCampaigns: pickerRows.map(toItem),
      topics: topics.map((t) => ({ id: t.id, name: t.name })),
      audiences: audiences.map((a) => ({ id: a.id, name: a.name })),
      totals: computeTotals(rows),
    };
  },
});

export const campaignQueries = [
  emailCampaignList,
  emailCampaignGet,
  emailCampaignAnalytics,
  emailCampaignLinkAnalytics,
  emailMarketingStatus,
  emailCampaignRenderContext,
  emailWelcomeRenderContext,
  emailLintQuery,
  emailCampaignWorkspaceSummary,
];
