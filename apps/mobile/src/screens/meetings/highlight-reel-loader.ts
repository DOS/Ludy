// SPDX-License-Identifier: AGPL-3.0-only
// Progressive Highlight Reel loader (issue #12394): uses `meetings.highlight.listReel` when the server has it,
// else composes a bounded reel from the recent meetings. `isStale` fences org, user and cache epoch changes.

import { isStepUpRequired, type LudyClient } from '@ludy/client';
import { isAuthBlockingError } from '../approvals/model.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import {
  composeMeetingClips,
  REEL_CLIPS_MAX,
  REEL_MEETINGS_MAX,
  toReelCaption,
  type ReelClip,
  type ReelScope,
} from './highlight-reel.ts';
import { isMeetingsModuleUnavailableError } from './model.ts';

interface ServerReelItem {
  highlightId: string;
  meetingId: string;
  meetingTitle: string;
  startSeconds: number;
  clipEndSeconds: number;
  captionSegments: { startSeconds: number; endSeconds: number; speakerLabel: string | null; text: string }[];
  hasAudio: boolean;
}
type ListReel = (input: {
  targetKind?: string;
  targetId?: string;
  mineOnly: boolean;
  limit: number;
}) => Promise<{ items: ServerReelItem[] }>;

export interface LoadedReel {
  clips: ReelClip[];
  source: 'server' | 'composed';
  partial: boolean;
}

const SKIPPABLE_CODES: readonly unknown[] = ['NOT_FOUND', 'MEETING_NOT_FOUND', 'FORBIDDEN'];

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
}

/** Returns null when the scope went stale while loading: the caller must drop everything. */
export async function loadHighlightReel(input: {
  client: LudyClient;
  scope: ReelScope;
  isStale: () => boolean;
  onProgress?: (clips: ReelClip[]) => void;
}): Promise<LoadedReel | null> {
  const { client, scope, isStale } = input;
  const mineOnly = scope.type === 'mine';
  const target = scope.type === 'linked' ? scope.target : null;

  const listReel = (client.meetings.highlight as unknown as { listReel?: ListReel }).listReel;
  if (typeof listReel === 'function') {
    try {
      const answer = await listReel({
        ...(target ? { targetKind: target.kind, targetId: target.id } : {}),
        mineOnly,
        limit: REEL_CLIPS_MAX,
      });
      if (isStale()) return null;
      const clips = answer.items.slice(0, REEL_CLIPS_MAX).map((item) => ({
        highlightId: item.highlightId,
        meetingId: item.meetingId,
        meetingTitle: sanitizeHermesDisplayLine(item.meetingTitle),
        startSeconds: item.startSeconds,
        clipEndSeconds: item.clipEndSeconds,
        captions: item.captionSegments.map(toReelCaption),
        hasAudio: item.hasAudio,
      }));
      return { clips, source: 'server', partial: false };
    } catch (error) {
      if (errorCode(error) !== 'NOT_FOUND') throw error;
    }
  }
  if (isStale()) return null;

  const meetings = await client.meetings.list({
    limit: REEL_MEETINGS_MAX,
    ...(target?.kind === 'party' ? { partyId: target.id } : {}),
    ...(target?.kind === 'deal' ? { dealId: target.id } : {}),
    ...(target?.kind === 'project' ? { projectId: target.id } : {}),
  });
  let clips: ReelClip[] = [];
  let partial = false;
  for (const meeting of meetings.slice(0, REEL_MEETINGS_MAX)) {
    if (isStale()) return null;
    if (clips.length >= REEL_CLIPS_MAX) break;
    try {
      const marks = await client.meetings.highlight.list({ meetingId: meeting.id });
      if (isStale()) return null;
      if (!marks.highlights.some((mark) => !mineOnly || mark.mine)) continue;
      const transcript = await client.meetings.transcript.get({ meetingId: meeting.id });
      if (isStale()) return null;
      const next = composeMeetingClips({
        meeting,
        highlights: marks.highlights,
        segments: transcript.segments,
        mineOnly,
      });
      clips = [...clips, ...next].slice(0, REEL_CLIPS_MAX);
      input.onProgress?.(clips);
    } catch (error) {
      if (isAuthBlockingError(error) || isStepUpRequired(error) || isMeetingsModuleUnavailableError(error)) {
        throw error;
      }
      // A meeting removed or closed to the caller since the list is skipped; a transient failure on a later
      // meeting preserves already-loaded clips with `partial: true`.
      if (!SKIPPABLE_CODES.includes(errorCode(error)) && clips.length === 0) throw error;
      partial = true;
    }
  }
  return isStale() ? null : { clips, source: 'composed', partial };
}
