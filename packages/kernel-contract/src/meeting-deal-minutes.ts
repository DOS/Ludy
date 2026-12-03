// SPDX-License-Identifier: AGPL-3.0-only
// The published minutes of the meetings linked to one deal, as a short excerpt for the sales coworker's quote lines (#5889). The Meetings module answers it under the caller's own reader rule
// (ADR-0047): a published summary, decisions and action item titles only, never a draft, a private Vy result, a title, a name or a transcript line. It is read at the moment of the suggestion and never
// stored: the answer is input to one model call and is not kept in any run, audit fact or saved quote line.
import { z } from 'zod';
import { zId } from './schemas.ts';

// How much one answer holds: the newest meetings of the deal, and per meeting one summary, some decisions and some item titles.
export const DEAL_MINUTES_MEETINGS_MAX = 3;
export const DEAL_MINUTES_DECISIONS_MAX = 5;
export const DEAL_MINUTES_ITEMS_MAX = 6;
export const DEAL_MINUTES_SUMMARY_CHARS = 600;
export const DEAL_MINUTES_LINE_CHARS = 200;
export const DEAL_MINUTES_KINDS = ['summary', 'decision', 'item'] as const;

export const zDealMinutesInput = z.strictObject({ dealId: zId });
export type DealMinutesInput = z.infer<typeof zDealMinutesInput>;

export const zDealMinutes = z.strictObject({
  // Newest meeting first; each meeting's summary, then its decisions, then its action item titles.
  lines: z
    .array(z.strictObject({ kind: z.enum(DEAL_MINUTES_KINDS), text: z.string().min(1).max(DEAL_MINUTES_SUMMARY_CHARS) }))
    .max(DEAL_MINUTES_MEETINGS_MAX * (1 + DEAL_MINUTES_DECISIONS_MAX + DEAL_MINUTES_ITEMS_MAX)),
});
export type DealMinutes = z.infer<typeof zDealMinutes>;
