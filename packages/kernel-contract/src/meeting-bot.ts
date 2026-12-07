// SPDX-License-Identifier: AGPL-3.0-only
// The meeting bot's session (ADR-0052 L4b-2, issue #6080): the recorder starts a bot for one meeting of their own, with a click they confirm, and the server issues a capture grant for it. The grant is a random
// secret shown once in the answer of meetings.bot.start (never replayed, never stored: only its SHA-256 is, in ludy_meetings.bot_session), good for BOT_GRANT_TTL_SECONDS, bound to that one meeting and used
// once. Nothing here calls Zoom or a model; the bot itself is later slices. The recorder only, one meeting at a time, no calendar auto-join, Zoom only (ADR-0052's recommendation, owner questions still open).
import { z } from 'zod';
import { zId } from './schemas.ts';

// The grant is good for this long after it is issued: it is the window in which the bot must present it (a bot that never shows up leaves nothing open).
export const BOT_GRANT_TTL_SECONDS = 600;
export const BOT_PLATFORMS = ['zoom'] as const;
export type BotPlatform = (typeof BOT_PLATFORMS)[number];
// waiting: issued, not yet presented. claimed: presented once (the grant is spent). ended: the session is over.
export const BOT_SESSION_STATUSES = ['waiting', 'claimed', 'ended'] as const;
export type BotSessionStatus = (typeof BOT_SESSION_STATUSES)[number];

// `confirmed` is the recorder's confirmation (the click): a bot joins a call other people are in, so it is never started without it.
export const zBotStart = z.strictObject({ meetingId: zId, joinUrl: z.string().min(1).max(500), confirmed: z.literal(true) });
export type BotStart = z.infer<typeof zBotStart>;

// The answer: the session, when its grant stops being good, and the grant itself, once (32 random bytes, base64url). Only the command's caller ever sees it.
export const zBotStarted = z.strictObject({
  sessionId: zId,
  meetingId: zId,
  expiresAt: z.string(),
  grant: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
export type BotStarted = z.infer<typeof zBotStarted>;

// The answer when the deployment starts the stream through Zoom's own RTMS (MEETINGS_BOT_ZOOM_RTMS on, #7112): no grant exists yet. The kernel makes a fresh one only when an agent asks to launch the stream
// (a later slice), so the recorder's browser never holds a credential for the bot.
export const zBotStartedNoGrant = z.strictObject({
  sessionId: zId,
  meetingId: zId,
  expiresAt: z.string(),
});
export type BotStartedNoGrant = z.infer<typeof zBotStartedNoGrant>;

// Confirming the in-call notice (ADR-0052 L4b-5, #6083): no audio is stored by the bot until the recorder confirms participants have been told.
export const zBotConfirmNotice = z.strictObject({
  meetingId: zId,
  confirmed: z.literal(true),
});
export type BotConfirmNotice = z.infer<typeof zBotConfirmNotice>;

export const zBotNoticeConfirmed = z.strictObject({
  sessionId: zId,
  meetingId: zId,
  noticeConfirmedAt: z.string(),
});
export type BotNoticeConfirmed = z.infer<typeof zBotNoticeConfirmed>;

// One-click stop and delete (#6083): ends the session and capture, shreds live keys, and discards unfinalized live pieces and preview lines.
export const zBotStop = z.strictObject({
  meetingId: zId,
});
export type BotStop = z.infer<typeof zBotStop>;

export const zBotStopped = z.strictObject({
  meetingId: zId,
  sessionId: zId.nullable(),
  stopped: z.boolean(),
  chunksDiscarded: z.number().int().min(0),
  liveLinesDeleted: z.number().int().min(0),
});
export type BotStopped = z.infer<typeof zBotStopped>;

export const zBotSessionStatus = z.strictObject({
  sessionId: zId,
  status: z.enum(BOT_SESSION_STATUSES),
  createdAt: z.string(),
  expiresAt: z.string(),
  claimedAt: z.string().nullable(),
  noticeConfirmedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  captureOpen: z.boolean(),
  captureLost: z.boolean(),
  chunkCount: z.number().int().min(0),
});
export type BotSessionStatusView = z.infer<typeof zBotSessionStatus>;

export const zBotStatus = z.strictObject({
  enabled: z.boolean(),
  session: zBotSessionStatus.nullable(),
});
export type BotStatus = z.infer<typeof zBotStatus>;

// System-only stream-ended notification (#6083): ends the bot session and closes its capture as 'lost' or 'stopped'.
export const zBotStreamEnded = z.strictObject({
  sessionId: zId,
  meetingId: zId,
  reason: z.enum(['lost', 'stopped']),
});
export type BotStreamEnded = z.infer<typeof zBotStreamEnded>;

export const zBotStreamEndedDone = z.strictObject({
  sessionId: zId,
  meetingId: zId,
  ended: z.boolean(),
});
export type BotStreamEndedDone = z.infer<typeof zBotStreamEndedDone>;
