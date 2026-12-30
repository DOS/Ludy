// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Messenger module entry point (#9580, #11757).
import { attachmentCommands, attachmentQueries } from './attachments.ts';
import { channelCommands, channelQueries } from './channels.ts';
import { messageCommands, messageQueries } from './messages.ts';
import { webhookCommands, webhookQueries } from './webhooks.ts';

export { messengerManifest } from './manifest.ts';
export type { MessengerAttachmentDownloadMeta } from './attachments.ts';
export {
  MESSENGER_COWORKER_ROLE_TITLES,
  detectCoworkerMentions,
  detectR2R3ActionIntent,
  extractCoworkerPrompt,
  extractCoworkerSegment,
  extractCoworkerSegmentInfo,
  stripMarkdownCode,
  type CoworkerActionIntent,
  type CoworkerCustomNames,
  type CoworkerSegmentInfo,
} from './coworker-mention.ts';
export { detectVyMention, extractVyPrompt } from './vy-mention.ts';
export { assertMessengerMessageImagePixelBudget } from './messages.ts';
export {
  enqueueMessengerOutgoingWebhookEvent,
  isMessengerWebhookBrokerAvailable,
  setMessengerWebhookBrokerAvailable,
} from './webhooks.ts';
export const messengerCommands = [...channelCommands, ...messageCommands, ...webhookCommands, ...attachmentCommands];
export const messengerQueries = [...channelQueries, ...messageQueries, ...webhookQueries, ...attachmentQueries];
