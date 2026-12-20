// SPDX-License-Identifier: AGPL-3.0-only
// The two Email commands an MCP grant that holds `ludy.engage.write` may run (issue #6441, epic #3857; ADR-0051 decisions 2, 10 and 11: Uy, the marketing coworker, works Email campaigns like a person,
// and a step above R1 is a proposal): save a NEW campaign draft for a person to read, change and submit. It is the draft the screen writes (insertCampaignDraftRow: the same topic and audience checks, the
// same [QC] label, lint and content hash), marked `ai_drafted` (the screen shows it as the AI's), by the person who connected the app, in the grant's sealed write context (migration
// 20270424120000_ludy_kernel_mcp_email_campaign_draft), where the database lets it insert that one row and nothing else.
// It never submits, approves, schedules, sends, pauses or cancels (a person submits and decides in Ludy; scheduling is a proposal), spends nothing and is a NEW draft each time: it edits no draft, a person's
// or its own. Audited with the ids and the AI mark, never the subject or the blocks.
import { z } from 'zod';
import { kernelManifest } from '@ludy/kernel';
import {
  EMAIL_BEHAVIOUR_MAX_DAYS,
  EMAIL_BEHAVIOUR_MIN_DAYS,
  EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE,
  EMAIL_BEHAVIOUR_PRESETS,
  tableWrite,
  zEmailBlocks,
  zEmailCampaignCreateCall,
  zEmailTemplateCreateCall,
  zId,
  type EmailCampaign,
  type EmailContactOptOutResult,
  type EmailTemplateSummary,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand } from '@ludy/kernel-runtime';
import { AUDIENCE_COLS, countSubscribedAudienceCandidates, parseSegmentFilter, type AudienceRow } from './audiences.ts';
import { insertCampaignDraftRow, reviseSentBackCampaignDraftRow } from './campaigns.ts';
import { performChatOptOut } from './consent.ts';
import { emailManifest } from './manifest.ts';
import { EMAIL_WEBHOOK_DELIVERY_ENQUEUE_WRITE } from './webhooks.ts';
import { insertTemplateDraftRow } from './templates.ts';

// What a person fills in to create a campaign, minus what the runtime supplies (the idempotency key) and what this command decides itself (the AI mark).
// Uy may pick either an existing audienceId or a built-in behaviourPreset by name (#6824); behaviour segments below EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE are refused.
export const zMcpEmailCampaignDraftSave = zEmailCampaignCreateCall
  .omit({ idempotencyKey: true, aiDrafted: true, audienceId: true })
  .extend({
    audienceId: zId.optional(),
    behaviourPreset: z.enum(EMAIL_BEHAVIOUR_PRESETS).optional(),
    behaviourWithinDays: z.number().int().min(EMAIL_BEHAVIOUR_MIN_DAYS).max(EMAIL_BEHAVIOUR_MAX_DAYS).optional(),
  })
  .superRefine((val, ctx) => {
    const hasAudience = val.audienceId !== undefined;
    const hasPreset = val.behaviourPreset !== undefined;
    if (hasAudience === hasPreset) {
      ctx.addIssue({
        code: 'custom',
        path: ['audienceId'],
        message: 'Provide either audienceId or behaviourPreset, not both.',
      });
    }
    if (!hasPreset && val.behaviourWithinDays !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['behaviourWithinDays'],
        message: 'behaviourWithinDays is only allowed with behaviourPreset.',
      });
    }
  });
export type McpEmailCampaignDraftSave = z.infer<typeof zMcpEmailCampaignDraftSave>;

