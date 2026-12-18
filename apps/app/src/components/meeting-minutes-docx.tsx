// SPDX-License-Identifier: AGPL-3.0-only
// "Tải về Word (.docx)" on the biên bản page (#4774): the published minutes as a Word file, for the office that prints, stamps or files them from Word. The file is built on the server from the PUBLISHED
// rows only and under the reader's own row security (meetings.minutes_docx.download, a sensitive read that leaves an audit row), so this button only asks and saves what comes back; it is shown when
// something is published, and the server refuses (MINUTES_NOT_PUBLISHED) otherwise. The place is the one typed on the page, not stored. No AI.
import { useMutation } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { MeetingLanguage, MinutesDocx } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc } from '../lib/api.ts';

const STATUS_FEEDBACK_MS = 6000;

/** The bytes of a base64 string. */
export function bytesOfBase64(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Saves the answer as a file through the browser: a link to a Blob, clicked once and let go. */
export function saveDocx(file: MinutesDocx): void {
  const url = URL.createObjectURL(new Blob([bytesOfBase64(file.contentBase64)], { type: file.mimeType }));
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = file.filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    // Let go of the address a moment later: some browsers have not started the save when click() returns.
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
}

type DocxMode = { kind: 'original' } | { kind: 'language'; language: MeetingLanguage } | { kind: 'bilingual' };
type DocxDownloadVars = { meetingId: string; place: string; mode: DocxMode; seq: number };
type DocxStatusState = { meetingId: string; kind: 'downloaded'; filename: string } | null;
type DocxFailureState = { meetingId: string; message: string } | null;

export function MinutesDocxButton({
  meetingId,
  place,
  originalLanguage = 'vi',
  availableLanguages = [],
  disabled = false,
}: {
  meetingId: string;
  place: string;
  originalLanguage?: MeetingLanguage | undefined;
  availableLanguages?: readonly MeetingLanguage[] | undefined;
  disabled?: boolean | undefined;
}) {
  const t = useTranslations('meetings.minutes');
  const tt = useTranslations('meetings.translationTargets');
  const [failureState, setFailureState] = useState<DocxFailureState>(null);
  const [statusState, setStatusState] = useState<DocxStatusState>(null);
  const [pendingDownload, setPendingDownload] = useState<{ meetingId: string; seq: number } | null>(null);
  const [selection, setSelection] = useState<{ meetingId: string; originalLanguage: MeetingLanguage; mode: DocxMode } | null>(null);

  const mountedRef = useRef(true);
  const latestMeetingIdRef = useRef(meetingId);
  latestMeetingIdRef.current = meetingId;
  const lastMeetingIdRef = useRef(meetingId);
  const downloadSeqRef = useRef(0);
  const statusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      downloadSeqRef.current += 1;
      if (statusTimerRef.current !== null) {
        clearTimeout(statusTimerRef.current);
        statusTimerRef.current = null;
      }
    };
  }, []);

  const extraLanguages = availableLanguages.filter((lang) => lang !== originalLanguage);
  const selectedMode =
    selection !== null && selection.meetingId === meetingId && selection.originalLanguage === originalLanguage
      ? selection.mode
      : null;
  const activeMode: DocxMode =
    selectedMode === null
      ? { kind: 'original' }
      : selectedMode.kind === 'bilingual'
        ? extraLanguages.length > 0
          ? { kind: 'bilingual' }
          : { kind: 'original' }
        : selectedMode.kind === 'language' && extraLanguages.includes(selectedMode.language)
          ? selectedMode
          : { kind: 'original' };
  const languageNames: Record<MeetingLanguage, string> = { vi: tt('names.vi'), en: tt('names.en') };

  const download = useMutation({
    mutationFn: (vars: DocxDownloadVars) =>
      orpc.meetings.minutesDocx.download.call({
        meetingId: vars.meetingId,
        place: vars.place,
        ...(vars.mode.kind === 'bilingual'
          ? { bilingual: true }
          : vars.mode.kind === 'language'
            ? { language: vars.mode.language }
            : {}),
      }),
    onMutate: (vars) => {
      if (statusTimerRef.current !== null) {
        clearTimeout(statusTimerRef.current);
        statusTimerRef.current = null;
      }
      setFailureState(null);
      setStatusState(null);
      setPendingDownload({ meetingId: vars.meetingId, seq: vars.seq });
    },
    onSuccess: (file, vars) => {
      if (!mountedRef.current || latestMeetingIdRef.current !== vars.meetingId || downloadSeqRef.current !== vars.seq) {
        return;
      }
      try {
        saveDocx(file);
      } catch (error) {
        setStatusState(null);
        setFailureState({ meetingId: vars.meetingId, message: errorMessage(error) });
        return;
      }
      setFailureState(null);
      setStatusState({ meetingId: vars.meetingId, kind: 'downloaded', filename: file.filename });
      if (statusTimerRef.current !== null) clearTimeout(statusTimerRef.current);
      statusTimerRef.current = setTimeout(() => {
        if (mountedRef.current && latestMeetingIdRef.current === vars.meetingId && downloadSeqRef.current === vars.seq) {
          setStatusState(null);
        }
      }, STATUS_FEEDBACK_MS);
    },
    onError: (error, vars) => {
      if (!mountedRef.current || latestMeetingIdRef.current !== vars.meetingId || downloadSeqRef.current !== vars.seq) {
        return;
      }
      setStatusState(null);
      setFailureState({ meetingId: vars.meetingId, message: errorMessage(error) });
    },
    onSettled: (_data, _error, vars) => {
      if (!mountedRef.current) return;
      setPendingDownload((prev) => (prev !== null && prev.seq === vars.seq ? null : prev));
    },
  });

  const downloadResetRef = useRef(download.reset);
  downloadResetRef.current = download.reset;

  useEffect(() => {
    if (lastMeetingIdRef.current !== meetingId) {
      lastMeetingIdRef.current = meetingId;
      downloadSeqRef.current += 1;
      if (statusTimerRef.current !== null) {
        clearTimeout(statusTimerRef.current);
        statusTimerRef.current = null;
      }
      setPendingDownload(null);
      setFailureState(null);
      setStatusState(null);
      downloadResetRef.current();
    }
  }, [meetingId]);

  const isPendingForCurrent =
    pendingDownload !== null && pendingDownload.meetingId === meetingId && pendingDownload.seq === downloadSeqRef.current;
  const activeFailure = failureState?.meetingId === meetingId ? failureState.message : null;
  const activeStatus = statusState?.meetingId === meetingId ? statusState : null;
  const statusText = isPendingForCurrent
    ? t('docxWorkbench.downloading')
    : activeStatus !== null
      ? t('docxWorkbench.downloaded', { filename: activeStatus.filename })
      : '';

  const triggerDownload = () => {
    if (disabled || isPendingForCurrent) return;
    const seq = (downloadSeqRef.current += 1);
    download.mutate({
      meetingId,
      place: place.trim(),
      mode: activeMode,
      seq,
    });
  };

  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        {extraLanguages.length > 0 && (
          <div className="flex flex-wrap items-center gap-1" role="group" aria-label={t('docxLanguageLabel')} data-testid="minutes-docx-language">
            <Button
              type="button"
              size="sm"
              className="min-h-11"
              variant={activeMode.kind === 'original' ? 'secondary' : 'outline'}
              aria-pressed={activeMode.kind === 'original'}
              disabled={isPendingForCurrent || disabled}
              onClick={() => setSelection(null)}
              data-testid="minutes-docx-lang-original"
            >
              {t('docxOriginal', { lang: languageNames[originalLanguage] })}
            </Button>
            {extraLanguages.map((lang) => (
              <Button
                key={lang}
                type="button"
                size="sm"
                className="min-h-11"
                variant={activeMode.kind === 'language' && activeMode.language === lang ? 'secondary' : 'outline'}
                aria-pressed={activeMode.kind === 'language' && activeMode.language === lang}
                lang={lang}
                disabled={isPendingForCurrent || disabled}
                onClick={() => setSelection({ meetingId, originalLanguage, mode: { kind: 'language', language: lang } })}
                data-testid={`minutes-docx-lang-${lang}`}
              >
                {languageNames[lang]}
              </Button>
            ))}
            <Button
              type="button"
              size="sm"
              className="min-h-11"
              variant={activeMode.kind === 'bilingual' ? 'secondary' : 'outline'}
              aria-pressed={activeMode.kind === 'bilingual'}
              disabled={isPendingForCurrent || disabled}
              onClick={() => setSelection({ meetingId, originalLanguage, mode: { kind: 'bilingual' } })}
              data-testid="minutes-docx-lang-bilingual"
            >
              {t('docxBilingual')}
            </Button>
          </div>
        )}
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          loading={isPendingForCurrent}
          disabled={disabled || isPendingForCurrent}
          onClick={triggerDownload}
          data-testid="minutes-docx"
        >
          {t('docx')}
        </Button>
      </div>
      <p
        role="status"
        aria-live="polite"
        className={statusText !== '' ? 'text-xs text-muted-foreground' : 'sr-only'}
        data-testid="minutes-docx-status"
      >
        {statusText}
      </p>
      {activeFailure && <ErrorText>{activeFailure}</ErrorText>}
    </div>
  );
}
