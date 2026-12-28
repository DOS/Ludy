// SPDX-License-Identifier: AGPL-3.0-only
// oRPC procedure contract for Ludy Mail Slice 2b (#13487, Refs #13355, ADR-0071).
import { oc } from '@orpc/contract';
import { z } from 'zod';
import {
  zMailDraftSaveInput,
  zMailDraftSaveResult,
  zMailFolderListInput,
  zMailFolderView,
  zMailMailboxDisconnectInput,
  zMailMailboxDisconnectResult,
  zMailMailboxGetInput,
  zMailMailboxListInput,
  zMailMailboxMemberRemoveInput,
  zMailMailboxMemberSetInput,
  zMailMailboxMemberView,
  zMailMailboxMembersInput,
  zMailMailboxSyncNowInput,
  zMailMailboxView,
  zMailMessagePreviewTicketInput,
  zMailMessagePreviewTicketResult,
  zMailMessageResendAmbiguousInput,
  zMailMessageSendInput,
  zMailMessageSendResult,
  zMailThreadDetailView,
  zMailThreadGetInput,
  zMailThreadListInput,
  zMailThreadListResult,
  zMailThreadMarkReadInput,
  zMailThreadMoveInput,
  zMailThreadSetFlaggedInput,
  zMailThreadSummaryView,
} from './mail.ts';

const zIdempotencyKey = z.string().min(1).max(128).optional();

export const mailContract = {
  mailboxList: oc.input(zMailMailboxListInput).output(z.array(zMailMailboxView)),
  mailboxGet: oc.input(zMailMailboxGetInput).output(zMailMailboxView),
  mailboxDisconnect: oc
    .input(zMailMailboxDisconnectInput.extend({ idempotencyKey: zIdempotencyKey }))
    .output(zMailMailboxDisconnectResult),
  mailboxSyncNow: oc
    .input(zMailMailboxSyncNowInput.extend({ idempotencyKey: zIdempotencyKey }))
    .output(z.object({ mailboxId: z.string(), queued: z.boolean() })),
  mailboxMembers: oc.input(zMailMailboxMembersInput).output(z.array(zMailMailboxMemberView)),
  mailboxMemberSet: oc
    .input(zMailMailboxMemberSetInput.extend({ idempotencyKey: zIdempotencyKey }))
    .output(zMailMailboxMemberView),
  mailboxMemberRemove: oc
    .input(zMailMailboxMemberRemoveInput.extend({ idempotencyKey: zIdempotencyKey }))
    .output(z.object({ removed: z.boolean() })),
  folderList: oc.input(zMailFolderListInput).output(z.array(zMailFolderView)),
  threadList: oc.input(zMailThreadListInput).output(zMailThreadListResult),
  threadGet: oc.input(zMailThreadGetInput).output(zMailThreadDetailView),
  threadMarkRead: oc
    .input(zMailThreadMarkReadInput.extend({ idempotencyKey: zIdempotencyKey }))
    .output(zMailThreadSummaryView),
  threadSetFlagged: oc
    .input(zMailThreadSetFlaggedInput.extend({ idempotencyKey: zIdempotencyKey }))
    .output(zMailThreadSummaryView),
  threadMove: oc
    .input(zMailThreadMoveInput.extend({ idempotencyKey: zIdempotencyKey }))
    .output(zMailThreadSummaryView),
  draftSave: oc
    .input(zMailDraftSaveInput.extend({ idempotencyKey: zIdempotencyKey }))
    .output(zMailDraftSaveResult),
  messageSend: oc
    .input(zMailMessageSendInput.extend({ idempotencyKey: zIdempotencyKey }))
    .output(zMailMessageSendResult),
  messageResendAmbiguous: oc
    .input(zMailMessageResendAmbiguousInput.extend({ idempotencyKey: zIdempotencyKey }))
    .output(zMailMessageSendResult),
  messagePreviewTicket: oc
    .input(zMailMessagePreviewTicketInput)
    .output(zMailMessagePreviewTicketResult),
};