export const mcpEmailCampaignDraftSave = defineCommand({
  name: 'email.mcp.campaign_draft_save',
  input: zMcpEmailCampaignDraftSave,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin'],
  mcp: { scope: 'ludy.engage.write' },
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
  target: (input) =>
    input.audienceId
      ? { type: 'email.audience', id: input.audienceId }
      : { type: 'email.topic', id: input.topicId },
  handler: async (ctx, input): Promise<EmailCampaign> => {
    const activeTopic = await ctx.trx
      .selectFrom('ludy_email.topic')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.topicId)
      .where('archived_at', 'is', null)
      .executeTakeFirst();
    if (!activeTopic) {
      throw new DomainError('TOPIC_NOT_FOUND', 404, 'Không tìm thấy chủ đề tiếp thị đang hoạt động này');
    }

    let resolvedAudienceId = input.audienceId;
    if (input.behaviourPreset) {
      const segments = (await ctx.trx
        .selectFrom('ludy_email.audience')
        .select([...AUDIENCE_COLS])
        .where('org_id', '=', ctx.orgId)
        .where('kind', '=', 'segment')
        .where('archived_at', 'is', null)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'asc')
        .execute()) as AudienceRow[];
      const matching = segments.filter((a) => parseSegmentFilter(a.filter).behaviour?.preset === input.behaviourPreset);
      const picked =
        input.behaviourWithinDays !== undefined
          ? matching.find((a) => parseSegmentFilter(a.filter).behaviour?.withinDays === input.behaviourWithinDays)
          : matching[0];
      if (!picked) {
        throw new DomainError(
          'PRESET_AUDIENCE_NOT_FOUND',
          404,
          'Chưa có phân khúc hành vi mẫu này trong tổ chức; hãy tạo phân khúc mẫu trong mục Tệp người nhận trước',
        );
      }
      const eligibleCount = await countSubscribedAudienceCandidates(ctx, picked, input.topicId);
      if (eligibleCount < EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE) {
        throw new DomainError(
          'SEGMENT_BELOW_MINIMUM',
          422,
          `Phân khúc hành vi cần tối thiểu ${EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE} người nhận đủ điều kiện để bảo vệ quyền riêng tư`,
          { minimumSize: EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE },
        );
      }
      resolvedAudienceId = picked.id;
    } else if (resolvedAudienceId) {
      const audience = (await ctx.trx
        .selectFrom('ludy_email.audience')
        .select([...AUDIENCE_COLS])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', resolvedAudienceId)
        .where('archived_at', 'is', null)
        .executeTakeFirst()) as AudienceRow | undefined;
      if (audience && audience.kind === 'segment' && parseSegmentFilter(audience.filter).behaviour) {
        const eligibleCount = await countSubscribedAudienceCandidates(ctx, audience, input.topicId);
        if (eligibleCount < EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE) {
          throw new DomainError(
            'SEGMENT_BELOW_MINIMUM',
            422,
            `Phân khúc hành vi cần tối thiểu ${EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE} người nhận đủ điều kiện để bảo vệ quyền riêng tư`,
            { minimumSize: EMAIL_BEHAVIOUR_MIN_SEGMENT_SIZE },
          );
        }
      }
    }
    return insertCampaignDraftRow(ctx, { ...input, audienceId: resolvedAudienceId!, aiDrafted: true });
  },
});

// The revision of an AI campaign draft that a person sent back (#6590, owner decision 2026-12-05, "Cho làm, phạm vi hẹp"; docs/plan/email.md): the one other write an Engage write grant has in Email. The AI app that made a
// draft reads the reviewer's note (`email.mcp.change_requests`) and sends a new subject and new blocks for the same draft, which the screen's own writer saves (same [QC] label, lint and content hash, a revision one up, so an
// approval never carries over). It touches only the subject and the blocks: no audience, topic, sender, language, name or schedule, and it never submits, approves, schedules or sends (a person submits and decides in Ludy again).
// It works only on a draft this very grant made (`ai_grant_id`, set by the database from the sealed context) while it is sent back; any other campaign, an older AI draft or a draft in any other state is refused here and, as the last
// line, by the database (migration 20270503240000, `agent_write_guard`). The endpoint charges the daily draft cap and the write budget before it runs, as for a new draft. Audited with the ids, never the subject or the blocks.
export const zMcpEmailCampaignRevise = z.strictObject({
  id: zId,
  // The revision the AI app read, so a draft a person edited meanwhile is answered 409 STALE_REVISION instead of being overwritten.
  revision: z.number().int().min(1),
  subject: zEmailCampaignCreateCall.shape.subject,
  blocks: zEmailBlocks,
});
export type McpEmailCampaignRevise = z.infer<typeof zMcpEmailCampaignRevise>;

