// SPDX-License-Identifier: AGPL-3.0-only
// Audit timeline category filter chips and 1-click clean plain-text summary copy panel
// for eSign Envelope Detail (Wave 41B, Slice 123, #12291).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';
import {
  AUDIT_TIMELINE_CATEGORIES,
  computeAuditTimelineCounts,
  filterAuditTimeline,
  formatAuditEventTimestamp,
  formatAuditTimelineSummary,
  isExpiryExtendedAuditEvent,
  type AuditTimelineCategory,
  type AuditTimelineLocale,
  type SignAuditTimelineEvent,
} from '../../features/sign/audit-timeline-filter.ts';
import { copyTextToClipboard } from '../../lib/sign-hash.ts';

export interface SignAuditTimelinePanelProps {
  readonly envelopeTitle: string;
  readonly envelopeStatus?: string | null | undefined;
  readonly certificateCode?: string | null | undefined;
  readonly sealedSha256?: string | null | undefined;
  readonly events: readonly SignAuditTimelineEvent[];
  readonly activeCategory?: AuditTimelineCategory | undefined;
  readonly onCategoryChange?: ((category: AuditTimelineCategory) => void) | undefined;
  readonly actorFilterLabel?: string | undefined;
  readonly totalEventCount?: number | undefined;
  readonly formatTimestamp?: ((iso: string) => string) | undefined;
  readonly onCopyText?: ((text: string) => Promise<boolean>) | undefined;
}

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

const COPY_FEEDBACK_RESET_MS = 3000;

