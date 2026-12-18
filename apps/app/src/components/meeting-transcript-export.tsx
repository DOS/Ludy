// SPDX-License-Identifier: AGPL-3.0-only
// "Tải bản ghi lời về" on a meeting's transcript card (#4817): the lines the reader sees, as plain text or SRT captions. The file is built on the server under the transcript's own reader rule
// (meetings.transcript.download, a sensitive read that leaves an audit row), so a redacted value is not in it; this only asks and saves what comes back. No AI.
import { useMutation } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { TRANSCRIPT_EXPORT_FORMATS, type TranscriptExportFormat } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { saveBase64File } from '../lib/save-file.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

export function TranscriptExport({ meetingId }: { meetingId: string }) {
  const t = useTranslations('meetings.transcript.export');
  const [trackedMeetingId, setTrackedMeetingId] = useState(meetingId);
  const [failure, setFailure] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState('');
  const [pendingByMeeting, setPendingByMeeting] = useState<ReadonlyMap<string, { id: number; format: TranscriptExportFormat }>>(
    () => new Map(),
  );
  const requestSeqRef = useRef(0);
  const latestMeetingIdRef = useRef(meetingId);
  latestMeetingIdRef.current = meetingId;

  if (meetingId !== trackedMeetingId) {
    setTrackedMeetingId(meetingId);
    setFailure(null);
    setStatusMessage('');
  }

  const download = useMutation({
    mutationFn: async (format: TranscriptExportFormat) => {
      const targetMeetingId = meetingId;
      const file = await orpc.meetings.transcript.download.call({ meetingId: targetMeetingId, format });
      return { targetMeetingId, file };
    },
    onMutate: (format) => {
      const targetMeetingId = meetingId;
      const requestId = ++requestSeqRef.current;
      setPendingByMeeting((prev) => {
        const next = new Map(prev);
        next.set(targetMeetingId, { id: requestId, format });
        return next;
      });
      setFailure(null);
      setStatusMessage(t('downloading', { format: t(format) }));
      return { targetMeetingId, requestId };
    },
    onSuccess: ({ targetMeetingId, file }, format) => {
      saveBase64File(file);
      if (latestMeetingIdRef.current !== targetMeetingId) return;
      setFailure(null);
      setStatusMessage(t('downloaded', { format: t(format), filename: file.filename }));
    },
    onError: (error, _format, context) => {
      if (context?.targetMeetingId !== latestMeetingIdRef.current) return;
      setStatusMessage('');
      setFailure(errorMessage(error));
    },
    onSettled: (_data, _error, _format, context) => {
      if (!context) return;
      setPendingByMeeting((prev) => {
        if (prev.get(context.targetMeetingId)?.id !== context.requestId) return prev;
        const next = new Map(prev);
        next.delete(context.targetMeetingId);
        return next;
      });
    },
  });

  const pendingCurrent = pendingByMeeting.get(meetingId) ?? null;

  return (
    <div className="space-y-1.5" role="group" aria-label={t('label')} data-testid="transcript-export">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted-foreground">{t('label')}</span>
        {TRANSCRIPT_EXPORT_FORMATS.map((format) => (
          <Button
            key={format}
            type="button"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            loading={pendingCurrent?.format === format}
            disabled={pendingCurrent !== null}
            onClick={() => download.mutate(format)}
            data-testid={`transcript-export-${format}`}
          >
            {t(format)}
          </Button>
        ))}
      </div>
      <p className="text-xs text-muted-foreground" data-testid="transcript-export-hints">
        {t('formatHints')}
      </p>
      <p className="text-xs text-muted-foreground">{t('note')}</p>
      <p role="status" aria-live="polite" className="text-xs text-muted-foreground empty:hidden" data-testid="transcript-export-status">
        {statusMessage}
      </p>
      {failure && <ErrorText>{failure}</ErrorText>}
    </div>
  );
}
