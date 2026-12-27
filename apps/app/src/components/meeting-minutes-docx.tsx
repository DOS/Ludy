// SPDX-License-Identifier: AGPL-3.0-only
// "Tải về Word (.docx)" on the biên bản page (#4774): the published minutes as a Word file, for the office that prints, stamps or files them from Word. The file is built on the server from the PUBLISHED
// rows only and under the reader's own row security (meetings.minutes_docx.download, a sensitive read that leaves an audit row), so this button only asks and saves what comes back; it is shown when
// something is published, and the server refuses (MINUTES_NOT_PUBLISHED) otherwise. The place is the one typed on the page, not stored. No AI.
import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  INVISIBLE_PATTERN,
  MEETING_LANGUAGES,
  MINUTES_DOCX_MIME,
  type MeetingLanguage,
  type MinutesDocx,
} from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';

const ASCII_WHITESPACE_RE = /[\t\n\f\r ]+/g;
const LINE_OR_TAB_WHITESPACE_RE = /[\t\n\f\r\u2028\u2029]+/g;
const COLLAPSE_WHITESPACE_RE = /\s+/g;
const CANONICAL_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const UNSAFE_TEXT_RE = new RegExp(`(?:[\\p{Cc}\\p{Cf}\\u2028\\u2029]|${INVISIBLE_PATTERN})+`, 'gu');
const PATH_SEPARATOR_RE = /[/\\]+/g;
const LEADING_DOTS_AND_SPACE_RE = /^[.\s]+/;
const DEFAULT_DOCX_FILENAME = 'bien-ban.docx';
const DOCX_REVOKE_DELAY_MS = 10_000;
const DOCX_ALLOWED_MIME: ReadonlySet<string> = new Set([MINUTES_DOCX_MIME]);
const MEETING_LANGUAGE_SET: ReadonlySet<string> = new Set(MEETING_LANGUAGES);

const pendingRevokeTimers = new Map<string, ReturnType<typeof setTimeout>>();

interface OrgSnapshot {
  propOrgSlug: string;
  orgSlug: string;
  cachedOrgSlug: string;
  orgId: string;
  cacheEpoch: number;
}

function normalizeOrgSlug(slug: unknown): string {
  return typeof slug === 'string' ? slug.trim() : '';
}

function readActiveOrgSlug(): string {
  return normalizeOrgSlug(getCurrentOrg());
}

function readCachedOrgIdentity(queryClient: QueryClient): { orgId: string; slug: string } {
  if (typeof queryClient.getQueryData !== 'function') return { orgId: '', slug: '' };
  try {
    const queryKey = orpc.org.get.queryOptions().queryKey;
    const data = queryClient.getQueryData<{ orgId?: unknown; slug?: unknown }>(queryKey);
    return {
      orgId: typeof data?.orgId === 'string' ? data.orgId.trim() : '',
      slug: typeof data?.slug === 'string' ? data.slug.trim() : '',
    };
  } catch {
    return { orgId: '', slug: '' };
  }
}

function captureOrgSnapshot(queryClient: QueryClient, propOrgSlug?: string | undefined): OrgSnapshot {
  const cached = readCachedOrgIdentity(queryClient);
  return {
    propOrgSlug: normalizeOrgSlug(propOrgSlug),
    orgSlug: readActiveOrgSlug(),
    cachedOrgSlug: cached.slug,
    orgId: cached.orgId,
    cacheEpoch: getCacheEpoch(queryClient),
  };
}

function didOrgIdentityChange(prev: OrgSnapshot, next: OrgSnapshot): boolean {
  if (prev.cacheEpoch !== next.cacheEpoch) return true;
  if (prev.propOrgSlug !== next.propOrgSlug) return true;
  if (prev.orgSlug !== next.orgSlug) return true;
  if (prev.orgId !== '' && next.orgId !== prev.orgId) return true;
  if (prev.cachedOrgSlug !== '' && next.cachedOrgSlug !== prev.cachedOrgSlug) return true;
  if (
    prev.propOrgSlug === '' &&
    prev.orgSlug === '' &&
    prev.orgId === '' &&
    prev.cachedOrgSlug === '' &&
    (next.orgId !== '' || next.cachedOrgSlug !== '')
  ) {
    return true;
  }
  return false;
}

