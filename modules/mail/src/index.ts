// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Mail module entry point (#13414, Refs #13355, ADR-0071).
import { mailboxCommands, mailboxQueries } from './mailboxes.ts';

export { mailManifest } from './manifest.ts';
export {
  MAIL_MAILBOX_CONNECTED_EVENT,
  MAIL_MAILBOX_DISCONNECT_REQUESTED_EVENT,
  MAIL_MAILBOX_DISCONNECTED_EVENT,
} from './mailboxes.ts';
export const mailCommands = [...mailboxCommands];
export const mailQueries = [...mailboxQueries];
