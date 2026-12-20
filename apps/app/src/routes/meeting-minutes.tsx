// SPDX-License-Identifier: AGPL-3.0-only
// "Xem biên bản" (Meetings A4, #3162): the printable minutes of a meeting in the layout Vietnamese offices use. The browser prints it (to PDF as well); there is no document
// library. It reads what the meeting's readers may read (the recorder a draft beside the published result, a reader the published one only) and SHOWS only what the recorder
// published; until then it says "Bản nháp". The facts come from the meeting row and code (see lib/minutes.ts); Ludy signs nothing, so the signature block is blank.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  INVISIBLE_PATTERN,
  MEETING_PLACE_MAX,
  type MeetingLanguage,
  type MeetingSummaryTemplate,
  type MinutesVersion,
  type TranslationTarget,
} from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { MinutesDocxButton } from '../components/meeting-minutes-docx.tsx';
import { MeetingMinutesPdfExport } from '../components/meeting-minutes-pdf-export.tsx';
import { MeetingQuickShareTrigger, minutesCopyItems } from '../components/meeting-quick-share.tsx';
import { canCreateMeetingMinutesEnvelope, MeetingMinutesSignHandoff } from '../components/meeting-minutes-sign-handoff.tsx';
import { memberLabel } from '../components/meeting-results.tsx';
import { ErrorText, FieldError, ListSkeleton, fieldControl, fieldHintId } from '../components/ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { applyMinutesVersion, buildMinutes, type MinutesModel } from '../lib/minutes.ts';
import {
  MEETING_MINUTES_PRINT_COPY,
  buildMeetingMinutesHighlightsIndex,
  hasOnlyDraftTranscriptSegments,
  safeDisplayName,
  type MeetingMinutesHighlightItem,
  type PrintLocale,
} from '../lib/meeting-minutes-print.ts';
import {
  canCopyFormalMinutes,
  formatFormalMinutesPlainText,
  type FormalMinutesDisplayMode,
} from '../lib/meeting-minutes-workbench.ts';
import { copyPlainText } from '../lib/open-actions-filters.ts';
import { usePrintInLight } from '../lib/print.ts';
import { useScreenTitle } from '../lib/screen-title.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { langTag } from '../lib/translation-targets.ts';

// Reading the results is a sensitive read that leaves an audit row: no refetch on focus or remount.
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;
const DOTS = '………………………………';
const PLACE_UNSAFE_RE = new RegExp(`(?:[\\p{Cc}\\p{Cf}\\u2028\\u2029]|${INVISIBLE_PATTERN})+`, 'gu');
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

/** Strips lone UTF-16 surrogates, C0/C1 control and bidi/invisible format characters, normalizes Vietnamese text to NFC, and trims. */
export function sanitizePlace(value: string): string {
  if (typeof value !== 'string' || value === '') return '';
  let withoutLoneSurrogates = '';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0xd800 && code <= 0xdfff) continue;
    withoutLoneSurrogates += ch;
  }
  return withoutLoneSurrogates.replace(PLACE_UNSAFE_RE, '').normalize('NFC').trim();
}

export type MinutesDisplayMode = FormalMinutesDisplayMode;

