// SPDX-License-Identifier: AGPL-3.0-only
// Accessible event detail modal for Unified Calendar Slice 1 (#13243) and Slice 2 (#13257):
// displays event title, time range + IANA timezone, source badge, attendees & RSVP badges,
// inline RSVP buttons for invited internal attendees, edit/cancel actions with confirmation,
// validated video/join URL, and deep link back to the source module. Zero AI chat triggers.
import { useEffect, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useLocale, useTranslations } from 'use-intl';
import {
  CALENDAR_RSVP_RESPONSES,
  joinServiceFromUrl,
  safeCalendarJoinUrl,
  safeJoinUrl,
  type CalendarGridItem,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import { toast } from '../../lib/toast.ts';
import {
  CALENDAR_LAYER_VISUALS,
  addDaysYmd,
  isTentativeOrPending,
  safeInternalDeepLink,
  zonedPartsOf,
} from './calendar-layout.ts';

export type CalendarRsvpChoice = (typeof CALENDAR_RSVP_RESPONSES)[number];

export interface CalendarEventPopoverProps {
  readonly slug: string;
  readonly item: CalendarGridItem | null;
  readonly timeZone: string;
  readonly canEditRole?: boolean;
  readonly cancelling?: boolean;
  readonly rsvping?: boolean;
  readonly onEdit?: (item: CalendarGridItem) => void;
  readonly onCancel?: (eventId: string) => void;
  readonly onRsvp?: (eventId: string, rsvpStatus: CalendarRsvpChoice) => void;
  readonly onClose: () => void;
}

function formatEventTimeRange(
  item: CalendarGridItem,
  locale: string,
  timeZone: string,
  allDayLabel: string,
): string {
  const startDate = new Date(item.startsAt);
  const endDate = new Date(item.endsAt);
  if (Number.isNaN(startDate.getTime())) return '';
  try {
    const dateFmt = new Intl.DateTimeFormat(locale, {
      timeZone,
      weekday: 'short',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    });
    if (item.allDay) {
      const displayZone = item.timeZone || timeZone;
      const allDayFmt = new Intl.DateTimeFormat(locale, {
        timeZone: 'UTC',
        weekday: 'short',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
      });
      const formatYmd = (ymd: string) => {
        const [y, m, d] = ymd.split('-').map(Number) as [number, number, number];
        return allDayFmt.format(new Date(Date.UTC(y, m - 1, d)));
      };
      const startParts = zonedPartsOf(startDate, displayZone);
      let inclusiveEndYmd = startParts.ymd;
      if (!Number.isNaN(endDate.getTime())) {
        const endParts = zonedPartsOf(endDate, displayZone);
        if (endParts.hour === 0 && endParts.minute === 0 && endParts.ymd > startParts.ymd) {
          inclusiveEndYmd = addDaysYmd(endParts.ymd, -1);
        } else if (endParts.ymd > startParts.ymd) {
          inclusiveEndYmd = endParts.ymd;
        }
      }
      if (inclusiveEndYmd > startParts.ymd) {
        return `${formatYmd(startParts.ymd)} - ${formatYmd(inclusiveEndYmd)} · ${allDayLabel}`;
      }
      return `${formatYmd(startParts.ymd)} · ${allDayLabel}`;
    }
    const timeFmt = new Intl.DateTimeFormat(locale, {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    const endLabel = Number.isNaN(endDate.getTime()) ? '' : ` - ${timeFmt.format(endDate)}`;
    return `${dateFmt.format(startDate)}, ${timeFmt.format(startDate)}${endLabel}`;
  } catch {
    return `${item.startsAt} - ${item.endsAt}`;
  }
}

export function CalendarEventPopover({
  slug,
  item,
  timeZone,
  canEditRole = false,
  cancelling = false,
  rsvping = false,
  onEdit,
  onCancel,
  onRsvp,
  onClose,
}: CalendarEventPopoverProps) {
  const t = useTranslations('calendarScreen');
  const locale = useLocale();
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [copiedJoinLink, setCopiedJoinLink] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const copyGenRef = useRef(0);

  useEffect(() => {
    copyGenRef.current += 1;
    setConfirmCancel(false);
    setCopiedJoinLink(false);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, [item?.id]);

  useEffect(() => {
    return () => {
      copyGenRef.current += 1;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const internalEventId =
    item?.source === 'calendar_event' && item.id.startsWith('ev:') ? item.id.slice(3) : null;
  const safeJoin = item
    ? item.source === 'calendar_event'
      ? safeCalendarJoinUrl(item.joinUrl)
      : safeJoinUrl(item.joinUrl)
    : null;
  const joinService = safeJoin ? joinServiceFromUrl(safeJoin) : null;
  const internalLink = item ? safeInternalDeepLink(slug, item.href) : null;
  const visual = item ? CALENDAR_LAYER_VISUALS[item.layer] : null;
  const displayTitle =
    item?.source === 'external_busy' && (!item.title || item.title === 'Busy')
      ? t('popover.busyTitle')
      : (item?.title ?? '');
  const canInlineRsvp =
    Boolean(internalEventId) &&
    canEditRole &&
    item?.myRsvpStatus !== null &&
    item?.myRsvpStatus !== undefined &&
    Boolean(onRsvp);
  const canEditOrCancel = Boolean(internalEventId) && Boolean(item?.editable) && canEditRole;
  const attendees = item?.attendees ?? [];

  const handleCopyJoinLink = async () => {
    if (!safeJoin) return;
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      toast(t('popover.copyJoinLinkFailed'), 'error');
      return;
    }
    const gen = copyGenRef.current;
    try {
      await navigator.clipboard.writeText(safeJoin);
      if (copyGenRef.current !== gen) return;
      setCopiedJoinLink(true);
      toast(t('popover.copiedJoinLink'));
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        if (copyGenRef.current !== gen) return;
        setCopiedJoinLink(false);
        copyTimerRef.current = null;
      }, 2_000);
    } catch {
      if (copyGenRef.current !== gen) return;
      setCopiedJoinLink(false);
      toast(t('popover.copyJoinLinkFailed'), 'error');
    }
  };

  return (
    <Dialog open={item !== null} onOpenChange={(open) => { if (!open && !cancelling) onClose(); }}>
      <DialogContent className="sm:max-w-md" closeLabel={t('popover.close')} data-testid="calendar-event-dialog">
        {item && visual && (
          <>
            <DialogHeader>
              <div className="flex flex-wrap items-center gap-2">
                <span className={cn('size-2.5 shrink-0 rounded-full', visual.dotBg)} aria-hidden="true" />
                <Badge variant="secondary" className="text-xs font-medium">
                  {t(`layers.${item.layer}`)}
                </Badge>
                {item.rsvpStatus && (
                  <Badge
                    variant={isTentativeOrPending(item) ? 'outline' : 'secondary'}
                    className={cn(isTentativeOrPending(item) && 'border-dashed')}
                    data-testid="calendar-event-rsvp-badge"
                  >
                    {t(`rsvp.${item.rsvpStatus}`)}
                  </Badge>
                )}
                {item.source === 'calendar_event' && item.syncExternal && (
                  <Badge variant="outline" className="text-xs" data-testid="calendar-event-synced-badge">
                    {t('popover.syncedExternalBadge')}
                  </Badge>
                )}
              </div>
              <DialogTitle className="mt-1.5 text-base font-semibold text-foreground break-words">
                {displayTitle}
              </DialogTitle>
              <DialogDescription className="text-sm text-muted-foreground tabular-nums">
                {formatEventTimeRange(item, locale, timeZone, t('allDayLabel'))}
              </DialogDescription>
            </DialogHeader>

            <div className="space-y-3 py-1 text-sm">
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <ProjectIcon name="clock" className="size-3.5 shrink-0" />
                <span>
                  {t('popover.timeZone', {
                    zone:
                      item.timeZone && item.timeZone !== timeZone
                        ? `${timeZone} (${item.timeZone})`
                        : timeZone,
                  })}
                </span>
              </div>

              {item.rsvpStatus && !canInlineRsvp && (
                <div className="flex items-center justify-between rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
                  <span className="text-muted-foreground">{t('popover.rsvpLabel')}</span>
                  <span className="font-medium text-foreground">{t(`rsvp.${item.rsvpStatus}`)}</span>
                </div>
              )}

              {/* Inline RSVP controls for invited internal event attendees (#13257) */}
              {canInlineRsvp && internalEventId && onRsvp && (
                <div
                  className="space-y-2 rounded-lg border border-border bg-muted/30 p-3"
                  data-testid="calendar-event-rsvp-actions"
                >
                  <p className="text-xs font-medium text-foreground">{t('popover.yourRsvpLabel')}</p>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {CALENDAR_RSVP_RESPONSES.map((choice) => {
                      const active = item.myRsvpStatus === choice;
                      return (
                        <Button
                          key={choice}
                          type="button"
                          size="sm"
                          variant={active ? 'default' : 'outline'}
                          aria-pressed={active}
                          disabled={rsvping}
                          className="max-md:min-h-11"
                          onClick={() => onRsvp(internalEventId, choice)}
                          data-testid={`calendar-rsvp-btn-${choice}`}
                        >
                          {t(`popover.rsvpAction.${choice}`)}
                        </Button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Attendees & RSVP badges for internal events (#13257) */}
              {attendees.length > 0 && (
                <div
                  className="space-y-1.5 rounded-lg border border-border p-3"
                  data-testid="calendar-event-attendees"
                >
                  <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                    <ProjectIcon name="users" className="size-3.5" />
                    <span>{t('popover.attendeesHeading', { count: String(attendees.length) })}</span>
                  </div>
                  <ul className="space-y-1">
                    {attendees.map((att) => (
                      <li
                        key={att.userId}
                        className="flex items-center justify-between gap-2 text-xs"
                        data-testid={`calendar-event-attendee-row-${att.userId}`}
                      >
                        <span className="truncate font-medium text-foreground">{att.displayName}</span>
                        <Badge
                          variant={att.rsvpStatus === 'accepted' ? 'secondary' : 'outline'}
                          className={cn(
                            'shrink-0 text-xs',
                            (att.rsvpStatus === 'pending' || att.rsvpStatus === 'tentative') && 'border-dashed',
                          )}
                        >
                          {t(`attendeeRsvp.${att.rsvpStatus}`)}
                        </Badge>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Confirmation banner before cancelling an editable internal event (#13257) */}
              {confirmCancel && canEditOrCancel && internalEventId && onCancel && (
                <div
                  className="space-y-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3"
                  data-testid="calendar-event-cancel-confirm"
                >
                  <p className="text-xs font-medium text-destructive">
                    {item.syncExternal
                      ? t('popover.cancelConfirmSyncPrompt')
                      : t('popover.cancelConfirmPrompt')}
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      variant="destructive"
                      size="sm"
                      disabled={cancelling}
                      className="max-md:min-h-11"
                      onClick={() => onCancel(internalEventId)}
                      data-testid="calendar-event-cancel-confirm-btn"
                    >
                      {cancelling ? t('popover.cancelling') : t('popover.cancelConfirmButton')}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={cancelling}
                      className="max-md:min-h-11"
                      onClick={() => setConfirmCancel(false)}
                      data-testid="calendar-event-cancel-keep-btn"
                    >
                      {t('popover.cancelKeepButton')}
                    </Button>
                  </div>
                </div>
              )}
            </div>

            <DialogFooter className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {canEditOrCancel && onEdit && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={cancelling}
                    className="max-md:min-h-11"
                    onClick={() => onEdit(item)}
                    data-testid="calendar-event-edit-btn"
                  >
                    <ProjectIcon name="edit" className="size-3.5" />
                    <span>{t('popover.editEvent')}</span>
                  </Button>
                )}
                {canEditOrCancel && onCancel && !confirmCancel && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={cancelling}
                    className="text-destructive hover:text-destructive max-md:min-h-11"
                    onClick={() => setConfirmCancel(true)}
                    data-testid="calendar-event-cancel-btn"
                  >
                    <ProjectIcon name="trash" className="size-3.5" />
                    <span>{t('popover.cancelEvent')}</span>
                  </Button>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2">
                {safeJoin && (
                  <>
                    <a
                      href={safeJoin}
                      target="_blank"
                      rel="noopener noreferrer"
                      data-testid="calendar-event-join-link"
                      className={cn(buttonVariants({ variant: 'default', size: 'sm' }), 'max-md:min-h-11')}
                    >
                      <ProjectIcon name="video" className="size-4" />
                      <span>
                        {joinService
                          ? t('popover.joinCall', { service: joinService })
                          : t('popover.joinCallGeneric')}
                      </span>
                    </a>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="max-md:min-h-11"
                      onClick={() => void handleCopyJoinLink()}
                      data-testid="calendar-event-copy-join-link"
                    >
                      <ProjectIcon name={copiedJoinLink ? 'check' : 'template'} className="size-3.5" />
                      <span>{copiedJoinLink ? t('popover.copiedJoinLink') : t('popover.copyJoinLink')}</span>
                    </Button>
                  </>
                )}
                {internalLink && (
                  <Link
                    to={internalLink}
                    onClick={onClose}
                    data-testid="calendar-event-deep-link"
                    className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'max-md:min-h-11')}
                  >
                    <ProjectIcon name="externalLink" className="size-3.5" />
                    <span>{t('popover.openInApp')}</span>
                  </Link>
                )}
                <Button variant="ghost" size="sm" className="max-md:min-h-11" onClick={onClose}>
                  {t('popover.close')}
                </Button>
              </div>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
