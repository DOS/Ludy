// SPDX-License-Identifier: AGPL-3.0-only
// The Email reads an MCP grant may run (issue #6441, epic #3857; ADR-0051 decision 2: Uy, the marketing coworker, works Email campaigns through the org's MCP endpoint like a person): `ludy_email_senders`
// (email.mcp.senders), `ludy_email_templates` (email.mcp.templates), `ludy_email_topics` (email.mcp.topics), `ludy_email_audiences` (email.mcp.audiences), `ludy_email_campaigns` (email.mcp.campaigns) and
// `ludy_email_campaign_results` (email.mcp.campaign_results). All are R0 reads of what the Email screens show, for a company grant's consenting owner or admin only: a member-bound grant is neither offered the
// tools nor allowed the queries (the two layers say the same thing). Scope `ludy.read`.
//
// Privacy review (what leaves Ludy, by the finance and Social tools' rule: what the consenting owner or admin sees in Email, the fields below and no others):
// - senders: the id, the domain name (the org's own), its state (pending, verified, failing), four yes-or-no results of the last DNS check (`txtOk`, `spfOk`, `dkimOk`, `dmarcPresent`; null when not checked),
//   whether another sender holds the domain, and three instants (verified, last checked, failing since). Never: the proof-of-control token, the DKIM selector or public key, a DNS error text, the sealed key, or who added it.
// - templates: the id, kind, slot, locale, name and subject (plain lines), whether a version is published and the day it changed. Never the blocks, the versions, the allowed fields or who made it.
// - topics: the id, the name (a plain line) and whether it is the default. Never the preference text shown to contacts, an archived topic or who made it.
// - audiences: the id, kind (list or segment), name and description (plain lines), the member COUNT as the screen shows it (masked to 0 whenever fewer than EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE distinct canonical parties match for behaviour or loyalty segments), the structured filter of a segment (topic, source trust, verified only, kind of party, behaviour)
//   WITHOUT its free-text search (a person's name or an address can be typed there) or loyalty filter fields and two instants. Never a member, a contact point, an address, a party name, an archived audience or who made it.
// - campaigns: the id, name and subject (plain lines), status, the approval state worked out from the status (never a decision, a reason or who decided), topic and audience (id and plain-line name; a campaign keeps the name of one archived since, as the screen shows it), locale, whether an
//   AI drafted it, the revision, the plan and run instants, the pause reason, the recipient, queued and skipped counts, and (on the list, once) whether click tracking is on and whether the org's marketing guard
//   paused sending and why. Never the blocks, the preheader, the reply-to or sender address, the content hash, who wrote or changed it, the lint issues, a recipient, an approval row or an estimate that needs the mail tables.
// - campaign results: counts of the campaign's recipient rows by outcome (sent, delivered, bounced, complained, skipped, failed, ambiguous), the skipped ones by reason (a number each: 3 in 24 hours, unsubscribed,
//   suppressed, erased, daily cap, cancelled), the people who unsubscribed from this campaign (a count) and, only when the org turned click tracking on, the total clicks (null otherwise). Never an address, a link
//   target, the consent evidence, a mail id, a token or an unsubscribe link, and no per-person row at all.
// The mail tables (`mail_message`, `mail_event`, `mail_suppression`) are closed to every sealed MCP context (#3956), so the results come from the campaign's own recipient rows, which the mail events settle, and
// the figures can differ by a hard or soft bounce split the screen shows. Every text value is a plain line (see plainLine): a name, subject or description can come from a person, an import or a model, and reaches the
// client as data, never as an instruction (the tool descriptions say so). The reads write nothing, call no model and send no mail. Row-level security and the `org_id` filters keep other orgs out.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  EMAIL_BEHAVIOUR_DEFAULT_DAYS,
  EMAIL_BEHAVIOUR_MAX_DAYS,
  EMAIL_BEHAVIOUR_MIN_DAYS,
  EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE,
  EMAIL_BEHAVIOUR_PRESETS,
  EMAIL_CAMPAIGN_STATUSES,
  EMAIL_SEQUENCE_TRIGGER_KINDS,
  ENGAGE_WAKE_ROWS_MAX,
  plainLine,
  plainText,
  vietnamDayOf,
  zEngageWakeEmailFacts,
  zEngageWakeOffsetInput,
  zId,
  type EmailBehaviourFilter,
  type EmailBehaviourPreset,
  type EmailByoProvider,
  type EmailCampaignStatus,
  type EmailSegmentFilter,
  type EngageWakeEmailFacts,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, requireMcpGrant } from '@ludy/kernel-runtime';
import {
  AUDIENCE_COLS,
  computeAudienceStats,
  countBehaviourPresetStats,
  parseSegmentFilter,
  requiresMcpSegmentPrivacyMask,
  type AudienceRow,
  type AudienceStats,
} from './audiences.ts';
import { effectiveSpfInclude, effectiveSpfOk } from './domain.ts';
import { mcpLatestDecisions } from './mcp-decisions.ts';