function isSameOrgSnapshot(queryClient: QueryClient, origin: OrgSnapshot, propOrgSlug?: string | undefined): boolean {
  return !didOrgIdentityChange(origin, captureOrgSnapshot(queryClient, propOrgSlug));
}

function isKnownMeetingLanguage(value: unknown): value is MeetingLanguage {
  return typeof value === 'string' && MEETING_LANGUAGE_SET.has(value);
}

function stripLoneSurrogates(raw: string): string {
  let out = '';
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0xd800 && code <= 0xdfff) continue;
    out += ch;
  }
  return out;
}

function sanitizeDocxText(raw: unknown): string {
  if (typeof raw !== 'string' || raw === '') return '';
  return stripLoneSurrogates(raw).replace(UNSAFE_TEXT_RE, '').normalize('NFC').trim();
}

function sanitizeDocxPlace(raw: unknown): string {
  if (typeof raw !== 'string' || raw === '') return '';
  return stripLoneSurrogates(raw)
    .replace(LINE_OR_TAB_WHITESPACE_RE, ' ')
    .replace(UNSAFE_TEXT_RE, '')
    .replace(COLLAPSE_WHITESPACE_RE, ' ')
    .normalize('NFC')
    .trim();
}

function sanitizeDocxFilename(raw: unknown): string {
  const cleaned = sanitizeDocxText(raw).replace(PATH_SEPARATOR_RE, '').replace(LEADING_DOTS_AND_SPACE_RE, '').trim();
  return cleaned === '' ? DEFAULT_DOCX_FILENAME : cleaned;
}

function safeRevokeObjectUrl(url: string): void {
  try {
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(url);
    }
  } catch {
    // Ignore revoke failures after teardown or environment cleanup.
  }
}

/** The bytes of a canonical base64 string (ignoring ASCII whitespace). */
export function bytesOfBase64(base64: string): Uint8Array<ArrayBuffer> {
  if (typeof base64 !== 'string') {
    throw new TypeError('Invalid base64 payload');
  }
  const normalized = base64.replace(ASCII_WHITESPACE_RE, '');
  if (normalized === '') {
    return new Uint8Array(0);
  }
  if (normalized.length % 4 !== 0 || !CANONICAL_BASE64_RE.test(normalized)) {
    throw new Error('Malformed base64 payload');
  }
  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function saveDocxTracked(file: MinutesDocx, onRevokeSettled?: (cleanup: () => void) => void): () => void {
  if (!file || typeof file !== 'object') {
    throw new TypeError('Invalid DOCX payload');
  }
  if (typeof file.contentBase64 !== 'string') {
    throw new TypeError('Invalid DOCX base64 payload');
  }
  const bytes = bytesOfBase64(file.contentBase64);
  if (bytes.length === 0) {
    throw new Error('Empty DOCX payload');
  }
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    throw new Error('Object URL creation is unavailable');
  }
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    throw new Error('Document download surface is unavailable');
  }

  const mimeType = typeof file.mimeType === 'string' && DOCX_ALLOWED_MIME.has(file.mimeType) ? file.mimeType : MINUTES_DOCX_MIME;
  const filename = sanitizeDocxFilename(file.filename);
  const url = URL.createObjectURL(new Blob([bytes], { type: mimeType }));

  let clickSucceeded = false;
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    if (link.style) {
      link.style.display = 'none';
    }
    let appended = false;
    if (document.body && typeof document.body.appendChild === 'function') {
      document.body.appendChild(link);
      appended = true;
    }
    try {
      link.click();
      clickSucceeded = true;
    } finally {
      try {
        if (typeof link.remove === 'function') {
          link.remove();
        } else if (appended && document.body && typeof document.body.removeChild === 'function') {
          document.body.removeChild(link);
        }
      } catch {
        // Ignore DOM detachment failures so click errors are never masked and URL revocation still schedules.
      }
    }
  } catch (error) {
    if (!clickSucceeded) {
      safeRevokeObjectUrl(url);
    }
    throw error;
  }

  const existingTimer = pendingRevokeTimers.get(url);
  if (existingTimer !== undefined) {
    clearTimeout(existingTimer);
    pendingRevokeTimers.delete(url);
  }

  let revoked = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const cleanup = () => {
    if (revoked) return;
    revoked = true;
    if (timer !== null) {
      clearTimeout(timer);
      if (pendingRevokeTimers.get(url) === timer) {
        pendingRevokeTimers.delete(url);
      }
      timer = null;
    }
    onRevokeSettled?.(cleanup);
    safeRevokeObjectUrl(url);
  };

  // Let go of the address a moment later: some browsers have not started the save when click() returns.
  timer = setTimeout(() => {
    if (timer !== null && pendingRevokeTimers.get(url) === timer) {
      pendingRevokeTimers.delete(url);
    }
    timer = null;
    if (revoked) return;
    revoked = true;
    onRevokeSettled?.(cleanup);
    safeRevokeObjectUrl(url);
  }, DOCX_REVOKE_DELAY_MS);
  pendingRevokeTimers.set(url, timer);
  return cleanup;
}

