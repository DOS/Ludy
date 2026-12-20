// SPDX-License-Identifier: AGPL-3.0-only
import { apiUsageQueries } from './api-usage.ts';
import { audienceCommands, audienceQueries } from './audiences.ts';
import { campaignReplyCommands, campaignReplyQueries } from './campaign-replies.ts';
import { campaignCommands, campaignQueries } from './campaigns.ts';
import { consentCommands, consentQueries } from './consent.ts';
import { emailEngageProposalCommands } from './engage-proposals.ts';
import { mcpEmailDraftCommands } from './mcp-draft.ts';
import { emailMcpQueries } from './mcp.ts';
import { messageQueries } from './messages.ts';
import { sendTimeQueries } from './send-time.ts';
import { senderCommands, senderQueries } from './senders.ts';
import { sequenceCommands, sequenceQueries } from './sequences.ts';
import { templateCommands, templateQueries } from './templates.ts';

export * from './api-usage.ts';
export * from './audiences.ts';
export * from './campaign-replies.ts';
export * from './campaigns.ts';
export * from './check.ts';
export * from './consent.ts';
export * from './dkim.ts';
export * from './dkim-reseal.ts';
export * from './domain.ts';
export * from './domain/index.ts';
export * from './engage-proposals.ts';
export * from './mcp-draft.ts';
export * from './mcp.ts';
export * from './messages.ts';
export * from './send-time.ts';
export * from './senders.ts';
export * from './sequences.ts';
export * from './settings.ts';
export * from './templates.ts';

export const emailCommands = [...senderCommands, ...templateCommands, ...consentCommands, ...audienceCommands, ...campaignCommands, ...campaignReplyCommands, ...sequenceCommands, ...mcpEmailDraftCommands, ...emailEngageProposalCommands];
export const emailQueries = [...senderQueries, ...templateQueries, ...messageQueries, ...apiUsageQueries, ...consentQueries, ...audienceQueries, ...campaignQueries, ...campaignReplyQueries, ...sendTimeQueries, ...sequenceQueries, ...emailMcpQueries];
export { emailManifest } from './manifest.ts';
