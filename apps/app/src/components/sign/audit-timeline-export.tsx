// SPDX-License-Identifier: AGPL-3.0-only
// Wave 47C (Slice 156, #12732): Envelope Audit Timeline Actor Filter & Printable/CSV Export.
// 100% deterministic / AI-off: filters already-authorized audit timeline events by actor
// (All, Sender, Signer, System / CA) and exports formula-safe UTF-8 BOM CSV or a clean
// 1-page printable audit summary with timestamps, IP/channel metadata, and SHA-256 hashes.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';
import {
  AUDIT_TIMELINE_ACTOR_FILTERS,
  auditTimelineCsvFilename,
  auditTimelinePrintFilename,
  buildAuditTimelineCsv,
  buildAuditTimelinePrintHtml,
  classifyAuditEventActor,
  computeAuditActorCounts,
  extractAuditEventMetadata,
  filterAuditEventsByActor,
  type AuditActorCounts,
  type AuditTimelineActorFilter,
  type AuditTimelineActorGroup,
  type BuildAuditTimelineCsvInput,
  type BuildAuditTimelinePrintHtmlInput,
  type ExtractedAuditEventMetadata,
  type SignAuditExportEvent,
} from '../../features/sign/audit-timeline-export.ts';
import {
  formatAuditEventTimestamp,
  isExpiryExtendedAuditEvent,
  type AuditTimelineLocale,
} from '../../features/sign/audit-timeline-filter.ts';
import {
  downloadBulkRosterCsv,
  openBulkRosterPrintableSheet,
} from '../../lib/sign-bulk-roster.ts';
import { SignAuditTimelinePanel } from './SignAuditTimelinePanel.tsx';

export {
  AUDIT_TIMELINE_ACTOR_FILTERS,
  auditTimelineCsvFilename,
  auditTimelinePrintFilename,
  buildAuditTimelineCsv,
  buildAuditTimelinePrintHtml,
  classifyAuditEventActor,
  computeAuditActorCounts,
  extractAuditEventMetadata,
  filterAuditEventsByActor,
  type AuditActorCounts,
  type AuditTimelineActorFilter,
  type AuditTimelineActorGroup,
  type BuildAuditTimelineCsvInput,
  type BuildAuditTimelinePrintHtmlInput,
  type ExtractedAuditEventMetadata,
  type SignAuditExportEvent,
};

export interface AuditTimelineExportProps {
  readonly envelopeTitle: string;
  readonly envelopeStatus?: string | null | undefined;
  readonly certificateCode?: string | null | undefined;
  readonly sourceSha256?: string | null | undefined;
  readonly sealedSha256?: string | null | undefined;
  readonly events: readonly SignAuditExportEvent[];
  readonly formatTimestamp?: ((iso: string) => string) | undefined;
  readonly onCopyText?: ((text: string) => Promise<boolean>) | undefined;
  readonly onDownloadCsv?: ((filename: string, csv: string) => void) | undefined;
  readonly onPrintHtml?: ((html: string, fallbackFilename: string) => boolean) | undefined;
}

const FEEDBACK_RESET_MS = 3000;

const KNOWN_TRANSLATED_EVENT_TYPES = [
  'signer_auto_reminded',
  'reminder_schedule_updated',
  'signer_reminded',
  'send_scheduled',
  'send_schedule_cancelled',
  'scheduled_send_failed',
] as const;

type KnownTranslatedEventType = (typeof KNOWN_TRANSLATED_EVENT_TYPES)[number];

const KNOWN_TRANSLATED_EVENT_TYPE_SET: ReadonlySet<string> = new Set(KNOWN_TRANSLATED_EVENT_TYPES);

function isKnownTranslatedEventType(value: string): value is KnownTranslatedEventType {
  return KNOWN_TRANSLATED_EVENT_TYPE_SET.has(value);
}

