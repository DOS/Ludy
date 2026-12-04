// SPDX-License-Identifier: AGPL-3.0-only
// The one Email command an MCP grant that holds `ludy.engage.write` may run (issue #6441, epic #3857; ADR-0051 decisions 2, 10 and 11: Uy, the marketing coworker, works Email campaigns like a person,
// and a step above R1 is a proposal): save a NEW campaign draft for a person to read, change and submit. It is the draft the screen writes (insertCampaignDraftRow: the same topic and audience checks, the
// same [QC] label, lint and content hash), marked `ai_drafted` (the screen shows it as the AI's), by the person who connected the app, in the grant's sealed write context (migration
// 20270422100000_ludy_kernel_mcp_email_campaign_draft), where the database lets it insert that one row and nothing else.
// It never submits, approves, schedules, sends, pauses or cancels (a person submits and decides in Ludy; scheduling is a proposal), spends nothing and is a NEW draft each time: it edits no draft, a person's
// or its own. Audited with the ids and the AI mark, never the subject or the blocks.
import { z } from 'zod';
import { tableWrite, zEmailCampaignCreateCall, type EmailCampaign } from '@ludy/kernel-contract';
import { defineCommand } from '@ludy/kernel-runtime';
import { insertCampaignDraftRow } from './campaigns.ts';
import { emailManifest } from './manifest.ts';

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

export const mcpEmailDraftCommands = [mcpEmailCampaignDraftSave];
