// SPDX-License-Identifier: AGPL-3.0-only
// oRPC procedure contract for Ludy Messenger Phase 2A (#9580, Refs #9274).
import { oc } from '@orpc/contract';
import { z } from 'zod';
import {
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
  zMessengerMessageDeleteInput,
  zMessengerMessageEditInput,
  zMessengerMessageGetInput,
  zMessengerMessageListInput,
  zMessengerMessageListResult,
  zMessengerMessageSendRpcInput,
  zMessengerMessageSendResult,
  zMessengerMessageView,
  zMessengerReactionToggleInput,
  zMessengerReactionToggleResult,
  zMessengerReadCursorView,
  zMessengerReadMarkInput,
} from './messenger.ts';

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
  messageList: oc.input(zMessengerMessageListInput).output(zMessengerMessageListResult),
  messageGet: oc.input(zMessengerMessageGetInput).output(zMessengerMessageView),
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
};