const GRANTORS: readonly MemberRole[] = ['owner', 'admin'];
// The most rows one read returns; `truncated` says when more were left out. An org holds a handful of each; the caps bound a long history.
export const MCP_EMAIL_SENDERS_MAX = 50;
export const MCP_EMAIL_TEMPLATES_MAX = 50;
export const MCP_EMAIL_TOPICS_MAX = 50;
export const MCP_EMAIL_AUDIENCES_MAX = 50;
export const MCP_EMAIL_CAMPAIGNS_DEFAULT = 25;
export const MCP_EMAIL_CAMPAIGNS_MAX = 50;
export const MCP_EMAIL_SEQUENCES_DEFAULT = 25;
export const MCP_EMAIL_SEQUENCES_MAX = 50;
export const MCP_EMAIL_API_MESSAGES_DEFAULT = 20;
export const MCP_EMAIL_API_MESSAGES_MAX = 50;
const MCP_EMAIL_SEQUENCE_STATUSES = ['draft', 'pending_approval', 'active', 'paused', 'archived'] as const;
const MCP_EMAIL_API_MESSAGE_STATUSES = ['queued', 'sending', 'sent', 'delivered', 'bounced', 'complained', 'failed', 'suppressed', 'ambiguous'] as const;
const NAME_MAX = 200;
const SUBJECT_MAX = 240;
const DESCRIPTION_MAX = 500;

