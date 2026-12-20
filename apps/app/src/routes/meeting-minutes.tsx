// SPDX-License-Identifier: AGPL-3.0-only
// "Xem biên bản" (Meetings A4, #3162): the printable minutes of a meeting in the layout Vietnamese offices use. The browser prints it (to PDF as well); there is no document
// library. It reads what the meeting's readers may read (the recorder a draft beside the published result, a reader the published one only) and SHOWS only what the recorder
// published; until then it says "Bản nháp". The facts come from the meeting row and code (see lib/minutes.ts); Ludy signs nothing, so the signature block is blank.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { MEETING_PLACE_MAX, type MeetingLanguage, type MeetingSummaryTemplate, type MinutesVersion, type TranslationTarget } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { MinutesDocxButton } from '../components/meeting-minutes-docx.tsx';
import { MeetingQuickShareTrigger, minutesCopyItems } from '../components/meeting-quick-share.tsx';
import { canCreateMeetingMinutesEnvelope, MeetingMinutesSignHandoff } from '../components/meeting-minutes-sign-handoff.tsx';
import { memberLabel } from '../components/meeting-results.tsx';
import { ErrorText, FieldError, ListSkeleton, fieldControl, fieldHintId } from '../components/ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { applyMinutesVersion, buildMinutes, type MinutesModel } from '../lib/minutes.ts';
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

export type MinutesDisplayMode = FormalMinutesDisplayMode;

