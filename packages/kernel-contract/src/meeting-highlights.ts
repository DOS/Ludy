// SPDX-License-Identifier: AGPL-3.0-only
// Highlights on a transcript line or range (#4819, plan docs/plan/meetings.md L21): a reader of a meeting, or its recorder, marks a line or a run of lines, and the meeting's readers see the mark. A
// highlight is an anchor (the start second of the first and of the last line) and who marked it, nothing else: the lines are read from the transcript when they are shown, so a redacted line shows
// redacted, and the highlights go with the meeting like the transcript does.
//
// This file holds the shapes and the limits both sides use. No database or network access here.
import { z } from 'zod';
import { zId } from './schemas.ts';

// How many marks one member may have in one meeting.
export const HIGHLIGHTS_PER_MEMBER_MAX = 50;
// The seconds a transcript line may start at: a day (as the chapters').
export const HIGHLIGHT_SECOND_MAX = 86_400;
// Multi-meeting Highlight Reels (#12393): bounded reel caps shared by contract, backend, and web player.
export const HIGHLIGHT_REEL_LIMIT_MAX = 50;
export const HIGHLIGHT_REEL_DEFAULT_LIMIT = 30;
export const HIGHLIGHT_REEL_MEETING_IDS_MAX = 50;
export const HIGHLIGHT_REEL_QUOTE_MAX = 500;
export const HIGHLIGHT_REEL_SPEAKER_MAX = 80;
export const HIGHLIGHT_REEL_CAPTIONS_MAX = 20;
export const HIGHLIGHT_REEL_DEFAULT_CLIP_SECONDS = 15;
export const HIGHLIGHT_REEL_TARGET_KINDS = ['party', 'deal', 'project'] as const;
export type HighlightReelTargetKind = (typeof HIGHLIGHT_REEL_TARGET_KINDS)[number];
export const zHighlightReelTargetKind = z.enum(HIGHLIGHT_REEL_TARGET_KINDS);

const zSecond = z.number().int().min(0).max(HIGHLIGHT_SECOND_MAX);
const zClipSecond = z.number().min(0).max(HIGHLIGHT_SECOND_MAX);

export const zHighlightAdd = z
  .strictObject({ meetingId: zId, startSeconds: zSecond, endSeconds: zSecond })
  .refine((v) => v.endSeconds >= v.startSeconds, { message: 'The range ends before it starts', path: ['endSeconds'] });
export type HighlightAdd = z.infer<typeof zHighlightAdd>;

// `created` is false when the same member had already marked the same range (one mark, not two).
export const zHighlightAdded = z.strictObject({ meetingId: zId, highlightId: zId, created: z.boolean() });
export type HighlightAdded = z.infer<typeof zHighlightAdded>;

export const zHighlightRemove = z.strictObject({ meetingId: zId, highlightId: zId });
export type HighlightRemove = z.infer<typeof zHighlightRemove>;

export const zHighlightRemoved = z.strictObject({ meetingId: zId, highlightId: zId });
export type HighlightRemoved = z.infer<typeof zHighlightRemoved>;

// One mark. `mine` is true for the caller's own. `markedBy` is the display name the org knows the member by, or null for the caller's own marks and for a member with no display name (the page says "you" and "a member").
export const zHighlight = z.strictObject({
  id: zId,
  startSeconds: zSecond,
  endSeconds: zSecond,
  mine: z.boolean(),
  markedBy: z.string().nullable(),
});
export type Highlight = z.infer<typeof zHighlight>;

// The marks of a meeting the caller may read, in the order of the transcript (start, then end, then who marked first).
export const zHighlights = z.strictObject({ meetingId: zId, highlights: z.array(zHighlight) });
export type Highlights = z.infer<typeof zHighlights>;

// Multi-meeting Highlight Reel query input (#12393): scope by a Customer (party), Deal (deal), Project (project),
// an explicit list of meetingIds, or all accessible meetings when neither is provided.
export const zHighlightReelInput = z
  .strictObject({
    targetKind: zHighlightReelTargetKind.optional(),
    targetId: zId.optional(),
    meetingIds: z.array(zId).min(1).max(HIGHLIGHT_REEL_MEETING_IDS_MAX).optional(),
    mineOnly: z.boolean().default(false),
    limit: z.number().int().min(1).max(HIGHLIGHT_REEL_LIMIT_MAX).default(HIGHLIGHT_REEL_DEFAULT_LIMIT),
  })
  .superRefine((v, ctx) => {
    const hasKind = v.targetKind !== undefined;
    const hasId = v.targetId !== undefined;
    if (hasKind !== hasId) {
      ctx.addIssue({
        code: 'custom',
        message: 'targetKind and targetId must be provided together',
        path: hasKind ? ['targetId'] : ['targetKind'],
      });
    }
    if ((hasKind || hasId) && v.meetingIds !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'targetKind/targetId and meetingIds are mutually exclusive',
        path: ['meetingIds'],
      });
    }
  });
export type HighlightReelInput = z.infer<typeof zHighlightReelInput>;

// One published transcript caption line inside a Highlight Reel clip (live redactions reflected; never draft lines).
export const zHighlightReelCaptionSegment = z.strictObject({
  startSeconds: zClipSecond,
  endSeconds: zClipSecond,
  speakerLabel: z.string().max(HIGHLIGHT_REEL_SPEAKER_MAX).nullable(),
  text: z.string().max(HIGHLIGHT_REEL_QUOTE_MAX),
});
export type HighlightReelCaptionSegment = z.infer<typeof zHighlightReelCaptionSegment>;

// One playable clip in a Highlight Reel: metadata, bounded quote/captions from published transcript segments,
// author display name (never email), and media availability flags (never raw media URLs, storage keys, or tickets).
export const zHighlightReelItem = z.strictObject({
  highlightId: zId,
  meetingId: zId,
  meetingTitle: z.string(),
  meetingStartedAt: z.string().nullable(),
  startSeconds: zSecond,
  endSeconds: zSecond,
  clipEndSeconds: zClipSecond,
  quote: z.string().max(HIGHLIGHT_REEL_QUOTE_MAX),
  speakerLabel: z.string().max(HIGHLIGHT_REEL_SPEAKER_MAX).nullable(),
  captionSegments: z.array(zHighlightReelCaptionSegment).max(HIGHLIGHT_REEL_CAPTIONS_MAX),
  mine: z.boolean(),
  markedBy: z.string().nullable(),
  hasAudio: z.boolean(),
  hasVideo: z.boolean(),
  durationSeconds: z.number().int().min(0).max(HIGHLIGHT_SECOND_MAX).nullable(),
});
export type HighlightReelItem = z.infer<typeof zHighlightReelItem>;

export const zHighlightReel = z.strictObject({
  items: z.array(zHighlightReelItem).max(HIGHLIGHT_REEL_LIMIT_MAX),
  truncated: z.boolean(),
});
export type HighlightReel = z.infer<typeof zHighlightReel>;
