// SPDX-License-Identifier: AGPL-3.0-only
// Responsive Day / Week / Month grid and mobile 375px Day/Agenda view for Unified Calendar Slice 1 (#13243).
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type {
  CalendarGridItem,
  CalendarHolidayItem,
  CalendarTeammateOverlay,
  WorkingHours,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import { useMediaQuery } from '../../lib/media.ts';
import {
  CALENDAR_LAYER_VISUALS,
  EVENT_DRAG_THRESHOLD_PX,
  EVENT_MIN_DURATION_MINUTES,
  EVENT_SNAP_MINUTES,
  addDaysYmd,
  areSameTimeZone,
  dayBoundsUtcMs,
  formatMinuteClock,
  formatSecondaryHourLabel,
  indexItemsByDay,
  isCalendarItemEditableForDrag,
  isTentativeOrPending,
  isValidIanaTimeZone,
  isoWeekdayOfYmd,
  localWallTimeUtcIso,
  localWallTimeUtcMs,
  nonWorkingBandsForDay,
  packDayOverlaps,
  packTeammateBusyForDay,
  parseYmd,
  resolveDragMinuteRange,
  resolveEventMoveRange,
  resolveEventResizeRange,
  secondaryZoneLabel,
  secondaryZoneShortOffset,
  snapOffsetToQuarterMinute,
  startOfWeekMonYmd,
  teammateOverlayVisualAt,
  zonedPartsOf,
  type CalendarViewMode,
  type EventDragTimeResult,
} from './calendar-layout.ts';

export interface CalendarCreateRangeSelection {
  readonly startsAt: string;
  readonly endsAt: string;
  readonly allDay: boolean;
}

export interface CalendarEventTimeChange {
  readonly startsAt: string;
  readonly endsAt: string;
}

export interface CalendarGridProps {
  readonly view: CalendarViewMode;
  readonly anchorYmd: string;
  readonly todayYmd: string;
  readonly days: readonly string[];
  readonly timeZone: string;
  readonly secondaryTimeZone?: string | null | undefined;
  readonly workingHours: WorkingHours;
  readonly holidays: readonly CalendarHolidayItem[];
  readonly items: readonly CalendarGridItem[];
  readonly teammates?: readonly CalendarTeammateOverlay[] | undefined;
  readonly canCreateEvent?: boolean;
  readonly canEditEvent?: boolean;
  readonly onCreateRange?: (selection: CalendarCreateRangeSelection) => void;
  readonly onMoveItem?: (item: CalendarGridItem, next: CalendarEventTimeChange) => void;
  readonly onResizeItem?: (item: CalendarGridItem, next: CalendarEventTimeChange) => void;
  readonly onSelectItem: (item: CalendarGridItem) => void;
  readonly onSelectDay: (ymd: string) => void;
}

const HOUR_HEIGHT_PX = 48;
const HOURS = Array.from({ length: 24 }, (_, h) => h);
const WEEKDAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
const MD_UP_QUERY = '(min-width: 48rem)';

function formatShortTime(iso: string, locale: string, timeZone: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  try {
    return new Intl.DateTimeFormat(locale, {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(d);
  } catch {
    return '';
  }
}

export function CalendarGrid({
  view,
  anchorYmd,
  todayYmd,
  days,
  timeZone,
  secondaryTimeZone = null,
  workingHours,
  holidays,
  items,
  teammates = [],
  canCreateEvent = false,
  canEditEvent = false,
  onCreateRange,
  onMoveItem,
  onResizeItem,
  onSelectItem,
  onSelectDay,
}: CalendarGridProps) {
  const t = useTranslations('calendarScreen');
  const locale = useLocale();
  const hasMatchMedia = typeof window !== 'undefined' && typeof window.matchMedia === 'function';
  const isDesktopViewport = useMediaQuery(MD_UP_QUERY);
  const isMobileViewport = hasMatchMedia && !isDesktopViewport;
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickyHeaderRef = useRef<HTMLDivElement>(null);
  const dayColumnsRef = useRef<HTMLDivElement>(null);

  // Pointer drag reschedule and bottom-edge duration resize state (#13875).
  interface ActiveEventDrag {
    readonly mode: 'move' | 'resize';
    readonly item: CalendarGridItem;
    readonly originYmd: string;
    readonly pointerId: number;
    readonly startClientX: number;
    readonly startClientY: number;
    readonly startScrollTop: number;
    lastClientX: number;
    lastClientY: number;
    readonly moved: boolean;
    readonly preview: EventDragTimeResult;
    readonly captureEl: HTMLElement | null;
  }
  const [eventDragState, setEventDragState] = useState<ActiveEventDrag | null>(null);
  const eventDragRef = useRef<ActiveEventDrag | null>(null);
  const suppressClickForIdRef = useRef<string | null>(null);
  const suppressClickTimerRef = useRef<number | null>(null);
  const suppressedReleaseCleanupRef = useRef<(() => void) | null>(null);
  const kbResizeDraftRef = useRef<{
    readonly item: CalendarGridItem;
    readonly dayYmd: string;
    readonly deltaMinutes: number;
    readonly preview: EventDragTimeResult;
  } | null>(null);
  const [kbResizePreview, setKbResizePreview] = useState<{
    readonly item: CalendarGridItem;
    readonly preview: EventDragTimeResult;
  } | null>(null);

  const scheduleClearSuppressClick = () => {
    if (suppressClickTimerRef.current !== null) {
      window.clearTimeout(suppressClickTimerRef.current);
    }
    suppressClickTimerRef.current = window.setTimeout(() => {
      suppressClickForIdRef.current = null;
      suppressClickTimerRef.current = null;
    }, 300);
  };

  const armSuppressClickUntilRelease = (itemId: string, pointerId: number) => {
    suppressedReleaseCleanupRef.current?.();
    if (suppressClickTimerRef.current !== null) {
      window.clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = null;
    }
    suppressClickForIdRef.current = itemId;
    const onRelease = (ev: PointerEvent) => {
      if (typeof ev.pointerId === 'number' && ev.pointerId !== pointerId) return;
      suppressedReleaseCleanupRef.current?.();
      suppressedReleaseCleanupRef.current = null;
      scheduleClearSuppressClick();
    };
    window.addEventListener('pointerup', onRelease, true);
    window.addEventListener('pointercancel', onRelease, true);
    suppressedReleaseCleanupRef.current = () => {
      window.removeEventListener('pointerup', onRelease, true);
      window.removeEventListener('pointercancel', onRelease, true);
    };
  };

  useEffect(() => {
    return () => {
      if (suppressClickTimerRef.current !== null) {
        window.clearTimeout(suppressClickTimerRef.current);
        suppressClickTimerRef.current = null;
      }
      suppressedReleaseCleanupRef.current?.();
      suppressedReleaseCleanupRef.current = null;
    };
  }, []);

  const releaseActiveEventCapture = (active: ActiveEventDrag) => {
    try {
      if (active.captureEl?.hasPointerCapture?.(active.pointerId)) {
        active.captureEl.releasePointerCapture(active.pointerId);
      }
    } catch {
      // Ignore synthetic/detached capture release errors.
    }
  };

  const dayColumnYmdAt = (clientX: number, fallbackYmd: string): string => {
    const gridEl = dayColumnsRef.current;
    if (!gridEl || days.length <= 1) return fallbackYmd;
    const rect =
      typeof gridEl.getBoundingClientRect === 'function'
        ? gridEl.getBoundingClientRect()
        : { left: 0, width: 0 };
    if (!Number.isFinite(rect.width) || rect.width <= 0) return fallbackYmd;
    const colWidth = rect.width / days.length;
    const relX = clientX - (Number.isFinite(rect.left) ? rect.left : 0);
    const idx = Math.max(0, Math.min(days.length - 1, Math.floor(relX / colWidth)));
    return days[idx] ?? fallbackYmd;
  };

  const cancelActiveEventDrag = (suppressClick: boolean) => {
    const active = eventDragRef.current;
    if (!active) return;
    releaseActiveEventCapture(active);
    if (suppressClick && active.moved) {
      armSuppressClickUntilRelease(active.item.id, active.pointerId);
    }
    eventDragRef.current = null;
    setEventDragState(null);
  };

  const computeDragPreview = (
    active: ActiveEventDrag,
    clientX: number,
    clientY: number,
  ): { readonly dx: number; readonly dy: number; readonly preview: EventDragTimeResult } => {
    const currentScrollTop = scrollRef.current?.scrollTop ?? active.startScrollTop;
    const dx = clientX - active.startClientX;
    const dy = (clientY - active.startClientY) + (currentScrollTop - active.startScrollTop);
    const preview =
      active.mode === 'move'
        ? resolveEventMoveRange({
            item: active.item,
            targetYmd:
              Math.abs(dx) >= EVENT_DRAG_THRESHOLD_PX
                ? dayColumnYmdAt(clientX, active.originYmd)
                : active.originYmd,
            timeZone,
            deltaY: dy,
            hourHeightPx: HOUR_HEIGHT_PX,
          })
        : resolveEventResizeRange({
            item: active.item,
            dayYmd: active.originYmd,
            timeZone,
            deltaMinutes: (dy / HOUR_HEIGHT_PX) * 60,
          });
    return { dx, dy, preview };
  };
  const computeDragPreviewRef = useRef(computeDragPreview);
  useEffect(() => {
    computeDragPreviewRef.current = computeDragPreview;
  });

  const cancelActiveEventDragRef = useRef<(suppressClick: boolean) => void>(() => undefined);
  useEffect(() => {
    cancelActiveEventDragRef.current = cancelActiveEventDrag;
  });

  useEffect(() => {
    cancelActiveEventDragRef.current(false);
    kbResizeDraftRef.current = null;
    setKbResizePreview(null);
  }, [canEditEvent, days, view, isMobileViewport]);

  useEffect(() => {
    const active = eventDragRef.current;
    if (active && !items.some((it) => it.id === active.item.id)) {
      cancelActiveEventDragRef.current(false);
    }
    const kbDraft = kbResizeDraftRef.current;
    if (kbDraft && !items.some((it) => it.id === kbDraft.item.id)) {
      kbResizeDraftRef.current = null;
      setKbResizePreview(null);
    }
  }, [items]);

  useEffect(() => {
    if (!eventDragState) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      cancelActiveEventDragRef.current(true);
    };
    const scrollEl = scrollRef.current;
    const onScroll = () => {
      const active = eventDragRef.current;
      if (!active || !active.moved) return;
      const { preview } = computeDragPreviewRef.current(active, active.lastClientX, active.lastClientY);
      if (
        preview.targetYmd === active.preview.targetYmd &&
        preview.startsAt === active.preview.startsAt &&
        preview.endsAt === active.preview.endsAt
      ) {
        return;
      }
      const next: ActiveEventDrag = { ...active, preview };
      eventDragRef.current = next;
      setEventDragState(next);
    };
    window.addEventListener('keydown', onKeyDown);
    scrollEl?.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      scrollEl?.removeEventListener('scroll', onScroll);
    };
  }, [eventDragState]);

  const handleEventPointerDown = (
    mode: 'move' | 'resize',
    item: CalendarGridItem,
    originYmd: string,
    event: ReactPointerEvent<HTMLElement>,
    allowTouch = false,
  ) => {
    const allowed = mode === 'move' ? Boolean(onMoveItem) : Boolean(onResizeItem);
    if (!allowed || !isCalendarItemEditableForDrag(item, canEditEvent)) return;
    if (mode === 'move' && !allowTouch && event.pointerType === 'touch') return;
    if (typeof event.button === 'number' && event.button !== 0) return;
    event.stopPropagation();
    if (mode === 'resize' || allowTouch) event.preventDefault();

    const startClientX = Number.isFinite(event.clientX) ? event.clientX : 0;
    const startClientY = Number.isFinite(event.clientY) ? event.clientY : 0;
    const pointerId = event.pointerId ?? 0;
    const captureEl = event.currentTarget;
    const initialPreview =
      mode === 'move'
        ? resolveEventMoveRange({
            item,
            targetYmd: originYmd,
            timeZone,
            deltaY: 0,
            hourHeightPx: HOUR_HEIGHT_PX,
          })
        : resolveEventResizeRange({
            item,
            dayYmd: originYmd,
            timeZone,
            deltaMinutes: 0,
          });
    const next: ActiveEventDrag = {
      mode,
      item,
      originYmd,
      pointerId,
      startClientX,
      startClientY,
      startScrollTop: scrollRef.current?.scrollTop ?? 0,
      lastClientX: startClientX,
      lastClientY: startClientY,
      moved: false,
      preview: initialPreview,
      captureEl,
    };
    eventDragRef.current = next;
    try {
      captureEl.setPointerCapture?.(pointerId);
    } catch {
      // Ignore synthetic events without active pointer capture.
    }
  };

  const handleEventPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const active = eventDragRef.current;
    if (!active) return;
    if (typeof event.pointerId === 'number' && event.pointerId !== active.pointerId) return;
    event.stopPropagation();
    const clientX = Number.isFinite(event.clientX) ? event.clientX : active.startClientX;
    const clientY = Number.isFinite(event.clientY) ? event.clientY : active.startClientY;
    active.lastClientX = clientX;
    active.lastClientY = clientY;
    const { dx, dy, preview } = computeDragPreview(active, clientX, clientY);
    const moved =
      active.moved ||
      (active.mode === 'move'
        ? Math.hypot(dx, dy) >= EVENT_DRAG_THRESHOLD_PX
        : Math.abs(dy) >= EVENT_DRAG_THRESHOLD_PX);
    if (!moved) return;

    if (
      active.moved &&
      preview.targetYmd === active.preview.targetYmd &&
      preview.startsAt === active.preview.startsAt &&
      preview.endsAt === active.preview.endsAt
    ) {
      return;
    }

    const next: ActiveEventDrag = { ...active, moved: true, preview };
    eventDragRef.current = next;
    setEventDragState(next);
  };

  const handleEventPointerUp = (event: ReactPointerEvent<HTMLElement>) => {
    const active = eventDragRef.current;
    if (!active) return;
    if (typeof event.pointerId === 'number' && event.pointerId !== active.pointerId) return;
    event.stopPropagation();
    const clientX = Number.isFinite(event.clientX) ? event.clientX : active.startClientX;
    const clientY = Number.isFinite(event.clientY) ? event.clientY : active.startClientY;
    const { dx, dy, preview: finalPreview } = computeDragPreview(active, clientX, clientY);
    const didMove =
      active.moved ||
      (active.mode === 'move'
        ? Math.hypot(dx, dy) >= EVENT_DRAG_THRESHOLD_PX
        : Math.abs(dy) >= EVENT_DRAG_THRESHOLD_PX);

    releaseActiveEventCapture(active);
    eventDragRef.current = null;
    setEventDragState(null);

    if (!didMove) return;

    suppressClickForIdRef.current = active.item.id;
    scheduleClearSuppressClick();

    const changed =
      Date.parse(finalPreview.startsAt) !== Date.parse(active.item.startsAt) ||
      Date.parse(finalPreview.endsAt) !== Date.parse(active.item.endsAt);
    if (!changed) return;

    if (active.mode === 'move') {
      onMoveItem?.(active.item, { startsAt: finalPreview.startsAt, endsAt: finalPreview.endsAt });
    } else {
      onResizeItem?.(active.item, { startsAt: finalPreview.startsAt, endsAt: finalPreview.endsAt });
    }
  };

  const handleCardClick = (item: CalendarGridItem) => {
    if (suppressClickForIdRef.current === item.id) {
      suppressClickForIdRef.current = null;
      if (suppressClickTimerRef.current !== null) {
        window.clearTimeout(suppressClickTimerRef.current);
        suppressClickTimerRef.current = null;
      }
      return;
    }
    onSelectItem(item);
  };

  const handleEventPointerCancel = (event: ReactPointerEvent<HTMLElement>) => {
    const active = eventDragRef.current;
    if (!active) return;
    if (typeof event.pointerId === 'number' && event.pointerId !== active.pointerId) return;
    event.stopPropagation();
    cancelActiveEventDrag(false);
  };

  const flushKbResizeDraft = (itemId?: string) => {
    const draft = kbResizeDraftRef.current;
    if (!draft) return;
    if (itemId && draft.item.id !== itemId) return;
    kbResizeDraftRef.current = null;
    setKbResizePreview(null);
    if (!onResizeItem || !isCalendarItemEditableForDrag(draft.item, canEditEvent)) return;
    // Commit the resolved preview directly so clamped sub-7.5m steps (e.g. 20->15m, 23:55->24:00) are not rounded back to 0.
    if (Date.parse(draft.preview.endsAt) !== Date.parse(draft.item.endsAt)) {
      onResizeItem(draft.item, { startsAt: draft.preview.startsAt, endsAt: draft.preview.endsAt });
    }
  };

  const handleResizeHandleKeyDown = (
    item: CalendarGridItem,
    dayYmd: string,
    event: ReactKeyboardEvent<HTMLDivElement>,
  ) => {
    if (!onResizeItem || !isCalendarItemEditableForDrag(item, canEditEvent)) return;
    if (event.key === 'Escape' && kbResizeDraftRef.current?.item.id === item.id) {
      event.preventDefault();
      event.stopPropagation();
      kbResizeDraftRef.current = null;
      setKbResizePreview(null);
      return;
    }
    let stepMinutes = 0;
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
      stepMinutes = EVENT_SNAP_MINUTES;
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      stepMinutes = -EVENT_SNAP_MINUTES;
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const prev = kbResizeDraftRef.current;
    const baseItem = prev && prev.item.id === item.id ? prev.item : item;
    const nextDeltaMinutes = (prev && prev.item.id === item.id ? prev.deltaMinutes : 0) + stepMinutes;
    const preview = resolveEventResizeRange({
      item: baseItem,
      dayYmd,
      timeZone,
      deltaMinutes: nextDeltaMinutes,
    });
    const clampedDeltaMinutes = Math.round(
      (Date.parse(preview.endsAt) - Date.parse(baseItem.endsAt)) / 60_000,
    );
    kbResizeDraftRef.current = {
      item: baseItem,
      dayYmd,
      deltaMinutes: clampedDeltaMinutes,
      preview,
    };
    setKbResizePreview({ item: baseItem, preview });
  };

  const handleResizeHandleKeyUp = (
    itemId: string,
    event: ReactKeyboardEvent<HTMLDivElement>,
  ) => {
    if (
      event.key === 'ArrowDown' ||
      event.key === 'ArrowRight' ||
      event.key === 'ArrowUp' ||
      event.key === 'ArrowLeft'
    ) {
      flushKbResizeDraft(itemId);
    }
  };

  // 15-minute click-drag selection state on Day and Week time-grid columns (#13257).
  const [dragState, setDragState] = useState<{
    readonly ymd: string;
    readonly pointerId: number;
    readonly startClientY: number;
    readonly moved: boolean;
    readonly anchorMinute: number;
    readonly currentMinute: number;
  } | null>(null);
  const dragRef = useRef<{
    ymd: string;
    pointerId: number;
    startClientY: number;
    moved: boolean;
    anchorMinute: number;
    currentMinute: number;
  } | null>(null);

  useEffect(() => {
    dragRef.current = null;
    setDragState(null);
  }, [canCreateEvent, days, view, isMobileViewport]);

  const offsetYForColumn = (colEl: HTMLDivElement, clientY: number): number => {
    const rect =
      typeof colEl.getBoundingClientRect === 'function'
        ? colEl.getBoundingClientRect()
        : { top: 0, height: 24 * HOUR_HEIGHT_PX };
    const top = Number.isFinite(rect.top) ? rect.top : 0;
    return clientY - top;
  };

  const handleColumnPointerDown = (ymd: string, event: ReactPointerEvent<HTMLDivElement>) => {
    if (!canCreateEvent || !onCreateRange) return;
    if (typeof event.button === 'number' && event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target && typeof target.closest === 'function' && target.closest('button')) return;
    const colEl = event.currentTarget;
    const startClientY = Number.isFinite(event.clientY) ? event.clientY : 0;
    const anchorMinute = snapOffsetToQuarterMinute(offsetYForColumn(colEl, startClientY), HOUR_HEIGHT_PX, 'floor');
    const next = {
      ymd,
      pointerId: event.pointerId ?? 0,
      startClientY,
      moved: false,
      anchorMinute,
      currentMinute: anchorMinute,
    };
    dragRef.current = next;
    setDragState(next);
    colEl.setPointerCapture?.(next.pointerId);
  };

  const handleColumnPointerMove = (ymd: string, event: ReactPointerEvent<HTMLDivElement>) => {
    const active = dragRef.current;
    if (!active || active.ymd !== ymd) return;
    const colEl = event.currentTarget;
    const clientY = Number.isFinite(event.clientY) ? event.clientY : active.startClientY;
    const moved = active.moved || Math.abs(clientY - active.startClientY) >= 4;
    const currentMinute = moved
      ? snapOffsetToQuarterMinute(offsetYForColumn(colEl, clientY), HOUR_HEIGHT_PX, 'round')
      : active.anchorMinute;
    if (moved === active.moved && currentMinute === active.currentMinute) return;
    const next = { ...active, moved, currentMinute };
    dragRef.current = next;
    setDragState(next);
  };

  const finishColumnDrag = (ymd: string, event: ReactPointerEvent<HTMLDivElement>) => {
    const active = dragRef.current;
    if (!active || active.ymd !== ymd) return;
    const colEl = event.currentTarget;
    if (colEl.hasPointerCapture?.(active.pointerId)) {
      colEl.releasePointerCapture?.(active.pointerId);
    }
    const clientY = Number.isFinite(event.clientY) ? event.clientY : active.startClientY;
    const didMove = active.moved || Math.abs(clientY - active.startClientY) >= 4;
    const finalMinute = didMove
      ? snapOffsetToQuarterMinute(offsetYForColumn(colEl, clientY), HOUR_HEIGHT_PX, 'round')
      : active.anchorMinute;
    dragRef.current = null;
    setDragState(null);
    if (!onCreateRange) return;
    const { startMinute, endMinute } = resolveDragMinuteRange(active.anchorMinute, finalMinute);
    onCreateRange({
      startsAt: localWallTimeUtcIso(ymd, startMinute, timeZone),
      endsAt: localWallTimeUtcIso(ymd, endMinute, timeZone),
      allDay: false,
    });
  };

  const cancelColumnDrag = (ymd: string, event: ReactPointerEvent<HTMLDivElement>) => {
    const active = dragRef.current;
    if (!active || active.ymd !== ymd) return;
    if (event.currentTarget.hasPointerCapture?.(active.pointerId)) {
      event.currentTarget.releasePointerCapture?.(active.pointerId);
    }
    dragRef.current = null;
    setDragState(null);
  };

  // Live current-time indicator updated once per minute.
  const [nowDate, setNowDate] = useState<Date>(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setNowDate(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const nowParts = useMemo(() => zonedPartsOf(nowDate, timeZone), [nowDate, timeZone]);
  const nowMinute = nowParts.hour * 60 + nowParts.minute;

  // Auto-scroll time grid to working hours start (or 08:00) on mount / view change.
  // Subtract 12px so the -top-2 (-8px) hour label (e.g. 07:00) clears the sticky header cleanly.
  useEffect(() => {
    if (view === 'month' || isMobileViewport) return;
    const el = scrollRef.current;
    if (!el) return;
    const earliestWindow = workingHours.windows.reduce(
      (min, w) => Math.min(min, w.start),
      workingHours.windows.length > 0 ? 24 * 60 : 8 * 60,
    );
    const targetHour = Math.max(0, Math.floor(earliestWindow / 60) - 1);
    el.scrollTop = Math.max(0, targetHour * HOUR_HEIGHT_PX - 12);
  }, [view, workingHours.windows, isMobileViewport]);

  // Keep keyboard-focused events clear of the sticky header inside scrollRef (WCAG 2.4.11).
  useLayoutEffect(() => {
    if (view === 'month' || isMobileViewport) return;
    const scrollEl = scrollRef.current;
    const headerEl = stickyHeaderRef.current;
    if (!scrollEl || !headerEl) return;
    const measure = () => {
      const rect =
        typeof headerEl.getBoundingClientRect === 'function'
          ? headerEl.getBoundingClientRect()
          : { height: headerEl.offsetHeight ?? 0 };
      scrollEl.style.setProperty('scroll-padding-top', `${Math.ceil(rect.height)}px`);
    };
    measure();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    observer?.observe(headerEl);
    return () => {
      observer?.disconnect();
      scrollEl.style.removeProperty('scroll-padding-top');
    };
  }, [view, isMobileViewport]);

  const holidaysByDay = useMemo(() => {
    const map = new Map<string, CalendarHolidayItem[]>();
    for (const h of holidays) {
      const list = map.get(h.date);
      if (list) list.push(h);
      else map.set(h.date, [h]);
    }
    return map;
  }, [holidays]);

  // Mobile 7-day strip around anchorYmd (used for compact 375px Day/Agenda view).
  const mobileWeekDays = useMemo(() => {
    const start = startOfWeekMonYmd(anchorYmd);
    return Array.from({ length: 7 }, (_, i) => addDaysYmd(start, i));
  }, [anchorYmd]);

  // Precompute items indexed by day ONCE per render for all visible + mobile strip days (O(days + items)).
  const itemsByDay = useMemo(() => {
    const uniqueDays = Array.from(new Set([...days, ...mobileWeekDays, anchorYmd]));
    return indexItemsByDay(uniqueDays, items, timeZone);
  }, [days, mobileWeekDays, anchorYmd, items, timeZone]);

  const dayBoundsByDay = useMemo(() => {
    const map = new Map<string, { startMs: number; endMs: number }>();
    for (const day of days) {
      map.set(day, dayBoundsUtcMs(day, timeZone));
    }
    return map;
  }, [days, timeZone]);

  const allDayByDay = useMemo(() => {
    const map = new Map<string, CalendarGridItem[]>();
    for (const day of days) {
      const matched = (itemsByDay.get(day) ?? []).filter((item) => item.allDay);
      if (matched.length > 0) map.set(day, matched);
    }
    return map;
  }, [days, itemsByDay]);

  const displayTitle = (item: CalendarGridItem): string =>
    item.source === 'external_busy' && (!item.title || item.title === 'Busy')
      ? t('popover.busyTitle')
      : item.title;

  const agendaDayItems = useMemo(() => {
    const matching = itemsByDay.get(anchorYmd) ?? [];
    const allDay = matching.filter((item) => item.allDay);
    const timed = matching
      .filter((item) => !item.allDay)
      .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt) || a.id.localeCompare(b.id));
    return { allDay, timed };
  }, [itemsByDay, anchorYmd]);

  const mobileTeammateBands = useMemo(
    () => packTeammateBusyForDay(teammates, anchorYmd, timeZone),
    [teammates, anchorYmd, timeZone],
  );

  const activeSecondaryTz = useMemo(
    () =>
      secondaryTimeZone && isValidIanaTimeZone(secondaryTimeZone) && !areSameTimeZone(secondaryTimeZone, timeZone)
        ? secondaryTimeZone
        : null,
    [secondaryTimeZone, timeZone],
  );
  const referenceMs = useMemo(
    () => localWallTimeUtcMs(anchorYmd, 12 * 60, timeZone),
    [anchorYmd, timeZone],
  );
  const tzHeaderMeta = useMemo(() => {
    if (!activeSecondaryTz) return null;
    const firstDay = days[0] ?? anchorYmd;
    const lastDay = days[days.length - 1] ?? anchorYmd;
    const firstMs = localWallTimeUtcMs(firstDay, 12 * 60, timeZone);
    const lastMs = localWallTimeUtcMs(lastDay, 12 * 60, timeZone);
    const secStart = secondaryZoneShortOffset(activeSecondaryTz, firstMs);
    const secEnd = secondaryZoneShortOffset(activeSecondaryTz, lastMs);
    const priStart = secondaryZoneShortOffset(timeZone, firstMs);
    const priEnd = secondaryZoneShortOffset(timeZone, lastMs);
    const secChanged = secStart !== secEnd;
    const priChanged = priStart !== priEnd;
    const dstParts: string[] = [];
    if (secChanged) dstParts.push(`${activeSecondaryTz} ${secStart} -> ${secEnd}`);
    if (priChanged) dstParts.push(`${timeZone} ${priStart} -> ${priEnd}`);
    const dstRange = dstParts.length > 0 ? dstParts.join(', ') : null;
    return {
      secondaryShort: secChanged ? `${secStart}/${secEnd}` : secStart,
      secondaryFull: secondaryZoneLabel(activeSecondaryTz, referenceMs),
      primaryShort: priChanged ? `${priStart}/${priEnd}` : priStart,
      primaryFull: secondaryZoneLabel(timeZone, referenceMs),
      dstRange,
    };
  }, [activeSecondaryTz, anchorYmd, days, timeZone, referenceMs]);
  const secondaryHourLabels = useMemo(
    () =>
      activeSecondaryTz
        ? HOURS.map((hour) => formatSecondaryHourLabel(anchorYmd, hour, timeZone, activeSecondaryTz))
        : [],
    [activeSecondaryTz, anchorYmd, timeZone],
  );

  const mobileAgendaView = (
    <div className="flex flex-col md:hidden" data-testid="calendar-mobile-agenda">
      {/* 7-day horizontal strip */}
      <div className="grid grid-cols-7 gap-1 border-b border-border bg-background px-2 py-2">
        {mobileWeekDays.map((ymd) => {
          const parts = parseYmd(ymd);
          const weekdayIdx = isoWeekdayOfYmd(ymd) - 1;
          const isSelected = ymd === anchorYmd;
          const isToday = ymd === todayYmd;
          const hasItems = (itemsByDay.get(ymd)?.length ?? 0) > 0;
          return (
            <button
              key={ymd}
              type="button"
              onClick={() => onSelectDay(ymd)}
              aria-pressed={isSelected}
              className={cn(
                'flex min-h-11 flex-col items-center justify-center rounded-lg px-1 py-1 text-xs transition-colors focus-visible:outline-2 focus-visible:outline-ring',
                isSelected
                  ? 'bg-primary text-primary-foreground font-semibold'
                  : isToday
                    ? 'bg-primary/10 text-primary font-semibold'
                    : 'text-foreground hover:bg-muted',
              )}
            >
              <span className="text-xs opacity-80">{t(`weekdayShort.${WEEKDAY_KEYS[weekdayIdx] ?? 'mon'}`)}</span>
              <span className="mt-0.5 tabular-nums">{parts?.day ?? ''}</span>
              {hasItems && (
                <span
                  aria-hidden="true"
                  className={cn(
                    'mt-0.5 size-1 rounded-full',
                    isSelected ? 'bg-primary-foreground' : 'bg-primary',
                  )}
                />
              )}
            </button>
          );
        })}
      </div>

      {/* Agenda list for selected day */}
      <div className="space-y-3 p-3">
        {(holidaysByDay.get(anchorYmd) ?? []).map((holiday) => {
          const isMakeUp = holiday.kind === 'compensatory_workday';
          return (
            <div
              key={`${holiday.date}-${holiday.kind}-${holiday.name}`}
              className={cn(
                'flex items-center justify-between rounded-lg border px-3 py-2 text-xs',
                isMakeUp ? 'border-primary/30 bg-primary/5' : 'border-border bg-muted/40',
              )}
            >
              <span className="font-medium text-foreground">{holiday.name}</span>
              <Badge variant={isMakeUp ? 'outline' : 'secondary'}>
                {isMakeUp ? t('compensatoryWorkdayBadge') : t('holidayBadge')}
              </Badge>
            </div>
          );
        })}

        {mobileTeammateBands.length > 0 && (
          <div
            className="space-y-1.5 rounded-lg border border-border bg-muted/20 p-2.5"
            data-testid="calendar-mobile-teammates"
          >
            <p className="text-xs font-semibold text-muted-foreground">
              {t('teammates.mobileSummaryHeading')}
            </p>
            <div className="space-y-1">
              {mobileTeammateBands.map((band) => {
                const statusLabel =
                  band.availability === 'out_of_office'
                    ? t('teammates.outOfOfficeLabel')
                    : t('teammates.busyLabel');
                const visual = teammateOverlayVisualAt(band.visualIndex);
                return (
                  <div
                    key={band.key}
                    data-testid={`calendar-mobile-teammate-block-${band.userId}-${band.availability}`}
                    data-availability={band.availability}
                    className={cn(
                      'flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-xs',
                      band.availability === 'out_of_office' ? visual.oooBg : visual.busyBg,
                    )}
                  >
                    <span className="truncate font-medium">
                      {`${band.displayName} · ${statusLabel}`}
                    </span>
                    <span className="shrink-0 text-muted-foreground tabular-nums">
                      {`${formatMinuteClock(band.startMinute)} - ${formatMinuteClock(band.endMinute)}`}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {agendaDayItems.allDay.length === 0 && agendaDayItems.timed.length === 0 ? (
          <div className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">
            <p>{t('emptyDay')}</p>
            <p className="mt-1 text-xs">{t('emptyHint')}</p>
          </div>
        ) : (
          <div className="space-y-2">
            {agendaDayItems.allDay.map((item) => {
              const visual = CALENDAR_LAYER_VISUALS[item.layer];
              const tentative = isTentativeOrPending(item);
              const declined = item.rsvpStatus === 'declined';
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectItem(item)}
                  data-testid={`calendar-agenda-item-${item.id}`}
                  data-rsvp={item.rsvpStatus ?? 'none'}
                  className={cn(
                    'flex min-h-11 w-full items-center justify-between gap-2 rounded-lg border border-l-[3px] px-3 py-2 text-left text-sm transition-colors focus-visible:outline-2 focus-visible:outline-ring',
                    visual.cardBg,
                    visual.accentBorder,
                    tentative && 'border-dashed',
                    declined && 'border-dashed opacity-60',
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <p className={cn('truncate font-medium', declined && 'line-through')}>
                      {displayTitle(item)}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {t('allDayLabel')}
                      {(tentative || declined) && item.rsvpStatus ? ` · ${t(`rsvp.${item.rsvpStatus}`)}` : ''}
                    </p>
                  </div>
                  <Badge variant="secondary" className="shrink-0 text-xs">
                    {t(`layers.${item.layer}`)}
                  </Badge>
                </button>
              );
            })}
            {agendaDayItems.timed.map((item) => {
              const visual = CALENDAR_LAYER_VISUALS[item.layer];
              const tentative = isTentativeOrPending(item);
              const declined = item.rsvpStatus === 'declined';
              const startStr = formatShortTime(item.startsAt, locale, timeZone);
              const endStr = formatShortTime(item.endsAt, locale, timeZone);
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectItem(item)}
                  data-testid={`calendar-agenda-item-${item.id}`}
                  data-rsvp={item.rsvpStatus ?? 'none'}
                  className={cn(
                    'flex min-h-11 w-full items-start justify-between gap-2 rounded-lg border border-l-[3px] px-3 py-2.5 text-left text-sm transition-colors focus-visible:outline-2 focus-visible:outline-ring',
                    visual.cardBg,
                    visual.accentBorder,
                    tentative && 'border-dashed',
                    declined && 'border-dashed opacity-60',
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <p className={cn('truncate font-medium', declined && 'line-through')}>
                      {displayTitle(item)}
                    </p>
                    <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                      {startStr} - {endStr}
                      {(tentative || declined) && item.rsvpStatus ? ` · ${t(`rsvp.${item.rsvpStatus}`)}` : ''}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {item.joinUrl && <ProjectIcon name="video" className="size-3.5 text-primary" />}
                    <Badge variant="secondary" className="text-xs">
                      {t(`layers.${item.layer}`)}
                    </Badge>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );

  // Month view (desktop full grid + compact mobile month grid when explicitly switched to month)
  if (view === 'month') {
    const anchorParts = parseYmd(anchorYmd);
    const activeMonth = anchorParts?.month ?? 1;
    return (
      <>
        {/* Compact mobile month grid so switching to Month on 375px shows the actual selected month */}
        <div className="flex flex-col md:hidden" data-testid="calendar-mobile-month-grid">
          <div className="grid grid-cols-7 border-b border-border bg-muted/20 text-center text-xs font-medium text-muted-foreground">
            {WEEKDAY_KEYS.map((wk) => (
              <div key={wk} className="py-1.5">
                {t(`weekdayShort.${wk}`)}
              </div>
            ))}
          </div>
          <div className="grid grid-cols-7 gap-y-0.5 p-1">
            {days.map((ymd) => {
              const parts = parseYmd(ymd);
              const inMonth = parts?.month === activeMonth;
              const isToday = ymd === todayYmd;
              const isSelected = ymd === anchorYmd;
              const dayItems = itemsByDay.get(ymd) ?? [];
              const dayHoliday = holidaysByDay.get(ymd)?.[0];
              return (
                <button
                  key={ymd}
                  type="button"
                  onClick={() => onSelectDay(ymd)}
                  aria-label={ymd}
                  aria-pressed={isSelected}
                  className={cn(
                    'flex min-h-11 flex-col items-center justify-center rounded-lg px-0.5 py-1 text-xs tabular-nums transition-colors focus-visible:outline-2 focus-visible:outline-ring',
                    !inMonth && 'text-muted-foreground/50',
                    isSelected && !isToday && 'bg-accent font-semibold text-accent-foreground',
                    isToday && 'bg-primary font-semibold text-primary-foreground',
                    !isSelected && !isToday && 'hover:bg-muted',
                  )}
                >
                  <span>{parts?.day ?? ''}</span>
                  <div className="mt-0.5 flex items-center gap-0.5">
                    {dayItems.slice(0, 3).map((it) => (
                      <span
                        key={it.id}
                        aria-hidden="true"
                        className={cn(
                          'size-1 rounded-full',
                          isToday ? 'bg-primary-foreground' : CALENDAR_LAYER_VISUALS[it.layer].dotBg,
                        )}
                      />
                    ))}
                    {dayItems.length === 0 && dayHoliday && (
                      <span
                        aria-hidden="true"
                        className={cn(
                          'size-1 rounded-full',
                          isToday ? 'bg-primary-foreground/80' : 'bg-muted-foreground/70',
                        )}
                      />
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {!isMobileViewport && (
        <div
          className="hidden min-h-0 flex-1 flex-col overflow-hidden md:flex"
          data-testid="calendar-month-grid"
        >
          <div className="grid grid-cols-7 border-b border-border bg-muted/20 text-center text-xs font-medium text-muted-foreground">
            {WEEKDAY_KEYS.map((wk) => (
              <div key={wk} className="border-r border-border/60 py-2 last:border-r-0">
                {t(`weekdayShort.${wk}`)}
              </div>
            ))}
          </div>
          <div className="grid min-h-0 flex-1 grid-cols-7 grid-rows-6 overflow-y-auto group-data-[vy-dock-floating=true]/main:pb-20 group-data-[vy-dock-floating=true]/main:scroll-pb-20">
            {days.map((ymd) => {
              const parts = parseYmd(ymd);
              const inMonth = parts?.month === activeMonth;
              const isToday = ymd === todayYmd;
              const dayHolidays = holidaysByDay.get(ymd) ?? [];
              const dayItems = [...(itemsByDay.get(ymd) ?? [])].sort(
                (a, b) => Number(b.allDay) - Number(a.allDay) || Date.parse(a.startsAt) - Date.parse(b.startsAt),
              );
              const visible = dayItems.slice(0, 3);
              const extraCount = dayItems.length - visible.length;

              return (
                <div
                  key={ymd}
                  data-testid={`calendar-month-cell-${ymd}`}
                  className={cn(
                    'flex min-h-24 flex-col gap-1 border-r border-b border-border/60 p-1.5 last:border-r-0',
                    !inMonth && 'bg-muted/20 text-muted-foreground',
                  )}
                >
                  <div className="flex items-center justify-between gap-1">
                    <button
                      type="button"
                      onClick={() => onSelectDay(ymd)}
                      className={cn(
                        'inline-flex size-6 items-center justify-center rounded-full text-xs tabular-nums transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring',
                        isToday && 'bg-primary font-semibold text-primary-foreground hover:bg-primary/90',
                      )}
                    >
                      {parts?.day ?? ''}
                    </button>
                    {dayHolidays[0] && (
                      <span
                        className={cn(
                          'truncate rounded px-1 py-0.5 text-xs font-medium',
                          dayHolidays[0].kind === 'compensatory_workday'
                            ? 'bg-primary/10 text-primary'
                            : 'bg-muted text-muted-foreground',
                        )}
                      >
                        {dayHolidays[0].name}
                      </span>
                    )}
                  </div>
                  <div className="flex flex-col gap-0.5">
                    {visible.map((item) => {
                      const visual = CALENDAR_LAYER_VISUALS[item.layer];
                      const tentative = isTentativeOrPending(item);
                      const declined = item.rsvpStatus === 'declined';
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => onSelectItem(item)}
                          data-testid={`calendar-event-chip-${item.id}`}
                          data-rsvp={item.rsvpStatus ?? 'none'}
                          className={cn(
                            'flex w-full items-center gap-1 truncate rounded border border-l-2 px-1.5 py-0.5 text-left text-xs leading-tight transition-colors focus-visible:outline-2 focus-visible:outline-ring',
                            visual.cardBg,
                            visual.accentBorder,
                            tentative && 'border-dashed',
                            declined && 'border-dashed opacity-60',
                          )}
                        >
                          {!item.allDay && (
                            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                              {formatShortTime(item.startsAt, locale, timeZone)}
                            </span>
                          )}
                          <span className={cn('truncate font-medium', declined && 'line-through')}>
                            {displayTitle(item)}
                          </span>
                        </button>
                      );
                    })}
                    {extraCount > 0 && (
                      <button
                        type="button"
                        onClick={() => onSelectDay(ymd)}
                        className="px-1 text-left text-xs font-medium text-primary hover:underline"
                      >
                        {t('moreCount', { count: String(extraCount) })}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
        )}
      </>
    );
  }

  // Day or Week time-grid view
  const hasAnyAllDayRow = days.some(
    (d) => (allDayByDay.get(d)?.length ?? 0) > 0 || (holidaysByDay.get(d)?.length ?? 0) > 0,
  );
  const gutterGridClass = activeSecondaryTz ? 'grid-cols-[136px_1fr]' : 'grid-cols-[72px_1fr]';

  return (
    <>
      {mobileAgendaView}
      {!isMobileViewport && (
      <div
        className="hidden min-h-0 flex-1 flex-col overflow-hidden md:flex"
        data-testid={view === 'week' ? 'calendar-week-grid' : 'calendar-day-grid'}
      >
        {/* Scrollable 24-hour time grid (sticky header + all-day strip share the same scroll content width) */}
        <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto group-data-[vy-dock-floating=true]/main:pb-20 group-data-[vy-dock-floating=true]/main:scroll-pb-20">
          <div
            ref={stickyHeaderRef}
            className="sticky top-0 z-20 shrink-0 bg-background"
            data-testid="calendar-sticky-header"
          >
            {/* Sticky column headers */}
            <div className={cn('grid border-b border-border bg-background', gutterGridClass)}>
              {activeSecondaryTz && tzHeaderMeta ? (
                <div className="grid grid-cols-[72px_64px] border-r border-border/60">
                  <div
                    className="flex items-end justify-end border-r border-border/40 px-1 pb-1.5 text-xs font-medium text-muted-foreground tabular-nums"
                    aria-label={
                      tzHeaderMeta.dstRange
                        ? `${t('secondaryTz.columnAria', { zone: tzHeaderMeta.secondaryFull })}. ${t('secondaryTz.dstChangeAria', { range: tzHeaderMeta.dstRange, anchorDate: anchorYmd })}`
                        : t('secondaryTz.columnAria', { zone: tzHeaderMeta.secondaryFull })
                    }
                    data-dst-varies={tzHeaderMeta.dstRange ? 'true' : undefined}
                    data-testid="calendar-secondary-tz-header"
                  >
                    <span className="truncate">{tzHeaderMeta.secondaryShort}</span>
                  </div>
                  <div
                    className="flex items-end justify-end px-1 pb-1.5 text-xs font-medium text-muted-foreground tabular-nums"
                    aria-label={t('secondaryTz.primaryAria', { zone: tzHeaderMeta.primaryFull })}
                  >
                    <span className="truncate">{tzHeaderMeta.primaryShort}</span>
                  </div>
                </div>
              ) : (
                <div className="border-r border-border/60" />
              )}
              <div
                className="grid"
                style={{ gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))` }}
              >
                {days.map((ymd) => {
                  const parts = parseYmd(ymd);
                  const weekdayIdx = isoWeekdayOfYmd(ymd) - 1;
                  const isToday = ymd === todayYmd;
                  const dayHolidays = holidaysByDay.get(ymd) ?? [];
                  return (
                    <div
                      key={ymd}
                      className="flex flex-col items-center justify-center gap-0.5 border-r border-border/60 px-1 py-2 last:border-r-0"
                    >
                      <span className="text-xs font-medium text-muted-foreground">
                        {t(`weekdayShort.${WEEKDAY_KEYS[weekdayIdx] ?? 'mon'}`)}
                      </span>
                      <button
                        type="button"
                        onClick={() => onSelectDay(ymd)}
                        className={cn(
                          'inline-flex size-7 items-center justify-center rounded-full text-sm font-semibold tabular-nums transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring',
                          isToday && 'bg-primary text-primary-foreground hover:bg-primary/90',
                        )}
                      >
                        {parts?.day ?? ''}
                      </button>
                      {dayHolidays[0] && (
                        <span
                          className={cn(
                            'max-w-full truncate rounded px-1.5 py-0.5 text-xs font-medium',
                            dayHolidays[0].kind === 'compensatory_workday'
                              ? 'bg-primary/10 text-primary'
                              : 'bg-muted text-muted-foreground',
                          )}
                        >
                          {dayHolidays[0].name}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            {/* All-day strip (bounded height + independent scroll so timed grid below is never crushed) */}
            {hasAnyAllDayRow && (
              <div
                className={cn(
                  'grid max-h-28 overflow-y-auto border-b border-border bg-muted/15 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
                  gutterGridClass,
                )}
                data-testid="calendar-all-day-strip"
              >
                <div className="flex items-center justify-end whitespace-nowrap border-r border-border/60 px-2 text-xs font-medium text-muted-foreground">
                  {t('allDayLabel')}
                </div>
                <div
                  className="grid"
                  style={{ gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))` }}
                >
                  {days.map((ymd) => {
                    const dayAllDay = allDayByDay.get(ymd) ?? [];
                    return (
                      <div
                        key={ymd}
                        className="flex flex-col gap-1 border-r border-border/60 p-1 last:border-r-0"
                      >
                        {dayAllDay.map((item) => {
                          const visual = CALENDAR_LAYER_VISUALS[item.layer];
                          const tentative = isTentativeOrPending(item);
                          const declined = item.rsvpStatus === 'declined';
                          return (
                            <button
                              key={item.id}
                              type="button"
                              onClick={() => onSelectItem(item)}
                              data-testid={`calendar-allday-item-${item.id}`}
                              data-rsvp={item.rsvpStatus ?? 'none'}
                              className={cn(
                                'flex w-full items-center gap-1 truncate rounded border border-l-[3px] px-1.5 py-0.5 text-left text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring',
                                visual.cardBg,
                                visual.accentBorder,
                                tentative && 'border-dashed',
                                declined && 'border-dashed opacity-60',
                              )}
                            >
                              <span className={cn('truncate', declined && 'line-through')}>
                                {displayTitle(item)}
                              </span>
                              {(tentative || declined) && item.rsvpStatus && (
                                <span className="shrink-0 text-xs opacity-80">
                                  ({t(`rsvp.${item.rsvpStatus}`)})
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Isolate timed grid stacking context at z-0 so event/now-line/drag layers stay below sticky z-20 header */}
          <div
            className={cn('relative z-0 grid', gutterGridClass)}
            style={{ height: `${24 * HOUR_HEIGHT_PX}px` }}
          >
            {/* Hour gutter (optional secondary world-clock column beside primary gutter) */}
            {activeSecondaryTz ? (
              <div className="grid grid-cols-[72px_64px] border-r border-border/60">
                <div
                  className="relative border-r border-border/40 bg-muted/15"
                  data-testid="calendar-secondary-tz-gutter"
                  data-timezone={activeSecondaryTz}
                >
                  {HOURS.map((hour) => {
                    const sec = secondaryHourLabels[hour]!;
                    const shiftLabel = sec.dayShift > 0 ? `+${sec.dayShift}` : String(sec.dayShift);
                    return (
                      <div
                        key={hour}
                        className="relative flex items-start justify-end gap-0.5 whitespace-nowrap pr-1.5 text-right text-xs text-muted-foreground tabular-nums"
                        style={{ height: `${HOUR_HEIGHT_PX}px` }}
                      >
                        {hour > 0 && (
                          <span className="relative -top-2">
                            {sec.label}
                            {sec.dayShift !== 0 && (
                              <>
                                <span aria-hidden="true" className="ml-0.5 text-xs font-medium text-muted-foreground">
                                  {shiftLabel}
                                </span>
                                <span className="sr-only">
                                  {` (${t('secondaryTz.dayShift', { offset: shiftLabel })})`}
                                </span>
                              </>
                            )}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
                <div className="relative">
                  {HOURS.map((hour) => (
                    <div
                      key={hour}
                      className="relative pr-2 text-right text-xs text-muted-foreground tabular-nums"
                      style={{ height: `${HOUR_HEIGHT_PX}px` }}
                    >
                      {hour > 0 && (
                        <span className="relative -top-2">{`${String(hour).padStart(2, '0')}:00`}</span>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="relative border-r border-border/60">
                {HOURS.map((hour) => (
                  <div
                    key={hour}
                    className="relative pr-2 text-right text-xs text-muted-foreground tabular-nums"
                    style={{ height: `${HOUR_HEIGHT_PX}px` }}
                  >
                    {hour > 0 && (
                      <span className="relative -top-2">{`${String(hour).padStart(2, '0')}:00`}</span>
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* Day columns */}
            <div
              ref={dayColumnsRef}
              className="grid"
              data-testid="calendar-day-columns"
              style={{ gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))` }}
            >
              {days.map((ymd) => {
                const dayHolidays = holidaysByDay.get(ymd) ?? [];
                const isCompensatoryWorkday = dayHolidays.some((h) => h.kind === 'compensatory_workday');
                const isHolidayOff = !isCompensatoryWorkday && dayHolidays.some((h) => h.kind !== 'compensatory_workday');
                const shadedBands = isHolidayOff
                  ? [{ start: 0, end: 1440 }]
                  : nonWorkingBandsForDay(workingHours, ymd, timeZone, isCompensatoryWorkday);
                const placements = packDayOverlaps(itemsByDay.get(ymd) ?? [], ymd, timeZone);
                const teammateBands = packTeammateBusyForDay(teammates, ymd, timeZone);
                const dayBounds = dayBoundsByDay.get(ymd) ?? dayBoundsUtcMs(ymd, timeZone);
                const showNowLine = ymd === nowParts.ymd;
                const activeDrag =
                  dragState && dragState.ymd === ymd
                    ? resolveDragMinuteRange(dragState.anchorMinute, dragState.currentMinute)
                    : null;
                const activeEventPreview =
                  eventDragState && eventDragState.moved && eventDragState.preview.targetYmd === ymd
                    ? { mode: eventDragState.mode, item: eventDragState.item, preview: eventDragState.preview }
                    : kbResizePreview && kbResizePreview.preview.targetYmd === ymd
                      ? { mode: 'resize' as const, item: kbResizePreview.item, preview: kbResizePreview.preview }
                      : null;

                return (
                  <div
                    key={ymd}
                    data-testid={`calendar-day-col-${ymd}`}
                    onPointerDown={(e) => handleColumnPointerDown(ymd, e)}
                    onPointerMove={(e) => handleColumnPointerMove(ymd, e)}
                    onPointerUp={(e) => finishColumnDrag(ymd, e)}
                    onPointerCancel={(e) => cancelColumnDrag(ymd, e)}
                    onLostPointerCapture={(e) => cancelColumnDrag(ymd, e)}
                    className={cn(
                      'relative border-r border-border/60 last:border-r-0',
                      canCreateEvent && onCreateRange && 'select-none cursor-crosshair',
                    )}
                  >
                    {/* Non-working hours shading (preserves mid-day breaks & workingHours.timeZone conversion) */}
                    {shadedBands.map((band) => (
                      <div
                        key={`${band.start}-${band.end}`}
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-x-0 bg-muted/30"
                        style={{
                          top: `${(band.start / 60) * HOUR_HEIGHT_PX}px`,
                          height: `${((band.end - band.start) / 60) * HOUR_HEIGHT_PX}px`,
                        }}
                      />
                    ))}

                    {/* Hour grid hairlines */}
                    {HOURS.map((hour) => (
                      <div
                        key={hour}
                        aria-hidden="true"
                        className="pointer-events-none border-b border-border/40"
                        style={{ height: `${HOUR_HEIGHT_PX}px` }}
                      />
                    ))}

                    {/* Teammate privacy-filtered busy / out-of-office overlays (#13333) */}
                    {teammateBands.map((band) => {
                      const statusLabel =
                        band.availability === 'out_of_office'
                          ? t('teammates.outOfOfficeLabel')
                          : t('teammates.busyLabel');
                      const visual = teammateOverlayVisualAt(band.visualIndex);
                      const topPx = (band.startMinute / 60) * HOUR_HEIGHT_PX;
                      const heightPx = Math.max(18, ((band.endMinute - band.startMinute) / 60) * HOUR_HEIGHT_PX);
                      const laneWidthPct = 100 / Math.max(1, band.lanes);
                      const leftPct = band.lane * laneWidthPct;
                      const timeLabel = `${formatMinuteClock(band.startMinute)} - ${formatMinuteClock(band.endMinute)}`;
                      return (
                        <div
                          key={band.key}
                          role="note"
                          aria-label={t('teammates.blockAria', {
                            name: band.displayName,
                            status: statusLabel,
                            time: timeLabel,
                          })}
                          data-testid={`calendar-teammate-block-${band.userId}-${band.availability}`}
                          data-availability={band.availability}
                          style={{
                            top: `${topPx}px`,
                            height: `${heightPx}px`,
                            left: `calc(${leftPct}% + 1px)`,
                            width: `calc(${laneWidthPct}% - 2px)`,
                          }}
                          className={cn(
                            'pointer-events-none absolute z-[5] overflow-hidden rounded border px-1 py-0.5 text-xs leading-tight',
                            band.availability === 'out_of_office' ? visual.oooBg : visual.busyBg,
                          )}
                        >
                          <span className="block truncate font-medium">
                            {`${band.displayName} · ${statusLabel}`}
                          </span>
                        </div>
                      );
                    })}

                    {/* 15-minute click-drag selection preview (#13257) */}
                    {activeDrag && (
                      <div
                        aria-hidden="true"
                        data-testid="calendar-drag-preview"
                        data-start-minute={String(activeDrag.startMinute)}
                        data-end-minute={String(activeDrag.endMinute)}
                        className="pointer-events-none absolute inset-x-1 z-30 rounded-md border border-primary bg-primary/20 px-1.5 py-0.5 text-xs font-medium text-primary tabular-nums"
                        style={{
                          top: `${(activeDrag.startMinute / 60) * HOUR_HEIGHT_PX}px`,
                          height: `${Math.max(12, ((activeDrag.endMinute - activeDrag.startMinute) / 60) * HOUR_HEIGHT_PX)}px`,
                        }}
                      >
                        {`${formatMinuteClock(activeDrag.startMinute)} - ${formatMinuteClock(activeDrag.endMinute)}`}
                      </div>
                    )}

                    {/* Red current-time indicator hairline + dot */}
                    {showNowLine && (
                      <div
                        aria-hidden="true"
                        data-testid="calendar-now-line"
                        className="pointer-events-none absolute inset-x-0 z-20 flex items-center"
                        style={{ top: `${(nowMinute / 60) * HOUR_HEIGHT_PX}px` }}
                      >
                        <span className="-ml-1 size-2 rounded-full bg-destructive" />
                        <span className="h-0.5 flex-1 bg-destructive" />
                      </div>
                    )}

                    {/* Live drag-reschedule / resize preview ghost (#13875) */}
                    {activeEventPreview && (
                      <div
                        aria-hidden="true"
                        data-testid="calendar-event-drag-preview"
                        data-mode={activeEventPreview.mode}
                        data-target-ymd={activeEventPreview.preview.targetYmd}
                        data-starts-at={activeEventPreview.preview.startsAt}
                        data-ends-at={activeEventPreview.preview.endsAt}
                        data-duration-minutes={String(activeEventPreview.preview.durationMinutes)}
                        className="pointer-events-none absolute inset-x-1 z-30 flex flex-col overflow-hidden rounded-md border-2 border-primary bg-primary/20 px-1.5 py-0.5 text-xs font-medium text-foreground shadow-sm tabular-nums"
                        style={{
                          top: `${(activeEventPreview.preview.previewStartMinute / 60) * HOUR_HEIGHT_PX}px`,
                          height: `${Math.max(
                            22,
                            ((activeEventPreview.preview.previewEndMinute -
                              activeEventPreview.preview.previewStartMinute) /
                              60) *
                              HOUR_HEIGHT_PX -
                              2,
                          )}px`,
                        }}
                      >
                        <span className="truncate">{displayTitle(activeEventPreview.item)}</span>
                        <span className="truncate text-xs text-primary">
                          {`${formatShortTime(activeEventPreview.preview.startsAt, locale, timeZone)} - ${formatShortTime(activeEventPreview.preview.endsAt, locale, timeZone)}`}
                        </span>
                      </div>
                    )}

                    {/* Timed event cards */}
                    {placements.map((placement) => {
                      const { item, startMinute, endMinute, column, columns } = placement;
                      const visual = CALENDAR_LAYER_VISUALS[item.layer];
                      const tentative = isTentativeOrPending(item);
                      const declined = item.rsvpStatus === 'declined';
                      const topPx = (startMinute / 60) * HOUR_HEIGHT_PX;
                      const heightPx = Math.max(22, ((endMinute - startMinute) / 60) * HOUR_HEIGHT_PX - 2);
                      const widthPct = 100 / columns;
                      const leftPct = column * widthPct;
                      const startStr = formatShortTime(item.startsAt, locale, timeZone);

                      const editableItem = isCalendarItemEditableForDrag(item, canEditEvent);
                      const itemStartMs = Date.parse(item.startsAt);
                      const itemEndMs = Date.parse(item.endsAt);
                      const canMoveThisCard =
                        editableItem && Boolean(onMoveItem) && itemStartMs >= dayBounds.startMs;
                      const canResizeThisEdge =
                        editableItem && Boolean(onResizeItem) && itemEndMs <= dayBounds.endMs;
                      const isActiveDragSource =
                        (eventDragState !== null &&
                          eventDragState.moved &&
                          eventDragState.item.id === item.id) ||
                        (kbResizePreview !== null && kbResizePreview.item.id === item.id);
                      const currentDurationMin =
                        kbResizePreview && kbResizePreview.item.id === item.id
                          ? kbResizePreview.preview.durationMinutes
                          : Math.max(
                              EVENT_MIN_DURATION_MINUTES,
                              Math.round((itemEndMs - itemStartMs) / 60_000),
                            );
                      const maxDurationMin = Math.max(
                        EVENT_MIN_DURATION_MINUTES,
                        Math.floor((dayBounds.endMs - itemStartMs) / 60_000),
                      );
                      const clampedDurationMin = Math.min(maxDurationMin, currentDurationMin);

                      return (
                        <div
                          key={item.id}
                          style={{
                            top: `${topPx}px`,
                            height: `${heightPx}px`,
                            left: `calc(${leftPct}% + 2px)`,
                            width: `calc(${widthPct}% - 4px)`,
                          }}
                          className={cn(
                            'group absolute z-10 focus-within:z-30',
                            isActiveDragSource && 'z-20',
                          )}
                        >
                          <button
                            type="button"
                            onPointerDown={
                              canMoveThisCard
                                ? (e) => handleEventPointerDown('move', item, ymd, e)
                                : undefined
                            }
                            onPointerMove={canMoveThisCard ? handleEventPointerMove : undefined}
                            onPointerUp={canMoveThisCard ? handleEventPointerUp : undefined}
                            onPointerCancel={canMoveThisCard ? handleEventPointerCancel : undefined}
                            onLostPointerCapture={canMoveThisCard ? handleEventPointerCancel : undefined}
                            onClick={() => handleCardClick(item)}
                            data-testid={`calendar-event-card-${item.id}`}
                            data-editable={editableItem ? 'true' : 'false'}
                            data-starts-at={item.startsAt}
                            data-ends-at={item.endsAt}
                            data-rsvp={item.rsvpStatus ?? 'none'}
                            data-col={String(column)}
                            data-cols={String(columns)}
                            className={cn(
                              'flex size-full flex-col overflow-hidden rounded-md border border-l-[3px] px-1.5 py-1 text-left text-xs shadow-2xs transition-colors focus-visible:outline-2 focus-visible:outline-ring',
                              visual.cardBg,
                              visual.accentBorder,
                              tentative && 'border-dashed',
                              declined && 'border-dashed opacity-60',
                              canMoveThisCard && 'cursor-grab select-none active:cursor-grabbing',
                              isActiveDragSource && 'opacity-40',
                            )}
                          >
                            <div className="flex items-center gap-1 leading-tight">
                              <span className={cn('truncate font-medium', declined && 'line-through')}>
                                {displayTitle(item)}
                              </span>
                              {item.joinUrl && (
                                <ProjectIcon name="video" className="size-3 shrink-0 text-primary" />
                              )}
                            </div>
                            {heightPx >= 34 && (
                              <span className="truncate text-xs text-muted-foreground tabular-nums">
                                {startStr}
                                {(tentative || declined) && item.rsvpStatus ? ` · ${t(`rsvp.${item.rsvpStatus}`)}` : ''}
                              </span>
                            )}
                          </button>

                          {canMoveThisCard && (
                            <div
                              aria-hidden="true"
                              data-testid={`calendar-event-move-handle-${item.id}`}
                              onPointerDown={(e) => handleEventPointerDown('move', item, ymd, e, true)}
                              onPointerMove={handleEventPointerMove}
                              onPointerUp={handleEventPointerUp}
                              onPointerCancel={handleEventPointerCancel}
                              onLostPointerCapture={handleEventPointerCancel}
                              onClick={() => handleCardClick(item)}
                              className="absolute inset-y-0 right-0 z-20 hidden w-7 cursor-grab touch-none items-center justify-center rounded-r-md text-muted-foreground active:cursor-grabbing [@media(pointer:coarse)]:flex"
                            >
                              <span aria-hidden="true" className="grid grid-cols-2 gap-0.5">
                                <span className="size-1 rounded-full bg-current" />
                                <span className="size-1 rounded-full bg-current" />
                                <span className="size-1 rounded-full bg-current" />
                                <span className="size-1 rounded-full bg-current" />
                                <span className="size-1 rounded-full bg-current" />
                                <span className="size-1 rounded-full bg-current" />
                              </span>
                            </div>
                          )}

                          {canResizeThisEdge && (
                            <div
                              role="slider"
                              tabIndex={0}
                              aria-orientation="vertical"
                              aria-label={t('drag.resizeHandleAria', { title: displayTitle(item) })}
                              aria-valuemin={EVENT_MIN_DURATION_MINUTES}
                              aria-valuemax={maxDurationMin}
                              aria-valuenow={clampedDurationMin}
                              aria-valuetext={t('drag.durationMinutes', { minutes: String(clampedDurationMin) })}
                              data-testid={`calendar-event-resize-handle-${item.id}`}
                              onPointerDown={(e) => handleEventPointerDown('resize', item, ymd, e, true)}
                              onPointerMove={handleEventPointerMove}
                              onPointerUp={handleEventPointerUp}
                              onPointerCancel={handleEventPointerCancel}
                              onLostPointerCapture={handleEventPointerCancel}
                              onClick={() => handleCardClick(item)}
                              onKeyDown={(e) => handleResizeHandleKeyDown(item, ymd, e)}
                              onKeyUp={(e) => handleResizeHandleKeyUp(item.id, e)}
                              onBlur={() => flushKbResizeDraft(item.id)}
                              className="absolute inset-x-1 bottom-0 z-20 flex h-2.5 cursor-ns-resize touch-none items-end justify-center pb-0.5 focus-visible:outline-2 focus-visible:outline-ring [@media(pointer:coarse)]:h-4"
                            >
                              <span
                                aria-hidden="true"
                                className="h-1 w-6 rounded-full bg-primary/50 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 [@media(pointer:coarse)]:opacity-70"
                              />
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
      )}
    </>
  );
}
