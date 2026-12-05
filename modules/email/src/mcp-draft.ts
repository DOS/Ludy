// SPDX-License-Identifier: AGPL-3.0-only
// The two Email commands an MCP grant that holds `ludy.engage.write` may run (issue #6441, epic #3857; ADR-0051 decisions 2, 10 and 11: Uy, the marketing coworker, works Email campaigns like a person,
// and a step above R1 is a proposal): save a NEW campaign draft for a person to read, change and submit. It is the draft the screen writes (insertCampaignDraftRow: the same topic and audience checks, the
// same [QC] label, lint and content hash), marked `ai_drafted` (the screen shows it as the AI's), by the person who connected the app, in the grant's sealed write context (migration
// 20270424120000_ludy_kernel_mcp_email_campaign_draft), where the database lets it insert that one row and nothing else.
// It never submits, approves, schedules, sends, pauses or cancels (a person submits and decides in Ludy; scheduling is a proposal), spends nothing and is a NEW draft each time: it edits no draft, a person's
// or its own. Audited with the ids and the AI mark, never the subject or the blocks.
import { z } from 'zod';
import { tableWrite, zEmailBlocks, zEmailCampaignCreateCall, zEmailTemplateCreateCall, zId, type EmailCampaign, type EmailTemplateSummary } from '@ludy/kernel-contract';
import { defineCommand } from '@ludy/kernel-runtime';
import { insertCampaignDraftRow, reviseSentBackCampaignDraftRow } from './campaigns.ts';
import { emailManifest } from './manifest.ts';
import { insertTemplateDraftRow } from './templates.ts';

// What a person fills in to create a campaign, minus what the runtime supplies (the idempotency key) and what this command decides itself (the AI mark).
export const zMcpEmailCampaignDraftSave = zEmailCampaignCreateCall.omit({ idempotencyKey: true, aiDrafted: true });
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
      'created_by',
    ]),
  ],
  target: (input) => ({ type: 'email.audience', id: input.audienceId }),
  handler: (ctx, input): Promise<EmailCampaign> => insertCampaignDraftRow(ctx, { ...input, aiDrafted: true }),
});

// The revision of an AI campaign draft that a person sent back (#6590, owner decision 2026-12-05, "Cho làm, phạm vi hẹp"; docs/plan/email.md): the one other write an Engage write grant has in Email. The AI app that made a
// draft reads the reviewer's note (`email.mcp.change_requests`) and sends a new subject and new blocks for the same draft, which the screen's own writer saves (same [QC] label, lint and content hash, a revision one up, so an
// approval never carries over). It touches only the subject and the blocks: no audience, topic, sender, language, name or schedule, and it never submits, approves, schedules or sends (a person submits and decides in Ludy again).
// It works only on a draft this very grant made (`ai_grant_id`, set by the database from the sealed context) while it is sent back; any other campaign, an older AI draft or a draft in any other state is refused here and, as the last
// line, by the database (migration 20270503120000, `agent_write_guard`). The endpoint charges the daily draft cap and the write budget before it runs, as for a new draft. Audited with the ids, never the subject or the blocks.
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
export const zMcpEmailTemplateDraftSave = zEmailTemplateCreateCall.omit({ idempotencyKey: true, kind: true, slot: true });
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

export const mcpEmailDraftCommands = [mcpEmailCampaignDraftSave, mcpEmailTemplateDraftSave, mcpEmailCampaignRevise];