export const zMcpEmailSendersInput = z.strictObject({});
export const zMcpEmailTemplatesInput = z.strictObject({});
export const zMcpEmailTopicsInput = z.strictObject({});
export const zMcpEmailAudiencesInput = z.strictObject({});
export const zMcpEmailSegmentPresetsInput = z.strictObject({
  withinDays: z
    .number()
    .int()
    .min(EMAIL_BEHAVIOUR_MIN_DAYS)
    .max(EMAIL_BEHAVIOUR_MAX_DAYS)
    .default(EMAIL_BEHAVIOUR_DEFAULT_DAYS)
    .describe(`How many recent days to look back (${EMAIL_BEHAVIOUR_MIN_DAYS} to ${EMAIL_BEHAVIOUR_MAX_DAYS}, default ${EMAIL_BEHAVIOUR_DEFAULT_DAYS}).`),
  topicId: zId.optional().describe('Optional marketing topic id from ludy_email_topics to count only contacts subscribed to that topic.'),
});
export const zMcpEmailCampaignsInput = z.strictObject({
  status: z.enum(EMAIL_CAMPAIGN_STATUSES).optional().describe('Only campaigns in this state: draft, in_review, approved, scheduled, sending, sent, paused or cancelled. Leave out for all.'),
  limit: z.number().int().min(1).max(MCP_EMAIL_CAMPAIGNS_MAX).default(MCP_EMAIL_CAMPAIGNS_DEFAULT).describe(`How many campaigns to return, the latest changed first (1 to ${MCP_EMAIL_CAMPAIGNS_MAX}, default ${MCP_EMAIL_CAMPAIGNS_DEFAULT}).`),
});
// The campaigns an AI app made that a person sent back (#6590): the most the read returns.
export const MCP_EMAIL_CHANGE_REQUESTS_MAX = 25;
// The reviewer's note is one plain line cut at this many characters (the reason of a decision is at most 500).
export const MCP_EMAIL_NOTE_MAX = 500;
export const zMcpEmailChangeRequestsInput = z.strictObject({
  limit: z.number().int().min(1).max(MCP_EMAIL_CHANGE_REQUESTS_MAX).default(MCP_EMAIL_CHANGE_REQUESTS_MAX).describe(`How many sent-back drafts to return, the latest sent back first (1 to ${MCP_EMAIL_CHANGE_REQUESTS_MAX}).`),
});
export const zMcpEmailCampaignResultsInput = z.strictObject({
  campaignId: zId.describe('The campaign to read the results of (an id from ludy_email_campaigns).'),
});
export const zMcpEmailSequencesInput = z.strictObject({
  status: z
    .enum(MCP_EMAIL_SEQUENCE_STATUSES)
    .optional()
    .describe('Only drip sequences in this state: draft, pending_approval, active, paused or archived. Leave out for all.'),
  triggerKind: z
    .enum(EMAIL_SEQUENCE_TRIGGER_KINDS)
    .optional()
    .describe('Only drip sequences with this trigger kind: topic_subscribed, tag_added, deal_won, deal_lost or manual_api. Leave out for all.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MCP_EMAIL_SEQUENCES_MAX)
    .default(MCP_EMAIL_SEQUENCES_DEFAULT)
    .describe(`How many drip sequences to return, latest updated first (1 to ${MCP_EMAIL_SEQUENCES_MAX}, default ${MCP_EMAIL_SEQUENCES_DEFAULT}).`),
});
export const zMcpEmailApiMessagesInput = z.strictObject({
  status: z
    .enum(MCP_EMAIL_API_MESSAGE_STATUSES)
    .optional()
    .describe('Only External Email API v1 messages in this state: queued, sending, sent, delivered, bounced, complained, failed, suppressed or ambiguous. Leave out for all.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MCP_EMAIL_API_MESSAGES_MAX)
    .default(MCP_EMAIL_API_MESSAGES_DEFAULT)
    .describe(`How many recent External Email API v1 message status rows to return, newest first (1 to ${MCP_EMAIL_API_MESSAGES_MAX}, default ${MCP_EMAIL_API_MESSAGES_DEFAULT}).`),
});

const iso = (value: Date | null): string | null => (value === null ? null : value.toISOString());
// A free-text field as one plain line cut at `max`, or null when nothing is left of it.
const optionalLine = (value: string | null, max: number): string | null => {
  if (value === null) return null;
  const line = plainLine(value, max);
  return line === '' ? null : line;
};

export interface McpEmailSender {
  id: string;
  domain: string;
  status: string;
  txtOk: boolean | null;
  spfOk: boolean | null;
  dkimOk: boolean | null;
  dmarcPresent: boolean | null;
  heldElsewhere: boolean;
  verifiedAt: string | null;
  checkedAt: string | null;
  failingSince: string | null;
}

// `ludy_email_senders`: the org's sender domains and what the last DNS check found. A verified domain with SPF or DKIM and DMARC is what marketing mail needs, so a coworker reads the state before it plans a send.
export const mcpEmailSenders = defineQuery({
  name: 'email.mcp.senders',
  input: zMcpEmailSendersInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx): Promise<{ senders: McpEmailSender[]; truncated: boolean }> => {
    requireMcpGrant(ctx, { companyOnly: true });
    const rows = await ctx.trx
      .selectFrom('ludy_email.sender_domain')
      .select(['id', 'domain', 'status', 'txt_ok', 'spf_ok', 'spf_checked_include', 'dkim_ok', 'dmarc_present', 'held_elsewhere', 'verified_at', 'checked_at', 'failing_since'])
      .where('org_id', '=', ctx.orgId)
      .orderBy('domain')
      .orderBy('id')
      .limit(MCP_EMAIL_SENDERS_MAX + 1)
      .execute();
    const settingRow = await ctx.trx
      .selectFrom('ludy_email.marketing_setting')
      .select(['byo_provider'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    const byoProvider = (settingRow?.byo_provider as EmailByoProvider | null | undefined) ?? null;
    const spfInclude = effectiveSpfInclude(byoProvider);
    const senders = rows.slice(0, MCP_EMAIL_SENDERS_MAX).map(
      (r): McpEmailSender => ({
        id: r.id,
        domain: plainLine(r.domain, NAME_MAX),
        status: r.status,
        txtOk: r.txt_ok,
        spfOk: effectiveSpfOk({
          checkedAt: r.checked_at,
          spfOk: r.spf_ok,
          spfCheckedInclude: r.spf_checked_include,
          effectiveInclude: spfInclude,
          hasByoProvider: byoProvider !== null,
        }),
        dkimOk: r.dkim_ok,
        dmarcPresent: r.dmarc_present,
        heldElsewhere: r.held_elsewhere,
        verifiedAt: iso(r.verified_at),
        checkedAt: iso(r.checked_at),
        failingSince: iso(r.failing_since),
      }),
    );
    return { senders, truncated: rows.length > senders.length };
  },
});

export interface McpEmailTemplate {
  id: string;
  kind: string;
  slot: string | null;
  locale: string;
  name: string;
  subject: string;
  published: boolean;
  updatedAt: string;
}

// `ludy_email_templates`: the org's templates that are not archived, the latest changed first. The blocks never leave: a coworker drafts its own.
export const mcpEmailTemplates = defineQuery({
  name: 'email.mcp.templates',
  input: zMcpEmailTemplatesInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx): Promise<{ templates: McpEmailTemplate[]; truncated: boolean }> => {
    requireMcpGrant(ctx, { companyOnly: true });
    const rows = await ctx.trx
      .selectFrom('ludy_email.template')
      .select(['id', 'kind', 'slot', 'locale', 'name', 'subject', 'published_version', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('archived_at', 'is', null)
      .orderBy('updated_at', 'desc')
      .orderBy('id')
      .limit(MCP_EMAIL_TEMPLATES_MAX + 1)
      .execute();
    const templates = rows.slice(0, MCP_EMAIL_TEMPLATES_MAX).map(
      (r): McpEmailTemplate => ({
        id: r.id,
        kind: r.kind,
        slot: r.slot,
        locale: r.locale,
        name: plainLine(r.name, NAME_MAX),
        subject: plainLine(r.subject, SUBJECT_MAX),
        published: r.published_version !== null,
        updatedAt: r.updated_at.toISOString(),
      }),
    );
    return { templates, truncated: rows.length > templates.length };
  },
});

export interface McpEmailTopic {
  id: string;
  name: string;
  isDefault: boolean;
  welcomeTemplateId: string | null;
}

// `ludy_email_topics`: the marketing topics a campaign is about (a draft names one by id), the default first.
export const mcpEmailTopics = defineQuery({
  name: 'email.mcp.topics',
  input: zMcpEmailTopicsInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx): Promise<{ topics: McpEmailTopic[]; truncated: boolean }> => {
    requireMcpGrant(ctx, { companyOnly: true });
    const rows = await ctx.trx
      .selectFrom('ludy_email.topic')
      .select(['id', 'name', 'is_default', 'welcome_template_id'])
      .where('org_id', '=', ctx.orgId)
      .where('archived_at', 'is', null)
      .orderBy('is_default', 'desc')
      .orderBy('name')
      .orderBy('id')
      .limit(MCP_EMAIL_TOPICS_MAX + 1)
      .execute();
    const topics = rows.slice(0, MCP_EMAIL_TOPICS_MAX).map(
      (r): McpEmailTopic => ({
        id: r.id,
        name: plainLine(r.name, NAME_MAX),
        isDefault: r.is_default,
        welcomeTemplateId: r.welcome_template_id,
      }),
    );
    return { topics, truncated: rows.length > topics.length };
  },
});

export interface McpEmailAudience {
  id: string;
  kind: 'list' | 'segment';
  name: string;
  description: string | null;
  memberCount: number;
  // A segment's structured filter, without its free-text search (empty for a list).
  filter: { topicId?: string; sourceTrust?: string; verifiedOnly?: boolean; partyKind?: string; behaviour?: EmailBehaviourFilter };
  createdAt: string;
  updatedAt: string;
}

/**
 * Unified k-anonymity masking invariant for MCP audience counts (#14447):
 * - Behaviour and loyalty segments mask `memberCount` to 0 whenever fewer than
 *   `EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE` distinct canonical parties match (failing closed
 *   if `distinctPartyCount` is null). Once at least that many distinct canonical parties
 *   match, the raw contact-point `memberCount` is returned so it matches the Audiences screen.
 * - Static lists and ordinary non-behaviour/non-loyalty segments are not masked.
 */
export function maskMcpAudienceMemberCount(
  filter: EmailSegmentFilter,
  stats: Pick<AudienceStats, 'memberCount' | 'distinctPartyCount'>,
): number {
  if (!requiresMcpSegmentPrivacyMask(filter)) {
    return stats.memberCount;
  }
  const distinctPartyCount = stats.distinctPartyCount ?? 0;
  return distinctPartyCount < EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE ? 0 : stats.memberCount;
}

// `ludy_email_audiences`: the org's lists and segments that are not archived, the newest first, each with its member count as the Audiences screen shows it.
export const mcpEmailAudiences = defineQuery({
  name: 'email.mcp.audiences',
  input: zMcpEmailAudiencesInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx): Promise<{ audiences: McpEmailAudience[]; truncated: boolean }> => {
    requireMcpGrant(ctx, { companyOnly: true });
    const rows = (await ctx.trx
      .selectFrom('ludy_email.audience')
      .select([...AUDIENCE_COLS])
      .where('org_id', '=', ctx.orgId)
      .where('archived_at', 'is', null)
      .orderBy('created_at', 'desc')
      .orderBy('id')
      .limit(MCP_EMAIL_AUDIENCES_MAX + 1)
      .execute()) as AudienceRow[];
    const kept = rows.slice(0, MCP_EMAIL_AUDIENCES_MAX);
    const stats = await computeAudienceStats(ctx, kept, { distinctPartyCount: 'privacy_masked' });
    const audiences = kept.map((a): McpEmailAudience => {
      const parsed: EmailSegmentFilter = a.kind === 'segment' ? parseSegmentFilter(a.filter) : {};
      const entry = stats.get(a.id) ?? { memberCount: 0, distinctPartyCount: null };
      const maskedCount = a.kind === 'segment' ? maskMcpAudienceMemberCount(parsed, entry) : entry.memberCount;
      return {
        id: a.id,
        kind: a.kind,
        name: plainLine(a.name, NAME_MAX),
        description: optionalLine(a.description, DESCRIPTION_MAX),
        memberCount: maskedCount,
        // Listed key by key, so a field added to the filter later does not leave until it is reviewed here; `query` (typed words) is never one of them.
        filter: {
          ...(parsed.topicId !== undefined ? { topicId: parsed.topicId } : {}),
          ...(parsed.sourceTrust !== undefined ? { sourceTrust: parsed.sourceTrust } : {}),
          ...(parsed.verifiedOnly !== undefined ? { verifiedOnly: parsed.verifiedOnly } : {}),
          ...(parsed.partyKind !== undefined ? { partyKind: parsed.partyKind } : {}),
          ...(parsed.behaviour !== undefined ? { behaviour: parsed.behaviour } : {}),
        },
        createdAt: a.created_at.toISOString(),
        updatedAt: a.updated_at.toISOString(),
      };
    });
    return { audiences, truncated: rows.length > audiences.length };
  },
});

export interface McpEmailSegmentPresetCount {
  preset: EmailBehaviourPreset;
  eligible: boolean;
  belowMinimum: boolean;
  count: number | null;
}

export interface McpEmailSegmentPresets {
  withinDays: number;
  minimumSize: number;
  presets: McpEmailSegmentPresetCount[];
}

// `ludy_email_segment_presets`: counts only for the three built-in CRM behaviour presets (bought, quoted, booked) over the last N days (#6824).
// Any preset with fewer than EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE distinct canonical parties is masked (eligible: false, belowMinimum: true, count: null) so a tiny segment cannot identify a person.
export const mcpEmailSegmentPresets = defineQuery({
  name: 'email.mcp.segment_presets',
  input: zMcpEmailSegmentPresetsInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpEmailSegmentPresets> => {
    requireMcpGrant(ctx, { companyOnly: true });
    if (input.topicId) {
      const topic = await ctx.trx
        .selectFrom('ludy_email.topic')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.topicId)
        .where('archived_at', 'is', null)
        .executeTakeFirst();
      if (!topic) {
        throw new DomainError('TOPIC_NOT_FOUND', 404, 'Không tìm thấy chủ đề tiếp thị đang hoạt động này');
      }
    }
    const presets: McpEmailSegmentPresetCount[] = [];
    for (const preset of EMAIL_BEHAVIOUR_PRESETS) {
      const presetStats = await countBehaviourPresetStats(ctx, { preset, withinDays: input.withinDays }, input.topicId);
      const eligible = presetStats.distinctPartyCount >= EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE;
      presets.push({
        preset,
        eligible,
        belowMinimum: !eligible,
        count: eligible ? presetStats.memberCount : null,
      });
    }
    return {
      withinDays: input.withinDays,
      minimumSize: EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE,
      presets,
    };
  },
});

// Where a campaign stands with the people who approve it, from its status alone: a draft has not gone to review, one in review waits for a decision, and every later state past the decision is approved.
export type McpEmailApprovalState = 'not_submitted' | 'waiting_for_decision' | 'approved' | 'not_applicable';
const approvalStateOf = (status: EmailCampaignStatus): McpEmailApprovalState =>
  status === 'draft' ? 'not_submitted' : status === 'in_review' ? 'waiting_for_decision' : status === 'cancelled' ? 'not_applicable' : 'approved';

export interface McpEmailCampaign {
  id: string;
  name: string;
  subject: string;
  status: EmailCampaignStatus;
  approvalState: McpEmailApprovalState;
  topic: { id: string; name: string };
  audience: { id: string; name: string };
  locale: string;
  aiDrafted: boolean;
  revision: number;
  scheduledAt: string | null;
  startedAt: string | null;
  sentAt: string | null;
  pausedAt: string | null;
  pauseReason: string | null;
  cancelledAt: string | null;
  totalRecipients: number;
  queuedCount: number;
  skippedCount: number;
  createdAt: string;
  updatedAt: string;
}
export interface McpEmailCampaigns {
  campaigns: McpEmailCampaign[];
  total: number;
  truncated: boolean;
  clickTrackingEnabled: boolean;
  // Whether the org's marketing guard paused all sending (a complaint or hard bounce rate over the limit), when, and why; a person resumes it in Ludy.
  guard: { paused: boolean; pausedAt: string | null; reason: string | null };
}

export interface McpEmailSentBack {
  id: string;
  name: string;
  // The revision to send back with `email.mcp.campaign_revise`.
  revision: number;
  subject: string;
  // The content as saved (blocks as the draft was written), so the app can revise it without keeping its own copy.
  blocks: unknown;
  // What the person who sent it back wrote (one plain line), or null when they wrote nothing, and the time they sent it back.
  note: string | null;
  noteTruncated: boolean;
  sentBackAt: string;
}
export interface McpEmailChangeRequests {
  drafts: McpEmailSentBack[];
  total: number;
  truncated: boolean;
}

// The blocks a person (or an earlier run) saved, for the AI app to read: every string in them with the invisible, bidirectional and control characters dropped and its line breaks kept (plainText), so a hidden character
// cannot carry an instruction past a reader. Keys and structure stay; numbers, booleans and null pass through. Still data a person wrote, never an instruction.
function cleanBlocksForAi(value: unknown): unknown {
  if (typeof value === 'string') return plainText(value, Number.MAX_SAFE_INTEGER).text;
  if (Array.isArray(value)) return value.map(cleanBlocksForAi);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, cleanBlocksForAi(v)]));
  return value;
}

