// SPDX-License-Identifier: AGPL-3.0-only
// 1-click "Export PDF" button + A4 Print Preview Modal for Meeting Minutes (#12392).
// Uses createPortal + usePrintInLight() for crisp A4 window.print() output, plus a CSP-safe
// standalone print-tab / HTML download fallback reusing sameOriginStylesheetHrefs.
// Works 100% with AI off or on; enforces ADR-0047 draft/taint gating and display-name-only privacy.
import { useQuery } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocale } from 'use-intl';
import type { Highlight, MeetingResults, MinutesVersion } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { orpc } from '../lib/api.ts';
import {
  MEETING_MINUTES_PRINT_COPY,
  buildMeetingMinutesPrintHtml,
  buildMeetingMinutesPrintModel,
  hasOnlyDraftTranscriptSegments,
  meetingMinutesPdfFilename,
  openPrintableMeetingMinutes,
  sameOriginStylesheetHrefs,
  type MeetingMinutesPrintMeetingInput,
  type MeetingMinutesPrintMember,
  type MeetingMinutesPrintModel,
  type PrintLocale,
  type PrintTranscriptSegmentLike,
} from '../lib/meeting-minutes-print.ts';
import type { FormalMinutesDisplayMode } from '../lib/meeting-minutes-workbench.ts';
import { usePrintInLight } from '../lib/print.ts';
import '../styles/meeting-minutes-print.css';

const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;

function PdfFileIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cn('size-4 shrink-0', className)}
    >
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <path d="M14 2v6h6" />
      <path d="M8 13h8" />
      <path d="M8 17h5" />
    </svg>
  );
}

