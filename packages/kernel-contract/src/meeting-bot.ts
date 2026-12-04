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