export function AuditTimelineExport({
  envelopeTitle,
  envelopeStatus,
  certificateCode,
  sourceSha256,
  sealedSha256,
  events,
  formatTimestamp,
  onCopyText,
  onDownloadCsv = downloadBulkRosterCsv,
  onPrintHtml = openBulkRosterPrintableSheet,
}: AuditTimelineExportProps) {
  const t = useTranslations('sign');
  const rawLocale = useLocale();
  const locale: AuditTimelineLocale = rawLocale.startsWith('en') ? 'en' : 'vi';

  const [actorFilter, setActorFilter] = useState<AuditTimelineActorFilter>('all');
  const [liveMessage, setLiveMessage] = useState('');
  const lastAnnouncedRef = useRef('');
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (feedbackTimerRef.current !== null) {
        clearTimeout(feedbackTimerRef.current);
        feedbackTimerRef.current = null;
      }
    };
  }, []);

  const actorCounts = useMemo(() => computeAuditActorCounts(events), [events]);
  const actorFilteredEvents = useMemo(
    () => filterAuditEventsByActor(events, actorFilter),
    [events, actorFilter],
  );

  const resolveEventLabel = useCallback(
    (ev: SignAuditExportEvent): string => {
      if (isExpiryExtendedAuditEvent(ev)) {
        return t('evidence.events.expiryExtended');
      }
      if (isKnownTranslatedEventType(ev.eventType)) {
        return t(`evidence.events.${ev.eventType}`);
      }
      return ev.eventType;
    },
    [t],
  );

  const resolveTimestamp = useCallback(
    (iso: string): string => {
      if (formatTimestamp) return formatTimestamp(iso);
      return formatAuditEventTimestamp(iso, locale);
    },
    [formatTimestamp, locale],
  );

  const announceFeedback = useCallback((baseMessage: string) => {
    if (feedbackTimerRef.current !== null) {
      clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = null;
    }
    const nextMessage =
      baseMessage === lastAnnouncedRef.current ? `${baseMessage}\u00A0` : baseMessage;
    lastAnnouncedRef.current = nextMessage;
    setLiveMessage(nextMessage);
    feedbackTimerRef.current = setTimeout(() => {
      if (!isMountedRef.current) return;
      setLiveMessage('');
      feedbackTimerRef.current = null;
    }, FEEDBACK_RESET_MS);
  }, []);

  const handleExportCsv = () => {
    const csv = buildAuditTimelineCsv({
      events,
      locale,
      actorFilter,
      sourceSha256,
      sealedSha256,
      resolveEventLabel,
      formatTimestamp: resolveTimestamp,
    });
    const filename = auditTimelineCsvFilename(envelopeTitle, actorFilter);
    onDownloadCsv(filename, csv);
    announceFeedback(t('evidence.exportCsvDone', { count: String(actorFilteredEvents.length) }));
  };

  const handleExportPrint = () => {
    const html = buildAuditTimelinePrintHtml({
      envelopeTitle,
      envelopeStatus,
      certificateCode,
      sourceSha256,
      sealedSha256,
      events,
      actorFilter,
      locale,
      resolveEventLabel,
      formatTimestamp: resolveTimestamp,
    });
    const fallbackFilename = auditTimelinePrintFilename(envelopeTitle, actorFilter);
    const opened = onPrintHtml(html, fallbackFilename);
    announceFeedback(
      t(opened ? 'evidence.exportPrintOpened' : 'evidence.exportPrintDownloaded', {
        count: String(actorFilteredEvents.length),
      }),
    );
  };

  if (events.length === 0) {
    return null;
  }

  return (
    <div className="space-y-2.5 border-t pt-2.5" data-testid="sign-audit-timeline-export">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          role="group"
          aria-label={t('evidence.actorFilterLabel')}
          className="flex flex-wrap items-center gap-1.5"
          data-testid="sign-audit-actor-pills"
        >
          {AUDIT_TIMELINE_ACTOR_FILTERS.map((actor) => {
            const active = actorFilter === actor;
            return (
              <Button
                key={actor}
                type="button"
                size="sm"
                variant={active ? 'default' : 'outline'}
                aria-pressed={active}
                onClick={() => setActorFilter(actor)}
                className="min-h-11 shrink-0 gap-1.5 rounded-full px-3 text-xs font-medium"
                data-testid={`sign-audit-actor-pill-${actor}`}
              >
                <span>{t(`evidence.actorFilters.${actor}`)}</span>
                <span
                  className={cn(
                    'tabular-nums',
                    active ? 'text-primary-foreground/85' : 'text-muted-foreground',
                  )}
                  data-testid={`sign-audit-actor-count-${actor}`}
                >
                  {actorCounts[actor]}
                </span>
              </Button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-1.5" data-testid="sign-audit-export-actions">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11 shrink-0 gap-1.5 px-3 text-xs"
            onClick={handleExportCsv}
            data-testid="sign-audit-export-csv-btn"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="size-3.5 shrink-0"
              aria-hidden="true"
            >
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="7 10 12 15 17 10" />
              <line x1="12" x2="12" y1="15" y2="3" />
            </svg>
            <span>{t('evidence.exportCsvButton')}</span>
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11 shrink-0 gap-1.5 px-3 text-xs"
            onClick={handleExportPrint}
            data-testid="sign-audit-export-print-btn"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="size-3.5 shrink-0"
              aria-hidden="true"
            >
              <polyline points="6 9 6 2 18 2 18 9" />
              <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" />
              <rect width="12" height="8" x="6" y="14" />
            </svg>
            <span>{t('evidence.exportPrintButton')}</span>
          </Button>
        </div>
      </div>

      <div
        role="status"
        aria-live="polite"
        data-testid="sign-audit-export-status"
        className={cn(
          'text-xs text-foreground transition-opacity',
          liveMessage ? 'opacity-100' : 'sr-only opacity-0',
        )}
      >
        {liveMessage}
      </div>

      {actorFilteredEvents.length === 0 ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded border border-dashed bg-muted/30 px-2.5 py-2 text-xs text-muted-foreground"
          data-testid="sign-audit-actor-empty"
        >
          <span>{t('evidence.actorFilterEmpty')}</span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="min-h-11 px-2.5 text-xs"
            onClick={() => setActorFilter('all')}
            data-testid="sign-audit-actor-reset-btn"
          >
            {t('evidence.actorResetFilter')}
          </Button>
        </div>
      ) : (
        <SignAuditTimelinePanel
          envelopeTitle={envelopeTitle}
          envelopeStatus={envelopeStatus}
          certificateCode={certificateCode}
          sealedSha256={sealedSha256}
          events={actorFilteredEvents}
          formatTimestamp={formatTimestamp}
          onCopyText={onCopyText}
        />
      )}
    </div>
  );
}