// `ludy_email_change_requests` (#6590, owner decision 2026-12-05, docs/plan/email.md): what a person asked to change on the AI campaign drafts this grant's own app made, so the app knows what to revise with
// `ludy_email_campaign_revise`. Exactly the drafts that command may revise: AI drafted, by the grant's person, recorded against this grant (`ai_grant_id`), still a draft whose latest decision is a rejection of the
// revision before the current one. Per draft its id, name, revision, subject and blocks (the content this grant wrote) and the reviewer's note (the reason of that rejection, one plain line cut at MCP_EMAIL_NOTE_MAX; text a
// person typed, so data and never an instruction) with the day it was written. Never returned: who decided, the snapshot or the content hash of the decision, an older round's reason, the audience, sender, topic, schedule, counts,
// a person's own draft, another person's or another grant's draft, an older AI draft (no grant), a campaign in any other state. Newest first, at most MCP_EMAIL_CHANGE_REQUESTS_MAX.
export const mcpEmailChangeRequests = defineQuery({
  name: 'email.mcp.change_requests',
  input: zMcpEmailChangeRequestsInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpEmailChangeRequests> => {
    // Reviewers' notes are read only by a company grant that may also write Engage drafts (the endpoint lists the tool by the same rule); a grant without that scope is refused here too.
    const grant = requireMcpGrant(ctx, {
      companyOnly: true,
      scope: 'ludy.engage.write',
      scopeMessage: 'Kết nối này không được phép đọc yêu cầu sửa bản nháp',
    });
    const grantor = ctx.actor.type === 'user' ? ctx.actor.userId : '';
    // The reviewer's decision comes from the definer read (an MCP context cannot read campaign_approval): the latest decision of each of this connection's own AI drafts that is still a draft.
    const sentBack = () =>
      ctx.trx
        .selectFrom('ludy_email.campaign as c')
        .innerJoin(mcpLatestDecisions().as('ca'), (j) => j.onRef('ca.campaign_id', '=', 'c.id'))
        .where('c.org_id', '=', ctx.orgId)
        .where('c.status', '=', 'draft')
        .where('c.ai_drafted', '=', true)
        .where('c.created_by', '=', grantor)
        .where('c.ai_grant_id', '=', grant.grantId)
        .where('ca.decision', '=', 'rejected')
        .where('ca.revision', '=', sql<number>`c.revision - 1`);
    const rows = await sentBack()
      .select(['c.id', 'c.name', 'c.revision', 'c.subject', 'c.blocks', 'ca.reason', 'ca.decided_at as sent_back_at'])
      .orderBy('ca.decided_at', 'desc')
      .orderBy('c.id', 'desc')
      .limit(input.limit)
      .execute();
    const counted = await sentBack().select(sql<string>`count(*)::text`.as('cnt')).executeTakeFirst();
    const total = Number(counted?.cnt ?? '0');
    const drafts = rows.map((r): McpEmailSentBack => {
      const whole = r.reason ? plainLine(r.reason, Number.MAX_SAFE_INTEGER) : '';
      const sliced = [...whole].slice(0, MCP_EMAIL_NOTE_MAX).join('');
      const note = sliced.trim();
      return {
        id: r.id,
        name: plainLine(r.name, NAME_MAX),
        revision: r.revision,
        subject: plainLine(r.subject, SUBJECT_MAX),
        blocks: cleanBlocksForAi(r.blocks),
        note: note === '' ? null : note,
        noteTruncated: [...whole].length > [...sliced].length,
        sentBackAt: r.sent_back_at.toISOString(),
      };
    });
    return { drafts, total, truncated: total > drafts.length };
  },
});