export const mcpEmailCampaignRevise = defineCommand({
  name: 'email.mcp.campaign_revise',
  input: zMcpEmailCampaignRevise,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin'],
  mcp: { scope: 'ludy.engage.write' },
  writes: [tableWrite(emailManifest.tables, 'ludy_email', 'campaign', ['subject', 'blocks', 'revision', 'content_hash', 'updated_by', 'updated_at'])],
  target: (input) => ({ type: 'email.campaign', id: input.id }),
  handler: (ctx, input): Promise<EmailCampaign> => reviseSentBackCampaignDraftRow(ctx, input),
});

// The marketing template an AI app saves (#6441; migrations 20270425150000 and 20270425160000): a NEW unpublished template of kind campaign (never a transactional slot, which would override a system mail), marked
// `ai_drafted` (the screen shows it as the AI's), by the person who connected the app. It is the template the screen writes (insertTemplateDraftRow: the same lint, limits and unpublished start). It never publishes
// or archives a template and edits none, a person's or its own: a person reads it in Ludy and publishes it, and only a published version can be used by a campaign. A NEW template each time.
export const zMcpEmailTemplateDraftSave = zEmailTemplateCreateCall.omit({ idempotencyKey: true, kind: true, slot: true, apiSlug: true });
export type McpEmailTemplateDraftSave = z.infer<typeof zMcpEmailTemplateDraftSave>;

export const mcpEmailTemplateDraftSave = defineCommand({
  name: 'email.mcp.template_draft_save',
  input: zMcpEmailTemplateDraftSave,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin'],
  mcp: { scope: 'ludy.engage.write' },
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'template', ['kind', 'slot', 'locale', 'name', 'subject', 'preheader', 'blocks', 'ai_drafted', 'created_by']),
  ],
  handler: (ctx, input): Promise<EmailTemplateSummary> => insertTemplateDraftRow(ctx, { ...input, kind: 'campaign', slot: null }, true),
});

// Chat opt-out from a customer message (#8187): R1 direct write under `ludy.engage.write` that records
// refusal of marketing email (all topics or one topic) citing an inbound contact `messageId` and adds a
// marketing suppression row via `ludy_email.chat_opt_out_suppress`. Strictly opt-out only; never opts anyone in.
export const zMcpEmailOptOut = z.strictObject({
  partyId: zId.describe('The contact (partyId) who asked to stop receiving marketing emails.'),
  messageId: zId.describe('The inbound customer conversation message id citing the opt-out request.'),
  topicId: zId.optional().describe('Optional marketing topic id from ludy_email_topics to opt out of just that topic; omit to opt out of all marketing emails and add a marketing suppression.'),
});
export type McpEmailOptOut = z.infer<typeof zMcpEmailOptOut>;

export const mcpEmailOptOut = defineCommand({
  name: 'email.mcp.opt_out',
  input: zMcpEmailOptOut,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin'],
  mcp: { scope: 'ludy.engage.write' },
  writes: [
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'mail_suppression', ['org_id', 'to_hash', 'scope', 'reason', 'last_unsubscribed_at']),
    tableWrite(emailManifest.tables, 'ludy_email', 'consent_event', ['org_id', 'contact_point_id', 'topic_id', 'action', 'basis', 'source', 'evidence', 'occurred_at']),
    tableWrite(emailManifest.tables, 'ludy_email', 'subscription', ['org_id', 'contact_point_id', 'topic_id', 'status', 'latest_event_id', 'created_at', 'updated_at']),
    tableWrite(emailManifest.tables, 'ludy_email', 'opt_in_token', ['consumed_at']),
    EMAIL_WEBHOOK_DELIVERY_ENQUEUE_WRITE,
  ],
  target: (input) => ({ type: 'kernel.party', id: input.partyId }),
  handler: (ctx, input): Promise<EmailContactOptOutResult> =>
    performChatOptOut(ctx, { partyId: input.partyId, topicId: input.topicId, messageId: input.messageId, mcpMode: true }),
});

export const mcpEmailDraftCommands = [mcpEmailCampaignDraftSave, mcpEmailTemplateDraftSave, mcpEmailCampaignRevise, mcpEmailOptOut];
