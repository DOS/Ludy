// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Mail module entry point (#13414, #13551, Refs #13355, ADR-0071).
import { hostedDomainCommands, hostedDomainQueries } from './hosted-domains.ts';
import { mailboxCommands, mailboxQueries } from './mailboxes.ts';

export { mailManifest } from './manifest.ts';
export {
  MAIL_MAILBOX_CONNECTED_EVENT,
  MAIL_MAILBOX_DISCONNECT_REQUESTED_EVENT,
  MAIL_MAILBOX_DISCONNECTED_EVENT,
} from './mailboxes.ts';
export {
  MAIL_HOSTED_DOMAIN_REGISTERED_EVENT,
  MAIL_HOSTED_DOMAIN_REMOVED_EVENT,
  MAIL_HOSTED_MAILBOX_ALIASES_UPDATED_EVENT,
  MAIL_HOSTED_MAILBOX_CREATED_EVENT,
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
export const mailCommands = [...mailboxCommands, ...hostedDomainCommands];
export const mailQueries = [...mailboxQueries, ...hostedDomainQueries];
