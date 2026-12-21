// SPDX-License-Identifier: AGPL-3.0-only
// The visible "Ghi âm đã dừng lúc 12:44" on a meeting whose recording ended without the recorder's click (Meetings A1, #3159):
// when it stopped (the start plus what was recorded) and why, in plain words. Nothing is shown for a recording the recorder stopped.
import { useTranslations } from 'use-intl';
import type { MeetingDetail } from '@ludy/kernel-contract';
import { isRecordingStopReason, type RecordingStopReason } from '@ludy/meeting-recorder';
import { useFormat } from '../i18n/provider.tsx';

function safeEndedTime(endedAt: unknown, formatTime: (value: string) => string): string {
  if (typeof endedAt !== 'string' || endedAt.trim().length === 0) return '';
  if (!Number.isFinite(Date.parse(endedAt))) return '';
  try {
    const formatted = formatTime(endedAt);
    return formatted && formatted !== 'Invalid Date' ? formatted : '';
  } catch {
    return '';
  }
}

export function RecordingStoppedNote({ meeting }: { meeting: Pick<MeetingDetail, 'recordingStopReason' | 'endedAt'> }) {
  const t = useTranslations('meetings');
  const f = useFormat();
  const rawReason = typeof meeting.recordingStopReason === 'string' ? meeting.recordingStopReason.trim() : '';
  if (!rawReason) return null;
  const reason: RecordingStopReason = isRecordingStopReason(rawReason) ? rawReason : 'unknown';
  const time = safeEndedTime(meeting.endedAt, (value) => f.time(value));
  return (
    <div role="status" aria-live="polite" data-testid="recording-stopped" className="rounded-lg border border-warning/50 bg-warning/10 p-3 text-sm">
      <div className="font-medium">{t('detail.stoppedAt', { time })}</div>
      <div className="text-xs text-muted-foreground">{t(`stopReason.${reason}`)}</div>
    </div>
  );
}
