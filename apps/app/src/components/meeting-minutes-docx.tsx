// SPDX-License-Identifier: AGPL-3.0-only
// "Tải về Word (.docx)" on the biên bản page (#4774): the published minutes as a Word file, for the office that prints, stamps or files them from Word. The file is built on the server from the PUBLISHED
// rows only and under the reader's own row security (meetings.minutes_docx.download, a sensitive read that leaves an audit row), so this button only asks and saves what comes back; it is shown when
// something is published, and the server refuses (MINUTES_NOT_PUBLISHED) otherwise. The place is the one typed on the page, not stored. No AI.
import { useMutation } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { MINUTES_DOCX_MIME, type MeetingLanguage, type MinutesDocx } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc } from '../lib/api.ts';

/** The bytes of a base64 string. ASCII whitespace (a wrapped answer) is dropped first; anything that is not base64 throws a plain Error the button shows. */
export function bytesOfBase64(base64: string): Uint8Array<ArrayBuffer> {
  if (typeof base64 !== 'string') throw new Error('The downloaded file is not readable.');
  const compact = base64.replace(/[\t\n\f\r ]+/g, '');
  let binary: string;
  try {
    binary = atob(compact);
  } catch {
    throw new Error('The downloaded file is not readable.');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// Control and format characters (bidi overrides and isolates are format characters, Cf) and lone surrogates: never part of a name a person reads.
const INVISIBLE = /[\p{Cc}\p{Cf}]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu;

/** The name the file is saved under: no invisible characters, no path separators, NFC, and a plain default when nothing is left. */
export const DEFAULT_DOCX_FILENAME = 'bien-ban-cuoc-hop.docx';
export function cleanDocxFilename(name: unknown): string {
  if (typeof name !== 'string') return DEFAULT_DOCX_FILENAME;
  const cleaned = name.replace(INVISIBLE, '').replace(/[/\\]+/g, ' ').replace(/\s+/g, ' ').trim().normalize('NFC');
  return cleaned === '' || /^\.+$/.test(cleaned) ? DEFAULT_DOCX_FILENAME : cleaned;
}

/** The place typed on the page, as sent to the server: no invisible characters, whitespace collapsed, NFC. */
export function cleanDocxPlace(place: unknown): string {
  if (typeof place !== 'string') return '';
  return place.replace(INVISIBLE, '').replace(/\s+/g, ' ').trim().normalize('NFC');
}

// Revoke timers still waiting, so a component going away can let go of them (and their addresses) at once.
const pendingRevokes = new Map<ReturnType<typeof setTimeout>, string>();
const revokeQuietly = (url: string) => {
  try {
    URL.revokeObjectURL(url);
  } catch {
    // Nothing to do: the address is gone with the page anyway.
  }
};

/** Lets go of every address still waiting for its revoke timer now. */
export function flushDocxRevokes(): void {
  for (const [timer, url] of pendingRevokes) {
    clearTimeout(timer);
    revokeQuietly(url);
  }
  pendingRevokes.clear();
}

/** Saves the answer as a file through the browser: a link to a Blob, clicked once and let go. Returns the name it was saved under. */
export function saveDocx(file: MinutesDocx): string {
  const filename = cleanDocxFilename(file.filename);
  const rawMime: unknown = file.mimeType;
  const mimeType = typeof rawMime === 'string' && rawMime !== '' ? rawMime : MINUTES_DOCX_MIME;
  const url = URL.createObjectURL(new Blob([bytesOfBase64(file.contentBase64)], { type: mimeType }));
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    try {
      link.click();
    } finally {
      link.remove();
    }
  } finally {
    // Let go of the address a moment later: some browsers have not started the save when click() returns.
    const timer = setTimeout(() => {
      pendingRevokes.delete(timer);
      revokeQuietly(url);
    }, 10_000);
    pendingRevokes.set(timer, url);
  }
  return filename;
}

type DocxMode = { kind: 'original' } | { kind: 'language'; language: MeetingLanguage } | { kind: 'bilingual' };
type DocxDownloadVars = { meetingId: string; orgSlug: string | undefined; place: string; mode: DocxMode; seq: number };
type DocxStatusState = { meetingId: string; kind: 'downloaded'; filename: string } | null;
type DocxFailureState = { meetingId: string; message: string } | null;

export function MinutesDocxButton({
  meetingId,
  orgSlug,
  place,
  originalLanguage = 'vi',
  availableLanguages = [],
  disabled = false,
}: {
  meetingId: string;
  /** The org the page is in: a change of org resets the button like a change of meeting. */
  orgSlug?: string | undefined;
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

  const errorId = useId();
  const mountedRef = useRef(true);
  const latestMeetingIdRef = useRef(meetingId);
  latestMeetingIdRef.current = meetingId;
  const latestOrgSlugRef = useRef(orgSlug);
  latestOrgSlugRef.current = orgSlug;
  const lastContextRef = useRef({ meetingId, orgSlug });
  const downloadSeqRef = useRef(0);
  // Taken synchronously on click, before React commits the pending state, so a double click sends one sensitive read.
  const downloadInFlightRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      downloadSeqRef.current += 1;
      downloadInFlightRef.current = false;
      // Pending revoke timers are left to run: revoking now could cut short a save the browser has only just started. They are tracked (flushDocxRevokes) and touch no React state.
    };
  }, []);

  const languageNames: Record<MeetingLanguage, string> = { vi: tt('names.vi'), en: tt('names.en') };
  const isKnownLanguage = (lang: unknown): lang is MeetingLanguage => typeof lang === 'string' && Object.hasOwn(languageNames, lang);
  const extraLanguages: MeetingLanguage[] = [...new Set<unknown>(Array.isArray(availableLanguages) ? availableLanguages : [])].filter(
    (lang): lang is MeetingLanguage => isKnownLanguage(lang) && lang !== originalLanguage,
  );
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
  const isCurrent = (vars: DocxDownloadVars) =>
    mountedRef.current &&
    latestMeetingIdRef.current === vars.meetingId &&
    latestOrgSlugRef.current === vars.orgSlug &&
    downloadSeqRef.current === vars.seq;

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
      setFailureState(null);
      setStatusState(null);
      setPendingDownload({ meetingId: vars.meetingId, seq: vars.seq });
    },
    onSuccess: (file, vars) => {
      if (!isCurrent(vars)) return;
      let filename: string;
      try {
        filename = saveDocx(file);
      } catch (error) {
        setStatusState(null);
        setFailureState({ meetingId: vars.meetingId, message: errorMessage(error) });
        return;
      }
      setFailureState(null);
      setStatusState({ meetingId: vars.meetingId, kind: 'downloaded', filename });
    },
    onError: (error, vars) => {
      if (!isCurrent(vars)) return;
      setStatusState(null);
      setFailureState({ meetingId: vars.meetingId, message: errorMessage(error) });
    },
    onSettled: (_data, _error, vars) => {
      if (downloadSeqRef.current === vars.seq) downloadInFlightRef.current = false;
      if (!mountedRef.current) return;
      setPendingDownload((prev) => (prev !== null && prev.seq === vars.seq ? null : prev));
    },
  });

  const downloadResetRef = useRef(download.reset);
  downloadResetRef.current = download.reset;

  useEffect(() => {
    const last = lastContextRef.current;
    if (last.meetingId !== meetingId || last.orgSlug !== orgSlug) {
      lastContextRef.current = { meetingId, orgSlug };
      downloadSeqRef.current += 1;
      downloadInFlightRef.current = false;
      setPendingDownload(null);
      setFailureState(null);
      setStatusState(null);
      setSelection(null);
      downloadResetRef.current();
    }
  }, [meetingId, orgSlug]);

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
    if (disabled || isPendingForCurrent || downloadInFlightRef.current) return;
    downloadInFlightRef.current = true;
    const seq = (downloadSeqRef.current += 1);
    download.mutate({
      meetingId,
      orgSlug,
      place: cleanDocxPlace(place),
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
              onClick={() => {
                setSelection(null);
                setStatusState(null);
                setFailureState(null);
              }}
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
                onClick={() => {
                  setSelection({ meetingId, originalLanguage, mode: { kind: 'language', language: lang } });
                  setStatusState(null);
                  setFailureState(null);
                }}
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
              onClick={() => {
                setSelection({ meetingId, originalLanguage, mode: { kind: 'bilingual' } });
                setStatusState(null);
                setFailureState(null);
              }}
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
          aria-describedby={activeFailure ? errorId : undefined}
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
      {activeFailure && <ErrorText id={errorId}>{activeFailure}</ErrorText>}
    </div>
  );
}
