// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Mail module entry point (#13414, #13487, #13559, Refs #13355, ADR-0071).
import { mailboxCommands, mailboxQueries } from './mailboxes.ts';
import { threadCommands, threadQueries } from './threads.ts';
import { draftSendCommands } from './drafts-send.ts';
import { syncCommands, syncQueries } from './sync.ts';
import { aiCommands, aiQueries } from './ai.ts';
import { crossAppCommands, crossAppQueries } from './cross-app.ts';

export { mailManifest } from './manifest.ts';
export {
  MAIL_MAILBOX_CONNECTED_EVENT,
  MAIL_MAILBOX_DISCONNECT_REQUESTED_EVENT,
  MAIL_MAILBOX_DISCONNECTED_EVENT,
} from './mailboxes.ts';
export {
  MAIL_MESSAGE_SEND_QUEUED_EVENT,
  MAIL_MESSAGE_SENT_EVENT,
  MAIL_MESSAGE_SEND_AMBIGUOUS_EVENT,
  MAIL_MESSAGE_SEND_FAILED_EVENT,
  computeDraftContentHash,
} from './drafts-send.ts';
export { MAIL_MAILBOX_SYNC_REQUESTED_EVENT, MAIL_THREAD_TRIAGE_REQUESTED_EVENT } from './sync.ts';
export const mailCommands = [
  ...mailboxCommands,
  ...threadCommands,
  ...draftSendCommands,
  ...syncCommands,
  ...aiCommands,
  ...crossAppCommands,
];
export const mailQueries = [
  ...mailboxQueries,
  ...threadQueries,
  ...syncQueries,
  ...aiQueries,
  ...crossAppQueries,
];