export function SignAuditTimelinePanel({
  envelopeTitle,
  envelopeStatus,
  certificateCode,
  sealedSha256,
  events,
  activeCategory: controlledCategory,
  onCategoryChange,
  actorFilterLabel,
  totalEventCount,
  formatTimestamp,
  onCopyText = copyTextToClipboard,
}: SignAuditTimelinePanelProps) {
  const t = useTranslations('sign');
  const rawLocale = useLocale();
  const locale: AuditTimelineLocale = rawLocale.startsWith('en') ? 'en' : 'vi';

  const [uncontrolledCategory, setUncontrolledCategory] = useState<AuditTimelineCategory>('all');
  const activeCategory = controlledCategory ?? uncontrolledCategory;
  const setActiveCategory = useCallback(
    (next: AuditTimelineCategory) => {
      if (controlledCategory === undefined) {
        setUncontrolledCategory(next);
      }
      onCategoryChange?.(next);
    },
    [controlledCategory, onCategoryChange],
  );
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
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

  const counts = useMemo(() => computeAuditTimelineCounts(events), [events]);
  const visibleEvents = useMemo(
    () => filterAuditTimeline(events, activeCategory),
    [events, activeCategory],
  );

  const resolveEventLabel = useCallback(
    (ev: SignAuditTimelineEvent): string => {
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

  const handleCopySummary = async () => {
    const summaryText = formatAuditTimelineSummary({
      envelopeTitle,
      locale,
      events,
      category: activeCategory,
      actorFilterLabel,
      totalEventCount,
      certificateCode,
      sealedSha256,
      envelopeStatus,
      resolveEventLabel,
      formatTimestamp: resolveTimestamp,
    });

    if (feedbackTimerRef.current !== null) {
      clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = null;
    }

    let ok = false;
    try {
      ok = await onCopyText(summaryText);
    } catch {
      ok = false;
    }

    if (!isMountedRef.current) return;

    const baseMessage = ok
      ? t('evidence.timelineSummaryCopied')
      : t('evidence.timelineSummaryCopyFailed');
    // Append a no-break space when repeating the same announcement so VoiceOver re-announces it.
    const nextMessage =
      baseMessage === lastAnnouncedRef.current ? `${baseMessage}\u00A0` : baseMessage;
    lastAnnouncedRef.current = nextMessage;

    setCopyStatus(ok ? 'copied' : 'failed');
    setLiveMessage(nextMessage);

    if (feedbackTimerRef.current !== null) {
      clearTimeout(feedbackTimerRef.current);
    }
    feedbackTimerRef.current = setTimeout(() => {
      if (!isMountedRef.current) return;
      setCopyStatus('idle');
      setLiveMessage('');
      feedbackTimerRef.current = null;
    }, COPY_FEEDBACK_RESET_MS);
  };

  if (events.length === 0) {
    return null;
  }

  return (
    <div className="space-y-2 border-t pt-2.5" data-testid="sign-audit-timeline-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-medium text-foreground">{t('evidence.eventsHeading')}</p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11 shrink-0 gap-1.5 px-3 text-xs"
          onClick={() => void handleCopySummary()}
          data-copied={copyStatus === 'copied' ? '' : undefined}
          data-failed={copyStatus === 'failed' ? '' : undefined}
          data-testid="sign-audit-copy-summary-btn"
        >
          {copyStatus === 'copied' ? (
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
              <path d="M20 6 9 17l-5-5" />
            </svg>
          ) : (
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
              <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
              <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
            </svg>
          )}
          <span>{t('evidence.copyTimelineSummary')}</span>
        </Button>
      </div>

      <div
        role="status"
        aria-live="polite"
        data-testid="sign-audit-copy-status"
        className={cn(
          'text-xs transition-opacity',
          copyStatus === 'idle' ? 'sr-only opacity-0' : 'opacity-100',
          copyStatus === 'copied' ? 'text-foreground' : '',
          copyStatus === 'failed' ? 'font-medium text-destructive' : '',
        )}
      >
        {liveMessage}
      </div>

      <div
        role="group"
        aria-label={t('evidence.timelineFilterLabel')}
        className="flex flex-wrap items-center gap-1.5"
        data-testid="sign-audit-filter-chips"
      >
        {AUDIT_TIMELINE_CATEGORIES.map((category) => {
          const active = activeCategory === category;
          return (
            <Button
              key={category}
              type="button"
              size="sm"
              variant={active ? 'default' : 'outline'}
              aria-pressed={active}
              onClick={() => setActiveCategory(category)}
              className="min-h-11 shrink-0 gap-1.5 rounded-full px-3 text-xs font-medium"
              data-testid={`sign-audit-filter-chip-${category}`}
            >
              <span>{t(`evidence.timelineCategories.${category}`)}</span>
              <span
                className={cn(
                  'tabular-nums',
                  active ? 'text-primary-foreground/85' : 'text-muted-foreground',
                )}
                data-testid={`sign-audit-filter-count-${category}`}
              >
                {counts[category]}
              </span>
            </Button>
          );
        })}
      </div>

      {visibleEvents.length === 0 ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded border border-dashed bg-muted/30 px-2.5 py-2 text-xs text-muted-foreground"
          data-testid="sign-audit-timeline-empty"
        >
          <span>{t('evidence.timelineCategoryEmpty')}</span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="min-h-11 px-2.5 text-xs"
            onClick={() => setActiveCategory('all')}
            data-testid="sign-audit-reset-filter-btn"
          >
            {t('evidence.timelineResetFilter')}
          </Button>
        </div>
      ) : (
        <ul className="max-h-60 space-y-1.5 overflow-y-auto" data-testid="sign-audit-timeline-list">
          {visibleEvents.map((ev) => {
            const isExpiryExtended = isExpiryExtendedAuditEvent(ev);
            const eventLabel = resolveEventLabel(ev);
            return (
              <li
                key={ev.id}
                className="rounded border bg-card px-2 py-1.5"
                data-testid={`sign-audit-event-row-${ev.seq}`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span
                      className="text-xs font-medium text-foreground [overflow-wrap:anywhere]"
                      data-testid={
                        isExpiryExtended
                          ? 'sign-event-label-expiry_extended'
                          : `sign-event-label-${ev.eventType}`
                      }
                    >
                      {eventLabel}
                    </span>
                    {ev.hostUserId ? (
                      <Badge variant="outline" className="text-xs">
                        {t('evidence.inPersonHostBadge')}
                      </Badge>
                    ) : null}
                  </div>
                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                    #{ev.seq}
                  </span>
                </div>
                <div className="mt-0.5 flex items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span className="truncate">{ev.actorLabel ?? ev.actorType}</span>
                  <span className="shrink-0 tabular-nums">{resolveTimestamp(ev.occurredAt)}</span>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
