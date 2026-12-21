// SPDX-License-Identifier: AGPL-3.0-only
// The always-visible recording bar (Meetings A1, #3159, #3197): "Đang ghi 12:31" on every screen while this member records, in the
// app (the app-level recorder publishes it; the bar has a Stop button, the recording goes on while the member moves between
// screens) or with the extension (`meetings.meeting.recording_now`, derived from the meeting row). It disappears when the recording stops. It is not an AI surface and shows no meeting content, not even a title.
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { Button } from '@ludy/ui/components/button';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { useTranslations } from 'use-intl';
import { formatClock } from '@ludy/meeting-recorder';
import { orpc } from '../lib/api.ts';
import { getRecorderSnapshot, subscribeRecorder } from '../lib/recording-controller.ts';
import { getLocalRecording, subscribeLocalRecording } from '../lib/recording-indicator.ts';

const POLL_MS = 15_000;

function clampElapsedMs(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function safeLocalElapsedMs(readElapsed: () => number): number {
  try {
    return clampElapsedMs(readElapsed());
  } catch {
    return 0;
  }
}

function safeStartedAtElapsedMs(startedAt: unknown, nowMs: number): number {
  if (typeof startedAt !== 'string') return 0;
  const startedMs = Date.parse(startedAt);
  if (!Number.isFinite(startedMs)) return 0;
  return clampElapsedMs(nowMs - startedMs);
}

export function RecordingChip() {
  const t = useTranslations('meetings');
  const rawSlug = (useParams({ strict: false }) as { slug?: unknown }).slug;
  const slug = typeof rawSlug === 'string' && rawSlug.trim().length > 0 ? rawSlug.trim() : undefined;
  const local = useSyncExternalStore(subscribeLocalRecording, getLocalRecording, getLocalRecording);
  const saving = useSyncExternalStore(subscribeRecorder, getRecorderSnapshot, getRecorderSnapshot).phase === 'uploading';
  // The extension's recording is read from the server per org; the app's own is known here, so no question is asked while it runs.
  // An org without the meetings module answers with an error: no chip, no retry storm.
  const recordingNowOptions = orpc.meetings.recordingNow.queryOptions({ input: {} });
  const remote = useQuery({
    ...recordingNowOptions,
    queryKey: [...recordingNowOptions.queryKey, slug ?? ''],
    enabled: local === null && slug !== undefined,
    refetchInterval: (query) => (query.state.status === 'error' ? false : POLL_MS),
    retry: false,
    staleTime: 5_000,
  });
  const localOrgSlug =
    local !== null
      ? (typeof local.slug === 'string' && local.slug.trim().length > 0 ? local.slug.trim() : slug)
      : undefined;
  const rawRecording = slug !== undefined ? remote.data?.recording : null;
  const recordingMeetingId =
    rawRecording && typeof rawRecording.meetingId === 'string' && rawRecording.meetingId.trim().length > 0
      ? rawRecording.meetingId.trim()
      : null;
  const recording = rawRecording && recordingMeetingId !== null ? { ...rawRecording, meetingId: recordingMeetingId } : null;
  const [, repaint] = useState(0);
  const active = (local !== null && localOrgSlug !== undefined) || recording !== null;
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => repaint((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [active]);

  // Stopped and being saved (the Stop button, the maximum length, a sign-out or an org switch): say so while the upload runs, wherever the member is.
  if (saving && local === null) {
    return (
      <div role="status" data-testid="recording-saving" className="fixed top-14 right-3 z-40 flex items-center gap-2 rounded-full border border-border bg-background px-3 py-1 text-xs font-medium text-foreground shadow-sm">
        <span className="inline-block size-2 animate-pulse rounded-full bg-muted-foreground" aria-hidden="true" />
        <span>{t('chip.saving')}</span>
      </div>
    );
  }
  if (local) {
    if (!localOrgSlug) return null;
    return (
      <div
        data-testid="recording-chip"
        data-source="app"
        className="fixed top-14 right-3 z-40 flex items-center gap-2 rounded-full border border-destructive/40 bg-background py-1 pr-1 pl-3 text-xs font-medium text-foreground shadow-sm"
      >
        <Link to="/$slug/meetings/record" params={{ slug: localOrgSlug }} className="flex items-center gap-2 max-md:min-h-11">
          <span className={`inline-block size-2 rounded-full ${local.paused ? 'bg-muted-foreground' : 'animate-pulse bg-destructive'}`} aria-hidden="true" />
          <span>{t(local.paused ? 'chip.paused' : 'chip.recording', { time: formatClock(safeLocalElapsedMs(() => local.elapsedMs())) })}</span>
        </Link>
        {local.stop && (
          <Button type="button" size="sm" variant="destructive" className="h-6 rounded-full px-3 text-xs max-md:min-h-11" data-testid="recording-chip-stop" onClick={() => local.stop?.()}>
            {t('chip.stop')}
          </Button>
        )}
      </div>
    );
  }
  // The extension's recording is looked up per org: outside one there is nothing to ask.
  if (!slug || !recording) return null;
  return (
    <Link
      to="/$slug/meetings/$id"
      params={{ slug, id: recording.meetingId }}
      data-testid="recording-chip"
      data-source="extension"
      className="fixed top-14 right-3 z-40 flex items-center gap-2 rounded-full border border-destructive/40 bg-background px-3 py-1 text-xs font-medium text-foreground shadow-sm max-md:min-h-11"
    >
      <span className="inline-block size-2 animate-pulse rounded-full bg-destructive" aria-hidden="true" />
      <span>{t('chip.recording', { time: formatClock(safeStartedAtElapsedMs(recording.startedAt, Date.now())) })}</span>
    </Link>
  );
}