export function MeetingMinutesA4Sheet({
  model,
  testId = 'meeting-minutes-a4-sheet',
}: {
  model: MeetingMinutesPrintModel;
  testId?: string | undefined;
}) {
  const copy = MEETING_MINUTES_PRINT_COPY[model.locale];

  return (
    <article
      className="mm-pdf-sheet"
      lang={model.sheetLang}
      aria-label={`${model.documentTitle} - ${model.meetingTitle}`}
      data-testid={testId}
    >
      <header className="mm-pdf-letterhead">
        <p className="mm-pdf-org">{model.orgName}</p>
        <div className="mm-pdf-badges">
          <span className="mm-pdf-badge" data-testid="minutes-pdf-visibility">
            {model.visibilityLabel}
          </span>
          <span
            className={model.showDraftWatermark ? 'mm-pdf-badge mm-pdf-badge-draft' : 'mm-pdf-badge'}
            data-testid="minutes-pdf-status-badge"
          >
            {model.showDraftWatermark ? copy.draftBadge : copy.publishedBadge}
          </span>
        </div>
      </header>

      <div className="mm-pdf-title-block">
        <h1 className="mm-pdf-doc-title">{model.documentTitle}</h1>
        <p className="mm-pdf-subject">
          {copy.subjectPrefix}: {model.meetingTitle}
        </p>
        {model.showDraftWatermark && (
          <p className="mm-pdf-watermark-stamp" data-testid="minutes-pdf-draft-watermark">
            {copy.draftWatermark}
          </p>
        )}
      </div>

      <dl className="mm-pdf-meta">
        <dt>{copy.metaDateTime}</dt>
        <dd>{model.dateTimeLabel}</dd>
        {model.durationLabel && (
          <>
            <dt>{copy.metaDuration}</dt>
            <dd>{model.durationLabel}</dd>
          </>
        )}
        <dt>{copy.metaPlace}</dt>
        <dd>{model.place ?? copy.dots}</dd>
        <dt>{copy.metaVisibility}</dt>
        <dd>{model.visibilityLabel}</dd>
        <dt>{copy.metaParticipants}</dt>
        <dd>
          <ul className="mm-pdf-participants" data-testid="minutes-pdf-participants">
            {model.participants.map((p, idx) => (
              <li key={`${idx}-${p.name}`}>
                {p.isRecorder ? `${p.name} (${copy.recorderRole})` : p.name}
              </li>
            ))}
          </ul>
          {model.otherAttendees && (
            <p className="mm-pdf-other-attendees">
              {copy.otherAttendeesNote}: {copy.dots}
            </p>
          )}
        </dd>
      </dl>

      {!model.canRenderBody ? (
        <div className="mm-pdf-notice" role="status" data-testid="minutes-pdf-gated-notice">
          {model.draftBlockedReason === 'tainted_or_unread'
            ? copy.taintedDraftNotice
            : copy.unpublishedBodyNotice}
        </div>
      ) : (
        <>
          <section className="mm-pdf-section" data-testid="minutes-pdf-summary">
            <h2 className="mm-pdf-section-title">{copy.sectionSummary}</h2>
            {model.sections.length === 0 ? (
              <p className="mm-pdf-paragraph">{copy.emptySummary}</p>
            ) : (
              model.sections.map((section, idx) => (
                <div key={section.key ?? `section-${idx}`} className="mm-pdf-subsection">
                  {section.title && (
                    <h3 className="mm-pdf-subsection-title">
                      {idx + 1}. {section.title}
                    </h3>
                  )}
                  <p className="mm-pdf-paragraph">{section.text}</p>
                </div>
              ))
            )}
            {model.displayMode === 'bilingual' && model.translatedSections.length > 0 && (
              <div
                className="mm-pdf-translation-box"
                {...(model.translatedLang ? { lang: model.translatedLang } : {})}
                data-testid="minutes-pdf-bilingual-summary"
              >
                <p className="mm-pdf-subsection-title">{copy.sectionTranslation}</p>
                {model.translatedSections.map((s, idx) => (
                  <p key={`${s.key ?? 'tr'}-${idx}`} className="mm-pdf-paragraph">
                    {s.text}
                  </p>
                ))}
              </div>
            )}
          </section>

          <section className="mm-pdf-section" data-testid="minutes-pdf-decisions">
            <h2 className="mm-pdf-section-title">{copy.sectionDecisions}</h2>
            {model.decisions.length === 0 ? (
              <p className="mm-pdf-paragraph">{copy.emptyDecisions}</p>
            ) : (
              <ul className="mm-pdf-decisions">
                {model.decisions.map((decision, idx) => (
                  <li key={`${idx}-${decision.text}`} className="mm-pdf-decision-item">
                    <span>{decision.text}</span>
                    {decision.translatedText && (
                      <span
                        className="mm-pdf-translation-line"
                        {...(model.translatedLang ? { lang: model.translatedLang } : {})}
                      >
                        {decision.translatedText}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="mm-pdf-section" data-testid="minutes-pdf-actions">
            <h2 className="mm-pdf-section-title">{copy.sectionActions}</h2>
            {model.actions.length === 0 ? (
              <p className="mm-pdf-paragraph">{copy.emptyActions}</p>
            ) : (
              <Table className="mm-pdf-table">
                <TableHeader>
                  <TableRow>
                    <TableHead className="mm-pdf-col-no" scope="col">
                      {copy.colNo}
                    </TableHead>
                    <TableHead scope="col">{copy.colTask}</TableHead>
                    <TableHead className="mm-pdf-col-owner" scope="col">
                      {copy.colOwner}
                    </TableHead>
                    <TableHead className="mm-pdf-col-due" scope="col">
                      {copy.colDue}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {model.actions.map((action, idx) => (
                    <TableRow key={`${idx}-${action.title}`} data-testid="minutes-pdf-action-row">
                      <TableCell className="mm-pdf-col-no">{idx + 1}</TableCell>
                      <TableCell>
                        <span>{action.title}</span>
                        {action.translatedTitle && (
                          <span
                            className="mm-pdf-translation-line"
                            {...(model.translatedLang ? { lang: model.translatedLang } : {})}
                          >
                            {action.translatedTitle}
                          </span>
                        )}
                      </TableCell>
                      <TableCell className="mm-pdf-col-owner">{action.owner ?? copy.dots}</TableCell>
                      <TableCell className="mm-pdf-col-due">{action.due ?? copy.dots}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </section>
        </>
      )}

      {model.isPublished && model.highlightsIndex.length > 0 && (
        <section className="mm-pdf-section" data-testid="minutes-pdf-highlights-index">
          <h2 className="mm-pdf-section-title">{copy.sectionHighlights}</h2>
          <Table className="mm-pdf-table">
            <TableHeader>
              <TableRow>
                <TableHead className="mm-pdf-col-time" scope="col">
                  {copy.colTime}
                </TableHead>
                <TableHead className="mm-pdf-col-speaker" scope="col">
                  {copy.colSpeaker}
                </TableHead>
                <TableHead scope="col">{copy.colExcerpt}</TableHead>
                <TableHead className="mm-pdf-col-marked" scope="col">
                  {copy.colMarkedBy}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {model.highlightsIndex.map((item) => (
                <TableRow key={item.id} className="mm-pdf-highlight-row" data-testid="minutes-pdf-highlight-row">
                  <TableCell className="mm-pdf-col-time">{item.timestampRange}</TableCell>
                  <TableCell className="mm-pdf-col-speaker">{item.speaker}</TableCell>
                  <TableCell>{item.excerpt}</TableCell>
                  <TableCell className="mm-pdf-col-marked">{item.markedBy}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </section>
      )}

      <section className="mm-pdf-signatures" data-testid="minutes-pdf-signatures" aria-label={copy.signSectionLabel}>
        <div>
          <p className="mm-pdf-sign-role">{copy.signRecorder}</p>
          <p className="mm-pdf-sign-hint">{copy.signHint}</p>
          <div className="mm-pdf-sign-space" aria-hidden="true" />
        </div>
        <div>
          <p className="mm-pdf-sign-role">{copy.signChair}</p>
          <p className="mm-pdf-sign-hint">{copy.signHint}</p>
          <div className="mm-pdf-sign-space" aria-hidden="true" />
        </div>
      </section>

      <footer className="mm-pdf-footer" data-testid="minutes-pdf-footer">
        <span>{copy.footerGenerated}</span>
        <span>{copy.footerTimezone}</span>
      </footer>
    </article>
  );
}

export interface MeetingMinutesPdfExportProps {
  readonly meeting: MeetingMinutesPrintMeetingInput;
  readonly results: MeetingResults;
  readonly orgName: string;
  readonly members: readonly MeetingMinutesPrintMember[];
  readonly placeOverride?: string | null | undefined;
  readonly translatedVersion?: MinutesVersion | null | undefined;
  readonly displayMode?: FormalMinutesDisplayMode | undefined;
  readonly sectionTitleOf?: ((key: string) => string) | undefined;
  readonly highlights?: readonly Highlight[] | undefined;
  readonly transcriptSegments?: readonly PrintTranscriptSegmentLike[] | undefined;
  readonly viewerUserId?: string | null | undefined;
  readonly viewerDisplayName?: string | null | undefined;
  readonly buttonSize?: 'default' | 'sm' | undefined;
  readonly buttonVariant?: 'default' | 'outline' | 'secondary' | undefined;
  readonly buttonClassName?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly onPrint?: (() => void) | undefined;
}

export function MeetingMinutesPdfExport({
  meeting,
  results,
  orgName,
  members,
  placeOverride,
  translatedVersion,
  displayMode = 'original',
  sectionTitleOf,
  highlights: highlightsProp,
  transcriptSegments: transcriptSegmentsProp,
  viewerUserId: viewerUserIdProp,
  viewerDisplayName: viewerDisplayNameProp,
  buttonSize = 'default',
  buttonVariant = 'outline',
  buttonClassName,
  disabled = false,
  onPrint,
}: MeetingMinutesPdfExportProps) {
  const locale: PrintLocale = useLocale() === 'en' ? 'en' : 'vi';
  const copy = MEETING_MINUTES_PRINT_COPY[locale];
  const [open, setOpen] = useState(false);
  const [includeHighlights, setIncludeHighlights] = useState(true);
  const [printing, setPrinting] = useState(false);
  const [fallbackNotice, setFallbackNotice] = useState<'opened' | 'downloaded' | null>(null);
  const highlightsToggleId = useId();
  const printTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const afterPrintRef = useRef<(() => void) | null>(null);
  const lastMeetingIdRef = useRef(meeting.id);

  usePrintInLight();

  const cleanupPrintPortal = () => {
    if (printTimerRef.current !== null) {
      clearTimeout(printTimerRef.current);
      printTimerRef.current = null;
    }
    if (afterPrintRef.current !== null && typeof window !== 'undefined') {
      window.removeEventListener('afterprint', afterPrintRef.current);
      afterPrintRef.current = null;
    }
    setPrinting(false);
  };

  useEffect(() => {
    return () => {
      if (printTimerRef.current !== null) {
        clearTimeout(printTimerRef.current);
        printTimerRef.current = null;
      }
      if (afterPrintRef.current !== null && typeof window !== 'undefined') {
        window.removeEventListener('afterprint', afterPrintRef.current);
        afterPrintRef.current = null;
      }
    };
  }, []);

  const closeModal = () => {
    setOpen(false);
    cleanupPrintPortal();
    setFallbackNotice(null);
  };

  useEffect(() => {
    if (lastMeetingIdRef.current !== meeting.id) {
      lastMeetingIdRef.current = meeting.id;
      cleanupPrintPortal();
      setOpen(false);
      setIncludeHighlights(true);
      setFallbackNotice(null);
    }
  }, [meeting.id]);

  const trimmedMeetingId = typeof meeting.id === 'string' ? meeting.id.trim() : '';
  // Gate audited transcript/highlight queries on published minutes (ADR-0047).
  const hasPublishedMinutes =
    results.published !== null || results.items.some((item) => item.stage === 'published');
  const hasViewerProp =
    (typeof viewerUserIdProp === 'string' && viewerUserIdProp.trim() !== '') ||
    (typeof viewerDisplayNameProp === 'string' && viewerDisplayNameProp.trim() !== '');
  const shouldQueryMe = open && hasPublishedMinutes && includeHighlights && !hasViewerProp;
  const shouldQueryHighlights =
    open && hasPublishedMinutes && includeHighlights && highlightsProp === undefined && trimmedMeetingId !== '';
  const shouldQueryTranscript =
    open && hasPublishedMinutes && includeHighlights && transcriptSegmentsProp === undefined && trimmedMeetingId !== '';

  const meQuery = useQuery({
    ...orpc.me.get.queryOptions(),
    ...READ_ONCE,
    enabled: shouldQueryMe,
  });

  const highlightsQuery = useQuery({
    ...orpc.meetings.highlight.list.queryOptions({ input: { meetingId: trimmedMeetingId } }),
    ...READ_ONCE,
    enabled: shouldQueryHighlights,
  });

  const transcriptQuery = useQuery({
    ...orpc.meetings.transcript.get.queryOptions({ input: { meetingId: trimmedMeetingId } }),
    ...READ_ONCE,
    enabled: shouldQueryTranscript,
  });

  const resolvedHighlights = useMemo<readonly Highlight[]>(() => {
    if (highlightsProp !== undefined) return highlightsProp;
    if (highlightsQuery.error || !highlightsQuery.data) return [];
    if (typeof highlightsQuery.data.meetingId === 'string' && highlightsQuery.data.meetingId !== trimmedMeetingId) {
      return [];
    }
    return Array.isArray(highlightsQuery.data.highlights) ? highlightsQuery.data.highlights : [];
  }, [highlightsProp, highlightsQuery.error, highlightsQuery.data, trimmedMeetingId]);

  const resolvedSegments = useMemo<readonly PrintTranscriptSegmentLike[]>(() => {
    if (transcriptSegmentsProp !== undefined) return transcriptSegmentsProp;
    if (transcriptQuery.error || !transcriptQuery.data) return [];
    if (typeof transcriptQuery.data.meetingId === 'string' && transcriptQuery.data.meetingId !== trimmedMeetingId) {
      return [];
    }
    return Array.isArray(transcriptQuery.data.segments) ? transcriptQuery.data.segments : [];
  }, [transcriptSegmentsProp, transcriptQuery.error, transcriptQuery.data, trimmedMeetingId]);

  const loadingHighlights =
    open &&
    hasPublishedMinutes &&
    includeHighlights &&
    ((shouldQueryHighlights && highlightsQuery.isPending) ||
      (shouldQueryTranscript && transcriptQuery.isPending) ||
      (shouldQueryMe && meQuery.isPending));

  const highlightsLoadFailed =
    open &&
    hasPublishedMinutes &&
    includeHighlights &&
    !loadingHighlights &&
    ((shouldQueryHighlights && highlightsQuery.isError) || (shouldQueryTranscript && transcriptQuery.isError));

  const draftTranscriptBlockingHighlights =
    open &&
    hasPublishedMinutes &&
    includeHighlights &&
    !loadingHighlights &&
    !highlightsLoadFailed &&
    resolvedHighlights.length > 0 &&
    hasOnlyDraftTranscriptSegments(resolvedSegments);

  const handleRetryHighlights = () => {
    if (shouldQueryHighlights && highlightsQuery.isError) {
      void highlightsQuery.refetch();
    }
    if (shouldQueryTranscript && transcriptQuery.isError) {
      void transcriptQuery.refetch();
    }
  };

  const resolvedViewerUserId = viewerUserIdProp ?? meQuery.data?.userId ?? null;
  const resolvedViewerDisplayName = viewerDisplayNameProp ?? meQuery.data?.displayName ?? null;

  const model = useMemo(
    () =>
      buildMeetingMinutesPrintModel({
        meeting,
        results,
        orgName,
        members,
        locale,
        placeOverride,
        translatedVersion,
        displayMode,
        sectionTitleOf,
        highlights: resolvedHighlights,
        transcriptSegments: resolvedSegments,
        includeHighlights,
        viewerUserId: resolvedViewerUserId,
        viewerDisplayName: resolvedViewerDisplayName,
      }),
    [
      meeting,
      results,
      orgName,
      members,
      locale,
      placeOverride,
      translatedVersion,
      displayMode,
      sectionTitleOf,
      resolvedHighlights,
      resolvedSegments,
      includeHighlights,
      resolvedViewerUserId,
      resolvedViewerDisplayName,
    ],
  );

  const handleTriggerPrint = () => {
    cleanupPrintPortal();
    setPrinting(true);
    printTimerRef.current = setTimeout(() => {
      printTimerRef.current = null;
      const done = () => {
        if (afterPrintRef.current !== null && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener('afterprint', afterPrintRef.current);
        }
        afterPrintRef.current = null;
        setPrinting(false);
      };
      if (onPrint) {
        try {
          onPrint();
        } finally {
          done();
        }
        return;
      }
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        afterPrintRef.current = done;
        window.addEventListener('afterprint', done, { once: true });
      }
      if (typeof window !== 'undefined' && typeof window.print === 'function') {
        try {
          window.print();
        } catch {
          done();
        }
      } else {
        done();
      }
    }, 30);
  };

  const handleOpenPrintTabFallback = () => {
    const rawHrefs =
      typeof document !== 'undefined' && typeof document.querySelectorAll === 'function'
        ? Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"][href]')).map((el) => el.href)
        : [];
    const origin = typeof window !== 'undefined' && window.location ? window.location.origin : null;
    const stylesheetHrefs = sameOriginStylesheetHrefs(rawHrefs, origin);
    const tabHtml = buildMeetingMinutesPrintHtml(model, {
      stylesheetHrefs,
      origin,
      includeInlineFallbackStyle: stylesheetHrefs.length === 0,
    });
    const downloadHtml = buildMeetingMinutesPrintHtml(model, {
      stylesheetHrefs: [],
      includeInlineFallbackStyle: true,
    });
    const filename = meetingMinutesPdfFilename(meeting, 'html');
    const opened = openPrintableMeetingMinutes(tabHtml, filename, downloadHtml);
    setFallbackNotice(opened ? 'opened' : 'downloaded');
  };

  const canPortal = typeof document !== 'undefined' && document.body !== null;

  return (
    <>
      <Button
        type="button"
        size={buttonSize}
        variant={buttonVariant}
        disabled={disabled}
        className={cn('min-h-11 gap-1.5', buttonClassName)}
        onClick={() => {
          setFallbackNotice(null);
          setOpen(true);
        }}
        data-testid="meeting-minutes-export-pdf-btn"
      >
        <PdfFileIcon />
        <span>{copy.exportPdf}</span>
      </Button>

      <Dialog
        open={open}
        onOpenChange={(nextOpen) => {
          if (nextOpen) {
            setOpen(true);
          } else {
            closeModal();
          }
        }}
      >
        <DialogContent
          closeLabel={copy.close}
          className="max-h-[92dvh] max-w-4xl overflow-y-auto sm:max-w-4xl"
          data-testid="meeting-minutes-pdf-modal"
        >
          <DialogHeader className="print:hidden">
            <DialogTitle>{copy.previewTitle}</DialogTitle>
            <DialogDescription>{copy.previewDesc}</DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/30 p-3 print:hidden">
              <div className="flex flex-col gap-1">
                {model.isPublished && (
                  <>
                    <label
                      htmlFor={highlightsToggleId}
                      className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 text-sm font-medium text-foreground"
                    >
                      <Checkbox
                        id={highlightsToggleId}
                        checked={includeHighlights}
                        onCheckedChange={(checked) => {
                          setIncludeHighlights(checked === true);
                          setFallbackNotice(null);
                        }}
                        data-testid="meeting-minutes-pdf-highlights-toggle"
                      />
                      <span>{copy.includeHighlights}</span>
                    </label>
                    {loadingHighlights && (
                      <span className="text-xs text-muted-foreground" role="status">
                        {copy.loadingHighlights}
                      </span>
                    )}
                    {highlightsLoadFailed && (
                      <div className="flex flex-wrap items-center gap-2" role="alert" data-testid="meeting-minutes-pdf-highlights-error">
                        <span className="text-xs text-destructive">{copy.highlightsLoadFailed}</span>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-11"
                          onClick={handleRetryHighlights}
                          data-testid="meeting-minutes-pdf-highlights-retry"
                        >
                          {copy.retryHighlights}
                        </Button>
                      </div>
                    )}
                    {draftTranscriptBlockingHighlights && (
                      <span
                        className="text-xs text-muted-foreground"
                        role="status"
                        data-testid="meeting-minutes-pdf-highlights-draft-notice"
                      >
                        {copy.highlightsDraftTranscriptNotice}
                      </span>
                    )}
                    {!loadingHighlights &&
                      !highlightsLoadFailed &&
                      !draftTranscriptBlockingHighlights &&
                      includeHighlights &&
                      model.highlightsIndex.length === 0 && (
                        <span className="text-xs text-muted-foreground" data-testid="meeting-minutes-pdf-highlights-empty">
                          {copy.includeHighlightsEmpty}
                        </span>
                      )}
                  </>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  disabled={loadingHighlights}
                  onClick={handleOpenPrintTabFallback}
                  data-testid="meeting-minutes-pdf-fallback-btn"
                >
                  {copy.fallbackAction}
                </Button>
                <Button
                  type="button"
                  className="min-h-11"
                  disabled={loadingHighlights}
                  onClick={handleTriggerPrint}
                  data-testid="meeting-minutes-pdf-print-btn"
                >
                  {copy.printAction}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  className="min-h-11"
                  onClick={closeModal}
                  data-testid="meeting-minutes-pdf-close-btn"
                >
                  {copy.close}
                </Button>
              </div>
            </div>

            <div className="space-y-1 text-xs text-muted-foreground print:hidden">
              <p>{copy.printHint}</p>
              <p>{copy.aiOffNote}</p>
              {model.showDraftWatermark && <p>{copy.draftGateNotice}</p>}
            </div>

            <p
              className="text-xs font-medium text-foreground empty:hidden print:hidden"
              role="status"
              aria-live="polite"
              data-testid="meeting-minutes-pdf-fallback-status"
            >
              {fallbackNotice === 'opened'
                ? copy.fallbackOpenedNotice
                : fallbackNotice === 'downloaded'
                  ? copy.fallbackDownloadedNotice
                  : ''}
            </p>

            <div className="overflow-x-auto rounded-lg bg-muted/40 p-2 sm:p-4">
              <MeetingMinutesA4Sheet model={model} testId="meeting-minutes-a4-preview" />
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {printing &&
        canPortal &&
        createPortal(
          <div className="mm-pdf-print-portal" data-testid="meeting-minutes-pdf-portal">
            <MeetingMinutesA4Sheet model={model} testId="meeting-minutes-a4-portal-sheet" />
          </div>,
          document.body,
        )}
    </>
  );
}
