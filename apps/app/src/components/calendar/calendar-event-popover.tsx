// SPDX-License-Identifier: AGPL-3.0-only
// Accessible event detail modal for Unified Calendar Slice 1 (#13243):
// displays event title, time range + IANA timezone, source badge, RSVP state, allowlisted video join URL,
// and deep link back to the source module. Zero AI chat triggers or "Hỏi <name>" buttons.
import { Link } from '@tanstack/react-router';
import { useLocale, useTranslations } from 'use-intl';
import { joinServiceFromUrl, safeJoinUrl, type CalendarGridItem } from '@ludy/kernel-contract';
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
import {
  CALENDAR_LAYER_VISUALS,
  isTentativeOrPending,
  safeInternalDeepLink,
} from './calendar-layout.ts';

export interface CalendarEventPopoverProps {
  readonly slug: string;
  readonly item: CalendarGridItem | null;
  readonly timeZone: string;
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
      return `${dateFmt.format(startDate)} · ${allDayLabel}`;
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

export function CalendarEventPopover({ slug, item, timeZone, onClose }: CalendarEventPopoverProps) {
  const t = useTranslations('calendarScreen');
  const locale = useLocale();

  const safeJoin = item ? safeJoinUrl(item.joinUrl) : null;
  const joinService = safeJoin ? joinServiceFromUrl(safeJoin) : null;
  const internalLink = item ? safeInternalDeepLink(slug, item.href) : null;
  const visual = item ? CALENDAR_LAYER_VISUALS[item.layer] : null;
  const displayTitle =
    item?.source === 'external_busy' && (!item.title || item.title === 'Busy')
      ? t('popover.busyTitle')
      : (item?.title ?? '');

  return (
    <Dialog open={item !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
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

              {item.rsvpStatus && (
                <div className="flex items-center justify-between rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
                  <span className="text-muted-foreground">{t('popover.rsvpLabel')}</span>
                  <span className="font-medium text-foreground">{t(`rsvp.${item.rsvpStatus}`)}</span>
                </div>
              )}
            </div>

            <DialogFooter className="flex flex-wrap items-center justify-end gap-2">
              {safeJoin && (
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
              )}
              {internalLink && (
                <Link
                  to={internalLink as '/$slug/calendar'}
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
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
