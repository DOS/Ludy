// SPDX-License-Identifier: AGPL-3.0-only
// oRPC procedure contract for Ludy Messenger Phase 2A (#9580, Refs #9274).
import { oc } from '@orpc/contract';
import { z } from 'zod';
import {
  zMessengerAttachmentListInput,
  zMessengerAttachmentListResult,
  zMessengerChannelArchiveInput,
  zMessengerChannelCreateRpcInput,
  zMessengerChannelGetInput,
  zMessengerChannelListInput,
  zMessengerChannelMemberView,
  zMessengerChannelUpdateInput,
  zMessengerChannelView,
  zMessengerDmOpenInput,
  zMessengerMemberAddInput,
  zMessengerMemberListInput,
  zMessengerMemberRemoveInput,
  zMessengerMentionCandidatesInput,
  zMessengerMentionCandidatesResult,
  zMessengerMessageDeleteInput,
  zMessengerMessageEditInput,
  zMessengerMessageGetInput,
  zMessengerMessageListInput,
  zMessengerMessageListResult,
  zMessengerMessageSearchInput,
  zMessengerMessageSearchResult,
  zMessengerMessageSendRpcInput,
  zMessengerMessageSendResult,
  zMessengerMessageView,
  zMessengerReactionToggleInput,
  zMessengerReactionToggleResult,
  zMessengerReadCursorView,
  zMessengerReadMarkInput,
} from './messenger.ts';
import {
  zMessengerIncomingWebhookCreateInput,
  zMessengerIncomingWebhookCreateResult,
  zMessengerIncomingWebhookListInput,
  zMessengerIncomingWebhookRecord,
  zMessengerIncomingWebhookRevokeInput,
  zMessengerIncomingWebhookRotateInput,
  zMessengerIncomingWebhookRotateResult,
  zMessengerIncomingWebhookTestInput,
  zMessengerOutgoingWebhookCreateInput,
  zMessengerOutgoingWebhookCreateResult,
  zMessengerOutgoingWebhookDeleteInput,
  zMessengerOutgoingWebhookDeliveriesInput,
  zMessengerOutgoingWebhookDeliveryRecord,
  zMessengerOutgoingWebhookListInput,
  zMessengerOutgoingWebhookListResult,
  zMessengerOutgoingWebhookPingInput,
  zMessengerOutgoingWebhookPingResult,
  zMessengerOutgoingWebhookRecord,
  zMessengerOutgoingWebhookRotateInput,
  zMessengerOutgoingWebhookRotateResult,
  zMessengerOutgoingWebhookUpdateInput,
} from './messenger-webhooks.ts';

const zIdempotencyKey = z.string().min(1).max(128).optional();

export const messengerContract = {
  channelList: oc.input(zMessengerChannelListInput).output(z.array(zMessengerChannelView)),
  channelGet: oc.input(zMessengerChannelGetInput).output(zMessengerChannelView),
  channelCreate: oc.input(zMessengerChannelCreateRpcInput).output(zMessengerChannelView),
  channelUpdate: oc
    .input(zMessengerChannelUpdateInput.extend({ idempotencyKey: zIdempotencyKey }))
    .output(zMessengerChannelView),
  channelArchive: oc
    .input(zMessengerChannelArchiveInput.extend({ idempotencyKey: zIdempotencyKey }))
    .output(zMessengerChannelView),
  dmOpen: oc
    .input(zMessengerDmOpenInput.extend({ idempotencyKey: zIdempotencyKey }))
    .output(zMessengerChannelView),
  memberList: oc.input(zMessengerMemberListInput).output(z.array(zMessengerChannelMemberView)),
  memberAdd: oc
    .input(zMessengerMemberAddInput.extend({ idempotencyKey: zIdempotencyKey }))
    .output(zMessengerChannelMemberView),
  memberRemove: oc
    .input(zMessengerMemberRemoveInput.extend({ idempotencyKey: zIdempotencyKey }))
    .output(z.object({ removed: z.boolean() })),
  mentionCandidates: oc
    .input(zMessengerMentionCandidatesInput)
    .output(zMessengerMentionCandidatesResult),
  messageList: oc.input(zMessengerMessageListInput).output(zMessengerMessageListResult),
  messageGet: oc.input(zMessengerMessageGetInput).output(zMessengerMessageView),
  messageSearch: oc.input(zMessengerMessageSearchInput).output(zMessengerMessageSearchResult),
  attachmentList: oc.input(zMessengerAttachmentListInput).output(zMessengerAttachmentListResult),
  messageSend: oc.input(zMessengerMessageSendRpcInput).output(zMessengerMessageSendResult),
  messageEdit: oc
    .input(zMessengerMessageEditInput.extend({ idempotencyKey: zIdempotencyKey }))
    .output(zMessengerMessageView),
  messageDelete: oc
    .input(zMessengerMessageDeleteInput.extend({ idempotencyKey: zIdempotencyKey }))
    .output(zMessengerMessageView),
  reactionToggle: oc
    .input(zMessengerReactionToggleInput.extend({ idempotencyKey: zIdempotencyKey }))
    .output(zMessengerReactionToggleResult),
  readMark: oc
    .input(zMessengerReadMarkInput.extend({ idempotencyKey: zIdempotencyKey }))
    .output(zMessengerReadCursorView),
  incomingWebhookList: oc
    .input(zMessengerIncomingWebhookListInput)
    .output(z.array(zMessengerIncomingWebhookRecord)),
  incomingWebhookCreate: oc
    .input(zMessengerIncomingWebhookCreateInput)
    .output(zMessengerIncomingWebhookCreateResult),
  incomingWebhookRotate: oc
    .input(zMessengerIncomingWebhookRotateInput)
    .output(zMessengerIncomingWebhookRotateResult),
  incomingWebhookRevoke: oc
    .input(zMessengerIncomingWebhookRevokeInput.extend({ idempotencyKey: zIdempotencyKey }))
    .output(zMessengerIncomingWebhookRecord),
  incomingWebhookTest: oc
    .input(zMessengerIncomingWebhookTestInput.extend({ idempotencyKey: zIdempotencyKey }))
    .output(z.object({ message: zMessengerMessageView })),
  outgoingWebhookList: oc
    .input(zMessengerOutgoingWebhookListInput)
    .output(zMessengerOutgoingWebhookListResult),
  outgoingWebhookCreate: oc
    .input(zMessengerOutgoingWebhookCreateInput)
    .output(zMessengerOutgoingWebhookCreateResult),
  outgoingWebhookUpdate: oc
    .input(zMessengerOutgoingWebhookUpdateInput.extend({ idempotencyKey: zIdempotencyKey }))
    .output(zMessengerOutgoingWebhookRecord),
  outgoingWebhookRotate: oc
    .input(zMessengerOutgoingWebhookRotateInput)
    .output(zMessengerOutgoingWebhookRotateResult),
  outgoingWebhookDelete: oc
    .input(zMessengerOutgoingWebhookDeleteInput.extend({ idempotencyKey: zIdempotencyKey }))
    .output(z.object({ deleted: z.boolean() })),
  outgoingWebhookPing: oc
    .input(zMessengerOutgoingWebhookPingInput.extend({ idempotencyKey: zIdempotencyKey }))
    .output(zMessengerOutgoingWebhookPingResult),
  outgoingWebhookDeliveries: oc
    .input(zMessengerOutgoingWebhookDeliveriesInput)
    .output(z.object({ items: z.array(zMessengerOutgoingWebhookDeliveryRecord) })),
};