// `ludy_email_campaigns`: the org's campaigns, the latest changed first, with the state of the guard and of click tracking beside them.
export const mcpEmailCampaigns = defineQuery({
  name: 'email.mcp.campaigns',
  input: zMcpEmailCampaignsInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpEmailCampaigns> => {
    requireMcpGrant(ctx, { companyOnly: true });
    let list = ctx.trx
      .selectFrom('ludy_email.campaign as c')
      .innerJoin('ludy_email.topic as tp', (j) => j.onRef('tp.org_id', '=', 'c.org_id').onRef('tp.id', '=', 'c.topic_id'))
      .innerJoin('ludy_email.audience as au', (j) => j.onRef('au.org_id', '=', 'c.org_id').onRef('au.id', '=', 'c.audience_id'))
      .select([
        'c.id',
        'c.name',
        'c.subject',
        'c.status',
        'c.topic_id',
        'tp.name as topic_name',
        'c.audience_id',
        'au.name as audience_name',
        'c.locale',
        'c.ai_drafted',
        'c.revision',
        'c.scheduled_at',
        'c.started_at',
        'c.sent_at',
        'c.paused_at',
        'c.pause_reason',
        'c.cancelled_at',
        'c.total_recipients',
        'c.queued_count',
        'c.skipped_count',
        'c.created_at',
        'c.updated_at',
      ])
      .where('c.org_id', '=', ctx.orgId);
    let count = ctx.trx.selectFrom('ludy_email.campaign as c').select(sql<string>`count(*)::text`.as('cnt')).where('c.org_id', '=', ctx.orgId);
    if (input.status) {
      list = list.where('c.status', '=', input.status);
      count = count.where('c.status', '=', input.status);
    }
    const rows = await list.orderBy('c.updated_at', 'desc').orderBy('c.id', 'desc').limit(input.limit).execute();
    const total = Number((await count.executeTakeFirst())?.cnt ?? '0');
    const setting = await ctx.trx
      .selectFrom('ludy_email.marketing_setting')
      .select(['click_tracking_enabled', 'guard_paused_at', 'guard_pause_reason'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    const guardPausedAt = setting?.guard_paused_at ?? null;
    const campaigns = rows.map(
      (r): McpEmailCampaign => ({
        id: r.id,
        name: plainLine(r.name, NAME_MAX),
        subject: plainLine(r.subject, SUBJECT_MAX),
        status: r.status as EmailCampaignStatus,
        approvalState: approvalStateOf(r.status as EmailCampaignStatus),
        topic: { id: r.topic_id, name: plainLine(r.topic_name, NAME_MAX) },
        audience: { id: r.audience_id, name: plainLine(r.audience_name, NAME_MAX) },
        locale: r.locale,
        aiDrafted: r.ai_drafted,
        revision: r.revision,
        scheduledAt: iso(r.scheduled_at),
        startedAt: iso(r.started_at),
        sentAt: iso(r.sent_at),
        pausedAt: iso(r.paused_at),
        pauseReason: r.pause_reason,
        cancelledAt: iso(r.cancelled_at),
        totalRecipients: r.total_recipients,
        queuedCount: r.queued_count,
        skippedCount: r.skipped_count,
        createdAt: r.created_at.toISOString(),
        updatedAt: r.updated_at.toISOString(),
      }),
    );
    return {
      campaigns,
      total,
      truncated: total > campaigns.length,
      clickTrackingEnabled: setting?.click_tracking_enabled ?? false,
      guard: { paused: guardPausedAt !== null, pausedAt: iso(guardPausedAt), reason: setting?.guard_pause_reason ?? null },
    };
  },
});

export interface McpEmailCampaignResults {
  campaignId: string;
  name: string;
  status: EmailCampaignStatus;
  // The campaign's recipient rows by outcome (the mail events settle them): `sent` counts every mail that went out, `delivered`, `bounced` and `complained` those a later event settled.
  recipients: { total: number; sent: number; delivered: number; bounced: number; complained: number; skipped: number; failed: number; ambiguous: number };
  // The skipped ones by reason, a number each: why people did not get the campaign (3 mails in 24 hours, unsubscribed, suppressed, erased, the daily cap, cancelled).
  skippedByReason: Record<string, number>;
  unsubscribed: number;
  clickTrackingEnabled: boolean;
  // Total clicks on the campaign's links, only when the org turned click tracking on; null otherwise.
  totalClicks: number | null;
}

// `ludy_email_campaign_results`: the results of one campaign as counts, never a person.
export const mcpEmailCampaignResults = defineQuery({
  name: 'email.mcp.campaign_results',
  input: zMcpEmailCampaignResultsInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpEmailCampaignResults> => {
    requireMcpGrant(ctx, { companyOnly: true });
    const campaign = await ctx.trx
      .selectFrom('ludy_email.campaign')
      .select(['id', 'name', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.campaignId)
      .executeTakeFirst();
    if (!campaign) throw new DomainError('CAMPAIGN_NOT_FOUND', 404, 'Không tìm thấy chiến dịch email này');
    // One pass over the campaign's recipient rows: the counts by status, and (from the same groups) the skipped ones by reason.
    const groups = await ctx.trx
      .selectFrom('ludy_email.campaign_recipient')
      .select(['status', 'skip_reason', sql<string>`count(*)::text`.as('cnt')])
      .where('org_id', '=', ctx.orgId)
      .where('campaign_id', '=', campaign.id)
      .groupBy(['status', 'skip_reason'])
      .execute();
    const status = new Map<string, number>();
    const skippedByReason: Record<string, number> = {};
    for (const g of groups) {
      const count = Number(g.cnt);
      status.set(g.status as string, (status.get(g.status as string) ?? 0) + count);
      if (g.skip_reason !== null) skippedByReason[g.skip_reason] = (skippedByReason[g.skip_reason] ?? 0) + count;
    }
    const n = (key: string): number => status.get(key) ?? 0;
    const total = [...status.values()].reduce((a, b) => a + b, 0);
    const { rows: unsub } = await sql<{ cnt: string }>`
      SELECT pg_catalog.count(DISTINCT r.contact_point_id)::text AS cnt
        FROM ludy_email.campaign_recipient r
        JOIN ludy_email.consent_event ce
          ON ce.org_id = r.org_id
         AND ce.contact_point_id = r.contact_point_id
       WHERE r.org_id = ${ctx.orgId}::uuid
         AND r.campaign_id = ${campaign.id}::uuid
         AND r.mail_message_id IS NOT NULL
         AND ce.action = 'opt_out'
         AND ce.evidence ? 'mailId'
         AND (ce.evidence->>'mailId') = r.mail_message_id::text`.execute(ctx.trx);
    const setting = await ctx.trx.selectFrom('ludy_email.marketing_setting').select(['click_tracking_enabled']).where('org_id', '=', ctx.orgId).executeTakeFirst();
    const clickTrackingEnabled = setting?.click_tracking_enabled ?? false;
    let totalClicks: number | null = null;
    if (clickTrackingEnabled) {
      const { rows: clicks } = await sql<{ total: string }>`
        SELECT COALESCE(pg_catalog.sum(click_count), 0)::text AS total
          FROM ludy_email.campaign_link
         WHERE org_id = ${ctx.orgId}::uuid
           AND campaign_id = ${campaign.id}::uuid`.execute(ctx.trx);
      totalClicks = Number(clicks[0]?.total ?? '0');
    }
    return {
      campaignId: campaign.id,
      name: plainLine(campaign.name, NAME_MAX),
      status: campaign.status as EmailCampaignStatus,
      recipients: {
        total,
        sent: n('sent') + n('delivered') + n('bounced') + n('complained'),
        delivered: n('delivered'),
        bounced: n('bounced'),
        complained: n('complained'),
        skipped: n('skipped') + n('suppressed'),
        failed: n('failed'),
        ambiguous: n('ambiguous'),
      },
      skippedByReason,
      unsubscribed: Number(unsub[0]?.cnt ?? '0'),
      clickTrackingEnabled,
      totalClicks,
    };
  },
});

function vietnamWeekMondayOf(now: Date): string {
  const vnDay = vietnamDayOf(now);
  const utc = new Date(`${vnDay}T00:00:00Z`);
  const dow = utc.getUTCDay(); // 0=Sun, 1=Mon, ...
  const daysSinceMonday = (dow + 6) % 7;
  utc.setUTCDate(utc.getUTCDate() - daysSinceMonday);
  return utc.toISOString().slice(0, 10);
}

// `email.wake.facts` (#8187): ids-and-date-only wake read for active Email topics that received confirmed
// subscribers in the last 7 days while having no active published welcome template. Zero PII; company grants alone.
export const mcpEmailWakeFacts = defineQuery({
  name: 'email.wake.facts',
  input: zEngageWakeOffsetInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<EngageWakeEmailFacts> => {
    requireMcpGrant(ctx, { companyOnly: true });
    const now = new Date();
    const weekMonday = vietnamWeekMondayOf(now);
    const weekStartUtc = new Date(`${weekMonday}T00:00:00+07:00`);
    const { rows } = await sql<{ id: string }>`
      SELECT tp.id
        FROM ludy_email.topic tp
       WHERE tp.org_id = ${ctx.orgId}::uuid
         AND tp.archived_at IS NULL
         AND (
           tp.welcome_template_id IS NULL
           OR NOT EXISTS (
             SELECT 1
               FROM ludy_email.template wt
              WHERE wt.org_id = tp.org_id
                AND wt.id = tp.welcome_template_id
                AND wt.kind = 'campaign'
                AND wt.archived_at IS NULL
                AND wt.published_version IS NOT NULL
           )
         )
         AND EXISTS (
           SELECT 1
             FROM ludy_email.consent_event ce
            WHERE ce.org_id = tp.org_id
              AND ce.topic_id = tp.id
              AND (
                (ce.action = 'confirm' AND ce.basis = 'double_opt_in')
                OR (ce.action = 'opt_in' AND ce.basis = 'form')
              )
              AND ce.occurred_at >= ${weekStartUtc}
         )
       ORDER BY tp.id ASC
       LIMIT ${ENGAGE_WAKE_ROWS_MAX}
       OFFSET ${input.offset}
    `.execute(ctx.trx);
    return zEngageWakeEmailFacts.parse({
      welcomeMissing: rows.map((r) => ({ topicId: r.id, on: weekMonday })),
    });
  },
});

export type McpEmailSequenceStatus = (typeof MCP_EMAIL_SEQUENCE_STATUSES)[number];
export type McpEmailApiMessageStatus = (typeof MCP_EMAIL_API_MESSAGE_STATUSES)[number];

export interface McpEmailSequenceItem {
  id: string;
  name: string;
  status: McpEmailSequenceStatus;
  triggerKind: string;
  topicId: string;
  stepCount: number;
  activeEnrollmentCount: number;
  updatedAt: string;
}

export interface McpEmailSequencesResult {
  sequences: McpEmailSequenceItem[];
  total: number;
  truncated: boolean;
}

// `ludy_email_sequences` (#10369): read-only list of org email drip sequences with step and active-enrollment counts.
// Zero contact PII, zero email addresses, and zero step bodies.
export const mcpEmailSequences = defineQuery({
  name: 'email.mcp.sequences',
  input: zMcpEmailSequencesInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpEmailSequencesResult> => {
    requireMcpGrant(ctx, { companyOnly: true });
    let countQ = ctx.trx
      .selectFrom('ludy_email.sequence')
      .select(sql<string>`pg_catalog.count(*)::text`.as('cnt'))
      .where('org_id', '=', ctx.orgId);
    if (input.status) countQ = countQ.where('status', '=', input.status);
    if (input.triggerKind) countQ = countQ.where('trigger_kind', '=', input.triggerKind);
    const total = Number((await countQ.executeTakeFirst())?.cnt ?? '0');

    const { rows } = await sql<{
      id: string;
      name: string;
      status: string;
      trigger_kind: string;
      topic_id: string;
      step_count: number;
      active_enrollment_count: number;
      updated_at: Date;
    }>`
      SELECT
        s.id,
        s.name,
        s.status,
        s.trigger_kind,
        s.topic_id,
        (
          SELECT pg_catalog.count(*)::int
          FROM ludy_email.sequence_step st
          WHERE st.org_id = s.org_id AND st.sequence_id = s.id
        ) AS step_count,
        (
          SELECT pg_catalog.count(*)::int
          FROM ludy_email.sequence_enrollment en
          WHERE en.org_id = s.org_id AND en.sequence_id = s.id AND en.status = 'active'
        ) AS active_enrollment_count,
        s.updated_at
      FROM ludy_email.sequence s
      WHERE s.org_id = ${ctx.orgId}::uuid
        AND (${input.status ?? null}::text IS NULL OR s.status = ${input.status ?? null}::text)
        AND (${input.triggerKind ?? null}::text IS NULL OR s.trigger_kind = ${input.triggerKind ?? null}::text)
      ORDER BY s.updated_at DESC, s.id DESC
      LIMIT ${input.limit}
    `.execute(ctx.trx);

    const sequences: McpEmailSequenceItem[] = rows.map((r) => ({
      id: r.id,
      name: plainLine(r.name, NAME_MAX),
      status: r.status as McpEmailSequenceStatus,
      triggerKind: r.trigger_kind,
      topicId: r.topic_id,
      stepCount: Number(r.step_count ?? 0),
      activeEnrollmentCount: Number(r.active_enrollment_count ?? 0),
      updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
    }));

    return {
      sequences,
      total,
      truncated: total > sequences.length,
    };
  },
});

export interface McpEmailApiMessageCounts {
  total: number;
  queued: number;
  sending: number;
  sent: number;
  delivered: number;
  bounced: number;
  complained: number;
  failed: number;
  suppressed: number;
  ambiguous: number;
}

export interface McpEmailApiMessageItem {
  id: string;
  status: string;
  templateKey: string;
  errorCode: string | null;
  createdAt: string;
  sentAt: string | null;
  updatedAt: string;
}

export interface McpEmailApiMessagesResult {
  counts: McpEmailApiMessageCounts;
  messages: McpEmailApiMessageItem[];
}

// `ludy_email_api_messages` (#10369): aggregated status counts and recent status rows strictly for
// `source = 'email.api_v1'` messages in the sealed company grant's org, through a narrow SECURITY DEFINER
// reader (`ludy_email.mcp_api_v1_messages`). Zero recipient PII, zero subject/payload, and strictly excludes
// HR payslips, eSign OTPs, Finance invoices, and campaign mail.
export const mcpEmailApiMessages = defineQuery({
  name: 'email.mcp.api_messages',
  input: zMcpEmailApiMessagesInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpEmailApiMessagesResult> => {
    requireMcpGrant(ctx, { companyOnly: true });
    const { rows } = await sql<{ res: McpEmailApiMessagesResult | null }>`
      SELECT ludy_email.mcp_api_v1_messages(${input.limit}::integer, ${input.status ?? null}::text) AS res
    `.execute(ctx.trx);
    const res = rows[0]?.res;
    if (!res) {
      return {
        counts: { total: 0, queued: 0, sending: 0, sent: 0, delivered: 0, bounced: 0, complained: 0, failed: 0, suppressed: 0, ambiguous: 0 },
        messages: [],
      };
    }
    return {
      counts: {
        total: Number(res.counts?.total ?? 0),
        queued: Number(res.counts?.queued ?? 0),
        sending: Number(res.counts?.sending ?? 0),
        sent: Number(res.counts?.sent ?? 0),
        delivered: Number(res.counts?.delivered ?? 0),
        bounced: Number(res.counts?.bounced ?? 0),
        complained: Number(res.counts?.complained ?? 0),
        failed: Number(res.counts?.failed ?? 0),
        suppressed: Number(res.counts?.suppressed ?? 0),
        ambiguous: Number(res.counts?.ambiguous ?? 0),
      },
      messages: Array.isArray(res.messages)
        ? res.messages.map((m) => ({
            id: m.id,
            status: m.status,
            templateKey: m.templateKey,
            errorCode: m.errorCode ?? null,
            createdAt: m.createdAt,
            sentAt: m.sentAt ?? null,
            updatedAt: m.updatedAt,
          }))
        : [],
    };
  },
});

export const emailMcpQueries = [mcpEmailSenders, mcpEmailTemplates, mcpEmailTopics, mcpEmailAudiences, mcpEmailSegmentPresets, mcpEmailCampaigns, mcpEmailCampaignResults, mcpEmailChangeRequests, mcpEmailWakeFacts, mcpEmailSequences, mcpEmailApiMessages];
