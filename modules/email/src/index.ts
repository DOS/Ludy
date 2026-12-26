// SPDX-License-Identifier: AGPL-3.0-only
import { resolveSoftHardQuota, type ResourceQuotaSnapshotReader } from '@ludy/kernel';
import type { CommandDef } from '@ludy/kernel-runtime';
import { apiPlaygroundCommands, apiPlaygroundQueries } from './api-playground.ts';
import { apiUsageQueries } from './api-usage.ts';
import { audienceCommands, audienceQueries } from './audiences.ts';
import { campaignReplyCommands, campaignReplyQueries } from './campaign-replies.ts';
import { campaignCommands, campaignQueries, setContextEmailQuota } from './campaigns.ts';
import { consentCommands, consentQueries } from './consent.ts';
import { emailEngageProposalCommands } from './engage-proposals.ts';
import { journeyCommands, journeyQueries } from './journeys.ts';
import { mcpEmailDraftCommands } from './mcp-draft.ts';
import { emailMcpQueries } from './mcp.ts';
import { messageQueries } from './messages.ts';
import { providerCommands, providerQueries } from './provider.ts';
import { sendTimeQueries } from './send-time.ts';
import { senderCommands, senderQueries } from './senders.ts';
import { sequenceCommands, sequenceQueries } from './sequences.ts';
import { templateCommands, templateQueries } from './templates.ts';
import { emailWebhookCommands, emailWebhookQueries } from './webhooks.ts';

export * from './api-playground.ts';
export * from './api-usage.ts';
export * from './audiences.ts';
export * from './campaign-replies.ts';
export * from './campaigns.ts';
export * from './check.ts';
export * from './consent.ts';
export * from './deliverability.ts';
export * from './dkim.ts';
export * from './dkim-reseal.ts';
export * from './domain.ts';
export * from './domain/index.ts';
export * from './engage-proposals.ts';
export * from './journey-graph.ts';
export * from './journeys.ts';
export * from './mcp-draft.ts';
export * from './mcp.ts';
export * from './messages.ts';
export * from './provider.ts';
export * from './send-time.ts';
export * from './senders.ts';
export * from './sequences.ts';
export * from './settings.ts';
export * from './templates.ts';
export * from './webhooks.ts';

// oxlint-disable-next-line typescript/no-explicit-any -- matches Runtime.register() and avoids union explosion in tsconfig.dts.json.
const baseEmailCommands: CommandDef<any, any>[] = [...senderCommands, ...providerCommands, ...templateCommands, ...consentCommands, ...audienceCommands, ...campaignCommands, ...campaignReplyCommands, ...sequenceCommands, ...journeyCommands, ...mcpEmailDraftCommands, ...emailEngageProposalCommands, ...emailWebhookCommands, ...apiPlaygroundCommands];

const EMAIL_QUOTA_COMMANDS: ReadonlySet<string> = new Set([
  'email.campaign.schedule',
  'email.campaign.resume',
  'email.campaign.dispatch',
  'email.sequence.dispatch_enrollment',
  'email.journey.dispatch_enrollment',
]);

export interface EmailBillingOptions {
  readonly billingSnapshot?: ResourceQuotaSnapshotReader | undefined;
}

// oxlint-disable-next-line typescript/no-explicit-any -- matches Runtime.register() and avoids union explosion in tsconfig.dts.json.
export function buildEmailCommands(options?: EmailBillingOptions): CommandDef<any, any>[] {
  const snapshotReader = options?.billingSnapshot;
  if (!snapshotReader) return baseEmailCommands;
  return baseEmailCommands.map((cmd) => {
    if (!EMAIL_QUOTA_COMMANDS.has(cmd.name)) return cmd;
    return {
      ...cmd,
      handler: async (ctx, input) => {
        // Resolve commercial outbound email quota before any DB query or lock (Section 3.5 / 4.4).
        const quota = await resolveSoftHardQuota(snapshotReader, ctx.orgId, 'outboundEmailsPerMonth');
        setContextEmailQuota(ctx, quota);
        return cmd.handler(ctx, input);
      },
    };
  });
}

// oxlint-disable-next-line typescript/no-explicit-any -- matches Runtime.register() and avoids union explosion in tsconfig.dts.json.
export const emailCommands: CommandDef<any, any>[] = buildEmailCommands();
export const emailQueries = [...senderQueries, ...providerQueries, ...templateQueries, ...messageQueries, ...apiUsageQueries, ...apiPlaygroundQueries, ...consentQueries, ...audienceQueries, ...campaignQueries, ...campaignReplyQueries, ...sendTimeQueries, ...sequenceQueries, ...journeyQueries, ...emailMcpQueries, ...emailWebhookQueries];
export { emailManifest } from './manifest.ts';