/** Saves the answer as a file through the browser: a link to a Blob, clicked once and let go. */
export function saveDocx(file: MinutesDocx): void {
  saveDocxTracked(file);
}

type DocxMode = { kind: 'original' } | { kind: 'language'; language: MeetingLanguage } | { kind: 'bilingual' };
type DocxDownloadVars = { meetingId: string; place: string; mode: DocxMode; seq: number; org: OrgSnapshot };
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
  /** Optional route org slug: a change resets the button and fences late callbacks even before global org state settles. */
  orgSlug?: string | undefined;
  place: string;
  originalLanguage?: MeetingLanguage | undefined;
  availableLanguages?: readonly MeetingLanguage[] | undefined;
  disabled?: boolean | undefined;
}) {
  const t = useTranslations('meetings.minutes');
  const tt = useTranslations('meetings.translationTargets');
  const queryClient = useQueryClient();
  const errorId = useId();
  const normalizedMeetingId = typeof meetingId === 'string' ? meetingId.trim() : '';
  const normalizedPropOrgSlug = normalizeOrgSlug(orgSlug);
  const currentOrg = captureOrgSnapshot(queryClient, normalizedPropOrgSlug);

  const [failureState, setFailureState] = useState<DocxFailureState>(null);
  const [statusState, setStatusState] = useState<DocxStatusState>(null);
  const [pendingDownload, setPendingDownload] = useState<{ meetingId: string; seq: number } | null>(null);
  const [selection, setSelection] = useState<{ meetingId: string; originalLanguage: MeetingLanguage; mode: DocxMode } | null>(null);

  const mountedRef = useRef(true);
  const latestMeetingIdRef = useRef(normalizedMeetingId);
  latestMeetingIdRef.current = normalizedMeetingId;
  const latestPropOrgSlugRef = useRef(normalizedPropOrgSlug);
  latestPropOrgSlugRef.current = normalizedPropOrgSlug;
  const lastMeetingIdRef = useRef(normalizedMeetingId);
  const prevOrgRef = useRef<OrgSnapshot>(currentOrg);
  const downloadSeqRef = useRef(0);
  const inFlightSeqRef = useRef<number | null>(null);
  const inFlightOrgRef = useRef<OrgSnapshot | null>(null);
  const revokeCleanupsRef = useRef<Set<() => void>>(new Set());

  const flushPendingRevokes = useCallback(() => {
    const cleanups = Array.from(revokeCleanupsRef.current);
    revokeCleanupsRef.current.clear();
    for (const cleanup of cleanups) {
      cleanup();
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      downloadSeqRef.current += 1;
      inFlightSeqRef.current = null;
      inFlightOrgRef.current = null;
      // Do not revoke an already-started download URL early on unmount: let the 10 s timer revoke it
      // so the browser finishes starting the file save; clear only the component's local handle set.
      revokeCleanupsRef.current.clear();
    };
  }, []);

  const safeOriginalLanguage: MeetingLanguage = isKnownMeetingLanguage(originalLanguage) ? originalLanguage : 'vi';
  const extraLanguages: MeetingLanguage[] = [];
  const seenLanguages = new Set<MeetingLanguage>();
  if (Array.isArray(availableLanguages)) {
    for (const lang of availableLanguages) {
      if (!isKnownMeetingLanguage(lang) || lang === safeOriginalLanguage || seenLanguages.has(lang)) continue;
      seenLanguages.add(lang);
      extraLanguages.push(lang);
    }
  }

  const orgChangedInRender = didOrgIdentityChange(prevOrgRef.current, currentOrg);
  const effectivePendingDownload = orgChangedInRender ? null : pendingDownload;
  const effectiveFailureState = orgChangedInRender ? null : failureState;
  const effectiveStatusState = orgChangedInRender ? null : statusState;
  const effectiveSelection = orgChangedInRender ? null : selection;

  const selectedMode =
    effectiveSelection !== null &&
    effectiveSelection.meetingId === normalizedMeetingId &&
    effectiveSelection.originalLanguage === safeOriginalLanguage
      ? effectiveSelection.mode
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

  const isCurrentAttempt = (vars: DocxDownloadVars): boolean =>
    mountedRef.current &&
    latestMeetingIdRef.current === vars.meetingId &&
    downloadSeqRef.current === vars.seq &&
    isSameOrgSnapshot(queryClient, vars.org, latestPropOrgSlugRef.current);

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
      if (!isCurrentAttempt(vars)) return;
      setFailureState(null);
      setStatusState(null);
      setPendingDownload({ meetingId: vars.meetingId, seq: vars.seq });
    },
    onSuccess: (file, vars) => {
      if (!isCurrentAttempt(vars)) {
        return;
      }
      const safeFilename = sanitizeDocxFilename(file?.filename);
      try {
        const cleanup = saveDocxTracked(file, (handle) => {
          revokeCleanupsRef.current.delete(handle);
        });
        revokeCleanupsRef.current.add(cleanup);
      } catch (error) {
        setStatusState(null);
        setFailureState({ meetingId: vars.meetingId, message: errorMessage(error) });
        return;
      }
      setFailureState(null);
      setStatusState({ meetingId: vars.meetingId, kind: 'downloaded', filename: safeFilename });
    },
    onError: (error, vars) => {
      if (!isCurrentAttempt(vars)) {
        return;
      }
      setStatusState(null);
      setFailureState({ meetingId: vars.meetingId, message: errorMessage(error) });
    },
    onSettled: (_data, _error, vars) => {
      if (inFlightSeqRef.current === vars.seq) {
        inFlightSeqRef.current = null;
        inFlightOrgRef.current = null;
      }
      if (
        !mountedRef.current ||
        latestMeetingIdRef.current !== vars.meetingId ||
        !isSameOrgSnapshot(queryClient, vars.org, latestPropOrgSlugRef.current)
      ) {
        return;
      }
      setPendingDownload((prev) => (prev !== null && prev.seq === vars.seq ? null : prev));
    },
  });

  const downloadResetRef = useRef(download.reset);
  downloadResetRef.current = download.reset;

  useEffect(() => {
    const prev = prevOrgRef.current;
    const next: OrgSnapshot = {
      propOrgSlug: currentOrg.propOrgSlug,
      orgSlug: currentOrg.orgSlug,
      cachedOrgSlug: currentOrg.cachedOrgSlug,
      orgId: currentOrg.orgId,
      cacheEpoch: currentOrg.cacheEpoch,
    };
    if (didOrgIdentityChange(prev, next)) {
      prevOrgRef.current = next;
      downloadSeqRef.current += 1;
      inFlightSeqRef.current = null;
      inFlightOrgRef.current = null;
      flushPendingRevokes();
      setPendingDownload(null);
      setFailureState(null);
      setStatusState(null);
      setSelection(null);
      downloadResetRef.current();
    } else if ((prev.orgId === '' && next.orgId !== '') || (prev.cachedOrgSlug === '' && next.cachedOrgSlug !== '')) {
      prevOrgRef.current = next;
    }
  }, [
    currentOrg.propOrgSlug,
    currentOrg.orgSlug,
    currentOrg.cachedOrgSlug,
    currentOrg.orgId,
    currentOrg.cacheEpoch,
    flushPendingRevokes,
  ]);

  useEffect(() => {
    if (lastMeetingIdRef.current !== normalizedMeetingId) {
      lastMeetingIdRef.current = normalizedMeetingId;
      downloadSeqRef.current += 1;
      inFlightSeqRef.current = null;
      inFlightOrgRef.current = null;
      setPendingDownload(null);
      setFailureState(null);
      setStatusState(null);
      setSelection(null);
      downloadResetRef.current();
    }
  }, [normalizedMeetingId]);

  const isPendingForCurrent =
    effectivePendingDownload !== null &&
    effectivePendingDownload.meetingId === normalizedMeetingId &&
    effectivePendingDownload.seq === downloadSeqRef.current;
  const activeFailure = effectiveFailureState?.meetingId === normalizedMeetingId ? effectiveFailureState.message : null;
  const activeStatus = effectiveStatusState?.meetingId === normalizedMeetingId ? effectiveStatusState : null;
  const statusText = isPendingForCurrent
    ? t('docxWorkbench.downloading')
    : activeStatus !== null
      ? t('docxWorkbench.downloaded', { filename: sanitizeDocxFilename(activeStatus.filename) })
      : '';

  const triggerDownload = () => {
    if (disabled || normalizedMeetingId === '' || isPendingForCurrent) return;
    if (inFlightSeqRef.current !== null) {
      if (inFlightOrgRef.current !== null && !isSameOrgSnapshot(queryClient, inFlightOrgRef.current, latestPropOrgSlugRef.current)) {
        inFlightSeqRef.current = null;
        inFlightOrgRef.current = null;
      } else {
        return;
      }
    }
    const origin = captureOrgSnapshot(queryClient, latestPropOrgSlugRef.current);
    const seq = (downloadSeqRef.current += 1);
    inFlightSeqRef.current = seq;
    inFlightOrgRef.current = origin;
    try {
      download.mutate({
        meetingId: normalizedMeetingId,
        place: sanitizeDocxPlace(place),
        mode: activeMode,
        seq,
        org: origin,
      });
    } catch (error) {
      if (inFlightSeqRef.current === seq) {
        inFlightSeqRef.current = null;
        inFlightOrgRef.current = null;
      }
      if (
        mountedRef.current &&
        latestMeetingIdRef.current === normalizedMeetingId &&
        isSameOrgSnapshot(queryClient, origin, latestPropOrgSlugRef.current)
      ) {
        setPendingDownload((prev) => (prev !== null && prev.seq === seq ? null : prev));
        setStatusState(null);
        setFailureState({ meetingId: normalizedMeetingId, message: errorMessage(error) });
      }
    }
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
              {t('docxOriginal', { lang: languageNames[safeOriginalLanguage] })}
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
                  setSelection({ meetingId: normalizedMeetingId, originalLanguage: safeOriginalLanguage, mode: { kind: 'language', language: lang } });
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
                setSelection({ meetingId: normalizedMeetingId, originalLanguage: safeOriginalLanguage, mode: { kind: 'bilingual' } });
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
          aria-busy={isPendingForCurrent}
          aria-describedby={activeFailure ? errorId : undefined}
          disabled={disabled || normalizedMeetingId === '' || isPendingForCurrent}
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
