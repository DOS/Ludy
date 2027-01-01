// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Mail module entry point (#13414, #13487, #13551, #13559, Refs #13355, ADR-0071).
import { hostedDomainCommands, hostedDomainQueries } from './hosted-domains.ts';
import { mailboxCommands, mailboxQueries } from './mailboxes.ts';
import { threadCommands, threadQueries } from './threads.ts';
import { draftSendCommands, draftSendQueries } from './drafts-send.ts';
import { syncCommands, syncQueries } from './sync.ts';
import { aiCommands, aiQueries } from './ai.ts';
import { crossAppCommands, crossAppQueries } from './cross-app.ts';

export { mailManifest } from './manifest.ts';
export {
  MAIL_HOSTED_MAILBOX_MEMBER_OFFBOARD_REVOKE_REQUESTED_EVENT,
  MAIL_MAILBOX_CONNECTED_EVENT,
  MAIL_MAILBOX_DISCONNECT_REQUESTED_EVENT,
  MAIL_MAILBOX_DISCONNECTED_EVENT,
} from './mailboxes.ts';
export {
  MAIL_HOSTED_DOMAIN_CLAIM_RELEASE_REQUESTED_EVENT,
  MAIL_HOSTED_DOMAIN_CLAIM_RELEASED_EVENT,
  MAIL_HOSTED_DOMAIN_OWNERSHIP_FAILING_NOTICE,
  MAIL_HOSTED_DOMAIN_REGISTERED_EVENT,
  MAIL_HOSTED_DOMAIN_REMOVED_EVENT,
  MAIL_HOSTED_MAILBOX_ALIASES_UPDATED_EVENT,
  MAIL_HOSTED_MAILBOX_CREATED_EVENT,
  MAIL_HOSTED_MAILBOX_PASSWORD_RESET_EVENT,
  MAIL_HOSTED_MAILBOX_PASSWORD_ROTATED_NOTICE,
  MAIL_HOSTED_MAILBOX_RESUMED_EVENT,
  MAIL_HOSTED_MAILBOX_SUSPENDED_EVENT,
  MAIL_HOSTED_MAILBOX_TRANSFERRED_EVENT,
} from './hosted-domains.ts';
export {
  HOSTED_DNS_UNAVAILABLE_LIMIT_SECONDS,
  HOSTED_FAILING_HOLD_LIMIT_SECONDS,
  HOSTED_NEXT_CHECK_SECONDS,
  HOSTED_RECHECK_MIN_SECONDS,
  MAX_HOSTED_DOMAINS_PER_ORG,
  archiveFolderNameForAddress,
  buildHostedDomainRecordViews,
  defaultMxTargetForDomain,
  generateHostedDkimMaterial,
  hostedDkimSelectorFor,
  nextHostedDomainStatus,
  normalizeHostedEmailAddress,
  normalizeHostedMailDomain,
  normalizeHostedSpfInclude,
  provesHostedDomain,
  type HostedDkimMaterial,
} from './hosted-dkim.ts';
export {
  MAIL_MESSAGE_SEND_QUEUED_EVENT,
  MAIL_MESSAGE_SENT_EVENT,
  MAIL_MESSAGE_SEND_AMBIGUOUS_EVENT,
  MAIL_MESSAGE_SEND_FAILED_EVENT,
  computeDraftContentHash,
  hasControlChar,
  sanitizeInboundThreadingHeader,
  sanitizeThreadingHeader,
} from './drafts-send.ts';
export {
  digestVisibleMessages,
  type DigestAttachmentRow,
  type DigestMessageRow,
} from './ai.ts';
export {
  MAIL_MAILBOX_SYNC_REQUESTED_EVENT,
  MAIL_THREAD_TRIAGE_REQUESTED_EVENT,
  normalizeImapProviderMessageId,
  resolveRemovedFolderIds,
} from './sync.ts';
export { MAIL_MAILBOX_WRITEBACK_REQUESTED_EVENT } from './threads.ts';
export const mailCommands = [
  ...mailboxCommands,
  ...hostedDomainCommands,
  ...threadCommands,
  ...draftSendCommands,
  ...syncCommands,
  ...aiCommands,
  ...crossAppCommands,
];
export const mailQueries = [
  ...mailboxQueries,
  ...hostedDomainQueries,
  ...threadQueries,
  ...draftSendQueries,
  ...syncQueries,
  ...aiQueries,
  ...crossAppQueries,
];