export function MinutesSheet({
  model,
  company,
  title,
  place,
  template,
  translatedVersion,
  displayMode = 'original',
  highlightsIndex,
}: {
  model: MinutesModel;
  company: string;
  title: string;
  place: string;
  template: MeetingSummaryTemplate;
  translatedVersion?: MinutesVersion | null | undefined;
  displayMode?: MinutesDisplayMode | undefined;
  highlightsIndex?: readonly MeetingMinutesHighlightItem[] | undefined;
}) {
  const t = useTranslations('meetings');
  const printLocale: PrintLocale = useLocale() === 'en' ? 'en' : 'vi';
  const printCopy = MEETING_MINUTES_PRINT_COPY[printLocale];
  const mode: MinutesDisplayMode = translatedVersion ? displayMode : 'original';
  const translated = translatedVersion ? applyMinutesVersion(model, translatedVersion) : null;
  const m = mode === 'translated' && translated ? translated : model;
  const translatedLang = translatedVersion ? langTag(translatedVersion.language) : undefined;
  const sheetLang = mode === 'translated' ? translatedLang : undefined;
  const cleanPlace = sanitizePlace(place);
  const clock = m.to
    ? t('minutes.timeRange', { from: m.from.time, to: m.to.time, day: m.from.day, month: m.from.month, year: m.from.year })
    : t('minutes.timeStart', { from: m.from.time, day: m.from.day, month: m.from.month, year: m.from.year });
  return (
    <article
      className="minutes-sheet mx-auto max-w-[210mm] space-y-4 bg-card p-4 text-[13px] sm:p-8 leading-relaxed text-card-foreground shadow-sm print:p-0 print:shadow-none"
      lang={sheetLang}
      data-minutes-mode={mode}
      data-testid="minutes-sheet"
    >
      <header className="space-y-3">
        {/* Capitals kept: the company name on the head of a printed minutes sheet, as Vietnamese practice sets it (#6147). */}
        <p className="text-sm font-semibold uppercase">{company}</p>
        <div className="text-center">
          <h1 className="text-xl font-bold tracking-wide">{t('minutes.heading')}</h1>
          <p className="font-medium">{t('minutes.subject', { title })}</p>
          {/* Capitals kept: the draft stamp of a printed sheet, two words (#6147). */}
          {!m.published && (
            <p className="mt-2 inline-block rounded border-2 border-foreground px-3 py-1 text-base font-bold uppercase tracking-widest" data-testid="minutes-draft">
              {t('minutes.draft')}
            </p>
          )}
        </div>
      </header>

      <dl className="space-y-1">
        <div className="flex gap-2">
          <dt className="font-semibold">{t('minutes.time')}:</dt>
          <dd>{clock}</dd>
        </div>
        <div className="flex gap-2">
          <dt className="font-semibold">{t('minutes.place')}:</dt>
          <dd className="min-w-0 [overflow-wrap:anywhere]" data-testid="minutes-place">{cleanPlace === '' ? DOTS : cleanPlace}</dd>
        </div>
        <div>
          <dt className="font-semibold">{t('minutes.attendees')}:</dt>
          <dd>
            <ul className="list-disc pl-6">
              {m.attendees.map((name, i) => (
                <li key={`${i}-${name}`}>{i === 0 ? `${name} (${t('minutes.recorder')})` : name}</li>
              ))}
            </ul>
            {m.otherAttendees && (
              <p data-testid="minutes-other-attendees">
                {t('minutes.otherAttendees')}: {DOTS}
              </p>
            )}
          </dd>
        </div>
      </dl>

      {!m.published ? (
        <p className="rounded border border-dashed border-foreground p-3" data-testid="minutes-nothing">
          {t('minutes.draftNone')}
        </p>
      ) : (
        <>
          <section className="space-y-2">
            <h2 className="font-bold">{t('minutes.content')}</h2>
            {m.sections.length === 0 && <p>{t('minutes.noContent')}</p>}
            {m.sections.map((s, i) => (
              <div key={s.key ?? 'all'} className="space-y-1">
                {s.key !== null && (
                  <h3 className="font-semibold">
                    {i + 1}. {s.title ?? t(`templates.sections.${template}.${s.key}` as never)}
                  </h3>
                )}
                <p className="whitespace-pre-wrap">{s.text}</p>
              </div>
            ))}
            {mode === 'bilingual' && translated && translated.sections.length > 0 && (
              <div className="space-y-1 border-t border-border pt-2" lang={translatedLang} data-testid="minutes-bilingual-content">
                {translated.sections.map((s, i) => (
                  <p key={`${s.key ?? 'tr'}-${i}`} className="whitespace-pre-wrap">
                    {s.text}
                  </p>
                ))}
              </div>
            )}
          </section>

          <section className="space-y-2">
            <h2 className="font-bold">{t('minutes.conclusions')}</h2>
            {m.conclusions.length === 0 ? (
              <p>{t('minutes.noConclusions')}</p>
            ) : (
              <ul className="list-disc pl-6" data-testid={mode === 'bilingual' ? 'minutes-bilingual-conclusions' : undefined}>
                {m.conclusions.map((c, i) => {
                  const translatedLine = mode === 'bilingual' ? translated?.conclusions[i] : undefined;
                  return (
                    <li key={`${i}-${c}`} className="break-inside-avoid">
                      <span>{c}</span>
                      {translatedLine && translatedLine !== c && (
                        <span className="block text-muted-foreground" lang={translatedLang}>
                          {translatedLine}
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section className="space-y-2">
            <h2 className="font-bold">{t('minutes.actions')}</h2>
            {m.actions.length === 0 ? (
              <p>{t('minutes.noActions')}</p>
            ) : (
              <Table
                className="border-collapse border border-foreground"
                container={{ tabIndex: 0, role: 'region', 'aria-label': t('minutes.actions'), className: 'focus-visible:outline-2 focus-visible:outline-ring' }}
              >
                <TableHeader>
                  <TableRow className="border-b-0 hover:bg-transparent">
                    <TableHead scope="col" className="h-auto w-10 border border-foreground px-2 py-1 text-center font-bold sm:w-12">{t('minutes.colNo')}</TableHead>
                    <TableHead scope="col" className="h-auto border border-foreground px-2 py-1 text-left font-bold">{t('minutes.colTask')}</TableHead>
                    <TableHead scope="col" className="h-auto w-28 border border-foreground px-2 py-1 text-left font-bold sm:w-40">{t('minutes.colOwner')}</TableHead>
                    <TableHead scope="col" className="h-auto w-24 border border-foreground px-2 py-1 text-left font-bold sm:w-32">{t('minutes.colDue')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {m.actions.map((a, i) => {
                    const translatedTitle = mode === 'bilingual' ? translated?.actions[i]?.title : undefined;
                    return (
                      <TableRow key={`${i}-${a.title}`} className="break-inside-avoid border-b-0 hover:bg-transparent" data-testid="minutes-action">
                        <TableCell className="border border-foreground px-2 py-1 text-center">{i + 1}</TableCell>
                        <TableCell className="border border-foreground px-2 py-1 whitespace-normal [overflow-wrap:anywhere]">
                          <span>{a.title}</span>
                          {translatedTitle && translatedTitle !== a.title && (
                            <span className="block text-muted-foreground" lang={translatedLang}>
                              {translatedTitle}
                            </span>
                          )}
                        </TableCell>
                        <TableCell className="border border-foreground px-2 py-1 whitespace-normal [overflow-wrap:anywhere]">{a.owner ?? DOTS}</TableCell>
                        <TableCell className="border border-foreground px-2 py-1 whitespace-normal [overflow-wrap:anywhere]">{a.due ?? DOTS}</TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            )}
          </section>
          {highlightsIndex && highlightsIndex.length > 0 && (
            <section className="space-y-2" data-testid="minutes-highlights-index">
              <h2 className="font-bold">{printCopy.sectionHighlights}</h2>
              <Table
                className="border-collapse border border-foreground"
                container={{ tabIndex: 0, role: 'region', 'aria-label': printCopy.sectionHighlights, className: 'focus-visible:outline-2 focus-visible:outline-ring' }}
              >
                <TableHeader>
                  <TableRow className="border-b-0 hover:bg-transparent">
                    <TableHead scope="col" className="h-auto w-28 border border-foreground px-2 py-1 text-left font-bold">{printCopy.colTime}</TableHead>
                    <TableHead scope="col" className="h-auto w-28 border border-foreground px-2 py-1 text-left font-bold">{printCopy.colSpeaker}</TableHead>
                    <TableHead scope="col" className="h-auto border border-foreground px-2 py-1 text-left font-bold">{printCopy.colExcerpt}</TableHead>
                    <TableHead scope="col" className="h-auto w-28 border border-foreground px-2 py-1 text-left font-bold">{printCopy.colMarkedBy}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {highlightsIndex.map((h) => (
                    <TableRow key={h.id} className="break-inside-avoid border-b-0 hover:bg-transparent" data-testid="minutes-highlight-row">
                      <TableCell className="border border-foreground px-2 py-1 font-mono text-xs tabular-nums">{h.timestampRange}</TableCell>
                      <TableCell className="border border-foreground px-2 py-1 whitespace-normal [overflow-wrap:anywhere]">{h.speaker}</TableCell>
                      <TableCell className="border border-foreground px-2 py-1 whitespace-normal [overflow-wrap:anywhere]">{h.excerpt}</TableCell>
                      <TableCell className="border border-foreground px-2 py-1 whitespace-normal [overflow-wrap:anywhere]">{h.markedBy}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </section>
          )}
        </>
      )}

      {/* Blank on purpose: people sign on paper or with their own e-signature tool; Ludy signs for no one. */}
      <footer className="grid grid-cols-2 gap-8 pt-6 text-center break-inside-avoid" data-testid="minutes-signatures">
        <div className="space-y-1">
          <p className="font-bold">{t('minutes.signRecorder')}</p>
          <p className="italic">{t('minutes.signHint')}</p>
          <div className="h-28" />
        </div>
        <div className="space-y-1">
          <p className="font-bold">{t('minutes.signChair')}</p>
          <p className="italic">{t('minutes.signHint')}</p>
          <div className="h-28" />
        </div>
      </footer>
    </article>
  );
}

export type PlaceDraft = { text: string; basedOn: string };

/** Pins the meeting's loaded updatedAt on first edit so background refetches never overwrite the stale check stamp (#6054). */
export function editPlace(draft: PlaceDraft | null, text: string, loadedAt: string): PlaceDraft {
  return { text, basedOn: draft ? draft.basedOn : loadedAt };
}

/** Shapes the `meetings.meeting.set_place` call with NFC sanitization, empty-to-null conversion, and loaded stamp (#6054, #10979). */
export function placeSaveInput(meetingId: string, value: string, basedOn: string) {
  const cleaned = sanitizePlace(value);
  return { meetingId, place: cleaned === '' ? null : cleaned, basedOn };
}

type SavePlaceVars = {
  meetingId: string;
  scopeKey: string;
  epoch: number;
  seq: number;
  text: string;
  basedOn: string;
};

export function MeetingMinutesPage() {
  const t = useTranslations('meetings');
  const tc = useTranslations('common');
  const tt = useTranslations('meetings.translationTargets');
  const printLocale: PrintLocale = useLocale() === 'en' ? 'en' : 'vi';
  const printCopy = MEETING_MINUTES_PRINT_COPY[printLocale];
  const { slug, id } = useParams({ strict: false }) as { slug: string; id: string };
  const scopeKey = `${slug ?? ''}\u0000${id ?? ''}`;
  // What the person typed since the page opened plus the meeting updatedAt it loaded from (#5013, #6054).
  const [typed, setTyped] = useState<PlaceDraft | null>(null);
  const [reloadingPlace, setReloadingPlace] = useState(false);
  const [viewMode, setViewMode] = useState<MinutesDisplayMode>('original');
  const [viewLang, setViewLang] = useState<TranslationTarget | null>(null);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [showSheetHighlights, setShowSheetHighlights] = useState(false);
  const placeRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  const latestScopeRef = useRef(scopeKey);
  latestScopeRef.current = scopeKey;
  const lastScopeRef = useRef(scopeKey);
  const routeEpochRef = useRef(0);
  const savingRef = useRef(false);
  const saveSeqRef = useRef(0);
  const reloadingRef = useRef(false);
  const retryingVersionsRef = useRef(false);
  const copyingRef = useRef(false);
  const focusRafRef = useRef<number | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copySeqRef = useRef(0);

  const clearCopyTimer = () => {
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  };

  const cancelFocusRaf = () => {
    if (focusRafRef.current !== null) {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(focusRafRef.current);
      }
      focusRafRef.current = null;
    }
  };

  const resetCopyState = () => {
    copySeqRef.current += 1;
    copyingRef.current = false;
    clearCopyTimer();
    setCopyState('idle');
  };

  // Paper gets the light theme while printing, whatever the screen uses.
  usePrintInLight();
  // Outside the shell nothing else names the tab (WCAG 2.4.2, DESIGN.md section 7).
  useScreenTitle(t('minutes.pageTitle'));
  const meeting = useQuery(orpc.meetings.get.queryOptions({ input: { meetingId: id } }));
  // The recorder saves the place on the meeting; it is then in the meeting's own read, for the recorder and the readers.
  const savePlace = useMutation({
    mutationFn: (vars: SavePlaceVars) => orpc.meetings.setPlace.call(placeSaveInput(vars.meetingId, vars.text, vars.basedOn)),
    onSuccess: async (_saved, vars) => {
      if (!mountedRef.current || latestScopeRef.current !== vars.scopeKey || routeEpochRef.current !== vars.epoch) {
        return;
      }
      let refetched: Awaited<ReturnType<typeof meeting.refetch>> | null = null;
      try {
        refetched = await meeting.refetch();
      } catch {
        refetched = null;
      }
      if (!mountedRef.current || latestScopeRef.current !== vars.scopeKey || routeEpochRef.current !== vars.epoch) {
        return;
      }
      const freshStamp = refetched?.data?.updatedAt;
      if (refetched && !refetched.isError) {
        setTyped((cur) => {
          if (!cur) return null;
          if (cur.text === vars.text && cur.basedOn === vars.basedOn) return null;
          return freshStamp ? { text: cur.text, basedOn: freshStamp } : cur;
        });
      }
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.get.key({ input: { meetingId: vars.meetingId } }) });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.list.key() });
    },
    onSettled: (_data, _error, vars) => {
      if (
        saveSeqRef.current === vars.seq &&
        latestScopeRef.current === vars.scopeKey &&
        routeEpochRef.current === vars.epoch
      ) {
        savingRef.current = false;
      }
    },
  });
  const savePlaceResetRef = useRef(savePlace.reset);
  savePlaceResetRef.current = savePlace.reset;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      routeEpochRef.current += 1;
      savingRef.current = false;
      reloadingRef.current = false;
      retryingVersionsRef.current = false;
      copyingRef.current = false;
      cancelFocusRaf();
      copySeqRef.current += 1;
      clearCopyTimer();
    };
  }, []);

  useIsomorphicLayoutEffect(() => {
    if (lastScopeRef.current === scopeKey) return;
    lastScopeRef.current = scopeKey;
    routeEpochRef.current += 1;
    savingRef.current = false;
    reloadingRef.current = false;
    retryingVersionsRef.current = false;
    copyingRef.current = false;
    cancelFocusRaf();
    copySeqRef.current += 1;
    clearCopyTimer();
    setTyped(null);
    setReloadingPlace(false);
    setViewMode('original');
    setViewLang(null);
    setCopyState('idle');
    setShowSheetHighlights(false);
    savePlaceResetRef.current();
  }, [slug, id, scopeKey]);

  const results = useQuery({ ...orpc.meetings.results.get.queryOptions({ input: { meetingId: id } }), ...READ_ONCE });
  const hasPublishedResults = Boolean(results.data && (results.data.published !== null || results.data.items.some((i) => i.stage === 'published')));
  const versions = useQuery({
    ...orpc.meetings.minutesVersion.get.queryOptions({ input: { meetingId: id } }),
    ...READ_ONCE,
    enabled: hasPublishedResults,
  });
  const sheetHighlights = useQuery({
    ...orpc.meetings.highlight.list.queryOptions({ input: { meetingId: id } }),
    ...READ_ONCE,
    enabled: hasPublishedResults && showSheetHighlights,
  });
  const sheetTranscript = useQuery({
    ...orpc.meetings.transcript.get.queryOptions({ input: { meetingId: id } }),
    ...READ_ONCE,
    enabled: hasPublishedResults && showSheetHighlights,
  });
  const org = useQuery(orpc.org.get.queryOptions());
  const meQuery = useQuery({
    ...orpc.me.get.queryOptions(),
    ...READ_ONCE,
    enabled: hasPublishedResults && showSheetHighlights,
  });
  const back = (
    <Link to="/$slug/meetings/$id" params={{ slug, id }} className={`text-sm text-link underline max-md:gap-1 ${PHONE_TARGET}`}>
      <span aria-hidden="true">&larr;</span> {t('minutes.back')}
    </Link>
  );
  // Outside the org's frame: the page lays out its own margins, and the toolbar leaves the paper. It is its own <main>, the one landmark of a page the shell does not wrap.
  const frame = (body: ReactNode) => <main className="min-h-screen bg-background px-4 py-6 text-foreground print:p-0">{body}</main>;
  if (meeting.isPending || results.isPending || org.isPending) return frame(<ListSkeleton />);
  const failure = meeting.error ?? results.error ?? org.error;
  if (failure || !meeting.data || !results.data || !org.data) {
    return frame(
      <div className="space-y-4">
        {back}
        <ErrorText>{errorMessage(failure ?? new Error(t('detail.notFound')))}</ErrorText>
      </div>,
    );
  }
  const isStaleScopeRender = lastScopeRef.current !== scopeKey;
  const effectiveTyped = isStaleScopeRender ? null : typed;
  const effectiveReloadingPlace = isStaleScopeRender ? false : reloadingPlace;
  const effectiveViewModeState: MinutesDisplayMode = isStaleScopeRender ? 'original' : viewMode;
  const effectiveViewLang: TranslationTarget | null = isStaleScopeRender ? null : viewLang;
  const effectiveCopyState: 'idle' | 'copied' | 'failed' = isStaleScopeRender ? 'idle' : copyState;
  const effectiveShowSheetHighlights = isStaleScopeRender ? false : showSheetHighlights;
  const resolvedSheetHighlights =
    effectiveShowSheetHighlights &&
    !sheetHighlights.error &&
    sheetHighlights.data &&
    sheetHighlights.data.meetingId === id
      ? sheetHighlights.data.highlights
      : [];
  const resolvedSheetSegments =
    effectiveShowSheetHighlights &&
    !sheetTranscript.error &&
    sheetTranscript.data &&
    sheetTranscript.data.meetingId === id
      ? sheetTranscript.data.segments
      : [];
  const sheetHighlightsLoading =
    effectiveShowSheetHighlights &&
    hasPublishedResults &&
    (sheetHighlights.isPending || sheetTranscript.isPending || meQuery.isPending);
  const sheetHighlightsFailed =
    effectiveShowSheetHighlights &&
    hasPublishedResults &&
    !sheetHighlightsLoading &&
    (sheetHighlights.isError || sheetTranscript.isError);
  const sheetHighlightsDraftBlocked =
    effectiveShowSheetHighlights &&
    hasPublishedResults &&
    !sheetHighlightsLoading &&
    !sheetHighlightsFailed &&
    resolvedSheetHighlights.length > 0 &&
    hasOnlyDraftTranscriptSegments(resolvedSheetSegments);
  const sheetViewerUserId = meQuery.data?.userId ?? null;
  const sheetViewerName =
    (sheetViewerUserId
      ? safeDisplayName(org.data?.members.find((m) => m.userId === sheetViewerUserId)?.displayName)
      : null) ??
    safeDisplayName(meQuery.data?.displayName) ??
    (meeting.data?.isRecorder
      ? safeDisplayName(org.data?.members.find((m) => m.userId === meeting.data?.recorderUserId)?.displayName)
      : null);
  const sheetHighlightsIndex = effectiveShowSheetHighlights
    ? buildMeetingMinutesHighlightsIndex(resolvedSheetHighlights, resolvedSheetSegments, printLocale, sheetViewerName)
    : [];
  const handleRetrySheetHighlights = () => {
    if (sheetHighlights.isError) void sheetHighlights.refetch();
    if (sheetTranscript.isError) void sheetTranscript.refetch();
  };
  const saveMatchesScope =
    savePlace.variables !== undefined &&
    savePlace.variables.scopeKey === scopeKey &&
    savePlace.variables.epoch === routeEpochRef.current;
  const savePending = !isStaleScopeRender && savePlace.isPending && saveMatchesScope;
  const saveError = !isStaleScopeRender && saveMatchesScope ? savePlace.error : null;

  const members = org.data.members;
  const savedPlace = meeting.data.place ?? '';
  const place = effectiveTyped ? effectiveTyped.text : savedPlace;
  const normalizedPlace = sanitizePlace(place);
  const normalizedSavedPlace = sanitizePlace(savedPlace);
  const placeDirty = normalizedPlace !== normalizedSavedPlace;
  // The limit is counted in NFC code points, as the server and the database count it (#5043, #10979): an emoji or composed Vietnamese letter is one.
  const placeTooLong = [...normalizedPlace].length > MEETING_PLACE_MAX;
  const placeStale = (saveError as { code?: string } | null)?.code === 'PLACE_STALE';
  const placeError = saveError ? errorMessage(saveError) : placeTooLong ? t('minutes.placeTooLong', { max: String(MEETING_PLACE_MAX) }) : null;
  const model = buildMinutes(meeting.data, results.data, (userId) => memberLabel(members, userId, t('results.unknownMember')));
  const originalLanguage: MeetingLanguage =
    versions.data?.from ?? ((meeting.data as { language?: MeetingLanguage }).language === 'en' ? 'en' : 'vi');
  const publishedVersions = versions.data?.versions ?? [];
  const availableDocxLanguages = publishedVersions
    .map((v) => v.language)
    .filter((lang): lang is MeetingLanguage => (lang === 'vi' || lang === 'en') && lang !== originalLanguage);
  const versionNames: Record<TranslationTarget, string> = { en: tt('names.en'), vi: tt('names.vi'), zh: tt('names.zh'), ja: tt('names.ja'), ko: tt('names.ko') };
  const versionLabel = (language: string): string => {
    if (Object.hasOwn(versionNames, language)) {
      const label = versionNames[language as TranslationTarget];
      if (typeof label === 'string' && label.trim() !== '') return label;
    }
    return language;
  };
  const activeVersion = (effectiveViewLang ? publishedVersions.find((v) => v.language === effectiveViewLang) : null) ?? publishedVersions[0] ?? null;
  const effectiveViewMode: MinutesDisplayMode = activeVersion ? effectiveViewModeState : 'original';
  const canCopy = canCopyFormalMinutes({
    isRecorder: meeting.data.isRecorder,
    published: results.data.published,
    draft: results.data.draft,
    items: results.data.items,
    transcriptUnread: results.data.transcriptUnread,
  });
  const draftItems = results.data.items.filter((i) => i.stage === 'draft');
  const minutesCopyText = canCopy
    ? formatFormalMinutesPlainText({
        company: org.data.name,
        title: meeting.data.title,
        place: normalizedPlace,
        model,
        translatedVersion: activeVersion,
        displayMode: effectiveViewMode,
        locale: originalLanguage,
        sectionTitleOf: (key) => t(`templates.sections.${meeting.data.summaryTemplate}.${key}` as never),
        draftFallback: !model.published
          ? {
              summary: results.data.draft?.summary ?? null,
              decisions: results.data.draft?.decisions ?? [],
              items: minutesCopyItems(draftItems, members),
              tainted:
                Boolean(results.data.draft?.tainted) ||
                draftItems.some((i) => i.tainted) ||
                (results.data.transcriptUnread ?? 0) > 0,
            }
          : undefined,
      })
    : '';
  const handleSavePlace = () => {
    if (
      !meeting.data.isRecorder ||
      savingRef.current ||
      savePending ||
      reloadingRef.current ||
      effectiveReloadingPlace ||
      placeTooLong ||
      !placeDirty
    ) {
      return;
    }
    savingRef.current = true;
    const seq = ++saveSeqRef.current;
    const epoch = routeEpochRef.current;
    const targetScope = latestScopeRef.current;
    savePlace.mutate({
      meetingId: id,
      scopeKey: targetScope,
      epoch,
      seq,
      text: place,
      basedOn: effectiveTyped ? effectiveTyped.basedOn : meeting.data.updatedAt,
    });
  };
  const handleReloadLatestPlace = async () => {
    if (reloadingRef.current || savingRef.current) return;
    const epoch = routeEpochRef.current;
    const targetScope = latestScopeRef.current;
    reloadingRef.current = true;
    setReloadingPlace(true);
    let refetchedOk = false;
    try {
      const res = await meeting.refetch();
      if (!mountedRef.current || latestScopeRef.current !== targetScope || routeEpochRef.current !== epoch) {
        return;
      }
      if (!res.isError) {
        refetchedOk = true;
        setTyped(null);
        savePlace.reset();
        resetCopyState();
      }
    } catch {
      // Leave stale error intact so the recorder can retry reloading.
    } finally {
      if (latestScopeRef.current === targetScope && routeEpochRef.current === epoch) {
        reloadingRef.current = false;
        if (mountedRef.current) {
          setReloadingPlace(false);
        }
      }
    }
    if (
      refetchedOk &&
      mountedRef.current &&
      latestScopeRef.current === targetScope &&
      routeEpochRef.current === epoch &&
      typeof requestAnimationFrame === 'function'
    ) {
      cancelFocusRaf();
      focusRafRef.current = requestAnimationFrame(() => {
        focusRafRef.current = null;
        if (!mountedRef.current || latestScopeRef.current !== targetScope || routeEpochRef.current !== epoch) {
          return;
        }
        placeRef.current?.focus();
      });
    }
  };
  const handleRetryVersions = async () => {
    if (retryingVersionsRef.current || versions.isFetching) return;
    const epoch = routeEpochRef.current;
    const targetScope = latestScopeRef.current;
    retryingVersionsRef.current = true;
    try {
      await versions.refetch();
    } catch {
      // Query error state remains visible for another retry.
    } finally {
      if (latestScopeRef.current === targetScope && routeEpochRef.current === epoch) {
        retryingVersionsRef.current = false;
      }
    }
  };
  const handleCopyMinutes = () => {
    if (copyingRef.current || minutesCopyText === '') return;
    const seq = ++copySeqRef.current;
    const epoch = routeEpochRef.current;
    const targetScope = latestScopeRef.current;
    copyingRef.current = true;
    const runCopy = async () => {
      try {
        return await copyPlainText(minutesCopyText, typeof navigator === 'undefined' ? undefined : navigator.clipboard);
      } catch {
        return false;
      }
    };
    void runCopy().then((ok) => {
      if (copySeqRef.current === seq && routeEpochRef.current === epoch && latestScopeRef.current === targetScope) {
        copyingRef.current = false;
      }
      if (!mountedRef.current || copySeqRef.current !== seq || routeEpochRef.current !== epoch || latestScopeRef.current !== targetScope) {
        return;
      }
      clearCopyTimer();
      setCopyState(ok ? 'copied' : 'failed');
      if (ok) {
        copyTimerRef.current = setTimeout(() => {
          if (!mountedRef.current || copySeqRef.current !== seq || routeEpochRef.current !== epoch || latestScopeRef.current !== targetScope) {
            return;
          }
          setCopyState('idle');
          copyTimerRef.current = null;
        }, 2500);
      }
    });
  };
  const handlePrint = () => {
    if (typeof window !== 'undefined' && typeof window.print === 'function') {
      window.print();
    }
  };
  return frame(
    <div className="space-y-4">
      <div className="space-y-3 print:hidden">
        {back}
        <h1 className="text-lg font-semibold">{t('minutes.pageTitle')}</h1>
        <p className="text-xs text-muted-foreground">{t('minutes.screenNote')}</p>
        {model.newerDraft && model.published && <p className="text-sm font-medium">{t('minutes.draftNewer')}</p>}
        <div className="flex flex-wrap items-end gap-3">
          <div className="space-y-1">
            <Label htmlFor="minutes-place">{t('minutes.placeLabel')}</Label>
            <Input
              ref={placeRef}
              {...fieldControl('minutes-place', { hint: true, error: placeError !== null })}
              value={place}
              maxLength={MEETING_PLACE_MAX * 4}
              disabled={effectiveReloadingPlace}
              onChange={(e) => {
                setTyped((cur) => editPlace(cur, e.target.value, meeting.data.updatedAt));
                if (saveError !== null) savePlace.reset();
                resetCopyState();
              }}
              className="w-72"
            />
            <p id={fieldHintId('minutes-place')} className="text-xs text-muted-foreground">
              {t(meeting.data.isRecorder ? 'minutes.placeHintRecorder' : 'minutes.placeHint')}
            </p>
            <FieldError id="minutes-place">{placeError}</FieldError>
            {placeStale && (
              <Button
                type="button"
                variant="outline"
                className={`whitespace-normal h-auto md:min-h-8 py-1.5 max-w-full text-left ${PHONE_TARGET}`}
                loading={effectiveReloadingPlace}
                disabled={effectiveReloadingPlace}
                data-testid="minutes-place-reload"
                onClick={() => void handleReloadLatestPlace()}
              >
                {t('minutes.placeReloadLatest')}
              </Button>
            )}
          </div>
          {meeting.data.isRecorder && placeDirty && (
            <Button
              type="button"
              variant="outline"
              className={PHONE_TARGET}
              loading={savePending}
              disabled={placeTooLong || effectiveReloadingPlace || savePending}
              data-testid="minutes-place-save"
              onClick={handleSavePlace}
            >
              {t('minutes.placeSave')}
            </Button>
          )}
          <Button
            type="button"
            className={PHONE_TARGET}
            disabled={sheetHighlightsLoading}
            onClick={handlePrint}
            data-testid="minutes-print-btn"
          >
            {t('minutes.print')}
          </Button>
          <MeetingMinutesPdfExport
            key={`pdf-export-${scopeKey}`}
            meeting={meeting.data}
            results={results.data}
            orgName={org.data.name}
            members={members}
            {...(meQuery.data ? { viewerUserId: meQuery.data.userId, viewerDisplayName: meQuery.data.displayName } : {})}
            placeOverride={normalizedPlace}
            translatedVersion={activeVersion}
            displayMode={effectiveViewMode}
            sectionTitleOf={(key) => t(`templates.sections.${meeting.data.summaryTemplate}.${key}` as never)}
            {...(effectiveShowSheetHighlights &&
            !sheetHighlights.isPending &&
            !sheetHighlights.error &&
            !sheetTranscript.isPending &&
            !sheetTranscript.error &&
            sheetHighlights.data?.meetingId === id &&
            sheetTranscript.data?.meetingId === id
              ? { highlights: resolvedSheetHighlights, transcriptSegments: resolvedSheetSegments }
              : {})}
            disabled={placeTooLong}
          />
          {model.published && (
            <Button
              type="button"
              variant={effectiveShowSheetHighlights ? 'secondary' : 'outline'}
              className="min-h-11"
              aria-pressed={effectiveShowSheetHighlights}
              onClick={() => setShowSheetHighlights((prev) => !prev)}
              data-testid="minutes-highlights-toggle"
            >
              {printCopy.sheetHighlightsToggle}
            </Button>
          )}
          {model.published && sheetHighlightsLoading && (
            <span className="text-xs text-muted-foreground" role="status" data-testid="minutes-highlights-loading">
              {printCopy.loadingHighlights}
            </span>
          )}
          {model.published && sheetHighlightsFailed && (
            <div className="flex flex-wrap items-center gap-2" role="alert" data-testid="minutes-highlights-error">
              <span className="text-xs text-destructive">{printCopy.highlightsLoadFailed}</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11"
                onClick={handleRetrySheetHighlights}
                data-testid="minutes-highlights-retry"
              >
                {printCopy.retryHighlights}
              </Button>
            </div>
          )}
          {model.published && sheetHighlightsDraftBlocked && (
            <span className="text-xs text-muted-foreground" role="status" data-testid="minutes-highlights-draft-notice">
              {printCopy.highlightsDraftTranscriptNotice}
            </span>
          )}
          {model.published &&
            effectiveShowSheetHighlights &&
            !sheetHighlightsLoading &&
            !sheetHighlightsFailed &&
            !sheetHighlightsDraftBlocked &&
            sheetHighlightsIndex.length === 0 && (
              <span className="text-xs text-muted-foreground" role="status" data-testid="minutes-highlights-empty">
                {printCopy.includeHighlightsEmpty}
              </span>
            )}
          {canCopy && (
            <Button
              type="button"
              variant="outline"
              className={PHONE_TARGET}
              disabled={minutesCopyText === ''}
              onClick={handleCopyMinutes}
              data-testid="minutes-copy-btn"
            >
              {effectiveCopyState === 'copied' ? t('minutes.copied') : t('minutes.copy')}
            </Button>
          )}
          <MeetingQuickShareTrigger
            meetingId={id}
            slug={slug}
            title={meeting.data.title}
            language={originalLanguage}
            isRecorder={meeting.data.isRecorder}
            results={results.data}
            className={PHONE_TARGET}
          />
          {/* The published minutes as a Word file (#4774, #5225): built on the server from the published rows (or published second-language version) only. */}
          {model.published && (
            <MinutesDocxButton
              meetingId={id}
              orgSlug={slug}
              place={normalizedPlace}
              originalLanguage={originalLanguage}
              availableLanguages={availableDocxLanguages}
              disabled={placeTooLong}
            />
          )}
          {model.published && (
            <MeetingMinutesSignHandoff
              source={{
                meeting: {
                  id: meeting.data.id,
                  title: meeting.data.title,
                  startedAt: meeting.data.startedAt,
                  createdAt: meeting.data.createdAt,
                  endedAt: meeting.data.endedAt,
                  recorderUserId: meeting.data.recorderUserId,
                  readers: meeting.data.readers,
                  summaryTemplate: meeting.data.summaryTemplate,
                  minutesTemplate: meeting.data.minutesTemplate,
                  isRecorder: meeting.data.isRecorder,
                },
                results: results.data,
                companyName: org.data.name,
                place: normalizedPlace,
                orgMembers: members,
              }}
              canEdit={canCreateMeetingMinutesEnvelope(org.data.role, meeting.data.isRecorder)}
            />
          )}
        </div>
        {model.published && versions.error && (
          <div className="flex flex-wrap items-center gap-2" data-testid="minutes-versions-error">
            <ErrorText>{errorMessage(versions.error)}</ErrorText>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              loading={versions.isFetching}
              disabled={versions.isFetching}
              data-testid="minutes-versions-retry"
              onClick={() => void handleRetryVersions()}
            >
              {tc('retry')}
            </Button>
          </div>
        )}
        {model.published && publishedVersions.length > 0 && (
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('minutes.viewLanguageLabel')} data-testid="minutes-language-switch">
            <Button
              type="button"
              size="sm"
              className={PHONE_TARGET}
              variant={effectiveViewMode === 'original' ? 'secondary' : 'outline'}
              aria-pressed={effectiveViewMode === 'original'}
              data-testid="minutes-view-original"
              onClick={() => {
                setViewMode('original');
                resetCopyState();
              }}
            >
              {t('minutes.viewOriginal')}
            </Button>
            {publishedVersions.map((v) => (
              <Button
                key={v.language}
                type="button"
                size="sm"
                className={PHONE_TARGET}
                variant={effectiveViewMode === 'translated' && activeVersion?.language === v.language ? 'secondary' : 'outline'}
                aria-pressed={effectiveViewMode === 'translated' && activeVersion?.language === v.language}
                lang={langTag(v.language)}
                data-testid={`minutes-view-${v.language}`}
                onClick={() => {
                  setViewLang(v.language);
                  setViewMode('translated');
                  resetCopyState();
                }}
              >
                {versionLabel(v.language)}
              </Button>
            ))}
            <Button
              type="button"
              size="sm"
              className={PHONE_TARGET}
              variant={effectiveViewMode === 'bilingual' ? 'secondary' : 'outline'}
              aria-pressed={effectiveViewMode === 'bilingual'}
              data-testid="minutes-view-bilingual"
              onClick={() => {
                if (activeVersion) setViewLang(activeVersion.language);
                setViewMode('bilingual');
                resetCopyState();
              }}
            >
              {t('minutes.viewBilingual')}
            </Button>
          </div>
        )}
        <p className="text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="minutes-copy-status">
          {effectiveCopyState === 'copied' ? t('minutes.copied') : effectiveCopyState === 'failed' ? t('minutes.copyFailed') : ''}
        </p>
        <p className="text-xs text-muted-foreground">{t('minutes.printHint')}</p>
      </div>
      <MinutesSheet
        model={model}
        company={org.data.name}
        title={meeting.data.title}
        place={normalizedPlace}
        template={meeting.data.summaryTemplate}
        translatedVersion={activeVersion}
        displayMode={effectiveViewMode}
        highlightsIndex={sheetHighlightsIndex}
      />
    </div>,
  );
}