export function MinutesSheet({
  model,
  company,
  title,
  place,
  template,
  translatedVersion,
  displayMode = 'original',
}: {
  model: MinutesModel;
  company: string;
  title: string;
  place: string;
  template: MeetingSummaryTemplate;
  translatedVersion?: MinutesVersion | null | undefined;
  displayMode?: MinutesDisplayMode | undefined;
}) {
  const t = useTranslations('meetings');
  const mode: MinutesDisplayMode = translatedVersion ? displayMode : 'original';
  const translated = translatedVersion ? applyMinutesVersion(model, translatedVersion) : null;
  const m = mode === 'translated' && translated ? translated : model;
  const translatedLang = translatedVersion ? langTag(translatedVersion.language) : undefined;
  const sheetLang = mode === 'translated' ? translatedLang : undefined;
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
          <dd className="min-w-0 [overflow-wrap:anywhere]" data-testid="minutes-place">{place.trim() === '' ? DOTS : place.trim()}</dd>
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

/** Shapes the `meetings.meeting.set_place` call with trimmed empty-to-null conversion and loaded stamp (#6054). */
export function placeSaveInput(meetingId: string, value: string, basedOn: string) {
  return { meetingId, place: value.trim() === '' ? null : value, basedOn };
}

export function MeetingMinutesPage() {
  const t = useTranslations('meetings');
  const tt = useTranslations('meetings.translationTargets');
  const { slug, id } = useParams({ strict: false }) as { slug: string; id: string };
  // What the person typed since the page opened plus the meeting updatedAt it loaded from (#5013, #6054).
  const [typed, setTyped] = useState<PlaceDraft | null>(null);
  const [reloadingPlace, setReloadingPlace] = useState(false);
  const [viewMode, setViewMode] = useState<MinutesDisplayMode>('original');
  const [viewLang, setViewLang] = useState<TranslationTarget | null>(null);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const placeRef = useRef<HTMLInputElement>(null);
  const copyMountedRef = useRef(true);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copySeqRef = useRef(0);

  const resetCopyState = () => {
    copySeqRef.current += 1;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopyState('idle');
  };

  useEffect(() => {
    copyMountedRef.current = true;
    return () => {
      copyMountedRef.current = false;
      copySeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    setTyped(null);
    setViewMode('original');
    setViewLang(null);
    copySeqRef.current += 1;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopyState('idle');
  }, [id]);
  // Paper gets the light theme while printing, whatever the screen uses.
  usePrintInLight();
  // Outside the shell nothing else names the tab (WCAG 2.4.2, DESIGN.md section 7).
  useScreenTitle(t('minutes.pageTitle'));
  const meeting = useQuery(orpc.meetings.get.queryOptions({ input: { meetingId: id } }));
  // The recorder saves the place on the meeting; it is then in the meeting's own read, for the recorder and the readers.
  const savePlace = useMutation({
    mutationFn: (value: PlaceDraft) => orpc.meetings.setPlace.call(placeSaveInput(id, value.text, value.basedOn)),
    onSuccess: async (_saved, vars) => {
      const refetched = await meeting.refetch();
      const freshStamp = refetched.data?.updatedAt;
      if (!refetched.isError) {
        setTyped((cur) => {
          if (!cur) return null;
          if (cur.text === vars.text && cur.basedOn === vars.basedOn) return null;
          return freshStamp ? { text: cur.text, basedOn: freshStamp } : cur;
        });
      }
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.key() });
    },
  });
  const results = useQuery({ ...orpc.meetings.results.get.queryOptions({ input: { meetingId: id } }), ...READ_ONCE });
  const hasPublishedResults = Boolean(results.data && (results.data.published !== null || results.data.items.some((i) => i.stage === 'published')));
  const versions = useQuery({
    ...orpc.meetings.minutesVersion.get.queryOptions({ input: { meetingId: id } }),
    ...READ_ONCE,
    enabled: hasPublishedResults,
  });
  const org = useQuery(orpc.org.get.queryOptions());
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
  const members = org.data.members;
  const savedPlace = meeting.data.place ?? '';
  const place = typed ? typed.text : savedPlace;
  // The limit is counted in code points, as the server and the database count it (#5043): an emoji is one, so the field's maxLength is only the loose UTF-16 bound the schemas use (two units a character at most).
  const placeTooLong = [...place.trim()].length > MEETING_PLACE_MAX;
  const placeStale = (savePlace.error as { code?: string } | null)?.code === 'PLACE_STALE';
  const placeError = savePlace.error ? errorMessage(savePlace.error) : placeTooLong ? t('minutes.placeTooLong', { max: String(MEETING_PLACE_MAX) }) : null;
  const model = buildMinutes(meeting.data, results.data, (userId) => memberLabel(members, userId, t('results.unknownMember')));
  const originalLanguage: MeetingLanguage =
    versions.data?.from ?? ((meeting.data as { language?: MeetingLanguage }).language === 'en' ? 'en' : 'vi');
  const publishedVersions = versions.data?.versions ?? [];
  const availableDocxLanguages = publishedVersions
    .map((v) => v.language)
    .filter((lang): lang is MeetingLanguage => (lang === 'vi' || lang === 'en') && lang !== originalLanguage);
  const versionNames: Record<TranslationTarget, string> = { en: tt('names.en'), vi: tt('names.vi'), zh: tt('names.zh'), ja: tt('names.ja'), ko: tt('names.ko') };
  const activeVersion = (viewLang ? publishedVersions.find((v) => v.language === viewLang) : null) ?? publishedVersions[0] ?? null;
  const effectiveViewMode: MinutesDisplayMode = activeVersion ? viewMode : 'original';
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
        place,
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
  const handleCopyMinutes = () => {
    if (minutesCopyText === '') return;
    const seq = ++copySeqRef.current;
    void copyPlainText(minutesCopyText, typeof navigator === 'undefined' ? undefined : navigator.clipboard).then((ok) => {
      if (!copyMountedRef.current || copySeqRef.current !== seq) return;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      setCopyState(ok ? 'copied' : 'failed');
      if (ok) {
        copyTimerRef.current = setTimeout(() => {
          if (!copyMountedRef.current || copySeqRef.current !== seq) return;
          setCopyState('idle');
          copyTimerRef.current = null;
        }, 2500);
      }
    });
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
              maxLength={MEETING_PLACE_MAX * 2}
              disabled={reloadingPlace}
              onChange={(e) => {
                setTyped((cur) => editPlace(cur, e.target.value, meeting.data.updatedAt));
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
                className="whitespace-normal h-auto min-h-8 py-1.5 max-w-full text-left"
                loading={reloadingPlace}
                disabled={reloadingPlace}
                onClick={async () => {
                  setReloadingPlace(true);
                  let refetchedOk = false;
                  try {
                    const res = await meeting.refetch();
                    if (!res.isError) {
                      refetchedOk = true;
                      setTyped(null);
                      savePlace.reset();
                      resetCopyState();
                    }
                  } finally {
                    setReloadingPlace(false);
                  }
                  if (refetchedOk) requestAnimationFrame(() => placeRef.current?.focus());
                }}
              >
                {t('minutes.placeReloadLatest')}
              </Button>
            )}
          </div>
          {meeting.data.isRecorder && place.trim() !== savedPlace && (
            <Button type="button" variant="outline" loading={savePlace.isPending} disabled={placeTooLong || reloadingPlace} onClick={() => savePlace.mutate({ text: place, basedOn: typed ? typed.basedOn : meeting.data.updatedAt })}>
              {t('minutes.placeSave')}
            </Button>
          )}
          <Button type="button" className={PHONE_TARGET} onClick={() => window.print()}>{t('minutes.print')}</Button>
          {canCopy && (
            <Button
              type="button"
              variant="outline"
              className={PHONE_TARGET}
              disabled={minutesCopyText === ''}
              onClick={handleCopyMinutes}
              data-testid="minutes-copy-btn"
            >
              {copyState === 'copied' ? t('minutes.copied') : t('minutes.copy')}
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
              place={place}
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
                place,
                orgMembers: members,
              }}
              canEdit={canCreateMeetingMinutesEnvelope(org.data.role, meeting.data.isRecorder)}
            />
          )}
        </div>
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
                {versionNames[v.language]}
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
          {copyState === 'copied' ? t('minutes.copied') : copyState === 'failed' ? t('minutes.copyFailed') : ''}
        </p>
        <p className="text-xs text-muted-foreground">{t('minutes.printHint')}</p>
      </div>
      <MinutesSheet
        model={model}
        company={org.data.name}
        title={meeting.data.title}
        place={place}
        template={meeting.data.summaryTemplate}
        translatedVersion={activeVersion}
        displayMode={effectiveViewMode}
      />
    </div>,
  );
}
